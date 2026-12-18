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

enum MacAccentPreset: String, CaseIterable, Identifiable {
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
    }
}
