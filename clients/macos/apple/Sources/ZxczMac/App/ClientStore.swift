import AppKit
import Foundation
import Observation

enum ControlCenterTab: String, CaseIterable, Identifiable {
    case quota = "Quota & Host"
    case dispatch = "Dispatch"
    case webcodex = "WebCodex"
    var id: String { rawValue }
}

@Observable
@MainActor
final class ClientStore {
    private let core: T3ClientCore
    private var observerBridge: ObserverBridge?

    var profiles: [FfiServerProfile] = []
    var activeProfile: FfiServerProfile?
    var connectionState: FfiConnectionState = .disconnected
    var sidebar: FfiSidebarViewModel = FfiSidebarViewModel(
        status: .empty,
        snapshotSequence: nil,
        generation: 0,
        projects: [],
        threads: [],
        hud: FfiHudSummary(
            activeRunCount: 0,
            pendingApprovalCount: 0,
            pendingInputCount: 0,
            unreadThreadCount: 0
        )
    )
    var providers: [FfiProviderEntry] = []
    var quotaAccounts: [FfiQuotaAccount] = []
    var hostTelemetry: FfiHostTelemetry?

    var selectedThreadId: String?
    var activeThread: FfiThreadDetailViewModel?
    private(set) var composer = ComposerDraftState()

    var showPairingSheet: Bool = false
    var showNewThreadSheet: Bool = false
    var showCommandPalette: Bool = false
    var showDiffInspector: Bool = false
    var showControlCenter: Bool = false
    var controlCenterTab: ControlCenterTab = .quota

    private var diff = ThreadDiffState<FfiParsedDiff>()
    var activeDiff: FfiParsedDiff? { diff.value }
    var isLoadingDiff: Bool { diff.isLoading }

    var proposals: [FfiOptimizationProposal] = []
    var proposalsProjectId: String?
    var isLoadingProposals: Bool = false

    var webCodex: FfiWebCodexOverview?
    var isLoadingWebCodex: Bool = false

    var threadArchive: ThreadArchiveBrowser<FfiArchivedThread>? {
        willSet { threadArchive?.close() }
    }
    var showSettledThreads: Bool = false
    var searchQuery: String = ""
    var errorBanner: String?

    init() {
        let supportDir = FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first!
            .appendingPathComponent("zxczCodeMac", isDirectory: true)
        try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true)
        let dbPath = supportDir.appendingPathComponent("cache.sqlite").path
        self.core = try! T3ClientCore(cacheDbPath: dbPath)
        refreshProfiles()
        if let first = profiles.first {
            connectProfile(first)
        } else {
            showPairingSheet = true
        }
    }

    func openReleases() {
        if let url = URL(string: "https://github.com/pudding240611/zxcz-code/releases") {
            NSWorkspace.shared.open(url)
        }
    }

    func refreshProfiles() {
        profiles = (try? core.listProfiles()) ?? []
    }

    func renderMarkdown(itemId: String, text: String) -> [FfiRenderedBlock] {
        core.renderMarkdown(itemId: itemId, markdown: text)
    }

    func inspectServer(
        url: String,
        cfClientId: String?,
        cfClientSecret: String?
    ) async throws -> FfiServerDescriptor {
        let coreRef = self.core
        return try await Task.detached(priority: .userInitiated) {
            try coreRef.inspectServer(
                url: url,
                cfClientId: cfClientId,
                cfClientSecret: cfClientSecret
            )
        }.value
    }

    func pairAndConnect(
        url: String,
        pairingToken: String,
        label: String,
        useDpop: Bool,
        cfClientId: String?,
        cfClientSecret: String?
    ) async throws {
        let coreRef = self.core
        let paired = try await Task.detached(priority: .userInitiated) {
            try coreRef.pairServer(
                url: url,
                pairingToken: pairingToken,
                label: label,
                useDpop: useDpop,
                cfClientId: cfClientId,
                cfClientSecret: cfClientSecret
            )
        }.value

        let creds = StoredCredentials(
            accessToken: paired.accessToken,
            tokenType: paired.tokenType,
            expiresAtEpochSecs: paired.expiresAtEpochSecs,
            dpopPrivateKeyPem: paired.dpopPrivateKeyPem,
            cfClientId: cfClientId,
            cfClientSecret: cfClientSecret
        )
        try LoginKeychainStore.save(creds, for: paired.environmentId)
        refreshProfiles()
        if let profile = profiles.first(where: { $0.environmentId == paired.environmentId }) {
            connectProfile(profile)
        }
        showPairingSheet = false
    }

    func connectProfile(_ profile: FfiServerProfile) {
        guard let creds = LoginKeychainStore.load(for: profile.environmentId) else {
            errorBanner = "Missing Keychain credentials for \(profile.label). Please re-pair."
            showPairingSheet = true
            return
        }
        errorBanner = nil
        if activeProfile?.environmentId != profile.environmentId {
            guard saveEditedDraft() else { return }
            selectThread(nil)
        }
        diff.reset()
        threadArchive = nil
        activeProfile = profile
        let bridge = ObserverBridge(store: self, environmentId: profile.environmentId)
        observerBridge = bridge
        do {
            try core.connect(
                environmentId: profile.environmentId,
                url: profile.url,
                accessToken: creds.accessToken,
                expiresAtEpochSecs: creds.expiresAtEpochSecs,
                dpopPrivateKeyPem: creds.dpopPrivateKeyPem,
                cfClientId: creds.cfClientId,
                cfClientSecret: creds.cfClientSecret,
                observer: bridge
            )
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func reconnectNow() {
        errorBanner = nil
        do {
            try core.reconnectNow()
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func disconnect() {
        guard saveEditedDraft() else { return }
        selectThread(nil)
        diff.reset()
        threadArchive = nil
        core.disconnect()
        activeProfile = nil
        connectionState = .disconnected
    }

    func selectThread(_ threadId: String?) {
        let origin = threadId.flatMap { thread in
            activeProfile.map { ComposerDraftState.Origin(environment: $0.environmentId, thread: thread) }
        }
        guard composer.visit?.origin != origin, saveEditedDraft() else { return }
        let draft: String
        do {
            draft = try origin.flatMap { try core.loadDraft(environmentId: $0.environment, threadId: $0.thread) } ?? ""
        } catch {
            errorBanner = error.localizedDescription
            return
        }
        composer.open(origin, draft: draft)
        selectedThreadId = origin?.thread
        activeThread = nil
        diff.reset()
        guard let threadId = origin?.thread else { return }
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.openThread(threadId: threadId)
                try? coreRef.markThreadVisited(threadId: threadId)
            } catch {
                await MainActor.run {
                    self.errorBanner = error.localizedDescription
                }
            }
        }
    }

    func launchNewThread(
        projectId: String,
        title: String,
        providerInstanceId: String,
        driver: String,
        model: String,
        runtimeMode: String,
        interactionMode: String,
        initialMessage: String?
    ) async throws {
        let coreRef = self.core
        let newThreadId = try await Task.detached(priority: .userInitiated) {
            try coreRef.launchThread(
                projectId: projectId,
                title: title,
                providerInstanceId: providerInstanceId,
                driver: driver,
                model: model,
                runtimeMode: runtimeMode,
                interactionMode: interactionMode,
                initialMessage: initialMessage
            )
        }.value
        selectThread(newThreadId)
    }

    func setActiveThreadModel(providerInstanceId: String, driver: String, model: String) {
        guard let threadId = selectedThreadId else { return }
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.setThreadModel(
                    threadId: threadId,
                    providerInstanceId: providerInstanceId,
                    driver: driver,
                    model: model
                )
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func setActiveThreadInteractionMode(_ mode: String) {
        guard let threadId = selectedThreadId else { return }
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.setThreadInteractionMode(threadId: threadId, interactionMode: mode)
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func setActiveThreadRuntimeMode(_ mode: String) {
        guard let threadId = selectedThreadId else { return }
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.setThreadRuntimeMode(threadId: threadId, runtimeMode: mode)
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func refreshActiveDiff() {
        guard let threadId = selectedThreadId, let environmentId = activeProfile?.environmentId else {
            diff.reset()
            return
        }
        let request = diff.begin()
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            let result = Result {
                try coreRef.getFullThreadDiff(environmentId: environmentId, threadId: threadId)
            }
            await MainActor.run {
                if let message = self.diff.finish(request, result) {
                    self.errorBanner = message
                }
            }
        }
    }

    func refreshProposals(projectId: String? = nil, disposition: String? = nil) {
        let targetProject = projectId ?? proposalsProjectId ?? sidebar.projects.first?.id
        guard let targetProject else { return }
        proposalsProjectId = targetProject
        isLoadingProposals = true
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                let items = try coreRef.listOptimizationProposals(
                    projectId: targetProject,
                    disposition: disposition
                )
                await MainActor.run {
                    self.proposals = items
                    self.isLoadingProposals = false
                }
            } catch {
                await MainActor.run {
                    self.isLoadingProposals = false
                    self.errorBanner = error.localizedDescription
                }
            }
        }
    }

    func triageProposal(_ proposal: FfiOptimizationProposal, disposition: String) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.triageOptimizationProposal(
                    projectId: proposal.projectId,
                    proposalId: proposal.id,
                    expectedRevision: proposal.revision,
                    disposition: disposition
                )
                await MainActor.run {
                    self.refreshProposals(projectId: proposal.projectId)
                }
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func refreshWebCodex() {
        isLoadingWebCodex = true
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                let overview = try coreRef.getWebcodexOverview()
                await MainActor.run {
                    self.webCodex = overview
                    self.isLoadingWebCodex = false
                }
            } catch {
                await MainActor.run {
                    self.isLoadingWebCodex = false
                    self.errorBanner = error.localizedDescription
                }
            }
        }
    }

    func openControlCenter(_ tab: ControlCenterTab) {
        controlCenterTab = tab
        showControlCenter = true
        switch tab {
        case .dispatch: refreshProposals()
        case .webcodex: refreshWebCodex()
        case .quota: break
        }
    }

    func editDraft(_ text: String, on visit: ComposerDraftState.Visit?) {
        guard let visit, composer.edit(text, on: visit) else { return }
        _ = saveEditedDraft()
    }

    private func saveEditedDraft() -> Bool {
        guard composer.needsSave, let origin = composer.visit?.origin else { return true }
        do {
            try core.saveDraft(environmentId: origin.environment, threadId: origin.thread, text: composer.text)
            composer.saved()
            return true
        } catch {
            errorBanner = error.localizedDescription
            return false
        }
    }

    func sendCurrentMessage(on visit: ComposerDraftState.Visit?) {
        guard let visit, composer.visit == visit,
              activeProfile?.environmentId == visit.origin.environment,
              let thread = activeThread, thread.threadId == visit.origin.thread,
              saveEditedDraft(), let submission = composer.begin(on: visit) else { return }
        let coreRef = core
        let prepared: PreparedMessage
        do {
            prepared = try coreRef.prepareMessage(
                environmentId: visit.origin.environment, threadId: visit.origin.thread,
                text: submission.text, steerRunId: thread.activeRunId
            )
        } catch {
            composer.finish(submission, cleared: false)
            errorBanner = error.localizedDescription
            return
        }
        Task {
            do {
                let cleared = try await Task.detached(priority: .userInitiated) {
                    try coreRef.sendPreparedMessage(prepared: prepared)
                }.value
                guard composer.finish(submission, cleared: cleared), !cleared else { return }
                do {
                    let saved = try core.loadDraft(environmentId: visit.origin.environment, threadId: visit.origin.thread)
                    composer.reloadSaved(saved ?? "")
                } catch {
                    // Leave the recoverable text visible if the cache cannot be read.
                }
                errorBanner = "Message sent. The saved draft could not be cleared safely; check the conversation before sending again."
            } catch {
                if composer.finish(submission, cleared: false) { errorBanner = error.localizedDescription }
            }
        }
    }

    func interruptActiveRun() {
        guard let threadId = selectedThreadId, let runId = activeThread?.activeRunId else { return }
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.interruptRun(threadId: threadId, runId: runId)
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func respondApproval(threadId: String, requestId: String, decision: String, feedback: String? = nil) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            do {
                try coreRef.respondApproval(
                    threadId: threadId,
                    requestId: requestId,
                    decision: decision,
                    feedback: feedback
                )
            } catch {
                await MainActor.run { self.errorBanner = error.localizedDescription }
            }
        }
    }

    func setThreadPinned(_ threadId: String, pinned: Bool) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            try? coreRef.setThreadPinned(threadId: threadId, pinned: pinned)
        }
    }

    func setThreadSettled(_ threadId: String, settled: Bool) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            try? coreRef.setThreadSettled(threadId: threadId, settled: settled)
        }
    }

    func openThreadArchive() {
        guard let profile = activeProfile else { return }
        do {
            let access = try core.threadArchive(environmentId: profile.environmentId)
            threadArchive = ThreadArchiveBrowser(serverLabel: profile.label, fetch: {
                try await Task.detached(priority: .userInitiated) { try access.list() }.value
            }, unarchive: { id in
                try await Task.detached(priority: .userInitiated) { try access.restore(threadId: id) }.value
            })
        } catch {
            errorBanner = error.localizedDescription
        }
    }

    func setThreadArchived(_ threadId: String, archived: Bool) {
        let coreRef = self.core
        Task.detached(priority: .userInitiated) {
            try? coreRef.setThreadArchived(threadId: threadId, archived: archived)
        }
    }

    func openSelectedThreadInBrowser() {
        guard let base = activeProfile?.url.trimmingCharacters(in: CharacterSet(charactersIn: "/")) else {
            return
        }
        let target: String
        if let tid = selectedThreadId,
           let encoded = tid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) {
            target = "\(base)/\(encoded)"
        } else {
            target = base
        }
        if let url = URL(string: target) {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: - Observer callbacks (MainActor)

    fileprivate func handleConnectionChanged(_ state: FfiConnectionState) {
        connectionState = state
        switch state {
        case .cfAccessBlocked(let status):
            errorBanner = "Cloudflare Access blocked the connection (HTTP \(status)). Check your Service Token."
        case .authRequired(let reason):
            errorBanner = "Authentication expired: \(reason). Please re-pair."
        case .live:
            errorBanner = nil
        default:
            break
        }
    }

    fileprivate func handleTokenRenewed(environmentId: String, accessToken: String, expiresAt: Int64?) {
        guard var existing = LoginKeychainStore.load(for: environmentId) else { return }
        existing.accessToken = accessToken
        existing.expiresAtEpochSecs = expiresAt
        try? LoginKeychainStore.save(existing, for: environmentId)
    }

    fileprivate func handleSidebarUpdated(_ view: FfiSidebarViewModel) {
        sidebar = view
    }

    fileprivate func handleThreadUpdated(_ view: FfiThreadDetailViewModel, environmentId: String) {
        if activeProfile?.environmentId == environmentId, view.threadId == selectedThreadId {
            activeThread = view
        }
    }

    fileprivate func handleConfigUpdated(providers: [FfiProviderEntry], quotaAccounts: [FfiQuotaAccount]) {
        self.providers = providers
        self.quotaAccounts = quotaAccounts
    }

    fileprivate func handleTelemetryUpdated(_ telemetry: FfiHostTelemetry) {
        self.hostTelemetry = telemetry
    }
}

private final class ObserverBridge: ClientObserver, @unchecked Sendable {
    private weak var store: ClientStore?

    private let environmentId: String

    init(store: ClientStore, environmentId: String) {
        self.environmentId = environmentId
        self.store = store
    }

    func onConnectionChanged(state: FfiConnectionState) {
        Task { @MainActor [weak store] in
            store?.handleConnectionChanged(state)
        }
    }

    func onTokenRenewed(environmentId: String, accessToken: String, expiresAtEpochSecs: Int64?) {
        Task { @MainActor [weak store] in
            store?.handleTokenRenewed(
                environmentId: environmentId,
                accessToken: accessToken,
                expiresAt: expiresAtEpochSecs
            )
        }
    }

    func onSidebarUpdated(view: FfiSidebarViewModel) {
        Task { @MainActor [weak store] in
            store?.handleSidebarUpdated(view)
        }
    }

    func onThreadUpdated(view: FfiThreadDetailViewModel) {
        Task { @MainActor [weak store, environmentId] in
            store?.handleThreadUpdated(view, environmentId: environmentId)
        }
    }

    func onConfigUpdated(providers: [FfiProviderEntry], quotaAccounts: [FfiQuotaAccount]) {
        Task { @MainActor [weak store] in
            store?.handleConfigUpdated(providers: providers, quotaAccounts: quotaAccounts)
        }
    }

    func onTelemetryUpdated(telemetry: FfiHostTelemetry) {
        Task { @MainActor [weak store] in
            store?.handleTelemetryUpdated(telemetry)
        }
    }
}
