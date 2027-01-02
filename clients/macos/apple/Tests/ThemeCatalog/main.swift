import Foundation

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

// 1. All 10 curated built-in themes pass scientific WCAG reading-comfort bounds
expect(BuiltInThemeCatalog.all.count == 10, "expected 10 curated built-in themes, got \(BuiltInThemeCatalog.all.count)")
var seenIds = Set<String>()
var seenDigests = Set<UInt64>()
for theme in BuiltInThemeCatalog.all {
    expect(seenIds.insert(theme.id).inserted, "duplicate built-in theme id: \(theme.id)")
    for variant in [theme.dark, theme.light] {
        let label = "\(theme.id)[\(variant.isDark ? "dark" : "light")]"
        let proseRatio = variant.proseContrastRatio
        let headingRatio = variant.headingContrastRatio
        let linkRatio = variant.linkContrastRatio
        expect(proseRatio >= 7.5 && proseRatio <= 14.5, "\(label) prose contrast \(proseRatio) out of comfort range [7.5, 14.5]")
        expect(headingRatio > proseRatio, "\(label) heading contrast \(headingRatio) must exceed prose \(proseRatio)")
        expect(linkRatio >= 4.5, "\(label) link contrast \(linkRatio) must pass WCAG AA (>= 4.5)")
        expect(seenDigests.insert(variant.digest).inserted, "digest collision for \(label)")
    }
}

// 2. Color parsing (hex 3/4/6/8, rgb, color(srgb), color(display-p3))
expect(ThemeRGB.parse("#fff")?.rgb.hex == 0xFFFFFF, "3-char hex parse failed")
expect(ThemeRGB.parse("#11223380")?.alpha ?? 0 > 0.49 && ThemeRGB.parse("#11223380")?.alpha ?? 0 < 0.51, "8-char hex alpha parse failed")
expect(ThemeRGB.parse("rgb(17, 34, 51)")?.rgb.hex == 0x112233, "rgb() parse failed")
expect(ThemeRGB.parse("color(srgb 1 0 0)")?.rgb.hex == 0xFF0000, "color(srgb) parse failed")
expect(ThemeRGB.parse("color(display-p3 0.2 0.4 0.8)") != nil, "color(display-p3) parse failed")

// 3. JSONC comment & trailing-comma stripping preserves URLs inside strings
let jsoncSample = """
// VS Code theme with comments and trailing commas
{
  /* block comment */
  "name": "Nord Custom",
  "type": "dark",
  "homepage": "https://example.com//not-a-comment",
  "colors": {
    "editor.background": "#000000",
    "editor.foreground": "#FFFFFF", // extreme 21:1 glare should be softly clamped
    "sideBar.background": "#0d0f14",
    "textLink.foreground": "#88C0D0",
    "button.background": "#5E81AC",
  },
  "tokenColors": [
    { "scope": "comment", "settings": { "foreground": "#616E88" } },
    { "scope": ["keyword", "storage.type"], "settings": { "foreground": "#81A1C1" } },
    { "scope": "string.quoted", "settings": { "foreground": "#A3BE8C" } },
  ],
}
"""
let vscodeRes = try ExternalThemeImporter.parse(source: jsoncSample)
expect(vscodeRes.detectedFormat == .vscode, "expected .vscode format")
expect(vscodeRes.themes.count == 1, "expected 1 VS Code theme")
let vsTheme = vscodeRes.themes[0]
expect(vsTheme.name == "Nord Custom", "expected name Nord Custom, got \(vsTheme.name)")
expect(vsTheme.primaryAppearance == "dark", "expected dark primaryAppearance")
expect(vsTheme.dark.proseContrastRatio <= 13.0 && vsTheme.dark.proseContrastRatio >= 8.0, "glare clamping failed on #FFF/#000: \(vsTheme.dark.proseContrastRatio)")
expect(vsTheme.dark.syntax.keyword.hex == 0x81A1C1, "VS Code tokenColors keyword color mismatch")
expect(vsTheme.dark.syntax.string.hex == 0xA3BE8C, "VS Code tokenColors string color mismatch")

// 4. Zed multi-theme pack import
let zedPack = """
{
  "name": "Kanagawa Pack",
  "themes": [
    {
      "name": "Kanagawa Wave",
      "appearance": "dark",
      "style": {
        "background": "#16161D",
        "editor.background": "#1F1F28",
        "surface.background": "#2A2A37",
        "text": "#DCD7BA",
        "text.muted": "#727169",
        "text.accent": "#7E9CD8",
        "syntax": {
          "keyword": { "color": "#957FB8" },
          "string": { "color": "#98BB6C" },
          "function": { "color": "#7E9CD8" }
        }
      }
    },
    {
      "name": "Kanagawa Lotus",
      "appearance": "light",
      "style": {
        "background": "#E7DBA0",
        "editor.background": "#F2ECBC",
        "text": "#545464",
        "text.accent": "#4D699B"
      }
    }
  ]
}
"""
let zedRes = try ExternalThemeImporter.parse(source: zedPack)
expect(zedRes.detectedFormat == .zed, "expected .zed format")
expect(zedRes.themes.count == 2, "expected 2 themes from Zed pack")
expect(zedRes.themes[0].primaryAppearance == "dark" && zedRes.themes[0].dark.syntax.keyword.hex == 0x957FB8, "Zed dark syntax mismatch")
expect(zedRes.themes[1].primaryAppearance == "light", "Zed light appearance mismatch")

// 5. zxcz / T3 Theme v1 export & re-import round-trip
let exportedJson = ExternalThemeImporter.exportZxczV1JSON(BuiltInThemeCatalog.tokyoNight)
let v1Res = try ExternalThemeImporter.parse(source: exportedJson)
expect(v1Res.detectedFormat == .zxczV1, "expected .zxczV1 format")
expect(v1Res.themes.count == 1 && v1Res.themes[0].primaryAppearance == "dual", "zxcz v1 dual round-trip failed")
expect(v1Res.themes[0].dark.canvas.hex == BuiltInThemeCatalog.tokyoNight.dark.canvas.hex, "zxcz v1 dark canvas mismatch")
expect(v1Res.themes[0].light.canvas.hex == BuiltInThemeCatalog.tokyoNight.light.canvas.hex, "zxcz v1 light canvas mismatch")

// 6. Ghostty plain-text theme import
let ghosttySample = """
# Dracula Ghostty theme
background = #282a36
foreground = #f8f8f2
selection-background = #44475a
cursor-color = #bd93f9
palette = 1=#ff5555
palette = 2=#50fa7b
palette = 3=#f1fa8c
palette = 4=#bd93f9
palette = 5=#ff79c6
palette = 6=#8be9fd
palette = 8=#6272a4
"""
let ghosttyRes = try ExternalThemeImporter.parse(source: ghosttySample, fallbackName: "dracula")
expect(ghosttyRes.detectedFormat == .ghostty, "expected .ghostty format")
expect(ghosttyRes.themes[0].name == "Dracula", "expected humanized name Dracula, got \(ghosttyRes.themes[0].name)")
expect(ghosttyRes.themes[0].dark.canvas.hex == 0x282A36, "Ghostty canvas mismatch")
expect(ghosttyRes.themes[0].dark.syntax.string.hex == 0x50FA7B, "Ghostty ANSI green -> string syntax mismatch")

// 7. Read-only LocalIdeThemeScanner fixture + path-traversal safety
let tempHome = FileManager.default.temporaryDirectory.appendingPathComponent("zxcz-theme-scan-\(UUID().uuidString)")
defer { try? FileManager.default.removeItem(at: tempHome) }
let zedDir = tempHome.appendingPathComponent(".config/zed/themes")
let ghosttyDir = tempHome.appendingPathComponent(".config/ghostty/themes")
let vsExtDir = tempHome.appendingPathComponent(".cursor/extensions/sample.theme-1.0.0")
let vsThemesDir = vsExtDir.appendingPathComponent("themes")
try FileManager.default.createDirectory(at: zedDir, withIntermediateDirectories: true)
try FileManager.default.createDirectory(at: ghosttyDir, withIntermediateDirectories: true)
try FileManager.default.createDirectory(at: vsThemesDir, withIntermediateDirectories: true)
try zedPack.write(to: zedDir.appendingPathComponent("kanagawa.json"), atomically: true, encoding: .utf8)
try ghosttySample.write(to: ghosttyDir.appendingPathComponent("dracula"), atomically: true, encoding: .utf8)
try jsoncSample.write(to: vsThemesDir.appendingPathComponent("nord-custom.json"), atomically: true, encoding: .utf8)
let pkgJson = """
{
  "contributes": {
    "themes": [
      { "label": "Nord Custom", "path": "./themes/nord-custom.json" },
      { "label": "Evil Escape", "path": "../../../../etc/passwd" }
    ]
  }
}
"""
try pkgJson.write(to: vsExtDir.appendingPathComponent("package.json"), atomically: true, encoding: .utf8)

let scanned = LocalIdeThemeScanner.scan(homeDirectory: tempHome)
expect(scanned.count == 4, "expected 4 scanned themes (2 Zed + 1 Ghostty + 1 Cursor), got \(scanned.count)")
expect(!scanned.contains(where: { $0.theme.name == "Evil Escape" }), "path traversal entry must be rejected")

// 8. VS Code .vsix package import with "include" inheritance + richer workbench tokens
let vsixWork = FileManager.default.temporaryDirectory.appendingPathComponent("zxcz-vsix-test-\(UUID().uuidString)")
defer { try? FileManager.default.removeItem(at: vsixWork) }
let vsixExtThemes = vsixWork.appendingPathComponent("extension/themes")
try FileManager.default.createDirectory(at: vsixExtThemes, withIntermediateDirectories: true)
let baseThemeJson = """
{
  "type": "dark",
  "colors": {
    "editor.background": "#1E1E2E",
    "editor.foreground": "#CDD6F4",
    "sideBar.background": "#181825",
    "list.activeSelectionBackground": "#313244",
    "textCodeBlock.background": "#11111B",
    "tab.activeBorderTop": "#CBA6F7"
  },
  "tokenColors": [
    { "scope": "keyword.operator", "settings": { "foreground": "#CBA6F7" } }
  ]
}
"""
let childThemeJson = """
{
  "name": "Catppuccin Custom Mocha",
  "include": "./base.json",
  "colors": {
    "button.background": "#89B4FA"
  },
  "tokenColors": [
    { "scope": "meta.function-call", "settings": { "foreground": "#89B4FA" } }
  ]
}
"""
let vsixPkgJson = """
{
  "publisher": "catppuccin",
  "contributes": {
    "themes": [
      { "label": "Catppuccin Custom Mocha", "uiTheme": "vs-dark", "path": "./themes/mocha.json" }
    ]
  }
}
"""
try baseThemeJson.write(to: vsixExtThemes.appendingPathComponent("base.json"), atomically: true, encoding: .utf8)
try childThemeJson.write(to: vsixExtThemes.appendingPathComponent("mocha.json"), atomically: true, encoding: .utf8)
try vsixPkgJson.write(to: vsixWork.appendingPathComponent("extension/package.json"), atomically: true, encoding: .utf8)

let vsixFile = vsixWork.appendingPathComponent("catppuccin-test.vsix")
let zipProc = Process()
zipProc.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
zipProc.currentDirectoryURL = vsixWork
zipProc.arguments = ["-qr", vsixFile.path, "extension"]
try zipProc.run()
zipProc.waitUntilExit()
expect(zipProc.terminationStatus == 0, "failed to create test .vsix archive")

let vsixRes = try ExternalThemeImporter.parseVsixArchive(at: vsixFile)
expect(vsixRes.detectedFormat == .vscode && vsixRes.themes.count == 1, "expected 1 theme from .vsix archive")
let vsixTheme = vsixRes.themes[0]
expect(vsixTheme.name == "Catppuccin Custom Mocha", "unexpected .vsix theme name: \(vsixTheme.name)")
expect(vsixTheme.subtitle == "VS Code · catppuccin", "unexpected .vsix subtitle: \(vsixTheme.subtitle)")
expect(vsixTheme.dark.canvas.hex == 0x1E1E2E, ".vsix inherited editor.background mismatch")
expect(vsixTheme.dark.selectedStrong.hex == 0x313244, ".vsix list.activeSelectionBackground mismatch")
expect(vsixTheme.dark.bgCodeBlock.hex == 0x11111B, ".vsix textCodeBlock.background mismatch")
expect(vsixTheme.dark.accent.hex == 0x89B4FA, ".vsix child button.background override mismatch")
expect(vsixTheme.dark.syntax.keyword.hex == 0xCBA6F7, ".vsix inherited tokenColors keyword mismatch")
expect(vsixTheme.dark.syntax.function.hex == 0x89B4FA, ".vsix child tokenColors function mismatch")

// 9. Open VSX search JSON response decoding + trusted URL filtering
let openVsxSample = """
{
  "extensions": [
    {
      "namespace": "zhuangtongfa",
      "name": "Material-theme",
      "displayName": "One Dark Pro",
      "description": "Atom's iconic One Dark theme for Visual Studio Code",
      "version": "3.17.0",
      "downloadCount": 1450200,
      "files": {
        "download": "https://open-vsx.org/api/zhuangtongfa/Material-theme/3.17.0/file/zhuangtongfa.Material-theme-3.17.0.vsix",
        "icon": "https://evil.example.com/spoof.png"
      }
    }
  ]
}
"""
let listings = try OpenVsxThemeRegistry.decodeSearchResponse(data: Data(openVsxSample.utf8))
expect(listings.count == 1, "expected 1 decoded Open VSX listing")
expect(listings[0].displayName == "One Dark Pro", "Open VSX displayName mismatch")
expect(listings[0].formattedDownloads == "1.5M", "Open VSX formattedDownloads mismatch: \(listings[0].formattedDownloads)")
expect(listings[0].downloadURL?.host == "open-vsx.org", "Open VSX trusted downloadURL missing")
expect(listings[0].iconURL == nil, "Open VSX untrusted icon host must be rejected")

print("ThemeCatalog 10 built-in palettes, 4-format + .vsix importer, Open VSX decoder, contrast clamping, and local IDE scanner checks passed.")
