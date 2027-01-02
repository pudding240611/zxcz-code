import AppKit
import Foundation
import Observation

enum ControlCenterTab: String, CaseIterable, Identifiable {
    case quota = "Quota & Host"
    case dispatch = "Dispatch"
    var id: String { rawValue }
}

enum MainDestination: String, CaseIterable, Identifiable {
    case chat = "Chat"
    case usage = "Usage"
    case pullRequests = "PRs"
    case issues = "Issues"
    case workflows = "Workflows"
    case scheduledTasks = "Tasks"

    var id: Self { self }

    var symbol: String {
        switch self {
        case .chat: return "bubble.left.and.bubble.right"
        case .usage: return "chart.bar.xaxis"
        case .pullRequests: return "arrow.triangle.pull"
        case .issues: return "exclamationmark.circle"
        case .workflows: return "flowchart"
        case .scheduledTasks: return "clock.arrow.2.circlepath"
        }
    }
}

final class PairingAttempt: @unchecked Sendable {
    fileprivate let presentation, generation: UUID
    private let lock = NSLock()
    private var mayStart = true

    fileprivate init(presentation: UUID, generation: UUID) {
        self.presentation = presentation
        self.generation = generation
    }

    fileprivate func start() throws {
        try lock.withLock {
            guard mayStart else { throw CancellationError() }
            mayStart = false
        }
    }

    fileprivate func invalidate() { lock.withLock { mayStart = false } }
}

struct ThreadProviderErrorFingerprint: Hashable, Sendable {
    let environmentId: String
    let threadId: String
    let eventKey: String
}

/// Process-wide registry of projected provider errors that have already been recovered or
/// dismissed, shared across the main window and detached thread windows so closing and
/// reopening a detached window does not re-pop a historical error. Tests can inject an
/// isolated instance to avoid cross-test interference.
@MainActor
final class ConsumedProviderErrorRegistry {
    static let shared = ConsumedProviderErrorRegistry()
    private var consumed: Set<ThreadProviderErrorFingerprint> = []
    private var insertionOrder: [ThreadProviderErrorFingerprint] = []
    private let maxEntries = 512

    func contains(_ fingerprint: ThreadProviderErrorFingerprint) -> Bool {
        consumed.contains(fingerprint)
    }

    func record(_ fingerprint: ThreadProviderErrorFingerprint) {
        guard consumed.insert(fingerprint).inserted else { return }
        insertionOrder.append(fingerprint)
        if insertionOrder.count > maxEntries {
            let evicted = insertionOrder.removeFirst()
            consumed.remove(evicted)
        }
    }
}

private final class NotificationToken: @unchecked Sendable {
    private let observer: NSObjectProtocol
    init(_ observer: NSObjectProtocol) { self.observer = observer }
    deinit { NotificationCenter.default.removeObserver(observer) }
}

private final class PersistedDraftVersions: @unchecked Sendable {
    private let lock = NSLock()
    private var latestByOrigin: [ComposerDraftState.Origin: ComposerDraftState.DraftVersion] = [:]

    var count: Int {
        lock.withLock { latestByOrigin.count }
    }

    func record(_ version: ComposerDraftState.DraftVersion) {
        lock.withLock {
            let origin = version.visit.origin
            if let existing = latestByOrigin[origin], existing.isAtLeastAsNew(as: version) {
                return
            }
            latestByOrigin[origin] = version
        }
    }

    func hasPersistedAtLeast(_ version: ComposerDraftState.DraftVersion) -> Bool {
        lock.withLock {
            guard let existing = latestByOrigin[version.visit.origin] else { return false }
            return existing.isAtLeastAsNew(as: version)
        }
    }

    func retainOnly(_ origins: Set<ComposerDraftState.Origin>) {
        lock.withLock {
            if origins.isEmpty {
                latestByOrigin.removeAll()
            } else {
                latestByOrigin = latestByOrigin.filter { origins.contains($0.key) }
            }
        }
    }
}

@Observable
@MainActor
final class ThreadLiveTelemetryStore {
    private(set) var activeSequence: UInt64?
    private(set) var activeLatestRunOutputChars: UInt64 = 0
    private(set) var activeTelemetry: FfiTurnTelemetry?
    private(set) var activeDisplayModelLabel: String?

    private(set) var secondarySequence: UInt64?
    private(set) var secondaryLatestRunOutputChars: UInt64 = 0
    private(set) var secondaryTelemetry: FfiTurnTelemetry?
    private(set) var secondaryDisplayModelLabel: String?

    func update(primary: FfiThreadDetailViewModel?) {
        let nextSeq = primary?.sequence
        let nextChars = primary?.latestRunOutputChars ?? 0
        let nextTel = primary?.telemetry
        let nextModel = primary.flatMap { $0.telemetry.measuredModel ?? $0.modelLabel }
        if activeSequence != nextSeq { activeSequence = nextSeq }
        if activeLatestRunOutputChars != nextChars { activeLatestRunOutputChars = nextChars }
        if activeTelemetry != nextTel { activeTelemetry = nextTel }
        if activeDisplayModelLabel != nextModel { activeDisplayModelLabel = nextModel }
    }

    func update(secondary: FfiThreadDetailViewModel?) {
        let nextSeq = secondary?.sequence
        let nextChars = secondary?.latestRunOutputChars ?? 0
        let nextTel = secondary?.telemetry
        let nextModel = secondary.flatMap { $0.telemetry.measuredModel ?? $0.modelLabel }
        if secondarySequence != nextSeq { secondarySequence = nextSeq }
        if secondaryLatestRunOutputChars != nextChars { secondaryLatestRunOutputChars = nextChars }
        if secondaryTelemetry != nextTel { secondaryTelemetry = nextTel }
        if secondaryDisplayModelLabel != nextModel { secondaryDisplayModelLabel = nextModel }
    }
}

/// Monotonic cancellation-fenced quota rate-limit wait state (CodeNomad `quota_wait.rs`-inspired).
struct QuotaWaitState: Equatable, Sendable {
    let token: UInt64
    let environmentId: String
    let threadId: String
    let providerLabel: String
    let retryAt: Date
    let reason: String
    let pendingText: String?
    let dispatchMode: String
    let targetRunId: String?
    let secondary: Bool
}

enum QuotaWaitParser {
    static func parseRateLimit(errorMessage: String, now: Date = Date()) -> (retryAt: Date, reason: String)? {
        let lower = errorMessage.lowercased()
        let isRateLimit = lower.contains("429")
            || lower.contains("rate limit")
            || lower.contains("rate_limit")
            || lower.contains("quota")
            || lower.contains("too many requests")
            || lower.contains("resource_exhausted")
            || lower.contains("overloaded")
        guard isRateLimit else { return nil }

        // Extract explicit retry delay when present (e.g. "retry after 45s", "try again in 2m", "30 seconds").
        var baseSeconds: TimeInterval = 45
        if let regex = try? NSRegularExpression(
            pattern: "(?:retry[- ]?after|try again in|wait|in)\\s+(\\d+)\\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes)?",
            options: [.caseInsensitive]
        ) {
            let ns = errorMessage as NSString
            if let match = regex.firstMatch(in: errorMessage, range: NSRange(location: 0, length: ns.length)),
               match.numberOfRanges >= 2 {
                let rawNum = ns.substring(with: match.range(at: 1))
                if let val = Double(rawNum), val > 0 {
                    let unit = match.range(at: 2).location != NSNotFound
                        ? ns.substring(with: match.range(at: 2)).lowercased()
                        : "s"
                    let multiplier: TimeInterval = unit.hasPrefix("m") ? 60 : 1
                    baseSeconds = min(max(val * multiplier, 5), 3600)
                }
            }
        }
        // Staggered wakeup jitter (1...5s) prevents multi-thread thundering herd on quota reset.
        let jitter = TimeInterval(1 + (abs(errorMessage.hashValue) % 5))
        return (now.addingTimeInterval(baseSeconds + jitter), errorMessage)
    }
}

@Observable
@MainActor
final class ClientStore {
    let core: ZxczClientCore
    private let credentials: LoginKeychainStore
    private let draftWriterQueue: DispatchQueue
    private let persistedDraftVersions: PersistedDraftVersions
    private let primaryDraftDebouncer: DraftSaveDebouncer
    private let secondaryDraftDebouncer: DraftSaveDebouncer
    @ObservationIgnored private var willTerminateToken: NotificationToken?
    @ObservationIgnored private var primarySelectionToken: UInt64 = 0
    @ObservationIgnored private var secondarySelectionToken: UInt64 = 0
    @ObservationIgnored private var latestSavedByOrigin: [ComposerDraftState.Origin: ComposerDraftState.DraftVersion] = [:]
    @ObservationIgnored private var unpersistedDraftsByOrigin: [ComposerDraftState.Origin: ComposerDraftState.PendingSave] = [:]
    @ObservationIgnored private var draftClearEpoch: UInt64 = 0
    private(set) var pairingPresentation: UUID?
    private var pairingAttempt: PairingAttempt? {
        willSet { pairingAttempt?.invalidate() }
    }
    private(set) var selectedVisitId: UInt64?
    private(set) var connectionGeneration = UUID()
    private var credentialWarning: String?

    var onSidebarUpdated: (@MainActor (FfiSidebarViewModel) -> Void)?
    var onAttentionEvents: (@MainActor ([FfiAttentionEvent], String) -> Void)?
    var onLiveEnvironmentConnected: (@MainActor (String) -> Void)?
    var onServerTimeZoneUpdated: (@MainActor (String?) -> Void)?
    var serverTimeZone: String?
    var profiles: [FfiServerProfile] = []
    var activeProfile: FfiServerProfile?
    var connectionState: FfiConnectionState = .disconnected
    private static let emptySidebar = FfiSidebarViewModel(status: .empty, snapshotSequence: nil, generation: 0,
        projects: [], threads: [], hud: FfiHudSummary(activeRunCount: 0, pendingApprovalCount: 0,
        pendingInputCount: 0, unreadThreadCount: 0))
    var sidebar = ClientStore.emptySidebar
    private(set) var projectsById: [String: FfiProjectRow] = [:]
    private(set) var threadsById: [String: FfiThreadRow] = [:]
    private(set) var settledActiveThreadCount: Int = 0
    private(set) var liveActiveThreadCount: Int = 0
    private(set) var attentionActiveThreadCount: Int = 0
    private(set) var unreadActiveThreadCount: Int = 0
    @ObservationIgnored private var sidebarSnapshotVersion: UInt64 = 0
    @ObservationIgnored private var sidebarGroupCache = SidebarGroupCache<FfiProjectRow, FfiThreadRow>()
    private(set) var sidebarSections: [SidebarProjectSection<FfiProjectRow, FfiThreadRow>] = []
    var sidebarGroupRebuildCount: UInt64 { sidebarGroupCache.rebuildCount }
    var providers: [FfiProviderEntry] = []
    var quotaAccounts: [FfiQuotaAccount] = []
    private(set) var serverKeybindings: [FfiResolvedKeybinding] = []
    private(set) var resolvedMenuBindings: [ResolvedMenuBinding] = MenuShortcutResolver.resolve(serverRules: [])
    private(set) var resolvedMenuBindingsById: [String: ResolvedMenuBinding] = MenuShortcutResolver.resolveById(serverRules: [])
    var hostTelemetry: FfiHostTelemetry?
    let liveTelemetry = ThreadLiveTelemetryStore()

    var persistedDraftVersionCount: Int { persistedDraftVersions.count }

    var selectedThreadId: String?
    private(set) var pendingSelectedThreadId: String??
    var isSwitchingPrimaryThread: Bool { pendingSelectedThreadId != nil }
    var actionableSelectedThreadId: String? {
        guard pendingSelectedThreadId == nil else { return nil }
        return selectedThreadId
    }
    var displayedSelectedThreadId: String? {
        if let pending = pendingSelectedThreadId { return pending }
        return selectedThreadId
    }
    @ObservationIgnored private var latestActiveThread: FfiThreadDetailViewModel?
    private var structuralActiveThread: FfiThreadDetailViewModel?
    var activeThread: FfiThreadDetailViewModel? {
        get {
            _ = structuralActiveThread
            return latestActiveThread
        }
        set {
            latestActiveThread = newValue
            structuralActiveThread = newValue
            liveTelemetry.update(primary: newValue)
        }
    }
    let activeThreadRows = ThreadRowStore<FfiTranscriptRow>()
    var activeThreadRowIndexCount: Int { activeThreadRows.indexCount }
    private(set) var composer = ComposerDraftState()
    private(set) var primaryAttachments = ComposerAttachmentStore<PendingImageAttachment>()
    private(set) var outboxByThread: [String: [ComposerOutboxEntry]] = [:]
    private(set) var quotaWaitByThread: [String: QuotaWaitState] = [:]
    @ObservationIgnored private var quotaWaitFenceToken: UInt64 = 0
    @ObservationIgnored private var quotaWaitTasks: [String: Task<Void, Never>] = [:]
    private(set) var secondaryThreadId: String?
    private(set) var pendingSecondaryThreadId: String??
    var isSwitchingSecondaryThread: Bool { pendingSecondaryThreadId != nil }
    var displayedSecondaryThreadId: String? {
        if let pending = pendingSecondaryThreadId { return pending }
        return secondaryThreadId
    }
    @ObservationIgnored private var latestSecondaryThread: FfiThreadDetailViewModel?
    private var structuralSecondaryThread: FfiThreadDetailViewModel?
    private(set) var secondaryThread: FfiThreadDetailViewModel? {
        get {
            _ = structuralSecondaryThread
            return latestSecondaryThread
        }
        set {
            latestSecondaryThread = newValue
            structuralSecondaryThread = newValue
            liveTelemetry.update(secondary: newValue)
        }
    }
    let secondaryThreadRows = ThreadRowStore<FfiTranscriptRow>()
    var secondaryThreadRowIndexCount: Int { secondaryThreadRows.indexCount }
    private(set) var secondaryComposer = ComposerDraftState()
    private(set) var secondaryAttachments = ComposerAttachmentStore<PendingImageAttachment>()
    private(set) var primaryError: String? {
        didSet {
            if primaryError == nil {
                primaryAuthErrorState = nil
                primaryActiveProjectedProviderError = nil
            }
        }
    }
    private(set) var secondaryError: String? {
        didSet {
            if secondaryError == nil {
                secondaryAuthErrorState = nil
                secondaryActiveProjectedProviderError = nil
            }
        }
    }
    private(set) var primaryAuthErrorState: BoundPaneAuthErrorState?
    private(set) var secondaryAuthErrorState: BoundPaneAuthErrorState?
    private struct ObservedProjectedError: Equatable {
        let visitId: UInt64
        let fingerprint: ThreadProviderErrorFingerprint
    }
    private struct ActiveProjectedProviderError: Equatable {
        let fingerprint: ThreadProviderErrorFingerprint
        let originProviderInstanceId: String
        let message: String
        let isAuthExpiry: Bool
    }
    @ObservationIgnored private var primaryObservedProjectedError: ObservedProjectedError?
    @ObservationIgnored private var secondaryObservedProjectedError: ObservedProjectedError?
    @ObservationIgnored private var primaryActiveProjectedProviderError: ActiveProjectedProviderError?
    @ObservationIgnored private var secondaryActiveProjectedProviderError: ActiveProjectedProviderError?
    @ObservationIgnored private let consumedProviderErrors: ConsumedProviderErrorRegistry
    private(set) var isLoadingOlderHistory = false
    private(set) var isLoadingOlderSecondaryHistory = false
    private(set) var olderHistoryError: String?
    private(set) var olderSecondaryHistoryError: String?
    private var inFlightOlderHistoryKey: String?
    private var inFlightSecondaryOlderHistoryKey: String?
    private struct PendingThreadError: Equatable {
        let message: String
        let originProviderInstanceId: String?
    }
    private var pendingThreadErrors: [ComposerDraftState.Origin: PendingThreadError] = [:]
    private struct PendingModelSwitch: Equatable {
        let id: UUID
        let providerInstanceId: String
        let driver: String
        let model: String
        /// False for option edits: they keep the same model, so a matching model proves nothing.
        let confirmsOnMatch: Bool
        let initiatedVisitId: UInt64?
        var acknowledged: Bool = false
        var acknowledgedSequence: UInt64?
    }
    private var pendingModelSwitches: [ComposerDraftState.Origin: PendingModelSwitch] = [:]
    var isActiveThreadModelSwitchPending: Bool {
        composer.visit.map { pendingModelSwitches[$0.origin] != nil } ?? false
    }
    /// The server replaces the whole selection, so a switch must wait for an in-flight option edit.
    var isActiveThreadOptionEditPending: Bool {
        composer.visit.flatMap { pendingModelSwitches[$0.origin] }.map { !$0.confirmsOnMatch } ?? false
    }
    struct LoadedCheckpointDiff: Sendable {
        let parsed: FfiParsedDiff
        let notice: DiffNoticeMetadata
    }

    private var secondaryVisitId: UInt64?
    private var secondaryDiffState = ThreadDiffState<LoadedCheckpointDiff>()
    var secondaryDiff: FfiParsedDiff? { secondaryDiffState.value?.parsed }
    var secondaryDiffNotice: DiffNoticeMetadata { secondaryDiffState.value?.notice ?? .none }
    var isLoadingSecondaryDiff: Bool { secondaryDiffState.isLoading }

    var showPairingSheet = false {
        didSet {
            guard showPairingSheet != oldValue else { return }
            pairingAttempt = nil
            pairingPresentation = showPairingSheet ? UUID() : nil
        }
    }
    var showNewThreadSheet: Bool = false
    var newThreadDefaultProjectId: String? = nil
    var showNewProjectSheet: Bool = false
    var showCommandPalette: Bool = false
    var showQuickSwitcher: Bool = false
    var showApprovalsInbox: Bool = false
    var showMultiModelSheet: Bool = false
    var showGridMonitor: Bool = false
    var showTranscriptFind: Bool = false
    var showDiffInspector: Bool = false
    var showControlCenter: Bool = false
    var controlCenterTab: ControlCenterTab = .quota
    var mainDestination: MainDestination = .chat

    private var diff = ThreadDiffState<LoadedCheckpointDiff>()
    var activeDiff: FfiParsedDiff? { diff.value?.parsed }
    var activeDiffNotice: DiffNoticeMetadata { diff.value?.notice ?? .none }
    var isLoadingDiff: Bool { diff.isLoading }

    var proposals: [FfiOptimizationProposal] = []
    var proposalsProjectId: String?
    private var proposalsRequest: UUID?
    private var proposalDisposition: String?
    var isLoadingProposals: Bool { proposalsRequest != nil }

    var threadArchive: ThreadArchiveBrowser<FfiArchivedThread>? {
        willSet { threadArchive?.close() }
    }
    var showSettledThreads: Bool = false {
        didSet {
            guard showSettledThreads != oldValue else { return }
            rebuildSidebarIndexes()
            refreshSidebarSections()
        }
    }
    var sidebarFilter: SidebarThreadFilter = .all {
        didSet {
            guard sidebarFilter != oldValue else { return }
            refreshSidebarSections()
        }
    }
    var searchQuery: String = "" {
        didSet {
            guard searchQuery != oldValue else { return }
            refreshSidebarSections()
        }
    }
    var errorBanner: String?
    var diffError: String?
    var secondaryDiffError: String?
    private(set) var retryingRemoteStopThreadIds: Set<String> = []
    private(set) var serverSettingsCache = ServerSettingsCache()
    var serverSettingsJson: String? { serverSettingsCache.rawJson }
    var decodedServerSettings: DecodedServerSettings { serverSettingsCache.decoded }
    var serverSettingsDecodeCount: UInt64 { serverSettingsCache.decodeCount }
    private(set) var serverSettingsEnvironmentId: String?
    private var serverSettingsRequestId: UUID?
    var isLoadingServerSettings: Bool = false
    var serverSettingsError: String?
    var isRefreshingProviders: Bool = false
    var isRefreshingQuotaLimits: Bool = false
    @ObservationIgnored private var lastQuotaLimitsRefreshAt: Date?
    @ObservationIgnored private var quotaLimitsRefreshTask: Task<Void, Never>?
    private(set) var sessionPermissions: Set<String>?

    var isLiveConnection: Bool {
        if case .live(let environment, _) = connectionState {
            return activeProfile?.environmentId == environment
        }
        return false
    }

    var hasLoadedServerSettingsForActiveProfile: Bool {
        guard let environmentId = activeProfile?.environmentId else { return false }
        return serverSettingsEnvironmentId == environmentId && serverSettingsJson != nil
    }

    var preferredDefaultRuntimeMode: String {
        guard hasLoadedServerSettingsForActiveProfile else { return "approval-required" }
        let mode = decodedServerSettings.string("defaultRuntimeMode", fallback: "approval-required")
        switch mode {
        case "approval-required", "auto-accept-edits", "auto", "full-access":
            return mode
        default:
            return "approval-required"
        }
    }

    var canWriteServerSettings: Bool {
        sessionPermissions?.contains("settings:write") == true
    }

    var canReadServerAccess: Bool {
        sessionPermissions?.contains("access:read") == true
    }

    var pendingSettingsSection: String?
    var pendingProviderAuthInstanceId: String?
    var pendingProviderAuthOpenSheet: Bool = false
    var pendingProviderAuthAutoStart: Bool = false

    var canEditServerSettings: Bool {
        isLiveConnection && hasLoadedServerSettingsForActiveProfile && !isLoadingServerSettings && canWriteServerSettings
    }

    var canManageServerProviders: Bool {
        isLiveConnection && hasLoadedServerSettingsForActiveProfile && !isLoadingServerSettings && (sessionPermissions?.contains("providers:manage") == true)
    }

    /// Direct provider auth/install RPCs only require a live connection and `providers:manage`,
    /// so thread-level re-authentication works even before opening Settings.
    var canOperateServerProviders: Bool {
        isLiveConnection && (sessionPermissions?.contains("providers:manage") == true)
    }

    var providerOperateDisabledReason: String? {
        if activeProfile == nil {
            return "Connect to a paired server to manage provider authentication."
        }
        if !isLiveConnection {
            return "Waiting for a live connection before authenticating providers."
        }
        if sessionPermissions == nil {
            return "Checking session permissions…"
        }
        if sessionPermissions?.contains("providers:manage") != true {
            return "Read-only session: authenticating providers requires the providers:manage permission."
        }
        return nil
    }

    var providersRequiringReauth: [FfiProviderEntry] {
        providers.filter(\.isReauthRequired)
    }

    func resolvedProviderInstanceId(forThread thread: FfiThreadDetailViewModel?) -> String? {
        guard let thread else { return nil }
        let candidateId = thread.modelSelection?.instanceId ?? thread.providerInstanceId
        guard let candidateId, !candidateId.isEmpty else { return nil }
        return candidateId
    }

    func provider(forThread thread: FfiThreadDetailViewModel?) -> FfiProviderEntry? {
        guard let candidateId = resolvedProviderInstanceId(forThread: thread) else { return nil }
        return providers.first(where: { $0.instanceId == candidateId })
    }

    func requestProviderSettings(
        focusInstanceId: String? = nil,
        openAuthSheet: Bool = false,
        autoStartAuth: Bool = false
    ) {
        pendingSettingsSection = "serverProviders"
        pendingProviderAuthInstanceId = focusInstanceId
        pendingProviderAuthOpenSheet = focusInstanceId != nil && (openAuthSheet || autoStartAuth)
        pendingProviderAuthAutoStart = focusInstanceId != nil && autoStartAuth
    }

    var serverSettingsWriteDisabledReason: String? {
        if activeProfile == nil {
            return "Connect to a paired server to view and edit server settings."
        }
        if !isLiveConnection {
            return "Waiting for a live connection before editing server settings."
        }
        if isLoadingServerSettings || !hasLoadedServerSettingsForActiveProfile {
            return "Loading server settings…"
        }
        if sessionPermissions == nil {
            return "Checking session permissions…"
        }
        if !canWriteServerSettings {
            return "Read-only session: editing server settings requires the settings:write permission."
        }
        return nil
    }

    nonisolated static func openLocalCore() throws -> ZxczClientCore {
        let manager = FileManager.default
        guard let support = manager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw CocoaError(.fileNoSuchFile)
        }
        let supportDir = support.appendingPathComponent("zxczCodeMac", isDirectory: true)
        try manager.createDirectory(at: supportDir, withIntermediateDirectories: true)
        let dbPath = supportDir.appendingPathComponent("cache.sqlite").path
        return try ZxczClientCore(cacheDbPath: dbPath)
    }

    #if canImport(Security)
    convenience init(
        core: ZxczClientCore,
        autoConnectFirstProfile: Bool = true,
        consumedProviderErrors: ConsumedProviderErrorRegistry? = nil
    ) throws {
        try self.init(
            core: core,
            credentials: .system,
            autoConnectFirstProfile: autoConnectFirstProfile,
            consumedProviderErrors: consumedProviderErrors
        )
    }
    #endif

    init(
        core: ZxczClientCore,
        credentials: LoginKeychainStore,
        autoConnectFirstProfile: Bool = true,
        draftDebounceNanoseconds: UInt64 = DraftSaveDebouncer.defaultDebounceNanoseconds,
        draftMaxWaitNanoseconds: UInt64 = DraftSaveDebouncer.defaultMaxWaitNanoseconds,
        consumedProviderErrors: ConsumedProviderErrorRegistry? = nil
    ) throws {
        self.core = core
        self.credentials = credentials
        self.consumedProviderErrors = consumedProviderErrors ?? .shared
        let queue = DispatchQueue(label: "dev.zxcz.code.draft-save", qos: .utility)
        self.draftWriterQueue = queue
        let persisted = PersistedDraftVersions()
        self.persistedDraftVersions = persisted
        let saveOp: DraftSaveDebouncer.SaveOperation = { [core, persisted] save in
            try core.saveDraft(
                environmentId: save.visit.origin.environment,
                threadId: save.visit.origin.thread,
                text: save.text
            )
            persisted.record(save.version)
        }
        self.primaryDraftDebouncer = DraftSaveDebouncer(
            debounceNanoseconds: draftDebounceNanoseconds,
            maxWaitNanoseconds: draftMaxWaitNanoseconds,
            writerQueue: queue,
            saveOperation: saveOp
        )
        self.secondaryDraftDebouncer = DraftSaveDebouncer(
            debounceNanoseconds: draftDebounceNanoseconds,
            maxWaitNanoseconds: draftMaxWaitNanoseconds,
            writerQueue: queue,
            saveOperation: saveOp
        )
        self.primaryDraftDebouncer.onComplete = { [weak self] save, error in
            self?.handleDraftSaveCompleted(save, error: error, secondary: false)
        }
        self.secondaryDraftDebouncer.onComplete = { [weak self] save, error in
            self?.handleDraftSaveCompleted(save, error: error, secondary: true)
        }
        self.willTerminateToken = NotificationToken(
            NotificationCenter.default.addObserver(
                forName: NSApplication.willTerminateNotification,
                object: nil,
                queue: nil
            ) { [weak self] _ in
                if Thread.isMainThread {
                    MainActor.assumeIsolated { _ = self?.flushPendingDrafts() }
                } else {
                    DispatchQueue.main.sync {
                        MainActor.assumeIsolated { _ = self?.flushPendingDrafts() }
                    }
                }
            }
        )
        profiles = try core.listProfiles()
        if autoConnectFirstProfile {
            if let first = profiles.first {
                connectProfile(first)
            } else {
                showPairingSheet = true
            }
        }
    }

    func openReleases() {
        if let url = URL(string: "https://github.com/pudding240611/zxcz-code/releases") {
            NSWorkspace.shared.open(url)
        }
    }

    func activeThreadRowIndex(for itemId: String) -> Int? { activeThreadRows.index(for: itemId) }
    func secondaryThreadRowIndex(for itemId: String) -> Int? { secondaryThreadRows.index(for: itemId) }

    func renderMarkdown(itemId: String, text: String) -> [FfiRenderedBlock] {
        core.renderMarkdown(itemId: itemId, markdown: text)
    }

    // Run FFI off the UI actor; owners are checked again at the actual MainActor mutation.
    private nonisolated static func background<T>(_ work: @Sendable @escaping () throws -> T) async -> Result<T, Error> {
        await Task.detached(priority: .userInitiated) { Result(catching: work) }.value
    }

    @discardableResult
    func perform<T>(on generation: UUID, _ work: @Sendable @escaping () throws -> T,
                    ifStale: (() -> Void)? = nil, then finish: @escaping (Result<T, Error>) -> Void) -> Task<Void, Never> {
        Task {
            guard connectionGeneration == generation else { ifStale?(); return }
            let result = await Self.background(work)
            guard connectionGeneration == generation else { ifStale?(); return }
            finish(result)
        }
    }

    func reservePairing(on presentation: UUID) -> PairingAttempt? {
        guard showPairingSheet, pairingPresentation == presentation else { return nil }
        let attempt = PairingAttempt(presentation: presentation, generation: connectionGeneration)
        pairingAttempt = attempt
        return attempt
    }

    func isCurrentPairing(_ attempt: PairingAttempt) -> Bool {
        !Task.isCancelled && showPairingSheet && pairingPresentation == attempt.presentation
            && connectionGeneration == attempt.generation && pairingAttempt === attempt
    }

    private func pairingExchange<T>(on attempt: PairingAttempt, _ work: @Sendable @escaping () throws -> T) async throws -> T {
        guard isCurrentPairing(attempt) else { throw CancellationError() }
        let result = await withTaskCancellationHandler {
            await Self.background { try attempt.start(); return try work() }
        } onCancel: { attempt.invalidate() }
        guard isCurrentPairing(attempt) else { throw CancellationError() }
        return try result.get()
    }

    func inspectServer(
        on attempt: PairingAttempt,
        url: String,
        cfClientId: String?,
        cfClientSecret: String?
    ) async throws -> FfiServerDescriptor {
        try await pairingExchange(on: attempt) { [core] in
            try core.inspectServer(
                url: url,
                cfClientId: cfClientId,
                cfClientSecret: cfClientSecret
            )
        }
    }

    func pairAndConnect(
        on attempt: PairingAttempt,
        url: String,
        pairingToken: String,
        label: String,
        useDpop: Bool,
        cfClientId: String?,
        cfClientSecret: String?
    ) async throws {
        let paired = try await pairingExchange(on: attempt) { [core] in
            try core.preparePairing(url: url, pairingToken: pairingToken, label: label, useDpop: useDpop,
                                    cfClientId: cfClientId, cfClientSecret: cfClientSecret)
        }
        guard isCurrentPairing(attempt) else { throw CancellationError() }
        guard paired.url.utf8.elementsEqual(url.utf8),
              let binding = CredentialBinding(environmentId: paired.environmentId, url: url, slot: paired.credentialSlot)
        else { throw LoginKeychainStore.SaveError.binding }
        guard await flushEditedDraftAsync(), await flushEditedDraftAsync(secondary: true) else {
            throw CocoaError(.fileWriteUnknown)
        }
        guard isCurrentPairing(attempt) else { throw CancellationError() }
        let stagedSlot = try credentials.stage(StoredCredentials(accessToken: paired.accessToken, tokenType: paired.tokenType,
            expiresAtEpochSecs: paired.expiresAtEpochSecs, dpopPrivateKeyPem: paired.dpopPrivateKeyPem,
            cfClientId: cfClientId, cfClientSecret: cfClientSecret), at: binding)
        guard isCurrentPairing(attempt) else {
            // This attempt inserted the slot and has never submitted it to SQLite.
            credentials.remove(binding.slot)
            throw CancellationError()
        }
        // The SQLite pointer is the commit point. Never delete either possible binding on an ambiguous error.
        let profile = try core.commitPairing(pairing: paired.commit, stagedCredentialSlot: stagedSlot)
        guard profile.credentialBinding == binding else { throw LoginKeychainStore.SaveError.binding }
        profiles.removeAll { $0.environmentId == profile.environmentId }
        profiles.insert(profile, at: 0)
        connectProfile(profile)
    }

    private func endConnection() {
        connectionGeneration = UUID()
        cancelAllQuotaWaits()
        primarySelectionToken &+= 1
        secondarySelectionToken &+= 1
        pairingAttempt = nil
        selectedVisitId = nil
        activeProfile = nil
        connectionState = .disconnected
        sidebar = Self.emptySidebar
        if !projectsById.isEmpty { projectsById = [:] }
        if !threadsById.isEmpty { threadsById = [:] }
        if settledActiveThreadCount != 0 { settledActiveThreadCount = 0 }
        if liveActiveThreadCount != 0 { liveActiveThreadCount = 0 }
        if attentionActiveThreadCount != 0 { attentionActiveThreadCount = 0 }
        if unreadActiveThreadCount != 0 { unreadActiveThreadCount = 0 }
        if sidebarFilter != .all { sidebarFilter = .all }
        sidebarSnapshotVersion &+= 1
        sidebarGroupCache.reset()
        if !sidebarSections.isEmpty {
            sidebarSections = []
        }
        providers = []
        quotaAccounts = []
        pendingProviderAuthInstanceId = nil
        pendingProviderAuthOpenSheet = false
        pendingProviderAuthAutoStart = false
        primaryObservedProjectedError = nil
        secondaryObservedProjectedError = nil
        primaryActiveProjectedProviderError = nil
        secondaryActiveProjectedProviderError = nil
        serverKeybindings = []
        let defaultBindings = MenuShortcutResolver.resolve(serverRules: [])
        resolvedMenuBindings = defaultBindings
        resolvedMenuBindingsById = Dictionary(uniqueKeysWithValues: defaultBindings.map { ($0.id, $0) })
        hostTelemetry = nil
        selectedThreadId = nil
        pendingSelectedThreadId = nil
        activeThread = nil
        primaryDraftDebouncer.cancel()
        activeThreadRows.clear()
        composer.open(nil)
        primaryAttachments.reset()
        secondaryVisitId = nil
        secondaryThreadId = nil
        pendingSecondaryThreadId = nil
        secondaryThread = nil
        secondaryDraftDebouncer.cancel()
        secondaryThreadRows.clear()
        secondaryComposer.open(nil)
        retireIdleDraftVersions()
        secondaryAttachments.reset()
        secondaryDiffState.reset()
        primaryError = nil
        secondaryError = nil
        pendingThreadErrors.removeAll()
        pendingModelSwitches.removeAll()
        diff.reset()
        proposals = []
        proposalsProjectId = nil
        proposalDisposition = nil
        proposalsRequest = nil
        threadArchive = nil
        showNewThreadSheet = false
        showMultiModelSheet = false
        showGridMonitor = false
        showCommandPalette = false
        showControlCenter = false
        showDiffInspector = false
        showPairingSheet = false
        searchQuery = ""
        credentialWarning = nil
        errorBanner = nil
        diffError = nil
        secondaryDiffError = nil
        retryingRemoteStopThreadIds.removeAll()
        if serverSettingsCache.rawJson != nil || serverSettingsCache.decoded != .empty {
            serverSettingsCache.clear()
        }
        serverSettingsEnvironmentId = nil
        serverSettingsRequestId = nil
        isLoadingServerSettings = false
        serverSettingsError = nil
        isRefreshingProviders = false
        isRefreshingQuotaLimits = false
        lastQuotaLimitsRefreshAt = nil
        quotaLimitsRefreshTask?.cancel()
        quotaLimitsRefreshTask = nil
        sessionPermissions = nil
        serverTimeZone = nil
        onServerTimeZoneUpdated?(nil)
        core.disconnect()
    }

    func connectProfile(_ profile: FfiServerProfile) {
        enqueuePendingDraftFlushes()
        endConnection()
        guard let binding = profile.credentialBinding, let creds = credentials.load(binding) else {
            errorBanner = "Pair this saved server again to verify its address and credentials. Your local data is unchanged."
            showPairingSheet = true
            return
        }
        activeProfile = profile
        connectionState = .connecting
        let observer = ObserverBridge(store: self, environmentId: profile.environmentId, generation: connectionGeneration)
        do {
            try core.connect(
                environmentId: profile.environmentId, url: profile.url,
                accessToken: creds.accessToken, expiresAtEpochSecs: creds.expiresAtEpochSecs,
                dpopPrivateKeyPem: creds.dpopPrivateKeyPem, cfClientId: creds.cfClientId,
                cfClientSecret: creds.cfClientSecret, observer: observer
            )
        } catch {
            endConnection()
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
        enqueuePendingDraftFlushes()
        endConnection()
    }

    func cancelPendingPrimarySelection() {
        guard pendingSelectedThreadId != nil else { return }
        primarySelectionToken &+= 1
        pendingSelectedThreadId = nil
    }

    func cancelPendingSecondarySelection() {
        guard pendingSecondaryThreadId != nil else { return }
        secondarySelectionToken &+= 1
        pendingSecondaryThreadId = nil
    }

    func clearDeletedPrimarySelection(_ threadId: String) {
        let environment = activeProfile?.environmentId
        if let environment {
            let deletedOrigin = ComposerDraftState.Origin(environment: environment, thread: threadId)
            unpersistedDraftsByOrigin.removeValue(forKey: deletedOrigin)
            primaryAttachments.discard(origin: deletedOrigin)
        }
        if case .some(let pending) = pendingSelectedThreadId, pending == threadId {
            cancelPendingPrimarySelection()
        }
        guard selectedThreadId == threadId else { return }
        primaryDraftDebouncer.cancel()
        composer.open(nil)
        primaryAttachments.open(nil)
        selectedThreadId = nil
        activeThread = nil
        activeThreadRows.clear()
        diff.reset()
        diffError = nil
        retireIdleDraftVersions()
        if let environment,
           let open = try? core.prepareThreadOpen(environmentId: environment, threadId: nil) {
            let visit = open.visitId()
            selectedVisitId = visit
            let core = self.core
            perform(on: connectionGeneration, {
                try core.openPreparedThread(open: open)
            }) { _ in }
        } else {
            selectedVisitId = nil
        }
    }

    func clearDeletedSecondarySelection(_ threadId: String) {
        let environment = activeProfile?.environmentId
        if let environment {
            let deletedOrigin = ComposerDraftState.Origin(environment: environment, thread: threadId)
            unpersistedDraftsByOrigin.removeValue(forKey: deletedOrigin)
            secondaryAttachments.discard(origin: deletedOrigin)
        }
        if case .some(let pending) = pendingSecondaryThreadId, pending == threadId {
            cancelPendingSecondarySelection()
        }
        guard secondaryThreadId == threadId else { return }
        secondaryDraftDebouncer.cancel()
        secondaryComposer.open(nil)
        secondaryAttachments.open(nil)
        secondaryThreadId = nil
        secondaryThread = nil
        secondaryThreadRows.clear()
        secondaryDiffState.reset()
        secondaryError = nil
        secondaryDiffError = nil
        retireIdleDraftVersions()
        if let environment,
           let open = try? core.prepareSecondaryThreadOpen(environmentId: environment, threadId: nil) {
            let visit = open.visitId()
            secondaryVisitId = visit
            let core = self.core
            perform(on: connectionGeneration, {
                try core.openPreparedThread(open: open)
            }) { _ in }
        } else {
            secondaryVisitId = nil
        }
    }

    @discardableResult
    func selectSidebarThread(_ threadId: String?, onSelectSecondSession: () -> Void) -> Task<Void, Never>? {
        mainDestination = .chat
        if let threadId, threadId == secondaryThreadId {
            cancelPendingPrimarySelection()
            cancelPendingSecondarySelection()
            onSelectSecondSession()
            return nil
        }
        return selectThread(threadId)
    }

    func shutdownDedicatedStore() {
        enqueuePendingDraftFlushes()
        endConnection()
    }

    func removeProfile(_ profile: FfiServerProfile) {
        if activeProfile?.environmentId == profile.environmentId {
            enqueuePendingDraftFlushes()
            endConnection()
        }
        do {
            try core.deleteProfile(environmentId: profile.environmentId)
            profiles = try core.listProfiles()
            if let slot = profile.credentialSlot {
                credentials.remove(slot)
            }
        } catch {
            errorBanner = Self.friendlyError(error)
        }
    }
    @discardableResult
    func selectThread(_ threadId: String?) -> Task<Void, Never>? {
        guard let environment = activeProfile?.environmentId else { return nil }
        let origin = threadId.map { ComposerDraftState.Origin(environment: environment, thread: $0) }
        if composer.visit?.origin == origin {
            primarySelectionToken &+= 1
            pendingSelectedThreadId = nil
            return nil
        }
        if let origin, secondaryThreadId == origin.thread || secondaryComposer.hasPendingSubmission(for: origin) {
            return nil
        }
        let generation = connectionGeneration
        primarySelectionToken &+= 1
        let token = primarySelectionToken
        pendingSelectedThreadId = .some(threadId)
        return Task { @MainActor in
            defer {
                if self.connectionGeneration == generation, self.primarySelectionToken == token {
                    self.pendingSelectedThreadId = nil
                }
            }
            @MainActor func canStillSelect() -> Bool {
                guard self.connectionGeneration == generation,
                      self.primarySelectionToken == token,
                      self.activeProfile?.environmentId == environment,
                      self.composer.visit?.origin != origin else { return false }
                if let origin, self.secondaryThreadId == origin.thread || self.secondaryComposer.hasPendingSubmission(for: origin) {
                    return false
                }
                return true
            }

            guard await self.flushEditedDraftAsync(secondary: false) else { return }
            guard canStillSelect() else { return }

            var draft = ""
            while true {
                let clearEpochBeforeLoad = self.draftClearEpoch
                if let threadId {
                    do {
                        draft = try await self.loadDraftAsync(environmentId: environment, threadId: threadId)
                    } catch {
                        if self.connectionGeneration == generation, self.primarySelectionToken == token {
                            self.primaryError = Self.friendlyError(error)
                        }
                        return
                    }
                    guard canStillSelect() else { return }
                } else {
                    draft = ""
                }

                if self.composer.needsSave {
                    guard await self.flushEditedDraftAsync(secondary: false) else { return }
                    guard canStillSelect() else { return }
                }

                // If a send/clear completed while loading or flushing, reload so sent text is never restored.
                if self.draftClearEpoch != clearEpochBeforeLoad {
                    continue
                }
                break
            }

            do {
                let seen = try threadId.map { try self.core.prepareThreadEdit(environmentId: environment, threadId: $0, edit: .visit) }
                // Reserve the view synchronously, including deselection, before a background open can reorder it.
                let open = try self.core.prepareThreadOpen(environmentId: environment, threadId: threadId)
                let visit = open.visitId()
                self.selectedVisitId = visit
                if let origin, let recovered = self.unpersistedDraftsByOrigin[origin] {
                    self.composer.openUnpersisted(origin, draft: recovered.text)
                    if let pending = self.composer.pendingSave() {
                        self.primaryDraftDebouncer.schedule(pending)
                    }
                } else {
                    self.composer.open(origin, draft: draft)
                }
                self.primaryAttachments.open(self.composer.visit)
                self.selectedThreadId = threadId
                self.pendingSelectedThreadId = nil
                self.activeThread = nil
                self.activeThreadRows.clear()
                self.diff.reset()
                self.isLoadingOlderHistory = false
                self.olderHistoryError = nil
                self.inFlightOlderHistoryKey = nil
                let pending = origin.flatMap { self.pendingThreadErrors.removeValue(forKey: $0) }
                self.setPaneError(
                    pending?.message,
                    secondary: false,
                    originProviderInstanceId: pending?.originProviderInstanceId
                )
                let core = self.core
                let result = await Self.background {
                    try core.openPreparedThread(open: open)
                    if let seen {
                        do {
                            _ = try core.dispatchPreparedThreadAction(action: seen)
                        } catch CoreError.NotConnected {
                            // Best-effort read-receipt while still connecting; thread open itself succeeded.
                        }
                    }
                }
                guard self.connectionGeneration == generation else { return }
                if self.selectedVisitId == visit, case .failure(let error) = result {
                    let message = Self.friendlyError(error)
                    if !(self.isLiveConnection && Self.isTransientTransportMessage(message)) {
                        self.primaryError = message
                    }
                }
            } catch {
                if self.connectionGeneration == generation, self.primarySelectionToken == token {
                    self.primaryError = Self.friendlyError(error)
                }
            }
        }
    }

    @discardableResult
    func selectSecondaryThread(_ threadId: String?, allowUnlisted: Bool = false) -> Task<Void, Never>? {
        guard let environment = activeProfile?.environmentId else { return nil }
        if secondaryThreadId == threadId {
            secondarySelectionToken &+= 1
            pendingSecondaryThreadId = nil
            return nil
        }
        let origin = threadId.map { ComposerDraftState.Origin(environment: environment, thread: $0) }
        if let origin {
            guard canActInSecondary, sidebar.status == .live,
                  selectedThreadId != origin.thread,
                  displayedSelectedThreadId != origin.thread,
                  !composer.hasPendingSubmission(for: origin),
                  (allowUnlisted || threadsById[origin.thread]?.archived == false) else { return nil }
        }
        let generation = connectionGeneration
        secondarySelectionToken &+= 1
        let token = secondarySelectionToken
        pendingSecondaryThreadId = .some(threadId)
        return Task { @MainActor in
            defer {
                if self.connectionGeneration == generation, self.secondarySelectionToken == token {
                    self.pendingSecondaryThreadId = nil
                }
            }
            @MainActor func canStillSelect() -> Bool {
                guard self.connectionGeneration == generation,
                      self.secondarySelectionToken == token,
                      self.activeProfile?.environmentId == environment,
                      self.secondaryThreadId != threadId else { return false }
                if let origin {
                    guard self.canActInSecondary, self.sidebar.status == .live,
                          self.selectedThreadId != origin.thread,
                          self.displayedSelectedThreadId != origin.thread,
                          !self.composer.hasPendingSubmission(for: origin),
                          (allowUnlisted || self.threadsById[origin.thread]?.archived == false) else { return false }
                }
                return true
            }

            guard await self.flushEditedDraftAsync(secondary: true) else { return }
            guard canStillSelect() else { return }

            var draft = ""
            while true {
                let clearEpochBeforeLoad = self.draftClearEpoch
                if let threadId {
                    do {
                        draft = try await self.loadDraftAsync(environmentId: environment, threadId: threadId)
                    } catch {
                        if self.connectionGeneration == generation, self.secondarySelectionToken == token {
                            self.secondaryError = Self.friendlyError(error)
                        }
                        return
                    }
                    guard canStillSelect() else { return }
                } else {
                    draft = ""
                }

                if self.secondaryComposer.needsSave {
                    guard await self.flushEditedDraftAsync(secondary: true) else { return }
                    guard canStillSelect() else { return }
                }

                if self.draftClearEpoch != clearEpochBeforeLoad {
                    continue
                }
                break
            }

            do {
                let open = try self.core.prepareSecondaryThreadOpen(environmentId: environment, threadId: threadId)
                let visit = open.visitId()
                self.secondaryVisitId = visit
                self.secondaryThreadId = threadId
                self.pendingSecondaryThreadId = nil
                self.secondaryThread = nil
                self.secondaryThreadRows.clear()
                if let origin, let recovered = self.unpersistedDraftsByOrigin[origin] {
                    self.secondaryComposer.openUnpersisted(origin, draft: recovered.text)
                    if let pending = self.secondaryComposer.pendingSave() {
                        self.secondaryDraftDebouncer.schedule(pending)
                    }
                } else {
                    self.secondaryComposer.open(origin, draft: draft)
                }
                self.secondaryAttachments.open(self.secondaryComposer.visit)
                self.secondaryDiffState.reset()
                self.isLoadingOlderSecondaryHistory = false
                self.olderSecondaryHistoryError = nil
                self.inFlightSecondaryOlderHistoryKey = nil
                let pending = origin.flatMap { self.pendingThreadErrors.removeValue(forKey: $0) }
                self.setPaneError(
                    pending?.message,
                    secondary: true,
                    originProviderInstanceId: pending?.originProviderInstanceId
                )
                let core = self.core
                let result = await Self.background { try core.openPreparedThread(open: open) }
                guard self.connectionGeneration == generation else { return }
                if self.secondaryVisitId == visit, case .failure(let error) = result {
                    self.secondaryError = Self.friendlyError(error)
                }
            } catch {
                if self.connectionGeneration == generation, self.secondarySelectionToken == token {
                    self.secondaryError = Self.friendlyError(error)
                }
            }
        }
    }

    private var canActInSecondary: Bool {
        if case .live(let environment, _) = connectionState {
            return activeProfile?.environmentId == environment
        }
        return false
    }

    @discardableResult
    func loadOlderHistory(secondary: Bool = false) -> Task<Void, Never>? {
        guard let environment = activeProfile?.environmentId else { return nil }
        let thread = secondary ? secondaryThread : activeThread
        guard let thread,
              thread.hasMoreHistory,
              let cursor = thread.historyCursor,
              !cursor.isEmpty else { return nil }
        let key = "\(environment):\(thread.threadId):\(cursor)"
        if secondary {
            guard inFlightSecondaryOlderHistoryKey != key else { return nil }
            inFlightSecondaryOlderHistoryKey = key
            isLoadingOlderSecondaryHistory = true
            olderSecondaryHistoryError = nil
        } else {
            guard inFlightOlderHistoryKey != key else { return nil }
            inFlightOlderHistoryKey = key
            isLoadingOlderHistory = true
            olderHistoryError = nil
        }
        let threadId = thread.threadId
        let generation = connectionGeneration
        return perform(on: generation, { [core] in
            try core.loadOlderThreadHistory(
                environmentId: environment,
                threadId: threadId,
                cursor: cursor,
                secondary: secondary
            )
        }) { result in
            if secondary {
                guard self.inFlightSecondaryOlderHistoryKey == key else { return }
                self.inFlightSecondaryOlderHistoryKey = nil
                self.isLoadingOlderSecondaryHistory = false
                if case .failure(let err) = result {
                    self.olderSecondaryHistoryError = Self.friendlyError(err)
                }
            } else {
                guard self.inFlightOlderHistoryKey == key else { return }
                self.inFlightOlderHistoryKey = nil
                self.isLoadingOlderHistory = false
                if case .failure(let err) = result {
                    self.olderHistoryError = Self.friendlyError(err)
                }
            }
        }
    }

    func launchNewThread(
        on generation: UUID, projectId: String,
        title: String,
        providerInstanceId: String,
        driver: String,
        model: String,
        runtimeMode: String,
        interactionMode: String,
        initialMessage: String?
    ) async throws {
        guard !Task.isCancelled, generation == connectionGeneration, let environment = activeProfile?.environmentId else {
            throw CancellationError()
        }
        let launch = try core.prepareThreadLaunch(environmentId: environment, projectId: projectId, title: title,
            providerInstanceId: providerInstanceId, driver: driver, model: model, runtimeMode: runtimeMode,
            interactionMode: interactionMode, initialMessage: initialMessage)
        let result = await Self.background { [core] in try core.launchPreparedThread(launch: launch) }
        guard !Task.isCancelled, generation == connectionGeneration else { throw CancellationError() }
        selectThread(try result.get())
    }

    @discardableResult
    private func edit(
        _ threadId: String,
        _ change: FfiThreadEdit,
        secondary: Bool = false,
        sidebarAction: Bool = false,
        completed: (() -> Void)? = nil,
        acknowledged: ((UInt64?) -> Void)? = nil,
        onFailureOrStale: (() -> Void)? = nil
    ) -> Task<Void, Never>? {
        dispatch(
            on: connectionGeneration,
            threadId: threadId,
            completed: completed,
            acknowledged: acknowledged,
            secondary: secondary,
            sidebarAction: sidebarAction,
            onFailureOrStale: onFailureOrStale
        ) { environment in
            try core.prepareThreadEdit(environmentId: environment, threadId: threadId, edit: change)
        }
    }

    @discardableResult
    func selectActiveThreadModel(
        providerInstanceId: String,
        driver: String,
        model: String,
        reasoningEffort: String? = nil,
        effortOptionId: String? = nil,
        preservedOptions: [FfiModelSelectionOption] = []
    ) -> Task<Void, Never>? {
        guard let environment = activeProfile?.environmentId, let thread = actionableSelectedThreadId else { return nil }
        let origin = ComposerDraftState.Origin(environment: environment, thread: thread)
        let alreadySelected: Bool
        if let pending = pendingModelSwitches[origin] {
            guard pending.confirmsOnMatch else { return nil }
            alreadySelected = pending.providerInstanceId == providerInstanceId && pending.model == model
        } else {
            alreadySelected = ThreadModelSelectionResolver.isSelected(
                providerInstanceId: providerInstanceId,
                driver: driver,
                modelSlug: model,
                in: activeThread?.modelSelection?.descriptor
            )
        }
        guard !alreadySelected else { return nil }
        return dispatchActiveThreadSelection(
            .setModel(
                providerInstanceId: providerInstanceId,
                driver: driver,
                model: model,
                reasoningEffort: reasoningEffort,
                effortOptionId: effortOptionId,
                preservedOptions: preservedOptions
            ),
            providerInstanceId: providerInstanceId,
            driver: driver,
            model: model,
            confirmsOnMatch: true
        )
    }

    @discardableResult
    func setActiveThreadModel(
        providerInstanceId: String,
        driver: String,
        model: String,
        reasoningEffort: String? = nil,
        effortOptionId: String? = nil,
        preservedOptions: [FfiModelSelectionOption] = []
    ) -> Task<Void, Never>? {
        dispatchActiveThreadSelection(
            .setModel(
                providerInstanceId: providerInstanceId,
                driver: driver,
                model: model,
                reasoningEffort: reasoningEffort,
                effortOptionId: effortOptionId,
                preservedOptions: preservedOptions
            ),
            providerInstanceId: providerInstanceId,
            driver: driver,
            model: model,
            confirmsOnMatch: false
        )
    }

    @discardableResult
    func setActiveThreadModelOptions(
        providerInstanceId: String,
        driver: String,
        model: String,
        options: [ThreadModelOptionDescriptor]
    ) -> Task<Void, Never>? {
        guard !isActiveThreadModelSwitchPending else { return nil }
        return dispatchActiveThreadSelection(
            .setModelOptions(
                providerInstanceId: providerInstanceId,
                driver: driver,
                model: model,
                options: options.map(\.ffi)
            ),
            providerInstanceId: providerInstanceId,
            driver: driver,
            model: model,
            confirmsOnMatch: false
        )
    }

    /// Holds the thread's selection lock until the live thread reflects this write.
    private func dispatchActiveThreadSelection(
        _ change: FfiThreadEdit,
        providerInstanceId: String,
        driver: String,
        model: String,
        confirmsOnMatch: Bool
    ) -> Task<Void, Never>? {
        guard let environment = activeProfile?.environmentId, let thread = actionableSelectedThreadId else { return nil }
        let origin = ComposerDraftState.Origin(environment: environment, thread: thread)
        let next = PendingModelSwitch(
            id: UUID(),
            providerInstanceId: providerInstanceId,
            driver: driver,
            model: model,
            confirmsOnMatch: confirmsOnMatch,
            initiatedVisitId: selectedVisitId
        )
        pendingModelSwitches[origin] = next
        // Switching model/account immediately invalidates any active quota backoff fence for this thread.
        cancelQuotaWait(for: thread)
        return edit(
            thread,
            change,
            acknowledged: { [weak self] sequence in
                guard let self, var current = self.pendingModelSwitches[origin], current.id == next.id else { return }
                if sequence == nil, !confirmsOnMatch {
                    self.pendingModelSwitches.removeValue(forKey: origin)
                    return
                }
                current.acknowledged = true
                current.acknowledgedSequence = sequence
                self.pendingModelSwitches[origin] = current
                if let active = self.activeThread,
                   active.threadId == origin.thread,
                   self.activeProfile?.environmentId == origin.environment,
                   active.status == .live {
                    self.reconcilePendingModelSwitch(
                        for: origin,
                        selection: active.modelSelection?.descriptor,
                        isAuthoritativeLiveSnapshot: true,
                        visitId: active.visitId,
                        sequence: active.sequence
                    )
                }
            },
            onFailureOrStale: { [weak self] in
                if self?.pendingModelSwitches[origin]?.id == next.id {
                    self?.pendingModelSwitches.removeValue(forKey: origin)
                }
            }
        )
    }

    func setThreadInteractionMode(_ mode: String, secondary: Bool = false) {
        guard let thread = secondary ? secondaryThreadId : actionableSelectedThreadId else { return }
        edit(thread, .setInteractionMode(mode: mode))
    }

    @discardableResult
    func setActiveThreadInteractionMode(_ mode: String) -> Task<Void, Never>? {
        guard let thread = actionableSelectedThreadId else { return nil }
        return edit(thread, .setInteractionMode(mode: mode))
    }

    @discardableResult
    func setSecondaryThreadInteractionMode(_ mode: String, on visit: ComposerDraftState.Visit?) -> Task<Void, Never>? {
        guard let visit, secondaryComposer.visit == visit, canActInSecondary,
              secondaryThreadId == visit.origin.thread, secondaryThread?.status == .live else { return nil }
        return edit(visit.origin.thread, .setInteractionMode(mode: mode), secondary: true)
    }

    @discardableResult
    func setActiveThreadRuntimeMode(_ mode: String) -> Task<Void, Never>? {
        guard let thread = actionableSelectedThreadId else { return nil }
        return edit(thread, .setRuntimeMode(mode: mode))
    }

    func openDiffInspector() {
        guard actionableSelectedThreadId != nil else { return }
        showDiffInspector = true
    }

    nonisolated static func loadCheckpointOrPreviewDiff(
        core: ZxczClientCore,
        environmentId: String,
        threadId: String,
        workspaceRoot: String?,
        ignoreWhitespace: Bool = false
    ) throws -> LoadedCheckpointDiff? {
        do {
            let parsed: FfiParsedDiff?
            if ignoreWhitespace {
                parsed = try core.getFullThreadDiffWithOptions(
                    environmentId: environmentId,
                    threadId: threadId,
                    ignoreWhitespace: true
                )
            } else {
                parsed = try core.getFullThreadDiff(environmentId: environmentId, threadId: threadId)
            }
            guard let parsed else { return nil }
            return LoadedCheckpointDiff(
                parsed: parsed,
                notice: DiffNoticeMetadata(
                    truncated: parsed.truncated,
                    incomplete: false,
                    fallbackPreviewTitle: nil
                )
            )
        } catch {
            let trimmedRoot = workspaceRoot?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !trimmedRoot.isEmpty,
                  CheckpointDiffFallback.isEligible(errorMessage: error.localizedDescription) else {
                throw error
            }
            let preview = try core.getDiffPreview(
                environmentId: environmentId,
                cwd: trimmedRoot,
                sourceKind: "working-tree",
                baseRef: nil,
                ignoreWhitespace: ignoreWhitespace
            )
            return LoadedCheckpointDiff(
                parsed: preview.parsed,
                notice: DiffNoticeMetadata(
                    truncated: preview.truncated || preview.parsed.truncated,
                    incomplete: preview.incomplete,
                    fallbackPreviewTitle: preview.title
                )
            )
        }
    }

    @discardableResult
    func refreshActiveDiff() -> Task<Void, Never>? {
        diffError = nil
        guard let threadId = actionableSelectedThreadId, let environmentId = activeProfile?.environmentId else {
            diff.reset()
            return nil
        }
        let workspaceRoot = self.workspaceRoot(for: threadId)
        let request = diff.begin()
        return perform(on: connectionGeneration, { [core] in
            try Self.loadCheckpointOrPreviewDiff(
                core: core,
                environmentId: environmentId,
                threadId: threadId,
                workspaceRoot: workspaceRoot
            )
        }) { result in
            if let message = self.diff.finish(request, result) {
                self.diffError = Self.friendlyDiffError(message)
            }
        }
    }

    @discardableResult
    func refreshSecondaryDiff() -> Task<Void, Never>? {
        secondaryDiffError = nil
        guard canActInSecondary, let visit = secondaryComposer.visit,
              secondaryThread?.threadId == visit.origin.thread, secondaryThread?.status == .live else { return nil }
        let workspaceRoot = self.workspaceRoot(for: visit.origin.thread)
        let request = secondaryDiffState.begin()
        return perform(on: connectionGeneration, { [core] in
            try Self.loadCheckpointOrPreviewDiff(
                core: core,
                environmentId: visit.origin.environment,
                threadId: visit.origin.thread,
                workspaceRoot: workspaceRoot
            )
        }) { result in
            if let message = self.secondaryDiffState.finish(request, result) {
                self.secondaryDiffError = Self.friendlyDiffError(message)
            }
        }
    }

    private struct LoadedServerSettings: Sendable {
        let json: String
        let decoded: DecodedServerSettings
    }

    private func applyServerSettings(json: String, decoded: DecodedServerSettings, environmentId: String) {
        if serverSettingsCache.rawJson != json {
            serverSettingsCache.store(json: json, predecoded: decoded)
        }
        if serverSettingsEnvironmentId != environmentId {
            serverSettingsEnvironmentId = environmentId
        }
    }

    @discardableResult
    func loadServerSettings() -> Task<Void, Never>? {
        guard let environmentId = activeProfile?.environmentId else { return nil }
        let requestId = UUID()
        serverSettingsRequestId = requestId
        isLoadingServerSettings = true
        serverSettingsError = nil
        return perform(on: connectionGeneration, { [core] in
            let json = try core.getServerSettingsJson(environmentId: environmentId)
            return LoadedServerSettings(json: json, decoded: DecodedServerSettings.decode(json: json))
        }) { result in
            guard self.serverSettingsRequestId == requestId,
                  self.activeProfile?.environmentId == environmentId else { return }
            self.isLoadingServerSettings = false
            switch result {
            case .success(let payload):
                self.applyServerSettings(json: payload.json, decoded: payload.decoded, environmentId: environmentId)
            case .failure(let err):
                self.serverSettingsError = err.localizedDescription
            }
        }
    }

    @discardableResult
    func updateServerSettings(patch: [String: Any]) -> Task<Void, Never>? {
        guard let environmentId = activeProfile?.environmentId,
              isLiveConnection,
              serverSettingsEnvironmentId == environmentId,
              serverSettingsJson != nil,
              !isLoadingServerSettings else { return nil }
        guard canWriteServerSettings else {
            serverSettingsError = "Read-only session: editing server settings requires the settings:write permission."
            return nil
        }
        guard let data = try? JSONSerialization.data(withJSONObject: patch),
              let patchJson = String(data: data, encoding: .utf8) else { return nil }
        serverSettingsError = nil
        return perform(on: connectionGeneration, { [core] in
            let json = try core.updateServerSettingsJson(environmentId: environmentId, patchJson: patchJson)
            return LoadedServerSettings(json: json, decoded: DecodedServerSettings.decode(json: json))
        }) { result in
            guard self.activeProfile?.environmentId == environmentId else { return }
            switch result {
            case .success(let payload):
                self.applyServerSettings(json: payload.json, decoded: payload.decoded, environmentId: environmentId)
            case .failure(let err):
                self.serverSettingsError = err.localizedDescription
            }
        }
    }

    func refreshServerProviders() {
        guard let environmentId = activeProfile?.environmentId else { return }
        isRefreshingProviders = true
        serverSettingsError = nil
        perform(on: connectionGeneration, { [core] in
            try core.refreshServerProviders(environmentId: environmentId)
        }) { result in
            self.isRefreshingProviders = false
            if case .failure(let err) = result {
                self.serverSettingsError = err.localizedDescription
            }
        }
    }

    /// Triggers a lightweight server-side refresh of CPA & provider quota windows
    /// (`server.refreshProviders` with `limitsOnly: true`, matching Web's Usage Limits view).
    func refreshUsageLimits(force: Bool = false) {
        guard let environmentId = activeProfile?.environmentId, isLiveConnection else { return }
        if !force {
            if isRefreshingQuotaLimits { return }
            if let last = lastQuotaLimitsRefreshAt, Date().timeIntervalSince(last) < 15 {
                return
            }
        }
        quotaLimitsRefreshTask?.cancel()
        isRefreshingQuotaLimits = true
        let generation = connectionGeneration
        quotaLimitsRefreshTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.connectionGeneration == generation,
                   self.activeProfile?.environmentId == environmentId {
                    self.isRefreshingQuotaLimits = false
                }
            }
            do {
                try await self.runTypedCore(environmentId: environmentId, on: generation) { core, env in
                    try core.refreshProvidersWithOptions(environmentId: env, limitsOnly: true)
                }
                guard !Task.isCancelled,
                      self.connectionGeneration == generation,
                      self.activeProfile?.environmentId == environmentId else { return }
                self.lastQuotaLimitsRefreshAt = Date()
            } catch {
                // Background quota refresh failures are non-fatal; server retains last known snapshots.
            }
        }
    }

    func answerPendingRequest(
        threadId: String,
        requestId: String,
        decision: String,
        feedback: String? = nil
    ) {
        guard let environmentId = activeProfile?.environmentId else { return }
        perform(on: connectionGeneration, { [core] in
            try core.answerPendingRequest(
                environmentId: environmentId,
                threadId: threadId,
                requestId: requestId,
                decision: decision,
                feedback: feedback
            )
        }) { result in
            if case .failure(let err) = result {
                self.errorBanner = Self.friendlyError(err)
            }
        }
    }

    func openServerWebSettingsInBrowser() {
        guard let rawUrl = activeProfile?.url,
              let base = URL(string: rawUrl) else { return }
        let target = base.appendingPathComponent("settings")
        NSWorkspace.shared.open(target)
    }

    func checkoutTarget(for threadId: String?) -> ThreadCheckoutTarget? {
        guard let threadId else { return nil }
        let detail: FfiThreadDetailViewModel?
        if activeThread?.threadId == threadId {
            detail = activeThread
        } else if secondaryThread?.threadId == threadId {
            detail = secondaryThread
        } else {
            detail = nil
        }
        let row = threadsById[threadId]
        let project = row.flatMap { projectsById[$0.projectId] }
        let hasDetailMetadata: Bool
        if let detail {
            switch detail.status {
            case .empty: hasDetailMetadata = false
            default: hasDetailMetadata = true
            }
        } else {
            hasDetailMetadata = false
        }
        return ThreadCheckoutResolver.resolve(
            hasThreadMetadata: row != nil || hasDetailMetadata,
            detailWorktreePath: detail?.worktreePath,
            sidebarWorktreePath: row?.worktreePath,
            projectWorkspaceRoot: project?.workspaceRoot
        )
    }

    func workspaceRoot(for threadId: String?) -> String? {
        checkoutTarget(for: threadId)?.path
    }

    func threadBranch(for threadId: String?) -> String? {
        guard let threadId else { return nil }
        if activeThread?.threadId == threadId, let branch = ThreadCheckoutResolver.normalizedPath(activeThread?.branch) {
            return branch
        }
        if secondaryThread?.threadId == threadId, let branch = ThreadCheckoutResolver.normalizedPath(secondaryThread?.branch) {
            return branch
        }
        guard let row = threadsById[threadId] else {
            return nil
        }
        return ThreadCheckoutResolver.normalizedPath(row.branch)
    }

    static func friendlyTransportSummary(_ raw: String) -> String {
        let lower = raw.lowercased()
        if lower.contains("broken pipe") || lower.contains("os error 32") {
            return "Connection interrupted (Broken pipe). Reconnecting automatically…"
        }
        if lower.contains("connection reset") || lower.contains("os error 54") {
            return "Connection reset by network/proxy. Reconnecting automatically…"
        }
        if lower.contains("unexpected eof") || lower.contains("connection closed normally") || lower.contains("rpc session closed") || lower.contains("shell stream ended") {
            return "Connection closed by remote server. Reconnecting automatically…"
        }
        if lower.contains("liveness timeout") {
            return "Connection timed out after inactivity or sleep. Reconnecting automatically…"
        }
        if lower.contains("websocket connect timed out") || lower.contains("handshake timed out") {
            return "Server handshake timed out. Retrying…"
        }
        if lower.contains("error sending request for url") || lower.contains("http request failed") {
            return "Network request interrupted by proxy or network. Retrying automatically…"
        }
        return RpcErrorFormatter.friendlyMessage(raw)
    }

    static func friendlyError(_ error: Error) -> String {
        if let coreError = error as? CoreError {
            switch coreError {
            case .Sync(let message):
                return friendlyTransportSummary(message)
            case .Auth(let message):
                return message
            case .CfAccessBlocked(let status):
                return "Cloudflare Access blocked the request (HTTP \(status))."
            case .Cache(let message):
                return message
            case .InvalidArgument(let message):
                return message
            case .NotConnected:
                return "Not connected to server. Waiting for connection to recover…"
            case .Internal(let message):
                return message
            }
        }
        return friendlyTransportSummary(error.localizedDescription)
    }

    private static func isTransientTransportMessage(_ message: String?) -> Bool {
        guard let lower = message?.lowercased() else { return false }
        return lower.contains("broken pipe")
            || lower.contains("connection interrupted")
            || lower.contains("connection reset")
            || lower.contains("connection closed")
            || lower.contains("connection timed out")
            || lower.contains("not connected")
            || lower.contains("waiting for connection to recover")
            || lower.contains("reconnecting automatically")
            || lower.contains("handshake timed out")
            || lower.contains("websocket transport error")
            || lower.contains("liveness timeout")
            || lower.contains("rpc session closed")
            || lower.contains("error sending request for url")
            || lower.contains("network request interrupted")
    }

    private static func friendlyDiffError(_ raw: String) -> String {
        if raw.contains("OrchestrationGetFullThreadDiffError") || raw.contains("VcsProcessExitError") || raw.contains("diffCheck") {
            return "Git checkpoint diff is unavailable for this conversation (the checkpoint ref may not exist or this is a remote workspace)."
        }
        let friendly = friendlyTransportSummary(raw)
        if friendly.count > 180 {
            return String(friendly.prefix(180)) + "…"
        }
        return friendly
    }

    @discardableResult
    func refreshProposals(projectId: String? = nil, disposition: String? = nil, on generation: UUID? = nil) -> Task<Void, Never>? {
        guard generation == nil || generation == connectionGeneration, let environment = activeProfile?.environmentId,
              let project = projectId ?? proposalsProjectId ?? sidebar.projects.first?.id,
              projectsById[project] != nil else { return nil }
        proposalsProjectId = project
        proposalDisposition = disposition
        let request = UUID()
        proposalsRequest = request
        proposals = []
        let read: PreparedProposalRead
        do { read = try core.prepareProposalRead(environmentId: environment, projectId: project, disposition: disposition) }
        catch { proposalsRequest = nil; errorBanner = error.localizedDescription; return nil }
        return perform(on: connectionGeneration, { [core] in try core.listOptimizationProposals(read: read) }) { result in
            guard self.proposalsRequest == request else { return }
            self.proposalsRequest = nil
            switch result {
            case .success(let rows): self.proposals = rows
            case .failure(let error): self.errorBanner = error.localizedDescription
            }
        }
    }

    func triageProposal(_ proposal: FfiOptimizationProposal, disposition: String, on generation: UUID) {
        guard generation == connectionGeneration, proposals.contains(where: { $0 == proposal }) else { return }
        dispatch(on: generation, completed: {
            if self.proposalsProjectId == proposal.projectId {
                self.refreshProposals(projectId: proposal.projectId, disposition: self.proposalDisposition)
            }
        }) { environment in
            try core.prepareProposalTriage(environmentId: environment, projectId: proposal.projectId, proposalId: proposal.id,
                                           expectedRevision: proposal.revision, disposition: disposition)
        }
    }

    func openControlCenter(_ tab: ControlCenterTab) {
        controlCenterTab = tab
        showControlCenter = true
        switch tab {
        case .dispatch: refreshProposals()
        case .quota: break
        }
    }

    func editDraft(_ text: String, on visit: ComposerDraftState.Visit?) {
        guard let visit, composer.edit(text, on: visit), let pending = composer.pendingSave() else { return }
        primaryDraftDebouncer.schedule(pending)
    }

    func editSecondaryDraft(_ text: String, on visit: ComposerDraftState.Visit?) {
        guard let visit, secondaryComposer.edit(text, on: visit), let pending = secondaryComposer.pendingSave() else { return }
        secondaryDraftDebouncer.schedule(pending)
    }

    struct RichSendSession {
        let draft: ComposerDraftState.Submission
        let pendingSave: ComposerDraftState.PendingSave?
        let attachments: ComposerAttachmentStore<PendingImageAttachment>.Submission
        let images: [PendingImageAttachment]
    }

    func pendingAttachments(for visit: ComposerDraftState.Visit?, secondary: Bool = false) -> [PendingImageAttachment] {
        secondary ? secondaryAttachments.items(for: visit) : primaryAttachments.items(for: visit)
    }

    func isRichSending(secondary: Bool = false) -> Bool {
        secondary ? secondaryAttachments.isSending : primaryAttachments.isSending
    }

    @discardableResult
    func appendAttachments(
        _ images: [PendingImageAttachment],
        on visit: ComposerDraftState.Visit,
        secondary: Bool = false
    ) -> Bool {
        let draftSending = secondary
            ? secondaryComposer.hasPendingSubmission(for: visit.origin)
            : composer.hasPendingSubmission(for: visit.origin)
        guard !draftSending else { return false }
        if secondary {
            return secondaryAttachments.append(images, on: visit)
        }
        return primaryAttachments.append(images, on: visit)
    }

    @discardableResult
    func removeAttachment(
        id: String,
        on visit: ComposerDraftState.Visit,
        secondary: Bool = false
    ) -> Bool {
        let draftSending = secondary
            ? secondaryComposer.hasPendingSubmission(for: visit.origin)
            : composer.hasPendingSubmission(for: visit.origin)
        guard !draftSending else { return false }
        if secondary {
            return secondaryAttachments.remove(id: id, on: visit)
        }
        return primaryAttachments.remove(id: id, on: visit)
    }

    func applyAttachmentImport(
        _ result: AttachmentImportResult,
        on visit: ComposerDraftState.Visit,
        secondary: Bool = false
    ) {
        let activeVisit = secondary ? secondaryComposer.visit : composer.visit
        guard activeProfile?.environmentId == visit.origin.environment, activeVisit == visit else { return }
        var errors: [String] = []
        if !result.attachments.isEmpty {
            if !appendAttachments(result.attachments, on: visit, secondary: secondary) {
                let count = result.attachments.count
                errors.append(
                    count == 1
                        ? "Could not attach \(result.attachments[0].name): a message is currently being sent."
                        : "Could not attach \(count) images: a message is currently being sent."
                )
            }
        }
        if let errorMessage = result.errorSummary {
            errors.append(errorMessage)
        }
        if !errors.isEmpty {
            showPaneError(errors.joined(separator: " "), secondary: secondary)
        }
    }

    func beginRichSend(
        on visit: ComposerDraftState.Visit,
        secondary: Bool = false
    ) -> RichSendSession? {
        guard activeProfile?.environmentId == visit.origin.environment,
              (secondary ? secondaryComposer.visit : composer.visit) == visit else {
            return nil
        }
        let pendingImages = pendingAttachments(for: visit, secondary: secondary)
        let allowEmptyText = !pendingImages.isEmpty
        guard let reserved = secondary
            ? secondaryComposer.beginPendingFlush(on: visit, allowEmptyText: allowEmptyText)
            : composer.beginPendingFlush(on: visit, allowEmptyText: allowEmptyText) else {
            return nil
        }
        guard let started = secondary
            ? secondaryAttachments.beginSend(on: visit)
            : primaryAttachments.beginSend(on: visit) else {
            _ = finishSubmission(reserved.submission, cleared: false, secondary: secondary)
            return nil
        }
        return RichSendSession(
            draft: reserved.submission,
            pendingSave: reserved.pendingSave,
            attachments: started.submission,
            images: started.items
        )
    }

    func flushRichSendDraft(_ session: RichSendSession, secondary: Bool = false) async throws {
        let debouncer = secondary ? secondaryDraftDebouncer : primaryDraftDebouncer
        guard session.pendingSave != nil || debouncer.hasPendingWork else { return }
        try await debouncer.flush(session.pendingSave)
        if let pendingSave = session.pendingSave {
            recordDraftSaved(pendingSave, secondary: secondary)
        }
    }

    @discardableResult
    func finishRichSend(
        _ session: RichSendSession,
        dispatched: Bool,
        draftCleared: Bool,
        secondary: Bool = false
    ) -> Bool {
        _ = secondary
            ? secondaryAttachments.finishSend(session.attachments, cleared: dispatched)
            : primaryAttachments.finishSend(session.attachments, cleared: dispatched)
        let origin = session.draft.visit.origin
        let cleared = dispatched && draftCleared
        let stillViewingOrigin = finishSubmission(session.draft, cleared: cleared, secondary: secondary)
        if dispatched && !draftCleared {
            if stillViewingOrigin {
                do {
                    let saved = try core.loadDraft(environmentId: origin.environment, threadId: origin.thread)
                    if secondary {
                        secondaryDraftDebouncer.cancel()
                        secondaryComposer.reloadSaved(saved ?? "")
                    } else {
                        primaryDraftDebouncer.cancel()
                        composer.reloadSaved(saved ?? "")
                    }
                } catch { /* Keep the recoverable draft in the composer. */ }
            }
            reportThreadError(
                "Message sent. The saved draft could not be cleared safely; check the conversation before sending again.",
                for: origin,
                secondary: secondary
            )
        }
        return stillViewingOrigin
    }

    @discardableResult
    func flushPendingDrafts() -> Bool {
        let primaryOk = flushEditedDraftForTermination(secondary: false)
        let secondaryOk = flushEditedDraftForTermination(secondary: true)
        // Always drain the shared queue so externally enqueued operations (such as
        // off-thread finishRichSend clears or async disconnect flushes) complete before exit.
        draftWriterQueue.sync {}
        var retainedOk = true
        if !unpersistedDraftsByOrigin.isEmpty {
            let core = self.core
            let persisted = self.persistedDraftVersions
            let activeOrigins = Set([composer.visit?.origin, secondaryComposer.visit?.origin].compactMap { $0 })
            for (origin, pending) in unpersistedDraftsByOrigin where !activeOrigins.contains(origin) {
                if persisted.hasPersistedAtLeast(pending.version) {
                    unpersistedDraftsByOrigin.removeValue(forKey: origin)
                    continue
                }
                do {
                    try draftWriterQueue.sync {
                        if persisted.hasPersistedAtLeast(pending.version) { return }
                        try core.saveDraft(environmentId: origin.environment, threadId: origin.thread, text: pending.text)
                        persisted.record(pending.version)
                    }
                    unpersistedDraftsByOrigin.removeValue(forKey: origin)
                } catch {
                    retainedOk = false
                }
            }
        }
        retireIdleDraftVersions()
        return primaryOk && secondaryOk && retainedOk
    }

    func waitForPendingDraftSaves() async {
        await primaryDraftDebouncer.waitForIdle()
        await secondaryDraftDebouncer.waitForIdle()
    }

    private func retireIdleDraftVersions() {
        guard !primaryDraftDebouncer.hasPendingWork && !secondaryDraftDebouncer.hasPendingWork else {
            return
        }
        let keep = Set(unpersistedDraftsByOrigin.keys)
        persistedDraftVersions.retainOnly(keep)
        if keep.isEmpty {
            latestSavedByOrigin.removeAll()
        } else {
            latestSavedByOrigin = latestSavedByOrigin.filter { keep.contains($0.key) }
        }
    }

    private func recordDraftSaved(_ save: ComposerDraftState.PendingSave, secondary: Bool) {
        let origin = save.visit.origin
        if let current = latestSavedByOrigin[origin], current.isAtLeastAsNew(as: save.version) {
            // Preserve newer saved version.
        } else {
            latestSavedByOrigin[origin] = save.version
        }
        if latestSavedByOrigin.count > 64 {
            var keep = Set([composer.visit?.origin, secondaryComposer.visit?.origin].compactMap { $0 })
            keep.formUnion(unpersistedDraftsByOrigin.keys)
            latestSavedByOrigin = latestSavedByOrigin.filter { keep.contains($0.key) }
        }
        if let retained = unpersistedDraftsByOrigin[origin],
           save.version.isAtLeastAsNew(as: retained.version) {
            unpersistedDraftsByOrigin.removeValue(forKey: origin)
        }
        if secondary {
            secondaryComposer.markSaved(save)
        } else {
            composer.markSaved(save)
        }
        retireIdleDraftVersions()
    }

    private func handleDraftSaveCompleted(_ save: ComposerDraftState.PendingSave, error: Error?, secondary: Bool) {
        if let error {
            defer { retireIdleDraftVersions() }
            let origin = save.visit.origin
            if let latest = latestSavedByOrigin[origin], latest.isAtLeastAsNew(as: save.version) {
                return
            }
            if persistedDraftVersions.hasPersistedAtLeast(save.version) {
                return
            }
            let draft = secondary ? secondaryComposer : composer
            if draft.visit == save.visit {
                if !draft.hasSaved(save) {
                    showPaneError(error.localizedDescription, secondary: secondary)
                }
            } else {
                if let retained = unpersistedDraftsByOrigin[origin],
                   retained.version.isStrictlyNewer(than: save.version) {
                    return
                }
                unpersistedDraftsByOrigin[origin] = save
                errorBanner = "Could not save draft: \(error.localizedDescription)"
            }
            return
        }
        recordDraftSaved(save, secondary: secondary)
    }

    private func retainUnpersistedDraft(_ save: ComposerDraftState.PendingSave) {
        let origin = save.visit.origin
        if let existing = unpersistedDraftsByOrigin[origin],
           existing.version.isStrictlyNewer(than: save.version) {
            return
        }
        unpersistedDraftsByOrigin[origin] = save
    }

    private func enqueuePendingDraftFlushes() {
        if let pending = composer.pendingSave() {
            retainUnpersistedDraft(pending)
            primaryDraftDebouncer.enqueueImmediateFlush(pending)
        }
        if let pending = secondaryComposer.pendingSave() {
            retainUnpersistedDraft(pending)
            secondaryDraftDebouncer.enqueueImmediateFlush(pending)
        }
    }

    private func loadDraftAsync(environmentId: String, threadId: String) async throws -> String {
        let core = self.core
        let queue = self.draftWriterQueue
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do {
                    let saved = try core.loadDraft(environmentId: environmentId, threadId: threadId) ?? ""
                    continuation.resume(returning: saved)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private func flushEditedDraftAsync(secondary: Bool = false) async -> Bool {
        let debouncer = secondary ? secondaryDraftDebouncer : primaryDraftDebouncer
        while true {
            let pending = secondary ? secondaryComposer.pendingSave() : composer.pendingSave()
            guard pending != nil || debouncer.hasPendingWork else { return true }
            do {
                try await debouncer.flush(pending)
                if let pending {
                    recordDraftSaved(pending, secondary: secondary)
                }
            } catch {
                showPaneError(error.localizedDescription, secondary: secondary)
                return false
            }
            let stillDirty = secondary ? secondaryComposer.needsSave : composer.needsSave
            if !stillDirty {
                return true
            }
        }
    }

    private func flushEditedDraftForTermination(secondary: Bool = false) -> Bool {
        let debouncer = secondary ? secondaryDraftDebouncer : primaryDraftDebouncer
        let pending = secondary ? secondaryComposer.pendingSave() : composer.pendingSave()
        do {
            try debouncer.flushSyncForTermination(pending)
            if let pending {
                recordDraftSaved(pending, secondary: secondary)
            }
            return true
        } catch {
            showPaneError(error.localizedDescription, secondary: secondary)
            return false
        }
    }

    func outboxItems(for threadId: String?) -> [ComposerOutboxEntry] {
        guard let threadId, let envId = activeProfile?.environmentId else { return [] }
        return (outboxByThread[threadId] ?? []).filter { $0.environmentId == envId }
    }

    func stashOutboxItem(
        environmentId: String,
        threadId: String,
        text: String,
        dispatchMode: String,
        targetRunId: String?,
        failureReason: String
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        var list = outboxByThread[threadId] ?? []
        if let last = list.last, last.text == text && last.environmentId == environmentId {
            return
        }
        list.append(
            ComposerOutboxEntry(
                environmentId: environmentId,
                threadId: threadId,
                text: text,
                dispatchMode: dispatchMode,
                targetRunId: targetRunId,
                failureReason: failureReason
            )
        )
        if list.count > 10 {
            list.removeFirst(list.count - 10)
        }
        outboxByThread[threadId] = list
    }

    func discardOutboxItem(id: UUID, threadId: String) {
        guard var list = outboxByThread[threadId] else { return }
        list.removeAll { $0.id == id }
        if list.isEmpty {
            outboxByThread.removeValue(forKey: threadId)
        } else {
            outboxByThread[threadId] = list
        }
    }

    func isSubscriptionAccount(instanceId: String?, driver: String?) -> Bool {
        guard !quotaAccounts.isEmpty else { return false }
        let targetDriver = (driver ?? "").lowercased()
        let targetInstance = (instanceId ?? "").lowercased()
        for acct in quotaAccounts {
            let acctDriver = acct.driver.lowercased()
            let acctLabel = acct.sourceLabel.lowercased()
            let acctId = acct.accountId.lowercased()
            let matchesDriver = !targetDriver.isEmpty && (acctDriver.contains(targetDriver) || targetDriver.contains(acctDriver))
            let matchesInstance = !targetInstance.isEmpty
                && (acctLabel.contains(targetInstance)
                    || targetInstance.contains(acctLabel)
                    || acctId == targetInstance
                    || acctDriver == targetInstance)
            if matchesDriver || matchesInstance {
                return true
            }
        }
        return false
    }

    func activeQuotaWait(for threadId: String?) -> QuotaWaitState? {
        guard let threadId, let envId = activeProfile?.environmentId,
              let state = quotaWaitByThread[threadId],
              state.environmentId == envId else {
            return nil
        }
        return state
    }

    func scheduleQuotaWait(
        threadId: String,
        providerLabel: String,
        retryAt: Date,
        reason: String,
        pendingText: String? = nil,
        dispatchMode: String = "start_immediately",
        targetRunId: String? = nil,
        secondary: Bool = false
    ) {
        guard let envId = activeProfile?.environmentId else { return }
        quotaWaitTasks[threadId]?.cancel()
        quotaWaitFenceToken &+= 1
        let token = quotaWaitFenceToken
        let generation = connectionGeneration
        let state = QuotaWaitState(
            token: token,
            environmentId: envId,
            threadId: threadId,
            providerLabel: providerLabel,
            retryAt: retryAt,
            reason: reason,
            pendingText: pendingText,
            dispatchMode: dispatchMode,
            targetRunId: targetRunId,
            secondary: secondary
        )
        quotaWaitByThread[threadId] = state

        quotaWaitTasks[threadId] = Task { [weak self] in
            let delay = max(0.5, retryAt.timeIntervalSinceNow)
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard let self, !Task.isCancelled else { return }
            guard self.connectionGeneration == generation,
                  self.activeProfile?.environmentId == envId,
                  self.quotaWaitByThread[threadId]?.token == token else {
                return
            }
            self.quotaWaitByThread.removeValue(forKey: threadId)
            self.quotaWaitTasks.removeValue(forKey: threadId)
            if let retryText = state.pendingText, !retryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                do {
                    _ = try await self.sendRichMessage(
                        environmentId: envId,
                        on: generation,
                        threadId: threadId,
                        text: retryText,
                        images: [],
                        dispatchMode: state.dispatchMode,
                        targetRunId: state.targetRunId
                    )
                } catch {
                    if self.connectionGeneration == generation,
                       self.activeProfile?.environmentId == envId,
                       !(error is CancellationError) {
                        self.reportThreadError(
                            Self.friendlyError(error),
                            for: ComposerDraftState.Origin(environment: envId, thread: threadId),
                            secondary: secondary,
                            originProviderInstanceId: nil
                        )
                    }
                }
            }
        }
    }

    private func setPaneError(
        _ message: String?,
        secondary: Bool,
        originProviderInstanceId: String? = nil,
        projectedProviderError: ActiveProjectedProviderError? = nil
    ) {
        guard let message else {
            if secondary {
                secondaryAuthErrorState = nil
                secondaryActiveProjectedProviderError = nil
                secondaryError = nil
            } else {
                primaryAuthErrorState = nil
                primaryActiveProjectedProviderError = nil
                primaryError = nil
            }
            return
        }
        let targetThread = secondary ? secondaryThread : activeThread
        let currentVisitId = targetThread?.visitId
        let captured: BoundPaneAuthErrorState? = {
            guard let originId = originProviderInstanceId, !originId.isEmpty else {
                return nil
            }
            let origin = providers.first(where: { $0.instanceId == originId })
            return BoundPaneAuthErrorState.capture(
                paneError: message,
                visitId: currentVisitId,
                originProviderInstanceId: originId,
                originIsExplicitAuthFailure: origin?.isExplicitAuthFailureState ?? false
            )
        }()
        if secondary {
            secondaryAuthErrorState = captured
            secondaryActiveProjectedProviderError = projectedProviderError
            secondaryError = message
        } else {
            primaryAuthErrorState = captured
            primaryActiveProjectedProviderError = projectedProviderError
            primaryError = message
        }
    }

    private func evaluateBoundAuthErrorRecovery(against nextProviders: [FfiProviderEntry]) {
        if var state = primaryAuthErrorState {
            if primaryError != state.errorText {
                primaryAuthErrorState = nil
            } else if let origin = nextProviders.first(where: { $0.instanceId == state.originProviderInstanceId }) {
                if state.evaluateOriginUpdate(
                    originProviderId: origin.instanceId,
                    isEnabled: origin.enabled,
                    isInstalled: origin.installed,
                    isExplicitAuthFailure: origin.isExplicitAuthFailureState,
                    isHealthyAuthenticated: origin.isHealthyAuthenticated
                ) {
                    if let active = primaryActiveProjectedProviderError,
                       active.originProviderInstanceId == state.originProviderInstanceId
                    {
                        consumedProviderErrors.record(active.fingerprint)
                    }
                    primaryActiveProjectedProviderError = nil
                    primaryAuthErrorState = nil
                    primaryError = nil
                } else {
                    primaryAuthErrorState = state
                }
            }
        }
        if var state = secondaryAuthErrorState {
            if secondaryError != state.errorText {
                secondaryAuthErrorState = nil
            } else if let origin = nextProviders.first(where: { $0.instanceId == state.originProviderInstanceId }) {
                if state.evaluateOriginUpdate(
                    originProviderId: origin.instanceId,
                    isEnabled: origin.enabled,
                    isInstalled: origin.installed,
                    isExplicitAuthFailure: origin.isExplicitAuthFailureState,
                    isHealthyAuthenticated: origin.isHealthyAuthenticated
                ) {
                    if let active = secondaryActiveProjectedProviderError,
                       active.originProviderInstanceId == state.originProviderInstanceId
                    {
                        consumedProviderErrors.record(active.fingerprint)
                    }
                    secondaryActiveProjectedProviderError = nil
                    secondaryAuthErrorState = nil
                    secondaryError = nil
                } else {
                    secondaryAuthErrorState = state
                }
            }
        }
    }

    func cancelQuotaWait(for threadId: String) {
        quotaWaitFenceToken &+= 1
        quotaWaitTasks.removeValue(forKey: threadId)?.cancel()
        quotaWaitByThread.removeValue(forKey: threadId)
    }

    func cancelAllQuotaWaits() {
        quotaWaitFenceToken &+= 1
        for (_, task) in quotaWaitTasks { task.cancel() }
        quotaWaitTasks.removeAll()
        quotaWaitByThread.removeAll()
    }

    func showPaneError(_ message: String, secondary: Bool, originProviderInstanceId: String? = nil) {
        setPaneError(message, secondary: secondary, originProviderInstanceId: originProviderInstanceId)
    }

    func reportThreadError(
        _ message: String,
        for origin: ComposerDraftState.Origin,
        secondary: Bool,
        originProviderInstanceId: String? = nil
    ) {
        guard activeProfile?.environmentId == origin.environment else { return }
        if let parsed = QuotaWaitParser.parseRateLimit(errorMessage: message) {
            let thread = secondary ? secondaryThread : activeThread
            let providerName = thread?.modelSelection?.provider
                ?? thread?.providerInstanceId
                ?? "Provider"
            let latestOutbox = outboxByThread[origin.thread]?.last
            scheduleQuotaWait(
                threadId: origin.thread,
                providerLabel: providerName,
                retryAt: parsed.retryAt,
                reason: parsed.reason,
                pendingText: latestOutbox?.text,
                dispatchMode: latestOutbox?.dispatchMode ?? "start_immediately",
                targetRunId: latestOutbox?.targetRunId,
                secondary: secondary
            )
            return
        }
        if composer.visit?.origin == origin {
            pendingThreadErrors.removeValue(forKey: origin)
            showPaneError(message, secondary: false, originProviderInstanceId: originProviderInstanceId)
        } else if secondaryComposer.visit?.origin == origin {
            pendingThreadErrors.removeValue(forKey: origin)
            showPaneError(message, secondary: true, originProviderInstanceId: originProviderInstanceId)
        } else {
            pendingThreadErrors[origin] = PendingThreadError(
                message: message,
                originProviderInstanceId: originProviderInstanceId
            )
        }
    }

    func clearPrimaryError() {
        if let active = primaryActiveProjectedProviderError {
            consumedProviderErrors.record(active.fingerprint)
            primaryActiveProjectedProviderError = nil
        }
        primaryError = nil
    }

    func clearSecondaryError() {
        if let active = secondaryActiveProjectedProviderError {
            consumedProviderErrors.record(active.fingerprint)
            secondaryActiveProjectedProviderError = nil
        }
        secondaryError = nil
    }

    private func threadDisplayLabel(for threadId: String) -> String {
        if let title = threadsById[threadId]?.title
            .trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return threadId
    }

    private func reportSidebarThreadError(_ message: String, threadId: String) {
        errorBanner = "\(threadDisplayLabel(for: threadId)): \(message)"
    }

    @discardableResult
    private func finishSubmission(_ submission: ComposerDraftState.Submission, cleared: Bool, secondary: Bool) -> Bool {
        draftClearEpoch &+= 1
        if cleared {
            unpersistedDraftsByOrigin.removeValue(forKey: submission.visit.origin)
            retireIdleDraftVersions()
        }
        return secondary ? secondaryComposer.finish(submission, cleared: cleared) : composer.finish(submission, cleared: cleared)
    }

    @discardableResult
    func sendCurrentMessage(on visit: ComposerDraftState.Visit?) -> Task<Void, Never>? {
        sendMessage(on: visit, secondary: false)
    }

    @discardableResult
    func sendSecondaryMessage(on visit: ComposerDraftState.Visit?) -> Task<Void, Never>? {
        sendMessage(on: visit, secondary: true)
    }

    @discardableResult
    private func sendMessage(on visit: ComposerDraftState.Visit?, secondary: Bool) -> Task<Void, Never>? {
        guard let visit,
              (secondary ? secondaryComposer.visit : composer.visit) == visit,
              activeProfile?.environmentId == visit.origin.environment,
              let thread = secondary ? secondaryThread : activeThread, thread.threadId == visit.origin.thread,
              !secondary || (canActInSecondary && thread.status == .live) else { return nil }
        let reserved = secondary
            ? secondaryComposer.beginPendingFlush(on: visit)
            : composer.beginPendingFlush(on: visit)
        guard let reserved else { return nil }

        let submission = reserved.submission
        let pendingSave = reserved.pendingSave
        let steerRunId = thread.steerableRunId
        let generation = connectionGeneration
        let debouncer = secondary ? secondaryDraftDebouncer : primaryDraftDebouncer

        return Task { @MainActor in
            if pendingSave != nil || debouncer.hasPendingWork {
                do {
                    try await debouncer.flush(pendingSave)
                    if let pendingSave {
                        self.recordDraftSaved(pendingSave, secondary: secondary)
                    }
                } catch {
                    _ = self.finishSubmission(submission, cleared: false, secondary: secondary)
                    if self.connectionGeneration == generation {
                        self.reportThreadError(Self.friendlyError(error), for: visit.origin, secondary: secondary)
                    }
                    return
                }
            }
            guard self.connectionGeneration == generation,
                  self.activeProfile?.environmentId == visit.origin.environment else {
                _ = self.finishSubmission(submission, cleared: false, secondary: secondary)
                return
            }

            let core = self.core
            let prepareResult = await Self.background {
                try core.prepareMessage(
                    environmentId: visit.origin.environment,
                    threadId: visit.origin.thread,
                    text: submission.text,
                    steerRunId: steerRunId
                )
            }
            guard self.connectionGeneration == generation,
                  self.activeProfile?.environmentId == visit.origin.environment else {
                _ = self.finishSubmission(submission, cleared: false, secondary: secondary)
                return
            }
            let prepared: PreparedMessage
            switch prepareResult {
            case .success(let value):
                prepared = value
            case .failure(let error):
                _ = self.finishSubmission(submission, cleared: false, secondary: secondary)
                if self.connectionGeneration == generation {
                    let friendly = Self.friendlyError(error)
                    if Self.isTransientTransportMessage(friendly) {
                        self.stashOutboxItem(
                            environmentId: visit.origin.environment,
                            threadId: visit.origin.thread,
                            text: submission.text,
                            dispatchMode: steerRunId != nil ? "steer_active" : "start_immediately",
                            targetRunId: steerRunId,
                            failureReason: friendly
                        )
                    }
                    self.reportThreadError(
                        friendly,
                        for: visit.origin,
                        secondary: secondary,
                        originProviderInstanceId: nil
                    )
                }
                return
            }

            let result = await Self.background { try core.sendPreparedMessage(prepared: prepared) }
            switch result {
            case .success(let cleared):
                if cleared {
                    // Dispatch succeeded (server ACKed); honor the clear for this submission ID even after a reconnect.
                    _ = self.finishSubmission(submission, cleared: true, secondary: secondary)
                    return
                }
                // Keep the submission locked while recovering the saved draft so concurrent edits cannot be lost.
                let loadedSaved = try? await self.loadDraftAsync(
                    environmentId: visit.origin.environment,
                    threadId: visit.origin.thread
                )
                let stillViewing = self.finishSubmission(submission, cleared: false, secondary: secondary)
                guard self.connectionGeneration == generation else { return }
                if self.activeProfile?.environmentId == visit.origin.environment {
                    if stillViewing, let saved = loadedSaved {
                        if secondary {
                            self.secondaryDraftDebouncer.cancel()
                            self.secondaryComposer.reloadSaved(saved)
                        } else {
                            self.primaryDraftDebouncer.cancel()
                            self.composer.reloadSaved(saved)
                        }
                    }
                    self.reportThreadError(
                        "Message sent. The saved draft could not be cleared safely; check the conversation before sending again.",
                        for: visit.origin,
                        secondary: secondary
                    )
                }
            case .failure(let error):
                _ = self.finishSubmission(submission, cleared: false, secondary: secondary)
                if self.connectionGeneration == generation {
                    let friendly = Self.friendlyError(error)
                    if Self.isTransientTransportMessage(friendly) {
                        self.stashOutboxItem(
                            environmentId: visit.origin.environment,
                            threadId: visit.origin.thread,
                            text: submission.text,
                            dispatchMode: steerRunId != nil ? "steer_active" : "start_immediately",
                            targetRunId: steerRunId,
                            failureReason: friendly
                        )
                    }
                    self.reportThreadError(
                        friendly,
                        for: visit.origin,
                        secondary: secondary,
                        originProviderInstanceId: nil
                    )
                }
            }
        }
    }

    @discardableResult
    func interruptActiveRun() -> Task<Void, Never>? {
        guard let threadId = actionableSelectedThreadId,
              activeThread?.threadId == threadId,
              let runId = activeThread?.activeRunId else { return nil }
        return edit(threadId, .interrupt(runId: runId))
    }

    @discardableResult
    func interruptSecondaryRun(on visit: ComposerDraftState.Visit?, runId: String) -> Task<Void, Never>? {
        guard let visit, secondaryComposer.visit == visit, canActInSecondary,
              let thread = secondaryThread, thread.status == .live,
              thread.threadId == visit.origin.thread, thread.activeRunId == runId else { return nil }
        return dispatch(on: connectionGeneration, threadId: visit.origin.thread, secondary: true) { environment in
            try core.prepareThreadEdit(environmentId: environment, threadId: visit.origin.thread, edit: .interrupt(runId: runId))
        }
    }

    func isRetryingRemoteStop(threadId: String) -> Bool {
        retryingRemoteStopThreadIds.contains(threadId)
    }

    func unconfirmedRemoteStopPresentation(
        for threadId: String,
        detail: FfiThreadDetailViewModel?
    ) -> UnconfirmedRemoteStopPresentation? {
        let shellRow = sidebar.threads.first(where: { $0.id == threadId })
        let detailLoaded = detail?.threadId == threadId && detail?.status != .empty
        let detailInfo = detailLoaded ? detail?.remoteStopStatus.map(Self.remoteStopInfo) : nil
        let shellInfo = shellRow?.remoteStopStatus.map(Self.remoteStopInfo)
        let resolved = RemoteStopPresentation.resolveStatus(
            detailLoaded: detailLoaded,
            detailStatus: detailInfo,
            shellStatus: shellInfo
        )
        let holderId = resolved?.writerLockHolderThreadId
        let holderTitle = holderId.flatMap { id in
            sidebar.threads.first(where: { $0.id == id })?.title
        }
        return RemoteStopPresentation.presentUnconfirmedRemoteStop(
            threadId: threadId,
            status: resolved,
            writerLockHolderTitle: holderTitle
        )
    }

    func forceStopThread(threadId: String, runId: String?, secondary: Bool = false) {
        guard isLiveConnection,
              let environment = activeProfile?.environmentId,
              !retryingRemoteStopThreadIds.contains(threadId) else { return }
        let generation = connectionGeneration
        retryingRemoteStopThreadIds.insert(threadId)
        let core = self.core
        let origin = ComposerDraftState.Origin(environment: environment, thread: threadId)
        Task { [weak self] in
            let result: Result<FfiForceStopThreadResult, Error> = await Task.detached {
                do {
                    return .success(
                        try core.forceStopThread(
                            environmentId: environment,
                            threadId: threadId,
                            runId: runId
                        )
                    )
                } catch {
                    return .failure(error)
                }
            }.value
            guard let self else { return }
            self.retryingRemoteStopThreadIds.remove(threadId)
            guard self.connectionGeneration == generation else { return }
            switch result {
            case .success(let outcome):
                let remoteInfo = outcome.remoteStop.map(Self.remoteStopInfo)
                let holderId = remoteInfo?.writerLockHolderThreadId
                let holderTitle = holderId.flatMap { id in
                    id == threadId ? nil : self.sidebar.threads.first(where: { $0.id == id })?.title
                }
                if let notice = RemoteStopPresentation.presentForceStopOutcome(
                    threadId: threadId,
                    outcome: outcome.outcome,
                    sharedWithThreadIds: outcome.sharedWithThreadIds,
                    remoteStop: remoteInfo,
                    writerLockHolderTitle: holderTitle
                ) {
                    self.reportThreadError(notice.bannerMessage, for: origin, secondary: secondary)
                }
            case .failure(let error):
                self.reportThreadError(Self.friendlyError(error), for: origin, secondary: secondary)
            }
        }
    }

    private static func remoteStopInfo(_ status: FfiRemoteStopStatus) -> RemoteStopStatusInfo {
        RemoteStopStatusInfo(
            state: status.state,
            needsAttention: status.needsAttention,
            runId: status.runId,
            writerLockHolderThreadId: status.writerLockHolderThreadId,
            detail: status.detail
        )
    }

    @discardableResult
    private func dispatch(
        on generation: UUID,
        threadId: String? = nil,
        completed: (() -> Void)? = nil,
        acknowledged: ((UInt64?) -> Void)? = nil,
        finished: (() -> Void)? = nil,
        secondary: Bool = false,
        sidebarAction: Bool = false,
        onFailureOrStale: (() -> Void)? = nil,
        _ prepare: (String) throws -> PreparedThreadAction
    ) -> Task<Void, Never>? {
        guard connectionGeneration == generation, let environment = activeProfile?.environmentId else {
            finished?()
            onFailureOrStale?()
            return nil
        }
        let capturedSecondaryVisit = secondaryVisitId
        let origin = threadId.map { ComposerDraftState.Origin(environment: environment, thread: $0) }
        let reportFailure: (Error) -> Void = { error in
            onFailureOrStale?()
            let friendly = Self.friendlyError(error)
            if sidebarAction, let threadId {
                self.reportSidebarThreadError(friendly, threadId: threadId)
            } else if let origin {
                self.reportThreadError(
                    friendly,
                    for: origin,
                    secondary: secondary,
                    originProviderInstanceId: nil
                )
            } else if !secondary || self.secondaryVisitId == capturedSecondaryVisit {
                self.showPaneError(
                    friendly,
                    secondary: secondary,
                    originProviderInstanceId: nil
                )
            }
        }
        do {
            let action = try prepare(environment)
            return perform(
                on: generation,
                { [core] in try core.dispatchPreparedThreadAction(action: action) },
                ifStale: {
                    finished?()
                    onFailureOrStale?()
                }
            ) { result in
                finished?()
                switch result {
                case .success(let sequence):
                    acknowledged?(sequence)
                    if !secondary || self.secondaryVisitId == capturedSecondaryVisit {
                        completed?()
                    }
                case .failure(let error):
                    reportFailure(error)
                }
            }
        } catch {
            finished?()
            reportFailure(error)
            return nil
        }
    }

    func respondApproval(threadId: String, requestId: String, decision: String, feedback: String? = nil, on generation: UUID) {
        guard actionableSelectedThreadId == threadId, activeThread?.pendingRequests.contains(where: {
            $0.threadId == threadId && $0.requestId == requestId
        }) == true else { return }
        dispatch(on: generation, threadId: threadId) { environment in
            try core.prepareApproval(environmentId: environment, threadId: threadId, requestId: requestId,
                                     decision: decision, feedback: feedback)
        }
    }

    func respondSecondaryApproval(threadId: String, requestId: String, decision: String, feedback: String? = nil, on generation: UUID) {
        guard canActInSecondary, secondaryThreadId == threadId, let thread = secondaryThread, thread.status == .live,
              thread.pendingRequests.contains(where: { $0.threadId == threadId && $0.requestId == requestId }) else { return }
        dispatch(on: generation, threadId: threadId, secondary: true) { environment in
            try core.prepareApproval(environmentId: environment, threadId: threadId, requestId: requestId,
                                     decision: decision, feedback: feedback)
        }
    }

    func respondUserInput(threadId: String, requestId: String, answers: [String: UserInputAnswerValue],
                          on generation: UUID, finished: (() -> Void)? = nil) {
        submitUserInput(threadId: threadId, requestId: requestId, answers: answers, on: generation, secondary: false, finished: finished)
    }

    func respondSecondaryUserInput(threadId: String, requestId: String, answers: [String: UserInputAnswerValue],
                                   on generation: UUID, finished: (() -> Void)? = nil) {
        submitUserInput(threadId: threadId, requestId: requestId, answers: answers, on: generation, secondary: true, finished: finished)
    }

    func dismissUserInput(threadId: String, requestId: String, on generation: UUID, finished: (() -> Void)? = nil) {
        submitUserInputDismiss(threadId: threadId, requestId: requestId, on: generation, secondary: false, finished: finished)
    }

    func dismissSecondaryUserInput(threadId: String, requestId: String, on generation: UUID, finished: (() -> Void)? = nil) {
        submitUserInputDismiss(threadId: threadId, requestId: requestId, on: generation, secondary: true, finished: finished)
    }

    private func matchingPendingRequest(threadId: String, requestId: String, secondary: Bool) -> FfiPendingRequestCard? {
        let thread: FfiThreadDetailViewModel?
        if secondary {
            guard canActInSecondary, secondaryThreadId == threadId, secondaryThread?.status == .live else { return nil }
            thread = secondaryThread
        } else {
            guard actionableSelectedThreadId == threadId else { return nil }
            thread = activeThread
        }
        return thread?.pendingRequests.first { $0.threadId == threadId && $0.requestId == requestId }
    }

    private func submitUserInput(threadId: String, requestId: String, answers: [String: UserInputAnswerValue],
                                 on generation: UUID, secondary: Bool, finished: (() -> Void)?) {
        guard let request = matchingPendingRequest(threadId: threadId, requestId: requestId, secondary: secondary),
              UserInputFormState.canRespond(responseCapability: request.responseCapability) else {
            finished?()
            return
        }
        dispatch(on: generation, threadId: threadId, finished: finished, secondary: secondary) { environment in
            let answersJson = try UserInputAnswerBuilder.encodeAnswersJson(answers)
            return try core.prepareUserInputResponse(environmentId: environment, threadId: threadId,
                                                     requestId: requestId, answersJson: answersJson)
        }
    }

    private func submitUserInputDismiss(threadId: String, requestId: String,
                                        on generation: UUID, secondary: Bool, finished: (() -> Void)?) {
        guard let request = matchingPendingRequest(threadId: threadId, requestId: requestId, secondary: secondary),
              request.dismissible else {
            finished?()
            return
        }
        dispatch(on: generation, threadId: threadId, finished: finished, secondary: secondary) { environment in
            try core.prepareUserInputDismiss(environmentId: environment, threadId: threadId, requestId: requestId)
        }
    }

    @discardableResult
    func setThreadPinned(_ threadId: String, pinned: Bool) -> Task<Void, Never>? {
        edit(threadId, .pin(pinned: pinned), sidebarAction: true)
    }

    @discardableResult
    func setThreadSettled(_ threadId: String, settled: Bool) -> Task<Void, Never>? {
        edit(threadId, .settle(settled: settled), sidebarAction: true)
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

    @discardableResult
    func setThreadArchived(_ threadId: String, archived: Bool, on generation: UUID) -> Task<Void, Never>? {
        guard sidebar.threads.contains(where: { $0.id == threadId }) else { return nil }
        return dispatch(on: generation, threadId: threadId, sidebarAction: true) { environment in
            try core.prepareThreadArchive(environmentId: environment, threadId: threadId, archived: archived)
        }
    }

    func openSelectedThreadInBrowser() {
        guard pendingSelectedThreadId == nil,
              let base = activeProfile?.url.trimmingCharacters(in: CharacterSet(charactersIn: "/")) else {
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
        if case .live(let environment, _) = state, activeProfile?.environmentId != environment { return }
        connectionState = state
        if case .live = state {
            // A refreshed thread stream marks the snapshot live, not the connection handshake.
        } else {
            if activeThread?.status == .live { activeThread?.status = .cached }
            if secondaryThread?.status == .live { secondaryThread?.status = .cached }
            if sidebar.status == .live { sidebar.status = .cached }
        }
        switch state {
        case .cfAccessBlocked(let status):
            errorBanner = "Cloudflare Access blocked the connection (HTTP \(status)). Check your Service Token."
        case .authRequired(let reason):
            errorBanner = "Authentication expired: \(reason). Please re-pair."
        case .live(let environment, _):
            errorBanner = credentialWarning
            if Self.isTransientTransportMessage(primaryError) { primaryError = nil }
            if Self.isTransientTransportMessage(secondaryError) { secondaryError = nil }
            if Self.isTransientTransportMessage(diffError) { diffError = nil }
            if Self.isTransientTransportMessage(secondaryDiffError) { secondaryDiffError = nil }
            if Self.isTransientTransportMessage(serverSettingsError) { serverSettingsError = nil }
            pendingThreadErrors = pendingThreadErrors.filter { origin, pending in
                !(origin.environment == environment && Self.isTransientTransportMessage(pending.message))
            }
            if activeProfile?.environmentId == environment {
                if !hasLoadedServerSettingsForActiveProfile, !isLoadingServerSettings {
                    loadServerSettings()
                }
                onLiveEnvironmentConnected?(environment)
            }
        default:
            break
        }
    }

    fileprivate func handleTokenRenewed(environmentId: String, accessToken: String, expiresAt: Int64?) {
        guard activeProfile?.environmentId == environmentId else { return }
        let message = "The renewed credentials could not be saved to the Login Keychain. You may need to re-pair on reconnect."
        do {
            guard let binding = activeProfile?.credentialBinding else { throw LoginKeychainStore.SaveError.binding }
            try credentials.renew(binding, accessToken: accessToken, expiresAt: expiresAt)
            if errorBanner == credentialWarning { errorBanner = nil }
            credentialWarning = nil
        } catch {
            credentialWarning = message
            errorBanner = message
        }
    }

    private func refreshSidebarSections() {
        let rebuilt = sidebarGroupCache.update(
            snapshotVersion: sidebarSnapshotVersion,
            projects: sidebar.projects,
            threads: sidebar.threads,
            searchQuery: searchQuery,
            showSettledThreads: showSettledThreads,
            filter: sidebarFilter,
            projectId: \.id,
            projectTitle: \.title,
            isProjectArchived: \.archived,
            threadProjectId: \.projectId,
            isThreadArchived: \.archived,
            isThreadSettled: \.settled,
            threadTitle: \.title,
            threadBranch: \.branch,
            isThreadActive: \.isLiveRun,
            isThreadAttention: { $0.pendingRequestId != nil || $0.remoteStopStatus?.state == "remote_state_unknown" },
            isThreadUnread: \.isUnread
        )
        if rebuilt && !(sidebarSections.isEmpty && sidebarGroupCache.sections.isEmpty) {
            sidebarSections = sidebarGroupCache.sections
        }
    }

    private func rebuildSidebarIndexes() {
        var nextProjects: [String: FfiProjectRow] = [:]
        nextProjects.reserveCapacity(sidebar.projects.count)
        for project in sidebar.projects {
            nextProjects[project.id] = project
        }
        var nextThreads: [String: FfiThreadRow] = [:]
        nextThreads.reserveCapacity(sidebar.threads.count)
        var nextSettled = 0
        var nextLive = 0
        var nextAttention = 0
        var nextUnread = 0
        for thread in sidebar.threads {
            nextThreads[thread.id] = thread
            guard !thread.archived else { continue }
            if thread.settled {
                nextSettled += 1
            }
            if !showSettledThreads && thread.settled { continue }
            let hasAttention = thread.pendingRequestId != nil || thread.remoteStopStatus?.state == "remote_state_unknown"
            if thread.isLiveRun || hasAttention { nextLive += 1 }
            if hasAttention { nextAttention += 1 }
            if thread.isUnread { nextUnread += 1 }
        }
        if projectsById != nextProjects { projectsById = nextProjects }
        if threadsById != nextThreads { threadsById = nextThreads }
        if settledActiveThreadCount != nextSettled { settledActiveThreadCount = nextSettled }
        if liveActiveThreadCount != nextLive { liveActiveThreadCount = nextLive }
        if attentionActiveThreadCount != nextAttention { attentionActiveThreadCount = nextAttention }
        if unreadActiveThreadCount != nextUnread { unreadActiveThreadCount = nextUnread }
    }

    fileprivate func handleSidebarUpdated(_ view: FfiSidebarViewModel) {
        let contentChanged =
            sidebar.generation != view.generation
            || sidebar.snapshotSequence != view.snapshotSequence
            || sidebar.projects.count != view.projects.count
            || sidebar.threads.count != view.threads.count
            || sidebar.projects != view.projects
            || sidebar.threads != view.threads
        sidebar = view
        if contentChanged {
            sidebarSnapshotVersion &+= 1
            rebuildSidebarIndexes()
            refreshSidebarSections()
        }
        onSidebarUpdated?(view)
    }

    private func reconcilePendingModelSwitch(
        for origin: ComposerDraftState.Origin,
        selection: ThreadModelSelectionDescriptor?,
        isAuthoritativeLiveSnapshot: Bool = false,
        visitId: UInt64? = nil,
        sequence: UInt64? = nil
    ) {
        guard let pending = pendingModelSwitches[origin] else { return }
        if pending.confirmsOnMatch, ThreadModelSelectionResolver.isSelected(
            providerInstanceId: pending.providerInstanceId,
            driver: pending.driver,
            modelSlug: pending.model,
            in: selection
        ) {
            pendingModelSwitches.removeValue(forKey: origin)
            return
        }
        if isAuthoritativeLiveSnapshot && pending.acknowledged {
            // Unrelated events also advance the thread, so only one at or past the receipt settles it.
            let isSettled: Bool
            if let acknowledgedSequence = pending.acknowledgedSequence {
                isSettled = sequence.map { $0 >= acknowledgedSequence } ?? false
            } else {
                isSettled = visitId != nil && pending.initiatedVisitId != visitId
            }
            if isSettled {
                pendingModelSwitches.removeValue(forKey: origin)
            }
        }
    }

    private func syncAuthoritativeProviderError(
        for thread: FfiThreadDetailViewModel,
        environmentId: String,
        secondary: Bool
    ) {
        guard thread.status == .live else { return }
        guard let next = thread.providerError else {
            // When projection drops to nil (e.g. retry succeeded), clear ONLY a currently
            // displayed non-auth projected error. Never clear unrecovered auth-expiry errors
            // (which wait for confirmed origin provider recovery) or unbound environment errors.
            if secondary {
                secondaryObservedProjectedError = nil
                if let active = secondaryActiveProjectedProviderError,
                   !active.isAuthExpiry,
                   secondaryAuthErrorState == nil,
                   secondaryError == active.message
                {
                    setPaneError(nil, secondary: true)
                }
            } else {
                primaryObservedProjectedError = nil
                if let active = primaryActiveProjectedProviderError,
                   !active.isAuthExpiry,
                   primaryAuthErrorState == nil,
                   primaryError == active.message
                {
                    setPaneError(nil, secondary: false)
                }
            }
            return
        }
        let resolvedEventKey = next.eventKey.isEmpty
            ? "\(next.providerInstanceId)|\(next.updatedAt)|\(next.message)"
            : next.eventKey
        let fingerprint = ThreadProviderErrorFingerprint(
            environmentId: environmentId,
            threadId: thread.threadId,
            eventKey: resolvedEventKey
        )
        guard !consumedProviderErrors.contains(fingerprint) else { return }
        let observed = ObservedProjectedError(visitId: thread.visitId, fingerprint: fingerprint)
        let previousObserved = secondary ? secondaryObservedProjectedError : primaryObservedProjectedError
        if previousObserved == observed { return }
        if secondary {
            secondaryObservedProjectedError = observed
        } else {
            primaryObservedProjectedError = observed
        }
        let origin = ComposerDraftState.Origin(environment: environmentId, thread: thread.threadId)
        let activeProjected = ActiveProjectedProviderError(
            fingerprint: fingerprint,
            originProviderInstanceId: next.providerInstanceId,
            message: next.message,
            isAuthExpiry: ProviderAuthHealth.isAuthExpiredMessage(next.message)
        )
        if composer.visit?.origin == origin {
            pendingThreadErrors.removeValue(forKey: origin)
            setPaneError(
                next.message,
                secondary: false,
                originProviderInstanceId: next.providerInstanceId,
                projectedProviderError: activeProjected
            )
        } else if secondaryComposer.visit?.origin == origin {
            pendingThreadErrors.removeValue(forKey: origin)
            setPaneError(
                next.message,
                secondary: true,
                originProviderInstanceId: next.providerInstanceId,
                projectedProviderError: activeProjected
            )
        }
    }

    fileprivate func handleThreadUpdated(_ view: FfiThreadDetailViewModel, environmentId: String) {
        guard activeProfile?.environmentId == environmentId else { return }
        var metadataOnly = view
        metadataOnly.rows = []
        if view.threadId == selectedThreadId, view.visitId == selectedVisitId {
            let origin = ComposerDraftState.Origin(environment: environmentId, thread: view.threadId)
            reconcilePendingModelSwitch(
                for: origin,
                selection: view.modelSelection?.descriptor,
                isAuthoritativeLiveSnapshot: view.status == .live,
                visitId: view.visitId,
                sequence: view.sequence
            )
            activeThread = metadataOnly
            activeThreadRows.replaceAll(with: view.rows)
            if view.status == .live, Self.isTransientTransportMessage(primaryError) {
                primaryError = nil
            }
            syncAuthoritativeProviderError(for: metadataOnly, environmentId: environmentId, secondary: false)
        } else if view.threadId == secondaryThreadId, view.visitId == secondaryVisitId {
            let origin = ComposerDraftState.Origin(environment: environmentId, thread: view.threadId)
            reconcilePendingModelSwitch(
                for: origin,
                selection: view.modelSelection?.descriptor,
                isAuthoritativeLiveSnapshot: view.status == .live,
                visitId: view.visitId,
                sequence: view.sequence
            )
            secondaryThread = metadataOnly
            secondaryThreadRows.replaceAll(with: view.rows)
            if view.status == .live, Self.isTransientTransportMessage(secondaryError) {
                secondaryError = nil
            }
            syncAuthoritativeProviderError(for: metadataOnly, environmentId: environmentId, secondary: true)
        }
    }

    fileprivate func handleThreadDelta(_ delta: FfiThreadDelta, environmentId: String) {
        guard activeProfile?.environmentId == environmentId, !delta.isEmpty else { return }
        if delta.threadId == selectedThreadId, delta.visitId == selectedVisitId {
            guard var current = latestActiveThread,
                  current.visitId == delta.visitId,
                  current.threadId == delta.threadId else { return }
            if let meta = delta.metadata {
                let origin = ComposerDraftState.Origin(environment: environmentId, thread: delta.threadId)
                reconcilePendingModelSwitch(
                    for: origin,
                    selection: meta.modelSelection?.descriptor,
                    isAuthoritativeLiveSnapshot: meta.status == .live,
                    visitId: delta.visitId,
                    sequence: meta.sequence
                )
                Self.applyMetadata(meta, to: &current)
                latestActiveThread = current
                liveTelemetry.update(primary: current)
                // Only invalidate structural activeThread observers when structural metadata changed;
                // high-frequency sequence/telemetry ticks stay isolated inside liveTelemetry.
                if Self.structuralMetadataChanged(from: structuralActiveThread, to: current) {
                    structuralActiveThread = current
                }
                syncAuthoritativeProviderError(for: current, environmentId: environmentId, secondary: false)
            }
            activeThreadRows.apply(
                removedItemIds: delta.removedItemIds,
                upserts: delta.upserts,
                textAppends: delta.textAppends
            )
        } else if delta.threadId == secondaryThreadId, delta.visitId == secondaryVisitId {
            guard var current = latestSecondaryThread,
                  current.visitId == delta.visitId,
                  current.threadId == delta.threadId else { return }
            if let meta = delta.metadata {
                let origin = ComposerDraftState.Origin(environment: environmentId, thread: delta.threadId)
                reconcilePendingModelSwitch(
                    for: origin,
                    selection: meta.modelSelection?.descriptor,
                    isAuthoritativeLiveSnapshot: meta.status == .live,
                    visitId: delta.visitId,
                    sequence: meta.sequence
                )
                Self.applyMetadata(meta, to: &current)
                latestSecondaryThread = current
                liveTelemetry.update(secondary: current)
                if Self.structuralMetadataChanged(from: structuralSecondaryThread, to: current) {
                    structuralSecondaryThread = current
                }
                syncAuthoritativeProviderError(for: current, environmentId: environmentId, secondary: true)
            }
            secondaryThreadRows.apply(
                removedItemIds: delta.removedItemIds,
                upserts: delta.upserts,
                textAppends: delta.textAppends
            )
        }
    }

    private static func structuralMetadataChanged(
        from previous: FfiThreadDetailViewModel?,
        to next: FfiThreadDetailViewModel
    ) -> Bool {
        guard let previous else { return true }
        return previous.visitId != next.visitId
            || previous.threadId != next.threadId
            || previous.title != next.title
            || previous.status != next.status
            || previous.activeRunId != next.activeRunId
            || previous.activeRunStatus != next.activeRunStatus
            || previous.providerInstanceId != next.providerInstanceId
            || previous.modelLabel != next.modelLabel
            || previous.modelSelection != next.modelSelection
            || previous.runtimeMode != next.runtimeMode
            || previous.interactionMode != next.interactionMode
            || previous.branch != next.branch
            || previous.worktreePath != next.worktreePath
            || previous.pendingRequests != next.pendingRequests
            || previous.subagents != next.subagents
            || previous.queuedRuns != next.queuedRuns
            || previous.remoteStopStatus != next.remoteStopStatus
            || previous.parentThreadId != next.parentThreadId
            || previous.relationshipToParent != next.relationshipToParent
            || previous.providerError != next.providerError
            || previous.hasMoreHistory != next.hasMoreHistory
            || previous.historyCursor != next.historyCursor
    }

    private static func applyMetadata(_ meta: FfiThreadMetadata, to thread: inout FfiThreadDetailViewModel) {
        thread.title = meta.title
        thread.status = meta.status
        thread.sequence = meta.sequence
        thread.activeRunId = meta.activeRunId
        thread.activeRunStatus = meta.activeRunStatus
        thread.providerInstanceId = meta.providerInstanceId
        thread.modelLabel = meta.modelLabel
        thread.modelSelection = meta.modelSelection
        thread.runtimeMode = meta.runtimeMode
        thread.interactionMode = meta.interactionMode
        thread.branch = meta.branch
        thread.worktreePath = meta.worktreePath
        thread.latestRunOutputChars = meta.latestRunOutputChars
        thread.telemetry = meta.telemetry
        thread.pendingRequests = meta.pendingRequests
        thread.subagents = meta.subagents
        thread.queuedRuns = meta.queuedRuns
        thread.remoteStopStatus = meta.remoteStopStatus
        thread.parentThreadId = meta.parentThreadId
        thread.relationshipToParent = meta.relationshipToParent
        thread.providerError = meta.providerError
        thread.hasMoreHistory = meta.hasMoreHistory
        thread.historyCursor = meta.historyCursor
    }

    fileprivate func handleConfigUpdated(providers: [FfiProviderEntry], quotaAccounts: [FfiQuotaAccount]) {
        self.providers = providers
        self.quotaAccounts = quotaAccounts
        evaluateBoundAuthErrorRecovery(against: providers)
    }

    fileprivate func handleKeybindingsUpdated(_ keybindings: [FfiResolvedKeybinding]) {
        self.serverKeybindings = keybindings
        let inputs = keybindings.map {
            ServerKeybindingRuleInput(
                command: $0.command,
                key: $0.key,
                metaKey: $0.metaKey,
                ctrlKey: $0.ctrlKey,
                shiftKey: $0.shiftKey,
                altKey: $0.altKey,
                modKey: $0.modKey,
                matchesMenuContext: $0.matchesMenuContext
            )
        }
        let resolved = MenuShortcutResolver.resolve(serverRules: inputs)
        self.resolvedMenuBindings = resolved
        self.resolvedMenuBindingsById = Dictionary(uniqueKeysWithValues: resolved.map { ($0.id, $0) })
    }

    fileprivate func handleSessionPermissionsUpdated(_ permissions: [String]) {
        self.sessionPermissions = Set(permissions)
    }

    fileprivate func handleTelemetryUpdated(_ telemetry: FfiHostTelemetry) {
        self.hostTelemetry = telemetry
    }

    fileprivate func handleAttentionEvents(_ events: [FfiAttentionEvent], environmentId: String) {
        onAttentionEvents?(events, environmentId)
    }
}

private extension FfiServerProfile {
    var credentialBinding: CredentialBinding? {
        CredentialBinding(environmentId: environmentId, url: url, slot: credentialSlot)
    }
}

private extension FfiThreadDelta {
    var isEmpty: Bool {
        metadata == nil && removedItemIds.isEmpty && upserts.isEmpty && textAppends.isEmpty
    }
}

private final class ObserverBridge: ClientObserver, @unchecked Sendable {
    private weak var store: ClientStore?

    private let environmentId: String
    private let generation: UUID

    init(store: ClientStore, environmentId: String, generation: UUID) {
        self.store = store
        self.environmentId = environmentId
        self.generation = generation
    }

    private func deliver(_ body: @escaping @MainActor (ClientStore) -> Void) {
        DispatchQueue.main.async { [weak store, generation, environmentId] in
            guard let store, store.connectionGeneration == generation,
                  store.activeProfile?.environmentId == environmentId else { return }
            body(store)
        }
    }

    func onConnectionChanged(state: FfiConnectionState) {
        deliver { $0.handleConnectionChanged(state) }
    }

    func onTokenRenewed(environmentId: String, accessToken: String, expiresAtEpochSecs: Int64?) {
        guard environmentId == self.environmentId else { return }
        deliver { $0.handleTokenRenewed(environmentId: environmentId, accessToken: accessToken, expiresAt: expiresAtEpochSecs) }
    }

    func onSidebarUpdated(view: FfiSidebarViewModel) { deliver { $0.handleSidebarUpdated(view) } }
    func onThreadUpdated(view: FfiThreadDetailViewModel) {
        deliver { [environmentId] in $0.handleThreadUpdated(view, environmentId: environmentId) }
    }
    func onThreadDelta(delta: FfiThreadDelta) {
        deliver { [environmentId] in $0.handleThreadDelta(delta, environmentId: environmentId) }
    }
    func onConfigUpdated(providers: [FfiProviderEntry], quotaAccounts: [FfiQuotaAccount]) {
        deliver { $0.handleConfigUpdated(providers: providers, quotaAccounts: quotaAccounts) }
    }
    func onKeybindingsUpdated(keybindings: [FfiResolvedKeybinding]) {
        deliver { $0.handleKeybindingsUpdated(keybindings) }
    }
    func onSessionPermissionsUpdated(permissions: [String]) {
        deliver { $0.handleSessionPermissionsUpdated(permissions) }
    }
    func onTelemetryUpdated(telemetry: FfiHostTelemetry) { deliver { $0.handleTelemetryUpdated(telemetry) } }
    func onAttentionEvents(events: [FfiAttentionEvent]) {
        deliver { [environmentId] in $0.handleAttentionEvents(events, environmentId: environmentId) }
    }
}

extension WorkbenchSession {
    @MainActor func summary(in store: ClientStore) -> Summary {
        let thread = self == .primary ? store.activeThread : store.secondaryThread
        let threadId = self == .primary ? store.actionableSelectedThreadId : store.secondaryThreadId
        let visit = self == .primary ? store.composer.visit : store.secondaryComposer.visit
        guard let thread, let origin = visit?.origin, origin.thread == thread.threadId,
              origin.thread == threadId, origin.environment == store.activeProfile?.environmentId else {
            return Summary(status: .waiting, rawTitle: nil)
        }
        guard case .live(let environment, _) = store.connectionState, environment == origin.environment,
              case .live = thread.status else {
            return Summary(status: .notLive, rawTitle: thread.title)
        }
        let status: Status = !thread.pendingRequests.isEmpty ? .attention : (thread.activeRunId != nil ? .active : .ready)
        return Summary(status: status, rawTitle: thread.title)
    }
}

extension FfiThreadDetailViewModel {
    /// Only a `running` run may be targeted by `steer_active` / `queued-message.promote-to-steer`.
    var steerableRunId: String? {
        guard activeRunStatus?.lowercased() == "running",
              let runId = activeRunId, !runId.isEmpty else {
            return nil
        }
        return runId
    }
}
