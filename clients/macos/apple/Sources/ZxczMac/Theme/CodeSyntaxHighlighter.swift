import SwiftUI

/// Lightweight multi-language IDE syntax highlighter (Tokyo Night / One Dark Pro inspired).
/// Produces native SwiftUI `AttributedString` with zero external dependencies.
enum CodeSyntaxHighlighter {
    private struct Palette {
        let plain: Color
        let keyword: Color
        let string: Color
        let comment: Color
        let number: Color
        let type: Color
        let function: Color
        let property: Color
        let flag: Color
        let diffAdd: Color
        let diffRemove: Color
        let diffHunk: Color

        static func forScheme(_ scheme: ColorScheme) -> Palette {
            if scheme == .light {
                return Palette(
                    plain: Color(red: 0.14, green: 0.16, blue: 0.20),
                    keyword: Color(red: 0.62, green: 0.14, blue: 0.68),
                    string: Color(red: 0.12, green: 0.50, blue: 0.22),
                    comment: Color(red: 0.45, green: 0.49, blue: 0.55),
                    number: Color(red: 0.72, green: 0.36, blue: 0.06),
                    type: Color(red: 0.06, green: 0.46, blue: 0.58),
                    function: Color(red: 0.14, green: 0.38, blue: 0.78),
                    property: Color(red: 0.10, green: 0.46, blue: 0.56),
                    flag: Color(red: 0.74, green: 0.22, blue: 0.26),
                    diffAdd: Color(red: 0.10, green: 0.52, blue: 0.24),
                    diffRemove: Color(red: 0.76, green: 0.18, blue: 0.22),
                    diffHunk: Color(red: 0.52, green: 0.26, blue: 0.76)
                )
            }
            return Palette(
                plain: Color(red: 0.85, green: 0.87, blue: 0.92),
                keyword: Color(red: 0.75, green: 0.58, blue: 0.97),   // Soft violet
                string: Color(red: 0.62, green: 0.81, blue: 0.42),    // Sage green
                comment: Color(red: 0.47, green: 0.51, blue: 0.60),   // Muted slate
                number: Color(red: 0.96, green: 0.63, blue: 0.38),    // Warm amber
                type: Color(red: 0.45, green: 0.82, blue: 0.92),      // Soft cyan
                function: Color(red: 0.48, green: 0.66, blue: 0.97),  // Sky blue
                property: Color(red: 0.52, green: 0.82, blue: 0.96),  // Light teal
                flag: Color(red: 0.92, green: 0.46, blue: 0.50),      // Soft coral
                diffAdd: Color(red: 0.54, green: 0.85, blue: 0.48),
                diffRemove: Color(red: 0.94, green: 0.45, blue: 0.48),
                diffHunk: Color(red: 0.75, green: 0.58, blue: 0.97)
            )
        }
    }

    private enum Family {
        case cLike, shell, json, yamlToml, diff, sql, python
    }

    private static func family(for language: String?) -> Family {
        switch (language ?? "").lowercased() {
        case "sh", "bash", "zsh", "shell", "fish":
            return .shell
        case "json", "jsonc", "jsonl":
            return .json
        case "yaml", "yml", "toml":
            return .yamlToml
        case "diff", "patch":
            return .diff
        case "sql":
            return .sql
        case "py", "python":
            return .python
        default:
            return .cLike
        }
    }

    private static let cLikeKeywords: Set<String> = [
        "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
        "crate", "default", "defer", "do", "dyn", "else", "enum", "export", "extends",
        "extension", "extern", "fileprivate", "final", "finally", "fn", "for", "from",
        "func", "function", "guard", "if", "impl", "import", "in", "init", "interface",
        "internal", "is", "let", "loop", "match", "mod", "move", "mut", "new", "open",
        "override", "package", "private", "protocol", "pub", "public", "readonly", "ref",
        "return", "self", "Self", "some", "static", "struct", "super", "switch", "throw",
        "throws", "trait", "try", "type", "typealias", "typeof", "unsafe", "use", "var",
        "void", "where", "while", "yield", "go", "chan", "select", "range", "map",
    ]

    private static let pythonKeywords: Set<String> = [
        "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
        "del", "elif", "else", "except", "finally", "for", "from", "global", "if",
        "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise",
        "return", "try", "while", "with", "yield", "match", "case",
    ]

    private static let shellKeywords: Set<String> = [
        "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case",
        "esac", "function", "local", "export", "set", "unset", "return", "exit", "echo",
        "printf", "cd", "sudo", "ssh", "git", "pnpm", "npm", "npx", "node", "cargo",
        "swift", "docker", "curl", "grep", "awk", "sed", "cat", "ls", "rm", "cp", "mv",
        "mkdir", "chmod", "python3", "true", "false",
    ]

    private static let sqlKeywords: Set<String> = [
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
        "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER",
        "OUTER", "ON", "AND", "OR", "NOT", "NULL", "AS", "ORDER", "BY", "GROUP", "HAVING",
        "LIMIT", "OFFSET", "DISTINCT", "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "PRAGMA",
        "BEGIN", "COMMIT", "ROLLBACK", "CASE", "WHEN", "THEN", "ELSE", "END", "IN", "IS",
    ]

    private static let literals: Set<String> = [
        "true", "false", "null", "nil", "None", "True", "False", "undefined", "NaN",
    ]

    private struct CacheKey: Hashable {
        let code: String
        let language: String
        let isDark: Bool
    }

    private final class HighlightCacheBox: @unchecked Sendable {
        private let lock = NSLock()
        private var map: [CacheKey: AttributedString] = [:]
        private var order: [CacheKey] = []
        private let maxEntries = 180

        func get(_ key: CacheKey) -> AttributedString? {
            lock.lock()
            defer { lock.unlock() }
            return map[key]
        }

        func set(_ value: AttributedString, for key: CacheKey) {
            lock.lock()
            defer { lock.unlock() }
            if map[key] == nil {
                if map.count >= maxEntries, let oldest = order.first {
                    order.removeFirst()
                    map.removeValue(forKey: oldest)
                }
                order.append(key)
            }
            map[key] = value
        }
    }

    private static let cache = HighlightCacheBox()

    static func highlight(
        _ code: String,
        language: String?,
        colorScheme: ColorScheme = .dark
    ) -> AttributedString {
        let key = CacheKey(
            code: code,
            language: (language ?? "").lowercased(),
            isDark: colorScheme == .dark
        )
        if let cached = cache.get(key) {
            return cached
        }
        let result = computeHighlight(code, language: language, colorScheme: colorScheme)
        cache.set(result, for: key)
        return result
    }

    private static func computeHighlight(
        _ code: String,
        language: String?,
        colorScheme: ColorScheme
    ) -> AttributedString {
        let palette = Palette.forScheme(colorScheme)
        let fam = family(for: language)

        if fam == .diff {
            return highlightDiff(code, palette: palette)
        }

        // Fast path for huge blocks to keep scrolling 120fps
        if code.count > 24_000 {
            var plain = AttributedString(code)
            plain.foregroundColor = palette.plain
            return plain
        }

        let chars = Array(code)
        let count = chars.count
        var out = AttributedString()
        var i = 0
        var lineStart = true

        func append(_ text: String, color: Color, italic: Bool = false) {
            var part = AttributedString(text)
            part.foregroundColor = color
            if italic {
                part.font = .system(size: 12, design: .monospaced).italic()
            }
            out.append(part)
        }

        while i < count {
            let ch = chars[i]

            if ch == "\n" {
                append("\n", color: palette.plain)
                i += 1
                lineStart = true
                continue
            }

            // Line comments: //, #, -- (SQL)
            if (fam == .cLike && ch == "/" && i + 1 < count && chars[i + 1] == "/")
                || ((fam == .shell || fam == .python || fam == .yamlToml) && ch == "#")
                || (fam == .sql && ch == "-" && i + 1 < count && chars[i + 1] == "-")
            {
                let start = i
                while i < count && chars[i] != "\n" { i += 1 }
                append(String(chars[start..<i]), color: palette.comment, italic: true)
                lineStart = false
                continue
            }

            // Block comments: /* ... */
            if fam == .cLike && ch == "/" && i + 1 < count && chars[i + 1] == "*" {
                let start = i
                i += 2
                while i + 1 < count && !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                i = min(count, i + 2)
                append(String(chars[start..<i]), color: palette.comment, italic: true)
                lineStart = false
                continue
            }

            // Strings: "...", '...', `...`
            if ch == "\"" || ch == "'" || (ch == "`" && (fam == .cLike || fam == .shell)) {
                let quote = ch
                let start = i
                i += 1
                while i < count {
                    if chars[i] == "\\" && i + 1 < count {
                        i += 2
                        continue
                    }
                    if chars[i] == quote {
                        i += 1
                        break
                    }
                    if chars[i] == "\n" && quote != "`" { break }
                    i += 1
                }
                let token = String(chars[start..<i])
                // JSON key detection ("key":)
                var j = i
                while j < count && (chars[j] == " " || chars[j] == "\t") { j += 1 }
                let isJsonKey = (fam == .json || fam == .cLike) && quote == "\"" && j < count && chars[j] == ":"
                append(token, color: isJsonKey ? palette.property : palette.string)
                lineStart = false
                continue
            }

            // Attributes / decorators / env vars: @State, $HOME, ${VAR}
            if (ch == "@" && (fam == .cLike || fam == .python)) || (ch == "$" && fam == .shell) {
                let start = i
                i += 1
                if ch == "$" && i < count && chars[i] == "{" {
                    while i < count && chars[i] != "}" && chars[i] != "\n" { i += 1 }
                    if i < count && chars[i] == "}" { i += 1 }
                } else {
                    while i < count && (chars[i].isLetter || chars[i].isNumber || chars[i] == "_") { i += 1 }
                }
                append(String(chars[start..<i]), color: ch == "$" ? palette.flag : palette.function)
                lineStart = false
                continue
            }

            // Shell CLI flags: --flag, -x
            if fam == .shell && ch == "-" && i + 1 < count && (chars[i + 1].isLetter || chars[i + 1] == "-") {
                let prevIsSpace = i == 0 || chars[i - 1].isWhitespace
                if prevIsSpace {
                    let start = i
                    while i < count && !chars[i].isWhitespace && chars[i] != "=" { i += 1 }
                    append(String(chars[start..<i]), color: palette.flag)
                    lineStart = false
                    continue
                }
            }

            // Numbers
            if ch.isNumber {
                let prevIdent = i > 0 && (chars[i - 1].isLetter || chars[i - 1] == "_")
                if !prevIdent {
                    let start = i
                    while i < count && (chars[i].isNumber || chars[i] == "." || chars[i] == "_" || chars[i] == "x" || chars[i] == "X" || ("a"..."f").contains(chars[i]) || ("A"..."F").contains(chars[i])) {
                        i += 1
                    }
                    append(String(chars[start..<i]), color: palette.number)
                    lineStart = false
                    continue
                }
            }

            // Identifiers, keywords, types, functions, YAML/TOML keys
            if ch.isLetter || ch == "_" {
                let start = i
                while i < count && (chars[i].isLetter || chars[i].isNumber || chars[i] == "_" || (fam == .yamlToml && chars[i] == "-")) {
                    i += 1
                }
                let word = String(chars[start..<i])

                var j = i
                while j < count && (chars[j] == " " || chars[j] == "\t") { j += 1 }
                let followedByParen = j < count && chars[j] == "("
                let followedByColonOrEq = j < count && (chars[j] == ":" || chars[j] == "=")

                if fam == .yamlToml && lineStart && followedByColonOrEq {
                    append(word, color: palette.property)
                } else if literals.contains(word) {
                    append(word, color: palette.number)
                } else if (fam == .cLike && cLikeKeywords.contains(word))
                    || (fam == .python && pythonKeywords.contains(word))
                    || (fam == .shell && shellKeywords.contains(word))
                    || (fam == .sql && sqlKeywords.contains(word.uppercased()))
                {
                    append(word, color: palette.keyword)
                } else if followedByParen && fam != .shell {
                    append(word, color: palette.function)
                } else if let first = word.first, first.isUppercase, fam != .shell && fam != .sql {
                    append(word, color: palette.type)
                } else {
                    append(word, color: palette.plain)
                }
                lineStart = false
                continue
            }

            // Plain punctuation / whitespace batch
            let start = i
            i += 1
            while i < count {
                let c = chars[i]
                if c == "\n" || c == "/" || c == "#" || c == "\"" || c == "'" || c == "`"
                    || c == "@" || c == "$" || c == "-" || c.isNumber || c.isLetter || c == "_"
                {
                    break
                }
                i += 1
            }
            let chunk = String(chars[start..<i])
            if !chunk.trimmingCharacters(in: .whitespaces).isEmpty {
                lineStart = false
            }
            append(chunk, color: palette.plain)
        }

        return out
    }

    private static func highlightDiff(_ code: String, palette: Palette) -> AttributedString {
        var out = AttributedString()
        let lines = code.split(separator: "\n", omittingEmptySubsequences: false)
        for (idx, rawLine) in lines.enumerated() {
            let line = String(rawLine)
            var part = AttributedString(idx == lines.count - 1 ? line : line + "\n")
            if line.hasPrefix("@@") {
                part.foregroundColor = palette.diffHunk
            } else if line.hasPrefix("+") && !line.hasPrefix("+++") {
                part.foregroundColor = palette.diffAdd
            } else if line.hasPrefix("-") && !line.hasPrefix("---") {
                part.foregroundColor = palette.diffRemove
            } else {
                part.foregroundColor = palette.plain
            }
            out.append(part)
        }
        return out
    }
}
