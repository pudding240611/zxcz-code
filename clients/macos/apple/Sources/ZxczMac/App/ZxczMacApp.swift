import SwiftUI

@main
struct ZxczMacApp: App {
    @State private var startup = CacheStartup<ClientStore>()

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
            .task {
                if case .idle = startup.phase { await openLocalCache() }
            }
        }
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Thread...") {
                    store?.showNewThreadSheet = true
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(store == nil)
            }
            CommandGroup(after: .appSettings) {
                Button("View Releases…") {
                    store?.openReleases()
                }
                .disabled(store == nil)

                Divider()

                Button("Command Palette...") {
                    store?.showCommandPalette = true
                }
                .keyboardShortcut("k", modifiers: .command)
                .disabled(store == nil)

                Button("Inspect Thread Diff") {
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

                Button("Open Thread in Browser") {
                    store?.openSelectedThreadInBrowser()
                }
                .keyboardShortcut("o", modifiers: [.command, .shift])
                .disabled(store?.selectedThreadId == nil)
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
    }

    @MainActor private func openLocalCache() async {
        guard startup.begin() else { return }
        do {
            let core = try await Task.detached(priority: .userInitiated) {
                try ClientStore.openLocalCore()
            }.value
            startup.finish(try ClientStore(core: core))
        } catch {
            startup.finish(nil)
        }
    }
}

private struct MainContentView: View {
    @Environment(ClientStore.self) private var store
    @State private var sessionWatchPin: SessionWatchPin?

    var body: some View {
        @Bindable var bindable = store
        NavigationSplitView {
            SidebarView(sessionWatchPin: $sessionWatchPin)
                .navigationSplitViewColumnWidth(min: 220, ideal: 265, max: 360)
        } detail: {
            SessionWatchSplitView(pin: $sessionWatchPin) {
                ThreadDetailView()
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    store.showNewThreadSheet = true
                } label: {
                    Label("New Thread", systemImage: "square.and.pencil")
                }
                .help("New Thread (⌘N)")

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
                    Label("Diff", systemImage: "doc.text.magnifyingglass")
                }
                .disabled(store.selectedThreadId == nil)
                .help("Inspect Thread Diff (⌘D)")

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
        .sheet(isPresented: $bindable.showCommandPalette) {
            CommandPaletteView().environment(store)
        }
        .sheet(isPresented: $bindable.showDiffInspector) {
            DiffInspectorView().environment(store)
        }
        .sheet(isPresented: $bindable.showControlCenter) {
            ControlCenterSheet().environment(store)
        }
        .id(store.connectionGeneration)
    }
}

private struct ThreadDetailView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        VStack(spacing: 0) {
            if let banner = store.errorBanner {
                HStack {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.yellow)
                    Text(banner)
                        .font(.callout)
                        .lineLimit(2)
                    Spacer()
                    Button("Reconnect") { store.reconnectNow() }
                        .controlSize(.small)
                    Button("Re-pair") { store.showPairingSheet = true }
                        .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.red.opacity(0.14))
            }

            if let thread = store.activeThread {
                let visit = store.composer.visit
                HStack(spacing: 10) {
                    Text(thread.title.isEmpty ? "Thread" : thread.title)
                        .font(.headline)
                        .lineLimit(1)

                    Menu {
                        ForEach(store.providers.filter { $0.enabled && !$0.models.isEmpty }, id: \.instanceId) { provider in
                            Section(provider.displayName) {
                                ForEach(provider.models, id: \.slug) { model in
                                    Button(model.name) {
                                        guard store.composer.visit == visit else { return }
                                        store.setActiveThreadModel(
                                            providerInstanceId: provider.instanceId,
                                            driver: provider.driver,
                                            model: model.slug
                                        )
                                    }
                                }
                            }
                        }
                    } label: {
                        Text(thread.modelLabel ?? "Select Model")
                            .font(.caption.monospaced())
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(.quaternary, in: Capsule())
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()

                    Button {
                        guard store.composer.visit == visit else { return }
                        let next = thread.interactionMode == "plan" ? "default" : "plan"
                        store.setActiveThreadInteractionMode(next)
                    } label: {
                        Text(thread.interactionMode == "plan" ? "Plan" : "Default")
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(
                                thread.interactionMode == "plan" ? Color.purple.opacity(0.22) : Color.secondary.opacity(0.14),
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                    .help("Toggle Plan / Default interaction mode")

                    Spacer()

                    if thread.hasMoreHistory {
                        Text("Bounded window")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }

                    Button {
                        store.showDiffInspector = true
                    } label: {
                        Label("Diff", systemImage: "doc.text.magnifyingglass")
                            .font(.caption)
                    }
                    .controlSize(.small)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                Divider()

                TranscriptTableView(
                    rows: thread.rows,
                    renderMarkdown: { id, text in
                        store.renderMarkdown(itemId: id, text: text)
                    }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                if !thread.pendingRequests.isEmpty {
                    VStack(spacing: 8) {
                        ForEach(thread.pendingRequests, id: \.requestId) { req in
                            ApprovalBannerView(request: req)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }

                Divider()

                HStack(alignment: .bottom, spacing: 10) {
                    ComposerTextView(
                        text: Binding(get: { store.composer.text }, set: { store.editDraft($0, on: visit) }),
                        isEditable: !store.composer.isSending,
                        onSubmit: { store.sendCurrentMessage(on: visit) }
                    )
                    .id(visit)
                    .frame(minHeight: 40, maxHeight: 140)
                    .background(.background, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(.separator, lineWidth: 1)
                    )

                    if thread.activeRunId != nil {
                        Button(role: .destructive) {
                            guard store.composer.visit == visit, store.activeThread?.activeRunId == thread.activeRunId else { return }
                            store.interruptActiveRun()
                        } label: {
                            Image(systemName: "stop.circle.fill")
                                .font(.title2)
                        }
                        .buttonStyle(.plain)
                        .help("Stop active run")
                    }

                    Button {
                        store.sendCurrentMessage(on: visit)
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                    }
                    .buttonStyle(.plain)
                    .disabled(store.composer.isSending || store.composer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .help(store.composer.isSending ? "Waiting for confirmation; your draft is saved." : (thread.activeRunId != nil ? "Steer active run (↩)" : "Send message (↩)"))
                }
                .padding(12)
            } else {
                ContentUnavailableView(
                    "Select a Thread",
                    systemImage: "bubble.left.and.bubble.right",
                    description: Text("Choose a conversation from the sidebar, press ⌘N to start one, or ⌘K for commands.")
                )
            }
        }
    }
}

private struct MenuBarHudView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        let hud = store.sidebar.hud
        Text("Active runs: \(hud.activeRunCount)")
        Text("Pending approvals: \(hud.pendingApprovalCount)")
        Text("Unread threads: \(hud.unreadThreadCount)")

        if let tel = store.hostTelemetry {
            Divider()
            let mb = Double(tel.rssBytes) / (1024.0 * 1024.0)
            Text(String(format: "Server: %.1f%% CPU · %.0f MB RSS (%d procs)", tel.cpuPercent, mb, tel.processCount))
        }

        if let firstQuota = store.quotaAccounts.first, let w = firstQuota.windows.first {
            Text(String(format: "Quota (%@ · %@): %.0f%%", firstQuota.sourceLabel, w.label, w.usedPercent))
        }

        Divider()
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
