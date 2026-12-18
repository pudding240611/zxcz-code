import SwiftUI

struct ThreadWindowRef: Codable, Hashable {
    let threadId: String
    let title: String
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
            .frame(minWidth: 920, minHeight: 600)
            .preferredColorScheme(prefs.appearanceMode.colorScheme)
            .task {
                if case .idle = startup.phase { await openLocalCache() }
            }
        }
        .defaultSize(width: 1320, height: 820)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Thread...") {
                    store?.showNewThreadSheet = true
                }
                .keyboardShortcut("n", modifiers: .command)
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
                    store?.showDiffInspector = true
                }
                .keyboardShortcut("d", modifiers: .command)
                .disabled(store?.selectedThreadId == nil)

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
                .disabled(store?.selectedThreadId == nil)

                Divider()

                Button("Chat") { store?.mainDestination = .chat }.keyboardShortcut("1", modifiers: .command)
                Button("Usage & Quotas") { store?.mainDestination = .usage }.keyboardShortcut("2", modifiers: .command)
                Button("Pull Requests") { store?.mainDestination = .pullRequests }.keyboardShortcut("3", modifiers: .command)
                Button("Issues") { store?.mainDestination = .issues }.keyboardShortcut("4", modifiers: .command)
                Button("Workflows") { store?.mainDestination = .workflows }.keyboardShortcut("5", modifiers: .command)
                Button("Scheduled Tasks") { store?.mainDestination = .scheduledTasks }.keyboardShortcut("6", modifiers: .command)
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
                if let store, let ref {
                    DedicatedThreadWindowView(ref: ref).environment(store)
                } else {
                    ContentUnavailableView("Thread Window", systemImage: "macwindow", description: Text("Select a thread from the sidebar to open it in a dedicated window."))
                }
            }
            .frame(minWidth: 760, minHeight: 520)
            .preferredColorScheme(prefs.appearanceMode.colorScheme)
        }
        .defaultSize(width: 1020, height: 740)
    }

    @MainActor private func openLocalCache() async {
        guard startup.begin() else { return }
        do {
            let core = try await Task.detached(priority: .userInitiated) {
                try ClientStore.openLocalCore()
            }.value
            let created = try ClientStore(core: core)
            AttentionNotifier.shared.configure { threadId in
                created.mainDestination = .chat
                created.selectThread(threadId)
            }
            startup.finish(created)
        } catch {
            startup.finish(nil)
        }
    }
}

private struct MainContentView: View {
    @Environment(ClientStore.self) private var store
    @State private var compactSession: WorkbenchSession = .primary
    @SceneStorage("zxcz.lastSelectedThreadId") private var savedThreadId: String = ""
    @SceneStorage("zxcz.lastMainDestination") private var savedDestinationRaw: String = ""
    @State private var didRestoreScene = false

    var body: some View {
        @Bindable var bindable = store
        NavigationSplitView {
            SidebarView(onSelectSecondSession: { compactSession = .secondary })
                .navigationSplitViewColumnWidth(min: 210, ideal: 248, max: 330)
        } detail: {
            if store.showGridMonitor {
                MultiPaneGridView()
            } else {
                switch store.mainDestination {
                case .chat:
                    RemoteWorkbenchView(compactSession: $compactSession)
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
        .toolbar {
            ToolbarItem(placement: .principal) {
                Picker("Section", selection: $bindable.mainDestination) {
                    ForEach(MainDestination.allCases) { dest in
                        Text(dest.rawValue).tag(dest)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .controlSize(.small)
                .frame(maxWidth: 420)
            }

            ToolbarItemGroup(placement: .primaryAction) {
                let attentionCount = Int(store.sidebar.hud.pendingApprovalCount) + Int(store.sidebar.hud.pendingInputCount)
                Button {
                    store.showApprovalsInbox = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: attentionCount > 0 ? "tray.full.fill" : "tray")
                            .foregroundStyle(attentionCount > 0 ? Color.orange : Color.secondary)
                        if attentionCount > 0 {
                            Text("\(attentionCount)")
                                .font(.caption2.monospacedDigit().weight(.bold))
                                .foregroundStyle(.orange)
                        }
                    }
                }
                .help("Approvals & Input Inbox (⌘⇧A)")

                Button {
                    store.showNewThreadSheet = true
                } label: {
                    Label("New Thread", systemImage: "square.and.pencil")
                }
                .help("New Thread (⌘N)")

                Button {
                    store.showMultiModelSheet = true
                } label: {
                    Label("Multi-Model", systemImage: "sparkles.rectangle.stack")
                }
                .help("Multi-Model Broadcast (⌘⇧M)")

                Button {
                    store.showGridMonitor.toggle()
                } label: {
                    Label("Grid Monitor", systemImage: store.showGridMonitor ? "square.grid.2x2.fill" : "square.grid.2x2")
                }
                .help("Toggle 2×2 Multi-Pane Grid Monitor (⌘⇧G)")

                Button {
                    store.showCommandPalette = true
                } label: {
                    Label("Command Palette", systemImage: "command")
                }
                .help("Command Palette (⌘K)")

                Button {
                    store.openControlCenter(.quota)
                } label: {
                    Label("Command Center", systemImage: "gauge.with.dots.needle.50percent")
                }
                .help("Quota & Dispatch (⌘⇧D)")

                Button {
                    store.showDiffInspector = true
                } label: {
                    Label("Primary Diff", systemImage: "doc.text.magnifyingglass")
                }
                .disabled(store.selectedThreadId == nil)
                .help("Inspect primary thread diff (⌘D)")

                Button {
                    store.openSelectedThreadInBrowser()
                } label: {
                    Label("Open in Browser", systemImage: "safari")
                }
                .help("Open current thread in Web browser (⌘⇧O)")

                Button {
                    store.showPairingSheet = true
                } label: {
                    Label("Server Connection", systemImage: "link.badge.plus")
                }
            }
        }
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
    @Environment(ClientStore.self) private var store
    let ref: ThreadWindowRef
    @State private var compactSession: WorkbenchSession = .primary

    var body: some View {
        RemoteWorkbenchView(compactSession: $compactSession)
            .navigationTitle(ref.title)
            .onAppear {
                if store.selectedThreadId != ref.threadId {
                    store.mainDestination = .chat
                    store.selectThread(ref.threadId)
                }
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
        Divider()
        Button("Quit zxcz Code") {
            store.disconnect()
            NSApplication.shared.terminate(nil)
        }
    }
}
