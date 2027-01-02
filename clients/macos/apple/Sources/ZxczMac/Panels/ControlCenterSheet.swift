import SwiftUI

struct ControlCenterSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        @Bindable var bindable = store
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            HStack {
                Text("Personal Command Center")
                    .font(AppTypography.windowTitle)
                    .foregroundStyle(theme.textPrimary)
                Spacer()
                Picker("", selection: $bindable.controlCenterTab) {
                    ForEach(ControlCenterTab.allCases) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .frame(width: 300)
                .onChange(of: store.controlCenterTab) { _, tab in
                    guard store.connectionGeneration == generation else { return }
                    if tab == .dispatch { store.refreshProposals() }
                }

                Spacer()
                Button {
                    dismiss()
                } label: {
                    Text("Esc")
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            Group {
                switch store.controlCenterTab {
                case .quota:
                    QuotaAndHostTabView()
                case .dispatch:
                    DispatchProposalsTabView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.canvas)
        }
        .frame(width: 760, height: 540)
        .background(theme.canvas)
        .tint(theme.accent)
    }
}

private struct QuotaAndHostTabView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Server Host Telemetry")
                        .font(AppTypography.sectionTitle)
                        .foregroundStyle(theme.textPrimary)
                    if let tel = store.hostTelemetry {
                        HStack(spacing: 24) {
                            MetricTile(label: "CPU", value: String(format: "%.1f%%", tel.cpuPercent))
                            MetricTile(label: "Memory RSS", value: formatBytes(tel.rssBytes))
                            MetricTile(label: "Processes", value: "\(tel.processCount)")
                            Spacer()
                            Text(SystemTimeFormatter.formatDateTime(tel.readAt) ?? tel.readAt)
                                .font(AppTypography.monoCaption)
                                .foregroundStyle(theme.textTertiary)
                        }
                    } else {
                        Text("Waiting for live resource telemetry from server…")
                            .font(AppTypography.callout)
                            .foregroundStyle(theme.textSecondary)
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                        .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
                )

                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 6) {
                        Text("CPA & Provider Usage Quotas (\(store.quotaAccounts.count))")
                            .font(AppTypography.sectionTitle)
                            .foregroundStyle(theme.textPrimary)
                        if store.isRefreshingQuotaLimits {
                            ProgressView().controlSize(.mini)
                        }
                        Spacer()
                        Button {
                            store.refreshUsageLimits(force: true)
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(theme.textSecondary)
                        }
                        .buttonStyle(QuietIconButtonStyle(size: 24, cornerRadius: AppRadius.sm))
                        .disabled(store.isRefreshingQuotaLimits)
                        .help("Refresh quotas now")
                    }

                    if store.quotaAccounts.isEmpty {
                        Text("No active quota windows reported yet.")
                            .font(AppTypography.callout)
                            .foregroundStyle(theme.textSecondary)
                    } else {
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(Array(store.quotaAccounts.enumerated()), id: \.offset) { _, acct in
                                QuotaAccountRingsView(
                                    account: acct,
                                    compact: true,
                                    layoutMultiGroupHorizontally: true
                                )
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(theme.canvas, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                                        .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                                )
                            }
                        }
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                        .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
                )
            }
            .padding(16)
        }
        .borderlessOverlayScrollbars()
        .onAppear {
            store.refreshUsageLimits(force: false)
        }
    }

    private func formatBytes(_ bytes: UInt64) -> String {
        let mb = Double(bytes) / (1024.0 * 1024.0)
        if mb >= 1024 {
            return String(format: "%.2f GB", mb / 1024.0)
        }
        return String(format: "%.0f MB", mb)
    }
}

private struct MetricTile: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.title3.monospacedDigit().weight(.semibold))
        }
    }
}

private struct DispatchProposalsTabView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @State private var dispositionFilter: String = "new"

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Picker("Project", selection: Binding(
                    get: { store.proposalsProjectId ?? store.sidebar.projects.first?.id ?? "" },
                    set: { store.refreshProposals(projectId: $0, disposition: dispositionFilter == "all" ? nil : dispositionFilter, on: generation) }
                )) {
                    ForEach(store.sidebar.projects, id: \.id) { p in
                        Text(p.title).tag(p.id)
                    }
                }
                .frame(maxWidth: 240)

                Picker("Status", selection: $dispositionFilter) {
                    Text("New").tag("new")
                    Text("Accepted").tag("accepted")
                    Text("Dismissed").tag("dismissed")
                    Text("All").tag("all")
                }
                .pickerStyle(.segmented)
                .frame(width: 260)
                .onChange(of: dispositionFilter) { _, val in
                    store.refreshProposals(disposition: val == "all" ? nil : val, on: generation)
                }

                Spacer()
                Button {
                    store.refreshProposals(disposition: dispositionFilter == "all" ? nil : dispositionFilter, on: generation)
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                .disabled(store.isLoadingProposals)
                .help("Refresh proposals")
            }
            .padding(12)
            .background(theme.surface.opacity(0.65))

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if store.isLoadingProposals {
                ProgressView("Loading proposals…")
                    .controlSize(.small)
                    .foregroundStyle(theme.textSecondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.proposals.isEmpty {
                ContentUnavailableView("No Proposals", systemImage: "tray", description: Text("No optimization proposals match the filter."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 6) {
                        ForEach(store.proposals, id: \.id) { p in
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        if let prio = p.priority {
                                            Text("P\(prio)")
                                                .font(AppTypography.microSemibold.monospacedDigit())
                                                .foregroundStyle(theme.statusInfoText)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1.5)
                                                .background(theme.statusInfo.opacity(0.16), in: Capsule())
                                        }
                                        Text(p.title)
                                            .font(AppTypography.bodyMedium)
                                            .foregroundStyle(theme.textPrimary)
                                    }
                                    Text("\(p.disposition) · rev \(p.revision) · \(p.latestSourceKind ?? "unknown")")
                                        .font(AppTypography.caption)
                                        .foregroundStyle(theme.textTertiary)
                                }
                                Spacer()
                                if p.disposition != "accepted" {
                                    Button("Accept") {
                                        store.triageProposal(p, disposition: "accepted", on: generation)
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                }
                                if p.disposition != "dismissed" {
                                    Button("Dismiss") {
                                        store.triageProposal(p, disposition: "dismissed", on: generation)
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .interactiveRowBackground(isSelected: false, cornerRadius: AppRadius.md)
                        }
                    }
                    .padding(12)
                }
                .borderlessOverlayScrollbars()
            }
        }
    }
}
