import SwiftUI

/// Compact 2-column Provider -> Model selector popover with cross-provider search
/// and an Antigravity-style expandable "View Usage" side panel.
struct TwoColumnModelPickerPopover: View {
    let providers: [FfiProviderEntry]
    let currentProviderInstanceId: String?
    let currentModelLabel: String?
    var isTurnRunning: Bool = false
    var quotaAccounts: [FfiQuotaAccount] = []
    var allProviderInstanceIds: Set<String> = []
    var onRefreshProviders: (() -> Void)? = nil
    var onRefreshUsageLimits: (() -> Void)? = nil
    let onSelect: (FfiProviderEntry, FfiProviderModel) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var selectedProviderId: String = ""
    @State private var query: String = ""
    @State private var showUsagePanel: Bool = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var activeProvider: FfiProviderEntry? {
        providers.first(where: { $0.instanceId == selectedProviderId }) ?? providers.first
    }

    private func quotaAccounts(for provider: FfiProviderEntry?) -> [FfiQuotaAccount] {
        guard let provider else { return quotaAccounts }
        let direct = quotaAccounts.filter { $0.accountId == provider.instanceId }
        if !direct.isEmpty { return direct }
        let knownInstanceIds = allProviderInstanceIds.isEmpty
            ? Set(providers.map(\.instanceId))
            : allProviderInstanceIds
        return quotaAccounts.filter { acct in
            acct.driver == provider.driver && !knownInstanceIds.contains(acct.accountId)
        }
    }

    private func lowestRemainingPercent(for provider: FfiProviderEntry) -> Int? {
        let matched = quotaAccounts.filter { $0.accountId == provider.instanceId }
        let windows = matched.flatMap(\.windows)
        guard !windows.isEmpty else { return nil }
        return windows.map { QuotaWindowFormatter.remainingPercent(from: $0.usedPercent) }.min()
    }

    private func isProviderLockedMidTurn(_ provider: FfiProviderEntry) -> Bool {
        guard isTurnRunning,
              let currentId = currentProviderInstanceId,
              !currentId.isEmpty else {
            return false
        }
        return provider.instanceId != currentId
    }

    private func isCurrentSelection(provider: FfiProviderEntry, model: FfiProviderModel) -> Bool {
        if let currentId = currentProviderInstanceId, !currentId.isEmpty,
           provider.instanceId != currentId {
            return false
        }
        guard let label = currentModelLabel, !label.isEmpty else { return false }
        return label == model.slug
            || label == model.name
            || label.hasSuffix("/\(model.slug)")
    }

    private var searchMatches: [(provider: FfiProviderEntry, model: FfiProviderModel)] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return [] }
        var out: [(FfiProviderEntry, FfiProviderModel)] = []
        for p in providers {
            for m in p.models {
                if m.name.lowercased().contains(q)
                    || m.slug.lowercased().contains(q)
                    || p.displayName.lowercased().contains(q) {
                    out.append((p, m))
                }
            }
        }
        return out
    }

    var body: some View {
        VStack(spacing: 0) {
            // Search header
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.tertiary)
                TextField("Search models or providers…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                }
                if let onRefreshProviders {
                    Button {
                        onRefreshProviders()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Refresh models & usage limits")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(theme.bgSidebar)

            Divider().opacity(0.6)

            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let matches = searchMatches
                if matches.isEmpty {
                    ContentUnavailableView("No Matching Models", systemImage: "cpu")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(Array(matches.enumerated()), id: \.offset) { _, item in
                                let isCurrent = isCurrentSelection(provider: item.provider, model: item.model)
                                let locked = isProviderLockedMidTurn(item.provider)
                                Button {
                                    guard !locked else { return }
                                    onSelect(item.provider, item.model)
                                } label: {
                                    HStack(spacing: 8) {
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(item.model.name)
                                                .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                                .foregroundStyle(locked ? .tertiary : .primary)
                                            Text(item.provider.displayName)
                                                .font(.system(size: 10))
                                                .foregroundStyle(.tertiary)
                                        }
                                        Spacer()
                                        if locked {
                                            Image(systemName: "lock.fill")
                                                .font(.system(size: 9.5))
                                                .foregroundStyle(.tertiary)
                                        } else if isCurrent {
                                            Image(systemName: "checkmark")
                                                .font(.system(size: 10.5, weight: .semibold))
                                                .foregroundStyle(theme.accent)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(isCurrent ? theme.bgSubtle : Color.clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(locked)
                                .help(locked ? "Wait for the current turn to finish before switching providers." : "")
                            }
                        }
                        .padding(8)
                    }
                }
            } else {
                HStack(spacing: 0) {
                    // Left column: Providers
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(providers, id: \.instanceId) { provider in
                                let selected = activeProvider?.instanceId == provider.instanceId
                                let locked = isProviderLockedMidTurn(provider)
                                let minLeft = lowestRemainingPercent(for: provider)
                                Button {
                                    selectedProviderId = provider.instanceId
                                } label: {
                                    HStack(spacing: 7) {
                                        Circle()
                                            .fill(locked ? Color.secondary.opacity(0.45) : theme.doneGreen)
                                            .frame(width: 6, height: 6)
                                        Text(provider.displayName)
                                            .font(.system(size: 12, weight: selected ? .semibold : .regular))
                                            .foregroundStyle(locked ? .tertiary : (selected ? .primary : .secondary))
                                            .lineLimit(1)
                                        Spacer(minLength: 4)
                                        if locked {
                                            Image(systemName: "lock.fill")
                                                .font(.system(size: 9))
                                                .foregroundStyle(.tertiary)
                                        } else if let minLeft {
                                            QuotaCircularRing(remainingPercent: minLeft, size: 12, lineWidth: 1.8)
                                        }
                                        Text("\(provider.models.count)")
                                            .font(.system(size: 10).monospacedDigit())
                                            .foregroundStyle(.tertiary)
                                    }
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 6.5)
                                    .background(selected ? theme.bgSubtle : Color.clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(7)
                    }
                    .frame(width: 178)
                    .background(theme.bgSidebar.opacity(0.6))

                    Divider().opacity(0.6)

                    // Right column: Models for selected Provider
                    if let provider = activeProvider {
                        let locked = isProviderLockedMidTurn(provider)
                        VStack(spacing: 0) {
                            if locked {
                                HStack(spacing: 6) {
                                    Image(systemName: "clock.badge.exclamationmark")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.orange)
                                    Text("Wait for the current turn to finish before switching providers.")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .background(Color.orange.opacity(0.1))
                                Divider().opacity(0.5)
                            }
                            ScrollView {
                                LazyVStack(alignment: .leading, spacing: 2) {
                                    ForEach(provider.models, id: \.slug) { model in
                                        let isCurrent = isCurrentSelection(provider: provider, model: model)
                                        Button {
                                            guard !locked else { return }
                                            onSelect(provider, model)
                                        } label: {
                                            HStack(spacing: 8) {
                                                VStack(alignment: .leading, spacing: 1) {
                                                    Text(model.name)
                                                        .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                                        .foregroundStyle(locked ? .tertiary : .primary)
                                                        .lineLimit(1)
                                                    if model.slug != model.name {
                                                        Text(model.slug)
                                                            .font(.system(size: 10, design: .monospaced))
                                                            .foregroundStyle(.tertiary)
                                                            .lineLimit(1)
                                                    }
                                                }
                                                Spacer(minLength: 4)
                                                if isCurrent {
                                                    Image(systemName: "checkmark")
                                                        .font(.system(size: 10.5, weight: .semibold))
                                                        .foregroundStyle(theme.accent)
                                                }
                                            }
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 6)
                                            .background(isCurrent ? theme.bgSubtle : Color.clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(locked)
                                    }
                                }
                                .padding(7)
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
            }

            Divider().opacity(0.6)

            // Antigravity-style "View Usage ›" footer row opening a dedicated trailing sub-popover
            // so the outer NSPopover keeps a constant width and never clips.
            Button {
                showUsagePanel.toggle()
                if showUsagePanel {
                    onRefreshUsageLimits?()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "gauge.with.dots.needle.33percent")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                    Text("View Usage")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.primary)
                    Spacer()
                    if let provider = activeProvider, let minLeft = lowestRemainingPercent(for: provider) {
                        Text("\(minLeft)% left")
                            .font(.system(size: 11).monospacedDigit())
                            .foregroundStyle(QuotaWindowFormatter.leftTextColor(for: minLeft, muted: false))
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8.5)
                .background(showUsagePanel ? theme.bgSubtle.opacity(0.75) : theme.bgSidebar.opacity(0.45))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .popover(isPresented: $showUsagePanel, arrowEdge: .trailing) {
                usageSidePanel
                    .frame(width: 288)
                    .frame(minHeight: 160, maxHeight: 340)
            }
        }
        .frame(width: 460, height: 356)
        .background(theme.bgApp)
        .onAppear {
            if selectedProviderId.isEmpty {
                if let currentId = currentProviderInstanceId,
                   !currentId.isEmpty,
                   providers.contains(where: { $0.instanceId == currentId }) {
                    selectedProviderId = currentId
                } else if let label = currentModelLabel,
                          let match = providers.first(where: { p in
                              p.models.contains(where: { $0.slug == label || $0.name == label || label.hasSuffix("/\($0.slug)") })
                          }) {
                    selectedProviderId = match.instanceId
                } else {
                    selectedProviderId = providers.first?.instanceId ?? ""
                }
            }
        }
    }

    private var usageSidePanel: some View {
        let visibleAccounts = quotaAccounts(for: activeProvider)
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Usage")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.secondary)
                Spacer()
                if let provider = activeProvider {
                    Text(provider.displayName)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(theme.bgSidebar.opacity(0.7))

            Divider().opacity(0.5)

            if visibleAccounts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("No quota data yet")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(.primary)
                    Text(
                        activeProvider?.driver == "antigravity"
                            ? "Open Settings → Providers and switch Quota Mode to Official CLI (agy usage) to view 5h and weekly limits."
                            : "No active usage limits reported for this provider."
                    )
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .padding(14)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(Array(visibleAccounts.enumerated()), id: \.offset) { idx, acct in
                            if idx > 0 {
                                Divider().opacity(0.45)
                            }
                            QuotaAccountRingsView(
                                account: acct,
                                showAccountHeader: visibleAccounts.count > 1
                                    || acct.accountId != activeProvider?.instanceId
                                    || acct.windows.allSatisfy { !$0.label.contains(" · ") },
                                compact: true
                            )
                        }
                    }
                    .padding(14)
                }
            }
        }
        .background(theme.bgApp)
    }
}
