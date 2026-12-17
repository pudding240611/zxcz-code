import AppKit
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
private final class Sent: PreparedMessage, @unchecked Sendable {
    var environment = ""
    var thread = ""
    var text = ""
    var steerRunId: String?
}
private enum CommitFault { case none, before, after }

private final class Core: T3ClientCore, @unchecked Sendable {
    var observers: [ClientObserver] = []
    let proposal = Gate(), slowOpen = Gate()
    var pairing: Gate?
    var settingsGate: Gate?
    private var rpcGate: Gate?
    var settingsByEnv: [String: String] = [:]
    var settingsWrites: [(String, String)] = []
    private var recordedRpcCalls: [(env: String, method: String, payloadJson: String)] = []
    private var recordedDispatchedMessages: [(env: String, threadId: String, text: String, attachmentsJson: String, dispatchMode: String)] = []
    var rpcCalls: [(env: String, method: String, payloadJson: String)] { recordsLock.withLock { recordedRpcCalls } }
    var dispatchedMessages: [(env: String, threadId: String, text: String, attachmentsJson: String, dispatchMode: String)] {
        recordsLock.withLock { recordedDispatchedMessages }
    }
    func setRpcGate(_ gate: Gate?) { recordsLock.withLock { rpcGate = gate } }
    var preparedWrites = 0, commits = 0
    var reserved: [String?] = []
    var recordedApprovalTargets: [String] = []
    private var storedDrafts: [String: String] = [:]
    private var recordedDraftSaveCount = 0
    private var recordedDraftSavesOnMain = 0
    private var recordedPrepareMessagesOnMain = 0
    private var draftSaveGate: Gate?
    private var draftLoadGate: Gate?
    private var prepareMessageGate: Gate?
    private var sendDispatchGate: Gate?
    private var nextSendClearsDraft = true
    private var nextDraftSaveFails = false
    private var recordedSentMessages: [(env: String, thread: String, text: String, steerRunId: String?)] = []
    var savedDrafts: [String: String] { recordsLock.withLock { storedDrafts } }
    var draftSaveCount: Int { recordsLock.withLock { recordedDraftSaveCount } }
    var draftSavesOnMain: Int { recordsLock.withLock { recordedDraftSavesOnMain } }
    var prepareMessagesOnMain: Int { recordsLock.withLock { recordedPrepareMessagesOnMain } }
    var sentMessages: [(env: String, thread: String, text: String, steerRunId: String?)] { recordsLock.withLock { recordedSentMessages } }
    func setDraftSaveGate(_ gate: Gate?) { recordsLock.withLock { draftSaveGate = gate } }
    func setDraftLoadGate(_ gate: Gate?) { recordsLock.withLock { draftLoadGate = gate } }
    func setPrepareMessageGate(_ gate: Gate?) { recordsLock.withLock { prepareMessageGate = gate } }
    func setSendDispatchGate(_ gate: Gate?) { recordsLock.withLock { sendDispatchGate = gate } }
    func setNextSendClearsDraft(_ clears: Bool) { recordsLock.withLock { nextSendClearsDraft = clears } }
    func setNextDraftSaveFails(_ fails: Bool) { recordsLock.withLock { nextDraftSaveFails = fails } }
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
        let gate = recordsLock.withLock { () -> Gate? in
            let current = draftLoadGate
            draftLoadGate = nil
            return current
        }
        gate?.hold()
        return recordsLock.withLock { storedDrafts["\(environmentId):\(threadId)"] }
    }
    override func saveDraft(environmentId: String, threadId: String, text: String) throws {
        let onMain = Thread.isMainThread
        let (gate, shouldFail) = recordsLock.withLock { () -> (Gate?, Bool) in
            let current = draftSaveGate
            draftSaveGate = nil
            let fail = nextDraftSaveFails
            nextDraftSaveFails = false
            return (current, fail)
        }
        gate?.hold()
        if shouldFail { throw CocoaError(.fileWriteUnknown) }
        recordsLock.withLock {
            storedDrafts["\(environmentId):\(threadId)"] = text
            recordedDraftSaveCount += 1
            if onMain { recordedDraftSavesOnMain += 1 }
        }
    }
    override func prepareMessage(
        environmentId: String,
        threadId: String,
        text: String,
        steerRunId: String?
    ) throws -> PreparedMessage {
        let onMain = Thread.isMainThread
        let gate = recordsLock.withLock { () -> Gate? in
            if onMain { recordedPrepareMessagesOnMain += 1 }
            let current = prepareMessageGate
            prepareMessageGate = nil
            return current
        }
        gate?.hold()
        let saved = recordsLock.withLock { storedDrafts["\(environmentId):\(threadId)"] }
        guard saved == text else { throw CocoaError(.fileReadCorruptFile) }
        let msg = Sent(noPointer: .init())
        msg.environment = environmentId
        msg.thread = threadId
        msg.text = text
        msg.steerRunId = steerRunId
        return msg
    }
    override func sendPreparedMessage(prepared: PreparedMessage) throws -> Bool {
        let msg = prepared as! Sent
        let gate = recordsLock.withLock { () -> Gate? in
            let current = sendDispatchGate
            sendDispatchGate = nil
            return current
        }
        gate?.hold()
        return recordsLock.withLock {
            recordedSentMessages.append((env: msg.environment, thread: msg.thread, text: msg.text, steerRunId: msg.steerRunId))
            let clears = nextSendClearsDraft
            nextSendClearsDraft = true
            if clears {
                storedDrafts["\(msg.environment):\(msg.thread)"] = ""
            }
            return clears
        }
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
    override func getServerSettingsJson(environmentId: String) throws -> String {
        settingsGate?.hold()
        return recordsLock.withLock { settingsByEnv[environmentId] ?? "{}" }
    }
    override func updateServerSettingsJson(environmentId: String, patchJson: String) throws -> String {
        recordsLock.withLock {
            settingsWrites.append((environmentId, patchJson))
            settingsByEnv[environmentId] = patchJson
        }
        return patchJson
    }
    override func callRpcJson(environmentId: String, method: String, payloadJson: String) throws -> String {
        let gate = recordsLock.withLock { () -> Gate? in
            recordedRpcCalls.append((env: environmentId, method: method, payloadJson: payloadJson))
            return rpcGate
        }
        gate?.hold()
        if method == "assets.persistChatAttachments" {
            return #"{"attachments":[{"id":"persisted-1","type":"image","name":"secret.png","mimeType":"image/png","sizeBytes":3}]}"#
        }
        return "{}"
    }
    override func dispatchMessageJson(
        environmentId: String,
        threadId: String,
        messageId: String,
        text: String,
        attachmentsJson: String,
        dispatchMode: String,
        targetRunId: String?
    ) throws {
        recordsLock.withLock {
            recordedDispatchedMessages.append((
                env: environmentId,
                threadId: threadId,
                text: text,
                attachmentsJson: attachmentsJson,
                dispatchMode: dispatchMode
            ))
        }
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
        pendingRequestKind: nil, latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)]
    let request = FfiPendingRequestCard(requestId: "request", threadId: "same", kind: "approval", prompt: nil,
        reason: nil, responseCapability: "", createdAt: "", options: [], questions: [])
    await store.selectThread("same")?.value
    var detail = FfiThreadDetailViewModel(visitId: store.selectedVisitId!, threadId: "same", title: "A only", status: .empty, sequence: nil,
        activeRunId: nil, activeRunStatus: nil, modelLabel: nil, runtimeMode: nil, interactionMode: nil,
        branch: nil, worktreePath: nil, latestRunOutputChars: 0,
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
              branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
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
    // Typing must not synchronously write to SQLite on the main thread.
    precondition(core.draftSaveCount == 0 && core.draftSavesOnMain == 0)
    await store.waitForPendingDraftSaves()
    precondition(core.savedDrafts == ["A:left": "left draft", "A:right": "right draft"])
    precondition(core.draftSavesOnMain == 0)
    precondition(store.selectThread("right") == nil && store.selectSecondaryThread("left") == nil)

    func detail(_ id: String, visit: UInt64) -> FfiThreadDetailViewModel {
        let request = FfiPendingRequestCard(requestId: "same-request-id", threadId: id,
            kind: "approval", prompt: nil, reason: nil, responseCapability: "", createdAt: "", options: [], questions: [])
        return .init(visitId: visit, threadId: id, title: id, status: .live, sequence: nil,
            activeRunId: nil, activeRunStatus: nil, modelLabel: nil, runtimeMode: nil, interactionMode: nil,
            branch: nil, worktreePath: nil, latestRunOutputChars: 0,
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

@MainActor private func checkSettingsPermissionsAndWorktree() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    core.settingsByEnv = [
        "A": #"{"defaultAutoPull":true}"#,
        "B": #"{"defaultAutoPull":false}"#,
    ]
    let store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let obsA = core.observers[0]
    obsA.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    obsA.onSessionPermissionsUpdated(permissions: ["orchestration:read"])
    await drainObserver()

    await store.loadServerSettings()?.value
    precondition(store.hasLoadedServerSettingsForActiveProfile)
    precondition(store.serverSettingsJson == #"{"defaultAutoPull":true}"#)
    // Read-only session must disable and block settings writes.
    precondition(!store.canWriteServerSettings && !store.canEditServerSettings)
    precondition(store.serverSettingsWriteDisabledReason?.contains("settings:write") == true)
    precondition(store.updateServerSettings(patch: ["defaultAutoPull": false]) == nil)
    precondition(core.settingsWrites.isEmpty)

    // Granting settings:write enables writes to A.
    obsA.onSessionPermissionsUpdated(permissions: ["orchestration:read", "settings:write"])
    await drainObserver()
    precondition(store.canWriteServerSettings && store.canEditServerSettings)
    await store.updateServerSettings(patch: ["defaultAutoPull": false])?.value
    precondition(core.settingsWrites.count == 1 && core.settingsWrites[0].0 == "A")

    // Start a slow settings load on A, then switch to B before it finishes.
    let slowA = Gate()
    core.settingsGate = slowA
    let staleLoad = store.loadServerSettings()!
    await slowA.waitUntilStarted()

    store.connectProfile(b)
    let obsB = core.observers[1]
    // Cache, loading state, and permissions must all clear on server switch.
    precondition(store.serverSettingsJson == nil)
    precondition(!store.hasLoadedServerSettingsForActiveProfile)
    precondition(!store.isLoadingServerSettings)
    precondition(store.sessionPermissions == nil)
    precondition(!store.canEditServerSettings)

    // Releasing A's delayed settings load must not populate B's cache.
    core.settingsGate = nil
    slowA.finish()
    await staleLoad.value
    precondition(store.serverSettingsJson == nil && !store.hasLoadedServerSettingsForActiveProfile)

    // Writes to B are blocked until B is live, permitted, and has loaded its own settings.
    obsB.onConnectionChanged(state: .live(environmentId: "B", serverVersion: "1.0"))
    obsB.onSessionPermissionsUpdated(permissions: ["orchestration:read", "settings:write"])
    await drainObserver()
    precondition(store.updateServerSettings(patch: ["defaultAutoPull": true]) == nil)
    await store.loadServerSettings()?.value
    precondition(store.hasLoadedServerSettingsForActiveProfile)
    precondition(store.serverSettingsJson == #"{"defaultAutoPull":false}"#)
    await store.updateServerSettings(patch: ["defaultAutoPull": true])?.value
    precondition(core.settingsWrites.count == 2 && core.settingsWrites[1].0 == "B")

    // Verify worktree path takes precedence over project workspace root for Git/terminal/@search.
    var shell = store.sidebar
    shell.status = .live
    shell.projects = [.init(id: "p1", title: "App", workspaceRoot: "/repos/main", pinned: false, archived: false, activeThreadCount: 2)]
    shell.threads = [
        .init(id: "t-wt", projectId: "p1", title: "WT", status: "idle", isLiveRun: false, isUnread: false,
              pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
              pendingRequestKind: nil, latestMessagePreview: nil, branch: "feat/wt",
              worktreePath: "/repos/worktrees/feat-wt", visibleItemCount: 0, updatedAt: nil),
        .init(id: "t-root", projectId: "p1", title: "Root", status: "idle", isLiveRun: false, isUnread: false,
              pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
              pendingRequestKind: nil, latestMessagePreview: nil, branch: "main",
              worktreePath: nil, visibleItemCount: 0, updatedAt: nil),
    ]
    obsB.onSidebarUpdated(view: shell)
    await drainObserver()
    precondition(store.workspaceRoot(for: "t-wt") == "/repos/worktrees/feat-wt")
    precondition(store.checkoutTarget(for: "t-wt")?.isWorktree == true)
    precondition(store.workspaceRoot(for: "t-root") == "/repos/main")
    precondition(store.checkoutTarget(for: "t-root")?.isWorktree == false)
    precondition(store.workspaceRoot(for: "unknown-thread") == nil)

    // Detail worktreePath overrides sidebar worktreePath.
    await store.selectThread("t-wt")?.value
    let wtDetail = FfiThreadDetailViewModel(
        visitId: store.selectedVisitId!, threadId: "t-wt", title: "WT", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, modelLabel: nil, runtimeMode: nil, interactionMode: nil,
        branch: "feat/wt-updated", worktreePath: "/repos/worktrees/feat-wt-2", latestRunOutputChars: 0,
        rows: [], pendingRequests: [], hasMoreHistory: false, historyCursor: nil
    )
    obsB.onThreadUpdated(view: wtDetail)
    await drainObserver()
    precondition(store.workspaceRoot(for: "t-wt") == "/repos/worktrees/feat-wt-2")
    precondition(store.threadBranch(for: "t-wt") == "feat/wt-updated")

    // Pending attachments stay scoped to t-wt and do not leak to t-root.
    let visitWt = store.composer.visit!
    let shot = PendingImageAttachment(id: "img_1", name: "secret.png", mimeType: "image/png", data: Data([1, 2, 3]))
    precondition(store.appendAttachments([shot], on: visitWt))
    precondition(store.pendingAttachments(for: visitWt) == [shot])
    await store.selectThread("t-root")?.value
    let visitRoot = store.composer.visit!
    precondition(store.pendingAttachments(for: visitRoot).isEmpty)
    precondition(!store.appendAttachments([shot], on: visitWt))
}

@MainActor private func checkRichSendBoundToOriginatingEnvironment() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    let store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let obsA = core.observers[0]
    obsA.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    await drainObserver()

    await store.selectThread("t-a")?.value
    let visitA = store.composer.visit!
    store.editDraft("secret for A", on: visitA)
    let secretImage = PendingImageAttachment(id: "img_secret", name: "secret.png", mimeType: "image/png", data: Data([1, 2, 3]))
    precondition(store.appendAttachments([secretImage], on: visitA))

    // Queue a rich send on A, then switch to profile B before the scheduled Task executes.
    let queuedSend = store.submitRichMessage(
        on: visitA,
        text: "secret for A",
        dispatchMode: "start_immediately",
        targetRunId: nil
    )!
    store.connectProfile(b)
    await queuedSend.value
    precondition(core.rpcCalls.isEmpty, "queued rich upload must make zero calls after profile switch, got: \(core.rpcCalls)")
    precondition(core.dispatchedMessages.isEmpty, "queued rich send must not dispatch after profile switch")
    precondition(store.activeProfile == b && store.errorBanner == nil)

    // Also verify switching profile while A's attachment upload is in flight stops dispatch and never touches B.
    store.connectProfile(a)
    let obsA2 = core.observers[2]
    obsA2.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    await drainObserver()
    await store.selectThread("t-a")?.value
    let visitA2 = store.composer.visit!
    precondition(store.appendAttachments([secretImage], on: visitA2))

    let uploadGate = Gate()
    core.setRpcGate(uploadGate)
    let inFlightSend = store.submitRichMessage(
        on: visitA2,
        text: "in-flight A",
        dispatchMode: "start_immediately",
        targetRunId: nil
    )!
    await uploadGate.waitUntilStarted()
    store.connectProfile(b)
    let obsB = core.observers[3]
    core.setRpcGate(nil)
    uploadGate.finish()
    await inFlightSend.value
    precondition(core.rpcCalls.count == 1 && core.rpcCalls[0].env == "A")
    precondition(!core.rpcCalls.contains(where: { $0.env == "B" }))
    precondition(core.dispatchedMessages.isEmpty, "switching profile mid-upload must abort message dispatch")
    precondition(store.errorBanner == nil)

    // Normal rich send on B uploads and dispatches explicitly to B and clears the draft/attachments.
    obsB.onConnectionChanged(state: .live(environmentId: "B", serverVersion: "1.0"))
    await drainObserver()
    await store.selectThread("t-b")?.value
    let visitB = store.composer.visit!
    store.editDraft("hello B", on: visitB)
    let okImage = PendingImageAttachment(id: "img_b", name: "b.png", mimeType: "image/png", data: Data([4, 5, 6]))
    precondition(store.appendAttachments([okImage], on: visitB))
    await store.submitRichMessage(
        on: visitB,
        text: "hello B",
        dispatchMode: "queue_after_active",
        targetRunId: "run-1"
    )?.value
    precondition(core.rpcCalls.count == 2 && core.rpcCalls[1].env == "B" && core.rpcCalls[1].method == "assets.persistChatAttachments")
    precondition(core.dispatchedMessages.count == 1 && core.dispatchedMessages[0].env == "B" && core.dispatchedMessages[0].threadId == "t-b")
    precondition(core.dispatchedMessages[0].dispatchMode == "queue_after_active")
    precondition(store.pendingAttachments(for: visitB).isEmpty && store.composer.text.isEmpty)
}

@MainActor private func checkDraftDebounceAndLifecycleFlush() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault)
    // Use a long debounce so only explicit flushes (switch / quit) can persist before waitForPendingDraftSaves.
    let store = try ClientStore(
        core: core,
        credentials: vault,
        draftDebounceNanoseconds: 5_000_000_000,
        draftMaxWaitNanoseconds: 5_000_000_000
    )
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false,
              isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
              pendingRequestId: nil, pendingRequestKind: nil, latestMessagePreview: nil,
              branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("t1"), row("t2"), row("t3")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()

    // 1. Typing does not call saveDraft on the main thread; switching threads flushes asynchronously off-main.
    await store.selectThread("t1")?.value
    let v1 = store.composer.visit!
    store.editDraft("typing-1", on: v1)
    store.editDraft("typing-12", on: v1)
    precondition(core.draftSaveCount == 0 && core.draftSavesOnMain == 0)

    let switchGate = Gate()
    core.setDraftSaveGate(switchGate)
    let switchTask = store.selectThread("t2")!
    // selectThread must return immediately without blocking the main thread while SQLite is busy.
    await switchGate.waitUntilStarted()
    switchGate.finish()
    await switchTask.value
    precondition(core.savedDrafts["A:t1"] == "typing-12" && core.draftSavesOnMain == 0)
    let v2 = store.composer.visit!

    // 2. Pressing Return immediately after typing flushes off-main without blocking the main actor.
    observer.onThreadUpdated(view: FfiThreadDetailViewModel(
        visitId: store.selectedVisitId!, threadId: "t2", title: "t2", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, modelLabel: nil, runtimeMode: nil, interactionMode: nil,
        branch: nil, worktreePath: nil, latestRunOutputChars: 0,
        rows: [], pendingRequests: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    store.editDraft("send immediately", on: v2)
    let sendGate = Gate()
    core.setDraftSaveGate(sendGate)
    let sendTask = store.sendCurrentMessage(on: v2)!
    await sendGate.waitUntilStarted()
    precondition(store.sendCurrentMessage(on: v2) == nil)
    sendGate.finish()
    await sendTask.value
    precondition(core.sentMessages.count == 1 && core.sentMessages[0].thread == "t2" && core.sentMessages[0].text == "send immediately")
    precondition(core.draftSavesOnMain == 0 && core.savedDrafts["A:t2"] == "" && store.composer.text.isEmpty)

    // 3. A blocked finishRichSend clear queued after switching away drains on termination even with clean composers.
    await store.selectThread("t1")?.value
    let v1b = store.composer.visit!
    precondition(store.composer.text == "typing-12")
    store.editDraft("sent with image", on: v1b)
    let image = PendingImageAttachment(id: "img_clear", name: "shot.png", mimeType: "image/png", data: Data([7, 8, 9]))
    precondition(store.appendAttachments([image], on: v1b))
    let uploadGate = Gate()
    core.setRpcGate(uploadGate)
    let richSend = store.submitRichMessage(
        on: v1b, text: "sent with image", dispatchMode: "start_immediately", targetRunId: nil
    )!
    await uploadGate.waitUntilStarted()
    await store.selectThread("t2")?.value
    precondition(core.savedDrafts["A:t1"] == "sent with image")
    precondition(!store.composer.needsSave && !store.secondaryComposer.needsSave)

    let clearGate = Gate()
    core.setDraftSaveGate(clearGate)
    core.setRpcGate(nil)
    uploadGate.finish()
    await richSend.value
    await clearGate.waitUntilStarted()
    precondition(core.savedDrafts["A:t1"] == "sent with image")
    precondition(!store.composer.needsSave && !store.secondaryComposer.needsSave)
    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(25)) { clearGate.finish() }
    NotificationCenter.default.post(name: NSApplication.willTerminateNotification, object: nil)
    precondition(core.savedDrafts["A:t1"] == "")

    // 4. Unsaved primary & secondary drafts flush synchronously on NSApplication.willTerminateNotification.
    let v2b = store.composer.visit!
    await store.selectSecondaryThread("t3")?.value
    let v3 = store.secondaryComposer.visit!
    store.editDraft("before quit primary", on: v2b)
    store.editSecondaryDraft("before quit secondary", on: v3)
    precondition(core.savedDrafts["A:t2"] == "" && core.savedDrafts["A:t3"] == nil)

    NotificationCenter.default.post(name: NSApplication.willTerminateNotification, object: nil)
    precondition(core.savedDrafts["A:t2"] == "before quit primary")
    precondition(core.savedDrafts["A:t3"] == "before quit secondary")
    precondition(!store.composer.needsSave && !store.secondaryComposer.needsSave)
    store.disconnect()
}

@MainActor private func checkSendSelectionAndFailureRaces() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault)
    let store = try ClientStore(
        core: core,
        credentials: vault,
        draftDebounceNanoseconds: 5_000_000_000,
        draftMaxWaitNanoseconds: 5_000_000_000
    )
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false,
              isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
              pendingRequestId: nil, pendingRequestKind: nil, latestMessagePreview: nil,
              branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    func detail(_ id: String, visit: UInt64, runId: String?) -> FfiThreadDetailViewModel {
        .init(visitId: visit, threadId: id, title: id, status: .live, sequence: 1,
              activeRunId: runId, activeRunStatus: nil, modelLabel: nil, runtimeMode: nil, interactionMode: nil,
              branch: nil, worktreePath: nil, latestRunOutputChars: 0,
              rows: [], pendingRequests: [], hasMoreHistory: false, historyCursor: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("t1"), row("t2"), row("t3")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()

    // 1. Reserve text and steerRunId at Return, lock edits during flush, and run prepareMessage off-main.
    await store.selectThread("t2")?.value
    let v2 = store.composer.visit!
    observer.onThreadUpdated(view: detail("t2", visit: store.selectedVisitId!, runId: "run-steer"))
    await drainObserver()
    store.editDraft("steer me", on: v2)
    let saveGate = Gate()
    let prepGate = Gate()
    core.setDraftSaveGate(saveGate)
    core.setPrepareMessageGate(prepGate)
    let sendTask = store.sendCurrentMessage(on: v2)!
    precondition(store.composer.isSending)
    await saveGate.waitUntilStarted()
    // Typing and run changes after Return must not alter the reserved submission.
    store.editDraft("must not sneak into send", on: v2)
    precondition(store.composer.text == "steer me")
    observer.onThreadUpdated(view: detail("t2", visit: store.selectedVisitId!, runId: nil))
    await drainObserver()
    saveGate.finish()
    await prepGate.waitUntilStarted()
    precondition(core.prepareMessagesOnMain == 0)
    prepGate.finish()
    await sendTask.value
    precondition(core.sentMessages.count == 1)
    precondition(core.sentMessages[0].text == "steer me" && core.sentMessages[0].steerRunId == "run-steer")
    precondition(core.draftSavesOnMain == 0 && core.prepareMessagesOnMain == 0)

    // 2. Keep submission locked during !cleared recovery load so edits cannot be discarded.
    await store.selectThread("t1")?.value
    let v1 = store.composer.visit!
    observer.onThreadUpdated(view: detail("t1", visit: store.selectedVisitId!, runId: nil))
    await drainObserver()
    store.editDraft("keep locked", on: v1)
    let recoveryGate = Gate()
    core.setNextSendClearsDraft(false)
    core.setDraftLoadGate(recoveryGate)
    let uncleanedSend = store.sendCurrentMessage(on: v1)!
    await recoveryGate.waitUntilStarted()
    precondition(store.composer.isSending)
    store.editDraft("blocked during recovery", on: v1)
    precondition(store.composer.text == "keep locked")
    recoveryGate.finish()
    await uncleanedSend.value
    precondition(!store.composer.isSending && store.composer.text == "keep locked" && !store.composer.needsSave)
    precondition(store.errorBanner != nil)
    store.errorBanner = nil

    // 3. Re-selecting the already-selected destination cancels an in-flight switch (primary and secondary)
    //    and displayedSelectedThreadId reflects optimistic selection without snap-back.
    store.editDraft("stay on t1", on: v1)
    let primaryGate = Gate()
    core.setDraftSaveGate(primaryGate)
    let cancelledPrimary = store.selectThread("t2")!
    precondition(store.displayedSelectedThreadId == "t2" && store.selectedThreadId == "t1")
    await primaryGate.waitUntilStarted()
    precondition(store.selectThread("t1") == nil)
    precondition(store.displayedSelectedThreadId == "t1")
    primaryGate.finish()
    await cancelledPrimary.value
    precondition(store.selectedThreadId == "t1" && store.displayedSelectedThreadId == "t1" && store.composer.visit?.origin.thread == "t1")

    let secLoadGate = Gate()
    core.setDraftLoadGate(secLoadGate)
    let cancelledSecondary = store.selectSecondaryThread("t3")!
    await secLoadGate.waitUntilStarted()
    precondition(store.selectSecondaryThread(nil) == nil)
    secLoadGate.finish()
    await cancelledSecondary.value
    precondition(store.secondaryThreadId == nil && store.secondaryComposer.visit == nil)

    // 4. Disconnecting while prepareMessage is in flight aborts before dispatch.
    store.editDraft("abort before dispatch", on: v1)
    let abortPrepGate = Gate()
    core.setPrepareMessageGate(abortPrepGate)
    let abortedSend = store.sendCurrentMessage(on: v1)!
    await abortPrepGate.waitUntilStarted()
    let sentBeforeDisconnect = core.sentMessages.count
    store.disconnect()
    abortPrepGate.finish()
    await abortedSend.value
    precondition(core.sentMessages.count == sentBeforeDisconnect)

    // 5. Failing draft flush on disconnect surfaces an error AND retains the unsaved draft for recovery.
    store.connectProfile(a)
    let observer2 = core.observers[1]
    observer2.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer2.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("t1")?.value
    let v1Fail = store.composer.visit!
    store.editDraft("unsaved fail on disconnect", on: v1Fail)
    core.setNextDraftSaveFails(true)
    store.disconnect()
    await store.waitForPendingDraftSaves()
    precondition(store.errorBanner != nil)
    precondition(core.savedDrafts["A:t1"] == "abort before dispatch")

    store.connectProfile(a)
    let observer3 = core.observers[2]
    observer3.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer3.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("t1")?.value
    precondition(store.composer.text == "unsaved fail on disconnect" && store.composer.needsSave)
    await store.selectThread("t2")?.value
    precondition(core.savedDrafts["A:t1"] == "unsaved fail on disconnect")

    // 6. Send ACK completing during primary & secondary return switches reloads instead of restoring sent text.
    await store.selectThread("t1")?.value
    let vA = store.composer.visit!
    observer3.onThreadUpdated(view: detail("t1", visit: store.selectedVisitId!, runId: nil))
    await drainObserver()
    store.editDraft("already sent from A", on: vA)
    let ackGate = Gate()
    core.setSendDispatchGate(ackGate)
    let sendA = store.sendCurrentMessage(on: vA)!
    await ackGate.waitUntilStarted()
    await store.selectThread("t2")?.value
    let vB = store.composer.visit!

    let loadAGate = Gate()
    core.setDraftLoadGate(loadAGate)
    let returnToA = store.selectThread("t1")!
    await loadAGate.waitUntilStarted()
    store.editDraft("edit B during return", on: vB)
    let bFlushGate = Gate()
    core.setDraftSaveGate(bFlushGate)
    loadAGate.finish()
    await bFlushGate.waitUntilStarted()
    ackGate.finish()
    await sendA.value
    bFlushGate.finish()
    await returnToA.value
    precondition(store.selectedThreadId == "t1" && store.composer.text.isEmpty && !store.composer.needsSave)
    precondition(core.savedDrafts["A:t2"] == "edit B during return")

    // Same stale-ACK race on secondary pane.
    await store.selectSecondaryThread("t3")?.value
    let vSecA = store.secondaryComposer.visit!
    let secVisitId = UInt64(core.reserved.count)
    observer3.onThreadUpdated(view: detail("t3", visit: secVisitId, runId: nil))
    await drainObserver()
    store.editSecondaryDraft("already sent from sec", on: vSecA)
    let secAckGate = Gate()
    core.setSendDispatchGate(secAckGate)
    let sendSec = store.sendSecondaryMessage(on: vSecA)!
    await secAckGate.waitUntilStarted()
    await store.selectSecondaryThread("t2")?.value
    let vSecB = store.secondaryComposer.visit!

    let secLoadAGate = Gate()
    core.setDraftLoadGate(secLoadAGate)
    let returnSecToA = store.selectSecondaryThread("t3")!
    await secLoadAGate.waitUntilStarted()
    store.editSecondaryDraft("sec B edit during return", on: vSecB)
    let secBFlushGate = Gate()
    core.setDraftSaveGate(secBFlushGate)
    secLoadAGate.finish()
    await secBFlushGate.waitUntilStarted()
    secAckGate.finish()
    await sendSec.value
    secBFlushGate.finish()
    await returnSecToA.value
    precondition(store.secondaryThreadId == "t3" && store.secondaryComposer.text.isEmpty && !store.secondaryComposer.needsSave)
    precondition(core.savedDrafts["A:t2"] == "sec B edit during return")
    store.disconnect()
}

try await check()
try await checkPairing()
try await checkDualSessions()
try await checkSettingsPermissionsAndWorktree()
try await checkRichSendBoundToOriginatingEnvironment()
try await checkDraftDebounceAndLifecycleFlush()
try await checkSendSelectionAndFailureRaces()
print("Native connection, selection, settings, worktree, rich-send, draft-flush and durable pairing ownership checks passed.")
