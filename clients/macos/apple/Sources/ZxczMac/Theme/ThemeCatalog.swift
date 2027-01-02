import Foundation

// MARK: - Core sRGB Color Math (Pure Foundation, Sendable)

struct ThemeRGB: Codable, Equatable, Hashable, Sendable {
    let hex: UInt32

    init(_ hex: UInt32) {
        self.hex = hex & 0x00FF_FFFF
    }

    init(r: Double, g: Double, b: Double) {
        let ri = UInt32(max(0, min(255, Int((r * 255.0).rounded()))))
        let gi = UInt32(max(0, min(255, Int((g * 255.0).rounded()))))
        let bi = UInt32(max(0, min(255, Int((b * 255.0).rounded()))))
        self.hex = (ri << 16) | (gi << 8) | bi
    }

    var rByte: UInt8 { UInt8((hex >> 16) & 0xFF) }
    var gByte: UInt8 { UInt8((hex >> 8) & 0xFF) }
    var bByte: UInt8 { UInt8(hex & 0xFF) }

    var r: Double { Double(rByte) / 255.0 }
    var g: Double { Double(gByte) / 255.0 }
    var b: Double { Double(bByte) / 255.0 }

    var hexString: String {
        String(format: "#%02x%02x%02x", rByte, gByte, bByte)
    }

    var relativeLuminance: Double {
        func linearize(_ c: Double) -> Double {
            c <= 0.04045 ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
    }

    var isDarkSurface: Bool {
        relativeLuminance < 0.179
    }

    func contrastRatio(with other: ThemeRGB) -> Double {
        let l1 = relativeLuminance
        let l2 = other.relativeLuminance
        return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
    }

    func mixed(with other: ThemeRGB, amount: Double) -> ThemeRGB {
        let t = max(0.0, min(1.0, amount))
        return ThemeRGB(
            r: r + (other.r - r) * t,
            g: g + (other.g - g) * t,
            b: b + (other.b - b) * t
        )
    }

    func flattened(over background: ThemeRGB, alpha: Double) -> ThemeRGB {
        let a = max(0.0, min(1.0, alpha))
        if a >= 0.999 { return self }
        return background.mixed(with: self, amount: a)
    }

    /// Shifts this color toward white or dark ink along a gentle neutral ramp so its WCAG contrast
    /// against `background` sits inside `[minRatio, maxRatio]` (avoiding both unreadable text and glare).
    func clampedContrast(against background: ThemeRGB, minRatio: Double, maxRatio: Double) -> ThemeRGB {
        let current = contrastRatio(with: background)
        let bgDark = background.isDarkSurface

        if current < minRatio {
            let target = bgDark ? ThemeRGB(0xECEDF2) : ThemeRGB(0x14161A)
            var lo = 0.0, hi = 1.0
            for _ in 0..<14 {
                let mid = (lo + hi) * 0.5
                if mixed(with: target, amount: mid).contrastRatio(with: background) >= minRatio {
                    hi = mid
                } else {
                    lo = mid
                }
            }
            return mixed(with: target, amount: hi)
        }

        if current > maxRatio {
            var lo = 0.0, hi = 0.45
            for _ in 0..<14 {
                let mid = (lo + hi) * 0.5
                if mixed(with: background, amount: mid).contrastRatio(with: background) <= maxRatio {
                    hi = mid
                } else {
                    lo = mid
                }
            }
            return mixed(with: background, amount: hi)
        }

        return self
    }

    /// Parses `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`, `rgb(...)`, and CSS `color(srgb|display-p3 ...)`.
    static func parse(_ raw: String?) -> (rgb: ThemeRGB, alpha: Double)? {
        guard let raw else { return nil }
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }

        if s.lowercased().hasPrefix("color(") {
            return parseColorFunction(s)
        }
        if s.lowercased().hasPrefix("rgb") {
            return parseRgbFunction(s)
        }

        let hexPart = s.hasPrefix("#") ? String(s.dropFirst()) : s
        let chars = Array(hexPart)
        func hexVal(_ str: String) -> UInt8? { UInt8(str, radix: 16) }

        switch chars.count {
        case 3, 4:
            guard let r = hexVal(String([chars[0], chars[0]])),
                  let g = hexVal(String([chars[1], chars[1]])),
                  let b = hexVal(String([chars[2], chars[2]])) else { return nil }
            let a: Double
            if chars.count == 4 {
                guard let ab = hexVal(String([chars[3], chars[3]])) else { return nil }
                a = Double(ab) / 255.0
            } else {
                a = 1.0
            }
            return (ThemeRGB((UInt32(r) << 16) | (UInt32(g) << 8) | UInt32(b)), a)
        case 6, 8:
            guard let r = hexVal(String(chars[0...1])),
                  let g = hexVal(String(chars[2...3])),
                  let b = hexVal(String(chars[4...5])) else { return nil }
            let a: Double
            if chars.count == 8 {
                guard let ab = hexVal(String(chars[6...7])) else { return nil }
                a = Double(ab) / 255.0
            } else {
                a = 1.0
            }
            return (ThemeRGB((UInt32(r) << 16) | (UInt32(g) << 8) | UInt32(b)), a)
        default:
            return nil
        }
    }

    private static func parseRgbFunction(_ raw: String) -> (rgb: ThemeRGB, alpha: Double)? {
        guard let open = raw.firstIndex(of: "("), let close = raw.lastIndex(of: ")"), open < close else { return nil }
        let inner = String(raw[raw.index(after: open)..<close])
            .replacingOccurrences(of: "/", with: " ")
            .replacingOccurrences(of: ",", with: " ")
        let parts = inner.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard parts.count >= 3 else { return nil }
        func parseByte(_ token: String) -> Double? {
            if token.hasSuffix("%"), let v = Double(token.dropLast()) { return v / 100.0 }
            if let v = Double(token) { return v / 255.0 }
            return nil
        }
        guard let r = parseByte(parts[0]), let g = parseByte(parts[1]), let b = parseByte(parts[2]) else { return nil }
        let alpha: Double
        if parts.count >= 4 {
            let tok = parts[3]
            if tok.hasSuffix("%"), let v = Double(tok.dropLast()) { alpha = v / 100.0 }
            else if let v = Double(tok) { alpha = v }
            else { return nil }
        } else {
            alpha = 1.0
        }
        return (ThemeRGB(r: r, g: g, b: b), max(0, min(1, alpha)))
    }

    private static func parseColorFunction(_ raw: String) -> (rgb: ThemeRGB, alpha: Double)? {
        guard let open = raw.firstIndex(of: "("), let close = raw.lastIndex(of: ")"), open < close else { return nil }
        let body = String(raw[raw.index(after: open)..<close]).trimmingCharacters(in: .whitespacesAndNewlines)
        let slashSplit = body.split(separator: "/", maxSplits: 1).map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
        let tokens = slashSplit[0].split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard tokens.count == 4 else { return nil }
        let space = tokens[0].lowercased()
        guard space == "srgb" || space == "display-p3" else { return nil }
        func parseUnit(_ t: String) -> Double? {
            if t.hasSuffix("%"), let v = Double(t.dropLast()) { return v / 100.0 }
            return Double(t)
        }
        guard let c1 = parseUnit(tokens[1]), let c2 = parseUnit(tokens[2]), let c3 = parseUnit(tokens[3]) else { return nil }
        let alpha: Double
        if slashSplit.count == 2 {
            guard let a = parseUnit(slashSplit[1]) else { return nil }
            alpha = max(0, min(1, a))
        } else {
            alpha = 1.0
        }
        if space == "srgb" {
            return (ThemeRGB(r: c1, g: c2, b: c3), alpha)
        }
        func decode(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        func encode(_ v: Double) -> Double {
            let clamped = max(0, min(1, v))
            return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * pow(clamped, 1.0 / 2.4) - 0.055
        }
        let lr = decode(c1), lg = decode(c2), lb = decode(c3)
        let sr = encode(1.2249401762805 * lr - 0.2249401762805 * lg)
        let sg = encode(-0.042056961239 * lr + 1.042056961239 * lg)
        let sb = encode(-0.0196375547643 * lr - 0.0786360655012 * lg + 1.0982736202656 * lb)
        return (ThemeRGB(r: sr, g: sg, b: sb), alpha)
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let str = try? container.decode(String.self), let parsed = ThemeRGB.parse(str) {
            self.hex = parsed.rgb.hex
            return
        }
        let intVal = try container.decode(UInt32.self)
        self.hex = intVal & 0x00FF_FFFF
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(hexString)
    }
}

// MARK: - Syntax & Variant Palettes

struct ThemeSyntaxPalette: Codable, Equatable, Hashable, Sendable {
    let plain: ThemeRGB
    let keyword: ThemeRGB
    let string: ThemeRGB
    let comment: ThemeRGB
    let number: ThemeRGB
    let type: ThemeRGB
    let function: ThemeRGB
    let property: ThemeRGB
    let flag: ThemeRGB
    let diffAdd: ThemeRGB
    let diffRemove: ThemeRGB
    let diffHunk: ThemeRGB

    static let defaultDark = ThemeSyntaxPalette(
        plain: ThemeRGB(0xCCD1DE),
        keyword: ThemeRGB(0xBA99EB),
        string: ThemeRGB(0x94C480),
        comment: ThemeRGB(0x737D91),
        number: ThemeRGB(0xE0A670),
        type: ThemeRGB(0x7AC4DB),
        function: ThemeRGB(0x82ADEB),
        property: ThemeRGB(0x8CC7E6),
        flag: ThemeRGB(0xDE808A),
        diffAdd: ThemeRGB(0x7AC78C),
        diffRemove: ThemeRGB(0xE07D85),
        diffHunk: ThemeRGB(0xBA99EB)
    )

    static let defaultLight = ThemeSyntaxPalette(
        plain: ThemeRGB(0x242933),
        keyword: ThemeRGB(0x9E24AD),
        string: ThemeRGB(0x1F8038),
        comment: ThemeRGB(0x737D8C),
        number: ThemeRGB(0xB85C0F),
        type: ThemeRGB(0x0F7594),
        function: ThemeRGB(0x2461C7),
        property: ThemeRGB(0x1A758F),
        flag: ThemeRGB(0xBD3842),
        diffAdd: ThemeRGB(0x1A853D),
        diffRemove: ThemeRGB(0xC22E38),
        diffHunk: ThemeRGB(0x8542C2)
    )
}

struct ThemeVariantPalette: Codable, Equatable, Hashable, Sendable {
    let isDark: Bool

    // Surface scale
    let bgShell: ThemeRGB
    let canvas: ThemeRGB
    let surface: ThemeRGB
    let elevated: ThemeRGB
    let selectedStrong: ThemeRGB
    let bgSubtle: ThemeRGB
    let bgCodeBlock: ThemeRGB
    let bgCodeHeader: ThemeRGB
    let userBubbleBg: ThemeRGB

    // Text hierarchy
    let textEmphasis: ThemeRGB
    let textPrimary: ThemeRGB
    let textBody: ThemeRGB
    let textSecondary: ThemeRGB
    let textTertiary: ThemeRGB
    let textQuaternary: ThemeRGB
    let codeInlineFg: ThemeRGB

    // Theme default accent & link
    let accent: ThemeRGB
    let accentText: ThemeRGB
    let accentOnSolid: ThemeRGB
    let link: ThemeRGB

    // Semantic statuses
    let folderBlue: ThemeRGB
    let doneGreen: ThemeRGB
    let statusWarning: ThemeRGB
    let statusDanger: ThemeRGB
    let statusInfo: ThemeRGB
    let statusRunningText: ThemeRGB
    let statusWarningText: ThemeRGB
    let statusDangerText: ThemeRGB
    let statusInfoText: ThemeRGB

    // Syntax highlighting
    let syntax: ThemeSyntaxPalette

    var digest: UInt64 {
        var h: UInt64 = 0xcbf2_9ce4_8422_2325
        let prime: UInt64 = 0x0000_0100_0000_01b3
        func mix(_ v: UInt32) { h ^= UInt64(v); h &*= prime }
        mix(isDark ? 1 : 2)
        mix(bgShell.hex); mix(canvas.hex); mix(surface.hex); mix(elevated.hex)
        mix(bgCodeBlock.hex); mix(userBubbleBg.hex)
        mix(textEmphasis.hex); mix(textPrimary.hex); mix(textBody.hex)
        mix(textSecondary.hex); mix(textTertiary.hex); mix(codeInlineFg.hex)
        mix(accent.hex); mix(link.hex)
        mix(syntax.plain.hex); mix(syntax.keyword.hex); mix(syntax.string.hex)
        mix(syntax.comment.hex); mix(syntax.function.hex)
        return h == 0 ? 1 : h
    }

    var proseContrastRatio: Double { textBody.contrastRatio(with: canvas) }
    var headingContrastRatio: Double { textEmphasis.contrastRatio(with: canvas) }
    var linkContrastRatio: Double { link.contrastRatio(with: canvas) }
}

enum ThemeGroup: String, Codable, CaseIterable, Sendable {
    case modern
    case ide
    case eyeCare
    case atmosphere
    case custom

    var label: String {
        switch self {
        case .modern: "Modern"
        case .ide: "Classic IDE"
        case .eyeCare: "Eye Care"
        case .atmosphere: "Atmosphere & Paper"
        case .custom: "Imported"
        }
    }
}

enum ThemeImportFormat: String, Codable, Sendable {
    case builtIn
    case vscode
    case zed
    case zxczV1
    case ghostty

    var badge: String {
        switch self {
        case .builtIn: "Built-in"
        case .vscode: "VS Code"
        case .zed: "Zed"
        case .zxczV1: "zxcz v1"
        case .ghostty: "Ghostty"
        }
    }
}

struct AppThemeDefinition: Codable, Equatable, Identifiable, Sendable {
    let id: String
    var name: String
    var subtitle: String
    var group: ThemeGroup
    var sourceFormat: ThemeImportFormat
    var primaryAppearance: String // "dual", "dark", or "light"
    var dark: ThemeVariantPalette
    var light: ThemeVariantPalette

    func palette(isDark: Bool) -> ThemeVariantPalette {
        isDark ? dark : light
    }
}

// MARK: - Palette Synthesizer & Contrast Guard

enum ThemePaletteSynthesizer {
    struct Inputs {
        var isDark: Bool
        var canvas: ThemeRGB
        var bgShell: ThemeRGB?
        var surface: ThemeRGB?
        var elevated: ThemeRGB?
        var selectedStrong: ThemeRGB? = nil
        var bgCodeBlock: ThemeRGB?
        var textPrimary: ThemeRGB?
        var textBody: ThemeRGB?
        var textEmphasis: ThemeRGB?
        var textSecondary: ThemeRGB?
        var accent: ThemeRGB
        var link: ThemeRGB?
        var folderBlue: ThemeRGB?
        var doneGreen: ThemeRGB?
        var statusWarning: ThemeRGB?
        var statusDanger: ThemeRGB?
        var statusInfo: ThemeRGB?
        var syntax: ThemeSyntaxPalette?
    }

    static func build(_ input: Inputs) -> ThemeVariantPalette {
        let isDark = input.isDark
        let canvas = input.canvas
        let white = ThemeRGB(0xFFFFFF)
        let black = ThemeRGB(0x000000)

        let bgShell = input.bgShell ?? (isDark ? canvas.mixed(with: black, amount: 0.24) : canvas.mixed(with: ThemeRGB(0xD8DCE4), amount: 0.22))
        let surface = input.surface ?? (isDark ? canvas.mixed(with: white, amount: 0.045) : canvas.mixed(with: ThemeRGB(0xE8EBF0), amount: 0.28))
        let elevated = input.elevated ?? (isDark ? canvas.mixed(with: white, amount: 0.09) : white)
        let selectedStrong = input.selectedStrong ?? (isDark ? canvas.mixed(with: white, amount: 0.13) : canvas.mixed(with: ThemeRGB(0xD5DAE3), amount: 0.42))
        let bgSubtle = isDark ? canvas.mixed(with: white, amount: 0.07) : canvas.mixed(with: ThemeRGB(0xE2E6EE), amount: 0.45)
        let bgCodeBlock = input.bgCodeBlock ?? (isDark ? canvas.mixed(with: black, amount: 0.18) : canvas.mixed(with: ThemeRGB(0xE6E9F0), amount: 0.30))
        let bgCodeHeader = isDark ? bgCodeBlock.mixed(with: white, amount: 0.045) : bgCodeBlock.mixed(with: ThemeRGB(0xD6DBE4), amount: 0.35)
        let userBubbleBg = isDark ? canvas.mixed(with: white, amount: 0.065) : canvas.mixed(with: ThemeRGB(0xE4E8F0), amount: 0.48)

        let rawBody = input.textBody ?? input.textPrimary ?? (isDark ? ThemeRGB(0xCBD0DA) : ThemeRGB(0x2B303A))
        let textBody = rawBody.clampedContrast(
            against: canvas,
            minRatio: isDark ? 8.2 : 8.5,
            maxRatio: isDark ? 12.6 : 13.8
        )
        let rawEmphasis = input.textEmphasis ?? (isDark ? textBody.mixed(with: white, amount: 0.28) : textBody.mixed(with: black, amount: 0.25))
        let textEmphasis = rawEmphasis.clampedContrast(
            against: canvas,
            minRatio: isDark ? 11.2 : 12.5,
            maxRatio: isDark ? 14.8 : 16.5
        )
        let rawPrimary = input.textPrimary ?? textBody.mixed(with: textEmphasis, amount: 0.62)
        let textPrimary = rawPrimary.clampedContrast(
            against: canvas,
            minRatio: isDark ? 9.8 : 10.5,
            maxRatio: isDark ? 14.0 : 15.8
        )

        let rawSecondary = input.textSecondary ?? textBody.mixed(with: canvas, amount: 0.34)
        let textSecondary = rawSecondary.clampedContrast(against: canvas, minRatio: 4.8, maxRatio: 7.4)
        let textTertiary = textSecondary.mixed(with: canvas, amount: 0.34).clampedContrast(against: canvas, minRatio: 3.1, maxRatio: 4.6)
        let textQuaternary = textTertiary.mixed(with: canvas, amount: 0.36)
        let syntax = input.syntax ?? (isDark ? .defaultDark : .defaultLight)
        let rawInlineCode = isDark
            ? syntax.number.mixed(with: textBody, amount: 0.38)
            : syntax.string.mixed(with: textPrimary, amount: 0.28)
        let codeInlineFg = rawInlineCode.clampedContrast(
            against: canvas,
            minRatio: isDark ? 6.8 : 5.6,
            maxRatio: isDark ? 11.8 : 12.2
        )

        let accent = input.accent.clampedContrast(
            against: canvas,
            minRatio: isDark ? 4.8 : 4.2,
            maxRatio: isDark ? 9.5 : 10.5
        )
        let accentText = (isDark ? accent.mixed(with: white, amount: 0.28) : accent.mixed(with: black, amount: 0.22))
            .clampedContrast(against: surface, minRatio: 5.0, maxRatio: 11.5)
        let accentOnSolid: ThemeRGB = {
            let darkInk = ThemeRGB(0x111318)
            return accent.contrastRatio(with: darkInk) >= accent.contrastRatio(with: white) ? darkInk : white
        }()
        let rawLink = input.link ?? (isDark ? accent.mixed(with: textBody, amount: 0.16) : accent)
        let link = rawLink.clampedContrast(
            against: canvas,
            minRatio: isDark ? 5.6 : 4.8,
            maxRatio: isDark ? 9.2 : 10.0
        )

        let folderBlue = input.folderBlue ?? (isDark ? ThemeRGB(0x6EA5F5) : ThemeRGB(0x2563EB))
        let doneGreen = input.doneGreen ?? (isDark ? ThemeRGB(0x5BC299) : ThemeRGB(0x15803D))
        let statusWarning = input.statusWarning ?? (isDark ? ThemeRGB(0xE6A94D) : ThemeRGB(0xD97706))
        let statusDanger = input.statusDanger ?? (isDark ? ThemeRGB(0xE57A7A) : ThemeRGB(0xDC2626))
        let statusInfo = input.statusInfo ?? (isDark ? ThemeRGB(0x6AB2E8) : ThemeRGB(0x0284C7))

        let statusRunningText = (isDark ? doneGreen.mixed(with: white, amount: 0.26) : doneGreen.mixed(with: black, amount: 0.18))
            .clampedContrast(against: surface, minRatio: 4.8, maxRatio: 11.0)
        let statusWarningText = (isDark ? statusWarning.mixed(with: white, amount: 0.24) : statusWarning.mixed(with: black, amount: 0.28))
            .clampedContrast(against: surface, minRatio: 4.8, maxRatio: 11.0)
        let statusDangerText = (isDark ? statusDanger.mixed(with: white, amount: 0.24) : statusDanger.mixed(with: black, amount: 0.20))
            .clampedContrast(against: surface, minRatio: 4.8, maxRatio: 11.0)
        let statusInfoText = (isDark ? statusInfo.mixed(with: white, amount: 0.24) : statusInfo.mixed(with: black, amount: 0.22))
            .clampedContrast(against: surface, minRatio: 4.8, maxRatio: 11.0)

        return ThemeVariantPalette(
            isDark: isDark,
            bgShell: bgShell,
            canvas: canvas,
            surface: surface,
            elevated: elevated,
            selectedStrong: selectedStrong,
            bgSubtle: bgSubtle,
            bgCodeBlock: bgCodeBlock,
            bgCodeHeader: bgCodeHeader,
            userBubbleBg: userBubbleBg,
            textEmphasis: textEmphasis,
            textPrimary: textPrimary,
            textBody: textBody,
            textSecondary: textSecondary,
            textTertiary: textTertiary,
            textQuaternary: textQuaternary,
            codeInlineFg: codeInlineFg,
            accent: accent,
            accentText: accentText,
            accentOnSolid: accentOnSolid,
            link: link,
            folderBlue: folderBlue,
            doneGreen: doneGreen,
            statusWarning: statusWarning,
            statusDanger: statusDanger,
            statusInfo: statusInfo,
            statusRunningText: statusRunningText,
            statusWarningText: statusWarningText,
            statusDangerText: statusDangerText,
            statusInfoText: statusInfoText,
            syntax: syntax
        )
    }
}

// MARK: - 9 Curated Built-In Dual-Mode Themes

enum BuiltInThemeCatalog {
    static let defaultThemeId = "vscode-modern"

    static let all: [AppThemeDefinition] = [
        vscodeModern,
        graphiteCalm,
        githubDimmed,
        oneDark,
        tokyoNight,
        catppuccin,
        gruvboxMaterial,
        everforest,
        rosePine,
        flexokiPaper,
    ]

    static func theme(id: String) -> AppThemeDefinition? {
        all.first(where: { $0.id == id })
    }

    // 0. VS Code Modern (Default — Authentic VS Code Dark Modern & Light Modern + Dark+/Light+ Syntax)
    static let vscodeModern = AppThemeDefinition(
        id: "vscode-modern",
        name: "VS Code Modern",
        subtitle: "Dark+ · Light+",
        group: .modern,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemeVariantPalette(
            isDark: true,
            bgShell: ThemeRGB(0x181818),
            canvas: ThemeRGB(0x1F1F1F),
            surface: ThemeRGB(0x181818),
            elevated: ThemeRGB(0x252526),
            selectedStrong: ThemeRGB(0x2A2D2E),
            bgSubtle: ThemeRGB(0x252526),
            bgCodeBlock: ThemeRGB(0x181818),
            bgCodeHeader: ThemeRGB(0x1E1E1E),
            userBubbleBg: ThemeRGB(0x252526),
            textEmphasis: ThemeRGB(0xECECEC),
            textPrimary: ThemeRGB(0xD8D8D8),
            textBody: ThemeRGB(0xCCCCCC),
            textSecondary: ThemeRGB(0x9D9D9D),
            textTertiary: ThemeRGB(0x6E7681),
            textQuaternary: ThemeRGB(0x525860),
            codeInlineFg: ThemeRGB(0xDEC598),
            accent: ThemeRGB(0x0078D4),
            accentText: ThemeRGB(0x3794FF),
            accentOnSolid: ThemeRGB(0xFFFFFF),
            link: ThemeRGB(0x3794FF),
            folderBlue: ThemeRGB(0x3794FF),
            doneGreen: ThemeRGB(0x3FB950),
            statusWarning: ThemeRGB(0xE3B341),
            statusDanger: ThemeRGB(0xF85149),
            statusInfo: ThemeRGB(0x3794FF),
            statusRunningText: ThemeRGB(0x56D364),
            statusWarningText: ThemeRGB(0xE3B341),
            statusDangerText: ThemeRGB(0xFF7B72),
            statusInfoText: ThemeRGB(0x79C0FF),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xD4D4D4),
                keyword: ThemeRGB(0x569CD6),
                string: ThemeRGB(0xCE9178),
                comment: ThemeRGB(0x6A9955),
                number: ThemeRGB(0xB5CEA8),
                type: ThemeRGB(0x4EC9B0),
                function: ThemeRGB(0xDCDCAA),
                property: ThemeRGB(0x9CDCFE),
                flag: ThemeRGB(0xC586C0),
                diffAdd: ThemeRGB(0x3FB950),
                diffRemove: ThemeRGB(0xF85149),
                diffHunk: ThemeRGB(0x3794FF)
            )
        ),
        light: ThemeVariantPalette(
            isDark: false,
            bgShell: ThemeRGB(0xF8F8F8),
            canvas: ThemeRGB(0xFFFFFF),
            surface: ThemeRGB(0xF8F8F8),
            elevated: ThemeRGB(0xFFFFFF),
            selectedStrong: ThemeRGB(0xE8E8E8),
            bgSubtle: ThemeRGB(0xF3F3F3),
            bgCodeBlock: ThemeRGB(0xF8F8F8),
            bgCodeHeader: ThemeRGB(0xF3F3F3),
            userBubbleBg: ThemeRGB(0xF3F3F3),
            textEmphasis: ThemeRGB(0x1F1F1F),
            textPrimary: ThemeRGB(0x2C2C2C),
            textBody: ThemeRGB(0x3B3B3B),
            textSecondary: ThemeRGB(0x616161),
            textTertiary: ThemeRGB(0x8A8A8A),
            textQuaternary: ThemeRGB(0xAEAEAE),
            codeInlineFg: ThemeRGB(0x9A3D17),
            accent: ThemeRGB(0x005FB8),
            accentText: ThemeRGB(0x005FB8),
            accentOnSolid: ThemeRGB(0xFFFFFF),
            link: ThemeRGB(0x005FB8),
            folderBlue: ThemeRGB(0x005FB8),
            doneGreen: ThemeRGB(0x1A7F37),
            statusWarning: ThemeRGB(0x9A6700),
            statusDanger: ThemeRGB(0xCF222E),
            statusInfo: ThemeRGB(0x005FB8),
            statusRunningText: ThemeRGB(0x1A7F37),
            statusWarningText: ThemeRGB(0x7D4E00),
            statusDangerText: ThemeRGB(0xA40E26),
            statusInfoText: ThemeRGB(0x005FB8),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0x2C2C2C),
                keyword: ThemeRGB(0x0000FF),
                string: ThemeRGB(0xA31515),
                comment: ThemeRGB(0x008000),
                number: ThemeRGB(0x098658),
                type: ThemeRGB(0x267F99),
                function: ThemeRGB(0x795E26),
                property: ThemeRGB(0x001080),
                flag: ThemeRGB(0xAF00DB),
                diffAdd: ThemeRGB(0x1A7F37),
                diffRemove: ThemeRGB(0xCF222E),
                diffHunk: ThemeRGB(0x005FB8)
            )
        )
    )

    // 1. Graphite Calm (Default — Linear / Apple HIG)
    static let graphiteCalm = AppThemeDefinition(
        id: "graphite-calm",
        name: "Graphite Calm",
        subtitle: "Linear · Apple HIG",
        group: .modern,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemeVariantPalette(
            isDark: true,
            bgShell: ThemeRGB(0x111216),
            canvas: ThemeRGB(0x17191E),
            surface: ThemeRGB(0x1E2027),
            elevated: ThemeRGB(0x262932),
            selectedStrong: ThemeRGB(0x2C303A),
            bgSubtle: ThemeRGB(0x23262F),
            bgCodeBlock: ThemeRGB(0x12141A),
            bgCodeHeader: ThemeRGB(0x191C23),
            userBubbleBg: ThemeRGB(0x21242C),
            textEmphasis: ThemeRGB(0xE4E7EE),
            textPrimary: ThemeRGB(0xDCE0E8),
            textBody: ThemeRGB(0xCBD0DA),
            textSecondary: ThemeRGB(0x949BA8),
            textTertiary: ThemeRGB(0x6C7382),
            textQuaternary: ThemeRGB(0x4E5463),
            codeInlineFg: ThemeRGB(0xDFC49A),
            accent: ThemeRGB(0xE88352),
            accentText: ThemeRGB(0xF0B08A),
            accentOnSolid: ThemeRGB(0x111318),
            link: ThemeRGB(0xE59A73),
            folderBlue: ThemeRGB(0x6EA5F5),
            doneGreen: ThemeRGB(0x5BC299),
            statusWarning: ThemeRGB(0xE6A94D),
            statusDanger: ThemeRGB(0xE57A7A),
            statusInfo: ThemeRGB(0x6AB2E8),
            statusRunningText: ThemeRGB(0x84D4B5),
            statusWarningText: ThemeRGB(0xF0C674),
            statusDangerText: ThemeRGB(0xF0A1A1),
            statusInfoText: ThemeRGB(0x96CAF2),
            syntax: .defaultDark
        ),
        light: ThemeVariantPalette(
            isDark: false,
            bgShell: ThemeRGB(0xECEEF1),
            canvas: ThemeRGB(0xFCFCFD),
            surface: ThemeRGB(0xF5F6F9),
            elevated: ThemeRGB(0xFFFFFF),
            selectedStrong: ThemeRGB(0xE6E8EE),
            bgSubtle: ThemeRGB(0xECEEF2),
            bgCodeBlock: ThemeRGB(0xF5F6F8),
            bgCodeHeader: ThemeRGB(0xECEEF2),
            userBubbleBg: ThemeRGB(0xF2F4F7),
            textEmphasis: ThemeRGB(0x1C2026),
            textPrimary: ThemeRGB(0x1F2329),
            textBody: ThemeRGB(0x2B303A),
            textSecondary: ThemeRGB(0x5B6270),
            textTertiary: ThemeRGB(0x7C8494),
            textQuaternary: ThemeRGB(0x9FA6B3),
            codeInlineFg: ThemeRGB(0x9A4219),
            accent: ThemeRGB(0xD95826),
            accentText: ThemeRGB(0x9A3412),
            accentOnSolid: ThemeRGB(0xFFFFFF),
            link: ThemeRGB(0xC44D1F),
            folderBlue: ThemeRGB(0x2563EB),
            doneGreen: ThemeRGB(0x15803D),
            statusWarning: ThemeRGB(0xD97706),
            statusDanger: ThemeRGB(0xDC2626),
            statusInfo: ThemeRGB(0x0284C7),
            statusRunningText: ThemeRGB(0x166534),
            statusWarningText: ThemeRGB(0x78350F),
            statusDangerText: ThemeRGB(0x991B1B),
            statusInfoText: ThemeRGB(0x075985),
            syntax: .defaultLight
        )
    )

    // 2. GitHub Dimmed (Official low-glare GitHub Dark Dimmed + Light)
    static let githubDimmed = AppThemeDefinition(
        id: "github-dimmed",
        name: "GitHub Dimmed",
        subtitle: "Dimmed · Light",
        group: .modern,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x22272E),
            bgShell: ThemeRGB(0x1C2128),
            surface: ThemeRGB(0x292F37),
            elevated: ThemeRGB(0x303741),
            bgCodeBlock: ThemeRGB(0x1B2027),
            textPrimary: ThemeRGB(0xC6D1DE),
            textBody: ThemeRGB(0xB4C0CD),
            textEmphasis: ThemeRGB(0xDCE5EE),
            textSecondary: ThemeRGB(0x8894A2),
            accent: ThemeRGB(0x539BF5),
            link: ThemeRGB(0x6CB0FA),
            doneGreen: ThemeRGB(0x57AB5A),
            statusWarning: ThemeRGB(0xC69026),
            statusDanger: ThemeRGB(0xE5534B),
            statusInfo: ThemeRGB(0x539BF5),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xB8C4D1),
                keyword: ThemeRGB(0xF47067),
                string: ThemeRGB(0x96D0FF),
                comment: ThemeRGB(0x768390),
                number: ThemeRGB(0x6CB6FF),
                type: ThemeRGB(0xF69D50),
                function: ThemeRGB(0xDCBDFB),
                property: ThemeRGB(0x6CB6FF),
                flag: ThemeRGB(0xF47067),
                diffAdd: ThemeRGB(0x57AB5A),
                diffRemove: ThemeRGB(0xE5534B),
                diffHunk: ThemeRGB(0xDCBDFB)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xFFFFFF),
            bgShell: ThemeRGB(0xF6F8FA),
            surface: ThemeRGB(0xF6F8FA),
            elevated: ThemeRGB(0xFFFFFF),
            bgCodeBlock: ThemeRGB(0xF6F8FA),
            textPrimary: ThemeRGB(0x24292F),
            textBody: ThemeRGB(0x2F363D),
            textEmphasis: ThemeRGB(0x1B1F23),
            textSecondary: ThemeRGB(0x57606A),
            accent: ThemeRGB(0x0969DA),
            link: ThemeRGB(0x0969DA),
            doneGreen: ThemeRGB(0x1A7F37),
            statusWarning: ThemeRGB(0x9A6700),
            statusDanger: ThemeRGB(0xCF222E),
            statusInfo: ThemeRGB(0x0969DA),
            syntax: .defaultLight
        ))
    )

    // 3. One Dark (Zed One / Atom One Dark Pro)
    static let oneDark = AppThemeDefinition(
        id: "one-dark",
        name: "One Dark",
        subtitle: "Zed · Atom One",
        group: .ide,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x242830),
            bgShell: ThemeRGB(0x1D2026),
            surface: ThemeRGB(0x2B303A),
            elevated: ThemeRGB(0x323844),
            bgCodeBlock: ThemeRGB(0x1E2229),
            textPrimary: ThemeRGB(0xCED5E0),
            textBody: ThemeRGB(0xBEC6D4),
            textEmphasis: ThemeRGB(0xE1E6EE),
            textSecondary: ThemeRGB(0x8892A2),
            accent: ThemeRGB(0x61AFEF),
            link: ThemeRGB(0x74B8F0),
            doneGreen: ThemeRGB(0x8EC07C),
            statusWarning: ThemeRGB(0xE5C07B),
            statusDanger: ThemeRGB(0xE06C75),
            statusInfo: ThemeRGB(0x61AFEF),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xC2C9D6),
                keyword: ThemeRGB(0xC678DD),
                string: ThemeRGB(0x98C379),
                comment: ThemeRGB(0x737B8A),
                number: ThemeRGB(0xD19A66),
                type: ThemeRGB(0xE5C07B),
                function: ThemeRGB(0x61AFEF),
                property: ThemeRGB(0x56B6C2),
                flag: ThemeRGB(0xE06C75),
                diffAdd: ThemeRGB(0x98C379),
                diffRemove: ThemeRGB(0xE06C75),
                diffHunk: ThemeRGB(0xC678DD)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xFAFAFA),
            bgShell: ThemeRGB(0xEFEFF1),
            surface: ThemeRGB(0xF2F2F4),
            elevated: ThemeRGB(0xFFFFFF),
            bgCodeBlock: ThemeRGB(0xF0F0F2),
            textPrimary: ThemeRGB(0x383A42),
            textBody: ThemeRGB(0x3E414A),
            textEmphasis: ThemeRGB(0x23252C),
            textSecondary: ThemeRGB(0x696C77),
            accent: ThemeRGB(0x4078F2),
            link: ThemeRGB(0x3B6EE0),
            doneGreen: ThemeRGB(0x50A14F),
            statusWarning: ThemeRGB(0xC18401),
            statusDanger: ThemeRGB(0xE45649),
            statusInfo: ThemeRGB(0x4078F2),
            syntax: .defaultLight
        ))
    )

    // 4. Tokyo Night (Storm · Day)
    static let tokyoNight = AppThemeDefinition(
        id: "tokyo-night",
        name: "Tokyo Night",
        subtitle: "Storm · Day",
        group: .ide,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x1F2335),
            bgShell: ThemeRGB(0x191C2B),
            surface: ThemeRGB(0x262B41),
            elevated: ThemeRGB(0x2E344E),
            bgCodeBlock: ThemeRGB(0x1A1E2E),
            textPrimary: ThemeRGB(0xC8D1F5),
            textBody: ThemeRGB(0xBCC6EC),
            textEmphasis: ThemeRGB(0xDCE3FA),
            textSecondary: ThemeRGB(0x8A95BE),
            accent: ThemeRGB(0x7AA2F7),
            link: ThemeRGB(0x88B0F8),
            doneGreen: ThemeRGB(0x73DACA),
            statusWarning: ThemeRGB(0xE0AF68),
            statusDanger: ThemeRGB(0xF7768E),
            statusInfo: ThemeRGB(0x7DCFFF),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xC0CAF5),
                keyword: ThemeRGB(0xBB9AF7),
                string: ThemeRGB(0x9ECE6A),
                comment: ThemeRGB(0x737AA2),
                number: ThemeRGB(0xFF9E64),
                type: ThemeRGB(0x2AC3DE),
                function: ThemeRGB(0x7AA2F7),
                property: ThemeRGB(0x73DACA),
                flag: ThemeRGB(0xF7768E),
                diffAdd: ThemeRGB(0x9ECE6A),
                diffRemove: ThemeRGB(0xF7768E),
                diffHunk: ThemeRGB(0xBB9AF7)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xF2F3F7),
            bgShell: ThemeRGB(0xE4E6EE),
            surface: ThemeRGB(0xE8EAF2),
            elevated: ThemeRGB(0xFAFBFD),
            bgCodeBlock: ThemeRGB(0xE6E8F0),
            textPrimary: ThemeRGB(0x2E3754),
            textBody: ThemeRGB(0x36405E),
            textEmphasis: ThemeRGB(0x1F2740),
            textSecondary: ThemeRGB(0x616B8A),
            accent: ThemeRGB(0x3760BF),
            link: ThemeRGB(0x2E58B5),
            doneGreen: ThemeRGB(0x387068),
            statusWarning: ThemeRGB(0x8C6C3E),
            statusDanger: ThemeRGB(0xC64343),
            statusInfo: ThemeRGB(0x188092),
            syntax: .defaultLight
        ))
    )

    // 5. Catppuccin (Mocha · Latte)
    static let catppuccin = AppThemeDefinition(
        id: "catppuccin",
        name: "Catppuccin",
        subtitle: "Mocha · Latte",
        group: .eyeCare,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x1E1E2E),
            bgShell: ThemeRGB(0x181825),
            surface: ThemeRGB(0x26263A),
            elevated: ThemeRGB(0x313244),
            bgCodeBlock: ThemeRGB(0x191927),
            textPrimary: ThemeRGB(0xCFD8F4),
            textBody: ThemeRGB(0xC2CBE8),
            textEmphasis: ThemeRGB(0xE2E8FA),
            textSecondary: ThemeRGB(0x949BB6),
            accent: ThemeRGB(0xB4A0F2),
            link: ThemeRGB(0xBFAEF5),
            doneGreen: ThemeRGB(0x94D6A8),
            statusWarning: ThemeRGB(0xEBC993),
            statusDanger: ThemeRGB(0xE8899E),
            statusInfo: ThemeRGB(0x89BCEB),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xC8D1EE),
                keyword: ThemeRGB(0xCBA6F7),
                string: ThemeRGB(0xA6E3A1),
                comment: ThemeRGB(0x7F849C),
                number: ThemeRGB(0xFAB387),
                type: ThemeRGB(0xF9E2AF),
                function: ThemeRGB(0x89B4FA),
                property: ThemeRGB(0x94E2D5),
                flag: ThemeRGB(0xF38BA8),
                diffAdd: ThemeRGB(0xA6E3A1),
                diffRemove: ThemeRGB(0xF38BA8),
                diffHunk: ThemeRGB(0xCBA6F7)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xEFF1F5),
            bgShell: ThemeRGB(0xE6E9EF),
            surface: ThemeRGB(0xE6E9EF),
            elevated: ThemeRGB(0xF9FAFC),
            bgCodeBlock: ThemeRGB(0xE6E9EF),
            textPrimary: ThemeRGB(0x40435B),
            textBody: ThemeRGB(0x484B64),
            textEmphasis: ThemeRGB(0x2D3045),
            textSecondary: ThemeRGB(0x6C6F85),
            accent: ThemeRGB(0x7C45D9),
            link: ThemeRGB(0x6E3ACC),
            doneGreen: ThemeRGB(0x368A28),
            statusWarning: ThemeRGB(0xB87314),
            statusDanger: ThemeRGB(0xC81E44),
            statusInfo: ThemeRGB(0x1E66F5),
            syntax: .defaultLight
        ))
    )

    // 6. Gruvbox Material (Soft Warm Dark · Warm Light — ultra low blue light)
    static let gruvboxMaterial = AppThemeDefinition(
        id: "gruvbox-material",
        name: "Gruvbox Material",
        subtitle: "Warm · Low Blue Light",
        group: .eyeCare,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x282828),
            bgShell: ThemeRGB(0x212121),
            surface: ThemeRGB(0x32302F),
            elevated: ThemeRGB(0x3C3836),
            bgCodeBlock: ThemeRGB(0x222120),
            textPrimary: ThemeRGB(0xDCC8A4),
            textBody: ThemeRGB(0xD4BE98),
            textEmphasis: ThemeRGB(0xE9DBBE),
            textSecondary: ThemeRGB(0xA89984),
            accent: ThemeRGB(0xD8A657),
            link: ThemeRGB(0xDFB26B),
            doneGreen: ThemeRGB(0xA9B665),
            statusWarning: ThemeRGB(0xE78A4E),
            statusDanger: ThemeRGB(0xEA6962),
            statusInfo: ThemeRGB(0x7DAEA3),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xD4BE98),
                keyword: ThemeRGB(0xEA6962),
                string: ThemeRGB(0xA9B665),
                comment: ThemeRGB(0x928374),
                number: ThemeRGB(0xD3869B),
                type: ThemeRGB(0xD8A657),
                function: ThemeRGB(0x89B482),
                property: ThemeRGB(0x7DAEA3),
                flag: ThemeRGB(0xE78A4E),
                diffAdd: ThemeRGB(0xA9B665),
                diffRemove: ThemeRGB(0xEA6962),
                diffHunk: ThemeRGB(0xD3869B)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xFBF1C7),
            bgShell: ThemeRGB(0xF2E5BC),
            surface: ThemeRGB(0xF2E5BC),
            elevated: ThemeRGB(0xFFF8DB),
            bgCodeBlock: ThemeRGB(0xF2E5BC),
            textPrimary: ThemeRGB(0x3C3836),
            textBody: ThemeRGB(0x4A4541),
            textEmphasis: ThemeRGB(0x282828),
            textSecondary: ThemeRGB(0x7C6F64),
            accent: ThemeRGB(0xB57614),
            link: ThemeRGB(0x9D650E),
            doneGreen: ThemeRGB(0x6C782E),
            statusWarning: ThemeRGB(0xB47109),
            statusDanger: ThemeRGB(0xC14A4A),
            statusInfo: ThemeRGB(0x45707A),
            syntax: .defaultLight
        ))
    )

    // 7. Everforest (Dark Medium · Light Soft — designed specifically to minimize eye strain)
    static let everforest = AppThemeDefinition(
        id: "everforest",
        name: "Everforest",
        subtitle: "Moss · Eye Comfort",
        group: .eyeCare,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x2D353B),
            bgShell: ThemeRGB(0x262D32),
            surface: ThemeRGB(0x343F44),
            elevated: ThemeRGB(0x3D484D),
            bgCodeBlock: ThemeRGB(0x272E33),
            textPrimary: ThemeRGB(0xDBD0B8),
            textBody: ThemeRGB(0xD3C6AA),
            textEmphasis: ThemeRGB(0xE8DFCA),
            textSecondary: ThemeRGB(0x9DA9A0),
            accent: ThemeRGB(0xA7C080),
            link: ThemeRGB(0x8BBF9A),
            doneGreen: ThemeRGB(0xA7C080),
            statusWarning: ThemeRGB(0xDBBC7F),
            statusDanger: ThemeRGB(0xE67E80),
            statusInfo: ThemeRGB(0x7FBBB3),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xD3C6AA),
                keyword: ThemeRGB(0xE67E80),
                string: ThemeRGB(0xA7C080),
                comment: ThemeRGB(0x859289),
                number: ThemeRGB(0xD699B6),
                type: ThemeRGB(0xDBBC7F),
                function: ThemeRGB(0x83C092),
                property: ThemeRGB(0x7FBBB3),
                flag: ThemeRGB(0xE69875),
                diffAdd: ThemeRGB(0xA7C080),
                diffRemove: ThemeRGB(0xE67E80),
                diffHunk: ThemeRGB(0xD699B6)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xFDF6E3),
            bgShell: ThemeRGB(0xF4EED9),
            surface: ThemeRGB(0xF4EED9),
            elevated: ThemeRGB(0xFFFDF5),
            bgCodeBlock: ThemeRGB(0xF3ECD6),
            textPrimary: ThemeRGB(0x47535A),
            textBody: ThemeRGB(0x525F66),
            textEmphasis: ThemeRGB(0x323C42),
            textSecondary: ThemeRGB(0x7A8478),
            accent: ThemeRGB(0x6D8A1A),
            link: ThemeRGB(0x3A8168),
            doneGreen: ThemeRGB(0x6D8A1A),
            statusWarning: ThemeRGB(0xB37D00),
            statusDanger: ThemeRGB(0xC94C4E),
            statusInfo: ThemeRGB(0x3A81A6),
            syntax: .defaultLight
        ))
    )

    // 8. Rosé Pine (Main · Dawn)
    static let rosePine = AppThemeDefinition(
        id: "rose-pine",
        name: "Rosé Pine",
        subtitle: "Main · Dawn",
        group: .atmosphere,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x191724),
            bgShell: ThemeRGB(0x14121E),
            surface: ThemeRGB(0x211F2E),
            elevated: ThemeRGB(0x2A273B),
            bgCodeBlock: ThemeRGB(0x151320),
            textPrimary: ThemeRGB(0xDAD8EC),
            textBody: ThemeRGB(0xCECCE2),
            textEmphasis: ThemeRGB(0xE8E6F5),
            textSecondary: ThemeRGB(0x908CAA),
            accent: ThemeRGB(0xDFB0B0),
            link: ThemeRGB(0x9CCFD8),
            doneGreen: ThemeRGB(0x9CCFD8),
            statusWarning: ThemeRGB(0xE8BF86),
            statusDanger: ThemeRGB(0xE0748F),
            statusInfo: ThemeRGB(0xC4A7E7),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xD2CFE6),
                keyword: ThemeRGB(0x7AB0C4),
                string: ThemeRGB(0xE8BF86),
                comment: ThemeRGB(0x7A7694),
                number: ThemeRGB(0xDFB0B0),
                type: ThemeRGB(0x9CCFD8),
                function: ThemeRGB(0xC4A7E7),
                property: ThemeRGB(0x9CCFD8),
                flag: ThemeRGB(0xE0748F),
                diffAdd: ThemeRGB(0x9CCFD8),
                diffRemove: ThemeRGB(0xE0748F),
                diffHunk: ThemeRGB(0xC4A7E7)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xFAF4ED),
            bgShell: ThemeRGB(0xF2E9E1),
            surface: ThemeRGB(0xF2E9E1),
            elevated: ThemeRGB(0xFFFAF3),
            bgCodeBlock: ThemeRGB(0xF2E9E1),
            textPrimary: ThemeRGB(0x4A4668),
            textBody: ThemeRGB(0x555075),
            textEmphasis: ThemeRGB(0x36324E),
            textSecondary: ThemeRGB(0x797593),
            accent: ThemeRGB(0xB4637A),
            link: ThemeRGB(0x286983),
            doneGreen: ThemeRGB(0x286983),
            statusWarning: ThemeRGB(0xC48120),
            statusDanger: ThemeRGB(0xB4637A),
            statusInfo: ThemeRGB(0x907AA9),
            syntax: .defaultLight
        ))
    )

    // 9. Flexoki Paper (Claude / Obsidian warm ink & paper curve)
    static let flexokiPaper = AppThemeDefinition(
        id: "flexoki-paper",
        name: "Flexoki Paper",
        subtitle: "Warm Ink · Paper",
        group: .atmosphere,
        sourceFormat: .builtIn,
        primaryAppearance: "dual",
        dark: ThemePaletteSynthesizer.build(.init(
            isDark: true,
            canvas: ThemeRGB(0x1C1B1A),
            bgShell: ThemeRGB(0x151413),
            surface: ThemeRGB(0x242321),
            elevated: ThemeRGB(0x2D2B29),
            bgCodeBlock: ThemeRGB(0x161514),
            textPrimary: ThemeRGB(0xD8D7CE),
            textBody: ThemeRGB(0xCECDC3),
            textEmphasis: ThemeRGB(0xE8E6DC),
            textSecondary: ThemeRGB(0x96948B),
            accent: ThemeRGB(0xDA702C),
            link: ThemeRGB(0xDF8449),
            doneGreen: ThemeRGB(0x879A39),
            statusWarning: ThemeRGB(0xD0A215),
            statusDanger: ThemeRGB(0xD14D41),
            statusInfo: ThemeRGB(0x4385BE),
            syntax: ThemeSyntaxPalette(
                plain: ThemeRGB(0xCECDC3),
                keyword: ThemeRGB(0xDA702C),
                string: ThemeRGB(0x879A39),
                comment: ThemeRGB(0x878580),
                number: ThemeRGB(0x8B7EC8),
                type: ThemeRGB(0x3AA99F),
                function: ThemeRGB(0x4385BE),
                property: ThemeRGB(0xD0A215),
                flag: ThemeRGB(0xD14D41),
                diffAdd: ThemeRGB(0x879A39),
                diffRemove: ThemeRGB(0xD14D41),
                diffHunk: ThemeRGB(0x8B7EC8)
            )
        )),
        light: ThemePaletteSynthesizer.build(.init(
            isDark: false,
            canvas: ThemeRGB(0xFFFCF0),
            bgShell: ThemeRGB(0xF2F0E5),
            surface: ThemeRGB(0xF2F0E5),
            elevated: ThemeRGB(0xFFFDF5),
            bgCodeBlock: ThemeRGB(0xF2F0E5),
            textPrimary: ThemeRGB(0x222120),
            textBody: ThemeRGB(0x2E2D2B),
            textEmphasis: ThemeRGB(0x100F0F),
            textSecondary: ThemeRGB(0x6F6E69),
            accent: ThemeRGB(0xBC5215),
            link: ThemeRGB(0x205EA6),
            doneGreen: ThemeRGB(0x66800B),
            statusWarning: ThemeRGB(0xAD8301),
            statusDanger: ThemeRGB(0xAF3029),
            statusInfo: ThemeRGB(0x205EA6),
            syntax: .defaultLight
        ))
    )
}

// MARK: - 4-Format External Theme Importer & Exporter

enum ThemeImportError: LocalizedError, Equatable {
    case emptyInput
    case fileTooLarge(Int)
    case invalidSyntax(String)
    case missingRequiredColors(String)

    var errorDescription: String? {
        switch self {
        case .emptyInput:
            return "Theme input is empty."
        case .fileTooLarge(let bytes):
            return "Theme file is too large (\(bytes / 1024) KB; limit 512 KB)."
        case .invalidSyntax(let detail):
            return "Could not parse theme: \(detail)"
        case .missingRequiredColors(let detail):
            return "Theme is missing required colors: \(detail)"
        }
    }
}

struct ThemeImportResult: Sendable {
    let themes: [AppThemeDefinition]
    let detectedFormat: ThemeImportFormat
}

enum ExternalThemeImporter {
    static let maxFileBytes = 512 * 1024

    /// Auto-detects VS Code (.json/.jsonc), Zed (.json), zxcz/T3 v1 (.json), and Ghostty plain-text themes.
    static func parse(source: String, fallbackName: String? = nil) throws -> ThemeImportResult {
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw ThemeImportError.emptyInput }
        if trimmed.utf8.count > maxFileBytes {
            throw ThemeImportError.fileTooLarge(trimmed.utf8.count)
        }

        if trimmed.hasPrefix("{") || trimmed.hasPrefix("//") || trimmed.hasPrefix("/*") {
            let cleaned = stripJSONCommentsAndTrailingCommas(trimmed)
            guard let data = cleaned.data(using: .utf8),
                  let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw ThemeImportError.invalidSyntax("Not valid JSON/JSONC.")
            }

            if let zedThemes = root["themes"] as? [[String: Any]], !zedThemes.isEmpty {
                let parsed = try parseZedThemePack(zedThemes, packName: root["name"] as? String ?? fallbackName)
                return ThemeImportResult(themes: parsed, detectedFormat: .zed)
            }

            if let version = root["version"] as? Int, version == 1, root["colors"] is [String: Any] {
                let theme = try parseZxczV1Theme(root, fallbackName: fallbackName)
                return ThemeImportResult(themes: [theme], detectedFormat: .zxczV1)
            }

            if isVSCodeThemeObject(root) {
                let theme = try parseVSCodeTheme(root, fallbackName: fallbackName)
                return ThemeImportResult(themes: [theme], detectedFormat: .vscode)
            }

            throw ThemeImportError.invalidSyntax("Unrecognized JSON theme schema. Supported: VS Code, Zed, zxcz v1, and Ghostty.")
        }

        let ghostty = try parseGhosttyTheme(trimmed, fallbackName: fallbackName)
        return ThemeImportResult(themes: [ghostty], detectedFormat: .ghostty)
    }

    /// Exports any theme as a portable zxcz/T3 v1 JSON compatible with zxcz Code Web.
    static func exportZxczV1JSON(_ theme: AppThemeDefinition) -> String {
        func mapPalette(_ p: ThemeVariantPalette) -> [String: String] {
            [
                "canvas": p.canvas.hexString,
                "chrome": p.bgShell.hexString,
                "sidebar": p.bgShell.hexString,
                "surface": p.surface.hexString,
                "surfaceRaised": p.elevated.hexString,
                "surfaceOverlay": p.elevated.hexString,
                "text": p.textBody.hexString,
                "textMuted": p.textSecondary.hexString,
                "accent": p.accent.hexString,
                "accentForeground": p.accentOnSolid.hexString,
                "focus": p.accent.hexString,
                "messageSurface": p.userBubbleBg.hexString,
                "messageForeground": p.textPrimary.hexString,
                "messageAction": p.accent.hexString,
                "codeBackground": p.bgCodeBlock.hexString,
                "codeForeground": p.syntax.plain.hexString,
                "error": p.statusDanger.hexString,
                "errorForeground": p.statusDangerText.hexString,
                "warning": p.statusWarning.hexString,
                "warningForeground": p.statusWarningText.hexString,
                "terminalBackground": p.bgCodeBlock.hexString,
                "terminalForeground": p.textBody.hexString,
            ]
        }

        let primaryIsDark = theme.primaryAppearance != "light"
        let root: [String: Any] = [
            "version": 1,
            "id": theme.id,
            "name": theme.name,
            "appearance": primaryIsDark ? "dark" : "light",
            "colors": mapPalette(primaryIsDark ? theme.dark : theme.light),
            "variants": [
                primaryIsDark ? "light" : "dark": mapPalette(primaryIsDark ? theme.light : theme.dark),
            ],
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }

    static func slugifyId(_ raw: String, existingIds: Set<String> = []) -> String {
        var base = ""
        var prevDash = false
        for scalar in raw.lowercased().unicodeScalars {
            if (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9") {
                base.unicodeScalars.append(scalar)
                prevDash = false
            } else if !base.isEmpty && !prevDash {
                base.append("-")
                prevDash = true
            }
        }
        while base.hasSuffix("-") { base.removeLast() }
        if base.isEmpty { base = "custom-theme" }
        base = String(base.prefix(40))

        let reserved = Set(BuiltInThemeCatalog.all.map(\.id)).union(["system", "dark", "light"]).union(existingIds)
        if !reserved.contains(base) { return base }
        for idx in 2...999 {
            let candidate = "\(base)-\(idx)"
            if !reserved.contains(candidate) { return candidate }
        }
        return "\(base)-\(UUID().uuidString.prefix(6).lowercased())"
    }

    static func humanizeName(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Custom Theme" }
        let stripped = trimmed
            .replacingOccurrences(of: ".jsonc", with: "", options: .caseInsensitive)
            .replacingOccurrences(of: ".json", with: "", options: .caseInsensitive)
            .replacingOccurrences(of: "-color-theme", with: "", options: .caseInsensitive)
        if stripped.contains(" ") {
            return String(stripped.prefix(48))
        }
        if !stripped.contains("-") && !stripped.contains("_") {
            let titled = stripped == stripped.lowercased()
                ? stripped.prefix(1).uppercased() + stripped.dropFirst()
                : stripped
            return String(titled.prefix(48))
        }
        let words = stripped.split(whereSeparator: { $0 == "-" || $0 == "_" }).filter { !$0.isEmpty }
        let title = words.map { w in w.prefix(1).uppercased() + w.dropFirst() }.joined(separator: " ")
        return String((title.isEmpty ? stripped : title).prefix(48))
    }

    // MARK: VS Code / Cursor Parser & .vsix Archive Extractor

    static let maxVsixBytes = 25 * 1024 * 1024
    static let maxVsixEntries = 5_000

    /// Extracts all VS Code color themes declared in a `.vsix` package's `extension/package.json`
    /// (`contributes.themes`), supporting relative `"include"` inheritance while enforcing zip-slip
    /// and archive-size limits.
    static func parseVsixArchive(at url: URL, publisher: String? = nil) throws -> ThemeImportResult {
        let fm = FileManager.default
        let attrs = try fm.attributesOfItem(atPath: url.path)
        let size = (attrs[.size] as? NSNumber)?.intValue ?? 0
        guard size > 0 else { throw ThemeImportError.emptyInput }
        if size > maxVsixBytes {
            throw ThemeImportError.fileTooLarge(size)
        }

        // 1. Inspect zip entries before unpacking to block path traversal and zip bombs.
        let listOut = try runUnzip(arguments: ["-Z1", url.path])
        let entries = listOut.split(whereSeparator: \.isNewline).map(String.init)
        guard !entries.isEmpty else {
            throw ThemeImportError.invalidSyntax("The .vsix archive is empty.")
        }
        if entries.count > maxVsixEntries {
            throw ThemeImportError.invalidSyntax("The .vsix archive contains too many entries (\(entries.count)).")
        }
        for entry in entries {
            let normalized = entry.replacingOccurrences(of: "\\", with: "/")
            if normalized.hasPrefix("/") || normalized.split(separator: "/").contains("..") {
                throw ThemeImportError.invalidSyntax("Rejected unsafe path inside .vsix archive: \(entry)")
            }
        }

        // 2. Extract into a private temporary directory and clean up unconditionally.
        let tempDir = fm.temporaryDirectory.appendingPathComponent("zxcz-vsix-\(UUID().uuidString)")
        try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempDir) }

        _ = try runUnzip(arguments: ["-qq", "-o", url.path, "-d", tempDir.path])

        let extRoot = tempDir.appendingPathComponent("extension").standardizedFileURL
        let pkgUrl = extRoot.appendingPathComponent("package.json")
        guard fm.fileExists(atPath: pkgUrl.path),
              let pkgText = try? String(contentsOf: pkgUrl, encoding: .utf8),
              let pkgData = stripJSONCommentsAndTrailingCommas(pkgText).data(using: .utf8),
              let pkg = try? JSONSerialization.jsonObject(with: pkgData) as? [String: Any],
              let contributes = pkg["contributes"] as? [String: Any],
              let themeEntries = contributes["themes"] as? [[String: Any]],
              !themeEntries.isEmpty else {
            throw ThemeImportError.invalidSyntax("No VS Code themes found in extension/package.json.")
        }

        let pkgPublisher = (publisher ?? (pkg["publisher"] as? String))?.trimmingCharacters(in: .whitespacesAndNewlines)
        let subtitle = (pkgPublisher?.isEmpty == false) ? "VS Code · \(pkgPublisher!)" : "VS Code (.vsix)"

        var imported: [AppThemeDefinition] = []
        var usedIds = Set<String>()
        for entry in themeEntries {
            guard let relPath = entry["path"] as? String else { continue }
            let cleanRel = relPath.hasPrefix("./") ? String(relPath.dropFirst(2)) : relPath
            let themeFile = extRoot.appendingPathComponent(cleanRel).standardizedFileURL
            guard themeFile.path.hasPrefix(extRoot.path + "/") || themeFile.path == extRoot.path else { continue }
            guard let parsed = try? parseVSCodeThemeFile(
                at: themeFile,
                rootDirectory: extRoot,
                fallbackName: (entry["label"] as? String) ?? themeFile.deletingPathExtension().lastPathComponent,
                uiThemeHint: entry["uiTheme"] as? String,
                subtitle: subtitle,
                existingIds: usedIds
            ) else { continue }
            usedIds.insert(parsed.id)
            imported.append(parsed)
        }

        if imported.isEmpty {
            throw ThemeImportError.missingRequiredColors("No readable VS Code color theme files found in .vsix package.")
        }
        return ThemeImportResult(themes: imported, detectedFormat: .vscode)
    }

    static func parseVSCodeThemeFile(
        at fileURL: URL,
        rootDirectory: URL,
        fallbackName: String?,
        uiThemeHint: String? = nil,
        subtitle: String = "VS Code Theme",
        existingIds: Set<String> = []
    ) throws -> AppThemeDefinition {
        let merged = try loadMergedVSCodeJSON(
            at: fileURL.standardizedFileURL,
            rootDirectory: rootDirectory.standardizedFileURL,
            depth: 0,
            visited: []
        )
        return try parseVSCodeTheme(
            merged,
            fallbackName: fallbackName,
            uiThemeHint: uiThemeHint,
            subtitle: subtitle,
            existingIds: existingIds
        )
    }

    private static func loadMergedVSCodeJSON(
        at fileURL: URL,
        rootDirectory: URL,
        depth: Int,
        visited: Set<String>
    ) throws -> [String: Any] {
        guard depth <= 6 else { return [:] }
        let path = fileURL.standardizedFileURL.path
        let rootPath = rootDirectory.standardizedFileURL.path
        guard path.hasPrefix(rootPath + "/") || path == rootPath else {
            throw ThemeImportError.invalidSyntax("Theme include escapes extension root.")
        }
        guard !visited.contains(path) else { return [:] }

        let attrs = try FileManager.default.attributesOfItem(atPath: path)
        if let size = attrs[.size] as? NSNumber, size.intValue > maxFileBytes {
            throw ThemeImportError.fileTooLarge(size.intValue)
        }
        let raw = try String(contentsOf: fileURL, encoding: .utf8)
        let cleaned = stripJSONCommentsAndTrailingCommas(raw)
        guard let data = cleaned.data(using: .utf8),
              var current = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw ThemeImportError.invalidSyntax("Invalid JSON/JSONC in \(fileURL.lastPathComponent).")
        }

        if let includeRel = current["include"] as? String, !includeRel.isEmpty {
            let cleanInclude = includeRel.hasPrefix("./") ? String(includeRel.dropFirst(2)) : includeRel
            let parentURL = fileURL.deletingLastPathComponent().appendingPathComponent(cleanInclude).standardizedFileURL
            if let parent = try? loadMergedVSCodeJSON(
                at: parentURL,
                rootDirectory: rootDirectory,
                depth: depth + 1,
                visited: visited.union([path])
            ) {
                var mergedColors = parent["colors"] as? [String: Any] ?? [:]
                if let childColors = current["colors"] as? [String: Any] {
                    for (k, v) in childColors { mergedColors[k] = v }
                }
                let parentTokens = parent["tokenColors"] as? [[String: Any]] ?? []
                let childTokens = current["tokenColors"] as? [[String: Any]] ?? []
                if !mergedColors.isEmpty { current["colors"] = mergedColors }
                if !parentTokens.isEmpty || !childTokens.isEmpty {
                    current["tokenColors"] = parentTokens + childTokens
                }
                if current["type"] == nil, let parentType = parent["type"] {
                    current["type"] = parentType
                }
            }
        }
        return current
    }

    private static func runUnzip(arguments: [String]) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
        process.arguments = arguments
        let stdout = Pipe()
        let stderr = Pipe()
        process.standardOutput = stdout
        process.standardError = stderr
        try process.run()
        let outData = stdout.fileHandleForReading.readDataToEndOfFile()
        let errData = stderr.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            let msg = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "unzip failed"
            throw ThemeImportError.invalidSyntax(msg.isEmpty ? "Could not unpack .vsix archive." : msg)
        }
        return String(data: outData, encoding: .utf8) ?? ""
    }

    private static func isVSCodeThemeObject(_ root: [String: Any]) -> Bool {
        if let colors = root["colors"] as? [String: Any], colors.keys.contains(where: { $0.contains(".") }) {
            return true
        }
        return root["tokenColors"] is [[String: Any]]
    }

    private static func parseVSCodeTheme(
        _ root: [String: Any],
        fallbackName: String?,
        uiThemeHint: String? = nil,
        subtitle: String = "VS Code Theme",
        existingIds: Set<String> = []
    ) throws -> AppThemeDefinition {
        let colors = root["colors"] as? [String: Any] ?? [:]
        func pick(_ keys: String...) -> (rgb: ThemeRGB, alpha: Double)? {
            for k in keys {
                if let val = colors[k] as? String, let parsed = ThemeRGB.parse(val) {
                    return parsed
                }
            }
            return nil
        }
        func solidOver(_ base: ThemeRGB, _ keys: String...) -> ThemeRGB? {
            for k in keys {
                if let val = colors[k] as? String, let parsed = ThemeRGB.parse(val) {
                    return parsed.rgb.flattened(over: base, alpha: parsed.alpha)
                }
            }
            return nil
        }

        guard let canvasRaw = pick("editor.background", "editorPane.background", "workbench.colorCustomizations.editor.background") else {
            throw ThemeImportError.missingRequiredColors("\"editor.background\" not found.")
        }
        let canvas = canvasRaw.rgb
        let typeStr = ((root["type"] as? String) ?? uiThemeHint)?.lowercased()
        let isDark: Bool = {
            if typeStr == "light" || typeStr == "vs" || typeStr == "hc-light" { return false }
            if typeStr == "dark" || typeStr == "vs-dark" || typeStr == "hc-black" { return true }
            return canvas.isDarkSurface
        }()

        let shell = solidOver(canvas, "sideBar.background", "activityBar.background", "titleBar.activeBackground")
        let surface = solidOver(canvas, "editorWidget.background", "panel.background", "input.background", "sideBarSectionHeader.background")
        let elevated = solidOver(canvas, "dropdown.background", "menu.background", "quickInput.background", "editorHoverWidget.background")
        let selectedStrong = solidOver(shell ?? canvas, "list.activeSelectionBackground", "list.inactiveSelectionBackground", "editor.selectionBackground")
        let codeBg = solidOver(canvas, "textCodeBlock.background", "terminal.background")
        let fg = solidOver(canvas, "editor.foreground", "foreground")
        let muted = solidOver(canvas, "descriptionForeground", "sideBar.foreground", "tab.inactiveForeground")
        let accent = solidOver(
            canvas,
            "button.background",
            "activityBarBadge.background",
            "focusBorder",
            "tab.activeBorderTop",
            "tab.activeBorder",
            "textLink.foreground",
            "statusBar.background"
        ) ?? (isDark ? ThemeRGB(0x0078D4) : ThemeRGB(0x005FB8))
        let link = solidOver(canvas, "textLink.foreground", "textLink.activeForeground")
        let syntax = extractVSCodeSyntax(root["tokenColors"] as? [[String: Any]], basePlain: fg, isDark: isDark)

        let built = ThemePaletteSynthesizer.build(.init(
            isDark: isDark,
            canvas: canvas,
            bgShell: shell,
            surface: surface,
            elevated: elevated,
            selectedStrong: selectedStrong,
            bgCodeBlock: codeBg,
            textPrimary: fg,
            textBody: fg,
            textEmphasis: nil,
            textSecondary: muted,
            accent: accent,
            link: link,
            folderBlue: solidOver(canvas, "terminal.ansiBlue"),
            doneGreen: solidOver(canvas, "terminal.ansiGreen", "gitDecoration.addedResourceForeground"),
            statusWarning: solidOver(canvas, "editorWarning.foreground", "terminal.ansiYellow"),
            statusDanger: solidOver(canvas, "editorError.foreground", "terminal.ansiRed"),
            statusInfo: solidOver(canvas, "editorInfo.foreground", "terminal.ansiCyan"),
            syntax: syntax
        ))

        let name = humanizeName((root["displayName"] as? String) ?? (root["name"] as? String) ?? fallbackName)
        return AppThemeDefinition(
            id: slugifyId(name, existingIds: existingIds),
            name: name,
            subtitle: subtitle,
            group: .custom,
            sourceFormat: .vscode,
            primaryAppearance: isDark ? "dark" : "light",
            dark: isDark ? built : BuiltInThemeCatalog.vscodeModern.dark,
            light: isDark ? BuiltInThemeCatalog.vscodeModern.light : built
        )
    }

    private static func extractVSCodeSyntax(_ tokenColors: [[String: Any]]?, basePlain: ThemeRGB?, isDark: Bool) -> ThemeSyntaxPalette {
        let fallback = isDark ? ThemeSyntaxPalette.defaultDark : ThemeSyntaxPalette.defaultLight
        guard let tokenColors, !tokenColors.isEmpty else {
            return fallback
        }
        var found: [String: ThemeRGB] = [:]

        func recordIfMatch(_ scope: String, color: ThemeRGB) {
            let s = scope.lowercased()
            if found["comment"] == nil && s.contains("comment") { found["comment"] = color }
            if found["keyword"] == nil && (s == "keyword" || s.hasPrefix("keyword.control") || s.hasPrefix("keyword.operator") || s == "storage" || s.hasPrefix("storage.type") || s.hasPrefix("storage.modifier")) { found["keyword"] = color }
            if found["string"] == nil && (s == "string" || s.hasPrefix("string.quoted") || s.hasPrefix("string.template")) { found["string"] = color }
            if found["number"] == nil && (s.contains("constant.numeric") || s == "constant" || s.contains("constant.language")) { found["number"] = color }
            if found["type"] == nil && (s.contains("entity.name.type") || s.contains("entity.name.class") || s.contains("support.type") || s.contains("support.class")) { found["type"] = color }
            if found["function"] == nil && (s.contains("entity.name.function") || s.contains("support.function") || s.contains("meta.function-call")) { found["function"] = color }
            if found["property"] == nil && (s.contains("variable.other.property") || s.contains("variable.other.member") || s.contains("support.type.property-name") || s.contains("meta.object-literal.key")) { found["property"] = color }
            if found["flag"] == nil && (s.contains("variable.parameter") || s.contains("entity.other.attribute-name") || s.contains("entity.name.tag")) { found["flag"] = color }
            if found["diffAdd"] == nil && s.contains("markup.inserted") { found["diffAdd"] = color }
            if found["diffRemove"] == nil && s.contains("markup.deleted") { found["diffRemove"] = color }
        }

        for rule in tokenColors {
            guard let settings = rule["settings"] as? [String: Any],
                  let fgHex = settings["foreground"] as? String,
                  let color = ThemeRGB.parse(fgHex)?.rgb else { continue }
            if let single = rule["scope"] as? String {
                for piece in single.split(separator: ",") {
                    recordIfMatch(piece.trimmingCharacters(in: .whitespaces), color: color)
                }
            } else if let list = rule["scope"] as? [String] {
                for item in list {
                    recordIfMatch(item.trimmingCharacters(in: .whitespaces), color: color)
                }
            }
        }

        return ThemeSyntaxPalette(
            plain: basePlain ?? fallback.plain,
            keyword: found["keyword"] ?? fallback.keyword,
            string: found["string"] ?? fallback.string,
            comment: found["comment"] ?? fallback.comment,
            number: found["number"] ?? fallback.number,
            type: found["type"] ?? fallback.type,
            function: found["function"] ?? fallback.function,
            property: found["property"] ?? fallback.property,
            flag: found["flag"] ?? fallback.flag,
            diffAdd: found["diffAdd"] ?? fallback.diffAdd,
            diffRemove: found["diffRemove"] ?? fallback.diffRemove,
            diffHunk: found["keyword"] ?? fallback.diffHunk
        )
    }

    // MARK: Zed Theme Pack Parser

    private static func parseZedThemePack(_ rawThemes: [[String: Any]], packName: String?) throws -> [AppThemeDefinition] {
        var results: [AppThemeDefinition] = []
        var usedIds = Set<String>()

        for entry in rawThemes {
            guard let style = entry["style"] as? [String: Any] else { continue }
            func pickColor(_ keys: String...) -> (rgb: ThemeRGB, alpha: Double)? {
                for k in keys {
                    if let val = style[k] as? String, let parsed = ThemeRGB.parse(val) { return parsed }
                }
                return nil
            }
            func solidOver(_ base: ThemeRGB, _ keys: String...) -> ThemeRGB? {
                for k in keys {
                    if let val = style[k] as? String, let parsed = ThemeRGB.parse(val) {
                        return parsed.rgb.flattened(over: base, alpha: parsed.alpha)
                    }
                }
                return nil
            }

            guard let canvasRaw = pickColor("editor.background", "background") else { continue }
            let canvas = canvasRaw.rgb
            let appearanceStr = (entry["appearance"] as? String)?.lowercased()
            let isDark = appearanceStr == "light" ? false : (appearanceStr == "dark" ? true : canvas.isDarkSurface)

            let syntaxMap = style["syntax"] as? [String: Any] ?? [:]
            func synColor(_ keys: String...) -> ThemeRGB? {
                for k in keys {
                    if let obj = syntaxMap[k] as? [String: Any],
                       let hex = obj["color"] as? String,
                       let parsed = ThemeRGB.parse(hex) {
                        return parsed.rgb
                    }
                }
                return nil
            }
            let fb = isDark ? ThemeSyntaxPalette.defaultDark : ThemeSyntaxPalette.defaultLight
            let fg = solidOver(canvas, "text", "editor.foreground")
            let syntax = ThemeSyntaxPalette(
                plain: fg ?? fb.plain,
                keyword: synColor("keyword", "operator") ?? fb.keyword,
                string: synColor("string", "string.special") ?? fb.string,
                comment: synColor("comment", "comment.doc") ?? fb.comment,
                number: synColor("number", "constant") ?? fb.number,
                type: synColor("type", "constructor") ?? fb.type,
                function: synColor("function", "function.method") ?? fb.function,
                property: synColor("property", "attribute") ?? fb.property,
                flag: synColor("variable.special", "attribute") ?? fb.flag,
                diffAdd: solidOver(canvas, "created", "terminal.ansi.green") ?? fb.diffAdd,
                diffRemove: solidOver(canvas, "deleted", "terminal.ansi.red") ?? fb.diffRemove,
                diffHunk: synColor("keyword") ?? fb.diffHunk
            )

            let built = ThemePaletteSynthesizer.build(.init(
                isDark: isDark,
                canvas: canvas,
                bgShell: solidOver(canvas, "panel.background", "background"),
                surface: solidOver(canvas, "surface.background", "toolbar.background"),
                elevated: solidOver(canvas, "elevated_surface.background"),
                bgCodeBlock: nil,
                textPrimary: fg,
                textBody: fg,
                textEmphasis: nil,
                textSecondary: solidOver(canvas, "text.muted"),
                accent: solidOver(canvas, "text.accent", "border.focused") ?? (isDark ? ThemeRGB(0x6EA5F5) : ThemeRGB(0x2563EB)),
                link: solidOver(canvas, "link_text.hover", "text.accent"),
                folderBlue: solidOver(canvas, "terminal.ansi.blue"),
                doneGreen: solidOver(canvas, "success", "created", "terminal.ansi.green"),
                statusWarning: solidOver(canvas, "warning", "terminal.ansi.yellow"),
                statusDanger: solidOver(canvas, "error", "terminal.ansi.red"),
                statusInfo: solidOver(canvas, "info", "terminal.ansi.cyan"),
                syntax: syntax
            ))

            let name = humanizeName((entry["name"] as? String) ?? packName)
            let id = slugifyId(name, existingIds: usedIds)
            usedIds.insert(id)
            results.append(AppThemeDefinition(
                id: id,
                name: name,
                subtitle: "Zed Theme",
                group: .custom,
                sourceFormat: .zed,
                primaryAppearance: isDark ? "dark" : "light",
                dark: isDark ? built : BuiltInThemeCatalog.graphiteCalm.dark,
                light: isDark ? BuiltInThemeCatalog.graphiteCalm.light : built
            ))
        }

        if results.isEmpty {
            throw ThemeImportError.missingRequiredColors("No valid theme styles found inside Zed theme pack.")
        }
        return results
    }

    // MARK: zxcz / T3 Theme File v1 Parser

    private static func parseZxczV1Theme(_ root: [String: Any], fallbackName: String?) throws -> AppThemeDefinition {
        let colors = root["colors"] as? [String: Any] ?? [:]
        func buildFromMap(_ map: [String: Any], forcedDark: Bool?) -> ThemeVariantPalette? {
            func rgb(_ keys: String...) -> ThemeRGB? {
                for k in keys {
                    if let s = map[k] as? String, let parsed = ThemeRGB.parse(s) { return parsed.rgb }
                }
                return nil
            }
            guard let canvas = rgb("canvas", "chrome", "surface") else { return nil }
            let isDark = forcedDark ?? canvas.isDarkSurface
            return ThemePaletteSynthesizer.build(.init(
                isDark: isDark,
                canvas: canvas,
                bgShell: rgb("sidebar", "chrome"),
                surface: rgb("surface", "messageSurface"),
                elevated: rgb("surfaceOverlay", "surfaceRaised"),
                bgCodeBlock: rgb("codeBackground", "terminalBackground"),
                textPrimary: rgb("text", "messageForeground"),
                textBody: rgb("text"),
                textEmphasis: nil,
                textSecondary: rgb("textMuted", "mutedForeground"),
                accent: rgb("accent", "focus", "messageAction") ?? (isDark ? ThemeRGB(0x6EA5F5) : ThemeRGB(0x2563EB)),
                link: rgb("accent", "updateForeground"),
                doneGreen: nil,
                statusWarning: rgb("warning", "warningForeground"),
                statusDanger: rgb("error", "errorForeground"),
                statusInfo: rgb("update", "updateForeground"),
                syntax: nil
            ))
        }

        let appStr = (root["appearance"] as? String)?.lowercased()
        let baseDark = appStr == "light" ? false : (appStr == "dark" ? true : nil)
        guard let base = buildFromMap(colors, forcedDark: baseDark) else {
            throw ThemeImportError.missingRequiredColors("zxcz v1 theme requires \"colors.canvas\".")
        }

        let variants = root["variants"] as? [String: Any]
        let darkVariant = base.isDark
            ? base
            : ((variants?["dark"] as? [String: Any]).flatMap { buildFromMap($0, forcedDark: true) } ?? BuiltInThemeCatalog.graphiteCalm.dark)
        let lightVariant = !base.isDark
            ? base
            : ((variants?["light"] as? [String: Any]).flatMap { buildFromMap($0, forcedDark: false) } ?? BuiltInThemeCatalog.graphiteCalm.light)
        let hasBoth = (variants?[base.isDark ? "light" : "dark"] as? [String: Any]) != nil

        let name = humanizeName((root["name"] as? String) ?? fallbackName)
        return AppThemeDefinition(
            id: slugifyId((root["id"] as? String) ?? name),
            name: name,
            subtitle: "zxcz Theme v1",
            group: .custom,
            sourceFormat: .zxczV1,
            primaryAppearance: hasBoth ? "dual" : (base.isDark ? "dark" : "light"),
            dark: darkVariant,
            light: lightVariant
        )
    }

    // MARK: Ghostty / Base16 Plain-Text Parser

    private static func parseGhosttyTheme(_ source: String, fallbackName: String?) throws -> AppThemeDefinition {
        var bg: ThemeRGB?
        var fg: ThemeRGB?
        var selBg: ThemeRGB?
        var cursorColor: ThemeRGB?
        var ansi: [Int: ThemeRGB] = [:]

        for rawLine in source.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            guard let eq = line.firstIndex(of: "=") else { continue }
            let key = line[..<eq].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: eq)...].trimmingCharacters(in: .whitespaces)

            switch key {
            case "background":
                bg = ThemeRGB.parse(val)?.rgb
            case "foreground":
                fg = ThemeRGB.parse(val)?.rgb
            case "selection-background":
                selBg = ThemeRGB.parse(val)?.rgb
            case "cursor-color":
                cursorColor = ThemeRGB.parse(val)?.rgb
            case "palette":
                if let subEq = val.firstIndex(of: "=") {
                    let idxStr = val[..<subEq].trimmingCharacters(in: .whitespaces)
                    let hexStr = val[val.index(after: subEq)...].trimmingCharacters(in: .whitespaces)
                    if let idx = Int(idxStr), let color = ThemeRGB.parse(hexStr)?.rgb {
                        ansi[idx] = color
                    }
                }
            default:
                break
            }
        }

        guard let canvas = bg else {
            throw ThemeImportError.missingRequiredColors("Ghostty theme requires \"background = #RRGGBB\".")
        }
        let isDark = canvas.isDarkSurface
        let fb = isDark ? ThemeSyntaxPalette.defaultDark : ThemeSyntaxPalette.defaultLight
        let syntax = ThemeSyntaxPalette(
            plain: fg ?? fb.plain,
            keyword: ansi[5] ?? ansi[13] ?? fb.keyword,
            string: ansi[2] ?? ansi[10] ?? fb.string,
            comment: ansi[8] ?? fb.comment,
            number: ansi[3] ?? ansi[11] ?? fb.number,
            type: ansi[6] ?? ansi[14] ?? fb.type,
            function: ansi[4] ?? ansi[12] ?? fb.function,
            property: ansi[6] ?? fb.property,
            flag: ansi[1] ?? ansi[9] ?? fb.flag,
            diffAdd: ansi[2] ?? fb.diffAdd,
            diffRemove: ansi[1] ?? fb.diffRemove,
            diffHunk: ansi[5] ?? fb.diffHunk
        )
        let accent = ansi[4] ?? ansi[6] ?? cursorColor ?? (isDark ? ThemeRGB(0x6EA5F5) : ThemeRGB(0x2563EB))
        let built = ThemePaletteSynthesizer.build(.init(
            isDark: isDark,
            canvas: canvas,
            bgShell: nil,
            surface: selBg,
            elevated: nil,
            bgCodeBlock: nil,
            textPrimary: fg,
            textBody: fg,
            textEmphasis: nil,
            textSecondary: ansi[8],
            accent: accent,
            link: ansi[6] ?? ansi[4] ?? accent,
            folderBlue: ansi[4],
            doneGreen: ansi[2],
            statusWarning: ansi[3],
            statusDanger: ansi[1],
            statusInfo: ansi[6],
            syntax: syntax
        ))

        let name = humanizeName(fallbackName ?? "Ghostty Theme")
        return AppThemeDefinition(
            id: slugifyId(name),
            name: name,
            subtitle: "Ghostty Theme",
            group: .custom,
            sourceFormat: .ghostty,
            primaryAppearance: isDark ? "dark" : "light",
            dark: isDark ? built : BuiltInThemeCatalog.graphiteCalm.dark,
            light: isDark ? BuiltInThemeCatalog.graphiteCalm.light : built
        )
    }

    // MARK: JSONC Sanitizer (comments + trailing commas)

    static func stripJSONCommentsAndTrailingCommas(_ input: String) -> String {
        let chars = Array(input)
        var stripped = ""
        stripped.reserveCapacity(chars.count)
        var i = 0
        var inString = false
        var escaped = false

        while i < chars.count {
            let c = chars[i]
            if inString {
                stripped.append(c)
                if escaped {
                    escaped = false
                } else if c == "\\" {
                    escaped = true
                } else if c == "\"" {
                    inString = false
                }
                i += 1
                continue
            }
            if c == "\"" {
                inString = true
                stripped.append(c)
                i += 1
                continue
            }
            if c == "/" && i + 1 < chars.count {
                let next = chars[i + 1]
                if next == "/" {
                    i += 2
                    while i < chars.count && chars[i] != "\n" && chars[i] != "\r" { i += 1 }
                    continue
                }
                if next == "*" {
                    i += 2
                    while i + 1 < chars.count && !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                    i = min(chars.count, i + 2)
                    continue
                }
            }
            stripped.append(c)
            i += 1
        }

        // Remove trailing commas before `}` or `]` outside strings.
        let sChars = Array(stripped)
        var out = ""
        out.reserveCapacity(sChars.count)
        inString = false
        escaped = false
        var j = 0
        while j < sChars.count {
            let c = sChars[j]
            if inString {
                out.append(c)
                if escaped { escaped = false }
                else if c == "\\" { escaped = true }
                else if c == "\"" { inString = false }
                j += 1
                continue
            }
            if c == "\"" {
                inString = true
                out.append(c)
                j += 1
                continue
            }
            if c == "," {
                var k = j + 1
                while k < sChars.count && (sChars[k] == " " || sChars[k] == "\t" || sChars[k] == "\n" || sChars[k] == "\r") {
                    k += 1
                }
                if k < sChars.count && (sChars[k] == "}" || sChars[k] == "]") {
                    j += 1
                    continue
                }
            }
            out.append(c)
            j += 1
        }
        return out
    }
}

// MARK: - Read-Only On-Demand Local IDE / Terminal Theme Scanner

struct DiscoveredLocalTheme: Identifiable, Sendable {
    let id: String
    let sourceApp: String
    let filePath: String
    let theme: AppThemeDefinition
}

enum LocalIdeThemeScanner {
    static func scan(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser, limit: Int = 80) -> [DiscoveredLocalTheme] {
        var found: [DiscoveredLocalTheme] = []
        var seenNames = Set<String>()
        let fm = FileManager.default

        func appendThemes(_ themes: [AppThemeDefinition], sourceApp: String, path: String) {
            for t in themes {
                guard found.count < limit else { return }
                let dedupeKey = "\(sourceApp)::\(t.name.lowercased())"
                guard !seenNames.contains(dedupeKey) else { continue }
                seenNames.insert(dedupeKey)
                found.append(DiscoveredLocalTheme(
                    id: "\(sourceApp)-\(t.id)-\(found.count)",
                    sourceApp: sourceApp,
                    filePath: path,
                    theme: t
                ))
            }
        }

        // 1. Zed themes (~/.config/zed/themes/*.json)
        let zedDir = homeDirectory.appendingPathComponent(".config/zed/themes")
        if let files = try? fm.contentsOfDirectory(at: zedDir, includingPropertiesForKeys: nil) {
            for file in files.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) where file.pathExtension.lowercased() == "json" {
                guard found.count < limit,
                      let text = try? readSmallTextFile(file),
                      let parsed = try? ExternalThemeImporter.parse(source: text, fallbackName: file.deletingPathExtension().lastPathComponent) else { continue }
                appendThemes(parsed.themes, sourceApp: "Zed", path: file.path)
            }
        }

        // 2. Ghostty themes (~/.config/ghostty/themes/*)
        let ghosttyDir = homeDirectory.appendingPathComponent(".config/ghostty/themes")
        if let files = try? fm.contentsOfDirectory(at: ghosttyDir, includingPropertiesForKeys: nil) {
            for file in files.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) where !file.lastPathComponent.hasPrefix(".") {
                guard found.count < limit,
                      let text = try? readSmallTextFile(file),
                      let parsed = try? ExternalThemeImporter.parse(source: text, fallbackName: file.lastPathComponent) else { continue }
                appendThemes(parsed.themes, sourceApp: "Ghostty", path: file.path)
            }
        }

        // 3. VS Code & Cursor installed theme extensions
        let extensionRoots: [(String, URL)] = [
            ("Cursor", homeDirectory.appendingPathComponent(".cursor/extensions")),
            ("VS Code", homeDirectory.appendingPathComponent(".vscode/extensions")),
        ]
        for (appName, root) in extensionRoots {
            guard let extDirs = try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) else { continue }
            for extDir in extDirs.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
                guard found.count < limit else { break }
                let pkgUrl = extDir.appendingPathComponent("package.json")
                guard let pkgText = try? readSmallTextFile(pkgUrl),
                      let pkgData = pkgText.data(using: .utf8),
                      let pkg = try? JSONSerialization.jsonObject(with: pkgData) as? [String: Any],
                      let contributes = pkg["contributes"] as? [String: Any],
                      let themeEntries = contributes["themes"] as? [[String: Any]] else { continue }

                for entry in themeEntries {
                    guard found.count < limit,
                          let relPath = entry["path"] as? String else { continue }
                    let cleanRel = relPath.hasPrefix("./") ? String(relPath.dropFirst(2)) : relPath
                    let themeFile = extDir.appendingPathComponent(cleanRel).standardizedFileURL
                    // Ensure manifest path stays inside its extension folder.
                    guard themeFile.path.hasPrefix(extDir.standardizedFileURL.path),
                          let parsed = try? ExternalThemeImporter.parseVSCodeThemeFile(
                            at: themeFile,
                            rootDirectory: extDir,
                            fallbackName: (entry["label"] as? String) ?? themeFile.deletingPathExtension().lastPathComponent,
                            uiThemeHint: entry["uiTheme"] as? String,
                            subtitle: "\(appName) Theme"
                          ) else { continue }
                    appendThemes([parsed], sourceApp: appName, path: themeFile.path)
                }
            }
        }

        return found
    }

    private static func readSmallTextFile(_ url: URL) throws -> String {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        if let size = attrs[.size] as? NSNumber, size.intValue > ExternalThemeImporter.maxFileBytes {
            throw ThemeImportError.fileTooLarge(size.intValue)
        }
        return try String(contentsOf: url, encoding: .utf8)
    }
}

// MARK: - Open VSX Registry Client (Third-Party VS Code Theme Packs)

struct OpenVsxThemeListing: Identifiable, Equatable, Sendable {
    let id: String
    let namespace: String
    let name: String
    let displayName: String
    let description: String
    let version: String
    let downloadCount: Int
    let downloadURL: URL?
    let iconURL: URL?

    var formattedDownloads: String {
        if downloadCount >= 1_000_000 {
            return String(format: "%.1fM", Double(downloadCount) / 1_000_000.0)
        }
        if downloadCount >= 1_000 {
            return String(format: "%.1fK", Double(downloadCount) / 1_000.0)
        }
        return "\(downloadCount)"
    }
}

enum OpenVsxThemeError: LocalizedError, Equatable {
    case invalidURL
    case httpStatus(Int)
    case malformedResponse
    case downloadUnavailable
    case packageTooLarge(Int)

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "Invalid Open VSX URL."
        case .httpStatus(let code):
            return "Open VSX returned HTTP \(code)."
        case .malformedResponse:
            return "Open VSX returned an unreadable response."
        case .downloadUnavailable:
            return "No downloadable .vsix package is available for this theme."
        case .packageTooLarge(let bytes):
            return "Theme package is too large (\(bytes / (1024 * 1024)) MB; limit 25 MB)."
        }
    }
}

enum OpenVsxThemeRegistry {
    static let searchEndpoint = "https://open-vsx.org/api/-/search"
    static let detailBaseEndpoint = "https://open-vsx.org/api"

    static func trustedURL(from raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw),
              url.scheme?.lowercased() == "https",
              url.host?.lowercased() == "open-vsx.org" else {
            return nil
        }
        return url
    }

    static func decodeSearchResponse(data: Data) throws -> [OpenVsxThemeListing] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = root["extensions"] as? [[String: Any]] else {
            throw OpenVsxThemeError.malformedResponse
        }
        var results: [OpenVsxThemeListing] = []
        results.reserveCapacity(items.count)
        for item in items {
            guard let ns = (item["namespace"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let name = (item["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !ns.isEmpty, !name.isEmpty else { continue }
            let rawDisplay = (item["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let displayName = rawDisplay.isEmpty ? name : rawDisplay
            let desc = (item["description"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let version = (item["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let downloads: Int
            if let num = item["downloadCount"] as? NSNumber {
                downloads = num.intValue
            } else {
                downloads = 0
            }
            let files = item["files"] as? [String: Any]
            let downloadURL = trustedURL(from: files?["download"] as? String)
            let iconURL = trustedURL(from: files?["icon"] as? String)
            results.append(OpenVsxThemeListing(
                id: "\(ns).\(name)",
                namespace: ns,
                name: name,
                displayName: displayName,
                description: desc,
                version: version,
                downloadCount: downloads,
                downloadURL: downloadURL,
                iconURL: iconURL
            ))
        }
        return results
    }

    static func search(query: String, sortBy: String = "downloadCount", size: Int = 24) async throws -> [OpenVsxThemeListing] {
        guard var components = URLComponents(string: searchEndpoint) else {
            throw OpenVsxThemeError.invalidURL
        }
        var items = [
            URLQueryItem(name: "category", value: "Themes"),
            URLQueryItem(name: "sortBy", value: sortBy),
            URLQueryItem(name: "sortOrder", value: "desc"),
            URLQueryItem(name: "size", value: String(min(max(size, 1), 40))),
        ]
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            items.append(URLQueryItem(name: "query", value: trimmed))
        }
        components.queryItems = items
        guard let url = components.url else { throw OpenVsxThemeError.invalidURL }

        var req = URLRequest(url: url)
        req.timeoutInterval = 12
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, resp) = try await URLSession.shared.data(for: req)
        if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw OpenVsxThemeError.httpStatus(http.statusCode)
        }
        return try decodeSearchResponse(data: data)
    }

    static func resolveDownloadURL(for listing: OpenVsxThemeListing) async throws -> URL {
        if let direct = listing.downloadURL {
            return direct
        }
        guard let nsEnc = listing.namespace.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let nameEnc = listing.name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let detailURL = URL(string: "\(detailBaseEndpoint)/\(nsEnc)/\(nameEnc)") else {
            throw OpenVsxThemeError.invalidURL
        }
        var req = URLRequest(url: detailURL)
        req.timeoutInterval = 12
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, resp) = try await URLSession.shared.data(for: req)
        if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw OpenVsxThemeError.httpStatus(http.statusCode)
        }
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let files = root["files"] as? [String: Any],
              let vsixURL = trustedURL(from: files["download"] as? String) else {
            throw OpenVsxThemeError.downloadUnavailable
        }
        return vsixURL
    }

    static func downloadAndExtractThemes(from listing: OpenVsxThemeListing) async throws -> [AppThemeDefinition] {
        let downloadURL = try await resolveDownloadURL(for: listing)
        var req = URLRequest(url: downloadURL)
        req.timeoutInterval = 25
        let (data, resp) = try await URLSession.shared.data(for: req)
        if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw OpenVsxThemeError.httpStatus(http.statusCode)
        }
        if data.count > ExternalThemeImporter.maxVsixBytes {
            throw OpenVsxThemeError.packageTooLarge(data.count)
        }
        let tempVsix = FileManager.default.temporaryDirectory
            .appendingPathComponent("zxcz-ovx-\(UUID().uuidString).vsix")
        try data.write(to: tempVsix, options: .atomic)
        defer { try? FileManager.default.removeItem(at: tempVsix) }
        let result = try ExternalThemeImporter.parseVsixArchive(at: tempVsix, publisher: listing.namespace)
        return result.themes
    }
}
