import Foundation

private struct FixtureProject: Equatable {
    let id: String
    let title: String
    let archived: Bool
}

private struct FixtureThread: Equatable {
    let id: String
    let projectId: String
    let title: String
    let branch: String?
    let settled: Bool
    let archived: Bool
    var isLive: Bool = false
    var hasAttention: Bool = false
    var hasUnconfirmedStop: Bool = false
    var isUnread: Bool = false
}

private func checkSidebarGroupingCache() {
    var cache = SidebarGroupCache<FixtureProject, FixtureThread>()
    let projects = [
        FixtureProject(id: "p1", title: "Alpha", archived: false),
        FixtureProject(id: "p2", title: "Empty", archived: false),
        FixtureProject(id: "p3", title: "Archived", archived: true),
    ]
    let threads = [
        FixtureThread(id: "t1", projectId: "p1", title: "Fix sidebar", branch: "feat/sidebar", settled: false, archived: false),
        FixtureThread(id: "t2", projectId: "p1", title: "Done task", branch: "main", settled: true, archived: false),
        FixtureThread(id: "t3", projectId: "p1", title: "Old task", branch: "old", settled: false, archived: true),
        FixtureThread(id: "t4", projectId: "p3", title: "Hidden", branch: nil, settled: false, archived: false),
    ]

    func sync(version: UInt64, query: String, showSettled: Bool, projects p: [FixtureProject] = projects, threads t: [FixtureThread] = threads) -> Bool {
        cache.update(
            snapshotVersion: version,
            projects: p,
            threads: t,
            searchQuery: query,
            showSettledThreads: showSettled,
            projectId: \.id,
            isProjectArchived: \.archived,
            threadProjectId: \.projectId,
            isThreadArchived: \.archived,
            isThreadSettled: \.settled,
            threadTitle: \.title,
            threadBranch: \.branch
        )
    }

    // 1. Initial build groups active threads, hides archived project/thread and settled thread, keeps empty project when not searching.
    precondition(sync(version: 1, query: "", showSettled: false))
    precondition(cache.rebuildCount == 1)
    precondition(cache.sections.map(\.id) == ["p1", "p2"])
    precondition(cache.sections[0].threads.map(\.id) == ["t1"])
    precondition(cache.sections[1].threads.isEmpty)

    // 2. Repeated reads for the same snapshot/filter do not rebuild.
    precondition(!sync(version: 1, query: "", showSettled: false))
    precondition(!sync(version: 1, query: "   ", showSettled: false))
    precondition(cache.rebuildCount == 1)

    // 3. Search matches title or branch and hides projects with zero matching threads.
    precondition(sync(version: 1, query: "SIDEBAR", showSettled: false))
    precondition(cache.rebuildCount == 2)
    precondition(cache.sections.map(\.id) == ["p1"])
    precondition(cache.sections[0].threads.map(\.id) == ["t1"])
    // Case/whitespace-equivalent search query hits cache without rebuilding.
    precondition(!sync(version: 1, query: "  sidebar  ", showSettled: false))
    precondition(cache.rebuildCount == 2)

    // 4. Toggling showSettledThreads rebuilds once and includes settled threads.
    precondition(sync(version: 1, query: "", showSettled: true))
    precondition(cache.rebuildCount == 3)
    precondition(cache.sections[0].threads.map(\.id) == ["t1", "t2"])

    // 5. New snapshot version invalidates cache and rebuilds once.
    let nextThreads = threads + [
        FixtureThread(id: "t5", projectId: "p2", title: "New thread", branch: "feat/new", settled: false, archived: false),
    ]
    precondition(sync(version: 2, query: "", showSettled: true, threads: nextThreads))
    precondition(cache.rebuildCount == 4)
    precondition(cache.sections[1].threads.map(\.id) == ["t5"])

    // 6. Reset clears sections and forces rebuild on next snapshot.
    cache.reset()
    precondition(cache.sections.isEmpty && cache.cachedKey == nil)
    precondition(sync(version: 2, query: "", showSettled: true, threads: nextThreads))
    precondition(cache.rebuildCount == 5)

    // 7. Project title search includes all threads of matching project and keeps empty matching projects.
    let richThreads = [
        FixtureThread(id: "t1", projectId: "p1", title: "Alpha task", branch: "main", settled: false, archived: false, isLive: true),
        FixtureThread(id: "t2", projectId: "p1", title: "Beta task", branch: "feat/x", settled: false, archived: false, hasAttention: true),
        FixtureThread(id: "t3", projectId: "p1", title: "Unread task", branch: "fix/y", settled: false, archived: false, isUnread: true),
    ]
    precondition(cache.update(
        snapshotVersion: 3,
        projects: projects,
        threads: richThreads,
        searchQuery: "empty",
        showSettledThreads: false,
        filter: .all,
        projectId: \.id,
        projectTitle: \.title,
        isProjectArchived: \.archived,
        threadProjectId: \.projectId,
        isThreadArchived: \.archived,
        isThreadSettled: \.settled,
        threadTitle: \.title,
        threadBranch: \.branch,
        isThreadActive: \.isLive,
        isThreadAttention: { $0.hasAttention || $0.hasUnconfirmedStop },
        isThreadUnread: \.isUnread
    ))
    precondition(cache.sections.map(\.id) == ["p2"])

    // 8. Activity filters (.active, .attention, .unread) hide empty projects and filter accurately.
    precondition(cache.update(
        snapshotVersion: 3,
        projects: projects,
        threads: richThreads,
        searchQuery: "",
        showSettledThreads: false,
        filter: .active,
        projectId: \.id,
        projectTitle: \.title,
        isProjectArchived: \.archived,
        threadProjectId: \.projectId,
        isThreadArchived: \.archived,
        isThreadSettled: \.settled,
        threadTitle: \.title,
        threadBranch: \.branch,
        isThreadActive: \.isLive,
        isThreadAttention: { $0.hasAttention || $0.hasUnconfirmedStop },
        isThreadUnread: \.isUnread
    ))
    precondition(cache.sections.map(\.id) == ["p1"])
    precondition(cache.sections[0].threads.map(\.id) == ["t1", "t2"])

    precondition(cache.update(
        snapshotVersion: 3,
        projects: projects,
        threads: richThreads,
        searchQuery: "",
        showSettledThreads: false,
        filter: .attention,
        projectId: \.id,
        projectTitle: \.title,
        isProjectArchived: \.archived,
        threadProjectId: \.projectId,
        isThreadArchived: \.archived,
        isThreadSettled: \.settled,
        threadTitle: \.title,
        threadBranch: \.branch,
        isThreadActive: \.isLive,
        isThreadAttention: { $0.hasAttention || $0.hasUnconfirmedStop },
        isThreadUnread: \.isUnread
    ))
    precondition(cache.sections[0].threads.map(\.id) == ["t2"])

    precondition(cache.update(
        snapshotVersion: 3,
        projects: projects,
        threads: richThreads,
        searchQuery: "",
        showSettledThreads: false,
        filter: .unread,
        projectId: \.id,
        projectTitle: \.title,
        isProjectArchived: \.archived,
        threadProjectId: \.projectId,
        isThreadArchived: \.archived,
        isThreadSettled: \.settled,
        threadTitle: \.title,
        threadBranch: \.branch,
        isThreadActive: \.isLive,
        isThreadAttention: { $0.hasAttention || $0.hasUnconfirmedStop },
        isThreadUnread: \.isUnread
    ))
    precondition(cache.sections[0].threads.map(\.id) == ["t3"])
}

private func checkSidebarVisibilityAndPresentationHelpers() {
    // 1. Visibility slicing defaults to 8 while always surfacing selected and live/attention threads beyond index 8.
    let manyThreads = (0..<26).map { idx in
        FixtureThread(
            id: "t\(idx)",
            projectId: "p1",
            title: "Thread \(idx)",
            branch: nil,
            settled: false,
            archived: false,
            isLive: idx == 15,
            hasAttention: idx == 22,
            isUnread: idx == 19
        )
    }
    let slice = SidebarProjectVisibility.slice(
        threads: manyThreads,
        customLimit: nil,
        isFiltering: false,
        threadId: \.id,
        alwaysVisibleIds: ["t20"],
        isAlwaysSurfaced: { $0.isLive || $0.hasAttention }
    )
    precondition(slice.visible.map(\.id) == ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t15", "t20", "t22"])
    precondition(slice.hiddenCount == 15)
    precondition(!slice.isExpandedBeyondDefault)

    // 2. Pagination nextLimit absorbs tiny remainders (<= 5) so users never see "Show 3 more".
    precondition(SidebarProjectVisibility.nextLimit(currentLimit: nil, totalCount: 26) == 26)
    precondition(SidebarProjectVisibility.nextLimit(currentLimit: nil, totalCount: 100) == 23)
    precondition(SidebarProjectVisibility.nextLimit(currentLimit: 23, totalCount: 100) == 38)

    // 3. Project status summary respects priority: danger > attention > running > unread > none.
    let dangerSummary = SidebarProjectStatusSummary.summarize(
        threads: [
            FixtureThread(id: "a", projectId: "p1", title: "A", branch: nil, settled: false, archived: false, isLive: true, isUnread: true),
            FixtureThread(id: "b", projectId: "p1", title: "B", branch: nil, settled: false, archived: false, hasUnconfirmedStop: true),
        ],
        isRunning: \.isLive,
        hasPendingAttention: \.hasAttention,
        hasUnconfirmedStop: \.hasUnconfirmedStop,
        isUnread: \.isUnread
    )
    precondition(dangerSummary.tone == .danger && dangerSummary.runningCount == 1 && dangerSummary.attentionCount == 1 && dangerSummary.unreadCount == 1)

    let runningSummary = SidebarProjectStatusSummary.summarize(
        threads: [
            FixtureThread(id: "a", projectId: "p1", title: "A", branch: nil, settled: false, archived: false, isLive: true, isUnread: true),
        ],
        isRunning: \.isLive,
        hasPendingAttention: \.hasAttention,
        hasUnconfirmedStop: \.hasUnconfirmedStop,
        isUnread: \.isUnread
    )
    precondition(runningSummary.tone == .running)

    // 4. Sidebar width clamping handles bounds and non-finite inputs safely.
    precondition(SidebarLayoutMetrics.clampWidth(100) == SidebarLayoutMetrics.minWidth)
    precondition(SidebarLayoutMetrics.clampWidth(900) == SidebarLayoutMetrics.maxWidth)
    precondition(SidebarLayoutMetrics.clampWidth(.nan) == SidebarLayoutMetrics.defaultWidth)
    precondition(SidebarLayoutMetrics.clampWidth(.infinity) == SidebarLayoutMetrics.defaultWidth)
    precondition(SidebarLayoutMetrics.clampWidth(310) == 310)

    // 5. Endpoint classification remains exact.
    precondition(SidebarEnvironmentKind.classify(urlString: "https://code.zxcz.de") == .remote)
    precondition(SidebarEnvironmentKind.classify(urlString: "http://127.0.0.1:3773") == .loopback)
    precondition(SidebarEnvironmentKind.classify(urlString: "http://[::1]:3773") == .loopback)
    precondition(SidebarEnvironmentKind.classify(urlString: "http://0.0.0.0:3773") == .none)
    precondition(SidebarEnvironmentKind.classify(urlString: nil) == .none)
}

private func checkServerSettingsCache() {
    let raw = #"{"defaultAutoPull":true,"autoUpdateServer":false,"numericFlag":1,"responseStreamingMode":"character","worktreesDirectory":"/tmp/wt","modelOrchestration":{"enabled":true,"autoAdaptEffort":false,"maxAgents":4}}"#
    var cache = ServerSettingsCache()
    precondition(cache.decodeCount == 0 && cache.decoded == .empty)

    // 1. First load decodes once and extracts typed bools, strings, and nested bools while rejecting numeric 0/1 as Bool.
    precondition(cache.store(json: raw))
    precondition(cache.decodeCount == 1)
    precondition(cache.decoded.bool("defaultAutoPull", fallback: false) == true)
    precondition(cache.decoded.bool("autoUpdateServer", fallback: true) == false)
    precondition(cache.decoded.bool("numericFlag", fallback: false) == false)
    precondition(cache.decoded.bool("missingFlag", fallback: true) == true)
    precondition(cache.decoded.string("responseStreamingMode", fallback: "paragraph") == "character")
    precondition(cache.decoded.optionalString("worktreesDirectory") == "/tmp/wt")
    precondition(cache.decoded.nestedBool("modelOrchestration", key: "enabled", fallback: false) == true)
    precondition(cache.decoded.nestedBool("modelOrchestration", key: "autoAdaptEffort", fallback: true) == false)
    precondition(cache.decoded.nestedBool("modelOrchestration", key: "maxAgents", fallback: false) == false)

    // 2. Re-storing identical JSON performs zero additional decodes.
    precondition(!cache.store(json: raw))
    precondition(cache.decodeCount == 1)

    // 3. Storing a predecoded snapshot (off-main decode path) updates once.
    let updatedRaw = #"{"defaultAutoPull":false}"#
    let predecoded = DecodedServerSettings.decode(json: updatedRaw)
    precondition(cache.store(json: updatedRaw, predecoded: predecoded))
    precondition(cache.decodeCount == 2)
    precondition(cache.decoded.bool("defaultAutoPull", fallback: true) == false)
    precondition(cache.decoded.optionalString("worktreesDirectory") == nil)

    // 4. Malformed JSON decodes safely to .empty and clear resets state.
    precondition(DecodedServerSettings.decode(json: "{invalid") == .empty)
    cache.clear()
    precondition(cache.rawJson == nil && cache.decoded == .empty)
}

private func checkRunSpeedBaselineOnExistingRun() {
    var tracker = RunSpeedTracker()
    let t0 = Date(timeIntervalSince1970: 2_000)
    // Attaching to an already-running thread records the initial counter without scanning rows.
    tracker.observe(threadId: "thread-existing", activeRunId: "run-9", latestRunOutputChars: 200, now: t0)
    precondition(tracker.liveTps == nil)
    tracker.observe(threadId: "thread-existing", activeRunId: "run-9", latestRunOutputChars: 580, now: t0.addingTimeInterval(1.0))
    precondition(tracker.liveTps != nil && abs(tracker.liveTps! - 100.0) < 0.01)
}

checkSidebarGroupingCache()
checkSidebarVisibilityAndPresentationHelpers()
checkServerSettingsCache()
checkRunSpeedBaselineOnExistingRun()
// Provider auth expiry & re-authentication detection (#468 parity)
precondition(ProviderAuthHealth.isAuthExpiredMessage("OAuth refresh token was revoked"))
precondition(ProviderAuthHealth.isAuthExpiredMessage("invalid_grant: refresh token expired"))
precondition(ProviderAuthHealth.isAuthExpiredMessage("HTTP 401 unauthorized"))
precondition(ProviderAuthHealth.isAuthExpiredMessage("authentication_error: token has expired"))
precondition(ProviderAuthHealth.isAuthExpiredMessage("Session expired. Sign in again."))
precondition(ProviderAuthHealth.isAuthExpiredMessage("Unauthorized request"))

// Non-auth HTTP/gateway errors and quota-scoped unauthorized must NOT trigger false expiry.
precondition(!ProviderAuthHealth.isAuthExpiredMessage(nil))
precondition(!ProviderAuthHealth.isAuthExpiredMessage("   "))
precondition(!ProviderAuthHealth.isAuthExpiredMessage("HTTP 403 Forbidden: unauthorized"))
precondition(!ProviderAuthHealth.isAuthExpiredMessage("HTTP 429 rate limited: invalid_grant"))
precondition(!ProviderAuthHealth.isAuthExpiredMessage("HTTP 503 service unavailable"))
precondition(!ProviderAuthHealth.isAuthExpiredMessage("502 Bad Gateway"))
precondition(!ProviderAuthHealth.isAuthExpiredMessage("Unauthorized to read usage quota for this plan"))
precondition(!ProviderAuthHealth.isAuthExpiredMessage("Network timeout ECONNRESET"))

// Reauth precedence, usage-only expiry, and reverse recovery.
precondition(
    ProviderAuthHealth.isReauthRequired(
        enabled: true, installed: true, authStatus: "authenticated",
        message: "OAuth token expired", usageUnavailableMessage: nil
    )
)
precondition(
    ProviderAuthHealth.isReauthRequired(
        enabled: true, installed: true, authStatus: "unauthenticated",
        message: nil, usageUnavailableMessage: "HTTP 401 unauthorized"
    )
)
// Recovery: once authStatus returns to "authenticated" and message clears, stale usageUnavailableMessage must NOT keep reauth stuck.
precondition(
    !ProviderAuthHealth.isReauthRequired(
        enabled: true, installed: true, authStatus: "authenticated",
        message: nil, usageUnavailableMessage: "HTTP 401 unauthorized"
    )
)
precondition(
    !ProviderAuthHealth.isReauthRequired(
        enabled: false, installed: true, authStatus: "unauthenticated",
        message: "HTTP 401 unauthorized", usageUnavailableMessage: nil
    )
)
precondition(!ProviderAuthHealth.isSignedIn(authStatus: "authenticated", reauthRequired: true))
precondition(ProviderAuthHealth.isSignedIn(authStatus: "authenticated", reauthRequired: false))
precondition(ProviderAuthHealth.isSignedIn(authStatus: "unknown", reauthRequired: false, authFlowPhase: "succeeded"))

let expiredSummary = ProviderAuthHealth.summary(
    driver: "codex", enabled: true, installed: true, status: "warning",
    authStatus: "authenticated", authType: "chatgpt", authLabel: "ChatGPT Plus",
    message: "Refresh token was revoked", usageUnavailableMessage: nil,
    canAuthenticate: true, canInstall: true, canLogout: true
)
precondition(expiredSummary.statusKind == .error)
precondition(expiredSummary.reauthRequired && expiredSummary.needsSignIn && !expiredSummary.isSignedIn)
precondition(expiredSummary.actionTitle == "Re-authenticate")
precondition(expiredSummary.headline == "Re-authentication required · ChatGPT Plus")

let recoveredSummary = ProviderAuthHealth.summary(
    driver: "codex", enabled: true, installed: true, status: "ready",
    authStatus: "authenticated", authType: "chatgpt", authLabel: "ChatGPT Plus",
    message: nil, usageUnavailableMessage: nil,
    canAuthenticate: true, canInstall: true, canLogout: true
)
precondition(recoveredSummary.statusKind == .ready)
precondition(!recoveredSummary.reauthRequired && !recoveredSummary.needsSignIn && recoveredSummary.isSignedIn)
precondition(recoveredSummary.actionTitle == "Setup")

let agyUnchecked = ProviderAuthHealth.summary(
    driver: "antigravity", enabled: true, installed: true, status: "warning",
    authStatus: "unknown", authType: "oauth-personal", authLabel: nil,
    message: nil, usageUnavailableMessage: nil,
    canAuthenticate: true, canInstall: false, canLogout: true
)
precondition(agyUnchecked.statusKind == .neutral && agyUnchecked.headline == "Installed · Sign-in not checked")

let notice = ProviderAuthHealth.threadAuthNotice(
    instanceId: "codex", displayName: "Codex", enabled: true, installed: true,
    authStatus: "unauthenticated", message: "HTTP 401 unauthorized", usageUnavailableMessage: nil,
    canAuthenticate: true
)
precondition(notice?.kind == .reauthRequired && notice?.canAuthenticate == true)
let clearedNotice = ProviderAuthHealth.threadAuthNotice(
    instanceId: "codex", displayName: "Codex", enabled: true, installed: true,
    authStatus: "authenticated", message: nil, usageUnavailableMessage: "HTTP 401 unauthorized",
    canAuthenticate: true
)
precondition(clearedNotice == nil)

// Deduplication of pane-level auth error vs thread provider notice requires matching origin provider.
precondition(
    ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
        paneError: "HTTP 401 unauthorized: session expired",
        paneErrorOriginProviderId: "codex",
        threadProviderNotice: notice
    )
)
precondition(
    !ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
        paneError: "HTTP 401 unauthorized: session expired",
        paneErrorOriginProviderId: "claudeAgent",
        threadProviderNotice: notice
    )
)
precondition(
    !ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
        paneError: "Network timeout while sending message",
        paneErrorOriginProviderId: "codex",
        threadProviderNotice: notice
    )
)
precondition(
    ProviderAuthHealth.shouldAutoClearPaneErrorOnRecovery(
        paneError: "OAuth refresh token was revoked",
        errorBoundProviderInstanceId: "codex",
        currentProviderInstanceId: "codex",
        wasExplicitAuthFailure: true,
        isNowHealthyAuthenticated: true
    )
)
// Unrelated provider change or disabling the bound provider must NOT clear the pane's 401 error.
precondition(
    !ProviderAuthHealth.shouldAutoClearPaneErrorOnRecovery(
        paneError: "OAuth refresh token was revoked",
        errorBoundProviderInstanceId: "codex",
        currentProviderInstanceId: "claudeAgent",
        wasExplicitAuthFailure: true,
        isNowHealthyAuthenticated: true
    )
)
precondition(
    !ProviderAuthHealth.shouldAutoClearPaneErrorOnRecovery(
        paneError: "OAuth refresh token was revoked",
        errorBoundProviderInstanceId: "codex",
        currentProviderInstanceId: "codex",
        wasExplicitAuthFailure: true,
        isNowHealthyAuthenticated: false
    )
)
precondition(
    !ProviderAuthHealth.shouldAutoClearPaneErrorOnRecovery(
        paneError: "OAuth refresh token was revoked",
        errorBoundProviderInstanceId: "codex",
        currentProviderInstanceId: "codex",
        wasExplicitAuthFailure: false,
        isNowHealthyAuthenticated: true
    )
)
precondition(
    !ProviderAuthHealth.isExplicitAuthFailureState(
        enabled: false, installed: true, authStatus: "unauthenticated",
        message: "HTTP 401 unauthorized", usageUnavailableMessage: nil
    )
)
precondition(
    !ProviderAuthHealth.isExplicitAuthFailureState(
        enabled: true, installed: false, authStatus: "unauthenticated",
        message: "HTTP 401 unauthorized", usageUnavailableMessage: nil
    )
)
precondition(
    ProviderAuthHealth.isExplicitAuthFailureState(
        enabled: true, installed: true, authStatus: "unauthenticated",
        message: nil, usageUnavailableMessage: nil
    )
)
// BoundPaneAuthErrorState freezes originProviderInstanceId across model switches and rejects disable->enable false recovery.
var boundDisableTest = BoundPaneAuthErrorState.capture(
    paneError: "HTTP 401 unauthorized",
    visitId: 7,
    originProviderInstanceId: "codex",
    originIsExplicitAuthFailure: false
)!
// Disabling codex is NOT an explicit auth failure, so re-enabling codex must NOT auto-clear the error.
precondition(!boundDisableTest.evaluateOriginUpdate(originProviderId: "codex", isEnabled: false, isInstalled: true, isExplicitAuthFailure: false, isHealthyAuthenticated: false))
precondition(!boundDisableTest.evaluateOriginUpdate(originProviderId: "codex", isEnabled: true, isInstalled: true, isExplicitAuthFailure: false, isHealthyAuthenticated: true))

// Even if explicit auth failure was already observed, disabling or uninstalling resets the failure flag so
// a subsequent re-enable reporting authenticated does NOT masquerade as in-place re-authentication recovery.
var boundFailedThenDisabled = BoundPaneAuthErrorState.capture(
    paneError: "HTTP 401 unauthorized",
    visitId: 7,
    originProviderInstanceId: "codex",
    originIsExplicitAuthFailure: true
)!
precondition(!boundFailedThenDisabled.evaluateOriginUpdate(originProviderId: "codex", isEnabled: false, isInstalled: true, isExplicitAuthFailure: false, isHealthyAuthenticated: false))
precondition(!boundFailedThenDisabled.observedExplicitAuthFailure)
precondition(!boundFailedThenDisabled.evaluateOriginUpdate(originProviderId: "codex", isEnabled: true, isInstalled: true, isExplicitAuthFailure: false, isHealthyAuthenticated: true))

var boundFailedThenUninstalled = BoundPaneAuthErrorState.capture(
    paneError: "HTTP 401 unauthorized",
    visitId: 7,
    originProviderInstanceId: "codex",
    originIsExplicitAuthFailure: true
)!
precondition(!boundFailedThenUninstalled.evaluateOriginUpdate(originProviderId: "codex", isEnabled: true, isInstalled: false, isExplicitAuthFailure: false, isHealthyAuthenticated: false))
precondition(!boundFailedThenUninstalled.observedExplicitAuthFailure)
precondition(!boundFailedThenUninstalled.evaluateOriginUpdate(originProviderId: "codex", isEnabled: true, isInstalled: true, isExplicitAuthFailure: false, isHealthyAuthenticated: true))

// Switching to claudeAgent recovering must NEVER clear codex's frozen error.
var boundSwitchTest = BoundPaneAuthErrorState.capture(
    paneError: "HTTP 401 unauthorized",
    visitId: 7,
    originProviderInstanceId: "codex",
    originIsExplicitAuthFailure: true
)!
precondition(!boundSwitchTest.evaluateOriginUpdate(originProviderId: "claudeAgent", isEnabled: true, isInstalled: true, isExplicitAuthFailure: false, isHealthyAuthenticated: true))
// Only when the frozen origin provider ("codex") itself transitions to healthy authenticated does it auto-clear.
precondition(boundSwitchTest.evaluateOriginUpdate(originProviderId: "codex", isEnabled: true, isInstalled: true, isExplicitAuthFailure: false, isHealthyAuthenticated: true))
precondition(
    !ProviderAuthHealth.isHealthyAuthenticated(
        enabled: false, installed: true, authStatus: "authenticated",
        message: nil, usageUnavailableMessage: nil
    )
)
precondition(
    ProviderAuthHealth.isHealthyAuthenticated(
        enabled: true, installed: true, authStatus: "authenticated",
        message: nil, usageUnavailableMessage: "HTTP 401 unauthorized"
    )
)
precondition(
    !ProviderAuthHealth.shouldAutoClearPaneErrorOnRecovery(
        paneError: "Disk quota exceeded",
        errorBoundProviderInstanceId: "codex",
        currentProviderInstanceId: "codex",
        wasExplicitAuthFailure: true,
        isNowHealthyAuthenticated: true
    )
)

// Model picker search matches providers by display name, instanceId, or driver.
precondition(
    ProviderAuthHealth.providerMatchesSearchQuery(
        query: "anti", displayName: "A_ultra", instanceId: "antigravity_a2", driver: "antigravity"
    )
)
precondition(
    ProviderAuthHealth.providerMatchesSearchQuery(
        query: "ultra", displayName: "A_ultra", instanceId: "antigravity_a2", driver: "antigravity"
    )
)
precondition(
    !ProviderAuthHealth.providerMatchesSearchQuery(
        query: "claude", displayName: "A_ultra", instanceId: "antigravity_a2", driver: "antigravity"
    )
)

print("Render memoization tests (sidebar grouping, settings decode cache, run speed baseline, provider auth health) passed.")
