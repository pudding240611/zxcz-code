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
            CommandGroup(after: .appInfo) {
                Button("Check for Updates…") {
                    AppUpdater.shared.checkForUpdates(interactive: true)
                }
            }
            CommandGroup(replacing: .newItem) {
                Button("New Thread") {
                    store?.quickCreateThread()
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(store == nil)

                Button("New Worktree / Custom Thread...") {
                    store?.showNewThreadSheet = true
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])
                .disabled(store == nil)

                Button("Multi-Model Broadcast...") {
                    store?.showMultiModelSheet = true
                }
                .keyboardShortcut("m", modifiers: [.command, .shift])
                .disabled(store == nil)

                Button("Quick Prompt Panel...") {
                    if let store {
                        QuickPromptPanelController.shared.toggle(store: store)
                    }
                }
                .keyboardShortcut("j", modifiers: [.command, .shift])
                .disabled(store == nil)

                Button("Toggle 2×2 Grid Monitor") {
                    store?.showGridMonitor.toggle()
                }
                .keyboardShortcut("g", modifiers: [.command, .shift])
                .disabled(store == nil)
            }
            CommandGroup(after: .appSettings) {
                Button("View Releases…") {
                    store?.openReleases()
                }
                .disabled(store == nil)

                Divider()

                Button("Quick Switcher (Search Threads)...") {
                    store?.showQuickSwitcher = true
                }
                .keyboardShortcut("p", modifiers: .command)
                .disabled(store == nil)

                Button("Approvals & Input Inbox...") {
                    store?.showApprovalsInbox = true
                }
                .keyboardShortcut("a", modifiers: [.command, .shift])
                .disabled(store == nil)

                Button("Find in Conversation...") {
                    store?.showGridMonitor = false
                    store?.mainDestination = .chat
                    store?.showTranscriptFind.toggle()
                }
                .keyboardShortcut("f", modifiers: .command)
                .disabled(store?.selectedThreadId == nil)

                Button("Command Palette...") {
                    store?.showCommandPalette = true
                }
                .keyboardShortcut("k", modifiers: .command)
                .disabled(store == nil)

                Button("Inspect Primary Thread Diff") {
                    store?.openDiffInspector()
                }
                .keyboardShortcut("d", modifiers: .command)
                .disabled(store?.actionableSelectedThreadId == nil)

                Button("Personal Command Center (Quota / Dispatch)") {
                    store?.openControlCenter(.quota)
                }
                .keyboardShortcut("d", modifiers: [.command, .shift])
                .disabled(store == nil)

                Divider()

                Button("Connect / Pair Server...") {
                    store?.showPairingSheet = true
                }
                .keyboardShortcut(",", modifiers: [.command, .shift])
                .disabled(store == nil)

                Button("Reconnect Now") {
                    store?.reconnectNow()
                }
                .keyboardShortcut("r", modifiers: .command)
                .disabled(store == nil)

                Button("Open Primary Thread in Browser") {
                    store?.openSelectedThreadInBrowser()
                }
                .keyboardShortcut("o", modifiers: [.command, .shift])
                .disabled(store?.actionableSelectedThreadId == nil)

                Divider()

                Button("Chat") { store?.showGridMonitor = false; store?.mainDestination = .chat }.keyboardShortcut("1", modifiers: .command)
                Button("Usage & Quotas") { store?.showGridMonitor = false; store?.mainDestination = .usage }.keyboardShortcut("2", modifiers: .command)
                Button("Pull Requests") { store?.showGridMonitor = false; store?.mainDestination = .pullRequests }.keyboardShortcut("3", modifiers: .command)
                Button("Issues") { store?.showGridMonitor = false; store?.mainDestination = .issues }.keyboardShortcut("4", modifiers: .command)
                Button("Workflows") { store?.showGridMonitor = false; store?.mainDestination = .workflows }.keyboardShortcut("5", modifiers: .command)
                Button("Scheduled Tasks") { store?.showGridMonitor = false; store?.mainDestination = .scheduledTasks }.keyboardShortcut("6", modifiers: .command)
            }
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
            AttentionNotifier.shared.configure { threadId, envId in
                if let envId, !envId.isEmpty {
                    guard created.activeProfile?.environmentId == envId else { return }
                }
                created.showGridMonitor = false
                created.mainDestination = .chat
                created.selectThread(threadId)
            }
            created.onSidebarUpdated = { [weak created] sidebar in
                AttentionNotifier.shared.update(
                    from: sidebar,
                    environmentId: created?.activeProfile?.environmentId ?? "default"
                )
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
    @State private var compactSession: WorkbenchSession = .primary
    @State private var showSidebar: Bool = true
    @SceneStorage("zxcz.lastSelectedThreadId") private var savedThreadId: String = ""
    @SceneStorage("zxcz.lastMainDestination") private var savedDestinationRaw: String = ""
    @State private var didRestoreScene = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        @Bindable var bindable = store
        HStack(spacing: 0) {
            if showSidebar {
                SidebarView(
                    onSelectSecondSession: { compactSession = .secondary },
                    onToggleSidebar: {
                        withAnimation(.easeInOut(duration: 0.18)) { showSidebar.toggle() }
                    }
                )
                .frame(width: 244)
                .transition(.move(edge: .leading).combined(with: .opacity))
            }

            // Inset floating rounded workspace canvas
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
                                }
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
                            .foregroundStyle(.secondary)
                            .frame(width: 28, height: 28)
                            .background(theme.bgSurface.opacity(0.9), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                    }
                    .buttonStyle(.plain)
                    .padding(.leading, 12)
                    .padding(.top, 10)
                    .help("Show Sidebar")
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(theme.canvasBorder, lineWidth: 0.9)
            )
            .shadow(color: .black.opacity(colorScheme == .dark ? 0.35 : 0.06), radius: 14, y: 4)
            .padding(.top, 8)
            .padding(.trailing, 8)
            .padding(.bottom, 8)
            .padding(.leading, showSidebar ? 0 : 8)
        }
        .background(theme.bgShell)
        .borderlessOverlayScrollbars()
        .ignoresSafeArea(.container, edges: .top)
        .sheet(isPresented: $bindable.showPairingSheet) {
            if let presentation = store.pairingPresentation {
                PairingSheet(presentation: presentation).id(presentation).environment(store)
            }
        }
        .sheet(isPresented: $bindable.showNewThreadSheet) {
            NewThreadSheet().environment(store)
        }
        .sheet(isPresented: $bindable.showNewProjectSheet) {
            NewProjectSheet().environment(store)
        }
        .sheet(isPresented: $bindable.showCommandPalette) {
            CommandPaletteView().environment(store)
        }
        .sheet(isPresented: $bindable.showQuickSwitcher) {
            QuickSwitcherView().environment(store)
        }
        .sheet(isPresented: $bindable.showApprovalsInbox) {
            ApprovalsInboxSheet().environment(store)
        }
        .sheet(isPresented: $bindable.showDiffInspector) {
            DiffInspectorView().environment(store)
        }
        .sheet(isPresented: $bindable.showControlCenter) {
            ControlCenterSheet().environment(store)
        }
        .sheet(isPresented: $bindable.showMultiModelSheet) {
            MultiModelSendSheet().environment(store)
        }
        .onAppear {
            restoreSceneStateIfNeeded()
        }
        .onChange(of: store.sidebar.threads.count) { _, _ in
            restoreSceneStateIfNeeded()
        }
        .onChange(of: store.selectedThreadId) { _, newValue in
            if let newValue {
                savedThreadId = newValue
            }
        }
        .onChange(of: store.mainDestination) { _, newDest in
            savedDestinationRaw = newDest.rawValue
        }
        .id(store.connectionGeneration)
    }

    private func restoreSceneStateIfNeeded() {
        guard !didRestoreScene else { return }
        if !savedDestinationRaw.isEmpty,
           let dest = MainDestination(rawValue: savedDestinationRaw) {
            store.mainDestination = dest
        }
        if store.selectedThreadId == nil,
           !savedThreadId.isEmpty,
           store.sidebar.threads.contains(where: { $0.id == savedThreadId && !$0.archived }) {
            didRestoreScene = true
            store.selectThread(savedThreadId)
        } else if store.selectedThreadId != nil {
            didRestoreScene = true
        }
    }
}

/// Standalone window / native macOS tab view for a specific thread (#282).
private struct DedicatedThreadWindowView: View {
    @Environment(\.colorScheme) private var colorScheme
    let ref: ThreadWindowRef
    @State private var compactSession: WorkbenchSession = .primary
    @State private var windowStore: ClientStore?
    @State private var loadError: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        Group {
            if let windowStore {
                RemoteWorkbenchView(compactSession: $compactSession)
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
        .navigationTitle(ref.title)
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
