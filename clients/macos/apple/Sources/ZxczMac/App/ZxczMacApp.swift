import SwiftUI

struct ThreadWindowRef: Codable, Hashable {
    let threadId: String
    let title: String
    let environmentId: String?

    init(threadId: String, title: String, environmentId: String? = nil) {
        self.threadId = threadId
        self.title = title
        self.environmentId = environmentId
    }
}

@main
struct ZxczMacApp: App {
    @State private var startup = CacheStartup<ClientStore>()
    @State private var prefs = MacPreferences.shared

    private var store: ClientStore? { startup.value }

    var body: some Scene {
        WindowGroup("zxcz Code") {
            Group {
                if let store {
                    MainContentView().environment(store)
                } else if case .unavailable = startup.phase {
                    ContentUnavailableView {
                        Label("Local cache unavailable", systemImage: "externaldrive.badge.exclamationmark")
                    } description: {
                        Text("The local cache could not be opened. Existing data has not been deleted.")
                    } actions: {
                        Button("Retry") { Task { await openLocalCache() } }
                    }
                } else {
                    ProgressView("Opening local cache…")
                }
            }
            .frame(minWidth: 960, minHeight: 620)
            .preferredColorScheme(prefs.appearanceMode.colorScheme)
            .task {
                if let icon = Bundle.main.image(forResource: "AppIcon") {
                    NSApplication.shared.applicationIconImage = icon
                }
                NSWindow.allowsAutomaticWindowTabbing = true
                ModernScrollbarsManager.shared.installIfNeeded()
                AppUpdater.shared.checkInBackgroundIfDue()
                if case .idle = startup.phase { await openLocalCache() }
            }
            .sheet(
                isPresented: Binding(
                    get: { AppUpdater.shared.showUpdateSheet },
                    set: { AppUpdater.shared.showUpdateSheet = $0 }
                )
            ) {
                AppUpdateSheet()
            }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1360, height: 840)
        .commands {
            ZxczMenuCommands(store: store)
        }

        MenuBarExtra {
            if let store {
                MenuBarHudView().environment(store)
            } else if case .unavailable = startup.phase {
                Button("Retry Local Cache") { Task { await openLocalCache() } }
            } else {
                Text("Opening local cache…")
            }
        } label: {
            let hud = store?.sidebar.hud
            HStack(spacing: 4) {
                Image(systemName: (hud?.pendingApprovalCount ?? 0) > 0 ? "exclamationmark.bubble.fill" : "terminal.fill")
                if let hud, hud.activeRunCount > 0 {
                    Text("\(hud.activeRunCount)")
                        .monospacedDigit()
                }
            }
        }
        .menuBarExtraStyle(.menu)

        Settings {
            if let store {
                SettingsView().environment(store)
            } else {
                ProgressView("Loading settings…")
                    .frame(width: 480, height: 320)
            }
        }

        WindowGroup("Thread", id: "thread-window", for: ThreadWindowRef.self) { $ref in
            Group {
                if let ref {
                    DedicatedThreadWindowView(ref: ref)
                } else {
                    ContentUnavailableView("Thread Window", systemImage: "macwindow", description: Text("Select a thread from the sidebar to open it in a dedicated window."))
                }
            }
            .frame(minWidth: 760, minHeight: 520)
            .preferredColorScheme(prefs.appearanceMode.colorScheme)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1020, height: 740)
    }

    @MainActor private func openLocalCache() async {
        guard startup.begin() else { return }
        do {
            let core = try await Task.detached(priority: .userInitiated) {
                try ClientStore.openLocalCore()
            }.value
            let created = try ClientStore(core: core)
            AttentionNotifier.shared.configure(
                onOpenThread: { threadId, envId in
                    if let envId, !envId.isEmpty {
                        guard created.activeProfile?.environmentId == envId else { return }
                    }
                    created.showGridMonitor = false
                    created.mainDestination = .chat
                    created.selectThread(threadId)
                },
                onAnswerRequest: { threadId, requestId, decision, envId in
                    if let envId, !envId.isEmpty {
                        guard created.activeProfile?.environmentId == envId else { return }
                    }
                    created.answerPendingRequest(threadId: threadId, requestId: requestId, decision: decision)
                }
            )
            created.onSidebarUpdated = { [weak created] sidebar in
                let envId = created?.activeProfile?.environmentId ?? "default"
                AttentionNotifier.shared.update(
                    from: sidebar,
                    environmentId: envId
                )
                if let created {
                    FloatingApprovalHUDController.shared.sync(store: created)
                }
            }
            created.onAttentionEvents = { events, envId in
                AttentionNotifier.shared.handleAttentionEvents(events, environmentId: envId)
            }
            created.onLiveEnvironmentConnected = { [weak created] environmentId in
                created?.refreshServerTimeZone(environmentId: environmentId)
            }
            created.onServerTimeZoneUpdated = { tz in
                SystemTimeFormatter.setServerTimeZone(tz)
            }
            NetworkWakeMonitor.shared.start { [weak created] in
                guard let store = created, store.activeProfile != nil else { return }
                switch store.connectionState {
                case .live, .reconnecting:
                    store.reconnectNow()
                case .connecting, .handshaking, .disconnected, .cfAccessBlocked, .authRequired:
                    break
                }
            }
            startup.finish(created)
        } catch {
            startup.finish(nil)
        }
    }
}

/// Modern Obsidian Shell + Inset 14pt Floating Rounded Canvas layout.
private struct MainContentView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openWindow) private var openWindow
    @State private var prefs = MacPreferences.shared
    @State private var liveSidebarWidth: Double? = nil
    @State private var dragStartSidebarWidth: Double? = nil
    @State private var compactSession: WorkbenchSession = .primary
    @State private var showSidebar: Bool = true
    @State private var commandBridge = WorkbenchCommandBridge()
    @State private var threadHistory = ThreadNavigationHistory()
    @State private var pendingHistoryTargetId: String? = nil
    @State private var attentionReturnThreadId: String? = nil
    @SceneStorage("zxcz.lastSelectedThreadId") private var savedThreadId: String = ""
    @SceneStorage("zxcz.lastSecondaryThreadId") private var savedSecondaryThreadId: String = ""
    @SceneStorage("zxcz.lastMainDestination") private var savedDestinationRaw: String = ""
    @SceneStorage("zxcz.lastShowSidebar") private var savedShowSidebar: Bool = true
    @SceneStorage("zxcz.lastShowGridMonitor") private var savedShowGridMonitor: Bool = false
    @State private var didRestoreScene = false
    @State private var didRestoreLayoutPrefs = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var windowTitleMetadata: WindowTitleFormatter.Metadata {
        let destLabel: String? = {
            switch store.mainDestination {
            case .chat: return nil
            case .usage: return "Usage & Quotas"
            case .pullRequests: return "Pull Requests"
            case .issues: return "Issues"
            case .workflows: return "Workflows"
            case .scheduledTasks: return "Scheduled Tasks"
            }
        }()
        let threadRow = store.selectedThreadId.flatMap { store.threadsById[$0] }
        let projectTitle = threadRow.flatMap { row in
            store.sidebar.projects.first(where: { $0.id == row.projectId })?.title
        }
        return WindowTitleFormatter.format(
            threadTitle: store.activeThread?.title ?? threadRow?.title,
            projectTitle: projectTitle,
            branch: store.threadBranch(for: store.selectedThreadId) ?? threadRow?.branch,
            destinationLabel: destLabel,
            isGridMonitor: store.showGridMonitor
        )
    }

    private var orderedSidebarThreadIds: [String] {
        let pinnedIds = store.sidebarSections.flatMap(\.threads).filter(\.pinned).map(\.id)
        let sectionIds = store.sidebarSections.flatMap(\.threads).map(\.id)
        return ThreadSidebarNavigation.orderedThreadIds(pinnedIds: pinnedIds, sectionThreadIds: sectionIds)
    }

    private var rankedAttentionThreadIds: [String] {
        let candidates = store.sidebar.threads
            .filter { !$0.archived }
            .map { thread in
                AttentionTriageQueue.Candidate(
                    threadId: thread.id,
                    hasDanger: thread.remoteStopStatus?.state == "remote_state_unknown",
                    hasPendingRequest: thread.pendingRequestId != nil,
                    updatedAt: thread.updatedAt ?? ""
                )
            }
        return AttentionTriageQueue.rankedThreadIds(from: candidates)
    }

    private func cycleAttentionThread(direction: Int) {
        let ranked = rankedAttentionThreadIds
        var returnId = attentionReturnThreadId
        let target = AttentionTriageQueue.nextTarget(
            currentThreadId: store.displayedSelectedThreadId,
            rankedIds: ranked,
            direction: direction,
            returnThreadId: &returnId
        )
        attentionReturnThreadId = returnId
        if let target {
            store.showGridMonitor = false
            store.mainDestination = .chat
            _ = store.selectThread(target)
        }
    }

    private var validNonArchivedThreadIds: Set<String> {
        Set(store.sidebar.threads.filter { !$0.archived }.map(\.id))
    }

    private var focusedActions: WorkbenchFocusedActions {
        let activeId = store.actionableSelectedThreadId
        let activeRow = activeId.flatMap { store.threadsById[$0] }
        let orderedIds = orderedSidebarThreadIds
        let validIds = validNonArchivedThreadIds
        let isChatVisible = !store.showGridMonitor && store.mainDestination == .chat
        let isLive: Bool = {
            if case .live = store.connectionState { return true }
            return false
        }()
        let jumpTitles = orderedIds.prefix(9).map { tid -> String in
            let title = store.threadsById[tid]?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return title.isEmpty ? "Untitled Thread" : title
        }
        return WorkbenchFocusedActions(
            toggleSidebar: {
                withAnimation(.easeInOut(duration: 0.18)) { showSidebar.toggle() }
            },
            toggleTerminal: {
                store.showGridMonitor = false
                store.mainDestination = .chat
                commandBridge.requestToggleTerminal()
            },
            canToggleTerminal: isChatVisible && commandBridge.canToggleTerminal,
            openFind: {
                store.showGridMonitor = false
                store.mainDestination = .chat
                commandBridge.requestSurface("conversation")
                store.showTranscriptFind = true
                commandBridge.requestFocusFindField()
            },
            findNext: { commandBridge.requestFindStep(1) },
            findPrevious: { commandBridge.requestFindStep(-1) },
            canFind: store.selectedThreadId != nil,
            canNavigateFindMatches: isChatVisible && commandBridge.canNavigateFindMatches,
            toggleModelPicker: {
                store.showGridMonitor = false
                store.mainDestination = .chat
                commandBridge.requestToggleModelPicker()
            },
            canToggleModelPicker: isChatVisible && commandBridge.canToggleModelPicker,
            cycleReasoningEffort: {
                store.showGridMonitor = false
                store.mainDestination = .chat
                commandBridge.requestCycleEffort()
            },
            canCycleReasoningEffort: isChatVisible && commandBridge.canCycleEffort,
            togglePlanMode: {
                guard let thread = store.activeThread else { return }
                let next = thread.interactionMode == "plan" ? "default" : "plan"
                _ = store.setActiveThreadInteractionMode(next)
            },
            isPlanMode: store.activeThread?.interactionMode == "plan",
            canTogglePlanMode: isLive && activeId != nil && store.activeThread != nil,
            openConversationSurface: {
                store.showGridMonitor = false
                store.mainDestination = .chat
                commandBridge.requestSurface("conversation")
            },
            openChangesSurface: {
                store.showGridMonitor = false
                store.mainDestination = .chat
                commandBridge.requestSurface("changes")
            },
            openFilesSurface: {
                store.showGridMonitor = false
                store.mainDestination = .chat
                commandBridge.requestSurface("files")
            },
            canSwitchSurface: store.activeThread != nil,
            goBack: {
                if let target = threadHistory.goBack(validThreadIds: validNonArchivedThreadIds) {
                    pendingHistoryTargetId = target
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    _ = store.selectThread(target)
                }
            },
            canGoBack: threadHistory.canGoBack(validThreadIds: validIds),
            goForward: {
                if let target = threadHistory.goForward(validThreadIds: validNonArchivedThreadIds) {
                    pendingHistoryTargetId = target
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    _ = store.selectThread(target)
                }
            },
            canGoForward: threadHistory.canGoForward(validThreadIds: validIds),
            selectPreviousThread: {
                let ids = orderedSidebarThreadIds
                if let target = ThreadSidebarNavigation.adjacentThreadId(
                    from: store.displayedSelectedThreadId,
                    direction: -1,
                    orderedThreadIds: ids
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    _ = store.selectThread(target)
                }
            },
            selectNextThread: {
                let ids = orderedSidebarThreadIds
                if let target = ThreadSidebarNavigation.adjacentThreadId(
                    from: store.displayedSelectedThreadId,
                    direction: 1,
                    orderedThreadIds: ids
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    _ = store.selectThread(target)
                }
            },
            selectNextAttentionThread: {
                cycleAttentionThread(direction: 1)
            },
            selectPreviousAttentionThread: {
                cycleAttentionThread(direction: -1)
            },
            hasAttentionThreads: !rankedAttentionThreadIds.isEmpty,
            jumpToThread: { oneBasedIndex in
                let ids = orderedSidebarThreadIds
                if let target = ThreadSidebarNavigation.threadId(
                    atOneBasedIndex: oneBasedIndex,
                    orderedThreadIds: ids
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    _ = store.selectThread(target)
                }
            },
            jumpThreadTitles: jumpTitles,
            toggleSettleThread: {
                guard let tid = store.actionableSelectedThreadId else { return }
                let settled = store.threadsById[tid]?.settled ?? false
                _ = store.setThreadSettled(tid, settled: !settled)
            },
            isActiveThreadSettled: activeRow?.settled ?? false,
            togglePinThread: {
                guard let tid = store.actionableSelectedThreadId else { return }
                let pinned = store.threadsById[tid]?.pinned ?? false
                _ = store.setThreadPinned(tid, pinned: !pinned)
            },
            isActiveThreadPinned: activeRow?.pinned ?? false,
            archiveActiveThread: {
                guard let tid = store.actionableSelectedThreadId else { return }
                _ = store.setThreadArchived(tid, archived: true, on: store.connectionGeneration)
            },
            stopActiveRun: { store.interruptActiveRun() },
            hasActiveRun: store.activeThread?.activeRunId != nil,
            hasActionableThread: isLive && activeId != nil,
            openThreadInNewWindow: {
                guard let tid = store.selectedThreadId else { return }
                let title = store.activeThread?.title ?? store.threadsById[tid]?.title ?? "Thread"
                openWindow(
                    id: "thread-window",
                    value: ThreadWindowRef(
                        threadId: tid,
                        title: title,
                        environmentId: store.activeProfile?.environmentId
                    )
                )
            }
        )
    }

    private enum ActiveWorkbenchSheet: String, Identifiable {
        case pairing, newThread, newProject, approvalsInbox, diffInspector, controlCenter, multiModel
        var id: String { rawValue }
    }

    private var activeWorkbenchSheet: Binding<ActiveWorkbenchSheet?> {
        Binding(
            get: {
                if store.showPairingSheet { return .pairing }
                if store.showNewThreadSheet { return .newThread }
                if store.showNewProjectSheet { return .newProject }
                if store.showApprovalsInbox { return .approvalsInbox }
                if store.showDiffInspector { return .diffInspector }
                if store.showControlCenter { return .controlCenter }
                if store.showMultiModelSheet { return .multiModel }
                return nil
            },
            set: { next in
                if next == nil {
                    store.showPairingSheet = false
                    store.showNewThreadSheet = false
                    store.showNewProjectSheet = false
                    store.showApprovalsInbox = false
                    store.showDiffInspector = false
                    store.showControlCenter = false
                    store.showMultiModelSheet = false
                }
            }
        )
    }

    var body: some View {
        VStack(spacing: 0) {
        HStack(spacing: 0) {
            if showSidebar {
                let effectiveSidebarWidth = CGFloat(liveSidebarWidth ?? prefs.sidebarWidth)
                SidebarView(
                    onSelectSecondSession: { compactSession = .secondary },
                    onToggleSidebar: {
                        withAnimation(.easeInOut(duration: 0.18)) { showSidebar.toggle() }
                    }
                )
                .frame(width: effectiveSidebarWidth)
                .transition(.move(edge: .leading).combined(with: .opacity))

                SidebarResizeHandle(
                    theme: theme,
                    isDragging: dragStartSidebarWidth != nil,
                    onDragChanged: { delta in
                        let start = dragStartSidebarWidth ?? prefs.sidebarWidth
                        if dragStartSidebarWidth == nil {
                            dragStartSidebarWidth = start
                        }
                        let raw = SidebarLayoutMetrics.clampWidth(start + delta)
                        // Subtle 8pt magnetic snap to default width for crisp native macOS feel.
                        let snapped = abs(raw - SidebarLayoutMetrics.defaultWidth) <= 8
                            ? SidebarLayoutMetrics.defaultWidth
                            : raw
                        liveSidebarWidth = snapped
                    },
                    onDragEnded: { delta in
                        let start = dragStartSidebarWidth ?? prefs.sidebarWidth
                        let raw = SidebarLayoutMetrics.clampWidth(start + delta)
                        let finalWidth = abs(raw - SidebarLayoutMetrics.defaultWidth) <= 8
                            ? SidebarLayoutMetrics.defaultWidth
                            : raw
                        prefs.sidebarWidth = finalWidth
                        liveSidebarWidth = nil
                        dragStartSidebarWidth = nil
                    },
                    onResetWidth: {
                        withAnimation(.easeInOut(duration: 0.14)) {
                            liveSidebarWidth = nil
                            dragStartSidebarWidth = nil
                            prefs.sidebarWidth = SidebarLayoutMetrics.defaultWidth
                        }
                    }
                )
            }

            // Flush VS Code Modern workspace canvas (no nested outer rounded box or wasted margin)
            ZStack(alignment: .topLeading) {
                Group {
                    if store.showGridMonitor {
                        MultiPaneGridView()
                    } else {
                        switch store.mainDestination {
                        case .chat:
                            RemoteWorkbenchView(
                                compactSession: $compactSession,
                                showSidebarToggle: !showSidebar,
                                onExpandSidebar: {
                                    withAnimation(.easeInOut(duration: 0.18)) { showSidebar = true }
                                },
                                commandBridge: commandBridge
                            )
                        case .usage:
                            UsageDashboardView()
                        case .pullRequests:
                            PullRequestsView()
                        case .issues:
                            IssuesView()
                        case .workflows:
                            WorkflowsView()
                        case .scheduledTasks:
                            ScheduledTasksView()
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(theme.bgApp)

                if !showSidebar && (store.showGridMonitor || store.mainDestination != .chat || store.selectedThreadId == nil) {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) { showSidebar = true }
                    } label: {
                        Image(systemName: "sidebar.left")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 28, cornerRadius: AppRadius.sm))
                    .padding(.leading, 72)
                    .padding(.top, 9)
                    .help("Show Sidebar (⌘B)")
                }
            }
            .overlay(alignment: .leading) {
                if showSidebar {
                    Rectangle()
                        .fill(theme.hairlineBorder)
                        .frame(width: 0.75)
                }
            }
        }

        WorkbenchStatusBarView(commandBridge: commandBridge)
        }
        .background(theme.bgShell)
        .borderlessOverlayScrollbars()
        .ignoresSafeArea(.container, edges: .top)
        .sheet(item: activeWorkbenchSheet) { sheet in
            switch sheet {
            case .pairing:
                if let presentation = store.pairingPresentation {
                    PairingSheet(presentation: presentation).id(presentation).environment(store)
                }
            case .newThread:
                NewThreadSheet().environment(store)
            case .newProject:
                NewProjectSheet().environment(store)
            case .approvalsInbox:
                ApprovalsInboxSheet().environment(store)
            case .diffInspector:
                DiffInspectorView().environment(store)
            case .controlCenter:
                ControlCenterSheet().environment(store)
            case .multiModel:
                MultiModelSendSheet().environment(store)
            }
        }
        .onChange(of: store.showCommandPalette) { _, show in
            if show {
                store.showQuickSwitcher = false
                let targetStore = store
                FloatingPalettePanelController.shared.show(
                    kind: .commandPalette,
                    size: NSSize(width: 560, height: 424),
                    onDismiss: { targetStore.showCommandPalette = false }
                ) {
                    CommandPaletteView(onClose: {
                        FloatingPalettePanelController.shared.dismiss(kind: .commandPalette)
                    })
                    .environment(targetStore)
                    .preferredColorScheme(prefs.appearanceMode.colorScheme)
                }
            } else {
                FloatingPalettePanelController.shared.dismiss(kind: .commandPalette)
            }
        }
        .onChange(of: store.showQuickSwitcher) { _, show in
            if show {
                store.showCommandPalette = false
                let targetStore = store
                FloatingPalettePanelController.shared.show(
                    kind: .quickSwitcher,
                    size: NSSize(width: 680, height: 444),
                    onDismiss: { targetStore.showQuickSwitcher = false }
                ) {
                    QuickSwitcherView(onClose: {
                        FloatingPalettePanelController.shared.dismiss(kind: .quickSwitcher)
                    })
                    .environment(targetStore)
                    .preferredColorScheme(prefs.appearanceMode.colorScheme)
                }
            } else {
                FloatingPalettePanelController.shared.dismiss(kind: .quickSwitcher)
            }
        }
        .onAppear {
            if !didRestoreLayoutPrefs {
                didRestoreLayoutPrefs = true
                showSidebar = savedShowSidebar
                store.showGridMonitor = savedShowGridMonitor
            }
            restoreSceneStateIfNeeded()
            if let current = store.selectedThreadId {
                threadHistory.record(current)
            }
        }
        .onChange(of: store.sidebar.threads.count) { _, _ in
            restoreSceneStateIfNeeded()
        }
        .onChange(of: store.selectedThreadId) { _, newValue in
            AttentionNotifier.shared.markThreadViewed(
                newValue,
                environmentId: store.activeProfile?.environmentId ?? "default"
            )
            FloatingApprovalHUDController.shared.sync(store: store)
            if let newValue {
                savedThreadId = newValue
                if pendingHistoryTargetId == newValue {
                    pendingHistoryTargetId = nil
                } else {
                    threadHistory.record(newValue)
                }
            }
        }
        .onChange(of: store.secondaryThreadId) { _, newValue in
            savedSecondaryThreadId = newValue ?? ""
        }
        .onChange(of: showSidebar) { _, newValue in
            savedShowSidebar = newValue
        }
        .onChange(of: store.showGridMonitor) { _, newValue in
            savedShowGridMonitor = newValue
            FloatingApprovalHUDController.shared.sync(store: store)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            AttentionNotifier.shared.markThreadViewed(
                store.selectedThreadId,
                environmentId: store.activeProfile?.environmentId ?? "default"
            )
            FloatingApprovalHUDController.shared.sync(store: store)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
            FloatingApprovalHUDController.shared.sync(store: store)
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            threadHistory.reset()
            pendingHistoryTargetId = nil
        }
        .onChange(of: store.mainDestination) { _, newDest in
            savedDestinationRaw = newDest.rawValue
        }
        .navigationTitle(windowTitleMetadata.title)
        .navigationSubtitle(windowTitleMetadata.subtitle)
        .focusedSceneValue(\.workbenchActions, focusedActions)
        .id(store.connectionGeneration)
    }

    private func restoreSceneStateIfNeeded() {
        guard !didRestoreScene else { return }
        if !savedDestinationRaw.isEmpty,
           let dest = MainDestination(rawValue: savedDestinationRaw) {
            store.mainDestination = dest
        }
        let nonArchivedIds = Set(store.sidebar.threads.filter { !$0.archived }.map(\.id))
        if store.selectedThreadId == nil,
           !savedThreadId.isEmpty,
           nonArchivedIds.contains(savedThreadId) {
            didRestoreScene = true
            _ = store.selectThread(savedThreadId)
            if !savedSecondaryThreadId.isEmpty,
               savedSecondaryThreadId != savedThreadId,
               nonArchivedIds.contains(savedSecondaryThreadId) {
                _ = store.selectSecondaryThread(savedSecondaryThreadId)
            }
        } else if store.selectedThreadId != nil {
            didRestoreScene = true
        }
    }
}

/// Standalone window / native macOS tab view for a specific thread (#282).
private struct DedicatedThreadWindowView: View {
    @Environment(\.colorScheme) private var colorScheme
    let ref: ThreadWindowRef
    @State private var prefs = MacPreferences.shared
    @State private var liveSidebarWidth: Double? = nil
    @State private var dragStartSidebarWidth: Double? = nil
    @State private var compactSession: WorkbenchSession = .primary
    @State private var commandBridge = WorkbenchCommandBridge()
    @State private var windowStore: ClientStore?
    @State private var loadError: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var dedicatedFocusedActions: WorkbenchFocusedActions {
        guard let windowStore else { return WorkbenchFocusedActions() }
        let activeId = windowStore.actionableSelectedThreadId
        let activeRow = activeId.flatMap { windowStore.threadsById[$0] }
        let isLive: Bool = {
            if case .live = windowStore.connectionState { return true }
            return false
        }()
        return WorkbenchFocusedActions(
            toggleTerminal: { commandBridge.requestToggleTerminal() },
            canToggleTerminal: commandBridge.canToggleTerminal,
            openFind: {
                commandBridge.requestSurface("conversation")
                windowStore.showTranscriptFind = true
                commandBridge.requestFocusFindField()
            },
            findNext: { commandBridge.requestFindStep(1) },
            findPrevious: { commandBridge.requestFindStep(-1) },
            canFind: windowStore.selectedThreadId != nil,
            canNavigateFindMatches: commandBridge.canNavigateFindMatches,
            toggleModelPicker: { commandBridge.requestToggleModelPicker() },
            canToggleModelPicker: commandBridge.canToggleModelPicker,
            cycleReasoningEffort: { commandBridge.requestCycleEffort() },
            canCycleReasoningEffort: commandBridge.canCycleEffort,
            togglePlanMode: {
                guard let thread = windowStore.activeThread else { return }
                let next = thread.interactionMode == "plan" ? "default" : "plan"
                _ = windowStore.setActiveThreadInteractionMode(next)
            },
            isPlanMode: windowStore.activeThread?.interactionMode == "plan",
            canTogglePlanMode: isLive && activeId != nil && windowStore.activeThread != nil,
            openConversationSurface: { commandBridge.requestSurface("conversation") },
            openChangesSurface: { commandBridge.requestSurface("changes") },
            openFilesSurface: { commandBridge.requestSurface("files") },
            canSwitchSurface: windowStore.activeThread != nil,
            toggleSettleThread: {
                guard let tid = windowStore.actionableSelectedThreadId else { return }
                let settled = windowStore.threadsById[tid]?.settled ?? false
                _ = windowStore.setThreadSettled(tid, settled: !settled)
            },
            isActiveThreadSettled: activeRow?.settled ?? false,
            togglePinThread: {
                guard let tid = windowStore.actionableSelectedThreadId else { return }
                let pinned = windowStore.threadsById[tid]?.pinned ?? false
                _ = windowStore.setThreadPinned(tid, pinned: !pinned)
            },
            isActiveThreadPinned: activeRow?.pinned ?? false,
            archiveActiveThread: {
                guard let tid = windowStore.actionableSelectedThreadId else { return }
                _ = windowStore.setThreadArchived(tid, archived: true, on: windowStore.connectionGeneration)
            },
            stopActiveRun: { windowStore.interruptActiveRun() },
            hasActiveRun: windowStore.activeThread?.activeRunId != nil,
            hasActionableThread: isLive && activeId != nil
        )
    }

    var body: some View {
        Group {
            if let windowStore {
                RemoteWorkbenchView(
                    compactSession: $compactSession,
                    commandBridge: commandBridge,
                    isDedicatedWindow: true
                )
                    .environment(windowStore)
            } else if let loadError {
                ContentUnavailableView(
                    "Unable to Open Thread Window",
                    systemImage: "exclamationmark.triangle",
                    description: Text(loadError)
                )
            } else {
                ProgressView("Opening \(ref.title)…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(theme.canvasBorder, lineWidth: 0.9))
        .padding(8)
        .background(theme.bgShell)
        .navigationTitle(windowStore?.activeThread?.title ?? ref.title)
        .navigationSubtitle({
            guard let windowStore else { return "" }
            let row = windowStore.threadsById[ref.threadId]
            let proj = row.flatMap { r in windowStore.sidebar.projects.first(where: { $0.id == r.projectId })?.title }
            return WindowTitleFormatter.format(
                threadTitle: windowStore.activeThread?.title ?? ref.title,
                projectTitle: proj,
                branch: windowStore.threadBranch(for: ref.threadId) ?? row?.branch
            ).subtitle
        }())
        .focusedSceneValue(\.workbenchActions, dedicatedFocusedActions)
        .task(id: "\(ref.environmentId ?? ""):\(ref.threadId)") {
            await openIsolatedStore()
        }
        .onDisappear {
            windowStore?.shutdownDedicatedStore()
            windowStore = nil
        }
    }

    @MainActor
    private func openIsolatedStore() async {
        windowStore?.shutdownDedicatedStore()
        windowStore = nil
        loadError = nil
        do {
            let core = try await Task.detached(priority: .userInitiated) {
                try ClientStore.openLocalCore()
            }.value
            let created = try ClientStore(core: core, autoConnectFirstProfile: false)
            if let targetEnv = ref.environmentId, !targetEnv.isEmpty {
                guard let matchingProfile = created.profiles.first(where: { $0.environmentId == targetEnv }) else {
                    created.shutdownDedicatedStore()
                    loadError = "The server profile for this thread (\(targetEnv)) is no longer saved on this Mac."
                    return
                }
                created.connectProfile(matchingProfile)
            } else {
                guard created.profiles.count == 1, let soleProfile = created.profiles.first else {
                    created.shutdownDedicatedStore()
                    loadError = created.profiles.isEmpty
                        ? "No paired server profile is available to open this thread window."
                        : "This restored window has no server environment binding; open the thread again from the main window."
                    return
                }
                created.connectProfile(soleProfile)
            }
            created.showGridMonitor = false
            created.mainDestination = .chat
            created.selectThread(ref.threadId)
            windowStore = created
        } catch {
            loadError = error.localizedDescription
        }
    }
}

private struct MenuBarHudView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        let hud = store.sidebar.hud
        let pendingThreads = store.sidebar.threads.filter { !$0.archived && $0.pendingRequestId != nil }
        Text("Active runs: \(hud.activeRunCount)")
        Text("Pending attention: \(Int(hud.pendingApprovalCount) + Int(hud.pendingInputCount))")
        Text("Unread threads: \(hud.unreadThreadCount)")

        if !pendingThreads.isEmpty {
            Divider()
            Text("Needs Attention")
            ForEach(pendingThreads.prefix(6), id: \.id) { thread in
                Button("⚠ \(thread.title)") {
                    NSApp.activate(ignoringOtherApps: true)
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    store.selectThread(thread.id)
                }
            }
        }

        if let tel = store.hostTelemetry {
            Divider()
            let mb = Double(tel.rssBytes) / (1024.0 * 1024.0)
            Text(String(format: "Server: %.1f%% CPU · %.0f MB RSS (%d procs)", tel.cpuPercent, mb, tel.processCount))
        }

        if let firstQuota = store.quotaAccounts.first, let w = firstQuota.windows.first {
            Text(String(format: "Quota (%@ · %@): %.0f%%", firstQuota.sourceLabel, w.label, w.usedPercent))
        }

        Divider()
        Button("Quick Prompt… (⌘⇧J)") {
            QuickPromptPanelController.shared.show(store: store)
        }
        Button("Multi-Model Broadcast… (⌘⇧M)") {
            NSApp.activate(ignoringOtherApps: true)
            store.showMultiModelSheet = true
        }
        Button("Approvals Inbox (⌘⇧A)") {
            NSApp.activate(ignoringOtherApps: true)
            store.showApprovalsInbox = true
        }
        Button("New Thread (⌘N)") {
            NSApp.activate(ignoringOtherApps: true)
            store.showNewThreadSheet = true
        }
        Button("View Releases…") { store.openReleases() }
        Button("Command Center (Quota / Dispatch)") {
            store.openControlCenter(.quota)
        }
        Button("Reconnect Now") { store.reconnectNow() }
        Button("Open in Browser") { store.openSelectedThreadInBrowser() }
            .disabled(store.isSwitchingPrimaryThread)
        Divider()
        Button("Quit zxcz Code") {
            store.disconnect()
            NSApplication.shared.terminate(nil)
        }
    }
}
