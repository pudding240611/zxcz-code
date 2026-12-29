import SwiftUI

// MARK: - Design Tokens

enum AppSpacing {
    static let xxs: CGFloat = 2
    static let xs: CGFloat = 4
    static let sm: CGFloat = 8
    static let md: CGFloat = 12
    static let lg: CGFloat = 16
    static let xl: CGFloat = 24
}

enum AppRadius {
    static let xs: CGFloat = 4
    static let sm: CGFloat = 6
    static let md: CGFloat = 8
    static let lg: CGFloat = 12
    static let xl: CGFloat = 14
    static let pill: CGFloat = 999
}

enum AppTypography {
    static let windowTitle: Font = .system(size: 13.5, weight: .semibold)
    static let sectionTitle: Font = .system(size: 12.5, weight: .semibold)
    static let sectionLabel: Font = .system(size: 11, weight: .medium)
    static let body: Font = .system(size: 13, weight: .regular)
    static let bodyMedium: Font = .system(size: 13, weight: .medium)
    static let rowTitle: Font = .system(size: 12.5, weight: .regular)
    static let rowTitleActive: Font = .system(size: 12.5, weight: .medium)
    static let callout: Font = .system(size: 12, weight: .regular)
    static let calloutMedium: Font = .system(size: 12, weight: .medium)
    static let caption: Font = .system(size: 11, weight: .regular)
    static let captionMedium: Font = .system(size: 11, weight: .medium)
    static let micro: Font = .system(size: 10, weight: .medium)
    static let microSemibold: Font = .system(size: 9.5, weight: .semibold)
    static let monoCaption: Font = .system(size: 10.5, weight: .regular, design: .monospaced)
    static let monoMedium: Font = .system(size: 11, weight: .medium, design: .monospaced)
    static let monoBody: Font = .system(size: 12, weight: .regular, design: .monospaced)
}

// MARK: - App Theme

/// Semantic obsidian-shell + inset-canvas design system for Dark and Light macOS appearances.
/// Tuned for calm, high-contrast hierarchy inspired by Linear, Zed, Raycast, and Apple HIG.
struct AppTheme {
    let scheme: ColorScheme

    // MARK: Surface Scale

    /// Outer frameless window shell behind the sidebar and inset floating canvas.
    var bgShell: Color {
        scheme == .dark ? Color(hex: 0x0B0C0F) : Color(hex: 0xEBECEF)
    }

    /// Sidebar seamlessly blends into the outer shell.
    var bgSidebar: Color {
        bgShell
    }

    /// Main inset rounded workspace canvas.
    var canvas: Color {
        scheme == .dark ? Color(hex: 0x131418) : Color(hex: 0xFFFFFF)
    }

    /// Alias preserved for existing call sites.
    var bgApp: Color { canvas }

    /// Seamless canvas header matching the inset canvas surface.
    var bgHeader: Color { canvas }

    /// Primary card, composer, and panel surface.
    var surface: Color {
        scheme == .dark ? Color(hex: 0x1A1B20) : Color(hex: 0xF7F8FA)
    }

    /// Alias preserved for existing call sites.
    var bgSurface: Color { surface }

    /// Elevated floating surfaces (popovers, command palette, active segmented tab, floating cards).
    var elevated: Color {
        scheme == .dark ? Color(hex: 0x22242B) : Color(hex: 0xFFFFFF)
    }

    /// Subtle interactive hover fill.
    var hover: Color {
        scheme == .dark ? Color.white.opacity(0.05) : Color.black.opacity(0.04)
    }

    /// Active selection pill fill for sidebar rows and list items.
    var selected: Color {
        scheme == .dark ? Color.white.opacity(0.115) : Color.black.opacity(0.095)
    }

    /// Crisp border around selected pills to separate them clearly from hover fills.
    var selectedBorder: Color {
        scheme == .dark ? Color.white.opacity(0.11) : Color.black.opacity(0.10)
    }

    /// Stronger selection fill for prominent active controls.
    var selectedStrong: Color {
        scheme == .dark ? Color(hex: 0x282A33) : Color(hex: 0xE6E8EE)
    }

    /// Subtle pill fill and secondary control fill (preserved alias).
    var bgSubtle: Color {
        scheme == .dark ? Color(hex: 0x202229) : Color(hex: 0xECEEF2)
    }

    var bgCodeBlock: Color {
        scheme == .dark ? Color(hex: 0x0F1014) : Color(hex: 0xF6F7F9)
    }

    var bgCodeHeader: Color {
        scheme == .dark ? Color(hex: 0x17181E) : Color(hex: 0xEDEFF3)
    }

    // MARK: Border Scale

    /// Crisp 1px hairline border around the inset floating canvas.
    var canvasBorder: Color {
        scheme == .dark ? Color.white.opacity(0.085) : Color.black.opacity(0.085)
    }

    /// Ultra-subtle hairline divider for headers, toolbars, and quiet separation.
    var hairlineBorder: Color {
        scheme == .dark ? Color.white.opacity(0.06) : Color.black.opacity(0.06)
    }

    /// Standard subtle border for cards, pills, and inputs.
    var subtleBorder: Color {
        scheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.08)
    }

    /// Stronger border for hovered/focused controls and elevated popovers.
    var strongBorder: Color {
        scheme == .dark ? Color.white.opacity(0.14) : Color.black.opacity(0.14)
    }

    /// Preserved aliases for existing call sites.
    var borderSubtle: Color { hairlineBorder }
    var borderDefault: Color {
        scheme == .dark ? Color.white.opacity(0.115) : Color.black.opacity(0.105)
    }

    // MARK: Semantic Text Colors

    var textPrimary: Color {
        scheme == .dark ? Color(hex: 0xF2F3F5) : Color(hex: 0x141518)
    }

    var textSecondary: Color {
        scheme == .dark ? Color(hex: 0xA1A6B3) : Color(hex: 0x555B66)
    }

    var textTertiary: Color {
        scheme == .dark ? Color(hex: 0x6F7585) : Color(hex: 0x7E8594)
    }

    var textQuaternary: Color {
        scheme == .dark ? Color(hex: 0x4E5361) : Color(hex: 0xA2A8B5)
    }

    // MARK: Accent & Semantic Status Colors

    /// Signature warm orange accent for primary actions and attention badges.
    static let foxAccent = Color(hex: 0xF97316)

    @MainActor
    var accent: Color {
        MacPreferences.shared.accentPreset.color(for: scheme)
    }

    @MainActor
    var accentSoft: Color {
        accent.opacity(scheme == .dark ? 0.14 : 0.11)
    }

    @MainActor
    var accentBorder: Color {
        accent.opacity(scheme == .dark ? 0.34 : 0.28)
    }

    /// High-contrast (>= 4.5:1 WCAG AA) accent foreground for text/labels on `accentSoft` pills across all 5 presets.
    @MainActor
    var accentText: Color {
        switch MacPreferences.shared.accentPreset {
        case .fox:     scheme == .dark ? Color(hex: 0xFDBA74) : Color(hex: 0x9A3412)
        case .blue:    scheme == .dark ? Color(hex: 0x93C5FD) : Color(hex: 0x1D4ED8)
        case .emerald: scheme == .dark ? Color(hex: 0x6EE7B7) : Color(hex: 0x166534)
        case .violet:  scheme == .dark ? Color(hex: 0xDDD6FE) : Color(hex: 0x5B21B6)
        case .rose:    scheme == .dark ? Color(hex: 0xFDA4AF) : Color(hex: 0x9F1239)
        }
    }

    /// High-contrast solid fill for primary CTA pills/buttons paired with `accentOnSolid` (>= 5.0:1 across all 5 presets).
    @MainActor
    var accentSolidFill: Color {
        if scheme == .dark { return accent }
        switch MacPreferences.shared.accentPreset {
        case .fox:     return Color(hex: 0xC2410C)
        case .blue:    return Color(hex: 0x1D4ED8)
        case .emerald: return Color(hex: 0x15803D)
        case .violet:  return Color(hex: 0x6D28D9)
        case .rose:    return Color(hex: 0xBE123C)
        }
    }

    /// High-contrast (>= 5.0:1) foreground for text/icons rendered on `accentSolidFill` across all 5 presets.
    @MainActor
    var accentOnSolid: Color {
        if scheme == .light { return Color.white }
        switch MacPreferences.shared.accentPreset {
        case .fox:     return Color(hex: 0x111318)
        case .blue:    return Color(hex: 0x0B1220)
        case .emerald: return Color(hex: 0x052E16)
        case .violet:  return Color(hex: 0x1E1038)
        case .rose:    return Color(hex: 0x2A0810)
        }
    }

    var folderBlue: Color {
        scheme == .dark ? Color(hex: 0x5B9BFF) : Color(hex: 0x2563EB)
    }

    var doneGreen: Color {
        scheme == .dark ? Color(hex: 0x34D399) : Color(hex: 0x15803D)
    }

    var statusRunning: Color { doneGreen }

    var statusSuccess: Color { doneGreen }

    var statusWarning: Color {
        scheme == .dark ? Color(hex: 0xF59E0B) : Color(hex: 0xD97706)
    }

    var statusDanger: Color {
        scheme == .dark ? Color(hex: 0xF87171) : Color(hex: 0xDC2626)
    }

    var statusInfo: Color {
        scheme == .dark ? Color(hex: 0x38BDF8) : Color(hex: 0x0284C7)
    }

    // High-contrast (>= 4.5:1 WCAG AA) foreground colors for small status text and tinted pills.
    var statusRunningText: Color {
        scheme == .dark ? Color(hex: 0x6EE7B7) : Color(hex: 0x166534)
    }

    var statusSuccessText: Color { statusRunningText }

    var statusWarningText: Color {
        scheme == .dark ? Color(hex: 0xFCD34D) : Color(hex: 0x78350F)
    }

    var statusDangerText: Color {
        scheme == .dark ? Color(hex: 0xFCA5A5) : Color(hex: 0x991B1B)
    }

    var statusInfoText: Color {
        scheme == .dark ? Color(hex: 0x7DD3FC) : Color(hex: 0x075985)
    }

    /// High-contrast (>= 5.1:1 with white text) solid attention badge fill for counts.
    var attentionBadgeBg: Color {
        Color(hex: 0xC2410C)
    }

    var attentionBadgeFg: Color {
        Color.white
    }

    // MARK: Inline Code & Bubbles

    var codeInlineFg: Color {
        scheme == .dark ? Color(hex: 0xE2E5EC) : Color(hex: 0x1F2937)
    }

    var codeInlineBg: Color {
        scheme == .dark ? Color.white.opacity(0.065) : Color.black.opacity(0.05)
    }

    var userBubbleBg: Color {
        scheme == .dark ? Color(hex: 0x1E2027) : Color(hex: 0xF2F4F7)
    }

    var userBubbleBorder: Color {
        scheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.075)
    }

    // MARK: Shadows

    var canvasShadow: Color {
        Color.black.opacity(scheme == .dark ? 0.36 : 0.065)
    }

    var cardShadow: Color {
        Color.black.opacity(scheme == .dark ? 0.28 : 0.07)
    }

    var activeTabShadow: Color {
        Color.black.opacity(scheme == .dark ? 0.26 : 0.08)
    }
}

// MARK: - Reusable Interactive Primitives

/// Quiet toolbar icon button: transparent at rest, subtle hover fill, clear active state.
struct QuietIconButtonStyle: ButtonStyle {
    var isActive: Bool = false
    var size: CGFloat = 26
    var cornerRadius: CGFloat = AppRadius.sm

    func makeBody(configuration: Configuration) -> some View {
        QuietIconButtonBody(
            configuration: configuration,
            isActive: isActive,
            size: size,
            cornerRadius: cornerRadius
        )
    }
}

private struct QuietIconButtonBody: View {
    @Environment(\.colorScheme) private var colorScheme
    @State private var isHovered = false
    let configuration: ButtonStyle.Configuration
    let isActive: Bool
    let size: CGFloat
    let cornerRadius: CGFloat

    var body: some View {
        let theme = AppTheme(scheme: colorScheme)
        configuration.label
            .frame(width: size, height: size)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(
                        isActive
                            ? theme.accentSoft
                            : (configuration.isPressed
                                ? theme.selected
                                : (isHovered ? theme.hover : Color.clear))
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(
                        isActive ? theme.accentBorder : Color.clear,
                        lineWidth: 0.75
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .onHover { hovering in
                isHovered = hovering
            }
    }
}

/// Interactive row background for sidebar items and list rows with crisp hover + selected states.
struct InteractiveRowBackground: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @State private var isHovered = false
    let isSelected: Bool
    var cornerRadius: CGFloat = AppRadius.md

    func body(content: Content) -> some View {
        let theme = AppTheme(scheme: colorScheme)
        content
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(
                        isSelected
                            ? theme.selected
                            : (isHovered ? theme.hover : Color.clear)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(
                        isSelected ? theme.selectedBorder : Color.clear,
                        lineWidth: 0.75
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .onHover { hovering in
                isHovered = hovering
            }
    }
}

extension View {
    func interactiveRowBackground(isSelected: Bool, cornerRadius: CGFloat = AppRadius.md) -> some View {
        modifier(InteractiveRowBackground(isSelected: isSelected, cornerRadius: cornerRadius))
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
