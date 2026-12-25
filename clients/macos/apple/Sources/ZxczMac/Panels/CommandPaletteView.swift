import SwiftUI

struct CommandPaletteView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openSettings) private var openSettings

    @State private var query = ""
    @State private var navigation = PaletteNavigation()

    private struct ResultItem: Identifiable {
        let id: PaletteResultID
        let title: String
        let subtitle: String
        let icon: String
        var isLive = false
        let run: () -> Void
    }

    private var actions: [ResultItem] {
        let activeThreadId = store.actionableSelectedThreadId
        var list: [ResultItem] = [
            ResultItem(id: .command("new-thread"), title: "New Thread", subtitle: "⌘N", icon: "plus.bubble") {
                dismiss()
                store.showNewThreadSheet = true
            },
        ]
        if let activeThreadId {
            list.append(
                ResultItem(id: .command("diff", threadID: activeThreadId), title: "Inspect Thread Diff", subtitle: "⌘D", icon: "doc.text.magnifyingglass") {
                    dismiss()
                    store.openDiffInspector()
                }
            )
        }
        list.append(contentsOf: [
            ResultItem(id: .command("quota"), title: "Open Quota & Host Telemetry", subtitle: "⌘⇧D", icon: "gauge.with.dots.needle.50percent") {
                dismiss()
                store.openControlCenter(.quota)
            },
            ResultItem(id: .command("dispatch"), title: "Open Dispatch Proposals", subtitle: "Triage", icon: "tray.full") {
                dismiss()
                store.openControlCenter(.dispatch)
            },
            ResultItem(
                id: .command("environment-profile"),
                title: "Open Environment Profile & Roaming",
                subtitle: "AGENTS.md · Skills · MCP",
                icon: "person.text.rectangle"
            ) {
                dismiss()
                store.pendingSettingsSection = SettingsSection.serverEnvironmentProfile.rawValue
                openSettings()
                NotificationCenter.default.post(
                    name: Notification.Name("zxcz.openSettingsSection"),
                    object: SettingsSection.serverEnvironmentProfile.rawValue
                )
            },
        ])
        if !store.isSwitchingPrimaryThread {
            list.append(
                ResultItem(id: .command("browser", threadID: activeThreadId), title: "Open Current Thread in Browser", subtitle: "⌘⇧O", icon: "safari") {
                    dismiss()
                    store.openSelectedThreadInBrowser()
                }
            )
        }
        list.append(contentsOf: [
            ResultItem(id: .command("reconnect"), title: "Reconnect Server Now", subtitle: "⌘R", icon: "arrow.clockwise") {
                dismiss()
                store.reconnectNow()
            },
            ResultItem(id: .command("updates"), title: "View Releases…", subtitle: "GitHub", icon: "arrow.down.app") {
                dismiss()
                store.openReleases()
            },
        ])

        if let activeThreadId, let thread = store.activeThread, thread.threadId == activeThreadId {
            let nextMode = thread.interactionMode == "plan" ? "default" : "plan"
            list.insert(
                ResultItem(
                    id: .command("mode:\(nextMode)", threadID: thread.threadId),
                    title: nextMode == "plan" ? "Switch to Plan Mode" : "Switch to Default Mode",
                    subtitle: thread.title,
                    icon: "list.bullet.clipboard"
                ) {
                    dismiss()
                    store.setActiveThreadInteractionMode(nextMode)
                },
                at: 1
            )
        }

        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return list }
        return list.filter { $0.title.lowercased().contains(q) || $0.subtitle.lowercased().contains(q) }
    }

    private var matchingThreads: [ResultItem] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matches = store.sidebar.threads.lazy.filter { thread in
            !thread.archived && (q.isEmpty || thread.title.lowercased().contains(q)
                || (thread.branch?.lowercased().contains(q) ?? false))
        }
        return Array(matches.prefix(q.isEmpty ? 8 : 12)).map { thread in
            ResultItem(id: .thread(thread.id), title: thread.title, subtitle: thread.branch ?? "",
                       icon: thread.isLiveRun ? "bolt.fill" : "bubble.left", isLive: thread.isLiveRun) {
                dismiss()
                store.selectThread(thread.id)
            }
        }
    }

    private func activate(_ id: PaletteResultID?) {
        navigation.take(id, from: actions + matchingThreads, environmentID: store.connectionGeneration.uuidString)?.run()
    }

    @ViewBuilder
    private func section(_ heading: LocalizedStringKey, _ items: [ResultItem]) -> some View {
        if !items.isEmpty {
            Section(heading) {
                ForEach(items) { item in
                    Button { activate(item.id) } label: {
                        HStack {
                            Image(systemName: item.icon)
                                .frame(width: 20)
                                .foregroundStyle(item.isLive ? Color.green : .secondary)
                            Text(item.title).lineLimit(1)
                            Spacer()
                            if !item.subtitle.isEmpty {
                                Text(item.subtitle).font(.caption2.monospaced()).foregroundStyle(.secondary)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .tag(item.id)
                    .id(item.id)
                }
            }
        }
    }

    var body: some View {
        let commands = actions
        let threads = matchingThreads
        let results = PaletteResults(query: query, ids: (commands + threads).map(\.id),
                                     environmentID: store.connectionGeneration.uuidString)
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                PaletteSearchField(text: $query, move: { down in
                    navigation.move(down: down, in: (actions + matchingThreads).map(\.id))
                }, submit: { activate(navigation.selected) }, cancel: { dismiss() })
                Button("Esc") { dismiss() }
                    .buttonStyle(.plain)
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .accessibilityLabel("Close command palette")
                    .onExitCommand { dismiss() }
            }
            .padding(14)
            Divider()
            ScrollViewReader { reader in
                List(selection: $navigation.selected) {
                    section("Commands", commands)
                    section("Threads", threads)
                }
                .listStyle(.inset)
                .onExitCommand { dismiss() }
                .onChange(of: results, initial: true) { old, new in
                    navigation.reconcile(from: old, to: new)
                }
                .onChange(of: navigation.selected) { _, id in
                    if let id { reader.scrollTo(id) }
                }
            }
        }
        .frame(width: 560, height: 420)
    }
}
