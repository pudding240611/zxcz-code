import SwiftUI

/// Keyboard-first 2-column Provider -> Model selector popover with favorite pinning,
/// IME-safe `↑/↓/⌃N/⌃P/↩/⎋` navigation, CamelCase/abbreviation fuzzy matching,
/// capability badges, and expandable "View Usage" quota side panel.
struct TwoColumnModelPickerPopover: View {
    let providers: [FfiProviderEntry]
    let currentProviderInstanceId: String?
    let currentModelLabel: String?
    var isTurnRunning: Bool = false
    var quotaAccounts: [FfiQuotaAccount] = []
    var allProviderInstanceIds: Set<String> = []
    var clearSelectionLabel: String? = nil
    var onClearSelection: (() -> Void)? = nil
    var onRefreshProviders: (() -> Void)? = nil
    var onRefreshUsageLimits: (() -> Void)? = nil
    var onAuthenticateProvider: ((FfiProviderEntry) -> Void)? = nil
    let onSelect: (FfiProviderEntry, FfiProviderModel) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss
    @State private var prefs = MacPreferences.shared
    @State private var selectedProviderId: String = ""
    @State private var query: String = ""
    @State private var highlightedIndex: Int = 0
    @State private var showUsagePanel: Bool = false
    @State private var armedHover = PaletteArmedHover()

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private struct ModelEntry: Identifiable {
        let provider: FfiProviderEntry
        let model: FfiProviderModel
        let isFavorite: Bool
        var id: String { "\(provider.instanceId)::\(model.slug)" }
    }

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
        if let currentId = currentProviderInstanceId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !currentId.isEmpty,
           provider.instanceId != currentId {
            return false
        }
        guard let label = currentModelLabel, !label.isEmpty else { return false }
        return label == model.slug
            || label == model.name
            || label.hasSuffix("/\(model.slug)")
    }

    private var favoriteEntries: [ModelEntry] {
        var result: [ModelEntry] = []
        for favKey in prefs.favoriteModelKeys {
            let parts = favKey.components(separatedBy: "::")
            guard parts.count == 2,
                  let provider = providers.first(where: { $0.instanceId == parts[0] }),
                  let model = provider.models.first(where: { $0.slug == parts[1] }) else { continue }
            result.append(ModelEntry(provider: provider, model: model, isFavorite: true))
        }
        return result
    }

    private var searchMatches: [ModelEntry] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        var ranked: [(ModelEntry, Double)] = []
        for p in providers {
            let providerMatched = ProviderAuthHealth.providerMatchesSearchQuery(
                query: trimmed,
                displayName: p.displayName,
                instanceId: p.instanceId,
                driver: p.driver
            )
            for m in p.models {
                let secondary = "\(m.slug) \(p.displayName) \(p.driver)"
                let base: Double
                if let fuzzy = PaletteFuzzyMatcher.score(query: trimmed, candidate: m.name, secondary: secondary) {
                    base = fuzzy
                } else if providerMatched {
                    base = 10
                } else {
                    continue
                }
                let isFav = prefs.isFavoriteModel(providerInstanceId: p.instanceId, modelSlug: m.slug)
                let score = base + (isFav ? 45 : 0)
                ranked.append((ModelEntry(provider: p, model: m, isFavorite: isFav), score))
            }
        }
        return ranked.sorted { $0.1 > $1.1 }.map(\.0)
    }

    private var visibleModelsForActiveProvider: [ModelEntry] {
        guard let provider = activeProvider else { return [] }
        let entries = provider.models.map { m in
            ModelEntry(
                provider: provider,
                model: m,
                isFavorite: prefs.isFavoriteModel(providerInstanceId: provider.instanceId, modelSlug: m.slug)
            )
        }
        // Pin starred models to the top of the provider's model list while preserving order within each group.
        let favs = entries.filter(\.isFavorite)
        let rest = entries.filter { !$0.isFavorite }
        return favs + rest
    }

    private var activeKeyboardList: [ModelEntry] {
        let isSearching = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return isSearching ? searchMatches : visibleModelsForActiveProvider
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
        let isSearching = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let keyboardList = activeKeyboardList
        let safeIdx = keyboardList.isEmpty ? 0 : min(max(highlightedIndex, 0), keyboardList.count - 1)

        VStack(spacing: 0) {
            // IME-safe keyboard-first search header
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(theme.textTertiary)
                PaletteSearchField(
                    text: $query,
                    placeholder: "Search models or providers… (↑↓ ↩)",
                    fontSize: 12.5,
                    move: { down in
                        guard !keyboardList.isEmpty else { return }
                        armedHover.disarmForKeyboardNavigation(currentHoverId: keyboardList[safeIdx].id)
                        let delta = down ? 1 : -1
                        highlightedIndex = (safeIdx + delta + keyboardList.count) % keyboardList.count
                    },
                    submit: {
                        guard !keyboardList.isEmpty else { return }
                        let target = keyboardList[safeIdx]
                        guard !isProviderLockedMidTurn(target.provider) else { return }
                        onSelect(target.provider, target.model)
                    },
                    cancel: { dismiss() }
                )
                .frame(height: 20)
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.textTertiary)
                    }
                    .buttonStyle(.plain)
                }
                if let clearLabel = clearSelectionLabel, let onClearSelection {
                    Button(clearLabel) {
                        onClearSelection()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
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

            if isSearching {
                let matches = searchMatches
                let authProviders = matchingAuthProviders
                if matches.isEmpty && authProviders.isEmpty {
                    ContentUnavailableView("No Matching Models", systemImage: "cpu")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 2) {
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
                                ForEach(Array(matches.enumerated()), id: \.element.id) { idx, item in
                                    modelRow(item, isHighlighted: idx == safeIdx, showProviderSubtitle: true)
                                        .id(item.id)
                                        .onHover { hovering in
                                            if hovering, armedHover.handleHover(id: item.id) {
                                                highlightedIndex = idx
                                            }
                                        }
                                }
                            }
                            .padding(8)
                        }
                        .onChange(of: highlightedIndex) { _, next in
                            if matches.indices.contains(next) {
                                proxy.scrollTo(matches[next].id, anchor: .center)
                            }
                        }
                    }
                }
            } else {
                // Global pinned favorites bar (when user starred >= 1 model)
                if !favoriteEntries.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            Image(systemName: "star.fill")
                                .font(.system(size: 9.5))
                                .foregroundStyle(.yellow)
                            ForEach(favoriteEntries) { fav in
                                let locked = isProviderLockedMidTurn(fav.provider)
                                let current = isCurrentSelection(provider: fav.provider, model: fav.model)
                                Button {
                                    guard !locked else { return }
                                    onSelect(fav.provider, fav.model)
                                } label: {
                                    Text(fav.model.name)
                                        .font(.system(size: 10.5, weight: current ? .semibold : .medium))
                                        .foregroundStyle(locked ? theme.textTertiary : (current ? theme.accentText : theme.textPrimary))
                                        .lineLimit(1)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 3)
                                        .background(current ? theme.accentSoft : theme.bgSubtle, in: Capsule())
                                        .overlay(Capsule().strokeBorder(current ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.65))
                                }
                                .buttonStyle(.plain)
                                .disabled(locked)
                                .help("\(fav.provider.displayName) · \(fav.model.slug)")
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                    }
                    .background(theme.bgHeader.opacity(0.65))
                    Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
                }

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
                                    let nextEntries = provider.models.map { m in
                                        ModelEntry(
                                            provider: provider,
                                            model: m,
                                            isFavorite: prefs.isFavoriteModel(providerInstanceId: provider.instanceId, modelSlug: m.slug)
                                        )
                                    }
                                    let ordered = nextEntries.filter(\.isFavorite) + nextEntries.filter { !$0.isFavorite }
                                    highlightedIndex = ordered.firstIndex(where: { isCurrentSelection(provider: $0.provider, model: $0.model) }) ?? 0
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
                        let entries = visibleModelsForActiveProvider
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
                            if entries.isEmpty {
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
                                ScrollViewReader { proxy in
                                    ScrollView {
                                        LazyVStack(alignment: .leading, spacing: 2) {
                                            ForEach(Array(entries.enumerated()), id: \.element.id) { idx, item in
                                                modelRow(item, isHighlighted: idx == safeIdx, showProviderSubtitle: false)
                                                    .id(item.id)
                                                    .onHover { hovering in
                                                        if hovering, armedHover.handleHover(id: item.id) {
                                                            highlightedIndex = idx
                                                        }
                                                    }
                                            }
                                        }
                                        .padding(7)
                                    }
                                    .id(provider.instanceId)
                                    .onChange(of: highlightedIndex) { _, next in
                                        if entries.indices.contains(next) {
                                            proxy.scrollTo(entries[next].id, anchor: .center)
                                        }
                                    }
                                }
                                .frame(maxWidth: .infinity)
                            }
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
            }

            Divider().opacity(0.6)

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
        .frame(width: 480, height: 376)
        .background(theme.bgApp)
        .onChange(of: query) { _, _ in
            highlightedIndex = 0
        }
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
            if let currentIdx = visibleModelsForActiveProvider.firstIndex(where: { isCurrentSelection(provider: $0.provider, model: $0.model) }) {
                highlightedIndex = currentIdx
            }
        }
    }

    private func modelRow(_ item: ModelEntry, isHighlighted: Bool, showProviderSubtitle: Bool) -> some View {
        let isCurrent = isCurrentSelection(provider: item.provider, model: item.model)
        let locked = isProviderLockedMidTurn(item.provider)
        let supportsReasoning = !item.model.reasoningOptions.isEmpty
        let needsReauth = item.provider.isReauthRequired

        return HStack(spacing: 6) {
            Button {
                prefs.toggleFavoriteModel(providerInstanceId: item.provider.instanceId, modelSlug: item.model.slug)
            } label: {
                Image(systemName: item.isFavorite ? "star.fill" : "star")
                    .font(.system(size: 10.5))
                    .foregroundStyle(item.isFavorite ? Color.yellow : theme.textTertiary.opacity(0.55))
                    .frame(width: 18, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(item.isFavorite ? "Unpin favorite model" : "Pin model to favorites")

            Button {
                guard !locked else { return }
                onSelect(item.provider, item.model)
            } label: {
                HStack(spacing: 7) {
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 5) {
                            Text(item.model.name)
                                .font(.system(size: 12, weight: (isCurrent || isHighlighted) ? .semibold : .regular))
                                .foregroundStyle(locked ? .tertiary : .primary)
                                .lineLimit(1)
                            if supportsReasoning {
                                Text("Think")
                                    .font(.system(size: 8.5, weight: .semibold))
                                    .foregroundStyle(theme.statusInfoText)
                                    .padding(.horizontal, 4.5)
                                    .padding(.vertical, 1)
                                    .background(theme.statusInfo.opacity(0.14), in: Capsule())
                            }
                        }
                        if showProviderSubtitle {
                            HStack(spacing: 5) {
                                Text("\(item.provider.displayName) · \(item.model.slug)")
                                    .font(AppTypography.micro)
                                    .foregroundStyle(needsReauth ? theme.statusDangerText : theme.textSecondary)
                                    .lineLimit(1)
                                if needsReauth {
                                    Text("Re-auth")
                                        .font(.system(size: 9, weight: .semibold))
                                        .foregroundStyle(theme.statusDangerText)
                                        .padding(.horizontal, 4)
                                        .padding(.vertical, 0.5)
                                        .background(theme.statusDanger.opacity(0.14), in: Capsule())
                                }
                            }
                        } else if item.model.slug != item.model.name {
                            Text(item.model.slug)
                                .font(AppTypography.monoCaption)
                                .foregroundStyle(theme.textSecondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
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
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(locked)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 5.5)
        .interactiveRowBackground(isSelected: isHighlighted || isCurrent, cornerRadius: AppRadius.sm)
        .help(locked ? "Wait for the current turn to finish before switching providers." : "")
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
