import SwiftUI

/// Cohesive Kettu-inspired stepped surface and accent palette for Dark and Light macOS appearances.
struct AppTheme {
    let scheme: ColorScheme

    var bgApp: Color {
        scheme == .dark ? Color(hex: 0x141416) : Color(hex: 0xFFFFFF)
    }

    var bgSidebar: Color {
        scheme == .dark ? Color(hex: 0x0E0E10) : Color(hex: 0xF8F8F8)
    }

    var bgHeader: Color {
        scheme == .dark ? Color(hex: 0x161619) : Color(hex: 0xFAFAFB)
    }

    var bgSurface: Color {
        scheme == .dark ? Color(hex: 0x212124) : Color(hex: 0xFFFFFF)
    }

    var bgSubtle: Color {
        scheme == .dark ? Color(hex: 0x2A2A2D) : Color(hex: 0xF4F4F5)
    }

    var bgCodeBlock: Color {
        scheme == .dark ? Color(hex: 0x1B1B1F) : Color(hex: 0xF5F5F7)
    }

    var bgCodeHeader: Color {
        scheme == .dark ? Color(hex: 0x222227) : Color(hex: 0xECEEF2)
    }

    var borderSubtle: Color {
        scheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.07)
    }

    var borderDefault: Color {
        scheme == .dark ? Color.white.opacity(0.12) : Color.black.opacity(0.11)
    }

    /// Signature warm fox orange accent for primary actions, active states, and inline code.
    static let foxAccent = Color(hex: 0xF2581B)

    @MainActor
    var accent: Color {
        MacPreferences.shared.accentPreset.color(for: scheme)
    }

    var doneGreen: Color {
        scheme == .dark ? Color(hex: 0x34D399) : Color(hex: 0x22A06B)
    }

    var codeInlineFg: Color {
        scheme == .dark ? Color(hex: 0xF2A27C) : Color(hex: 0xA8431C)
    }

    var codeInlineBg: Color {
        scheme == .dark ? Color(hex: 0xFF6A2B).opacity(0.14) : Color(hex: 0xF2581B).opacity(0.10)
    }

    var userBubbleBg: Color {
        scheme == .dark ? Color(hex: 0x232328) : Color(hex: 0xF3F4F6)
    }

    var userBubbleBorder: Color {
        scheme == .dark ? Color.white.opacity(0.10) : Color.black.opacity(0.08)
    }
}

extension Color {
    init(hex: UInt32, opacity: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: opacity)
    }
}
