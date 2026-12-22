import SwiftUI

/// Read-only Settings → Keybindings view showing macOS menu bar shortcuts resolved from the
/// connected server's keybindings configuration (same source as Web).
struct KeybindingsPane: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @State private var query: String = ""

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private static let menuOrder = ["App", "File", "Edit", "View", "Thread", "Go", "Window"]

    private var filteredBindings: [ResolvedMenuBinding] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let all = store.resolvedMenuBindings
        guard !trimmed.isEmpty else { return all }
        return all.filter { binding in
            binding.descriptor.title.lowercased().contains(trimmed)
                || binding.descriptor.menu.lowercased().contains(trimmed)
                || (binding.descriptor.serverCommand?.lowercased().contains(trimmed) ?? false)
                || (binding.displayShortcut?.lowercased().contains(trimmed) ?? false)
        }
    }

    private var groupedMenus: [(menu: String, items: [ResolvedMenuBinding])] {
        let grouped = Dictionary(grouping: filteredBindings, by: { $0.descriptor.menu })
        return Self.menuOrder.compactMap { menu in
            guard let items = grouped[menu], !items.isEmpty else { return nil }
            return (menu: menu, items: items)
        }
    }

    private var serverOverrideCount: Int {
        store.resolvedMenuBindings.filter(\.isServerOverride).count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Keybindings")
                    .font(.system(size: 18, weight: .semibold))
                Text("Menu bar shortcuts synced live from the server's keybindings configuration (same source as Web).")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 10) {
                Image(systemName: store.serverKeybindings.isEmpty ? "keyboard" : "checkmark.circle.fill")
                    .foregroundStyle(store.serverKeybindings.isEmpty ? Color.secondary : Color.green)
                VStack(alignment: .leading, spacing: 2) {
                    if store.serverKeybindings.isEmpty {
                        Text("Using macOS default menu shortcuts")
                            .font(.system(size: 12.5, weight: .medium))
                        Text("Connect to a server to apply its configured keybindings automatically.")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    } else {
                        Text("Synced \(store.serverKeybindings.count) server rules (\(serverOverrideCount) menu override\(serverOverrideCount == 1 ? "" : "s"))")
                            .font(.system(size: 12.5, weight: .medium))
                        Text("Edits made in Web Settings → Keybindings apply to the macOS menu bar immediately.")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if store.activeProfile != nil {
                    Button("Edit in Web…") {
                        store.openServerWebSettingsInBrowser()
                    }
                    .controlSize(.small)
                }
            }
            .padding(12)
            .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
            )

            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 12))
                    .foregroundStyle(.tertiary)
                TextField("Filter commands or shortcuts…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
            )

            if groupedMenus.isEmpty {
                Text("No matching menu commands.")
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 12)
            } else {
                ForEach(groupedMenus, id: \.menu) { group in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(group.menu.uppercased())
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(.tertiary)
                            .padding(.horizontal, 4)

                        VStack(spacing: 0) {
                            ForEach(Array(group.items.enumerated()), id: \.element.id) { idx, item in
                                if idx > 0 {
                                    Divider().opacity(0.45)
                                }
                                bindingRow(item)
                            }
                        }
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
                        )
                    }
                }
            }
        }
    }

    private func bindingRow(_ item: ResolvedMenuBinding) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.descriptor.title)
                    .font(.system(size: 12.5, weight: .medium))
                if let command = item.descriptor.serverCommand {
                    Text(command)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
            }
            Spacer(minLength: 8)
            if item.isServerOverride {
                Text("Server")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(theme.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(theme.accent.opacity(0.14), in: Capsule())
            } else if item.isConflictUnassigned {
                Text("Unassigned (conflict)")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.orange)
            }
            if let shortcut = item.displayShortcut {
                Text(shortcut)
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
                    )
            } else {
                Text("—")
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }
}
