import AppKit
import SwiftUI

extension ThemeRGB {
    var swiftUIColor: Color { Color(hex: hex) }
    var nsColor: NSColor {
        NSColor(srgbRed: CGFloat(r), green: CGFloat(g), blue: CGFloat(b), alpha: 1.0)
    }
}

extension ThemeSyntaxPalette {
    var asHighlighterPalette: CodeSyntaxHighlighter.CustomPalette {
        CodeSyntaxHighlighter.CustomPalette(
            plain: plain.hex,
            keyword: keyword.hex,
            string: string.hex,
            comment: comment.hex,
            number: number.hex,
            type: type.hex,
            function: function.hex,
            property: property.hex,
            flag: flag.hex,
            diffAdd: diffAdd.hex,
            diffRemove: diffRemove.hex,
            diffHunk: diffHunk.hex
        )
    }
}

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
    let palette: ThemeVariantPalette

    @MainActor
    init(scheme: ColorScheme) {
        self.scheme = scheme
        self.palette = MacPreferences.shared.activePalette(isDark: scheme == .dark)
    }

    nonisolated init(scheme: ColorScheme, palette: ThemeVariantPalette) {
        self.scheme = scheme
        self.palette = palette
    }

    // MARK: Surface Scale

    /// Outer frameless window shell behind the sidebar and inset floating canvas.
    var bgShell: Color { palette.bgShell.swiftUIColor }

    /// Sidebar seamlessly blends into the outer shell.
    var bgSidebar: Color { bgShell }

    /// Main inset rounded workspace canvas.
    var canvas: Color { palette.canvas.swiftUIColor }

    /// Alias preserved for existing call sites.
    var bgApp: Color { canvas }

    /// Unified workbench header chrome matching the sidebar shell (`#181818` in VS Code Dark Modern).
    var bgHeader: Color { bgShell }

    /// Primary card, composer, and panel surface.
    var surface: Color { palette.surface.swiftUIColor }

    /// Alias preserved for existing call sites.
    var bgSurface: Color { surface }

    /// Elevated floating surfaces (popovers, command palette, active segmented tab, floating cards).
    var elevated: Color { palette.elevated.swiftUIColor }

    /// Subtle interactive hover fill.
    var hover: Color {
        scheme == .dark ? Color.white.opacity(0.045) : Color.black.opacity(0.04)
    }

    /// Active selection pill fill for sidebar rows and list items.
    var selected: Color {
        scheme == .dark ? Color.white.opacity(0.10) : Color.black.opacity(0.085)
    }

    /// Crisp border around selected pills to separate them clearly from hover fills.
    var selectedBorder: Color {
        scheme == .dark ? Color.white.opacity(0.095) : Color.black.opacity(0.095)
    }

    /// Stronger selection fill for prominent active controls.
    var selectedStrong: Color { palette.selectedStrong.swiftUIColor }

    /// Subtle pill fill and secondary control fill (preserved alias).
    var bgSubtle: Color { palette.bgSubtle.swiftUIColor }

    var bgCodeBlock: Color { palette.bgCodeBlock.swiftUIColor }

    var bgCodeHeader: Color { palette.bgCodeHeader.swiftUIColor }

    // MARK: Border Scale (Crisp VS Code Modern 1px structural geometry)

    /// Crisp 1px hairline border around structural splits.
    var canvasBorder: Color {
        scheme == .dark ? Color.white.opacity(0.095) : Color.black.opacity(0.10)
    }

    /// Crisp hairline divider for headers, sidebar split, and status bar (`#2B2B2B` on `#181818`).
    var hairlineBorder: Color {
        scheme == .dark ? Color.white.opacity(0.085) : Color.black.opacity(0.095)
    }

    /// Standard crisp border for cards, code blocks, and inputs.
    var subtleBorder: Color {
        scheme == .dark ? Color.white.opacity(0.10) : Color.black.opacity(0.105)
    }

    /// Stronger border for hovered/focused controls and elevated popovers.
    var strongBorder: Color {
        scheme == .dark ? Color.white.opacity(0.20) : Color.black.opacity(0.18)
    }

    /// Preserved aliases for existing call sites.
    var borderSubtle: Color { hairlineBorder }
    var borderDefault: Color {
        scheme == .dark ? Color.white.opacity(0.14) : Color.black.opacity(0.13)
    }

    // MARK: Semantic Text Colors

    /// Headings and emphasized labels.
    var textEmphasis: Color { palette.textEmphasis.swiftUIColor }

    /// Primary UI chrome labels.
    var textPrimary: Color { palette.textPrimary.swiftUIColor }

    /// Long-form body prose.
    var textBody: Color { palette.textBody.swiftUIColor }

    var textSecondary: Color { palette.textSecondary.swiftUIColor }

    var textTertiary: Color { palette.textTertiary.swiftUIColor }

    var textQuaternary: Color { palette.textQuaternary.swiftUIColor }

    // MARK: Accent & Semantic Status Colors

    /// Signature warm orange accent for primary actions and attention badges.
    static let foxAccent = Color(hex: 0xE88352)

    var accent: Color { palette.accent.swiftUIColor }

    var accentSoft: Color {
        accent.opacity(scheme == .dark ? 0.14 : 0.11)
    }

    var accentBorder: Color {
        accent.opacity(scheme == .dark ? 0.34 : 0.28)
    }

    /// High-contrast (>= 4.5:1 WCAG AA) accent foreground for text/labels on `accentSoft` pills.
    var accentText: Color { palette.accentText.swiftUIColor }

    /// High-contrast solid fill for primary CTA pills/buttons paired with `accentOnSolid`.
    var accentSolidFill: Color {
        if scheme == .dark { return accent }
        return palette.accent.mixed(with: ThemeRGB(0x000000), amount: 0.14).swiftUIColor
    }

    /// High-contrast foreground for text/icons rendered on `accentSolidFill`.
    var accentOnSolid: Color { palette.accentOnSolid.swiftUIColor }

    var folderBlue: Color { palette.folderBlue.swiftUIColor }

    var doneGreen: Color { palette.doneGreen.swiftUIColor }

    var statusRunning: Color { doneGreen }

    var statusSuccess: Color { doneGreen }

    var statusWarning: Color { palette.statusWarning.swiftUIColor }

    var statusDanger: Color { palette.statusDanger.swiftUIColor }

    var statusInfo: Color { palette.statusInfo.swiftUIColor }

    // High-contrast (>= 4.5:1 WCAG AA) foreground colors for small status text and tinted pills.
    var statusRunningText: Color { palette.statusRunningText.swiftUIColor }

    var statusSuccessText: Color { statusRunningText }

    var statusWarningText: Color { palette.statusWarningText.swiftUIColor }

    var statusDangerText: Color { palette.statusDangerText.swiftUIColor }

    var statusInfoText: Color { palette.statusInfoText.swiftUIColor }

    /// High-contrast (>= 5.1:1 with white text) solid attention badge fill for counts.
    var attentionBadgeBg: Color {
        Color(hex: 0xC2410C)
    }

    var attentionBadgeFg: Color {
        Color.white
    }

    // MARK: Inline Code & Bubbles

    var codeInlineFg: Color { palette.codeInlineFg.swiftUIColor }

    var codeInlineBg: Color {
        scheme == .dark ? Color.white.opacity(0.055) : Color.black.opacity(0.045)
    }

    var userBubbleBg: Color { palette.userBubbleBg.swiftUIColor }

    var userBubbleBorder: Color {
        scheme == .dark ? Color.white.opacity(0.075) : Color.black.opacity(0.075)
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
