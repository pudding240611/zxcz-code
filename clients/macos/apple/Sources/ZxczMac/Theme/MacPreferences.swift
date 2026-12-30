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
    case fox, blue, emerald, violet, rose
    var id: Self { self }
    var label: String {
        switch self {
        case .fox: "Fox Orange"
        case .blue: "Ocean Blue"
        case .emerald: "Emerald"
        case .violet: "Violet"
        case .rose: "Rose"
        }
    }
    func color(for scheme: ColorScheme) -> Color {
        switch self {
        case .fox:     scheme == .dark ? Color(hex: 0xFF6A2B) : Color(hex: 0xF2581B)
        case .blue:    scheme == .dark ? Color(hex: 0x4C9BFF) : Color(hex: 0x2F6FE4)
        case .emerald: scheme == .dark ? Color(hex: 0x34D399) : Color(hex: 0x1F9D63)
        case .violet:  scheme == .dark ? Color(hex: 0xA78BFA) : Color(hex: 0x7C3AED)
        case .rose:    scheme == .dark ? Color(hex: 0xFB7185) : Color(hex: 0xE11D48)
        }
    }

    nonisolated func nsColor(isDark: Bool) -> NSColor {
        let hex: UInt32
        switch self {
        case .fox:     hex = isDark ? 0xFF6A2B : 0xF2581B
        case .blue:    hex = isDark ? 0x4C9BFF : 0x2F6FE4
        case .emerald: hex = isDark ? 0x34D399 : 0x1F9D63
        case .violet:  hex = isDark ? 0xA78BFA : 0x7C3AED
        case .rose:    hex = isDark ? 0xFB7185 : 0xE11D48
        }
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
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

@MainActor
@Observable
final class MacPreferences {
    static let shared = MacPreferences()

    private let defaults = UserDefaults.standard

    var appearanceMode: MacAppearanceMode {
        didSet { defaults.set(appearanceMode.rawValue, forKey: "mac.appearanceMode") }
    }
    var accentPreset: MacAccentPreset {
        didSet { defaults.set(accentPreset.rawValue, forKey: "mac.accentPreset") }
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
    var autoCheckAppUpdates: Bool {
        didSet { defaults.set(autoCheckAppUpdates, forKey: "mac.autoCheckAppUpdates") }
    }
    var updateGitHubRepo: String {
        didSet { defaults.set(updateGitHubRepo, forKey: "mac.updateGitHubRepo") }
    }

    private init() {
        let modeRaw = defaults.string(forKey: "mac.appearanceMode") ?? MacAppearanceMode.dark.rawValue
        self.appearanceMode = MacAppearanceMode(rawValue: modeRaw) ?? .dark

        let accentRaw = defaults.string(forKey: "mac.accentPreset") ?? MacAccentPreset.fox.rawValue
        self.accentPreset = MacAccentPreset(rawValue: accentRaw) ?? .fox

        let storedProse = defaults.double(forKey: "mac.proseFontSize")
        self.proseFontSize = storedProse >= 11 ? storedProse : 13.5

        let storedCode = defaults.double(forKey: "mac.codeFontSize")
        self.codeFontSize = storedCode >= 10 ? storedCode : 12.0

        self.sendWithCommandEnter = defaults.bool(forKey: "mac.sendWithCommandEnter")
        self.expandThinkingByDefault = defaults.bool(forKey: "mac.expandThinkingByDefault")
        self.showCodeLineNumbers = defaults.object(forKey: "mac.showCodeLineNumbers") as? Bool ?? true
        self.enableDesktopNotifications = defaults.object(forKey: "mac.enableDesktopNotifications") as? Bool ?? true
        self.hideNotificationContent = defaults.bool(forKey: "mac.hideNotificationContent")
        self.confirmThreadArchive = defaults.bool(forKey: "mac.confirmThreadArchive")
        self.confirmThreadDelete = defaults.object(forKey: "mac.confirmThreadDelete") as? Bool ?? true

        let followUpRaw = defaults.string(forKey: "mac.followUpBehavior") ?? MacFollowUpBehavior.steer.rawValue
        self.followUpBehavior = MacFollowUpBehavior(rawValue: followUpRaw) ?? .steer

        let toolVisRaw = defaults.string(forKey: "mac.toolCallVisibility") ?? MacToolCallVisibility.showAll.rawValue
        self.toolCallVisibility = MacToolCallVisibility(rawValue: toolVisRaw) ?? .showAll

        let timeRaw = defaults.string(forKey: "mac.timestampFormat") ?? MacTimestampFormat.relative.rawValue
        self.timestampFormat = MacTimestampFormat(rawValue: timeRaw) ?? .relative

        self.autoCheckAppUpdates = defaults.object(forKey: "mac.autoCheckAppUpdates") as? Bool ?? false
        let storedRepo = defaults.string(forKey: "mac.updateGitHubRepo")?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.updateGitHubRepo = (storedRepo?.isEmpty == false ? storedRepo! : "pudding240611/zxcz-code")
    }

    func resetToDefaults() {
        appearanceMode = .dark
        accentPreset = .fox
        proseFontSize = 13.5
        codeFontSize = 12.0
        sendWithCommandEnter = false
        expandThinkingByDefault = false
        showCodeLineNumbers = true
        enableDesktopNotifications = true
        hideNotificationContent = false
        confirmThreadArchive = false
        confirmThreadDelete = true
        followUpBehavior = .steer
        toolCallVisibility = .showAll
        timestampFormat = .relative
        autoCheckAppUpdates = false
        updateGitHubRepo = "pudding240611/zxcz-code"
    }
}
