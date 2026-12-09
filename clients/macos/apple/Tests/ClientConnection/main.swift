import Foundation

// Compile this harness instead of the platform credential adapter; no Keychain or network access.
struct StoredCredentials {
    var accessToken, tokenType: String
    var expiresAtEpochSecs: Int64?
    var dpopPrivateKeyPem, cfClientId, cfClientSecret: String?
}
@MainActor enum LoginKeychainStore {
    static var saved: [(String, String)] = []
    static var failSave = false
    static func load(for id: String) -> StoredCredentials? {
        guard id != "missing" else { return nil }
        return StoredCredentials(accessToken: "fixture", tokenType: "Bearer")
    }
    static func save(_ value: StoredCredentials, for id: String) throws {
        if failSave { throw CocoaError(.fileWriteUnknown) }
        saved.append((id, value.accessToken))
    }
}
extension FfiArchivedThread: Identifiable {}

private final class Gate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let resume = DispatchSemaphore(value: 0)
    func waitUntilStarted() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); resume.wait() }
    func finish() { resume.signal() }
}

private final class Core: T3ClientCore, @unchecked Sendable {
    var observers: [ClientObserver] = []
    let proposal = Gate(), web = Gate(), pairing = Gate()
    var preparedWrites = 0
    override func listProfiles() throws -> [FfiServerProfile] { [] }
    override func connect(environmentId: String, url: String, accessToken: String, expiresAtEpochSecs: Int64?,
                          dpopPrivateKeyPem: String?, cfClientId: String?, cfClientSecret: String?,
                          observer: ClientObserver) throws { observers.append(observer) }
    override func disconnect() {}
    override func prepareApproval(environmentId: String, threadId: String, requestId: String, decision: String,
                                  feedback: String?) throws -> PreparedThreadAction {
        preparedWrites += 1
        return PreparedThreadAction(noPointer: .init())
    }
    override func prepareThreadArchive(environmentId: String, threadId: String, archived: Bool) throws -> PreparedThreadAction {
        preparedWrites += 1
        return PreparedThreadAction(noPointer: .init())
    }
    override func dispatchPreparedThreadAction(action: PreparedThreadAction) throws {}
    override func pairServer(url: String, pairingToken: String, label: String, useDpop: Bool,
                             cfClientId: String?, cfClientSecret: String?) throws -> FfiPairedSession {
        pairing.hold()
        return .init(environmentId: "A", label: "old pairing", url: url, accessToken: "old",
                     tokenType: "Bearer", expiresAtEpochSecs: nil, dpopPrivateKeyPem: nil)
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
    override func prepareWebcodexRead(environmentId: String) throws -> PreparedWebcodexRead {
        precondition(environmentId == "A")
        return PreparedWebcodexRead(noPointer: .init())
    }
    override func getWebcodexOverview(read: PreparedWebcodexRead) throws -> FfiWebCodexOverview {
        web.hold()
        throw CocoaError(.fileReadUnknown)
    }
}

private func profile(_ id: String) -> FfiServerProfile {
    .init(environmentId: id, label: id, url: "https://fixture.invalid", cfAccessOrigin: nil,
          tokenType: "Bearer", updatedAtMs: 0)
}

@MainActor private func drainObserver() async {
    await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
}

@MainActor private func check() async throws {
    let core = Core(noPointer: .init())
    let store = try ClientStore(core: core)
    store.connectProfile(profile("A"))
    let first = core.observers[0], a1 = store.connectionGeneration
    var shell = store.sidebar
    shell.projects = [.init(id: "same", title: "Fixture A", workspaceRoot: "", pinned: false, archived: false, activeThreadCount: 1)]
    shell.hud.unreadThreadCount = 7
    shell.threads = [.init(id: "same", projectId: "same", title: "A row", status: "", isLiveRun: false,
        isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
        pendingRequestKind: nil, latestMessagePreview: nil, branch: nil, visibleItemCount: 0, updatedAt: nil)]
    let request = FfiPendingRequestCard(requestId: "request", threadId: "same", kind: "approval", prompt: nil,
        reason: nil, responseCapability: "", createdAt: "", options: [])
    let detail = FfiThreadDetailViewModel(threadId: "same", title: "A only", status: .empty, sequence: nil,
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
        precondition(store.webCodex == nil && !store.isLoadingWebCodex && store.proposalsProjectId == nil)
        precondition(store.errorBanner == nil && store.threadArchive == nil)
    }

    store.selectedThreadId = "same"
    queue(first, token: "current")
    await drainObserver()
    precondition(store.sidebar == shell && store.activeThread == detail && store.hostTelemetry == telemetry)
    precondition(store.providers == [config] && store.quotaAccounts == [quota])
    precondition(LoginKeychainStore.saved.map(\.1) == ["current"])

    let oldList = store.refreshProposals(projectId: "same")!, oldWeb = store.refreshWebCodex()!
    await core.proposal.waitUntilStarted(); await core.web.waitUntilStarted()
    store.searchQuery = "A secret filter"
    store.showDiffInspector = true
    queue(first, token: "late")
    store.connectProfile(profile("B")) // B has no cached or live snapshot.
    let second = core.observers[1]
    empty()
    precondition(a1 != store.connectionGeneration && store.searchQuery.isEmpty && !store.showDiffInspector)
    await drainObserver()
    empty()
    precondition(store.connectionState == .connecting && LoginKeychainStore.saved.map(\.1) == ["current"])

    // Reuse both IDs: environment string or thread equality alone must not authorize old work.
    queue(first, token: "first A")
    second.onConnectionChanged(state: .authRequired(reason: "old B"))
    store.connectProfile(profile("A"))
    store.selectedThreadId = "same"
    core.proposal.finish(); core.web.finish()
    await oldList.value; await oldWeb.value; await drainObserver()
    empty()
    precondition(a1 != store.connectionGeneration && store.connectionState == .connecting)
    precondition(LoginKeychainStore.saved.map(\.1) == ["current"])
    let latest = core.observers[2]
    latest.onTokenRenewed(environmentId: "B", accessToken: "wrong subject", expiresAtEpochSecs: nil)
    LoginKeychainStore.failSave = true
    latest.onTokenRenewed(environmentId: "A", accessToken: "not shown", expiresAtEpochSecs: nil)
    latest.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "2"))
    await drainObserver()
    precondition(store.errorBanner?.contains("Login Keychain") == true && store.errorBanner?.contains("not shown") == false)
    LoginKeychainStore.failSave = false
    queue(latest, token: "second A")
    await drainObserver()
    precondition(store.activeThread == detail && store.errorBanner == nil)
    precondition(LoginKeychainStore.saved.map(\.1) == ["current", "second A"])
    precondition(store.refreshProposals(projectId: "same", on: a1) == nil)
    precondition(store.refreshProposals(projectId: "no-such-project", on: store.connectionGeneration) == nil)
    store.respondApproval(threadId: "same", requestId: "request", decision: "decline", on: a1)
    store.setThreadArchived("same", archived: true, on: a1)
    precondition(core.preparedWrites == 0) // Same IDs exist in A2, but A1's controls are stale.
    store.respondApproval(threadId: "same", requestId: "request", decision: "decline", on: store.connectionGeneration)
    store.setThreadArchived("same", archived: true, on: store.connectionGeneration)
    precondition(core.preparedWrites == 2)
    let oldPair = Task { try await store.pairAndConnect(url: "https://fixture.invalid",
        pairingToken: "sample", label: "", useDpop: false, cfClientId: nil, cfClientSecret: nil) }
    await core.pairing.waitUntilStarted()
    queue(latest, token: "disconnected")
    store.disconnect()
    empty()
    await drainObserver()
    empty()
    core.pairing.finish()
    do { try await oldPair.value; preconditionFailure("stale pairing unexpectedly applied") } catch is CancellationError {}
    precondition(store.activeProfile == nil && store.connectionState == .disconnected)
    precondition(LoginKeychainStore.saved.map(\.1) == ["current", "second A"])
    store.connectProfile(profile("missing"))
    precondition(store.activeProfile == nil && store.sidebar.projects.isEmpty && store.showPairingSheet)
}

try await check()
print("Native connection reset, stale reads, observer and renewal ownership checks passed.")
