import AppKit
import SwiftUI

/// IDE-style file type classification: SF Symbol icon, signature brand color,
/// display badge, and syntax language identifier derived from file paths or language tags.
struct FileTypeStyle: Sendable {
    let symbol: String
    let rgb: (Double, Double, Double)?
    let badge: String
    let language: String?

    var color: Color {
        rgb.map { Color(red: $0.0, green: $0.1, blue: $0.2) } ?? .secondary
    }

    nonisolated var nsColor: NSColor {
        rgb.map { NSColor(srgbRed: CGFloat($0.0), green: CGFloat($0.1), blue: CGFloat($0.2), alpha: 1.0) } ?? .secondaryLabelColor
    }

    static func forPath(_ path: String) -> FileTypeStyle {
        let filename = (path as NSString).lastPathComponent
        let lowerName = filename.lowercased()
        let ext = (filename as NSString).pathExtension.lowercased()

        switch lowerName {
        case "dockerfile", "containerfile":
            return FileTypeStyle(symbol: "shippingbox", rgb: (0.22, 0.62, 0.96), badge: "Docker", language: "bash")
        case "makefile", "gnumakefile":
            return FileTypeStyle(symbol: "hammer", rgb: (0.88, 0.56, 0.34), badge: "Make", language: "bash")
        case "cargo.toml", "cargo.lock":
            return FileTypeStyle(symbol: "shippingbox.fill", rgb: (0.87, 0.56, 0.42), badge: "Cargo", language: "toml")
        case "package.json", "tsconfig.json":
            return FileTypeStyle(symbol: "curlybraces", rgb: (0.90, 0.75, 0.48), badge: "JSON", language: "json")
        case ".env", ".env.example", ".env.local", ".env.production":
            return FileTypeStyle(symbol: "key.horizontal", rgb: (0.90, 0.75, 0.48), badge: "ENV", language: "bash")
        default:
            break
        }

        if lowerName.hasPrefix(".env.") {
            return FileTypeStyle(symbol: "key.horizontal", rgb: (0.90, 0.75, 0.48), badge: "ENV", language: "bash")
        }

        return forExtension(ext)
    }

    static func forLanguage(_ language: String?) -> FileTypeStyle {
        let normalized = (language ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized.isEmpty {
            return FileTypeStyle(symbol: "doc.plaintext", rgb: nil, badge: "text", language: nil)
        }
        return forExtension(normalized)
    }

    static func forExtension(_ ext: String) -> FileTypeStyle {
        switch ext {
        case "swift":
            return FileTypeStyle(symbol: "swift", rgb: (0.96, 0.42, 0.28), badge: "Swift", language: "swift")
        case "rs", "rust":
            return FileTypeStyle(symbol: "gearshape.2", rgb: (0.88, 0.58, 0.44), badge: "Rust", language: "rust")
        case "ts", "mts", "cts", "typescript":
            return FileTypeStyle(symbol: "chevron.left.forwardslash.chevron.right", rgb: (0.33, 0.62, 0.96), badge: "TS", language: "ts")
        case "tsx":
            return FileTypeStyle(symbol: "atom", rgb: (0.38, 0.74, 0.98), badge: "TSX", language: "tsx")
        case "js", "mjs", "cjs", "javascript":
            return FileTypeStyle(symbol: "chevron.left.forwardslash.chevron.right", rgb: (0.94, 0.80, 0.34), badge: "JS", language: "js")
        case "jsx":
            return FileTypeStyle(symbol: "atom", rgb: (0.94, 0.80, 0.34), badge: "JSX", language: "jsx")
        case "py", "python":
            return FileTypeStyle(symbol: "chevron.left.forwardslash.chevron.right", rgb: (0.36, 0.66, 0.92), badge: "Python", language: "python")
        case "go", "golang":
            return FileTypeStyle(symbol: "chevron.left.forwardslash.chevron.right", rgb: (0.25, 0.78, 0.88), badge: "Go", language: "go")
        case "sh", "bash", "zsh", "shell", "fish":
            return FileTypeStyle(symbol: "terminal", rgb: (0.54, 0.84, 0.48), badge: ext == "shell" ? "Shell" : ext.uppercased(), language: "bash")
        case "json", "jsonc", "jsonl":
            return FileTypeStyle(symbol: "curlybraces", rgb: (0.90, 0.75, 0.48), badge: "JSON", language: "json")
        case "yaml", "yml":
            return FileTypeStyle(symbol: "list.bullet.indent", rgb: (0.88, 0.46, 0.50), badge: "YAML", language: "yaml")
        case "toml":
            return FileTypeStyle(symbol: "slider.horizontal.3", rgb: (0.74, 0.58, 0.96), badge: "TOML", language: "toml")
        case "md", "markdown", "mdx":
            return FileTypeStyle(symbol: "doc.richtext", rgb: (0.56, 0.78, 0.96), badge: "Markdown", language: "markdown")
        case "sql":
            return FileTypeStyle(symbol: "cylinder.split.1x2", rgb: (0.48, 0.80, 0.86), badge: "SQL", language: "sql")
        case "html", "htm", "xml", "svg":
            return FileTypeStyle(symbol: "chevron.left.slash.chevron.right", rgb: (0.92, 0.52, 0.32), badge: ext.uppercased(), language: "html")
        case "css", "scss", "less":
            return FileTypeStyle(symbol: "paintbrush", rgb: (0.42, 0.68, 0.96), badge: ext.uppercased(), language: "css")
        case "diff", "patch":
            return FileTypeStyle(symbol: "plus.forwardslash.minus", rgb: (0.62, 0.84, 0.56), badge: "Diff", language: "diff")
        case "c", "h", "cpp", "hpp", "cc", "mm", "m":
            return FileTypeStyle(symbol: "cpu", rgb: (0.48, 0.64, 0.94), badge: ext.uppercased(), language: "c")
        case "png", "jpg", "jpeg", "gif", "webp", "ico":
            return FileTypeStyle(symbol: "photo", rgb: (0.78, 0.56, 0.94), badge: ext.uppercased(), language: nil)
        case "lock":
            return FileTypeStyle(symbol: "lock.doc", rgb: nil, badge: "Lock", language: nil)
        default:
            let label = ext.isEmpty ? "text" : ext.uppercased()
            return FileTypeStyle(symbol: "doc.text", rgb: nil, badge: label, language: ext.isEmpty ? nil : ext)
        }
    }

    /// Splits `"apps/server/src/config.ts"` into `("config.ts", "apps/server/src")`.
    static func splitPath(_ path: String) -> (name: String, directory: String?) {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let slash = trimmed.lastIndex(of: "/") else {
            return (trimmed, nil)
        }
        let dir = String(trimmed[..<slash])
        let name = String(trimmed[trimmed.index(after: slash)...])
        return (name.isEmpty ? trimmed : name, dir.isEmpty ? nil : dir)
    }

    /// Detects if an inline code span looks like a relative file path (e.g. `apps/server/src/config.ts`, `README.md`).
    static func looksLikeFilePath(_ text: String) -> Bool {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !s.contains(" "), !s.contains("\n"), s.count <= 140 else { return false }
        if s.hasPrefix("http://") || s.hasPrefix("https://") { return false }
        let ext = (s as NSString).pathExtension.lowercased()
        let knownExts: Set<String> = [
            "swift", "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go",
            "json", "yaml", "yml", "toml", "md", "sh", "zsh", "bash", "sql",
            "css", "scss", "html", "xml", "env", "example", "lock", "txt", "c", "h", "cpp",
        ]
        if knownExts.contains(ext) { return true }
        let lower = (s as NSString).lastPathComponent.lowercased()
        return lower == "dockerfile" || lower == "makefile" || lower.hasPrefix(".env")
    }
}
