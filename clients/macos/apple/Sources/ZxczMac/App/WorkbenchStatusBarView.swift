import SwiftUI

/// Compact 24pt VS Code Modern bottom status bar carrying environment connection,
/// active Git branch, diff delta, live run telemetry, and host resources so the top header
/// and sidebar footer stay uncluttered.
struct WorkbenchStatusBarView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    var commandBridge: WorkbenchCommandBridge? = nil

    @State private var showEnvironmentPopover = false
    @State private var showTelemetryPopover = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var connectionDotColor: Color {
        switch store.connectionState {
        case .live: return theme.doneGreen
        case .connecting, .handshaking, .reconnecting: return theme.statusWarning
        case .authRequired, .cfAccessBlocked: return theme.statusDanger
        case .disconnected: return theme.textTertiary
        }
    }

    private var connectionShortLabel: String {
        switch store.connectionState {
        case .live:
            return isLocalProfile ? "Local" : "Remote"
        case .connecting, .handshaking:
            return "Connecting…"
        case .reconnecting:
            return "Reconnecting…"
        case .authRequired:
            return "Auth Required"
        case .cfAccessBlocked:
            return "Blocked"
        case .disconnected:
            return "Offline"
        }
    }

    private var isLocalProfile: Bool {
        guard let host = URL(string: store.activeProfile?.url ?? "")?.host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1"
    }

    var body: some View {
        let activeThread = store.activeThread
        let activeThreadId = store.selectedThreadId
        let activeRow = activeThreadId.flatMap { store.threadsById[$0] }
        let branch = store.threadBranch(for: activeThreadId) ?? activeRow?.branch
        let diff = store.activeDiff
        let diffFileCount = diff?.files.count ?? 0
        let diffAdditions = diff?.files.reduce(0) { $0 + Int($1.additions) } ?? 0
        let diffDeletions = diff?.files.reduce(0) { $0 + Int($1.deletions) } ?? 0
        let tel = store.liveTelemetry.activeTelemetry
        let stepsMetrics = TurnStepsMetrics.compute(from: store.activeThreadRows.rows)
        let providerInstanceId = activeThread?.modelSelection?.instanceId ?? activeThread?.providerInstanceId
        let providerDriver = activeThread?.modelSelection?.provider
        let isSubAcct = store.isSubscriptionAccount(instanceId: providerInstanceId, driver: providerDriver)
        let subagents = activeThread?.subagents ?? []
        let runningSubagents = subagents.filter(\.isRunning)

        VStack(spacing: 0) {
            Rectangle()
                .fill(theme.hairlineBorder)
                .frame(height: 0.75)

            HStack(spacing: 10) {
                // 1. Environment switcher
                Button {
                    showEnvironmentPopover.toggle()
                } label: {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(connectionDotColor)
                            .frame(width: 6, height: 6)
                        Image(systemName: isLocalProfile ? "desktopcomputer" : "server.rack")
                            .font(.system(size: 10))
                            .foregroundStyle(theme.textSecondary)
                        Text(store.activeProfile?.label ?? "No Environment")
                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: 170, alignment: .leading)
                        Text(connectionShortLabel)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.textTertiary)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Environment connection & server switcher")
                .popover(isPresented: $showEnvironmentPopover, arrowEdge: .top) {
                    environmentPopover
                }

                // 2. Interactive Git Branch menu (or static branch label when checkout isn't mounted)
                if activeThread != nil, let checkoutCwd = store.workspaceRoot(for: activeThreadId) {
                    Rectangle()
                        .fill(theme.hairlineBorder)
                        .frame(width: 1, height: 11)
                    GitActionsMenu(
                        cwd: checkoutCwd,
                        threadId: activeThreadId,
                        projectId: activeRow?.projectId,
                        initialBranch: branch,
                        compactStatusBar: true,
                        onMutated: { store.refreshActiveDiff() }
                    )
                } else if let branch, !branch.isEmpty {
                    Rectangle()
                        .fill(theme.hairlineBorder)
                        .frame(width: 1, height: 11)
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10))
                            .foregroundStyle(theme.textTertiary)
                        Text(verbatim: branch)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(theme.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .frame(maxWidth: 190, alignment: .leading)
                }

                // 3. Diff delta trigger -> jumps straight to Changes surface
                if diffFileCount > 0 {
                    Rectangle()
                        .fill(theme.hairlineBorder)
                        .frame(width: 1, height: 11)
                    Button {
                        store.showGridMonitor = false
                        store.mainDestination = .chat
                        commandBridge?.requestSurface("changes")
                    } label: {
                        HStack(spacing: 4) {
                            Text("± \(diffFileCount) \(diffFileCount == 1 ? "file" : "files")")
                                .foregroundStyle(theme.textSecondary)
                            if diffAdditions > 0 {
                                Text("+\(diffAdditions)")
                                    .foregroundStyle(theme.doneGreen)
                            }
                            if diffDeletions > 0 {
                                Text("-\(diffDeletions)")
                                    .foregroundStyle(theme.statusDanger)
                            }
                        }
                        .font(.system(size: 11, design: .monospaced).monospacedDigit())
                        .fixedSize(horizontal: true, vertical: false)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Open Changes diff review")
                }

                Spacer(minLength: 8)

                // 4. Live Run Telemetry (clickable for full ThreadTelemetryCard)
                if let tel, tel.hasData || stepsMetrics.latestTurnSteps > 0 || !subagents.isEmpty {
                    Button {
                        showTelemetryPopover.toggle()
                    } label: {
                        HStack(spacing: 9) {
                            if !runningSubagents.isEmpty {
                                HStack(spacing: 3.5) {
                                    Circle()
                                        .fill(theme.statusInfo)
                                        .frame(width: 5.5, height: 5.5)
                                    Text(runningSubagents.count == 1 ? "1 agent" : "\(runningSubagents.count) agents")
                                        .foregroundStyle(theme.statusInfoText)
                                }
                            }
                            if let tps = tel.tps {
                                Text("\(Int(tps.rounded())) tok/s")
                                    .foregroundStyle(theme.doneGreen)
                            }
                            if let ctxPct = tel.contextUsedPercent {
                                Text(String(format: "ctx %.1f%%", ctxPct))
                                    .foregroundStyle(theme.textSecondary)
                            }
                            if let cost = tel.turnCostUsd, !(isSubAcct && cost <= 0.000001) {
                                Text(tel.formattedCost)
                                    .foregroundStyle(theme.textSecondary)
                            }
                        }
                        .font(.system(size: 11, design: .monospaced).monospacedDigit())
                        .lineLimit(1)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Click for live speed, context window, steps & /compact")
                    .popover(isPresented: $showTelemetryPopover, arrowEdge: .top) {
                        ThreadTelemetryCard(
                            telemetry: tel,
                            steps: stepsMetrics,
                            subagents: subagents,
                            compact: false,
                            isSubscriptionAccount: isSubAcct,
                            onCompactContext: activeThreadId.map { tid in
                                {
                                    showTelemetryPopover = false
                                    store.dispatchCustomMessage(
                                        threadId: tid,
                                        text: "/compact",
                                        freshContext: false,
                                        runId: activeThread?.activeRunId,
                                        queueIfActive: activeThread?.activeRunId != nil,
                                        secondary: false
                                    )
                                }
                            },
                            onOpenChildThread: { childId in
                                showTelemetryPopover = false
                                store.openChildThread(childId)
                            },
                            onOpenFamilySheet: nil
                        )
                        .padding(12)
                        .frame(width: 318)
                        .background(theme.bgApp)
                    }
                }

                // 5. Host CPU / RAM
                if let hostTel = store.hostTelemetry {
                    Button {
                        store.showGridMonitor = false
                        store.mainDestination = .usage
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "cpu")
                                .font(.system(size: 9.5))
                                .foregroundStyle(hostTel.cpuPercent >= 80 ? theme.statusDanger : theme.textTertiary)
                            Text(String(format: "%.0f%%", hostTel.cpuPercent))
                                .foregroundStyle(theme.textSecondary)
                            if hostTel.rssBytes > 0 {
                                let mb = Double(hostTel.rssBytes) / 1_048_576.0
                                Text(mb >= 1024 ? String(format: "· %.1fG", mb / 1024.0) : String(format: "· %.0fM", mb))
                                    .foregroundStyle(theme.textTertiary)
                            }
                        }
                        .font(.system(size: 11, design: .monospaced).monospacedDigit())
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Host CPU & Memory RSS (click to open Usage & Monitor)")
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 24)
            .background(theme.bgShell)
        }
    }

    private var environmentPopover: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle()
                    .fill(connectionDotColor)
                    .frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 1) {
                    Text(store.activeProfile?.label ?? "No Environment")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                    if let url = store.activeProfile?.url, !url.isEmpty {
                        Text(url)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer()
            }

            HStack(spacing: 8) {
                Button {
                    store.reconnectNow()
                    showEnvironmentPopover = false
                } label: {
                    Label("Reconnect", systemImage: "arrow.clockwise")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(store.activeProfile == nil)

                if store.activeProfile != nil {
                    Button("Disconnect") {
                        store.disconnect()
                        showEnvironmentPopover = false
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            if store.profiles.count > 1 {
                Divider().opacity(0.5)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Switch Environment")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                    ForEach(store.profiles, id: \.environmentId) { profile in
                        let isCurrent = profile.environmentId == store.activeProfile?.environmentId
                        Button {
                            if !isCurrent { store.connectProfile(profile) }
                            showEnvironmentPopover = false
                        } label: {
                            HStack(spacing: 7) {
                                Image(systemName: isCurrent ? "checkmark.circle.fill" : "circle")
                                    .font(.system(size: 11))
                                    .foregroundStyle(isCurrent ? theme.doneGreen : .secondary)
                                Text(profile.label)
                                    .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                    .lineLimit(1)
                                Spacer()
                            }
                            .padding(.vertical, 3)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Divider().opacity(0.5)

            HStack(spacing: 10) {
                SettingsLink {
                    Label("Environments…", systemImage: "network")
                        .font(.system(size: 11.5))
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .simultaneousGesture(TapGesture().onEnded {
                    showEnvironmentPopover = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        NotificationCenter.default.post(
                            name: Notification.Name("zxcz.openSettingsSection"),
                            object: SettingsSection.serverEnvironments.rawValue
                        )
                    }
                })

                Spacer()

                Button {
                    showEnvironmentPopover = false
                    store.showPairingSheet = true
                } label: {
                    Label("Pair New…", systemImage: "plus")
                        .font(.system(size: 11.5))
                }
                .buttonStyle(.plain)
                .foregroundStyle(theme.accentText)
            }
        }
        .padding(14)
        .frame(width: 296)
        .background(theme.bgApp)
    }
}
