import AppKit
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

enum ServerBranchNamingMode: String, CaseIterable, Identifiable {
    case staticPrefix = "static"
    case semantic = "semantic"

    var id: Self { self }
    var label: String {
        switch self {
        case .staticPrefix: return "Static Prefix"
        case .semantic: return "Semantic"
        }
    }
}

enum SettingsSection: String, CaseIterable, Identifiable {
    // macOS local client settings
    case macAppearance
    case macGeneralChat
    // Server-side settings (synced with Web workbench via server.getSettings / server.updateSettings)
    case serverGeneral
    case serverThreads
    case serverProviders
    case serverEnvironmentProfile
    case serverSkillsMcp
    case serverProjects
    case serverKeybindings
    case serverEnvironments

    var id: Self { self }

    var title: String {
        switch self {
        case .macAppearance: "Appearance"
        case .macGeneralChat: "General & Chat"
        case .serverGeneral: "General"
        case .serverThreads: "Threads"
        case .serverProviders: "Providers"
        case .serverEnvironmentProfile: "Environment Profile"
        case .serverSkillsMcp: "Skills & MCP"
        case .serverProjects: "Projects & Worktrees"
        case .serverKeybindings: "Keybindings"
        case .serverEnvironments: "Environments & Access"
        }
    }

    var icon: String {
        switch self {
        case .macAppearance: "paintbrush"
        case .macGeneralChat: "bubble.left.and.text.bubble.right"
        case .serverGeneral: "slider.horizontal.3"
        case .serverThreads: "text.bubble"
        case .serverProviders: "cpu"
        case .serverEnvironmentProfile: "person.text.rectangle"
        case .serverSkillsMcp: "puzzlepiece.extension"
        case .serverProjects: "folder.badge.gearshape"
        case .serverKeybindings: "keyboard"
        case .serverEnvironments: "network"
        }
    }

    static var macSections: [SettingsSection] { [.macAppearance, .macGeneralChat] }
    static var serverSections: [SettingsSection] {
        [.serverGeneral, .serverThreads, .serverProviders, .serverEnvironmentProfile, .serverSkillsMcp, .serverProjects, .serverKeybindings, .serverEnvironments]
    }
}

struct SettingsView: View {
    var initialSection: SettingsSection? = nil
    var showsDoneButton: Bool = false
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss
    @State private var selection: SettingsSection = .macAppearance
    @State private var prefs = MacPreferences.shared
    @State private var settingsSearchQuery = ""
    @State private var highlightedSection: SettingsSection? = nil
    @State private var highlightFlashTask: Task<Void, Never>? = nil
    @State private var showDefaultModelPopover = false
    @State private var showFallbackModelPopover = false

    // Draft text fields for server string settings (saved explicitly to avoid spamming RPC on every keystroke)
    @State private var titleInstructionsDraft = ""
    @State private var reviewGuideInstructionsDraft = ""
    @State private var worktreesDirDraft = ""
    @State private var branchPrefixDraft = ""
    @State private var branchInstructionsDraft = ""
    @State private var addProjectBaseDirDraft = ""
    @State private var didSeedServerDrafts = false

    // Interactive pane states
    private struct ProviderSheetItem: Identifiable {
        let provider: FfiProviderEntry
        let autoStartAuth: Bool
        var id: String { provider.instanceId }
    }

    @State private var expandedProviderIds: Set<String> = []
    @State private var providerActionError: String?
    @State private var showAddProviderSheet = false
    @State private var activeProviderAuthSheet: ProviderSheetItem?
    @State private var pendingDeleteProvider: FfiProviderEntry?
    @State private var pendingResetProvider: FfiProviderEntry?
    @State private var deletingProviderIds: Set<String> = []
    @State private var renamingProjectId: String?
    @State private var renamingProjectTitle = ""
    private struct PendingProjectDeletion {
        let project: FfiProjectRow
        let expectedThreadIds: [String]
        let snapshotSequence: UInt64
        let environmentId: String?
        let connectionGeneration: UUID
    }

    @State private var projectActionError: String?
    @State private var projectToDelete: PendingProjectDeletion?
    @State private var isRunningStorageCleanup = false
    @State private var storageCleanupMessage: String?
    @State private var profileToRemove: FfiServerProfile?

    // Skills & MCP live inspection state
    @State private var isLoadingSkillsMcp = false
    @State private var acpProviders: [(id: String, name: String, enabled: Bool, status: String)] = []
    @State private var discoveredSkills: [(name: String, path: String)] = []
    @State private var skillsMcpError: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var serverSettings: DecodedServerSettings {
        store.hasLoadedServerSettingsForActiveProfile ? store.decodedServerSettings : .empty
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                sidebar
                Rectangle().fill(theme.hairlineBorder).frame(width: 0.75)
                detail
            }
            if showsDoneButton {
                Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
                HStack {
                    if let profile = store.activeProfile {
                        Text("\(profile.label) · \(profile.url)")
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(theme.textTertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Spacer()
                    Button("Done") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                        .controlSize(.regular)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(theme.bgSidebar)
            }
        }
        .frame(minWidth: 780, minHeight: 560)
        .background(theme.bgApp)
        .tint(theme.accent)
        .preferredColorScheme(prefs.appearanceMode.colorScheme)
        .onAppear {
            if let initialSection {
                selection = initialSection
            }
            if let pending = store.pendingSettingsSection,
               let sec = SettingsSection(rawValue: pending) {
                selection = sec
                store.pendingSettingsSection = nil
            }
            consumePendingProviderAuthRequestIfReady()
            loadServerSettingsIfNeeded()
            seedServerDraftsIfNeeded(force: false)
        }
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("zxcz.openSettingsSection"))) { note in
            if let targetEnv = note.userInfo?["environmentId"] as? String,
               !targetEnv.isEmpty,
               let currentEnv = store.activeProfile?.environmentId,
               currentEnv != targetEnv {
                return
            }
            if let raw = note.object as? String, let sec = SettingsSection(rawValue: raw) {
                selection = sec
                store.pendingSettingsSection = nil
            }
            consumePendingProviderAuthRequestIfReady()
        }
        .onChange(of: store.providers.map(\.instanceId)) { _, _ in
            consumePendingProviderAuthRequestIfReady()
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            didSeedServerDrafts = false
            activeProviderAuthSheet = nil
            pendingDeleteProvider = nil
            pendingResetProvider = nil
            deletingProviderIds = []
            acpProviders = []
            discoveredSkills = []
            skillsMcpError = nil
            isLoadingSkillsMcp = false
            loadServerSettingsIfNeeded()
            if selection == .serverSkillsMcp {
                loadSkillsAndMcp()
            }
        }
        .onChange(of: store.isLiveConnection) { _, _ in
            loadServerSettingsIfNeeded()
        }
        .onChange(of: store.hasLoadedServerSettingsForActiveProfile) { _, loaded in
            if loaded { seedServerDraftsIfNeeded(force: true) }
        }
        .alert("Delete Project?", isPresented: Binding(
            get: { projectToDelete != nil },
            set: { if !$0 { projectToDelete = nil } }
        )) {
            Button("Cancel", role: .cancel) { projectToDelete = nil }
            Button("Delete", role: .destructive) {
                if let pending = projectToDelete {
                    projectToDelete = nil
                    Task {
                        do {
                            try await store.deleteProject(
                                projectId: pending.project.id,
                                force: true,
                                expectedThreadIds: pending.expectedThreadIds,
                                snapshotSequence: pending.snapshotSequence,
                                environmentId: pending.environmentId,
                                on: pending.connectionGeneration
                            )
                        } catch {
                            projectActionError = error.localizedDescription
                        }
                    }
                }
            }
        } message: {
            if let pending = projectToDelete {
                Text("Remove project \"\(pending.project.title)\" and its threads from zxcz Code? Files on disk will remain untouched.")
            }
        }
        .alert("Remove Saved Server?", isPresented: Binding(
            get: { profileToRemove != nil },
            set: { if !$0 { profileToRemove = nil } }
        )) {
            Button("Cancel", role: .cancel) { profileToRemove = nil }
            Button("Remove", role: .destructive) {
                if let profile = profileToRemove {
                    profileToRemove = nil
                    store.removeProfile(profile)
                }
            }
        } message: {
            if let profile = profileToRemove {
                Text("Remove \"\(profile.label)\" (\(profile.url)) and delete its Keychain credentials from this Mac?")
            }
        }
    }

    private func consumePendingProviderAuthRequestIfReady() {
        guard let targetId = store.pendingProviderAuthInstanceId, !targetId.isEmpty else { return }
        guard let provider = store.providers.first(where: { $0.instanceId == targetId }) else { return }
        let shouldOpenSheet = store.pendingProviderAuthOpenSheet
        let autoStart = store.pendingProviderAuthAutoStart
        store.pendingProviderAuthInstanceId = nil
        store.pendingProviderAuthOpenSheet = false
        store.pendingProviderAuthAutoStart = false
        selection = .serverProviders
        expandedProviderIds.insert(provider.instanceId)
        if shouldOpenSheet {
            activeProviderAuthSheet = ProviderSheetItem(provider: provider, autoStartAuth: autoStart)
        }
    }

    private func loadServerSettingsIfNeeded() {
        guard store.activeProfile != nil,
              store.isLiveConnection,
              !store.hasLoadedServerSettingsForActiveProfile,
              !store.isLoadingServerSettings else { return }
        store.loadServerSettings()
    }

    private func seedServerDraftsIfNeeded(force: Bool) {
        guard store.hasLoadedServerSettingsForActiveProfile else { return }
        guard force || !didSeedServerDrafts else { return }
        didSeedServerDrafts = true
        titleInstructionsDraft = serverSettings.string("threadTitleInstructions", fallback: "")
        reviewGuideInstructionsDraft = serverSettings.string("reviewGuideInstructions", fallback: "")
        worktreesDirDraft = serverSettings.string("worktreesDirectory", fallback: "")
        branchPrefixDraft = serverSettings.string("branchNamePrefix", fallback: "t3")
        branchInstructionsDraft = serverSettings.string("branchNameInstructions", fallback: "")
        addProjectBaseDirDraft = serverSettings.string("addProjectBaseDirectory", fallback: "")
    }

    // MARK: - Bilingual Settings Search Index (P2-3)

    private struct BilingualSettingEntry: Identifiable {
        let id: String
        let section: SettingsSection
        let title: String
        let keywords: String
    }

    private static let bilingualSearchEntries: [BilingualSettingEntry] = [
        .init(id: "theme", section: .macAppearance, title: "Theme & Accent Color", keywords: "theme dark light accent color 主题 深色 浅色 配色 强调色 外观"),
        .init(id: "fonts", section: .macAppearance, title: "Message & Code Font Size", keywords: "font size prose code line numbers 字体 字号 行号 代码"),
        .init(id: "send-key", section: .macGeneralChat, title: "Send Shortcut & Follow-Up (Steer / Queue)", keywords: "send enter return steer queue followup 发送 回车 排队 插话"),
        .init(id: "notifications", section: .macGeneralChat, title: "Notifications & Floating Approval HUD", keywords: "notification alert floating approval hud 通知 提醒 浮动 审批 弹窗"),
        .init(id: "updates", section: .macGeneralChat, title: "macOS App Updates", keywords: "update release version github 更新 版本 检查"),
        .init(id: "server-general", section: .serverGeneral, title: "Auto-Pull, Keep Awake & Workflows", keywords: "auto pull awake workflow server update 自动拉取 唤醒 工作流 服务端更新"),
        .init(id: "default-model", section: .serverThreads, title: "Default & Fallback Model", keywords: "default fallback model runtime mode streaming 默认模型 备用模型 权限 流式"),
        .init(id: "auto-settle", section: .serverThreads, title: "Auto-Settle & Snooze Rate-Limited Threads", keywords: "settle snooze rate limit prompt suggestion 自动归档 休眠 限流"),
        .init(id: "providers", section: .serverProviders, title: "Providers, Accounts & Quota Modes", keywords: "provider codex claude agy antigravity quota oauth login 账号 配额 登录 供应商"),
        .init(id: "roaming", section: .serverEnvironmentProfile, title: "Environment Profile & Roaming", keywords: "profile work personal agents.md roaming 漫游 环境 配置"),
        .init(id: "skills-mcp", section: .serverSkillsMcp, title: "Skills & MCP Servers", keywords: "skill mcp acp tools prompts resources oauth 技能 工具 服务器"),
        .init(id: "projects", section: .serverProjects, title: "Projects, Worktrees & Branch Naming", keywords: "project worktree branch storage cleanup 项目 分支 工作树 清理"),
        .init(id: "keybindings", section: .serverKeybindings, title: "Keybindings & Shortcuts", keywords: "keybinding shortcut hotkey 快捷键 键位"),
        .init(id: "environments", section: .serverEnvironments, title: "Environments, Servers & Access", keywords: "environment server pair token peer link 远程 服务器 配对"),
    ]

    private var filteredBilingualEntries: [BilingualSettingEntry] {
        let q = settingsSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        return Self.bilingualSearchEntries.compactMap { entry -> (BilingualSettingEntry, Double)? in
            guard let score = PaletteFuzzyMatcher.score(query: q, candidate: entry.title, secondary: "\(entry.section.title) \(entry.keywords)") else {
                return nil
            }
            return (entry, score)
        }
        .sorted { $0.1 > $1.1 }
        .map(\.0)
    }

    private func jumpToSettingsSection(_ target: SettingsSection) {
        selection = target
        if SettingsSection.serverSections.contains(target) {
            loadServerSettingsIfNeeded()
        }
        highlightFlashTask?.cancel()
        withAnimation(.easeOut(duration: 0.14)) {
            highlightedSection = target
        }
        highlightFlashTask = Task {
            try? await Task.sleep(for: .milliseconds(1100))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.28)) {
                if highlightedSection == target {
                    highlightedSection = nil
                }
            }
        }
    }

    // MARK: - Sidebar

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.tertiary)
                TextField("Search settings / 搜索设置…", text: $settingsSearchQuery)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                if !settingsSearchQuery.isEmpty {
                    Button {
                        settingsSearchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(theme.bgApp.opacity(0.85), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.hairlineBorder, lineWidth: 0.75))

            if !settingsSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let matches = filteredBilingualEntries
                if matches.isEmpty {
                    Text("No matching settings")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 8)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(matches) { hit in
                                Button {
                                    jumpToSettingsSection(hit.section)
                                } label: {
                                    VStack(alignment: .leading, spacing: 1.5) {
                                        Text(hit.title)
                                            .font(.system(size: 11.5, weight: .medium))
                                            .foregroundStyle(theme.textPrimary)
                                            .lineLimit(1)
                                        Text(hit.section.title)
                                            .font(.system(size: 10))
                                            .foregroundStyle(theme.textSecondary)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .interactiveRowBackground(isSelected: selection == hit.section, cornerRadius: AppRadius.sm)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            } else {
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
        .frame(width: 224)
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
                    .font(.system(size: 12, weight: active ? .semibold : .regular))
                    .foregroundStyle(active ? theme.accentText : theme.textSecondary)
                    .frame(width: 16)
                Text(item.title)
                    .font(active ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                    .foregroundStyle(active ? theme.textPrimary : theme.textSecondary)
                Spacer()
                if item == .serverProviders {
                    let reauthCount = store.providersRequiringReauth.count
                    if reauthCount > 0 {
                        Text("\(reauthCount)")
                            .font(.system(size: 10, weight: .semibold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1)
                            .background(theme.statusDanger, in: Capsule())
                            .help("\(reauthCount) provider\(reauthCount == 1 ? "" : "s") require re-authentication")
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6.5)
            .interactiveRowBackground(isSelected: active, cornerRadius: AppRadius.md)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Detail Container

    @ViewBuilder
    private var detail: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let err = store.serverSettingsError, SettingsSection.serverSections.contains(selection) {
                    HStack(spacing: AppSpacing.sm) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(theme.statusWarning)
                        Text(err)
                            .font(AppTypography.caption)
                            .foregroundStyle(theme.statusWarningText)
                            .lineLimit(2)
                        Spacer()
                        Button("Retry") { store.loadServerSettings() }
                            .controlSize(.small)
                    }
                    .padding(10)
                    .background(theme.statusWarning.opacity(0.11), in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                            .strokeBorder(theme.statusWarning.opacity(0.24), lineWidth: 0.75)
                    )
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
                case .macGeneralChat:
                    macGeneralChatPane
                case .serverGeneral:
                    serverGeneralPane
                case .serverThreads:
                    serverThreadsPane
                case .serverProviders:
                    serverProvidersPane
                case .serverEnvironmentProfile:
                    ProfileRoamingPane()
                case .serverSkillsMcp:
                    serverSkillsMcpPane
                case .serverProjects:
                    serverProjectsPane
                case .serverKeybindings:
                    KeybindingsPane()
                case .serverEnvironments:
                    serverEnvironmentsPane
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(
                RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                    .strokeBorder(highlightedSection == selection ? theme.accent.opacity(0.65) : Color.clear, lineWidth: 1.5)
                    .padding(14)
                    .allowsHitTesting(false)
            )
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - 1. macOS Appearance

    private var macAppearancePane: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionHeader("Appearance", subtitle: "Local macOS client themes, external theme imports, accent colors, and typography.")

            settingsCard {
                settingsRow("Mode") {
                    Picker("Mode", selection: $prefs.appearanceMode) {
                        ForEach(MacAppearanceMode.allCases) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 210)
                }

                Divider().opacity(0.5)

                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Accent Color")
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(theme.textPrimary)
                            Text(prefs.accentSubtitle)
                                .font(.system(size: 11))
                                .foregroundStyle(theme.textSecondary)
                        }
                        Spacer(minLength: 8)
                        let themeDefaultColor = prefs.activeTheme.palette(isDark: colorScheme == .dark).accent.swiftUIColor
                        Button {
                            prefs.useThemeDefaultAccent = true
                            prefs.useCustomAccentColor = false
                        } label: {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(themeDefaultColor)
                                    .frame(width: 10, height: 10)
                                Text("Theme")
                                    .font(.system(size: 11, weight: .medium))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(
                                prefs.useThemeDefaultAccent ? theme.accentSoft : theme.bgSubtle,
                                in: Capsule()
                            )
                            .overlay(
                                Capsule().strokeBorder(
                                    prefs.useThemeDefaultAccent ? theme.accent : theme.subtleBorder,
                                    lineWidth: prefs.useThemeDefaultAccent ? 1.2 : 0.7
                                )
                            )
                        }
                        .buttonStyle(.plain)
                        .fixedSize()
                        .help("Use the selected theme's signature accent color")

                        HStack(spacing: 5) {
                            Text("Custom")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle((!prefs.useThemeDefaultAccent && prefs.useCustomAccentColor) ? theme.textPrimary : theme.textSecondary)
                                .lineLimit(1)
                            ColorPicker(
                                "",
                                selection: Binding(
                                    get: { prefs.customAccentSwiftUIColor },
                                    set: { prefs.setCustomAccent(color: $0) }
                                ),
                                supportsOpacity: false
                            )
                            .labelsHidden()
                            .fixedSize()
                        }
                        .help("Pick any custom accent color (auto contrast-safe)")
                    }

                    HStack(spacing: 12) {
                        ForEach(MacAccentPreset.allCases) { preset in
                            let c = preset.color(for: colorScheme)
                            let selected = !prefs.useThemeDefaultAccent && !prefs.useCustomAccentColor && prefs.accentPreset == preset
                            Button {
                                prefs.useThemeDefaultAccent = false
                                prefs.useCustomAccentColor = false
                                prefs.accentPreset = preset
                            } label: {
                                Circle()
                                    .fill(c)
                                    .frame(width: 19, height: 19)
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
                        Spacer(minLength: 0)
                    }
                    .padding(.top, 2)
                }
                .padding(.vertical, 4)
            }

            ThemeGallerySection(prefs: prefs)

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

    // MARK: - 2. macOS General, Chat & Notifications (#277)

    private var macGeneralChatPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionHeader("General, Chat & Notifications", subtitle: "Shortcuts, transcript display, confirmations, and desktop alerts on this Mac.")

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

                settingsRow("Follow-Up Behavior", subtitle: "When sending while a turn is running.") {
                    Picker("", selection: $prefs.followUpBehavior) {
                        ForEach(MacFollowUpBehavior.allCases) { item in
                            Text(item.label).tag(item)
                        }
                    }
                    .labelsHidden()
                    .frame(width: 165)
                }

                Divider().opacity(0.5)

                settingsRow("Tool Calls in Chat", subtitle: "How tool invocations appear in the conversation transcript.") {
                    Picker("", selection: $prefs.toolCallVisibility) {
                        ForEach(MacToolCallVisibility.allCases) { item in
                            Text(item.label).tag(item)
                        }
                    }
                    .labelsHidden()
                    .frame(width: 140)
                }

                Divider().opacity(0.5)

                settingsRow("Timestamp Format") {
                    Picker("", selection: $prefs.timestampFormat) {
                        ForEach(MacTimestampFormat.allCases) { item in
                            Text(item.label).tag(item)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 210)
                }

                Divider().opacity(0.5)

                settingsRow("Expand Thinking by Default", subtitle: "Keep completed Thinking blocks expanded instead of collapsed.") {
                    Toggle("", isOn: $prefs.expandThinkingByDefault)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }

                Divider().opacity(0.5)

                settingsRow("Show Settled Threads in Sidebar", subtitle: "Include settled conversations in the sidebar list.") {
                    Toggle("", isOn: Binding(
                        get: { store.showSettledThreads },
                        set: { store.showSettledThreads = $0 }
                    ))
                    .labelsHidden()
                    .toggleStyle(.switch)
                }
            }

            sectionHeader("macOS App Updates", subtitle: "Automatic updates from GitHub Releases (SHA-256 verified).")

            settingsCard {
                let updater = AppUpdater.shared
                settingsRow(
                    "Current Version",
                    subtitle: updater.availableRelease.map { "Update available: \($0.displayVersion)" } ?? updater.currentDisplayVersion
                ) {
                    HStack(spacing: 8) {
                        if let release = updater.availableRelease {
                            Button("Update to \(release.displayVersion)") {
                                updater.showUpdateSheet = true
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                        Button(updater.phase == .checking ? "Checking…" : "Check Now") {
                            updater.checkForUpdates(interactive: true)
                        }
                        .controlSize(.small)
                        .disabled(updater.phase == .checking)
                    }
                }

                Divider().opacity(0.5)

                settingsRow("Check for Updates Automatically", subtitle: "Silently check GitHub Releases every 6 hours on launch.") {
                    Toggle("", isOn: $prefs.autoCheckAppUpdates)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }

                Divider().opacity(0.5)

                settingsRow("GitHub Release Repository", subtitle: "owner/repo hosting macos-v* releases.") {
                    TextField("pudding240611/zxcz-code", text: $prefs.updateGitHubRepo)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12, design: .monospaced))
                        .frame(width: 220)
                }
            }

            settingsCard {
                settingsRow("Desktop Notifications", subtitle: "Alert on approvals, input requests, and finished background runs.") {
                    HStack(spacing: 10) {
                        Button("Send Test") {
                            AttentionNotifier.shared.sendTestNotification()
                        }
                        .controlSize(.small)
                        .disabled(!prefs.enableDesktopNotifications)
                        Toggle("", isOn: $prefs.enableDesktopNotifications)
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }
                }

                Divider().opacity(0.5)

                settingsRow(
                    "Floating Approval HUD",
                    subtitle: "Show a Space-spanning floating panel when an agent needs approval while you are in another app or thread."
                ) {
                    Toggle("", isOn: Binding(
                        get: { prefs.enableFloatingApprovalHud },
                        set: { enabled in
                            prefs.enableFloatingApprovalHud = enabled
                            FloatingApprovalHUDController.shared.sync(store: store)
                        }
                    ))
                    .labelsHidden()
                    .toggleStyle(.switch)
                }

                Divider().opacity(0.5)

                settingsRow("Hide Notification Content", subtitle: "Mask thread titles in macOS notification banners.") {
                    Toggle("", isOn: $prefs.hideNotificationContent)
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .disabled(!prefs.enableDesktopNotifications)
                }
            }

            settingsCard {
                settingsRow("Confirm Before Archiving Threads") {
                    Toggle("", isOn: $prefs.confirmThreadArchive)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }

                Divider().opacity(0.5)

                settingsRow("Confirm Before Deleting Threads") {
                    Toggle("", isOn: $prefs.confirmThreadDelete)
                        .labelsHidden()
                        .toggleStyle(.switch)
                }
            }
        }
    }

    // MARK: - 3. Server General

    private var serverGeneralPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                sectionHeader("Server General", subtitle: "Synced directly with the paired server (same as Web Settings).")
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
                settingsCard {
                    settingsRow("Default Auto-Pull", subtitle: "Automatically pull remote changes on project checkout.") {
                        Toggle("", isOn: serverBoolBinding("defaultAutoPull", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Durable Workflows (Beta)", subtitle: "Enable automated workflow runs from the server workflows directory.") {
                        Toggle("", isOn: serverBoolBinding("workflowsEnabled", fallback: false))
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

    // MARK: - 4. Server Threads (#272)

    private var allModelChoices: [(key: String, label: String, instanceId: String, model: String)] {
        var result: [(String, String, String, String)] = []
        for p in store.providers where p.enabled {
            for m in p.models {
                let key = "\(p.instanceId)::\(m.slug)"
                let label = "\(p.displayName) · \(m.name)"
                result.append((key, label, p.instanceId, m.slug))
            }
        }
        return result
    }

    private func modelSelectionBinding(_ settingKey: String) -> Binding<String> {
        Binding(
            get: {
                if let inst = serverSettings.nestedString(settingKey, key: "instanceId"),
                   let model = serverSettings.nestedString(settingKey, key: "model"),
                   !inst.isEmpty, !model.isEmpty {
                    return "\(inst)::\(model)"
                }
                return ""
            },
            set: { newVal in
                guard store.canEditServerSettings else { return }
                if newVal.isEmpty {
                    store.updateServerSettings(patch: [settingKey: NSNull()])
                } else {
                    let parts = newVal.components(separatedBy: "::")
                    if parts.count == 2 {
                        store.updateServerSettings(patch: [
                            settingKey: ["instanceId": parts[0], "model": parts[1]]
                        ])
                    }
                }
            }
        )
    }

    private var serverThreadsPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                sectionHeader("Threads", subtitle: "Default models, runtime permissions, streaming, auto-settle, and orchestration.")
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
                settingsCard {
                    let enabledProviders = store.providers.filter { $0.enabled && !$0.models.isEmpty }
                    let defaultBinding = modelSelectionBinding("defaultModelSelection")
                    let defaultLabel = allModelChoices.first(where: { $0.key == defaultBinding.wrappedValue })?.label ?? "Server Default"
                    let defaultParts = defaultBinding.wrappedValue.components(separatedBy: "::")

                    settingsRow("Default Model", subtitle: "Used for newly created threads when not explicitly overridden.") {
                        Button {
                            showDefaultModelPopover.toggle()
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "cpu")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(theme.textSecondary)
                                Text(defaultLabel)
                                    .font(.system(size: 12, weight: .medium))
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(theme.textTertiary)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .frame(width: 240)
                            .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .popover(isPresented: $showDefaultModelPopover, arrowEdge: .bottom) {
                            TwoColumnModelPickerPopover(
                                providers: enabledProviders,
                                currentProviderInstanceId: defaultParts.count == 2 ? defaultParts[0] : nil,
                                currentModelLabel: defaultParts.count == 2 ? defaultParts[1] : nil,
                                quotaAccounts: store.quotaAccounts,
                                allProviderInstanceIds: Set(store.providers.map(\.instanceId)),
                                clearSelectionLabel: "Server Default",
                                onClearSelection: {
                                    defaultBinding.wrappedValue = ""
                                    showDefaultModelPopover = false
                                },
                                onRefreshProviders: { store.refreshServerProviders() },
                                onRefreshUsageLimits: { store.refreshUsageLimits(force: false) },
                                onSelect: { provider, model in
                                    defaultBinding.wrappedValue = "\(provider.instanceId)::\(model.slug)"
                                    showDefaultModelPopover = false
                                }
                            )
                        }
                    }

                    Divider().opacity(0.5)

                    let fallbackBinding = modelSelectionBinding("fallbackModelSelection")
                    let fallbackLabel = allModelChoices.first(where: { $0.key == fallbackBinding.wrappedValue })?.label ?? "None"
                    let fallbackParts = fallbackBinding.wrappedValue.components(separatedBy: "::")

                    settingsRow("Fallback Model", subtitle: "Used automatically when the primary model is unavailable.") {
                        Button {
                            showFallbackModelPopover.toggle()
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(theme.textSecondary)
                                Text(fallbackLabel)
                                    .font(.system(size: 12, weight: .medium))
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(theme.textTertiary)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .frame(width: 240)
                            .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .popover(isPresented: $showFallbackModelPopover, arrowEdge: .bottom) {
                            TwoColumnModelPickerPopover(
                                providers: enabledProviders,
                                currentProviderInstanceId: fallbackParts.count == 2 ? fallbackParts[0] : nil,
                                currentModelLabel: fallbackParts.count == 2 ? fallbackParts[1] : nil,
                                quotaAccounts: store.quotaAccounts,
                                allProviderInstanceIds: Set(store.providers.map(\.instanceId)),
                                clearSelectionLabel: "None",
                                onClearSelection: {
                                    fallbackBinding.wrappedValue = ""
                                    showFallbackModelPopover = false
                                },
                                onRefreshProviders: { store.refreshServerProviders() },
                                onRefreshUsageLimits: { store.refreshUsageLimits(force: false) },
                                onSelect: { provider, model in
                                    fallbackBinding.wrappedValue = "\(provider.instanceId)::\(model.slug)"
                                    showFallbackModelPopover = false
                                }
                            )
                        }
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
                        .frame(width: 170)
                    }

                    Divider().opacity(0.5)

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
                }
                .disabled(!store.canEditServerSettings)

                settingsCard {
                    settingsRow("Auto-Settle Inactive Threads", subtitle: "Move idle threads to Settled after N days (0 = disabled).") {
                        let days = serverSettings.int("sidebarAutoSettleAfterDays") ?? 0
                        Stepper(value: Binding(
                            get: { days },
                            set: { val in
                                guard store.canEditServerSettings else { return }
                                if val <= 0 {
                                    store.updateServerSettings(patch: ["sidebarAutoSettleAfterDays": NSNull()])
                                } else {
                                    store.updateServerSettings(patch: ["sidebarAutoSettleAfterDays": val])
                                }
                            }
                        ), in: 0...90) {
                            Text(days > 0 ? "\(days) days" : "Off")
                                .font(.system(size: 12).monospacedDigit())
                                .frame(width: 60, alignment: .trailing)
                        }
                    }

                    Divider().opacity(0.5)

                    settingsRow("Auto-Settle on PR Merge", subtitle: "Automatically settle threads when their linked PR merges.") {
                        Toggle("", isOn: serverBoolBinding("sidebarAutoSettleOnMerge", fallback: true))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }

                    Divider().opacity(0.5)

                    settingsRow("Keep Open PR Threads Active", subtitle: "Skip auto-settling threads that have an open pull request.") {
                        Toggle("", isOn: serverBoolBinding("sidebarAutoSettleKeepPullRequests", fallback: false))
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

                    settingsRow("Prompt Suggestions (Beta)", subtitle: "Predict follow-up prompts after completed turns.") {
                        Toggle("", isOn: serverBoolBinding("promptSuggestionsEnabled", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }
                }
                .disabled(!store.canEditServerSettings)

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

                    Divider().opacity(0.5)

                    settingsRow("PR Review Guides", subtitle: "Generate structured review guides for pull requests.") {
                        Toggle("", isOn: serverBoolBinding("reviewGuidesEnabled", fallback: false))
                            .labelsHidden()
                            .toggleStyle(.switch)
                    }
                }
                .disabled(!store.canEditServerSettings)

                settingsCard {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Thread Title Instructions")
                            .font(.system(size: 13, weight: .medium))
                        Text("Custom guidance for auto-generated thread titles.")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                        HStack(spacing: 8) {
                            TextField("e.g. Keep titles concise and in Chinese…", text: $titleInstructionsDraft)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12))
                            Button("Save") {
                                store.updateServerSettings(patch: ["threadTitleInstructions": titleInstructionsDraft])
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }

                    Divider().opacity(0.5)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Review Guide Instructions")
                            .font(.system(size: 13, weight: .medium))
                        HStack(spacing: 8) {
                            TextField("Optional focus areas for audit / review guides…", text: $reviewGuideInstructionsDraft)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12))
                            Button("Save") {
                                store.updateServerSettings(patch: ["reviewGuideInstructions": reviewGuideInstructionsDraft])
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                }
                .disabled(!store.canEditServerSettings)
            }
        }
    }

    // MARK: - 5. Server Providers (#273, #274)

    private var serverProvidersPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 8) {
                sectionHeader("Providers", subtitle: "AI CLI instances, health status, sign-in, models, and quota sources on the paired server.")
                Spacer()
                Button {
                    showAddProviderSheet = true
                } label: {
                    Label("Add Provider", systemImage: "plus")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!store.canManageServerProviders || store.activeProfile == nil)
                Button {
                    store.refreshServerProviders()
                } label: {
                    Label(store.isRefreshingProviders ? "Refreshing…" : "Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(store.isRefreshingProviders || store.activeProfile == nil)
            }

            if let providerActionError {
                Text(providerActionError)
                    .font(.caption)
                    .foregroundStyle(theme.statusWarningText)
                    .textSelection(.enabled)
            }

            let reauthProviders = store.providersRequiringReauth
            if !reauthProviders.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.statusDanger)
                            .padding(.top, 1)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(
                                reauthProviders.count == 1
                                    ? "\(reauthProviders[0].displayName) authentication expired"
                                    : "\(reauthProviders.count) providers require re-authentication"
                            )
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(theme.statusDangerText)
                            Text(
                                reauthProviders.count == 1
                                    ? (reauthProviders[0].reauthDetailMessage ?? "Session expired or revoked. Sign in again to restore access.")
                                    : reauthProviders.map(\.displayName).joined(separator: ", ")
                            )
                            .font(.system(size: 11.5))
                            .foregroundStyle(theme.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 8)
                        if reauthProviders.count == 1,
                           let target = reauthProviders.first,
                           target.canAuthenticate {
                            Button("Re-authenticate") {
                                activeProviderAuthSheet = ProviderSheetItem(provider: target, autoStartAuth: true)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(theme.statusDanger)
                            .controlSize(.small)
                            .disabled(!store.canOperateServerProviders)
                        }
                    }
                }
                .padding(11)
                .background(theme.statusDanger.opacity(0.11), in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                        .strokeBorder(theme.statusDanger.opacity(0.32), lineWidth: 0.75)
                )
            }

            if store.providers.isEmpty {
                serverOfflineNotice
            } else {
                let explicitIds = explicitProviderInstanceIds
                let visibleProviders = store.providers.filter { provider in
                    ProviderSettingsVisibility.shouldDisplayInSettings(
                        instanceId: provider.instanceId,
                        driver: provider.driver,
                        isDefault: provider.isDefault,
                        enabled: provider.enabled,
                        explicitInstanceIds: explicitIds
                    )
                }
                if visibleProviders.isEmpty {
                    settingsCard {
                        Text("No configured providers yet. Click Add Provider to add one.")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                } else {
                    settingsCard {
                        ForEach(Array(visibleProviders.enumerated()), id: \.element.instanceId) { idx, provider in
                            if idx > 0 { Divider().opacity(0.5) }
                            let isExpanded = expandedProviderIds.contains(provider.instanceId)
                            let isDeleting = deletingProviderIds.contains(provider.instanceId)
                            let isDefaultDirty = provider.isDefault && explicitIds.contains(provider.instanceId)
                            let summary = provider.authStatusSummary
                            let supportsSetup = provider.canAuthenticate || provider.canInstall || provider.canLogout
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(providerStatusColor(provider))
                                    .frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(provider.displayName)
                                            .font(.system(size: 13, weight: .semibold))
                                        Text(providerStatusBadgeTitle(summary: summary))
                                            .font(.system(size: 10, weight: .medium))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1.5)
                                            .background(providerStatusColor(provider).opacity(0.14), in: Capsule())
                                            .foregroundStyle(providerStatusTextColor(provider))
                                        if !provider.installed {
                                            Text("Not installed")
                                                .font(.system(size: 10, weight: .medium))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1.5)
                                                .background(theme.statusWarning.opacity(0.14), in: Capsule())
                                                .foregroundStyle(theme.statusWarningText)
                                        }
                                        if let email = provider.authEmail, !email.isEmpty {
                                            Text(email)
                                                .font(.system(size: 10.5))
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                        }
                                    }
                                    if summary.reauthRequired || summary.statusKind == .error || summary.statusKind == .warning,
                                       let detail = summary.detail,
                                       !detail.isEmpty {
                                        Text(detail)
                                            .font(.system(size: 11))
                                            .foregroundStyle(summary.reauthRequired ? theme.statusDangerText : theme.textSecondary)
                                            .lineLimit(2)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    Text("\(provider.driver) · \(provider.instanceId)\(provider.version.map { " · v\($0)" } ?? "") · \(provider.models.count) models")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(.tertiary)
                                }
                                Spacer()

                                if supportsSetup {
                                    let canInspectReadOnlyInstall = store.isLiveConnection && provider.canInstall
                                    if store.canOperateServerProviders && summary.reauthRequired && provider.canAuthenticate {
                                        Button {
                                            activeProviderAuthSheet = ProviderSheetItem(provider: provider, autoStartAuth: true)
                                        } label: {
                                            Text(providerSetupButtonTitle(provider))
                                                .font(.system(size: 11, weight: .semibold))
                                        }
                                        .buttonStyle(.borderedProminent)
                                        .tint(theme.statusDanger)
                                        .controlSize(.mini)
                                        .disabled(isDeleting)
                                    } else {
                                        Button {
                                            activeProviderAuthSheet = ProviderSheetItem(provider: provider, autoStartAuth: false)
                                        } label: {
                                            Text(store.canOperateServerProviders ? providerSetupButtonTitle(provider) : "Install Status")
                                                .font(.system(size: 11, weight: .medium))
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.mini)
                                        .disabled((!store.canOperateServerProviders && !canInspectReadOnlyInstall) || isDeleting)
                                    }
                                }

                                if !provider.isDefault && store.canManageServerProviders {
                                    Button {
                                        pendingDeleteProvider = provider
                                    } label: {
                                        if isDeleting {
                                            ProgressView().controlSize(.mini)
                                        } else {
                                            Image(systemName: "trash")
                                                .font(.system(size: 11.5))
                                                .foregroundStyle(.red.opacity(0.85))
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .help("Delete provider instance")
                                    .disabled(isDeleting)
                                }

                                Toggle("", isOn: Binding(
                                    get: { provider.enabled },
                                    set: { newEnabled in
                                        toggleProviderEnabled(provider: provider, enabled: newEnabled)
                                    }
                                ))
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .disabled(!store.canManageServerProviders || isDeleting)

                                Button {
                                    if isExpanded {
                                        expandedProviderIds.remove(provider.instanceId)
                                    } else {
                                        expandedProviderIds.insert(provider.instanceId)
                                    }
                                } label: {
                                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.vertical, 3)

                            if isExpanded {
                                VStack(alignment: .leading, spacing: 8) {
                                    if supportsUsageHistory(for: provider.driver) {
                                        HStack(spacing: 10) {
                                            VStack(alignment: .leading, spacing: 1) {
                                                Text("Usage History")
                                                    .font(.system(size: 11.5, weight: .medium))
                                                Text("Scan local transcripts on the server for tokens, cost, and cache savings.")
                                                    .font(.system(size: 10.5))
                                                    .foregroundStyle(.secondary)
                                            }
                                            Spacer()
                                            Toggle(
                                                "Usage History",
                                                isOn: Binding(
                                                    get: { resolvedUsageAccessAllowed(for: provider) },
                                                    set: { allow in
                                                        updateProviderUsagePolicy(
                                                            provider: provider,
                                                            usageAccess: allow ? "allow" : "deny",
                                                            quotaMode: nil
                                                        )
                                                    }
                                                )
                                            )
                                            .labelsHidden()
                                            .toggleStyle(.switch)
                                            .controlSize(.small)
                                            .disabled(!store.canManageServerProviders)
                                        }
                                        .padding(.leading, 18)
                                        .padding(.vertical, 2)
                                    }

                                    let quotaModes = supportedQuotaModes(for: provider.driver)
                                    if quotaModes.count >= 2 {
                                        HStack(spacing: 10) {
                                            VStack(alignment: .leading, spacing: 1) {
                                                Text("Quota Mode")
                                                    .font(.system(size: 11.5, weight: .medium))
                                                if provider.driver == "antigravity" {
                                                    Text("Enable Official CLI (`agy usage`) to display Google account 5h & weekly limits.")
                                                        .font(.system(size: 10.5))
                                                        .foregroundStyle(.secondary)
                                                }
                                            }
                                            Spacer()
                                            Picker(
                                                "Quota Mode",
                                                selection: Binding(
                                                    get: { resolvedQuotaMode(for: provider) },
                                                    set: { newMode in
                                                        updateProviderUsagePolicy(
                                                            provider: provider,
                                                            usageAccess: nil,
                                                            quotaMode: newMode
                                                        )
                                                    }
                                                )
                                            ) {
                                                ForEach(quotaModes, id: \.self) { mode in
                                                    Text(quotaModeDisplayLabel(mode, driver: provider.driver)).tag(mode)
                                                }
                                            }
                                            .labelsHidden()
                                            .pickerStyle(.menu)
                                            .frame(width: 190)
                                            .disabled(!store.canManageServerProviders)
                                        }
                                        .padding(.leading, 18)
                                        .padding(.vertical, 2)
                                    }

                                    VStack(alignment: .leading, spacing: 4) {
                                        ForEach(provider.models, id: \.slug) { model in
                                            HStack(spacing: 6) {
                                                Text(model.name)
                                                    .font(.system(size: 11.5, weight: .medium))
                                                Text(model.slug)
                                                    .font(.system(size: 10.5, design: .monospaced))
                                                    .foregroundStyle(.tertiary)
                                                Spacer()
                                            }
                                            .padding(.leading, 18)
                                        }
                                    }

                                    let canInspectReadOnlyInstall = store.isLiveConnection && provider.canInstall
                                    if ((store.canOperateServerProviders && supportsSetup) || canInspectReadOnlyInstall)
                                        || (store.canManageServerProviders && (!provider.isDefault || isDefaultDirty)) {
                                        HStack(spacing: 8) {
                                            if (supportsSetup && store.canOperateServerProviders) || canInspectReadOnlyInstall {
                                                Button {
                                                    activeProviderAuthSheet = ProviderSheetItem(
                                                        provider: provider,
                                                        autoStartAuth: store.canOperateServerProviders && summary.reauthRequired
                                                    )
                                                } label: {
                                                    Label(
                                                        !store.canOperateServerProviders
                                                            ? "View Install Status…"
                                                            : (summary.reauthRequired ? "Re-authenticate…" : "Install & Sign-In…"),
                                                        systemImage: store.canOperateServerProviders ? "person.badge.key" : "arrow.down.circle"
                                                    )
                                                }
                                                .buttonStyle(.bordered)
                                                .controlSize(.small)
                                            }
                                            Spacer()
                                            if store.canManageServerProviders && isDefaultDirty {
                                                Button("Reset to Defaults") {
                                                    pendingResetProvider = provider
                                                }
                                                .buttonStyle(.bordered)
                                                .controlSize(.small)
                                                .disabled(isDeleting)
                                            } else if store.canManageServerProviders && !provider.isDefault {
                                                Button(role: .destructive) {
                                                    pendingDeleteProvider = provider
                                                } label: {
                                                    Label("Delete Provider", systemImage: "trash")
                                                }
                                                .buttonStyle(.bordered)
                                                .controlSize(.small)
                                                .disabled(isDeleting)
                                            }
                                        }
                                        .padding(.leading, 18)
                                        .padding(.top, 4)
                                    }
                                }
                                .padding(.bottom, 4)
                            }
                            }
                        }
                    }
                }

                if !store.quotaAccounts.isEmpty {
                    settingsCard {
                        Text("Quota Sources")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                        ForEach(Array(store.quotaAccounts.enumerated()), id: \.offset) { idx, account in
                            if idx > 0 { Divider().opacity(0.5) }
                            QuotaAccountRingsView(account: account, compact: true)
                                .padding(.vertical, 2)
                        }
                    }
                }
            }
        }
        .sheet(isPresented: $showAddProviderSheet) {
            AddProviderInstanceSheet()
                .environment(store)
        }
        .sheet(item: $activeProviderAuthSheet) { item in
            ProviderAuthSheet(provider: item.provider, autoStartAuth: item.autoStartAuth)
                .environment(store)
        }
        .alert(
            "Delete Provider \"\(pendingDeleteProvider?.displayName ?? "")\"?",
            isPresented: Binding(
                get: { pendingDeleteProvider != nil },
                set: { if !$0 { pendingDeleteProvider = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) { pendingDeleteProvider = nil }
            Button("Delete", role: .destructive) {
                if let target = pendingDeleteProvider {
                    pendingDeleteProvider = nil
                    removeProviderInstance(target)
                }
            }
        } message: {
            if let target = pendingDeleteProvider {
                Text("Remove custom provider instance '\(target.instanceId)' and its stored settings from the paired server?")
            }
        }
        .alert(
            "Reset \"\(pendingResetProvider?.displayName ?? "")\" to Defaults?",
            isPresented: Binding(
                get: { pendingResetProvider != nil },
                set: { if !$0 { pendingResetProvider = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) { pendingResetProvider = nil }
            Button("Reset", role: .destructive) {
                if let target = pendingResetProvider {
                    pendingResetProvider = nil
                    removeProviderInstance(target)
                }
            }
        } message: {
            if let target = pendingResetProvider {
                Text("Clear custom settings overrides for the built-in '\(target.instanceId)' provider on the paired server?")
            }
        }
    }

    private func providerSetupButtonTitle(_ provider: FfiProviderEntry) -> String {
        provider.authStatusSummary.actionTitle ?? "Setup"
    }

    private var explicitProviderInstanceIds: Set<String> {
        ProviderSettingsVisibility.explicitInstanceIds(
            fromServerSettingsJson: store.hasLoadedServerSettingsForActiveProfile ? store.serverSettingsJson : nil
        )
    }

    private func removeProviderInstance(_ provider: FfiProviderEntry) {
        guard store.canManageServerProviders else { return }
        providerActionError = nil
        let targetEnv = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        let instanceId = provider.instanceId
        deletingProviderIds.insert(instanceId)
        let payload = ProviderInstanceSlug.buildRemoveMutationPayload(instanceId: instanceId)
        let mutationObj = payload["providerInstanceMutation"] ?? [:]
        guard let mutationData = try? JSONSerialization.data(withJSONObject: mutationObj),
              let mutationJson = String(data: mutationData, encoding: .utf8) else {
            deletingProviderIds.remove(instanceId)
            return
        }
        Task {
            do {
                try await store.runTypedCore(environmentId: targetEnv, on: gen) { core, env in
                    try core.mutateProviderInstanceSettings(environmentId: env, mutationJson: mutationJson)
                }
                guard store.connectionGeneration == gen, store.activeProfile?.environmentId == targetEnv else { return }
                deletingProviderIds.remove(instanceId)
                expandedProviderIds.remove(instanceId)
                store.loadServerSettings()
                store.refreshServerProviders()
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv,
                      !(error is CancellationError) else { return }
                deletingProviderIds.remove(instanceId)
                providerActionError = ClientStore.friendlyError(error)
            }
        }
    }

    private func providerStatusColor(_ provider: FfiProviderEntry) -> Color {
        switch provider.authStatusKind {
        case .disabled, .neutral: return .secondary
        case .ready: return theme.doneGreen
        case .warning: return theme.statusWarning
        case .error: return theme.statusDanger
        }
    }

    private func providerStatusBadgeTitle(summary: ProviderAuthSummary) -> String {
        if summary.reauthRequired { return "Re-auth required" }
        switch summary.statusKind {
        case .disabled: return "Disabled"
        case .neutral: return "Sign-in unchecked"
        case .ready: return "Ready"
        case .warning: return "Needs attention"
        case .error: return "Unavailable"
        }
    }

    private func providerStatusTextColor(_ provider: FfiProviderEntry) -> Color {
        switch provider.authStatusKind {
        case .disabled, .neutral: return theme.textSecondary
        case .ready: return theme.statusSuccessText
        case .warning: return theme.statusWarningText
        case .error: return theme.statusDangerText
        }
    }

    private func supportedQuotaModes(for driver: String) -> [String] {
        switch driver {
        case "antigravity":
            return ["off", "provider_reported", "local_estimate"]
        case "codex", "claudeAgent":
            return ["off", "provider_reported", "linked_source"]
        case "cursor", "grok", "muse", "opencode":
            return ["off", "provider_reported"]
        default:
            return ["off"]
        }
    }

    private func quotaModeDisplayLabel(_ mode: String, driver: String) -> String {
        switch mode {
        case "off": return "Off"
        case "provider_reported":
            return driver == "antigravity" ? "Official CLI (agy usage)" : "Provider Reported"
        case "local_estimate": return "Local Estimate"
        case "linked_source": return "Linked Source (CPA)"
        default: return mode
        }
    }

    private func resolvedQuotaMode(for provider: FfiProviderEntry) -> String {
        let supported = supportedQuotaModes(for: provider.driver)
        if let rawJson = store.serverSettingsJson,
           let data = rawJson.data(using: .utf8),
           let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let instances = root["providerInstances"] as? [String: Any],
           let inst = instances[provider.instanceId] as? [String: Any]
        {
            if let mode = inst["quotaMode"] as? String {
                return supported.contains(mode) ? mode : "off"
            }
            if (provider.driver == "codex" || provider.driver == "claudeAgent"),
               let endpoint = inst["linkedUsageSourceEndpoint"] as? String,
               !endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
                return "linked_source"
            }
        }
        if provider.driver == "antigravity" {
            return "off"
        }
        return supported.contains("provider_reported") ? "provider_reported" : "off"
    }

    private func supportsUsageHistory(for driver: String) -> Bool {
        ["antigravity", "claudeAgent", "codex", "cursor", "grok", "muse", "opencode", "pi"].contains(driver)
    }

    private func resolvedUsageAccessAllowed(for provider: FfiProviderEntry) -> Bool {
        guard let rawJson = store.serverSettingsJson,
              let data = rawJson.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let instances = root["providerInstances"] as? [String: Any],
              let inst = instances[provider.instanceId] as? [String: Any],
              let access = inst["usageAccess"] as? String
        else {
            return false
        }
        return access == "allow"
    }

    private func updateProviderUsagePolicy(
        provider: FfiProviderEntry,
        usageAccess: String?,
        quotaMode: String?
    ) {
        guard store.canManageServerProviders else { return }
        providerActionError = nil
        let targetEnv = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        var mutation: [String: Any] = [
            "operation": "usagePolicy",
            "instanceId": provider.instanceId,
            "driver": provider.driver,
        ]
        if let usageAccess { mutation["usageAccess"] = usageAccess }
        if let quotaMode { mutation["quotaMode"] = quotaMode }
        guard let mutationData = try? JSONSerialization.data(withJSONObject: mutation),
              let mutationJson = String(data: mutationData, encoding: .utf8) else { return }
        Task {
            do {
                try await store.runTypedCore(environmentId: targetEnv, on: gen) { core, env in
                    try core.mutateProviderInstanceSettings(environmentId: env, mutationJson: mutationJson)
                }
                guard store.connectionGeneration == gen, store.activeProfile?.environmentId == targetEnv else { return }
                store.loadServerSettings()
                store.refreshServerProviders()
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv,
                      !(error is CancellationError) else { return }
                providerActionError = ClientStore.friendlyError(error)
            }
        }
    }

    private func toggleProviderEnabled(provider: FfiProviderEntry, enabled: Bool) {
        guard store.canManageServerProviders else { return }
        providerActionError = nil
        let targetEnv = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        Task {
            do {
                let rawJson = try await store.runTypedCore(environmentId: targetEnv, on: gen) { core, env in
                    try core.getServerSettingsJson(environmentId: env)
                }
                let rawSettings = (rawJson.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
                let existingInstances = rawSettings["providerInstances"] as? [String: Any] ?? [:]
                var instance = existingInstances[provider.instanceId] as? [String: Any] ?? [:]
                if (instance["driver"] as? String)?.isEmpty ?? true {
                    instance["driver"] = provider.driver
                }
                instance["enabled"] = enabled
                let mutation: [String: Any] = [
                    "operation": "upsert",
                    "instanceId": provider.instanceId,
                    "instance": instance,
                ]
                let mutationData = try JSONSerialization.data(withJSONObject: mutation)
                let mutationJson = String(data: mutationData, encoding: .utf8) ?? "{}"
                try await store.runTypedCore(environmentId: targetEnv, on: gen) { core, env in
                    try core.mutateProviderInstanceSettings(environmentId: env, mutationJson: mutationJson)
                }
                guard store.connectionGeneration == gen, store.activeProfile?.environmentId == targetEnv else { return }
                store.loadServerSettings()
                store.refreshServerProviders()
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv,
                      !(error is CancellationError) else { return }
                providerActionError = ClientStore.friendlyError(error)
            }
        }
    }

    // MARK: - 5b. Skills & MCP

    private var serverSkillsMcpPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                sectionHeader("Skills & MCP", subtitle: "Inspect ACP/MCP providers, remote workspace tools, and project skills.")
                Spacer()
                Button {
                    loadSkillsAndMcp()
                } label: {
                    Label(isLoadingSkillsMcp ? "Refreshing…" : "Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(isLoadingSkillsMcp || store.activeProfile == nil)
            }

            if let skillsMcpError {
                Text(skillsMcpError)
                    .font(.caption)
                    .foregroundStyle(.orange)
            }

            if store.activeProfile == nil {
                serverOfflineNotice
            } else {
                settingsCard {
                    HStack {
                        Text("ACP / MCP Registry Providers (\(acpProviders.count))")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                        if isLoadingSkillsMcp { ProgressView().controlSize(.mini) }
                    }

                    if acpProviders.isEmpty {
                        Text("No external ACP/MCP registry providers returned by this server.")
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                    } else {
                        ForEach(Array(acpProviders.enumerated()), id: \.element.id) { idx, item in
                            if idx > 0 { Divider().opacity(0.5) }
                            let lowerStatus = item.status.lowercased()
                            let isAuthError = lowerStatus.contains("auth") || lowerStatus.contains("oauth") || lowerStatus.contains("token") || lowerStatus.contains("expired") || lowerStatus.contains("401")
                            let isTransportError = !isAuthError && (lowerStatus.contains("error") || lowerStatus.contains("fail") || lowerStatus.contains("offline") || lowerStatus.contains("timeout") || lowerStatus.contains("disconnect") || lowerStatus.contains("refused"))
                            let dotColor: Color = !item.enabled ? Color.secondary.opacity(0.4) : (isAuthError ? .orange : (isTransportError ? .red : theme.doneGreen))

                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 10) {
                                    Circle()
                                        .fill(dotColor)
                                        .frame(width: 7, height: 7)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(item.name)
                                                .font(.system(size: 12.5, weight: .semibold))
                                            if isAuthError {
                                                Label("OAuth / Auth Expired", systemImage: "key.slash.fill")
                                                    .font(.system(size: 9.5, weight: .semibold))
                                                    .foregroundStyle(.orange)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1.5)
                                                    .background(Color.orange.opacity(0.14), in: Capsule())
                                            } else if isTransportError {
                                                Label("Transport Error", systemImage: "wifi.exclamationmark")
                                                    .font(.system(size: 9.5, weight: .semibold))
                                                    .foregroundStyle(.red)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1.5)
                                                    .background(Color.red.opacity(0.14), in: Capsule())
                                            }
                                        }
                                        Text("\(item.id) · \(item.status)")
                                            .font(.system(size: 10.5, design: .monospaced))
                                            .foregroundStyle(.tertiary)
                                    }
                                    Spacer()
                                    Text(item.enabled ? "Enabled" : "Disabled")
                                        .font(.caption2)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background((item.enabled ? theme.doneGreen : Color.secondary).opacity(0.14), in: Capsule())
                                        .foregroundStyle(item.enabled ? theme.doneGreen : .secondary)
                                }

                                // Diagnostic capability footer strip (tools | prompts | resources)
                                HStack(spacing: 10) {
                                    let diagState = isAuthError ? "re-auth needed" : (isTransportError ? "unreachable" : (item.enabled ? "ready" : "disabled"))
                                    Label("tools: \(diagState)", systemImage: "wrench")
                                    Text("·").foregroundStyle(.quaternary)
                                    Label("prompts: \(diagState)", systemImage: "text.quote")
                                    Text("·").foregroundStyle(.quaternary)
                                    Label("resources: \(diagState)", systemImage: "tray.full")
                                    Spacer()
                                    if isAuthError {
                                        Button("Re-authenticate") {
                                            jumpToSettingsSection(.serverProviders)
                                        }
                                        .buttonStyle(.borderless)
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(theme.accent)
                                    }
                                }
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .padding(.leading, 17)
                            }
                            .padding(.vertical, 3)
                        }
                    }
                }

                settingsCard {
                    HStack {
                        Text("Workspace Skills (\(discoveredSkills.count))")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                    }

                    if discoveredSkills.isEmpty {
                        Text("No SKILL.md definitions found in the active project's .agents/skills or .claude/skills.")
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                    } else {
                        ForEach(Array(discoveredSkills.enumerated()), id: \.element.path) { idx, skill in
                            if idx > 0 { Divider().opacity(0.5) }
                            HStack(spacing: 10) {
                                Image(systemName: "wand.and.stars")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(theme.accent)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text("/\(skill.name)")
                                        .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                    Text(skill.path)
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(.tertiary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                Spacer()
                                Button {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString("/\(skill.name)", forType: .string)
                                } label: {
                                    Image(systemName: "doc.on.doc")
                                        .font(.system(size: 11))
                                }
                                .buttonStyle(.borderless)
                                .help("Copy /\(skill.name)")
                            }
                        }
                    }
                }
            }
        }
        .onAppear {
            if acpProviders.isEmpty && discoveredSkills.isEmpty && !isLoadingSkillsMcp {
                loadSkillsAndMcp()
            }
        }
    }

    private func loadSkillsAndMcp() {
        guard let env = store.activeProfile?.environmentId else { return }
        let generation = store.connectionGeneration
        isLoadingSkillsMcp = true
        skillsMcpError = nil

        let targetProject: FfiProjectRow? = {
            if let tid = store.selectedThreadId,
               let thread = store.sidebar.threads.first(where: { $0.id == tid }),
               let project = store.sidebar.projects.first(where: { $0.id == thread.projectId }) {
                return project
            }
            return store.sidebar.projects.first(where: { !$0.archived })
        }()
        let acpInstances = store.providers.filter { $0.enabled && $0.driver == "acpRegistry" }

        Task {
            defer {
                if store.connectionGeneration == generation,
                   store.activeProfile?.environmentId == env {
                    isLoadingSkillsMcp = false
                }
            }

            // 1. Fetch ACP/MCP registry configurable providers for enabled acpRegistry instances
            var loadedProviders: [(id: String, name: String, enabled: Bool, status: String)] = []
            var acpErrors: [String] = []
            if let project = targetProject {
                for inst in acpInstances {
                    do {
                        let acpList = try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                            try core.listAcpRegistryProviders(
                                environmentId: activeEnv,
                                instanceId: inst.instanceId,
                                projectId: project.id
                            )
                        }
                        guard store.connectionGeneration == generation,
                              store.activeProfile?.environmentId == env else {
                            return
                        }
                        for item in acpList {
                            let rowId = acpInstances.count > 1 ? "\(inst.instanceId):\(item.providerId)" : item.providerId
                            let displayName = acpInstances.count > 1
                                ? "\(inst.displayName) · \(item.providerId)"
                                : item.displayName
                            loadedProviders.append((id: rowId, name: displayName, enabled: item.enabled, status: item.status))
                        }
                    } catch is CancellationError {
                        return
                    } catch {
                        let desc = error.localizedDescription.lowercased()
                        if !desc.contains("providers_unsupported")
                            && !desc.contains("does not advertise provider configuration") {
                            acpErrors.append("\(inst.displayName): \(error.localizedDescription)")
                        }
                    }
                }
            }
            guard store.connectionGeneration == generation,
                  store.activeProfile?.environmentId == env else {
                return
            }
            acpProviders = loadedProviders
            if !acpErrors.isEmpty {
                skillsMcpError = acpErrors.joined(separator: "\n")
            }

            // 2. Scan active project (or first project) for SKILL.md files
            if let cwd = targetProject?.workspaceRoot, !cwd.isEmpty {
                var found: [(name: String, path: String)] = []
                for query in ["SKILL.md"] {
                    let paths = (try? await store.searchProjectFiles(
                        cwd: cwd,
                        query: query,
                        environmentId: env,
                        on: generation
                    )) ?? []
                    guard store.connectionGeneration == generation,
                          store.activeProfile?.environmentId == env else {
                        return
                    }
                    for path in paths where path.hasSuffix("SKILL.md") {
                        let parts = path.split(separator: "/")
                        let skillName = parts.count >= 2 ? String(parts[parts.count - 2]) : path
                        if !found.contains(where: { $0.path == path }) {
                            found.append((name: skillName, path: path))
                        }
                    }
                }
                discoveredSkills = found.sorted { $0.name < $1.name }
            }
        }
    }

    // MARK: - 6. Projects & Worktrees (#275)

    private var serverProjectsPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            sectionHeader("Projects & Worktrees", subtitle: "Manage registered projects, worktree storage, and branch naming.")

            if let projectActionError {
                Text(projectActionError)
                    .font(.caption)
                    .foregroundStyle(.orange)
            }

            if store.activeProfile == nil {
                serverOfflineNotice
            } else {
                settingsCard {
                    HStack {
                        Text("Registered Projects (\(store.sidebar.projects.count))")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                    }
                    if store.sidebar.projects.isEmpty {
                        Text("No projects registered on this server.")
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                    } else {
                        ForEach(Array(store.sidebar.projects.enumerated()), id: \.element.id) { idx, project in
                            if idx > 0 { Divider().opacity(0.5) }
                            HStack(spacing: 10) {
                                Image(systemName: project.pinned ? "pin.fill" : "folder")
                                    .font(.system(size: 12))
                                    .foregroundStyle(project.pinned ? theme.accent : .secondary)
                                    .frame(width: 16)
                                VStack(alignment: .leading, spacing: 2) {
                                    if renamingProjectId == project.id {
                                        HStack(spacing: 6) {
                                            TextField("Project title", text: $renamingProjectTitle)
                                                .textFieldStyle(.roundedBorder)
                                                .font(.system(size: 12))
                                                .frame(maxWidth: 220)
                                                .onSubmit { commitProjectRename(project) }
                                            Button("Save") { commitProjectRename(project) }
                                                .buttonStyle(.borderedProminent)
                                                .controlSize(.mini)
                                            Button("Cancel") { renamingProjectId = nil }
                                                .buttonStyle(.borderless)
                                                .controlSize(.mini)
                                        }
                                    } else {
                                        HStack(spacing: 6) {
                                            Text(project.title)
                                                .font(.system(size: 12.5, weight: .medium))
                                            if project.archived {
                                                Text("Archived")
                                                    .font(.system(size: 9.5, weight: .semibold))
                                                    .padding(.horizontal, 5)
                                                    .padding(.vertical, 1)
                                                    .background(Color.secondary.opacity(0.15), in: Capsule())
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                    }
                                    Text(project.workspaceRoot)
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(.tertiary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                Spacer()
                                HStack(spacing: 6) {
                                    Button {
                                        renamingProjectId = project.id
                                        renamingProjectTitle = project.title
                                    } label: {
                                        Image(systemName: "pencil")
                                    }
                                    .buttonStyle(.borderless)
                                    .help("Rename Project")

                                    Button {
                                        Task {
                                            do {
                                                try await store.updateProject(projectId: project.id, pinned: !project.pinned)
                                            } catch {
                                                projectActionError = error.localizedDescription
                                            }
                                        }
                                    } label: {
                                        Image(systemName: project.pinned ? "pin.slash" : "pin")
                                    }
                                    .buttonStyle(.borderless)
                                    .help(project.pinned ? "Unpin Project" : "Pin Project")

                                    Button {
                                        Task {
                                            do {
                                                try await store.updateProject(projectId: project.id, archived: !project.archived)
                                            } catch {
                                                projectActionError = error.localizedDescription
                                            }
                                        }
                                    } label: {
                                        Image(systemName: project.archived ? "tray.and.arrow.up" : "archivebox")
                                    }
                                    .buttonStyle(.borderless)
                                    .help(project.archived ? "Unarchive Project" : "Archive Project")

                                    Button {
                                        NSPasteboard.general.clearContents()
                                        NSPasteboard.general.setString(project.workspaceRoot, forType: .string)
                                    } label: {
                                        Image(systemName: "doc.on.doc")
                                    }
                                    .buttonStyle(.borderless)
                                    .help("Copy Workspace Path")

                                    Button(role: .destructive) {
                                        guard let snapshotSequence = store.sidebar.snapshotSequence else {
                                            projectActionError = "Waiting for live project snapshot before deleting."
                                            return
                                        }
                                        projectToDelete = PendingProjectDeletion(
                                            project: project,
                                            expectedThreadIds: store.sidebar.threads.filter { $0.projectId == project.id }.map(\.id),
                                            snapshotSequence: snapshotSequence,
                                            environmentId: store.activeProfile?.environmentId,
                                            connectionGeneration: store.connectionGeneration
                                        )
                                    } label: {
                                        Image(systemName: "trash")
                                            .foregroundStyle(.red.opacity(0.85))
                                    }
                                    .buttonStyle(.borderless)
                                    .disabled(store.sidebar.snapshotSequence == nil)
                                    .help("Remove Project")
                                }
                                .font(.system(size: 11.5))
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                if store.hasLoadedServerSettingsForActiveProfile {
                    settingsCard {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Worktrees Directory")
                                .font(.system(size: 13, weight: .medium))
                            HStack(spacing: 8) {
                                TextField("Default server worktrees path", text: $worktreesDirDraft)
                                    .textFieldStyle(.roundedBorder)
                                    .font(.system(size: 11.5, design: .monospaced))
                                Button("Save") {
                                    store.updateServerSettings(patch: ["worktreesDirectory": worktreesDirDraft])
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }

                        Divider().opacity(0.5)

                        settingsRow("Fast Worktree Checkout (Beta)") {
                            Toggle("", isOn: serverBoolBinding("fastWorktreeCheckout", fallback: false))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }

                        Divider().opacity(0.5)

                        settingsRow("New Worktrees Start From Origin", subtitle: "Branch off origin default ref instead of local HEAD.") {
                            Toggle("", isOn: serverBoolBinding("newWorktreesStartFromOrigin", fallback: true))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }

                        Divider().opacity(0.5)

                        settingsRow("Branch Naming Mode") {
                            Picker("", selection: Binding<ServerBranchNamingMode>(
                                get: {
                                    ServerBranchNamingMode(rawValue: serverSettings.string("branchNamingMode", fallback: "static")) ?? .staticPrefix
                                },
                                set: { mode in
                                    guard store.canEditServerSettings else { return }
                                    store.updateServerSettings(patch: ["branchNamingMode": mode.rawValue])
                                }
                            )) {
                                ForEach(ServerBranchNamingMode.allCases) { mode in
                                    Text(mode.label).tag(mode)
                                }
                            }
                            .labelsHidden()
                            .frame(width: 145)
                        }

                        Divider().opacity(0.5)

                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Branch Name Prefix")
                                    .font(.system(size: 13, weight: .medium))
                                Text("Prefix applied to newly created worktree branches.")
                                    .font(.system(size: 11))
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            TextField("t3", text: $branchPrefixDraft)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12, design: .monospaced))
                                .frame(width: 110)
                            Button("Save") {
                                store.updateServerSettings(patch: ["branchNamePrefix": branchPrefixDraft])
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }

                        Divider().opacity(0.5)

                        VStack(alignment: .leading, spacing: 6) {
                            Text("Add-Project Base Directory")
                                .font(.system(size: 13, weight: .medium))
                            HStack(spacing: 8) {
                                TextField("e.g. /home/dev/code", text: $addProjectBaseDirDraft)
                                    .textFieldStyle(.roundedBorder)
                                    .font(.system(size: 11.5, design: .monospaced))
                                Button("Save") {
                                    store.updateServerSettings(patch: ["addProjectBaseDirectory": addProjectBaseDirDraft])
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }

                        Divider().opacity(0.5)

                        settingsRow("ghq Clone Layout", subtitle: "Clone repositories into <base>/<host>/<owner>/<repo>.") {
                            Toggle("", isOn: serverBoolBinding("ghqCloneLayout", fallback: false))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }
                    }
                    .disabled(!store.canEditServerSettings)

                    settingsCard {
                        settingsRow(
                            "Storage & Worktree Cleanup",
                            subtitle: storageCleanupMessage ?? "Run server-side cleanup of stale worktrees and temporary artifacts."
                        ) {
                            Button {
                                runServerStorageCleanup()
                            } label: {
                                if isRunningStorageCleanup {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Text("Run Cleanup")
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(isRunningStorageCleanup || !store.canEditServerSettings)
                        }
                    }
                }
            }
        }
    }

    private func commitProjectRename(_ project: FfiProjectRow) {
        let trimmed = renamingProjectTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        renamingProjectId = nil
        guard !trimmed.isEmpty, trimmed != project.title else { return }
        Task {
            do {
                try await store.updateProject(projectId: project.id, title: trimmed)
            } catch {
                projectActionError = error.localizedDescription
            }
        }
    }

    private func runServerStorageCleanup() {
        isRunningStorageCleanup = true
        storageCleanupMessage = nil
        Task {
            defer { isRunningStorageCleanup = false }
            do {
                try await store.runTypedCore { core, env in
                    try core.runStorageCleanup(environmentId: env)
                }
                storageCleanupMessage = "Cleanup completed successfully."
            } catch {
                storageCleanupMessage = "Cleanup failed: \(error.localizedDescription)"
            }
        }
    }

    // MARK: - 7. Environments & Access (#276)

    private var serverEnvironmentsPane: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                sectionHeader("Environments & Access", subtitle: "Saved server profiles, Keychain credentials, and remote access policies.")
                Spacer()
                Button {
                    store.showPairingSheet = true
                } label: {
                    Label("Pair Server…", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }

            settingsCard {
                Text("Saved Server Profiles (\(store.profiles.count))")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(.secondary)
                if store.profiles.isEmpty {
                    Text("No paired servers saved on this Mac yet.")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                } else {
                    ForEach(Array(store.profiles.enumerated()), id: \.element.environmentId) { idx, profile in
                        if idx > 0 { Divider().opacity(0.5) }
                        let isActive = store.activeProfile?.environmentId == profile.environmentId
                        HStack(spacing: 10) {
                            Circle()
                                .fill(isActive && store.isLiveConnection ? theme.doneGreen : (isActive ? .orange : Color.secondary.opacity(0.4)))
                                .frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(profile.label)
                                        .font(.system(size: 13, weight: .semibold))
                                    if isActive {
                                        Text(store.isLiveConnection ? "Connected" : "Active")
                                            .font(.system(size: 10, weight: .medium))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1.5)
                                            .background(
                                                store.isLiveConnection
                                                    ? theme.statusSuccess.opacity(colorScheme == .dark ? 0.16 : 0.12)
                                                    : theme.accentSoft,
                                                in: Capsule()
                                            )
                                            .foregroundStyle(store.isLiveConnection ? theme.statusSuccessText : theme.accentText)
                                    }
                                }
                                Text(profile.url)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(.tertiary)
                            }
                            Spacer()
                            if isActive {
                                Button("Reconnect") { store.reconnectNow() }
                                    .controlSize(.small)
                            } else {
                                Button("Switch") { store.connectProfile(profile) }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                            }
                            Button(role: .destructive) {
                                profileToRemove = profile
                            } label: {
                                Image(systemName: "trash")
                                    .foregroundStyle(.red.opacity(0.85))
                            }
                            .buttonStyle(.borderless)
                            .help("Remove Saved Server & Keychain Entry")
                        }
                        .padding(.vertical, 2)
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

                        Divider().opacity(0.5)

                        settingsRow("Linked Environments / Peer Links (Beta)", subtitle: "Allow cross-hub delegation between independent zxcz servers.") {
                            Toggle("", isOn: serverBoolBinding("linkedEnvironmentsEnabled", fallback: false))
                                .labelsHidden()
                                .toggleStyle(.switch)
                        }
                    }
                    .disabled(!store.canEditServerSettings)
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
        VStack(alignment: .leading, spacing: 11) {
            content()
        }
        .padding(.horizontal, AppSpacing.lg)
        .padding(.vertical, 13)
        .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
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
