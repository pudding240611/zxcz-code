import Foundation

extension FfiArchivedThread: Identifiable {}

private final class Gate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let resume = DispatchSemaphore(value: 0)
    func waitUntilStarted() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); resume.wait() }
    func finish() { resume.signal() }
}

private final class Open: PreparedThreadOpen, @unchecked Sendable {
    var number: UInt64 = 0
    var thread: String?
    override func visitId() -> UInt64 { number }
}
private final class Pair: PreparedPairing, @unchecked Sendable {
    var profile: FfiServerProfile!
}
private final class Seen: PreparedThreadAction, @unchecked Sendable {
    var thread = ""
}
private enum CommitFault { case none, before, after }

private final class Core: T3ClientCore, @unchecked Sendable {
    var observers: [ClientObserver] = []
    let proposal = Gate(), slowOpen = Gate()
    var pairing: Gate?
    var preparedWrites = 0, commits = 0
    var reserved: [String?] = []
    var recordedApprovalTargets: [String] = []
    var savedDrafts: [String: String] = [:]
    private let recordsLock = NSLock()
    private var dispatchedVisits: [String] = []
    private var startedExchanges = 0
    var visits: [String] { recordsLock.withLock { dispatchedVisits } }
    var exchanges: Int { recordsLock.withLock { startedExchanges } }
    var catalog: [FfiServerProfile] = []
    var connections: [(String, String)] = []
    var fault: CommitFault = .none
    override func listProfiles() throws -> [FfiServerProfile] { catalog }
    override func connect(environmentId: String, url: String, accessToken: String, expiresAtEpochSecs: Int64?,
                          dpopPrivateKeyPem: String?, cfClientId: String?, cfClientSecret: String?,
                          observer: ClientObserver) throws {
        connections.append((url, accessToken))
        observers.append(observer)
    }
    override func disconnect() {}
    override func loadDraft(environmentId: String, threadId: String) throws -> String? {
        savedDrafts["\(environmentId):\(threadId)"]
    }
    override func saveDraft(environmentId: String, threadId: String, text: String) throws {
        savedDrafts["\(environmentId):\(threadId)"] = text
    }
    override func prepareSecondaryThreadOpen(environmentId: String, threadId: String?) throws -> PreparedThreadOpen {
        try prepareThreadOpen(environmentId: environmentId, threadId: threadId)
    }
    override func prepareThreadEdit(environmentId: String, threadId: String, edit: FfiThreadEdit) throws -> PreparedThreadAction {
        guard case .visit = edit else { preconditionFailure("unexpected fixture edit") }
        let result = Seen(noPointer: .init())
        result.thread = threadId
        return result
    }
    override func prepareThreadOpen(environmentId: String, threadId: String?) throws -> PreparedThreadOpen {
        reserved.append(threadId)
        let result = Open(noPointer: .init())
        result.thread = threadId
        result.number = UInt64(reserved.count)
        return result
    }
    override func openPreparedThread(`open`: PreparedThreadOpen) throws {
        if (open as? Open)?.thread == "slow" { slowOpen.hold() }
    }
    override func prepareApproval(environmentId: String, threadId: String, requestId: String, decision: String,
                                  feedback: String?) throws -> PreparedThreadAction {
        preparedWrites += 1
        recordedApprovalTargets.append("\(environmentId):\(threadId):\(requestId)")
        return PreparedThreadAction(noPointer: .init())
    }
    override func prepareThreadArchive(environmentId: String, threadId: String, archived: Bool) throws -> PreparedThreadAction {
        preparedWrites += 1
        return PreparedThreadAction(noPointer: .init())
    }
    override func dispatchPreparedThreadAction(action: PreparedThreadAction) throws {
        if let seen = action as? Seen { recordsLock.withLock { dispatchedVisits.append(seen.thread) } }
    }
    override func inspectServer(url: String, cfClientId: String?, cfClientSecret: String?) throws -> FfiServerDescriptor {
        recordsLock.withLock { startedExchanges += 1 }
        throw CocoaError(.fileReadUnknown)
    }
    override func preparePairing(url: String, pairingToken: String, label: String, useDpop: Bool,
                                 cfClientId: String?, cfClientSecret: String?) throws -> FfiPairedSession {
        recordsLock.withLock { startedExchanges += 1 }
        pairing?.hold()
        let ticket = Pair(noPointer: .init()), slot = UUID().uuidString
        ticket.profile = profile("A", url: url, slot: slot)
        return .init(environmentId: "A", label: "fixture", url: url, accessToken: "fixture-new",
                     tokenType: "Bearer", expiresAtEpochSecs: nil, dpopPrivateKeyPem: nil, credentialSlot: slot, commit: ticket)
    }
    override func commitPairing(pairing: PreparedPairing, stagedCredentialSlot: String) throws -> FfiServerProfile {
        let proposed = (pairing as! Pair).profile!
        precondition(proposed.credentialSlot == stagedCredentialSlot)
        commits += 1
        if fault == .before { throw CocoaError(.fileWriteUnknown) }
        catalog = [proposed] + catalog.filter { $0.environmentId != proposed.environmentId }
        if fault == .after { throw CocoaError(.fileReadUnknown) }
        return proposed
    }
    override func prepareProposalRead(environmentId: String, projectId: String, disposition: String?) throws -> PreparedProposalRead {
        precondition(environmentId == "A" && projectId == "same")
        return PreparedProposalRead(noPointer: .init())
    }
    override func listOptimizationProposals(read: PreparedProposalRead) throws -> [FfiOptimizationProposal] {
        proposal.hold()
        return [.init(id: "old", projectId: "same", title: "old", disposition: "new", priority: nil,
                      revision: 1, updatedAt: "", latestSourceKind: nil)]
    }
}

private func profile(_ id: String, url: String = "https://fixture.invalid", slot: String? = nil) -> FfiServerProfile {
    .init(environmentId: id, label: id, url: url, cfAccessOrigin: nil, tokenType: "Bearer", updatedAtMs: 0, credentialSlot: slot)
}
private func seed(_ id: String, in vault: LoginKeychainStore, url: String = "https://fixture.invalid") throws -> FfiServerProfile {
    let p = profile(id, url: url, slot: UUID().uuidString)
    let binding = CredentialBinding(environmentId: id, url: url, slot: p.credentialSlot)!
    try vault.stage(StoredCredentials(accessToken: "fixture-old", tokenType: "Bearer"), at: binding)
    return p
}

@MainActor private func drainObserver() async {
    await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
}

@MainActor private func press(_ store: ClientStore) -> PairingAttempt {
    store.showPairingSheet = true
    return store.reservePairing(on: store.pairingPresentation!)!
}

@MainActor private func check() async throws {
    let core = Core(noPointer: .init())
    let memory = MemoryKeychain(), vault = memory.store
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    let binding = CredentialBinding(environmentId: a.environmentId, url: a.url, slot: a.credentialSlot)!
    let store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let first = core.observers[0], a1 = store.connectionGeneration
    var shell = store.sidebar
    shell.projects = [.init(id: "same", title: "Fixture A", workspaceRoot: "", pinned: false, archived: false, activeThreadCount: 1)]
    shell.hud.unreadThreadCount = 7
    shell.threads = [.init(id: "same", projectId: "same", title: "A row", status: "", isLiveRun: false,
        isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
        pendingRequestKind: nil, latestMessagePreview: nil, branch: nil, visibleItemCount: 0, updatedAt: nil)]
    let request = FfiPendingRequestCard(requestId: "request", threadId: "same", kind: "approval", prompt: nil,
        reason: nil, responseCapability: "", createdAt: "", options: [])
    await store.selectThread("same")?.value
    var detail = FfiThreadDetailViewModel(visitId: store.selectedVisitId!, threadId: "same", title: "A only", status: .empty, sequence: nil,
        activeRunId: nil, activeRunStatus: nil, modelLabel: nil, runtimeMode: nil, interactionMode: nil,
        rows: [], pendingRequests: [request], hasMoreHistory: false, historyCursor: nil)
    let config = FfiProviderEntry(instanceId: "p", driver: "test", displayName: "A provider", enabled: true,
                                  status: "", supportsPlanMode: false, models: [])
    let quota = FfiQuotaAccount(sourceLabel: "A quota", accountId: "a", driver: "test", email: nil, plan: nil, windows: [])
    let telemetry = FfiHostTelemetry(readAt: "A", cpuPercent: 1, rssBytes: 1, processCount: 1)
    func queue(_ o: ClientObserver, token: String) {
        o.onConnectionChanged(state: .live(environmentId: "A", serverVersion: token))
        o.onSidebarUpdated(view: shell)
        o.onConfigUpdated(providers: [config], quotaAccounts: [quota])
        o.onTelemetryUpdated(telemetry: telemetry)
        o.onThreadUpdated(view: detail)
        o.onTokenRenewed(environmentId: "A", accessToken: token, expiresAtEpochSecs: nil)
    }
    func empty() {
        precondition(store.sidebar.projects.isEmpty && store.sidebar.hud.unreadThreadCount == 0)
        precondition(store.providers.isEmpty && store.quotaAccounts.isEmpty && store.hostTelemetry == nil)
        precondition(store.activeThread == nil && store.proposals.isEmpty && !store.isLoadingProposals)
        precondition(store.proposalsProjectId == nil)
        precondition(store.errorBanner == nil && store.threadArchive == nil)
    }

    queue(first, token: "current")
    await drainObserver()
    precondition(store.sidebar == shell && store.activeThread == detail && store.hostTelemetry == telemetry)
    precondition(store.providers == [config] && store.quotaAccounts == [quota])
    precondition(vault.load(binding)?.accessToken == "current" && memory.updates.count == 1)

    let oldList = store.refreshProposals(projectId: "same")!
    await core.proposal.waitUntilStarted()
    store.searchQuery = "A secret filter"
    store.showDiffInspector = true
    queue(first, token: "late")
    store.connectProfile(b) // B has no cached or live snapshot.
    let second = core.observers[1]
    empty()
    precondition(a1 != store.connectionGeneration && store.searchQuery.isEmpty && !store.showDiffInspector)
    await drainObserver()
    empty()
    precondition(store.connectionState == .connecting && vault.load(binding)?.accessToken == "current" && memory.updates.count == 1)

    // Reuse both IDs: environment string or thread equality alone must not authorize old work.
    queue(first, token: "first A")
    second.onConnectionChanged(state: .authRequired(reason: "old B"))
    store.connectProfile(a)
    await store.selectThread("same")?.value
    core.proposal.finish()
    await oldList.value; await drainObserver()
    empty()
    precondition(a1 != store.connectionGeneration && store.connectionState == .connecting)
    precondition(vault.load(binding)?.accessToken == "current" && memory.updates.count == 1)
    let latest = core.observers[2]
    detail.visitId = store.selectedVisitId!
    latest.onTokenRenewed(environmentId: "B", accessToken: "wrong subject", expiresAtEpochSecs: nil)
    memory.deniedUpdate = true
    latest.onTokenRenewed(environmentId: "A", accessToken: "not shown", expiresAtEpochSecs: nil)
    latest.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "2"))
    await drainObserver()
    precondition(store.errorBanner?.contains("Login Keychain") == true && store.errorBanner?.contains("not shown") == false)
    memory.deniedUpdate = false
    queue(latest, token: "second A")
    await drainObserver()
    precondition(store.activeThread == detail && store.errorBanner == nil)
    precondition(vault.load(binding)?.accessToken == "second A" && memory.updates.count == 2)
    precondition(store.refreshProposals(projectId: "same", on: a1) == nil)
    precondition(store.refreshProposals(projectId: "no-such-project", on: store.connectionGeneration) == nil)
    store.respondApproval(threadId: "same", requestId: "request", decision: "decline", on: a1)
    store.setThreadArchived("same", archived: true, on: a1)
    precondition(core.preparedWrites == 0) // Same IDs exist in A2, but A1's controls are stale.
    store.respondApproval(threadId: "same", requestId: "request", decision: "decline", on: store.connectionGeneration)
    store.setThreadArchived("same", archived: true, on: store.connectionGeneration)
    precondition(core.preparedWrites == 2)
    let staleView = detail
    let blocked = store.selectThread("slow")!
    await core.slowOpen.waitUntilStarted()
    await store.selectThread("same")?.value
    latest.onThreadUpdated(view: staleView)
    await drainObserver()
    precondition(store.selectedThreadId == "same" && store.activeThread == nil)
    detail.visitId = store.selectedVisitId!
    latest.onThreadUpdated(view: detail)
    await drainObserver()
    core.slowOpen.finish()
    await blocked.value
    precondition(store.activeThread == detail)
    await store.selectThread(nil)?.value
    precondition(core.reserved.suffix(3).elementsEqual(["slow", "same", nil]) && store.activeThread == nil)
    precondition(core.visits.suffix(2) == ["same", "slow"]) // The late click is historical, never a new selection.
    core.pairing = Gate()
    let receipt = press(store)
    let oldPair = Task { try await store.pairAndConnect(on: receipt, url: "https://fixture.invalid",
        pairingToken: "sample", label: "", useDpop: false, cfClientId: nil, cfClientSecret: nil) }
    await core.pairing!.waitUntilStarted()
    queue(latest, token: "disconnected")
    store.disconnect()
    empty()
    await drainObserver()
    empty()
    core.pairing!.finish()
    do { try await oldPair.value; preconditionFailure("stale pairing unexpectedly applied") } catch is CancellationError {}
    precondition(store.activeProfile == nil && store.connectionState == .disconnected)
    precondition(vault.load(binding)?.accessToken == "second A" && memory.updates.count == 2)
    store.connectProfile(profile("missing"))
    precondition(store.activeProfile == nil && store.sidebar.projects.isEmpty && store.showPairingSheet)
}

@MainActor private func checkPairing() async throws {
    let memory = MemoryKeychain(), vault = memory.store, core = Core(noPointer: .init())
    let old = try seed("A", in: vault, url: "https://first.invalid")
    core.catalog = [old]
    let store = try ClientStore(core: core, credentials: vault)
    let keysBefore = memory.cells
    let newURL = "https://second.invalid"
    func start(on receipt: PairingAttempt? = nil) -> Task<Void, Error> {
        let ticket = receipt ?? press(store)
        return Task { try await store.pairAndConnect(on: ticket, url: newURL, pairingToken: "fixture", label: "fixture",
                                      useDpop: false, cfClientId: nil, cfClientSecret: nil) }
    }
    func checkRestart(url: String, token: String) throws {
        let fresh = Core(noPointer: .init())
        fresh.catalog = core.catalog
        _ = try ClientStore(core: fresh, credentials: vault)
        precondition(fresh.connections.map(\.0) == [url] && fresh.connections.map(\.1) == [token])
    }
    // Reserve from the rendered form, then close and reopen before its queued MainActor task may run.
    for inspect in [false, true] {
        let receipt = press(store), oldPresentation = store.pairingPresentation!
        let queued = inspect ? Task { _ = try await store.inspectServer(on: receipt, url: newURL,
                                                   cfClientId: nil, cfClientSecret: nil) } : start(on: receipt)
        store.showPairingSheet = false
        store.showPairingSheet = true
        precondition(store.pairingPresentation != oldPresentation && store.reservePairing(on: oldPresentation) == nil)
        do { try await queued.value; preconditionFailure() } catch is CancellationError {}
    }
    precondition(core.exchanges == 0 && core.commits == 0 && core.catalog == [old] && memory.cells == keysBefore)

    core.pairing = Gate()
    let oldForm = start()
    await core.pairing!.waitUntilStarted()
    oldForm.cancel()
    core.pairing!.finish()
    do { try await oldForm.value; preconditionFailure() } catch is CancellationError {}
    core.pairing = nil
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)

    // The system can dismiss a sheet without running its Cancel button.
    store.showPairingSheet = true
    core.pairing = Gate()
    let dismissed = start()
    await core.pairing!.waitUntilStarted()
    store.showPairingSheet = false
    core.pairing!.finish()
    do { try await dismissed.value; preconditionFailure() } catch is CancellationError {}
    core.pairing = nil
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)

    // A newer attempt supersedes the old one even when the new form fails on the same connection.
    let pending = Gate()
    core.pairing = pending
    let older = start()
    await pending.waitUntilStarted()
    core.pairing = nil
    memory.deniedAdd = true
    let receipt = press(store)
    do { try await start(on: receipt).value; preconditionFailure() } catch is LoginKeychainStore.SaveError {}
    memory.deniedAdd = false
    let used = core.exchanges
    do { try await start(on: receipt).value; preconditionFailure() } catch is CancellationError {}
    precondition(core.exchanges == used)
    pending.finish()
    do { try await older.value; preconditionFailure() } catch is CancellationError {}
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)
    try checkRestart(url: old.url, token: "fixture-old")

    memory.afterInsert = { withUnsafeCurrentTask { $0?.cancel() } }
    do { try await start().value; preconditionFailure() } catch is CancellationError {}
    memory.afterInsert = nil
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)

    for fault in [CommitFault.before, .after] {
        core.fault = fault
        do { try await start().value; preconditionFailure() } catch is CocoaError {}
        try checkRestart(url: fault == .before ? old.url : newURL,
                         token: fault == .before ? "fixture-old" : "fixture-new")
        precondition(memory.cells[old.credentialSlot!] == keysBefore[old.credentialSlot!])
    }
    core.fault = .none
    try await start().value
    precondition(core.commits == 3 && store.activeProfile == core.catalog.first)
    try checkRestart(url: newURL, token: "fixture-new")
    core.catalog = [profile("A", url: newURL)] // No authenticated endpoint in historical Keychain JSON.
    let legacy = Core(noPointer: .init())
    legacy.catalog = core.catalog
    let readCount = memory.reads.count
    let stopped = try ClientStore(core: legacy, credentials: vault)
    precondition(legacy.connections.isEmpty && memory.reads.count == readCount && stopped.showPairingSheet)
    precondition(stopped.profiles == legacy.catalog && memory.cells[old.credentialSlot!] == keysBefore[old.credentialSlot!])
}

@MainActor private func checkDualSessions() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let store = try ClientStore(core: core, credentials: vault)
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false,
              isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
              pendingRequestId: nil, pendingRequestKind: nil, latestMessagePreview: nil,
              branch: nil, visibleItemCount: 0, updatedAt: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("left"), row("right")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("left")?.value
    await store.selectSecondaryThread("right")?.value
    let left = store.composer.visit!, right = store.secondaryComposer.visit!
    let rightId = UInt64(core.reserved.count)
    let generation = store.connectionGeneration
    store.editDraft("left draft", on: left)
    store.editSecondaryDraft("right draft", on: right)
    store.editDraft("must not cross", on: right)
    store.editSecondaryDraft("must not cross", on: left)
    precondition(store.composer.text == "left draft" && store.secondaryComposer.text == "right draft")
    precondition(core.savedDrafts == ["A:left": "left draft", "A:right": "right draft"])
    precondition(store.selectThread("right") == nil && store.selectSecondaryThread("left") == nil)

    func detail(_ id: String, visit: UInt64) -> FfiThreadDetailViewModel {
        let request = FfiPendingRequestCard(requestId: "same-request-id", threadId: id,
            kind: "approval", prompt: nil, reason: nil, responseCapability: "", createdAt: "", options: [])
        return .init(visitId: visit, threadId: id, title: id, status: .live, sequence: nil,
            activeRunId: nil, activeRunStatus: nil, modelLabel: nil, runtimeMode: nil, interactionMode: nil,
            rows: [], pendingRequests: [request], hasMoreHistory: false, historyCursor: nil)
    }
    let leftDetail = detail("left", visit: store.selectedVisitId!)
    let rightDetail = detail("right", visit: rightId)
    observer.onThreadUpdated(view: detail("right", visit: leftDetail.visitId))
    observer.onThreadUpdated(view: leftDetail)
    await drainObserver()
    precondition(store.activeThread == leftDetail && store.secondaryThread == nil)
    precondition(WorkbenchSession.secondary.summary(in: store).status == .waiting)
    var running = leftDetail
    running.activeRunId = "run"
    running.pendingRequests = []
    var waiting = rightDetail
    waiting.activeRunId = "other-run"
    waiting.title = "审阅\n改动"
    observer.onThreadUpdated(view: running)
    observer.onThreadUpdated(view: waiting)
    await drainObserver()
    let leftSession = WorkbenchSession.primary.summary(in: store)
    let rightSession = WorkbenchSession.secondary.summary(in: store)
    precondition(leftSession.status == .active && leftSession.title == "left")
    precondition(rightSession.status == .attention && rightSession.title == "审阅 改动")
    precondition(store.selectedThreadId == "left" && store.secondaryThreadId == "right")
    waiting.pendingRequests = []
    waiting.activeRunId = nil
    observer.onThreadUpdated(view: waiting)
    await drainObserver()
    precondition(WorkbenchSession.secondary.summary(in: store).status == .ready)
    observer.onThreadUpdated(view: leftDetail)
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    precondition(store.activeThread == leftDetail && store.secondaryThread == rightDetail)
    observer.onConnectionChanged(state: .connecting)
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    await drainObserver()
    precondition(store.activeThread?.status == .cached && store.secondaryThread?.status == .cached)
    precondition(WorkbenchSession.primary.summary(in: store).status == .notLive)
    precondition(WorkbenchSession.secondary.summary(in: store).status == .notLive)
    store.respondSecondaryApproval(threadId: "right", requestId: "same-request-id", decision: "decline", on: generation)
    precondition(core.recordedApprovalTargets.isEmpty)
    observer.onSidebarUpdated(view: shell)
    observer.onThreadUpdated(view: leftDetail)
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    store.respondSecondaryApproval(threadId: "left", requestId: "same-request-id", decision: "decline", on: generation)
    store.respondSecondaryApproval(threadId: "right", requestId: "same-request-id", decision: "decline", on: generation)
    precondition(core.recordedApprovalTargets == ["A:right:same-request-id"])
    await store.selectSecondaryThread(nil)?.value
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    precondition(store.secondaryThread == nil && store.activeThread == leftDetail)
    precondition(WorkbenchSession.secondary.summary(in: store).title == nil)
    await store.selectSecondaryThread("right")?.value
    precondition(store.secondaryComposer.text == "right draft")
    store.connectProfile(b)
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    precondition(store.activeProfile == b && store.activeThread == nil && store.secondaryThread == nil)
    precondition(store.composer.visit == nil && store.secondaryComposer.visit == nil)
}

try await check()
try await checkPairing()
try await checkDualSessions()
print("Native connection, selection and durable pairing ownership checks passed.")
