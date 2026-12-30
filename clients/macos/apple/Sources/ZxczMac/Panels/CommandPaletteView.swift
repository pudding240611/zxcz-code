import SwiftUI

struct CommandPaletteView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openSettings) private var openSettings
    @Environment(\.colorScheme) private var colorScheme

    @State private var query = ""
    @State private var navigation = PaletteNavigation()

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private struct ResultItem: Identifiable {
        let id: PaletteResultID
        let title: String
        let subtitle: String
        let icon: String
        var isLive = false
        var isShortcut = false
        let run: () -> Void
    }

    private func shortcut(for id: String) -> String {
        store.resolvedMenuBindingsById[id]?.displayShortcut ?? ""
    }

    private var actions: [ResultItem] {
        let activeThreadId = store.actionableSelectedThreadId
        var list: [ResultItem] = []
        for provider in store.providersRequiringReauth {
            let instanceId = provider.instanceId
            list.append(
                ResultItem(
                    id: .command("reauth-provider-\(instanceId)"),
                    title: "Re-authenticate \(provider.displayName)",
                    subtitle: "Authentication expired",
                    icon: "person.badge.key.fill"
                ) {
                    dismiss()
                    store.requestProviderSettings(focusInstanceId: instanceId, autoStartAuth: true)
                    openSettings()
                    NotificationCenter.default.post(
                        name: Notification.Name("zxcz.openSettingsSection"),
                        object: SettingsSection.serverProviders.rawValue,
                        userInfo: store.activeProfile.map { ["environmentId": $0.environmentId] }
                    )
                }
            )
        }
        list.append(
            ResultItem(
                id: .command("new-thread"),
                title: "New Thread",
                subtitle: shortcut(for: "file.newThread"),
                icon: "plus.bubble",
                isShortcut: true
            ) {
                dismiss()
                store.showNewThreadSheet = true
            }
        )
        list.append(
            ResultItem(
                id: .command("provider-settings"),
                title: "Open Provider Settings",
                subtitle: "Providers · Sign-In · Quotas",
                icon: "cpu"
            ) {
                dismiss()
                store.requestProviderSettings(focusInstanceId: nil, autoStartAuth: false)
                openSettings()
                NotificationCenter.default.post(
                    name: Notification.Name("zxcz.openSettingsSection"),
                    object: SettingsSection.serverProviders.rawValue
                )
            }
        )
        if let activeThreadId {
            list.append(
                ResultItem(
                    id: .command("diff", threadID: activeThreadId),
                    title: "Inspect Thread Diff",
                    subtitle: shortcut(for: "view.inspectDiff"),
                    icon: "doc.text.magnifyingglass",
                    isShortcut: true
                ) {
                    dismiss()
                    store.openDiffInspector()
                }
            )
        }
        list.append(contentsOf: [
            ResultItem(
                id: .command("quota"),
                title: "Open Quota & Host Telemetry",
                subtitle: shortcut(for: "view.controlCenter"),
                icon: "gauge.with.dots.needle.50percent",
                isShortcut: true
            ) {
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
                ResultItem(
                    id: .command("browser", threadID: activeThreadId),
                    title: "Open Current Thread in Browser",
                    subtitle: shortcut(for: "file.openInBrowser"),
                    icon: "safari",
                    isShortcut: true
                ) {
                    dismiss()
                    store.openSelectedThreadInBrowser()
                }
            )
        }
        list.append(contentsOf: [
            ResultItem(
                id: .command("reconnect"),
                title: "Reconnect Server Now",
                subtitle: shortcut(for: "app.reconnect"),
                icon: "arrow.clockwise",
                isShortcut: true
            ) {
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
    private func sectionBlock(_ heading: LocalizedStringKey, _ items: [ResultItem]) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: AppSpacing.xxs) {
                Text(heading)
                    .font(AppTypography.sectionLabel)
                    .foregroundStyle(theme.textSecondary)
                    .padding(.horizontal, 10)
                    .padding(.top, 6)
                    .padding(.bottom, 2)

                ForEach(items) { item in
                    let isSelected = navigation.selected == item.id
                    Button { activate(item.id) } label: {
                        HStack(spacing: 9) {
                            Image(systemName: item.icon)
                                .font(.system(size: 12, weight: .medium))
                                .frame(width: 18)
                                .foregroundStyle(
                                    item.isLive
                                        ? theme.statusRunningText
                                        : (isSelected ? theme.accentText : theme.textSecondary)
                                )
                            Text(item.title)
                                .font(isSelected ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                                .foregroundStyle(theme.textPrimary)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            if !item.subtitle.isEmpty {
                                if item.isShortcut {
                                    Text(item.subtitle)
                                        .font(AppTypography.monoCaption)
                                        .foregroundStyle(theme.textSecondary)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                                        )
                                } else {
                                    Text(item.subtitle)
                                        .font(AppTypography.monoCaption)
                                        .foregroundStyle(theme.textSecondary)
                                        .lineLimit(1)
                                }
                            }
                            if isSelected {
                                Text("↩")
                                    .font(AppTypography.monoCaption)
                                    .foregroundStyle(theme.textSecondary)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .interactiveRowBackground(isSelected: isSelected, cornerRadius: AppRadius.md)
                    }
                    .buttonStyle(.plain)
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
            HStack(spacing: 9) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(theme.textSecondary)
                PaletteSearchField(text: $query, move: { down in
                    navigation.move(down: down, in: (actions + matchingThreads).map(\.id))
                }, submit: { activate(navigation.selected) }, cancel: { dismiss() })
                Button { dismiss() } label: {
                    Text("Esc")
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close command palette")
                .onExitCommand { dismiss() }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if commands.isEmpty && threads.isEmpty {
                ContentUnavailableView(
                    "No Matching Commands",
                    systemImage: "magnifyingglass",
                    description: Text("No commands or threads matched \"\(query)\".")
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { reader in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 4) {
                            sectionBlock("Commands", commands)
                            sectionBlock("Threads", threads)
                        }
                        .padding(8)
                    }
                    .onExitCommand { dismiss() }
                    .onChange(of: navigation.selected) { _, id in
                        if let id { reader.scrollTo(id) }
                    }
                }
            }

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            HStack(spacing: 12) {
                Text("↑↓ Navigate · ↩ Run · Esc Close")
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textSecondary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(theme.surface)
        }
        .frame(width: 560, height: 424)
        .background(theme.canvas)
        .onChange(of: results, initial: true) { old, new in
            navigation.reconcile(from: old, to: new)
        }
    }
}
