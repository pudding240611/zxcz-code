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
    var onAuthenticateProvider: ((FfiProviderEntry) -> Void)? = nil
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
            let providerMatched = ProviderAuthHealth.providerMatchesSearchQuery(
                query: q,
                displayName: p.displayName,
                instanceId: p.instanceId,
                driver: p.driver
            )
            for m in p.models {
                if providerMatched
                    || m.name.lowercased().contains(q)
                    || m.slug.lowercased().contains(q) {
                    out.append((p, m))
                }
            }
        }
        return out
    }

    private var matchingAuthProviders: [(provider: FfiProviderEntry, notice: ThreadProviderAuthNotice)] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        var seen = Set<String>()
        var out: [(FfiProviderEntry, ThreadProviderAuthNotice)] = []
        for p in providers {
            guard let notice = p.threadAuthNotice else { continue }
            let providerMatched = ProviderAuthHealth.providerMatchesSearchQuery(
                query: q,
                displayName: p.displayName,
                instanceId: p.instanceId,
                driver: p.driver
            )
            let modelMatched = p.models.contains {
                $0.name.localizedCaseInsensitiveContains(q) || $0.slug.localizedCaseInsensitiveContains(q)
            }
            if (providerMatched || modelMatched) && seen.insert(p.instanceId).inserted {
                out.append((p, notice))
            }
        }
        return out
    }

    var body: some View {
        VStack(spacing: 0) {
            // Search header
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(theme.textTertiary)
                TextField("Search models or providers…", text: $query)
                    .textFieldStyle(.plain)
                    .font(AppTypography.callout)
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.textTertiary)
                    }
                    .buttonStyle(.plain)
                }
                if let onRefreshProviders {
                    Button {
                        onRefreshProviders()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 22, cornerRadius: AppRadius.xs))
                    .help("Refresh models & usage limits")
                }
            }
            .padding(.horizontal, AppSpacing.md)
            .padding(.vertical, AppSpacing.sm)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let matches = searchMatches
                let authProviders = matchingAuthProviders
                if matches.isEmpty && authProviders.isEmpty {
                    ContentUnavailableView("No Matching Models", systemImage: "cpu")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 4) {
                            if !authProviders.isEmpty {
                                ForEach(authProviders, id: \.provider.instanceId) { item in
                                    let isExpired = item.notice.kind == .reauthRequired
                                    let tint = isExpired ? theme.statusDanger : theme.statusWarning
                                    HStack(spacing: 8) {
                                        Image(systemName: isExpired ? "exclamationmark.triangle.fill" : "person.badge.key.fill")
                                            .font(.system(size: 11))
                                            .foregroundStyle(tint)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(item.provider.displayName)
                                                .font(.system(size: 12, weight: .semibold))
                                                .foregroundStyle(theme.textPrimary)
                                                .lineLimit(1)
                                            Text(isExpired ? "Authentication expired" : "Not signed in")
                                                .font(AppTypography.micro)
                                                .foregroundStyle(isExpired ? theme.statusDangerText : theme.statusWarningText)
                                                .lineLimit(1)
                                        }
                                        Spacer(minLength: 6)
                                        if let onAuthenticateProvider {
                                            Button(isExpired ? "Re-authenticate" : "Sign In") {
                                                onAuthenticateProvider(item.provider)
                                            }
                                            .buttonStyle(.borderedProminent)
                                            .tint(isExpired ? theme.statusDanger : theme.accent)
                                            .controlSize(.mini)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 7)
                                    .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                            .strokeBorder(tint.opacity(0.24), lineWidth: 0.75)
                                    )
                                }
                                if !matches.isEmpty {
                                    Divider().opacity(0.45).padding(.vertical, 2)
                                }
                            }
                            ForEach(Array(matches.enumerated()), id: \.offset) { _, item in
                                let isCurrent = isCurrentSelection(provider: item.provider, model: item.model)
                                let locked = isProviderLockedMidTurn(item.provider)
                                let needsReauth = item.provider.isReauthRequired
                                Button {
                                    guard !locked else { return }
                                    onSelect(item.provider, item.model)
                                } label: {
                                    HStack(spacing: 8) {
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(item.model.name)
                                                .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                                .foregroundStyle(locked ? theme.textTertiary : theme.textPrimary)
                                            HStack(spacing: 5) {
                                                Text(item.provider.displayName)
                                                    .font(AppTypography.micro)
                                                    .foregroundStyle(needsReauth ? theme.statusDangerText : theme.textSecondary)
                                                if needsReauth {
                                                    Text("Re-auth")
                                                        .font(.system(size: 9, weight: .semibold))
                                                        .foregroundStyle(theme.statusDangerText)
                                                        .padding(.horizontal, 4)
                                                        .padding(.vertical, 0.5)
                                                        .background(theme.statusDanger.opacity(0.14), in: Capsule())
                                                }
                                            }
                                        }
                                        Spacer()
                                        if locked {
                                            Image(systemName: "lock.fill")
                                                .font(.system(size: 9.5))
                                                .foregroundStyle(theme.textTertiary)
                                        } else if isCurrent {
                                            Image(systemName: "checkmark")
                                                .font(.system(size: 10.5, weight: .semibold))
                                                .foregroundStyle(theme.accent)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .interactiveRowBackground(isSelected: isCurrent, cornerRadius: AppRadius.sm)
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
                                let reauthRequired = provider.isReauthRequired
                                let dotColor: Color = {
                                    if locked { return Color.secondary.opacity(0.45) }
                                    switch provider.authStatusKind {
                                    case .error: return theme.statusDanger
                                    case .warning: return theme.statusWarning
                                    case .ready: return theme.doneGreen
                                    case .disabled, .neutral: return Color.secondary.opacity(0.6)
                                    }
                                }()
                                Button {
                                    selectedProviderId = provider.instanceId
                                } label: {
                                    HStack(spacing: 7) {
                                        Circle()
                                            .fill(dotColor)
                                            .frame(width: 6, height: 6)
                                        Text(provider.displayName)
                                            .font(.system(size: 12, weight: selected ? .semibold : .regular))
                                            .foregroundStyle(
                                                locked
                                                    ? theme.textTertiary
                                                    : (reauthRequired ? theme.statusDangerText : (selected ? theme.textPrimary : theme.textSecondary))
                                            )
                                            .lineLimit(1)
                                        Spacer(minLength: 4)
                                        if locked {
                                            Image(systemName: "lock.fill")
                                                .font(.system(size: 9))
                                                .foregroundStyle(.tertiary)
                                        } else if reauthRequired {
                                            Text("Re-auth")
                                                .font(.system(size: 9, weight: .semibold))
                                                .foregroundStyle(theme.statusDangerText)
                                                .padding(.horizontal, 4.5)
                                                .padding(.vertical, 1)
                                                .background(theme.statusDanger.opacity(0.14), in: Capsule())
                                        } else if let minLeft {
                                            QuotaCircularRing(remainingPercent: minLeft, size: 12, lineWidth: 1.8)
                                        }
                                        Text("\(provider.models.count)")
                                            .font(AppTypography.micro.monospacedDigit())
                                            .foregroundStyle(theme.textSecondary)
                                    }
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 6)
                                    .interactiveRowBackground(isSelected: selected, cornerRadius: AppRadius.sm)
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
                        let authNotice = provider.threadAuthNotice
                        VStack(spacing: 0) {
                            if let authNotice, let onAuthenticateProvider {
                                let isExpired = authNotice.kind == .reauthRequired
                                let tint = isExpired ? theme.statusDanger : theme.statusWarning
                                HStack(spacing: 6) {
                                    Image(systemName: isExpired ? "exclamationmark.triangle.fill" : "person.badge.key.fill")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(tint)
                                    Text(isExpired ? "Authentication expired" : "Not signed in")
                                        .font(.system(size: 10.5, weight: .medium))
                                        .foregroundStyle(isExpired ? theme.statusDangerText : theme.statusWarningText)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    Button(isExpired ? "Re-authenticate" : "Sign In") {
                                        onAuthenticateProvider(provider)
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(isExpired ? theme.statusDanger : theme.accent)
                                    .controlSize(.mini)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(tint.opacity(0.10))
                                Divider().opacity(0.5)
                            }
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
                            if provider.models.isEmpty {
                                VStack(spacing: 8) {
                                    Image(systemName: authNotice != nil ? "person.badge.key" : "cpu")
                                        .font(.system(size: 18))
                                        .foregroundStyle(theme.textTertiary)
                                    Text(
                                        authNotice != nil
                                            ? "Sign in to load available models for \(provider.displayName)."
                                            : "No models available for \(provider.displayName)."
                                    )
                                    .font(AppTypography.caption)
                                    .foregroundStyle(theme.textSecondary)
                                    .multilineTextAlignment(.center)
                                }
                                .padding(16)
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                            } else {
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
                                                            .foregroundStyle(locked ? theme.textTertiary : theme.textPrimary)
                                                            .lineLimit(1)
                                                        if model.slug != model.name {
                                                            Text(model.slug)
                                                                .font(AppTypography.monoCaption)
                                                                .foregroundStyle(theme.textSecondary)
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
                                                .interactiveRowBackground(isSelected: isCurrent, cornerRadius: AppRadius.sm)
                                            }
                                            .buttonStyle(.plain)
                                            .disabled(locked)
                                        }
                                    }
                                    .padding(7)
                                }
                                .frame(maxWidth: .infinity)
                            }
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
                            .foregroundStyle(QuotaWindowFormatter.leftTextColor(for: minLeft, muted: false, scheme: colorScheme))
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
