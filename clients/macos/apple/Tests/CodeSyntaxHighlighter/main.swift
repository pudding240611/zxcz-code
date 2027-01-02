import AppKit
import SwiftUI

private func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("CodeSyntaxHighlighter test failed: \(message)\n", stderr)
        exit(1)
    }
}

let swiftSample = """
// Comment with 中文 and 🚀 emoji
let café_count = 42 // inline
func greet(_ name: String) -> String {
    return "Hi \\(name) 👋"
}
"""

let swiftAttr = CodeSyntaxHighlighter.highlight(swiftSample, language: "swift", colorScheme: .dark)
check(String(swiftAttr.characters) == swiftSample, "Highlighted AttributedString text must match input verbatim")
check(swiftAttr.runs.count > 4 && swiftAttr.runs.count < 25, "Coalesced runs should stay compact, got \(swiftAttr.runs.count)")

let swiftNS = CodeSyntaxHighlighter.highlightNSAttributed(
    swiftSample,
    language: "swift",
    colorScheme: .dark,
    fontSize: 12.0,
    lineHeight: 17.0
)
check(swiftNS.string == swiftSample, "NSAttributedString text must match input verbatim")
check(swiftNS.length == swiftSample.utf16.count, "UTF-16 NSAttributedString length mismatch")

// Verify surrogate-pair emoji offset alignment on comment & keyword after multi-byte scalar
let emojiSample = "// 🚀🔥 comment\nlet ok = true"
let emojiNS = CodeSyntaxHighlighter.highlightNSAttributed(
    emojiSample,
    language: "swift",
    colorScheme: .light,
    fontSize: 12.0
)
check(emojiNS.string == emojiSample, "Emoji NSAttributedString text mismatch")
let letRange = (emojiNS.string as NSString).range(of: "let")
let commentColor = emojiNS.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? NSColor
let letColor = emojiNS.attribute(.foregroundColor, at: letRange.location, effectiveRange: nil) as? NSColor
check(commentColor != nil && letColor != nil && commentColor != letColor, "UTF-16 offset must land accurately on `let` after surrogate-pair emoji")

// Verify cacheable: false does not pollute cache, and cachedHighlight reflects stored entries
let uncached = "let uncachedToken = 99"
_ = CodeSyntaxHighlighter.highlight(uncached, language: "swift", colorScheme: .dark, cacheable: false)
check(CodeSyntaxHighlighter.cachedHighlight(uncached, language: "swift", colorScheme: .dark) == nil, "cacheable: false must not insert into LRU")

let cachedLine = "let cachedToken = 100"
_ = CodeSyntaxHighlighter.highlight(cachedLine, language: "swift", colorScheme: .dark, cacheable: true)
check(CodeSyntaxHighlighter.cachedHighlight(cachedLine, language: "swift", colorScheme: .dark) != nil, "cacheable: true single line must populate cachedHighlight")

// Verify multi-language & diff highlighting (including >32KB diff cap)
let pyAttr = CodeSyntaxHighlighter.highlight("@decorator\ndef f(x):\n  # note\n  return True\n", language: "python", colorScheme: .light)
check(!pyAttr.runs.isEmpty, "Python highlighting must produce styled runs")

let sqlAttr = CodeSyntaxHighlighter.highlight("SELECT id FROM items -- comment\nWHERE id = 1;", language: "sql", colorScheme: .dark)
check(!sqlAttr.runs.isEmpty, "SQL highlighting must produce styled runs")

let diffPrefix = "@@ -1,2 +1,2 @@\n-old\n+new\n"
let longDiff = diffPrefix + String(repeating: "+extra diff line 1234567890\n", count: 1_500)
let diffAttr = CodeSyntaxHighlighter.highlight(longDiff, language: "diff", colorScheme: .dark)
check(String(diffAttr.characters) == longDiff, "Long diff highlight must preserve full string")
let diffNS = CodeSyntaxHighlighter.highlightNSAttributed(longDiff, language: "diff", colorScheme: .dark, fontSize: 11.5)
check(diffNS.length == longDiff.utf16.count, "Long diff NSAttributedString must preserve full UTF-16 length")

// Verify O(1) LRU capacity bounding on 2,200 single-line keys (cap 2,048)
for i in 0..<2_200 {
    _ = CodeSyntaxHighlighter.highlight("let lru_line_\(i) = \(i)", language: "swift", colorScheme: .dark)
}
let stats = CodeSyntaxHighlighter.cacheCountsForTesting()
check(stats.lines <= 2_048 && stats.blocks <= 192, "2-tier LRU counts must stay within bounds: \(stats)")
check(CodeSyntaxHighlighter.cachedHighlight("let lru_line_0 = 0", language: "swift", colorScheme: .dark) == nil, "Oldest single-line entry must evict past 2,048")
check(CodeSyntaxHighlighter.cachedHighlight("let lru_line_2199 = 2199", language: "swift", colorScheme: .dark) != nil, "Newest single-line entry must remain cached")

// Verify 4KB chunked incremental highlighting keeps full syntax colors above the old 24KB cliff (e.g. 36KB file)
let largeSwift = String(repeating: "func compute(_ n: Int) -> Int { return n + 42 } // 🚀\n", count: 700)
check(largeSwift.utf8.count > 32_000, "Large Swift sample must exceed 24KB cliff")
let largeNS = CodeSyntaxHighlighter.highlightNSAttributed(largeSwift, language: "swift", colorScheme: .dark, fontSize: 12.0)
check(largeNS.string == largeSwift && largeNS.length == largeSwift.utf16.count, "Chunked large highlight must preserve exact UTF-16 length")
let tailRange = (largeNS.string as NSString).range(of: "return", options: .backwards)
let tailPlainRange = (largeNS.string as NSString).range(of: "// 🚀", options: .backwards)
let tailKeywordColor = largeNS.attribute(.foregroundColor, at: tailRange.location, effectiveRange: nil) as? NSColor
let tailCommentColor = largeNS.attribute(.foregroundColor, at: tailPlainRange.location, effectiveRange: nil) as? NSColor
check(tailKeywordColor != nil && tailCommentColor != nil && tailKeywordColor != tailCommentColor, "Chunked highlighter must colorize tokens beyond 24KB")

print("CodeSyntaxHighlighter UTF-8/UTF-16, 4KB chunking, and 2-tier LRU tests passed.")
