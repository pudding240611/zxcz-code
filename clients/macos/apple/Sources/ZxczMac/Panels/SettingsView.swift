import SwiftUI

enum ServerResponseStreamingMode: String, CaseIterable, Identifiable, Codable {
    case turn
    case paragraph

    var id: Self { self }
    var label: String {
        switch self {
        case .turn: return "Turn"
        case .paragraph: return "Paragraph"
        }
    }
}

enum ServerRuntimeMode: String, CaseIterable, Identifiable, Codable {
    case approvalRequired = "approval-required"
    case autoAcceptEdits = "auto-accept-edits"
    case auto = "auto"
    case fullAccess = "full-access"

    var id: Self { self }
    var label: String {
        switch self {
        case .approvalRequired: return "Approval Required"
        case .autoAcceptEdits: return "Auto-accept Edits"
        case .auto: return "Auto"
        case .fullAccess: return "Full Access"
        }
    }
}

enum SettingsSection: String, CaseIterable, Identifiable {
    // macOS local client settings
    case macAppearance
    case macBehavior
    // Server-side settings (synced with Web workbench via server.getSettings / server.updateSettings)
    case serverGeneral
    case serverProviders
    case serverConnections
    case serverLabs

    var id: Self { self }

    var title: String {
        switch self {
        case .macAppearance: "Appearance"
        case .macBehavior: "Behavior"
        case .serverGeneral: "General"
        case .serverProviders: "Providers"
        case .serverConnections: "Connections & Access"
        case .serverLabs: "Labs & Advanced"
        }
    }

    var icon: String {
        switch self {
        case .macAppearance: "paintbrush"
        case .macBehavior: "keyboard"
        case .serverGeneral: "slider.horizontal.3"
        case .serverProviders: "cpu"
        case .serverConnections: "network"
        case .serverLabs: "flask"
        }
    }

    static var macSections: [SettingsSection] { [.macAppearance, .macBehavior] }
    static var serverSections: [SettingsSection] { [.serverGeneral, .serverProviders, .serverConnections, .serverLabs] }
}

struct SettingsView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @State private var selection: SettingsSection = .macAppearance
    @State private var prefs = MacPreferences.shared

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var serverSettings: DecodedServerSettings {
        store.hasLoadedServerSettingsForActiveProfile ? store.decodedServerSettings : .empty
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            Divider().opacity(0.6)
            detail
        }
        .frame(minWidth: 740, minHeight: 520)
        .background(theme.bgApp)
        .tint(theme.accent)
        .preferredColorScheme(prefs.appearanceMode.colorScheme)
        .onAppear {
            loadServerSettingsIfNeeded()
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            loadServerSettingsIfNeeded()
        }
        .onChange(of: store.isLiveConnection) { _, _ in
            loadServerSettingsIfNeeded()
        }
    }

    private func loadServerSettingsIfNeeded() {
        guard store.activeProfile != nil,
              store.isLiveConnection,
              !store.hasLoadedServerSettingsForActiveProfile,
              !store.isLoadingServerSettings else { return }
        store.loadServerSettings()
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 3) {
                Text("macOS CLIENT")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.tertiary)
                    .padding(.horizontal, 10)
                    .padding(.bottom, 2)
                ForEach(SettingsSection.macSections) { item in
                    sidebarItem(item)
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text("SERVER (WEB SYNC)")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.tertiary)
                    Spacer()
                    if store.isLoadingServerSettings {
                        ProgressView().controlSize(.mini)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 2)

                ForEach(SettingsSection.serverSections) { item in
                    sidebarItem(item)
                }
            }

            Spacer()

            if store.activeProfile != nil {
                Button {
                    store.openServerWebSettingsInBrowser()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 11))
                        Text("Open Full Web Settings")
                            .font(.system(size: 11.5))
                    }
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 14)
        .frame(width: 205)
        .background(theme.bgSidebar)
    }

    private func sidebarItem(_ item: SettingsSection) -> some View {
        let active = selection == item
        return Button {
            selection = item
            if SettingsSection.serverSections.contains(item) {
                loadServerSettingsIfNeeded()
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: item.icon)
                    .font(.system(size: 12))
                    .foregroundStyle(active ? theme.accent : .secondary)
                    .frame(width: 16)
                Text(item.title)
                    .font(.system(size: 12.5, weight: active ? .semibold : .regular))
                    .foregroundStyle(active ? .primary : .secondary)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(active ? theme.bgSubtle : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var detail: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let err = store.serverSettingsError, SettingsSection.serverSections.contains(selection) {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                        Text(err).font(.caption).lineLimit(2)
                        Spacer()
                        Button("Retry") { store.loadServerSettings() }
                            .controlSize(.small)
                    }
                    .padding(10)
                    .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                }

                if SettingsSection.serverSections.contains(selection),
                   store.activeProfile != nil,
                   let disabledReason = store.serverSettingsWriteDisabledReason {
                    HStack(spacing: 8) {
                        if store.isLoadingServerSettings || !store.hasLoadedServerSettingsForActiveProfile || store.sessionPermissions == nil {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "lock.fill").foregroundStyle(.secondary)
                        }
                        Text(disabledReason)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                    }
                    .padding(10)
                    .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                }

                switch selection {
                case .macAppearance:
                    macAppearancePane
                case .macBehavior:
                    macBehaviorPane
                case .serverGeneral:
                    serverGeneralPane
                case .serverProviders:
                    serverProvidersPane
                case .serverConnections:
                    serverConnectionsPane
                case .serverLabs:
                    serverLabsPane
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - macOS Appearance

    private var macAppearancePane: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionHeader("Appearance", subtitle: "Local macOS client theme, accent color, and typography.")

            settingsCard {
                settingsRow("Theme") {
                    Picker("Theme", selection: $prefs.appearanceMode) {
                        ForEach(MacAppearanceMode.allCases) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 210)
                }

                Divider().opacity(0.5)

                settingsRow("Accent Color") {
                    HStack(spacing: 10) {
                        ForEach(MacAccentPreset.allCases) { preset in
                            let c = preset.color(for: colorScheme)
                            let selected = prefs.accentPreset == preset
                            Button {
                                prefs.accentPreset = preset
                            } label: {
                                Circle()
                                    .fill(c)
                                    .frame(width: 18, height: 18)
                                    .overlay(
                                        Circle()
                                            .strokeBorder(Color.white, lineWidth: selected ? 2 : 0)
                                            .padding(1)
                                    )
                                    .overlay(
                                        Circle()
                                            .strokeBorder(c, lineWidth: selected ? 1.5 : 0)
                                            .padding(-2)
                                    )
                            }
                            .buttonStyle(.plain)
                            .help(preset.label)
                        }
                    }
                }
            }

            settingsCard {
                settingsRow("Message Font Size (\(String(format: "%.1f", prefs.proseFontSize)) pt)") {
                    Slider(value: $prefs.proseFontSize, in: 12...16, step: 0.5)
                        .frame(width: 180)
                }

                Divider().opacity(0.5)

                settingsRow("Code Font Size (\(String(format: "%.1f", prefs.codeFontSize)) pt)") {
                    Slider(value: $prefs.codeFontSize, in: 10.5...14.5, step: 0.5)
                        .frame(width: 180)
                }

                Divider().opacity(0.5)

                settingsRow("Show Code Line Numbers", subtitle: "Display line numbers in multi-line Markdown code blocks.") {
                    Toggle("", isOn: $prefs.showCodeLineNumbers)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }
            }

            HStack {
                Spacer()
                Button("Reset Mac Defaults") {
                    prefs.resetToDefaults()
                }
                .controlSize(.small)
            }
        }
    }

    // MARK: - macOS Behavior

    private var macBehaviorPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionHeader("Mac Behavior", subtitle: "Keyboard shortcuts and reading preferences specific to this Mac.")

            settingsCard {
                settingsRow(
                    "Send with ⌘↩ instead of ↩",
                    subtitle: prefs.sendWithCommandEnter
                        ? "Press ⌘↩ to send; Return inserts a new line."
                        : "Press ↩ to send; ⇧↩ inserts a new line."
                ) {
                    Toggle("", isOn: $prefs.sendWithCommandEnter)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }

                Divider().opacity(0.5)

                settingsRow(
                    "Expand Thinking by Default",
                    subtitle: "Keep completed Thinking blocks expanded instead of collapsed."
                ) {
                    Toggle("", isOn: $prefs.expandThinkingByDefault)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }

                Divider().opacity(0.5)

                settingsRow(
                    "Show Settled Threads in Sidebar",
                    subtitle: "Include settled conversations in the sidebar list."
                ) {
                    Toggle("", isOn: Binding(
                        get: { store.showSettledThreads },
                        set: { store.showSettledThreads = $0 }
                    ))
                    .labelsHidden()
                    .toggleStyle(.switch)
                }

                Divider().opacity(0.5)

                settingsRow("Desktop Notifications", subtitle: "Alert on approvals, input requests, and finished background runs.") {
                    Toggle("", isOn: $prefs.enableDesktopNotifications)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }
            }
        }
    }

    // MARK: - Server General (Synced with Web)

    private var serverGeneralPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                sectionHeader("Server General", subtitle: "Synced directly with oracle-phi (same as Web Settings).")
                Spacer()
                Button {
                    store.loadServerSettings()
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(store.isLoadingServerSettings || store.activeProfile == nil)
            }

            if store.activeProfile == nil {
                serverOfflineNotice
            } else if !store.hasLoadedServerSettingsForActiveProfile {
                serverLoadingNotice
            } else {
                if !store.canEditServerSettings, let reason = store.serverSettingsWriteDisabledReason {
                    HStack(spacing: 8) {
                        Image(systemName: "lock.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.orange)
                        Text(reason)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                settingsCard {
                    settingsRow("Response Streaming", subtitle: "How assistant text streams to clients.") {
                        Picker("", selection: Binding<ServerResponseStreamingMode>(
                            get: {
                                ServerResponseStreamingMode(rawValue: serverSettings.string("responseStreamingMode", fallback: "paragraph")) ?? .paragraph
                            },
                            set: { mode in
                                guard store.canEditServerSettings else { return }
                                store.updateServerSettings(patch: ["responseStreamingMode": mode.rawValue])
                            }
                        )) {
                            ForEach(ServerResponseStreamingMode.allCases) { mode in
                                Text(mode.label).tag(mode)
                            }
                        }
                        .labelsHidden()
                        .frame(width: 140)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Default Runtime Mode", subtitle: "Approval policy for newly created threads.") {
                        Picker("", selection: Binding<ServerRuntimeMode>(
                            get: {
                                ServerRuntimeMode(rawValue: serverSettings.string("defaultRuntimeMode", fallback: "full-access")) ?? .fullAccess
                            },
                            set: { mode in
                                guard store.canEditServerSettings else { return }
                                store.updateServerSettings(patch: ["defaultRuntimeMode": mode.rawValue])
                            }
                        )) {
                            ForEach(ServerRuntimeMode.allCases) { mode in
                                Text(mode.label).tag(mode)
                            }
                        }
                        .labelsHidden()
                        .frame(width: 165)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Default Auto-Pull", subtitle: "Automatically pull remote changes on project checkout.") {
                        Toggle("", isOn: serverBoolBinding("defaultAutoPull", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }
                }
                .disabled(!store.canEditServerSettings)

                settingsCard {
                    settingsRow("Keep Server Awake While Agents Work") {
                        Toggle("", isOn: serverBoolBinding("keepAwakeWhileAgentsWork", fallback: true))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Auto-Update Server", subtitle: "Download and activate newer zxcz releases automatically.") {
                        Toggle("", isOn: serverBoolBinding("autoUpdateServer", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Continue Threads After Server Update") {
                        Toggle("", isOn: serverBoolBinding("continueThreadsAfterServerUpdate", fallback: true))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Check Provider CLI Updates") {
                        Toggle("", isOn: serverBoolBinding("enableProviderUpdateChecks", fallback: true))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }
                }
                .disabled(!store.canEditServerSettings)
            }
        }
    }

    // MARK: - Server Providers

    private var serverProvidersPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                sectionHeader("Providers", subtitle: "AI CLI instances managed on the paired server.")
                Spacer()
                Button {
                    store.refreshServerProviders()
                } label: {
                    Label(store.isRefreshingProviders ? "Refreshing…" : "Refresh Providers", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(store.isRefreshingProviders || store.activeProfile == nil)
            }

            if store.providers.isEmpty {
                serverOfflineNotice
            } else {
                settingsCard {
                    ForEach(Array(store.providers.enumerated()), id: \.element.instanceId) { idx, provider in
                        if idx > 0 { Divider().opacity(0.5) }
                        HStack(spacing: 10) {
                            Circle()
                                .fill(provider.enabled ? theme.doneGreen : Color.secondary.opacity(0.4))
                                .frame(width: 7, height: 7)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(provider.displayName)
                                    .font(.system(size: 13, weight: .medium))
                                Text("\(provider.driver) · \(provider.instanceId)")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(.tertiary)
                            }
                            Spacer()
                            Text("\(provider.models.count) models")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 4)
                    }
                }

                if store.hasLoadedServerSettingsForActiveProfile {
                    settingsCard {
                        settingsRow("Multi-Model Orchestration", subtitle: "Enable server-side role-based model orchestration.") {
                            Toggle("", isOn: serverNestedBoolBinding("modelOrchestration", key: "enabled", fallback: false))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }

                        Divider().opacity(0.5)

                        settingsRow("Auto-Adapt Reasoning Effort") {
                            Toggle("", isOn: serverNestedBoolBinding("modelOrchestration", key: "autoAdaptEffort", fallback: true))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }
                    }
                    .disabled(!store.canEditServerSettings)
                }
            }
        }
    }

    // MARK: - Connections & Access

    private var serverConnectionsPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionHeader("Connections & Access", subtitle: "Paired server connection and access policies.")

            settingsCard {
                settingsRow("Paired Server", subtitle: store.activeProfile?.url ?? "Not connected") {
                    HStack(spacing: 8) {
                        Button("Reconnect") { store.reconnectNow() }
                            .controlSize(.small)
                        Button("Manage / Pair…") { store.showPairingSheet = true }
                            .controlSize(.small)
                    }
                }
            }

            if store.activeProfile != nil {
                if !store.hasLoadedServerSettingsForActiveProfile {
                    serverLoadingNotice
                } else {
                    settingsCard {
                        settingsRow("Require Connect Device Approval", subtitle: "New devices wait for approval before accessing this server.") {
                            Toggle("", isOn: serverBoolBinding("requireConnectDeviceApproval", fallback: false))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }

                        Divider().opacity(0.5)

                        settingsRow("Enable Preview Tunnel", subtitle: "Allow clients to reach loopback preview ports over /api/preview/tunnel.") {
                            Toggle("", isOn: serverBoolBinding("enablePreviewTunnel", fallback: true))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }

                        Divider().opacity(0.5)

                        settingsRow("Enable Agent Browser Access") {
                            Toggle("", isOn: serverBoolBinding("enableAgentBrowserAccess", fallback: true))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }

                        Divider().opacity(0.5)

                        settingsRow("Guest Sharing Links (Beta)") {
                            Toggle("", isOn: serverBoolBinding("guestSharingEnabled", fallback: false))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }
                    }
                    .disabled(!store.canEditServerSettings)
                }
            }
        }
    }

    // MARK: - Labs & Advanced

    private var serverLabsPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionHeader("Labs & Advanced", subtitle: "Experimental features and thread/worktree lifecycle settings on the server.")

            if store.activeProfile == nil {
                serverOfflineNotice
            } else if !store.hasLoadedServerSettingsForActiveProfile {
                serverLoadingNotice
            } else {
                settingsCard {
                    settingsRow("Linked Environments / Peer Links (Beta)", subtitle: "Allow cross-hub delegation between independent zxcz servers.") {
                        Toggle("", isOn: serverBoolBinding("linkedEnvironmentsEnabled", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Snooze Rate-Limited Threads") {
                        Toggle("", isOn: serverBoolBinding("snoozeLimitedThreads", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Auto-Resume Snoozed Threads") {
                        Toggle("", isOn: serverBoolBinding("autoResumeLimitedThreads", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Fast Worktree Checkout (Beta)") {
                        Toggle("", isOn: serverBoolBinding("fastWorktreeCheckout", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }
                }
                .disabled(!store.canEditServerSettings)

                if let wtDir = serverSettings.optionalString("worktreesDirectory"), !wtDir.isEmpty {
                    settingsCard {
                        settingsRow("Worktrees Directory") {
                            Text(wtDir)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Helpers

    private var serverOfflineNotice: some View {
        Text("Connect to a paired server to view and edit server settings.")
            .font(.callout)
            .foregroundStyle(.secondary)
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
    }

    private var serverLoadingNotice: some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text("Loading settings for \(store.activeProfile?.label ?? "paired server")…")
                .font(.callout)
                .foregroundStyle(.secondary)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
    }

    private func sectionHeader(_ title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 16, weight: .semibold))
            Text(subtitle)
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
        }
    }

    private func settingsCard<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            content()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
        )
    }

    private func settingsRow<Control: View>(
        _ title: String,
        subtitle: String? = nil,
        @ViewBuilder control: () -> Control
    ) -> some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                if let subtitle {
                    Text(subtitle)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 10)
            control()
        }
    }

    private func serverBoolBinding(_ key: String, fallback: Bool) -> Binding<Bool> {
        Binding(
            get: { serverSettings.bool(key, fallback: fallback) },
            set: { value in
                guard store.canEditServerSettings else { return }
                store.updateServerSettings(patch: [key: value])
            }
        )
    }

    private func serverStringBinding(_ key: String, fallback: String) -> Binding<String> {
        Binding(
            get: { serverSettings.string(key, fallback: fallback) },
            set: { value in
                guard store.canEditServerSettings else { return }
                store.updateServerSettings(patch: [key: value])
            }
        )
    }

    private func serverNestedBoolBinding(_ parent: String, key: String, fallback: Bool) -> Binding<Bool> {
        Binding(
            get: { serverSettings.nestedBool(parent, key: key, fallback: fallback) },
            set: { value in
                guard store.canEditServerSettings else { return }
                store.updateServerSettings(patch: [parent: [key: value]])
            }
        )
    }
}
