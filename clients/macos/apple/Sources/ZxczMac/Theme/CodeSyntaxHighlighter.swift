import AppKit
import SwiftUI

/// Lightweight multi-language IDE syntax highlighter (Tokyo Night / One Dark Pro inspired).
/// Single-pass UTF-8 scanner with UTF-16 run spans, coalesced styling, and 2-tier O(1) LRU cache.
enum CodeSyntaxHighlighter {
    private enum TokenRole: Equatable {
        case plain
        case keyword
        case string
        case comment
        case number
        case type
        case function
        case property
        case flag
        case diffAdd
        case diffRemove
        case diffHunk
    }

    private struct TokenSpan {
        let utf8Start: Int
        var utf8End: Int
        let utf16Start: Int
        var utf16End: Int
        let role: TokenRole
    }

    struct CustomPalette: Equatable, Hashable, Sendable {
        let plain: UInt32
        let keyword: UInt32
        let string: UInt32
        let comment: UInt32
        let number: UInt32
        let type: UInt32
        let function: UInt32
        let property: UInt32
        let flag: UInt32
        let diffAdd: UInt32
        let diffRemove: UInt32
        let diffHunk: UInt32
    }

    private struct Palette {
        struct RGB {
            let r: Double
            let g: Double
            let b: Double
            init(_ r: Double, _ g: Double, _ b: Double) { self.r = r; self.g = g; self.b = b }
            init(hex: UInt32) {
                self.r = Double((hex >> 16) & 0xFF) / 255.0
                self.g = Double((hex >> 8) & 0xFF) / 255.0
                self.b = Double(hex & 0xFF) / 255.0
            }
            var color: Color { Color(red: r, green: g, blue: b) }
            var nsColor: NSColor { NSColor(srgbRed: CGFloat(r), green: CGFloat(g), blue: CGFloat(b), alpha: 1.0) }
        }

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

        let nsPlain: NSColor
        let nsKeyword: NSColor
        let nsString: NSColor
        let nsComment: NSColor
        let nsNumber: NSColor
        let nsType: NSColor
        let nsFunction: NSColor
        let nsProperty: NSColor
        let nsFlag: NSColor
        let nsDiffAdd: NSColor
        let nsDiffRemove: NSColor
        let nsDiffHunk: NSColor

        init(
            plain: RGB, keyword: RGB, string: RGB, comment: RGB, number: RGB,
            type: RGB, function: RGB, property: RGB, flag: RGB,
            diffAdd: RGB, diffRemove: RGB, diffHunk: RGB
        ) {
            self.plain = plain.color; self.keyword = keyword.color; self.string = string.color; self.comment = comment.color
            self.number = number.color; self.type = type.color; self.function = function.color; self.property = property.color
            self.flag = flag.color; self.diffAdd = diffAdd.color; self.diffRemove = diffRemove.color; self.diffHunk = diffHunk.color
            self.nsPlain = plain.nsColor; self.nsKeyword = keyword.nsColor; self.nsString = string.nsColor
            self.nsComment = comment.nsColor; self.nsNumber = number.nsColor; self.nsType = type.nsColor
            self.nsFunction = function.nsColor; self.nsProperty = property.nsColor; self.nsFlag = flag.nsColor
            self.nsDiffAdd = diffAdd.nsColor; self.nsDiffRemove = diffRemove.nsColor; self.nsDiffHunk = diffHunk.nsColor
        }

        func color(for role: TokenRole) -> Color {
            switch role {
            case .plain: plain
            case .keyword: keyword
            case .string: string
            case .comment: comment
            case .number: number
            case .type: type
            case .function: function
            case .property: property
            case .flag: flag
            case .diffAdd: diffAdd
            case .diffRemove: diffRemove
            case .diffHunk: diffHunk
            }
        }

        func nsColor(for role: TokenRole) -> NSColor {
            switch role {
            case .plain: nsPlain
            case .keyword: nsKeyword
            case .string: nsString
            case .comment: nsComment
            case .number: nsNumber
            case .type: nsType
            case .function: nsFunction
            case .property: nsProperty
            case .flag: nsFlag
            case .diffAdd: nsDiffAdd
            case .diffRemove: nsDiffRemove
            case .diffHunk: nsDiffHunk
            }
        }

        static let light = Palette(
            plain: RGB(0.14, 0.16, 0.20),
            keyword: RGB(0.62, 0.14, 0.68),
            string: RGB(0.12, 0.50, 0.22),
            comment: RGB(0.45, 0.49, 0.55),
            number: RGB(0.72, 0.36, 0.06),
            type: RGB(0.06, 0.46, 0.58),
            function: RGB(0.14, 0.38, 0.78),
            property: RGB(0.10, 0.46, 0.56),
            flag: RGB(0.74, 0.22, 0.26),
            diffAdd: RGB(0.10, 0.52, 0.24),
            diffRemove: RGB(0.76, 0.18, 0.22),
            diffHunk: RGB(0.52, 0.26, 0.76)
        )

        static let dark = Palette(
            plain: RGB(0.80, 0.82, 0.87),
            keyword: RGB(0.73, 0.60, 0.92),
            string: RGB(0.58, 0.77, 0.50),
            comment: RGB(0.45, 0.49, 0.57),
            number: RGB(0.88, 0.65, 0.44),
            type: RGB(0.48, 0.77, 0.86),
            function: RGB(0.51, 0.68, 0.92),
            property: RGB(0.55, 0.78, 0.90),
            flag: RGB(0.87, 0.50, 0.54),
            diffAdd: RGB(0.48, 0.78, 0.55),
            diffRemove: RGB(0.88, 0.49, 0.52),
            diffHunk: RGB(0.73, 0.60, 0.92)
        )

        static func forScheme(_ scheme: ColorScheme, custom: CustomPalette? = nil) -> Palette {
            if let custom {
                return Palette(
                    plain: RGB(hex: custom.plain),
                    keyword: RGB(hex: custom.keyword),
                    string: RGB(hex: custom.string),
                    comment: RGB(hex: custom.comment),
                    number: RGB(hex: custom.number),
                    type: RGB(hex: custom.type),
                    function: RGB(hex: custom.function),
                    property: RGB(hex: custom.property),
                    flag: RGB(hex: custom.flag),
                    diffAdd: RGB(hex: custom.diffAdd),
                    diffRemove: RGB(hex: custom.diffRemove),
                    diffHunk: RGB(hex: custom.diffHunk)
                )
            }
            return scheme == .light ? light : dark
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
        let customPalette: CustomPalette?
    }

    private final class LRUCache<Key: Hashable, Value> {
        private final class Node {
            let key: Key
            var value: Value
            weak var prev: Node?
            var next: Node?
            init(key: Key, value: Value) { self.key = key; self.value = value }
        }

        private var map: [Key: Node] = [:]
        private var head: Node?
        private var tail: Node?
        private let capacity: Int

        init(capacity: Int) { self.capacity = max(1, capacity) }

        deinit {
            var cur = head
            head = nil
            tail = nil
            while let node = cur {
                let next = node.next
                node.next = nil
                cur = next
            }
        }

        var count: Int { map.count }

        func get(_ key: Key) -> Value? {
            guard let node = map[key] else { return nil }
            moveToFront(node)
            return node.value
        }

        func set(_ value: Value, for key: Key) {
            if let node = map[key] {
                node.value = value
                moveToFront(node)
                return
            }
            let node = Node(key: key, value: value)
            map[key] = node
            insertAtFront(node)
            if map.count > capacity, let lru = tail {
                removeNode(lru)
                map.removeValue(forKey: lru.key)
            }
        }

        private func moveToFront(_ node: Node) {
            guard head !== node else { return }
            removeNode(node)
            insertAtFront(node)
        }

        private func insertAtFront(_ node: Node) {
            node.prev = nil
            node.next = head
            head?.prev = node
            head = node
            if tail == nil { tail = node }
        }

        private func removeNode(_ node: Node) {
            let prev = node.prev
            let next = node.next
            if let prev { prev.next = next } else { head = next }
            if let next { next.prev = prev } else { tail = prev }
            node.prev = nil
            node.next = nil
        }
    }

    private final class HighlightCacheBox: @unchecked Sendable {
        private let lock = NSLock()
        private let lineLRU = LRUCache<CacheKey, AttributedString>(capacity: 2_048)
        private let blockLRU = LRUCache<CacheKey, AttributedString>(capacity: 192)
        private let maxLineBytes = 240
        private let maxBlockBytes = 48_000

        private func isLine(_ key: CacheKey) -> Bool {
            key.code.utf8.count <= maxLineBytes && !key.code.contains("\n")
        }

        func get(_ key: CacheKey) -> AttributedString? {
            lock.lock()
            defer { lock.unlock() }
            if isLine(key) {
                return lineLRU.get(key)
            }
            return blockLRU.get(key)
        }

        func set(_ value: AttributedString, for key: CacheKey) {
            let bytes = key.code.utf8.count
            guard bytes <= maxBlockBytes else { return }
            lock.lock()
            defer { lock.unlock() }
            if bytes <= maxLineBytes && !key.code.contains("\n") {
                lineLRU.set(value, for: key)
            } else {
                blockLRU.set(value, for: key)
            }
        }

        func stats() -> (lines: Int, blocks: Int) {
            lock.lock()
            defer { lock.unlock() }
            return (lineLRU.count, blockLRU.count)
        }
    }

    private static let cache = HighlightCacheBox()
    private static let maxCodeHighlightBytes = 24_000
    private static let chunkHighlightSizeBytes = 4_096
    private static let maxChunkedHighlightBytes = 196_608
    private static let maxDiffHighlightBytes = 32_768

    static func cacheCountsForTesting() -> (lines: Int, blocks: Int) {
        cache.stats()
    }

    static func cachedHighlight(
        _ code: String,
        language: String?,
        colorScheme: ColorScheme = .dark,
        customPalette: CustomPalette? = nil
    ) -> AttributedString? {
        let key = CacheKey(
            code: code,
            language: (language ?? "").lowercased(),
            isDark: colorScheme == .dark,
            customPalette: customPalette
        )
        return cache.get(key)
    }

    static func highlight(
        _ code: String,
        language: String?,
        colorScheme: ColorScheme = .dark,
        cacheable: Bool = true,
        customPalette: CustomPalette? = nil
    ) -> AttributedString {
        let key = CacheKey(
            code: code,
            language: (language ?? "").lowercased(),
            isDark: colorScheme == .dark,
            customPalette: customPalette
        )
        if cacheable, let cached = cache.get(key) {
            return cached
        }
        let result = computeAttributedString(code, language: language, colorScheme: colorScheme, customPalette: customPalette)
        if cacheable {
            cache.set(result, for: key)
        }
        return result
    }

    static func highlightNSAttributed(
        _ code: String,
        language: String?,
        colorScheme: ColorScheme = .dark,
        fontSize: CGFloat,
        lineHeight: CGFloat? = nil,
        cacheable: Bool = true,
        customPalette: CustomPalette? = nil
    ) -> NSAttributedString {
        let palette = Palette.forScheme(colorScheme, custom: customPalette)
        let baseFont = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let commentDesc = baseFont.fontDescriptor.withSymbolicTraits(baseFont.fontDescriptor.symbolicTraits.union(.italic))
        let italicFont = NSFont(descriptor: commentDesc, size: fontSize) ?? baseFont

        var baseAttrs: [NSAttributedString.Key: Any] = [
            .font: baseFont,
            .foregroundColor: palette.nsPlain,
        ]
        if let lineHeight {
            let para = NSMutableParagraphStyle()
            para.minimumLineHeight = lineHeight
            para.maximumLineHeight = lineHeight
            baseAttrs[.paragraphStyle] = para
        }
        let out = NSMutableAttributedString(string: code, attributes: baseAttrs)
        guard !code.isEmpty else {
            return (out.copy() as? NSAttributedString) ?? NSAttributedString(attributedString: out)
        }

        var copy = code
        copy.makeContiguousUTF8()
        let spans: [TokenSpan] = copy.withUTF8 { scanSpans(bytes: $0, language: language) }
        out.beginEditing()
        for span in spans where span.role != .plain {
            let range = NSRange(location: span.utf16Start, length: span.utf16End - span.utf16Start)
            guard range.length > 0 else { continue }
            out.addAttribute(.foregroundColor, value: palette.nsColor(for: span.role), range: range)
            if span.role == .comment {
                out.addAttribute(.font, value: italicFont, range: range)
            }
        }
        out.endEditing()
        _ = cacheable
        return (out.copy() as? NSAttributedString) ?? NSAttributedString(attributedString: out)
    }

    private static func computeAttributedString(
        _ code: String,
        language: String?,
        colorScheme: ColorScheme,
        customPalette: CustomPalette? = nil
    ) -> AttributedString {
        let palette = Palette.forScheme(colorScheme, custom: customPalette)
        guard !code.isEmpty else { return AttributedString() }

        var copy = code
        copy.makeContiguousUTF8()
        let spans = copy.withUTF8 { scanSpans(bytes: $0, language: language) }
        if spans.count == 1, spans[0].role == .plain {
            var plain = AttributedString(copy)
            plain.foregroundColor = palette.plain
            return plain
        }

        var out = AttributedString()
        let utf8 = copy.utf8
        var cursor = utf8.startIndex
        var cursorByte = 0

        for span in spans {
            if span.utf8Start > cursorByte {
                cursor = utf8.index(cursor, offsetBy: span.utf8Start - cursorByte)
                cursorByte = span.utf8Start
            }
            let endIdx = utf8.index(cursor, offsetBy: span.utf8End - cursorByte)
            var part = AttributedString(copy[cursor..<endIdx])
            part.foregroundColor = palette.color(for: span.role)
            if span.role == .comment {
                part.font = .system(size: 12, design: .monospaced).italic()
            }
            out.append(part)
            cursor = endIdx
            cursorByte = span.utf8End
        }
        return out
    }

    private static func appendCoalesced(
        _ spans: inout [TokenSpan],
        utf8Start: Int,
        utf8End: Int,
        utf16Start: Int,
        utf16End: Int,
        role: TokenRole
    ) {
        guard utf8End > utf8Start else { return }
        if let lastIdx = spans.indices.last, spans[lastIdx].role == role, spans[lastIdx].utf8End == utf8Start {
            spans[lastIdx].utf8End = utf8End
            spans[lastIdx].utf16End = utf16End
            return
        }
        spans.append(TokenSpan(
            utf8Start: utf8Start,
            utf8End: utf8End,
            utf16Start: utf16Start,
            utf16End: utf16End,
            role: role
        ))
    }

    @inline(__always)
    private static func scalarUnits(firstByte b: UInt8) -> (utf8: Int, utf16: Int) {
        if b < 0x80 { return (1, 1) }
        if b < 0xE0 { return (2, 1) }
        if b < 0xF0 { return (3, 1) }
        return (4, 2)
    }

    @inline(__always)
    private static func advanceOne(bytes: UnsafeBufferPointer<UInt8>, byteIndex i: inout Int, utf16Offset u: inout Int) {
        let units = scalarUnits(firstByte: bytes[i])
        i = min(bytes.count, i + units.utf8)
        u += units.utf16
    }

    @inline(__always)
    private static func isAsciiWhitespace(_ b: UInt8) -> Bool {
        b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D || b == 0x0B || b == 0x0C
    }

    @inline(__always)
    private static func isAsciiDigit(_ b: UInt8) -> Bool {
        b >= 0x30 && b <= 0x39
    }

    @inline(__always)
    private static func isAsciiHexDigit(_ b: UInt8) -> Bool {
        (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66)
    }

    @inline(__always)
    private static func isAsciiLetter(_ b: UInt8) -> Bool {
        (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
    }

    private static func isUnicodeIdentStart(bytes: UnsafeBufferPointer<UInt8>, at i: Int) -> Bool {
        let b = bytes[i]
        if b < 0x80 { return isAsciiLetter(b) || b == 0x5F }
        let uLen = scalarUnits(firstByte: b).utf8
        guard i + uLen <= bytes.count else { return false }
        let sub = String(decoding: bytes[i..<(i + uLen)], as: UTF8.self)
        return sub.first.map { $0.isLetter || $0 == "_" } ?? false
    }

    private static func isUnicodeIdentContinue(bytes: UnsafeBufferPointer<UInt8>, at i: Int, yamlDash: Bool) -> Bool {
        let b = bytes[i]
        if b < 0x80 {
            return isAsciiLetter(b) || isAsciiDigit(b) || b == 0x5F || (yamlDash && b == 0x2D)
        }
        let uLen = scalarUnits(firstByte: b).utf8
        guard i + uLen <= bytes.count else { return false }
        let sub = String(decoding: bytes[i..<(i + uLen)], as: UTF8.self)
        return sub.first.map { $0.isLetter || $0.isNumber || $0 == "_" } ?? false
    }

    private static func totalUTF16Length(bytes: UnsafeBufferPointer<UInt8>) -> Int {
        var i = 0
        var u = 0
        while i < bytes.count {
            advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
        }
        return u
    }

    private static func scanSpans(
        bytes: UnsafeBufferPointer<UInt8>,
        language: String?
    ) -> [TokenSpan] {
        let fam = family(for: language)
        if fam == .diff {
            return scanDiffSpans(bytes: bytes)
        }
        let count = bytes.count
        if count > maxCodeHighlightBytes {
            return scanChunkedSpans(bytes: bytes, fam: fam)
        }
        return scanSingleChunkSpans(bytes: bytes, fam: fam, baseUTF8: 0, baseUTF16: 0)
    }

    /// 4KB line-aligned chunked highlighter for large files (>24KB up to 192KB), preventing
    /// the plain-text cliff while keeping per-chunk latency bounded.
    private static func scanChunkedSpans(
        bytes: UnsafeBufferPointer<UInt8>,
        fam: Family
    ) -> [TokenSpan] {
        let count = bytes.count
        var spans: [TokenSpan] = []
        spans.reserveCapacity(min(2_048, max(64, count / 16)))

        var byteCursor = 0
        var utf16Cursor = 0
        let limit = min(count, maxChunkedHighlightBytes)

        while byteCursor < limit {
            var chunkEnd = min(limit, byteCursor + chunkHighlightSizeBytes)
            // Snap chunk boundary forward to the next newline so lines/tokens never split mid-scalar.
            while chunkEnd < limit && bytes[chunkEnd - 1] != 0x0A {
                chunkEnd += 1
            }
            let slice = UnsafeBufferPointer(rebasing: bytes[byteCursor..<chunkEnd])
            let chunkSpans = scanSingleChunkSpans(
                bytes: slice,
                fam: fam,
                baseUTF8: byteCursor,
                baseUTF16: utf16Cursor
            )
            for sp in chunkSpans {
                appendCoalesced(
                    &spans,
                    utf8Start: sp.utf8Start,
                    utf8End: sp.utf8End,
                    utf16Start: sp.utf16Start,
                    utf16End: sp.utf16End,
                    role: sp.role
                )
            }
            if let last = chunkSpans.last {
                utf16Cursor = last.utf16End
            } else {
                utf16Cursor += totalUTF16Length(bytes: slice)
            }
            byteCursor = chunkEnd
        }

        if byteCursor < count {
            let tailSlice = UnsafeBufferPointer(rebasing: bytes[byteCursor..<count])
            let tailUTF16 = totalUTF16Length(bytes: tailSlice)
            appendCoalesced(
                &spans,
                utf8Start: byteCursor,
                utf8End: count,
                utf16Start: utf16Cursor,
                utf16End: utf16Cursor + tailUTF16,
                role: .plain
            )
        }
        return spans
    }

    private static func scanSingleChunkSpans(
        bytes: UnsafeBufferPointer<UInt8>,
        fam: Family,
        baseUTF8: Int,
        baseUTF16: Int
    ) -> [TokenSpan] {
        let count = bytes.count
        var spans: [TokenSpan] = []
        spans.reserveCapacity(min(256, max(16, count / 8)))
        var i = 0
        var u = 0
        var lineStart = true

        func emit(_ startI: Int, _ endI: Int, _ startU: Int, _ endU: Int, _ role: TokenRole) {
            appendCoalesced(
                &spans,
                utf8Start: baseUTF8 + startI,
                utf8End: baseUTF8 + endI,
                utf16Start: baseUTF16 + startU,
                utf16End: baseUTF16 + endU,
                role: role
            )
        }

        while i < count {
            let b = bytes[i]

            if b == 0x0A { // '\n'
                emit(i, i + 1, u, u + 1, .plain)
                i += 1
                u += 1
                lineStart = true
                continue
            }

            // Line comments: //, #, -- (SQL)
            if (fam == .cLike && b == 0x2F && i + 1 < count && bytes[i + 1] == 0x2F)
                || ((fam == .shell || fam == .python || fam == .yamlToml) && b == 0x23)
                || (fam == .sql && b == 0x2D && i + 1 < count && bytes[i + 1] == 0x2D)
            {
                let startI = i, startU = u
                while i < count && bytes[i] != 0x0A {
                    advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                }
                emit(startI, i, startU, u, .comment)
                lineStart = false
                continue
            }

            // Block comments: /* ... */
            if fam == .cLike && b == 0x2F && i + 1 < count && bytes[i + 1] == 0x2A {
                let startI = i, startU = u
                i += 2; u += 2
                while i + 1 < count && !(bytes[i] == 0x2A && bytes[i + 1] == 0x2F) {
                    advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                }
                if i + 1 < count {
                    i += 2; u += 2
                } else if i < count {
                    advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                }
                emit(startI, i, startU, u, .comment)
                lineStart = false
                continue
            }

            // Strings: "...", '...', `...`
            if b == 0x22 || b == 0x27 || (b == 0x60 && (fam == .cLike || fam == .shell)) {
                let quote = b
                let startI = i, startU = u
                i += 1; u += 1
                while i < count {
                    let cur = bytes[i]
                    if cur == 0x5C && i + 1 < count { // '\\'
                        i += 1; u += 1
                        advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                        continue
                    }
                    if cur == quote {
                        i += 1; u += 1
                        break
                    }
                    if cur == 0x0A && quote != 0x60 { break }
                    advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                }
                var j = i
                while j < count && (bytes[j] == 0x20 || bytes[j] == 0x09) { j += 1 }
                let isJsonKey = (fam == .json || fam == .cLike) && quote == 0x22 && j < count && bytes[j] == 0x3A
                emit(startI, i, startU, u, isJsonKey ? .property : .string)
                lineStart = false
                continue
            }

            // Attributes / decorators / env vars: @State, $HOME, ${VAR}
            if (b == 0x40 && (fam == .cLike || fam == .python)) || (b == 0x24 && fam == .shell) {
                let startI = i, startU = u
                i += 1; u += 1
                if b == 0x24 && i < count && bytes[i] == 0x7B { // '${'
                    while i < count && bytes[i] != 0x7D && bytes[i] != 0x0A {
                        advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                    }
                    if i < count && bytes[i] == 0x7D { i += 1; u += 1 }
                } else {
                    while i < count && isUnicodeIdentContinue(bytes: bytes, at: i, yamlDash: false) {
                        advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                    }
                }
                emit(startI, i, startU, u, b == 0x24 ? .flag : .function)
                lineStart = false
                continue
            }

            // Shell CLI flags: --flag, -x
            if fam == .shell && b == 0x2D && i + 1 < count && (isUnicodeIdentStart(bytes: bytes, at: i + 1) && bytes[i + 1] != 0x5F || bytes[i + 1] == 0x2D) {
                let prevIsSpace = i == 0 || isAsciiWhitespace(bytes[i - 1])
                if prevIsSpace {
                    let startI = i, startU = u
                    while i < count && !isAsciiWhitespace(bytes[i]) && bytes[i] != 0x3D {
                        advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                    }
                    emit(startI, i, startU, u, .flag)
                    lineStart = false
                    continue
                }
            }

            // Numbers (ASCII digits; matches prior behavior without backtracking into preceding identifiers)
            if isAsciiDigit(b) {
                let prevIdent = i > 0 && (isAsciiLetter(bytes[i - 1]) || bytes[i - 1] == 0x5F || bytes[i - 1] >= 0x80)
                if !prevIdent {
                    let startI = i, startU = u
                    while i < count && (isAsciiHexDigit(bytes[i]) || bytes[i] == 0x2E || bytes[i] == 0x5F || bytes[i] == 0x78 || bytes[i] == 0x58) {
                        i += 1; u += 1
                    }
                    emit(startI, i, startU, u, .number)
                    lineStart = false
                    continue
                }
            }

            // Identifiers, keywords, types, functions, YAML/TOML keys
            if isUnicodeIdentStart(bytes: bytes, at: i) {
                let startI = i, startU = u
                while i < count && isUnicodeIdentContinue(bytes: bytes, at: i, yamlDash: fam == .yamlToml) {
                    advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                }
                let word = String(decoding: bytes[startI..<i], as: UTF8.self)

                var j = i
                while j < count && (bytes[j] == 0x20 || bytes[j] == 0x09) { j += 1 }
                let followedByParen = j < count && bytes[j] == 0x28
                let followedByColonOrEq = j < count && (bytes[j] == 0x3A || bytes[j] == 0x3D)

                let role: TokenRole
                if fam == .yamlToml && lineStart && followedByColonOrEq {
                    role = .property
                } else if literals.contains(word) {
                    role = .number
                } else if (fam == .cLike && cLikeKeywords.contains(word))
                    || (fam == .python && pythonKeywords.contains(word))
                    || (fam == .shell && shellKeywords.contains(word))
                    || (fam == .sql && sqlKeywords.contains(word.uppercased()))
                {
                    role = .keyword
                } else if followedByParen && fam != .shell {
                    role = .function
                } else if let first = word.first, first.isUppercase, fam != .shell && fam != .sql {
                    role = .type
                } else {
                    role = .plain
                }
                emit(startI, i, startU, u, role)
                lineStart = false
                continue
            }

            // Plain punctuation / whitespace batch
            let startI = i, startU = u
            var hasNonHorizontalSpace = false
            while i < count {
                let c = bytes[i]
                if c == 0x0A || c == 0x2F || c == 0x23 || c == 0x22 || c == 0x27 || c == 0x60
                    || c == 0x40 || c == 0x24 || c == 0x2D || isAsciiDigit(c) || isUnicodeIdentStart(bytes: bytes, at: i)
                {
                    if i == startI {
                        if c != 0x20 && c != 0x09 { hasNonHorizontalSpace = true }
                        advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                        continue
                    }
                    break
                }
                if c != 0x20 && c != 0x09 { hasNonHorizontalSpace = true }
                advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
            }
            if hasNonHorizontalSpace { lineStart = false }
            emit(startI, i, startU, u, .plain)
        }

        return spans
    }

    private static func scanDiffSpans(bytes: UnsafeBufferPointer<UInt8>) -> [TokenSpan] {
        let count = bytes.count
        var spans: [TokenSpan] = []
        spans.reserveCapacity(min(256, max(16, count / 40)))
        var i = 0
        var u = 0

        while i < count {
            if i >= maxDiffHighlightBytes {
                let restStartI = i, restStartU = u
                while i < count {
                    advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                }
                appendCoalesced(&spans, utf8Start: restStartI, utf8End: i, utf16Start: restStartU, utf16End: u, role: .plain)
                break
            }

            let lineStartI = i
            let lineStartU = u
            while i < count {
                let b = bytes[i]
                advanceOne(bytes: bytes, byteIndex: &i, utf16Offset: &u)
                if b == 0x0A { break }
            }

            let len = i - lineStartI
            let role: TokenRole
            if len >= 2 && bytes[lineStartI] == 0x40 && bytes[lineStartI + 1] == 0x40 {
                role = .diffHunk
            } else if bytes[lineStartI] == 0x2B && !(len >= 3 && bytes[lineStartI + 1] == 0x2B && bytes[lineStartI + 2] == 0x2B) {
                role = .diffAdd
            } else if bytes[lineStartI] == 0x2D && !(len >= 3 && bytes[lineStartI + 1] == 0x2D && bytes[lineStartI + 2] == 0x2D) {
                role = .diffRemove
            } else {
                role = .plain
            }
            appendCoalesced(&spans, utf8Start: lineStartI, utf8End: i, utf16Start: lineStartU, utf16End: u, role: role)
        }
        return spans
    }
}
