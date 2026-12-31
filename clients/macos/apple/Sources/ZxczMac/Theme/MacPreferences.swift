import AppKit
import SwiftUI

enum MacAppearanceMode: String, CaseIterable, Identifiable {
    case system, dark, light
    var id: Self { self }
    var label: String {
        switch self {
        case .system: "System"
        case .dark: "Dark"
        case .light: "Light"
        }
    }
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .dark: .dark
        case .light: .light
        }
    }
}

enum MacAccentPreset: String, CaseIterable, Identifiable, Sendable {
    case blue, sky, teal, emerald, amber, fox, rose, magenta, violet, graphite
    var id: Self { self }
    var label: String {
        switch self {
        case .blue: "VS Code Blue"
        case .sky: "Sky Cyan"
        case .teal: "Teal Mint"
        case .emerald: "VS Code Green"
        case .amber: "Gold Amber"
        case .fox: "Warm Orange"
        case .rose: "Coral Rose"
        case .magenta: "Berry Pink"
        case .violet: "Soft Violet"
        case .graphite: "Graphite Mono"
        }
    }
    func color(for scheme: ColorScheme) -> Color {
        accentRGB(isDark: scheme == .dark).swiftUIColor
    }

    nonisolated func nsColor(isDark: Bool) -> NSColor {
        accentRGB(isDark: isDark).nsColor
    }

    /// Desaturated prose-link tint derived from the active accent preset so links stay calm in long-form text.
    nonisolated func linkNSColor(isDark: Bool) -> NSColor {
        linkRGB(isDark: isDark).nsColor
    }

    nonisolated func accentRGB(isDark: Bool) -> ThemeRGB {
        switch self {
        case .blue:     ThemeRGB(isDark ? 0x0078D4 : 0x005FB8)
        case .sky:      ThemeRGB(isDark ? 0x38BDF8 : 0x0284C7)
        case .teal:     ThemeRGB(isDark ? 0x2DD4BF : 0x0D9488)
        case .emerald:  ThemeRGB(isDark ? 0x3FB950 : 0x1A7F37)
        case .amber:    ThemeRGB(isDark ? 0xE3B341 : 0xB45309)
        case .fox:      ThemeRGB(isDark ? 0xE88352 : 0xD95826)
        case .rose:     ThemeRGB(isDark ? 0xE47C90 : 0xCF222E)
        case .magenta:  ThemeRGB(isDark ? 0xE879B9 : 0xBE185D)
        case .violet:   ThemeRGB(isDark ? 0xA690EC : 0x7347D9)
        case .graphite: ThemeRGB(isDark ? 0x9EA7B3 : 0x4B5563)
        }
    }

    nonisolated func accentTextRGB(isDark: Bool) -> ThemeRGB {
        switch self {
        case .blue:     ThemeRGB(isDark ? 0x3794FF : 0x005FB8)
        case .sky:      ThemeRGB(isDark ? 0x7DD3FC : 0x0369A1)
        case .teal:     ThemeRGB(isDark ? 0x5EEAD4 : 0x0F766E)
        case .emerald:  ThemeRGB(isDark ? 0x56C271 : 0x166534)
        case .amber:    ThemeRGB(isDark ? 0xF0CA6E : 0x92400E)
        case .fox:      ThemeRGB(isDark ? 0xF0B08A : 0x9A3412)
        case .rose:     ThemeRGB(isDark ? 0xF0A3B2 : 0x9F1239)
        case .magenta:  ThemeRGB(isDark ? 0xF2A2D0 : 0x9D174D)
        case .violet:   ThemeRGB(isDark ? 0xC7BBF5 : 0x5B21B6)
        case .graphite: ThemeRGB(isDark ? 0xC8D0DA : 0x374151)
        }
    }

    nonisolated func accentOnSolidRGB(isDark: Bool) -> ThemeRGB {
        if !isDark { return ThemeRGB(0xFFFFFF) }
        switch self {
        case .blue:     return ThemeRGB(0xFFFFFF)
        case .sky:      return ThemeRGB(0x082F49)
        case .teal:     return ThemeRGB(0x042F2E)
        case .emerald:  return ThemeRGB(0x052E16)
        case .amber:    return ThemeRGB(0x271904)
        case .fox:      return ThemeRGB(0x111318)
        case .rose:     return ThemeRGB(0x2A0810)
        case .magenta:  return ThemeRGB(0x2A081C)
        case .violet:   return ThemeRGB(0x1E1038)
        case .graphite: return ThemeRGB(0x111318)
        }
    }

    nonisolated func linkRGB(isDark: Bool) -> ThemeRGB {
        switch self {
        case .blue:     ThemeRGB(isDark ? 0x4DA6FF : 0x005FB8)
        case .sky:      ThemeRGB(isDark ? 0x67C8F5 : 0x0284C7)
        case .teal:     ThemeRGB(isDark ? 0x5CD6C7 : 0x0D9488)
        case .emerald:  ThemeRGB(isDark ? 0x56C271 : 0x1A7F37)
        case .amber:    ThemeRGB(isDark ? 0xE6BE63 : 0xB45309)
        case .fox:      ThemeRGB(isDark ? 0xE59A73 : 0xC44D1F)
        case .rose:     ThemeRGB(isDark ? 0xE391A1 : 0xC42A4E)
        case .magenta:  ThemeRGB(isDark ? 0xEA93C4 : 0xBE185D)
        case .violet:   ThemeRGB(isDark ? 0xB3A1EE : 0x663CC7)
        case .graphite: ThemeRGB(isDark ? 0xAEB7C4 : 0x374151)
        }
    }
}

enum MacFollowUpBehavior: String, CaseIterable, Identifiable {
    case steer, queue
    var id: Self { self }
    var label: String {
        switch self {
        case .steer: "Steer Active Run"
        case .queue: "Queue Next Turn"
        }
    }
}

enum MacToolCallVisibility: String, CaseIterable, Identifiable {
    case showAll, compact, hidden
    var id: Self { self }
    var label: String {
        switch self {
        case .showAll: "Show All"
        case .compact: "Compact"
        case .hidden: "Hidden"
        }
    }
}

enum MacTimestampFormat: String, CaseIterable, Identifiable {
    case relative, hour24, hour12
    var id: Self { self }
    var label: String {
        switch self {
        case .relative: "Relative"
        case .hour24: "24-hour"
        case .hour12: "12-hour"
        }
    }
}

struct RememberedModeModel: Codable, Equatable, Sendable {
    let providerInstanceId: String
    let driver: String
    let model: String
    let effortValue: String?
    let effortOptionId: String?
}

@MainActor
@Observable
final class MacPreferences {
    static let shared = MacPreferences()

    private let defaults = UserDefaults.standard

    var appearanceMode: MacAppearanceMode {
        didSet { defaults.set(appearanceMode.rawValue, forKey: "mac.appearanceMode") }
    }
    var selectedThemeId: String {
        didSet {
            defaults.set(selectedThemeId, forKey: "mac.selectedThemeId")
            themeRevision &+= 1
        }
    }
    var useThemeDefaultAccent: Bool {
        didSet {
            defaults.set(useThemeDefaultAccent, forKey: "mac.useThemeDefaultAccent")
            themeRevision &+= 1
        }
    }
    var accentPreset: MacAccentPreset {
        didSet {
            defaults.set(accentPreset.rawValue, forKey: "mac.accentPreset")
            themeRevision &+= 1
        }
    }
    var useCustomAccentColor: Bool {
        didSet {
            defaults.set(useCustomAccentColor, forKey: "mac.useCustomAccentColor")
            themeRevision &+= 1
        }
    }
    var customAccentHex: UInt32 {
        didSet {
            defaults.set(Int(customAccentHex & 0x00FF_FFFF), forKey: "mac.customAccentHex")
            themeRevision &+= 1
        }
    }

    var customAccentSwiftUIColor: Color {
        ThemeRGB(customAccentHex).swiftUIColor
    }

    var accentSubtitle: String {
        if useThemeDefaultAccent {
            return "Using active theme's default accent"
        }
        if useCustomAccentColor {
            return "Custom color (\(ThemeRGB(customAccentHex).hexString.uppercased()))"
        }
        return "Custom override (\(accentPreset.label))"
    }

    func setCustomAccent(color: Color) {
        let ns = NSColor(color).usingColorSpace(.sRGB) ?? NSColor(color)
        let rgb = ThemeRGB(r: Double(ns.redComponent), g: Double(ns.greenComponent), b: Double(ns.blueComponent))
        customAccentHex = rgb.hex
        useThemeDefaultAccent = false
        useCustomAccentColor = true
    }
    private(set) var customThemes: [AppThemeDefinition] = []
    private(set) var themeRevision: UInt64 = 1

    var allThemes: [AppThemeDefinition] {
        BuiltInThemeCatalog.all + customThemes
    }

    var activeTheme: AppThemeDefinition {
        if let custom = customThemes.first(where: { $0.id == selectedThemeId }) {
            return custom
        }
        if let builtIn = BuiltInThemeCatalog.theme(id: selectedThemeId) {
            return builtIn
        }
        return BuiltInThemeCatalog.vscodeModern
    }

    func selectTheme(_ theme: AppThemeDefinition, syncAppearanceIfSingleMode: Bool = true) {
        selectedThemeId = theme.id
        if syncAppearanceIfSingleMode {
            if theme.primaryAppearance == "dark" && appearanceMode == .light {
                appearanceMode = .dark
            } else if theme.primaryAppearance == "light" && appearanceMode == .dark {
                appearanceMode = .light
            }
        }
    }

    func activePalette(isDark: Bool) -> ThemeVariantPalette {
        _ = themeRevision
        let base = activeTheme.palette(isDark: isDark)
        guard !useThemeDefaultAccent else { return base }
        let accentHex: ThemeRGB
        let accentTextHex: ThemeRGB
        let accentOnSolidHex: ThemeRGB
        let linkHex: ThemeRGB
        if useCustomAccentColor {
            let picked = ThemeRGB(customAccentHex)
            let white = ThemeRGB(0xFFFFFF)
            let darkInk = ThemeRGB(0x111318)
            accentHex = picked.clampedContrast(against: base.canvas, minRatio: isDark ? 4.2 : 3.6, maxRatio: 12.5)
            accentTextHex = (isDark ? picked.mixed(with: white, amount: 0.24) : picked.mixed(with: darkInk, amount: 0.20))
                .clampedContrast(against: base.surface, minRatio: 4.8, maxRatio: 11.5)
            accentOnSolidHex = accentHex.contrastRatio(with: darkInk) >= accentHex.contrastRatio(with: white) ? darkInk : white
            linkHex = (isDark ? picked.mixed(with: base.textBody, amount: 0.16) : picked)
                .clampedContrast(against: base.canvas, minRatio: isDark ? 5.2 : 4.6, maxRatio: 10.5)
        } else {
            accentHex = accentPreset.accentRGB(isDark: isDark)
            accentTextHex = accentPreset.accentTextRGB(isDark: isDark)
            accentOnSolidHex = accentPreset.accentOnSolidRGB(isDark: isDark)
            linkHex = accentPreset.linkRGB(isDark: isDark)
        }
        return ThemeVariantPalette(
            isDark: base.isDark,
            bgShell: base.bgShell,
            canvas: base.canvas,
            surface: base.surface,
            elevated: base.elevated,
            selectedStrong: base.selectedStrong,
            bgSubtle: base.bgSubtle,
            bgCodeBlock: base.bgCodeBlock,
            bgCodeHeader: base.bgCodeHeader,
            userBubbleBg: base.userBubbleBg,
            textEmphasis: base.textEmphasis,
            textPrimary: base.textPrimary,
            textBody: base.textBody,
            textSecondary: base.textSecondary,
            textTertiary: base.textTertiary,
            textQuaternary: base.textQuaternary,
            codeInlineFg: base.codeInlineFg,
            accent: accentHex,
            accentText: accentTextHex,
            accentOnSolid: accentOnSolidHex,
            link: linkHex,
            folderBlue: base.folderBlue,
            doneGreen: base.doneGreen,
            statusWarning: base.statusWarning,
            statusDanger: base.statusDanger,
            statusInfo: base.statusInfo,
            statusRunningText: base.statusRunningText,
            statusWarningText: base.statusWarningText,
            statusDangerText: base.statusDangerText,
            statusInfoText: base.statusInfoText,
            syntax: base.syntax
        )
    }

    @discardableResult
    func installCustomThemes(_ incoming: [AppThemeDefinition]) -> [AppThemeDefinition] {
        var existingIds = Set(customThemes.map(\.id))
        var installed: [AppThemeDefinition] = []
        for raw in incoming {
            let uniqueId = ExternalThemeImporter.slugifyId(raw.id, existingIds: existingIds)
            existingIds.insert(uniqueId)
            let theme = AppThemeDefinition(
                id: uniqueId,
                name: raw.name,
                subtitle: raw.subtitle,
                group: .custom,
                sourceFormat: raw.sourceFormat,
                primaryAppearance: raw.primaryAppearance,
                dark: raw.dark,
                light: raw.light
            )
            customThemes.append(theme)
            installed.append(theme)
        }
        persistCustomThemes()
        themeRevision &+= 1
        return installed
    }

    func removeCustomTheme(id: String) {
        customThemes.removeAll(where: { $0.id == id })
        if selectedThemeId == id {
            selectedThemeId = BuiltInThemeCatalog.defaultThemeId
        }
        persistCustomThemes()
        themeRevision &+= 1
    }

    func renameCustomTheme(id: String, to newName: String) {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let idx = customThemes.firstIndex(where: { $0.id == id }) else { return }
        customThemes[idx].name = String(trimmed.prefix(48))
        persistCustomThemes()
        themeRevision &+= 1
    }

    private static var customThemesFileURL: URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        return appSupport.appendingPathComponent("zxczCode/themes/custom_themes.json")
    }

    private static func loadCustomThemesFromDisk() -> [AppThemeDefinition] {
        let url = customThemesFileURL
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode([AppThemeDefinition].self, from: data) else {
            return []
        }
        return decoded
    }

    private func persistCustomThemes() {
        let url = Self.customThemesFileURL
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(customThemes)
            try data.write(to: url, options: .atomic)
        } catch {
            // Non-fatal: keep themes live in memory if disk path is unavailable.
        }
    }
    var proseFontSize: Double {
        didSet { defaults.set(proseFontSize, forKey: "mac.proseFontSize") }
    }
    var codeFontSize: Double {
        didSet { defaults.set(codeFontSize, forKey: "mac.codeFontSize") }
    }
    var sendWithCommandEnter: Bool {
        didSet { defaults.set(sendWithCommandEnter, forKey: "mac.sendWithCommandEnter") }
    }
    var expandThinkingByDefault: Bool {
        didSet { defaults.set(expandThinkingByDefault, forKey: "mac.expandThinkingByDefault") }
    }
    var showCodeLineNumbers: Bool {
        didSet { defaults.set(showCodeLineNumbers, forKey: "mac.showCodeLineNumbers") }
    }
    var enableDesktopNotifications: Bool {
        didSet { defaults.set(enableDesktopNotifications, forKey: "mac.enableDesktopNotifications") }
    }
    var enableFloatingApprovalHud: Bool {
        didSet { defaults.set(enableFloatingApprovalHud, forKey: "mac.enableFloatingApprovalHud") }
    }
    var hideNotificationContent: Bool {
        didSet { defaults.set(hideNotificationContent, forKey: "mac.hideNotificationContent") }
    }
    var confirmThreadArchive: Bool {
        didSet { defaults.set(confirmThreadArchive, forKey: "mac.confirmThreadArchive") }
    }
    var confirmThreadDelete: Bool {
        didSet { defaults.set(confirmThreadDelete, forKey: "mac.confirmThreadDelete") }
    }
    var followUpBehavior: MacFollowUpBehavior {
        didSet { defaults.set(followUpBehavior.rawValue, forKey: "mac.followUpBehavior") }
    }
    var toolCallVisibility: MacToolCallVisibility {
        didSet { defaults.set(toolCallVisibility.rawValue, forKey: "mac.toolCallVisibility") }
    }
    var timestampFormat: MacTimestampFormat {
        didSet { defaults.set(timestampFormat.rawValue, forKey: "mac.timestampFormat") }
    }
    static let sidebarMinWidth: Double = 240
    static let sidebarDefaultWidth: Double = 272
    static let sidebarMaxWidth: Double = 420

    var sidebarWidth: Double {
        didSet {
            let clamped = Self.clampSidebarWidth(sidebarWidth)
            if clamped != sidebarWidth {
                sidebarWidth = clamped
                return
            }
            defaults.set(clamped, forKey: "mac.sidebarWidth")
        }
    }

    static func clampSidebarWidth(_ raw: Double) -> Double {
        guard raw.isFinite else { return sidebarDefaultWidth }
        return min(max(raw, sidebarMinWidth), sidebarMaxWidth)
    }

    func collapsedProjectIds(for environmentId: String?) -> Set<String> {
        let key = Self.collapsedProjectsKey(for: environmentId)
        return Set(defaults.stringArray(forKey: key) ?? [])
    }

    func setCollapsedProjectIds(_ ids: Set<String>, for environmentId: String?) {
        let key = Self.collapsedProjectsKey(for: environmentId)
        defaults.set(Array(ids).sorted(), forKey: key)
    }

    func rememberedModel(forMode mode: String) -> RememberedModeModel? {
        let key = "mac.modeModel.\(mode == "plan" ? "plan" : "default")"
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(RememberedModeModel.self, from: data)
    }

    func setRememberedModel(_ selection: RememberedModeModel, forMode mode: String) {
        let key = "mac.modeModel.\(mode == "plan" ? "plan" : "default")"
        if let data = try? JSONEncoder().encode(selection) {
            defaults.set(data, forKey: key)
        }
    }

    private static func collapsedProjectsKey(for environmentId: String?) -> String {
        let normalized = (environmentId?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "default"
        return "mac.sidebar.collapsedProjects.\(normalized)"
    }

    var showEmptyProjects: Bool {
        didSet { defaults.set(showEmptyProjects, forKey: "mac.showEmptyProjects") }
    }
    var autoCheckAppUpdates: Bool {
        didSet { defaults.set(autoCheckAppUpdates, forKey: "mac.autoCheckAppUpdates") }
    }
    var updateGitHubRepo: String {
        didSet { defaults.set(updateGitHubRepo, forKey: "mac.updateGitHubRepo") }
    }
    var favoriteModelKeys: [String] {
        didSet { defaults.set(favoriteModelKeys, forKey: "mac.favoriteModelKeys") }
    }
    var terminalDrawerHeight: Double {
        didSet {
            let clamped = min(max(terminalDrawerHeight, 140), 620)
            if clamped != terminalDrawerHeight {
                terminalDrawerHeight = clamped
                return
            }
            defaults.set(clamped, forKey: "mac.terminalDrawerHeight")
        }
    }

    static func modelFavoriteKey(providerInstanceId: String, modelSlug: String) -> String {
        "\(providerInstanceId)::\(modelSlug)"
    }

    func isFavoriteModel(providerInstanceId: String, modelSlug: String) -> Bool {
        favoriteModelKeys.contains(Self.modelFavoriteKey(providerInstanceId: providerInstanceId, modelSlug: modelSlug))
    }

    func toggleFavoriteModel(providerInstanceId: String, modelSlug: String) {
        let key = Self.modelFavoriteKey(providerInstanceId: providerInstanceId, modelSlug: modelSlug)
        if let idx = favoriteModelKeys.firstIndex(of: key) {
            favoriteModelKeys.remove(at: idx)
        } else {
            favoriteModelKeys.insert(key, at: 0)
        }
    }

    private init() {
        let modeRaw = defaults.string(forKey: "mac.appearanceMode") ?? MacAppearanceMode.dark.rawValue
        self.appearanceMode = MacAppearanceMode(rawValue: modeRaw) ?? .dark

        let storedThemeId = defaults.string(forKey: "mac.selectedThemeId")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let migratedToVSCode = defaults.bool(forKey: "mac.vscodeModernDefaultApplied")
        if !migratedToVSCode {
            defaults.set(true, forKey: "mac.vscodeModernDefaultApplied")
            if storedThemeId == nil || storedThemeId == "graphite-calm" {
                self.selectedThemeId = BuiltInThemeCatalog.defaultThemeId
                defaults.set(BuiltInThemeCatalog.defaultThemeId, forKey: "mac.selectedThemeId")
                self.useThemeDefaultAccent = true
                defaults.set(true, forKey: "mac.useThemeDefaultAccent")
            } else {
                self.selectedThemeId = storedThemeId!
                self.useThemeDefaultAccent = defaults.object(forKey: "mac.useThemeDefaultAccent") as? Bool ?? true
            }
        } else {
            self.selectedThemeId = (storedThemeId?.isEmpty == false ? storedThemeId! : BuiltInThemeCatalog.defaultThemeId)
            self.useThemeDefaultAccent = defaults.object(forKey: "mac.useThemeDefaultAccent") as? Bool ?? true
        }

        let storedAccentRaw = defaults.string(forKey: "mac.accentPreset")
        self.accentPreset = storedAccentRaw.flatMap(MacAccentPreset.init(rawValue:)) ?? .blue
        self.useCustomAccentColor = defaults.bool(forKey: "mac.useCustomAccentColor")
        let storedCustomHex = defaults.object(forKey: "mac.customAccentHex") as? Int
        self.customAccentHex = storedCustomHex.map { UInt32($0) & 0x00FF_FFFF } ?? 0x0078D4
        self.customThemes = Self.loadCustomThemesFromDisk()

        let storedProse = defaults.double(forKey: "mac.proseFontSize")
        self.proseFontSize = storedProse >= 11 ? storedProse : 13.5

        let storedCode = defaults.double(forKey: "mac.codeFontSize")
        self.codeFontSize = storedCode >= 10 ? storedCode : 12.0

        self.sendWithCommandEnter = defaults.bool(forKey: "mac.sendWithCommandEnter")
        self.expandThinkingByDefault = defaults.bool(forKey: "mac.expandThinkingByDefault")
        self.showCodeLineNumbers = defaults.object(forKey: "mac.showCodeLineNumbers") as? Bool ?? true
        self.enableDesktopNotifications = defaults.object(forKey: "mac.enableDesktopNotifications") as? Bool ?? true
        self.enableFloatingApprovalHud = defaults.object(forKey: "mac.enableFloatingApprovalHud") as? Bool ?? true
        self.hideNotificationContent = defaults.bool(forKey: "mac.hideNotificationContent")
        self.confirmThreadArchive = defaults.bool(forKey: "mac.confirmThreadArchive")
        self.confirmThreadDelete = defaults.object(forKey: "mac.confirmThreadDelete") as? Bool ?? true

        let followUpRaw = defaults.string(forKey: "mac.followUpBehavior") ?? MacFollowUpBehavior.steer.rawValue
        self.followUpBehavior = MacFollowUpBehavior(rawValue: followUpRaw) ?? .steer

        let toolVisRaw = defaults.string(forKey: "mac.toolCallVisibility") ?? MacToolCallVisibility.showAll.rawValue
        self.toolCallVisibility = MacToolCallVisibility(rawValue: toolVisRaw) ?? .showAll

        let timeRaw = defaults.string(forKey: "mac.timestampFormat") ?? MacTimestampFormat.relative.rawValue
        self.timestampFormat = MacTimestampFormat(rawValue: timeRaw) ?? .relative

        let storedSidebarWidth = defaults.double(forKey: "mac.sidebarWidth")
        self.sidebarWidth = storedSidebarWidth > 0 ? Self.clampSidebarWidth(storedSidebarWidth) : Self.sidebarDefaultWidth
        self.showEmptyProjects = defaults.bool(forKey: "mac.showEmptyProjects")

        self.autoCheckAppUpdates = defaults.object(forKey: "mac.autoCheckAppUpdates") as? Bool ?? false
        let storedRepo = defaults.string(forKey: "mac.updateGitHubRepo")?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.updateGitHubRepo = (storedRepo?.isEmpty == false ? storedRepo! : "pudding240611/zxcz-code")
        self.favoriteModelKeys = defaults.stringArray(forKey: "mac.favoriteModelKeys") ?? []
        let storedTermHeight = defaults.double(forKey: "mac.terminalDrawerHeight")
        self.terminalDrawerHeight = storedTermHeight >= 140 ? min(storedTermHeight, 620) : 240
    }

    func resetToDefaults() {
        appearanceMode = .dark
        selectedThemeId = BuiltInThemeCatalog.defaultThemeId
        useThemeDefaultAccent = true
        useCustomAccentColor = false
        accentPreset = .blue
        proseFontSize = 13.5
        codeFontSize = 12.0
        sendWithCommandEnter = false
        expandThinkingByDefault = false
        showCodeLineNumbers = true
        enableDesktopNotifications = true
        enableFloatingApprovalHud = true
        hideNotificationContent = false
        confirmThreadArchive = false
        confirmThreadDelete = true
        followUpBehavior = .steer
        toolCallVisibility = .showAll
        timestampFormat = .relative
        sidebarWidth = Self.sidebarDefaultWidth
        showEmptyProjects = false
        autoCheckAppUpdates = false
        updateGitHubRepo = "pudding240611/zxcz-code"
    }
}
