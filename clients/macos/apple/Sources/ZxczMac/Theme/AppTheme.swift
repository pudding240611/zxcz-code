import SwiftUI

/// Modern obsidian-shell + inset-canvas palette for Dark and Light macOS appearances.
struct AppTheme {
    let scheme: ColorScheme

    /// Outer frameless window shell behind the sidebar and inset floating canvas.
    var bgShell: Color {
        scheme == .dark ? Color(hex: 0x0A0B0D) : Color(hex: 0xECEEF2)
    }

    /// Sidebar seamlessly blends into the outer shell.
    var bgSidebar: Color {
        bgShell
    }

    /// Main inset rounded workspace canvas.
    var bgApp: Color {
        scheme == .dark ? Color(hex: 0x141518) : Color(hex: 0xFFFFFF)
    }

    /// Seamless canvas header matching the inset canvas surface.
    var bgHeader: Color {
        scheme == .dark ? Color(hex: 0x141518) : Color(hex: 0xFFFFFF)
    }

    /// Elevated cards, composer container, and interactive surfaces.
    var bgSurface: Color {
        scheme == .dark ? Color(hex: 0x1B1C21) : Color(hex: 0xF7F8FA)
    }

    /// Subtle pill fill, active sidebar selection, and hover surfaces.
    var bgSubtle: Color {
        scheme == .dark ? Color(hex: 0x23242B) : Color(hex: 0xEAECEF)
    }

    var bgCodeBlock: Color {
        scheme == .dark ? Color(hex: 0x111216) : Color(hex: 0xF5F6F8)
    }

    var bgCodeHeader: Color {
        scheme == .dark ? Color(hex: 0x191A20) : Color(hex: 0xECEEF2)
    }

    /// Crisp 1px hairline border around the inset floating canvas.
    var canvasBorder: Color {
        scheme == .dark ? Color.white.opacity(0.085) : Color.black.opacity(0.08)
    }

    var borderSubtle: Color {
        scheme == .dark ? Color.white.opacity(0.065) : Color.black.opacity(0.06)
    }

    var borderDefault: Color {
        scheme == .dark ? Color.white.opacity(0.11) : Color.black.opacity(0.10)
    }

    /// Signature warm orange accent for primary actions and attention badges.
    static let foxAccent = Color(hex: 0xF97316)

    @MainActor
    var accent: Color {
        MacPreferences.shared.accentPreset.color(for: scheme)
    }

    var folderBlue: Color {
        scheme == .dark ? Color(hex: 0x3B82F6) : Color(hex: 0x2563EB)
    }

    var doneGreen: Color {
        scheme == .dark ? Color(hex: 0x34D399) : Color(hex: 0x16A34A)
    }

    var codeInlineFg: Color {
        scheme == .dark ? Color(hex: 0xF2A27C) : Color(hex: 0xA8431C)
    }

    var codeInlineBg: Color {
        scheme == .dark ? Color(hex: 0xFF6A2B).opacity(0.14) : Color(hex: 0xF2581B).opacity(0.10)
    }

    var userBubbleBg: Color {
        scheme == .dark ? Color(hex: 0x1F2026) : Color(hex: 0xF3F4F6)
    }

    var userBubbleBorder: Color {
        scheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.07)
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
