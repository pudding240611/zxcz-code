import SwiftUI

/// Compact 2-column Provider -> Model selector popover with cross-provider search.
struct TwoColumnModelPickerPopover: View {
    let providers: [FfiProviderEntry]
    let currentModelLabel: String?
    let onSelect: (FfiProviderEntry, FfiProviderModel) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var selectedProviderId: String = ""
    @State private var query: String = ""

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var activeProvider: FfiProviderEntry? {
        providers.first(where: { $0.instanceId == selectedProviderId }) ?? providers.first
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
                            ForEach(matches, id: \.model.slug) { item in
                                let isCurrent = currentModelLabel == item.model.slug || currentModelLabel == item.model.name
                                Button {
                                    onSelect(item.provider, item.model)
                                } label: {
                                    HStack(spacing: 8) {
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(item.model.name)
                                                .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                                .foregroundStyle(.primary)
                                            Text(item.provider.displayName)
                                                .font(.system(size: 10))
                                                .foregroundStyle(.tertiary)
                                        }
                                        Spacer()
                                        if isCurrent {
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
                                Button {
                                    selectedProviderId = provider.instanceId
                                } label: {
                                    HStack(spacing: 7) {
                                        Circle()
                                            .fill(theme.doneGreen)
                                            .frame(width: 6, height: 6)
                                        Text(provider.displayName)
                                            .font(.system(size: 12, weight: selected ? .semibold : .regular))
                                            .foregroundStyle(selected ? .primary : .secondary)
                                            .lineLimit(1)
                                        Spacer(minLength: 4)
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
                    .frame(width: 175)
                    .background(theme.bgSidebar.opacity(0.6))

                    Divider().opacity(0.6)

                    // Right column: Models for selected Provider
                    if let provider = activeProvider {
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 2) {
                                ForEach(provider.models, id: \.slug) { model in
                                    let isCurrent = currentModelLabel == model.slug
                                        || currentModelLabel == model.name
                                        || (currentModelLabel?.hasSuffix("/\(model.slug)") == true)
                                    Button {
                                        onSelect(provider, model)
                                    } label: {
                                        HStack(spacing: 8) {
                                            VStack(alignment: .leading, spacing: 1) {
                                                Text(model.name)
                                                    .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                                    .foregroundStyle(.primary)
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
                                }
                            }
                            .padding(7)
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .frame(width: 450, height: 320)
        .background(theme.bgApp)
        .onAppear {
            if selectedProviderId.isEmpty {
                if let label = currentModelLabel,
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
}
