import AppKit
import Foundation
import QuartzCore
import SwiftUI

private func log(_ message: String) {
    FileHandle.standardOutput.write(Data((message + "\n").utf8))
}

private func check(
    _ condition: Bool,
    _ message: @autoclosure () -> String = "check failed",
    file: StaticString = #fileID,
    line: UInt = #line
) {
    guard !condition else { return }
    let text = "FAIL [\(file):\(line)]: \(message())\n"
    FileHandle.standardError.write(Data(text.utf8))
    exit(1)
}

private func percentile(_ sortedMs: [Double], _ p: Double) -> Double {
    guard !sortedMs.isEmpty else { return 0 }
    let idx = min(sortedMs.count - 1, max(0, Int((Double(sortedMs.count - 1) * p).rounded())))
    return sortedMs[idx]
}

private final class DeallocProbe {
    let label: String
    init(_ label: String) { self.label = label }
}

private final class LockedStringList: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String] = []

    func append(_ v: String) { lock.lock(); values.append(v); lock.unlock() }
    func removeAll() { lock.lock(); values.removeAll(); lock.unlock() }
    var count: Int { lock.lock(); defer { lock.unlock() }; return values.count }
    var isEmpty: Bool { count == 0 }
    func snapshot() -> [String] { lock.lock(); defer { lock.unlock() }; return values }
}

@inline(never)
private func freshHeapString(_ s: String?) -> String? {
    guard let s else { return nil }
    var bytes = Array(s.utf8)
    bytes.append(0x20)
    bytes.removeLast()
    return String(decoding: bytes, as: UTF8.self)
}

private func freshDecodedRow(_ r: FfiTranscriptRow) -> FfiTranscriptRow {
    FfiTranscriptRow(
        position: r.position,
        itemId: freshHeapString(r.itemId)!,
        itemType: freshHeapString(r.itemType)!,
        ordinal: r.ordinal,
        runId: freshHeapString(r.runId),
        status: freshHeapString(r.status),
        streaming: r.streaming,
        title: freshHeapString(r.title),
        text: freshHeapString(r.text),
        detail: freshHeapString(r.detail),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        contentDigest: r.contentDigest
    )
}

private func makeRow(
    position: UInt64,
    id: String,
    type: String,
    streaming: Bool = false,
    status: String? = "completed",
    title: String? = nil,
    text: String? = nil,
    detail: String? = nil
) -> FfiTranscriptRow {
    let digest = computeTranscriptRowDigest(
        itemType: type,
        status: status,
        streaming: streaming,
        title: title,
        text: text,
        detail: detail
    )
    return FfiTranscriptRow(
        position: position, itemId: id, itemType: type, ordinal: Int64(position),
        runId: "run-1", status: status, streaming: streaming, title: title,
        text: text, detail: detail, createdAt: "2026-12-17T00:00:00Z", updatedAt: "2026-12-17T00:00:00Z",
        contentDigest: digest
    )
}

private enum FixtureMarkdown {
    nonisolated static func render(core: ZxczClientCore, itemId: String, text: String) -> [FfiRenderedBlock] {
        if text.hasPrefix("```stream:") {
            return [.codeBlock(language: "swift", code: String(text.dropFirst(10)))]
        }
        if text.hasPrefix("```crlf") {
            return [.codeBlock(language: "swift", code: "let a = 1\r\nlet b = 2\r\nlet c = 3")]
        }
        if text.contains("```tabcjk") {
            let code = "\t\t\tfunc\t中文代码测试函数名称很长很长() -> String\n\t\t\treturn \"🚀中文测试宽字符对齐验证\"\n// LAST_LINE_VISIBLE"
            return [.codeBlock(language: "swift", code: code)]
        }
        return core.renderMarkdown(itemId: itemId, markdown: text)
    }

    nonisolated static func makeRenderer(core: ZxczClientCore) -> @Sendable (String, String) -> [FfiRenderedBlock] {
        { [core] id, text in render(core: core, itemId: id, text: text) }
    }

    nonisolated static func makeRecordingRenderer(
        recorder: LockedStringList,
        base: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
    ) -> @Sendable (String, String) -> [FfiRenderedBlock] {
        { [recorder] id, text in
            recorder.append(id)
            return base(id, text)
        }
    }
}

@MainActor
@inline(never)
private func makeDetachedProseTextView() -> NSTextView {
    autoreleasepool {
        let tv = TranscriptBaseCellView.makeProseTextView()
        tv.frame = NSRect(x: 0, y: 0, width: 240, height: 120)
        return tv
    }
}

@MainActor
private func runCacheAndEstimationChecks(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock],
    strictBenchmark: Bool
) {
    // 0. TextKit 1 storage & layoutManager ownership under -O + assistant cell segment-view pooling.
    let detachedTextView = autoreleasepool {
        makeDetachedProseTextView()
    }
    check(detachedTextView.textStorage != nil && detachedTextView.layoutManager != nil && detachedTextView.textContainer != nil,
          "makeProseTextView() must retain TextKit 1 storage, layoutManager, and textContainer under -O")
    check(detachedTextView.layoutManager is TranscriptInlineCodeLayoutManager,
          "makeProseTextView() must install TranscriptInlineCodeLayoutManager for rounded inline code pills")
    check(detachedTextView.layoutManager?.backgroundLayoutEnabled == false,
          "makeProseTextView() must disable idle RunLoop backgroundLayoutEnabled")
    let pillSegments = TranscriptRowRenderer.buildSegmentsFromBlocks(
        body: "Use `Foo.swift` and `cn()`",
        blocks: [
            .paragraph(spans: [
                FfiStyledSpan(text: "Use ", bold: false, italic: false, code: false, strikethrough: false, math: false, linkUrl: nil),
                FfiStyledSpan(text: "Foo.swift", bold: false, italic: false, code: true, strikethrough: false, math: false, linkUrl: nil),
                FfiStyledSpan(text: " and ", bold: false, italic: false, code: false, strikethrough: false, math: false, linkUrl: nil),
                FfiStyledSpan(text: "cn()", bold: false, italic: false, code: true, strikethrough: false, math: false, linkUrl: nil),
            ])
        ],
        style: baseStyle,
        segmentStore: TranscriptSegmentAttributedStore(capacity: 16)
    )
    if case .prose(let attr, _)? = pillSegments.first {
        let codeRange = (attr.string as NSString).range(of: "Foo.swift")
        check(codeRange.location != NSNotFound, "Inline code text must remain verbatim")
        check(attr.attribute(.zxczInlineCodePill, at: codeRange.location, effectiveRange: nil) != nil,
              "Inline code span must carry .zxczInlineCodePill for rounded pill rendering")
        check(attr.attribute(.backgroundColor, at: codeRange.location, effectiveRange: nil) == nil,
              "Inline code span must not use raw rectangular .backgroundColor")
    } else {
        check(false, "Expected prose segment for inline code pill verification")
    }
    detachedTextView.textStorage?.setAttributedString(NSAttributedString(string: "Hello TextKit"))
    check(detachedTextView.string == "Hello TextKit", "Prose NSTextView textStorage mutations must update string")
    if let container = detachedTextView.textContainer, let layoutManager = detachedTextView.layoutManager {
        container.containerSize = NSSize(width: 240, height: CGFloat.greatestFiniteMagnitude)
        layoutManager.ensureLayout(for: container)
        let used = layoutManager.usedRect(for: container)
        check(used.width > 10 && used.height > 8, "TextKit 1 layout must compute valid bounds on detached cell text view")
    }

    let poolRenderCache = TranscriptRenderCache()
    let poolCell = TranscriptAssistantCellView(identifier: TranscriptRowKind.assistant.identifier)
    let multiSegRowA = makeRow(
        position: 0,
        id: "pool-a",
        type: "assistant_message",
        text: "Para 1\n\nPara 2\n\nPara 3\n\n```swift\nlet x = 1\n```\n\nPara 4"
    )
    poolCell.configure(entry: TranscriptRowEntry(row: multiSegRowA), style: baseStyle, renderMarkdown: renderMd, renderCache: poolRenderCache)
    check(poolCell.segmentViews.count == 3, "Expected 3 segments (coalesced prose + 1 code card + trailing prose), got \(poolCell.segmentViews.count)")
    if let firstProse = poolCell.segmentViews.first as? NSTextView {
        check(firstProse.string.contains("Para 1") && firstProse.string.contains("Para 2") && firstProse.string.contains("Para 3"),
              "Contiguous prose paragraphs must coalesce into one cross-paragraph selectable NSTextView")
    } else {
        check(false, "Expected first coalesced segment to be NSTextView")
    }
    let proseAllocsAfterFirst = TranscriptBaseCellView.makeProseTextViewCallCount

    let shortRow = makeRow(position: 1, id: "pool-short", type: "assistant_message", text: "Single short paragraph.")
    poolCell.prepareForReuse()
    poolCell.configure(entry: TranscriptRowEntry(row: shortRow), style: baseStyle, renderMarkdown: renderMd, renderCache: poolRenderCache)
    check(poolCell.segmentViews.count == 1, "Short row must display 1 segment view")

    let multiSegRowB = makeRow(
        position: 2,
        id: "pool-b",
        type: "assistant_message",
        text: "Second 1\n\nSecond 2\n\nSecond 3\n\n```swift\nlet y = 2\n```\n\nSecond 4"
    )
    poolCell.prepareForReuse()
    poolCell.configure(entry: TranscriptRowEntry(row: multiSegRowB), style: baseStyle, renderMarkdown: renderMd, renderCache: poolRenderCache)
    check(poolCell.segmentViews.count == 3, "Expanded recycled cell must rebind 3 segments")
    check(TranscriptBaseCellView.makeProseTextViewCallCount == proseAllocsAfterFirst,
          "Recycling an assistant cell across 3 -> 1 -> 3 segments must pool spare prose NSTextViews with 0 new allocations")

    // 0b. Native GFM table card + display/inline LaTeX math block verification.
    let richRow = makeRow(
        position: 3,
        id: "rich-table-math",
        type: "assistant_message",
        text: """
        Inline formula $E = mc^2$ before table:

        | Name | Latency | Status |
        | :--- | ---: | :---: |
        | Render | 1.2ms | OK |
        | Layout | 0.8ms | OK |

        $$
        \\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}
        $$
        """
    )
    let richEntry = TranscriptRowEntry(row: richRow)
    let richCell = TranscriptAssistantCellView(identifier: TranscriptRowKind.assistant.identifier)
    richCell.configure(entry: richEntry, style: baseStyle, renderMarkdown: renderMd, renderCache: poolRenderCache)
    check(richCell.segmentViews.contains { $0 is TranscriptTableCardView },
          "GFM table markdown must render a native TranscriptTableCardView")
    check(richCell.segmentViews.contains { $0 is TranscriptMathCardView },
          "Display math block must render a native TranscriptMathCardView")
    let richHeightA = TranscriptRowRenderer.measureHeight(for: richEntry, contentWidth: 680, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    let richHeightB = TranscriptRowRenderer.measureHeight(for: richEntry, contentWidth: 680, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    check(richHeightA > 140 && richHeightA == richHeightB,
          "Table + Math row height must be deterministic and cover both cards, got \(richHeightA) vs \(richHeightB)")
    // 1. TranscriptLRUCache weak-prev deallocation + O(1) incremental eviction & invalidation.
    weak var weakFirst: DeallocProbe?
    weak var weakMiddle: DeallocProbe?
    weak var weakLast: DeallocProbe?
    autoreleasepool {
        let probeCache = TranscriptLRUCache<String, DeallocProbe>(capacity: 16)
        let p1 = DeallocProbe("first")
        let p2 = DeallocProbe("middle")
        let p3 = DeallocProbe("third")
        let p4 = DeallocProbe("last")
        weakFirst = p1; weakMiddle = p2; weakLast = p4
        _ = probeCache.set(p1, for: "a")
        _ = probeCache.set(p2, for: "b")
        _ = probeCache.set(p3, for: "c")
        _ = probeCache.set(p4, for: "d")
        _ = probeCache.get("b")
        check(probeCache.count == 4 && probeCache.linkedNodeCount == 4, "Expected 4 linked LRU nodes")
    }
    check(weakFirst == nil && weakMiddle == nil && weakLast == nil,
          "Releasing a nonempty TranscriptLRUCache must deallocate all nodes and cached values without retain cycles")

    let smallCache = TranscriptHeightCache(maxEntries: 64)
    for i in 0..<100 {
        let k = TranscriptHeightCacheKey(itemId: "k-\(i)", contentHash: UInt64(i), width: 780, fontScale: baseStyle.fontScale, expanded: false)
        smallCache.store(CGFloat(40 + i), for: k)
    }
    check(smallCache.count == 64 && smallCache.linkedNodeCount == 64, "LRU height cache must cap at 64 entries")
    let newestKey = TranscriptHeightCacheKey(itemId: "k-99", contentHash: 99, width: 780, fontScale: baseStyle.fontScale, expanded: false)
    check(smallCache.height(for: newestKey) == 139, "Newest height entry must survive eviction")
    smallCache.invalidate(itemId: "k-99")
    check(smallCache.peek(for: newestKey) == nil && smallCache.count == 63 && smallCache.linkedNodeCount == 63,
          "Invalidating itemId must unlink its node")

    let streamCache = TranscriptHeightCache(maxEntries: 128)
    for step in 0..<5_000 {
        streamCache.invalidate(itemId: "stream-item")
        let key = TranscriptHeightCacheKey(itemId: "stream-item", contentHash: UInt64(step % 3), width: 780, fontScale: baseStyle.fontScale, expanded: false)
        streamCache.store(CGFloat(50 + (step % 10)), for: key)
    }
    check(streamCache.count == 1 && streamCache.linkedNodeCount == 1,
          "Repeated invalidation below capacity must keep 1 live entry, got count=\(streamCache.count)")

    // 1b. Render cache deduplicates streaming revisions and bounds streaming metadata on row eviction.
    let streamRenderCache = TranscriptRenderCache(maxRows: 64, maxCodeBlocks: 64)
    for i in 0..<40 {
        let r = makeRow(position: UInt64(i), id: "static-\(i)", type: "assistant_message", text: "Static row \(i)")
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: TranscriptRowEntry(row: r), style: baseStyle, renderMarkdown: renderMd, renderCache: streamRenderCache)
    }
    for token in 0..<200 {
        let r = makeRow(position: 99, id: "streaming-msg", type: "assistant_message", streaming: true, text: "```stream:let v = \(token)\nprint(\(token))")
        let entry = TranscriptRowEntry(row: r)
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: entry, style: baseStyle, renderMarkdown: renderMd, renderCache: streamRenderCache)
        _ = streamRenderCache.highlightedCode("let v = \(token)\nprint(\(token))", language: "swift", fontSize: 12, style: baseStyle)
    }
    check(streamRenderCache.rowCount == 41, "Streaming must occupy 1 render-cache slot, got \(streamRenderCache.rowCount)")
    check(streamRenderCache.codeCount == 1, "Streaming must drop dead code snapshots, got \(streamRenderCache.codeCount)")

    for i in 0..<100 {
        let r = makeRow(position: UInt64(i), id: "abandoned-stream-\(i)", type: "assistant_message", streaming: true, text: "```stream:let z = \(i)")
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: TranscriptRowEntry(row: r), style: baseStyle, renderMarkdown: renderMd, renderCache: streamRenderCache)
    }
    check(streamRenderCache.streamingMetadataCount <= 64,
          "Evicted streaming rows must not leak metadata, got \(streamRenderCache.streamingMetadataCount)")

    // 1c. Lazy O(first-line) preview extraction on large command logs + CJK & code-card height estimates.
    let largeCommandLog = "   \n  running 512 integration tests   \n"
        + (0..<8_000).map { "test case_\($0) ... ok (0.00s) with verbose diagnostic payload" }.joined(separator: "\n")
    TranscriptRowRenderer.lastPreviewScanChars = 0
    check(TranscriptRowRenderer.firstNonEmptyLine(of: largeCommandLog) == "running 512 integration tests",
          "firstNonEmptyLine must trim and return the first usable line")
    check(TranscriptRowRenderer.lastPreviewScanChars > 0 && TranscriptRowRenderer.lastPreviewScanChars <= 64,
          "firstNonEmptyLine must stop after line 1 on an 8,000-line log, scanned \(TranscriptRowRenderer.lastPreviewScanChars) chars")
    let previewStart = CFAbsoluteTimeGetCurrent()
    for _ in 0..<1_000 {
        _ = TranscriptRowRenderer.firstNonEmptyLine(of: largeCommandLog)
    }
    let previewElapsedMs = (CFAbsoluteTimeGetCurrent() - previewStart) * 1_000.0
    log("firstNonEmptyLine x1,000 on 8,000-line log: \(String(format: "%.2f", previewElapsedMs))ms (\(TranscriptRowRenderer.lastPreviewScanChars) chars scanned)")
    if strictBenchmark {
        check(previewElapsedMs < 50.0, "Strict benchmark: preview scan took \(previewElapsedMs)ms")
    }

    // 1d. Segment digest domain separation: `# Example` (heading level 1) vs `513. Example` (ordered list item 513) in both render orders.
    let headingExactEntry = TranscriptRowEntry(row: makeRow(position: 10, id: "digest-h1", type: "assistant_message", text: "# Example"))
    let ordered513ExactEntry = TranscriptRowEntry(row: makeRow(position: 11, id: "digest-ol513", type: "assistant_message", text: "513. Example"))
    let headingExactSegs = TranscriptRowRenderer.buildAssistantSegments(entry: headingExactEntry, style: baseStyle, renderMarkdown: renderMd, renderCache: TranscriptRenderCache())
    let ordered513ExactSegs = TranscriptRowRenderer.buildAssistantSegments(entry: ordered513ExactEntry, style: baseStyle, renderMarkdown: renderMd, renderCache: TranscriptRenderCache())
    check(headingExactSegs.count == 1 && ordered513ExactSegs.count == 1 && headingExactSegs[0].digest != ordered513ExactSegs[0].digest,
          "# Example and 513. Example must produce distinct segment digests (\(headingExactSegs[0].digest) vs \(ordered513ExactSegs[0].digest))")

    let sharedCollisionSuffix = "Example title with enough words to wrap differently between a bold level-one heading and an indented ordered list item"
    let headingWrapEntry = TranscriptRowEntry(row: makeRow(position: 12, id: "wrap-h1", type: "assistant_message", text: "# \(sharedCollisionSuffix)"))
    let ordered513WrapEntry = TranscriptRowEntry(row: makeRow(position: 13, id: "wrap-ol513", type: "assistant_message", text: "513. \(sharedCollisionSuffix)"))
    let orderARenderCache = TranscriptRenderCache(), orderAHeightCache = TranscriptHeightCache()
    let h1First = TranscriptRowRenderer.measureHeight(for: headingWrapEntry, contentWidth: 220, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: orderAHeightCache, renderCache: orderARenderCache)
    let olSecond = TranscriptRowRenderer.measureHeight(for: ordered513WrapEntry, contentWidth: 220, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: orderAHeightCache, renderCache: orderARenderCache)
    let orderBRenderCache = TranscriptRenderCache(), orderBHeightCache = TranscriptHeightCache()
    let olFirst = TranscriptRowRenderer.measureHeight(for: ordered513WrapEntry, contentWidth: 220, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: orderBHeightCache, renderCache: orderBRenderCache)
    let h1Second = TranscriptRowRenderer.measureHeight(for: headingWrapEntry, contentWidth: 220, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: orderBHeightCache, renderCache: orderBRenderCache)
    check(h1First != olSecond && h1First == h1Second && olFirst == olSecond,
          "Heading and 513. list item heights must not collide in either render order: A=(\(h1First), \(olSecond)) B=(\(h1Second), \(olFirst))")

    let cjkEntry = TranscriptRowEntry(row: makeRow(position: 0, id: "cjk-est", type: "assistant_message", text: String(repeating: "中文高度估算验证", count: 12)))
    let asciiEntry = TranscriptRowEntry(row: makeRow(position: 1, id: "asc-est", type: "assistant_message", text: String(repeating: "abcdefghijklmnop", count: 12)))
    let cjkEstH = TranscriptRowRenderer.estimateHeight(entry: cjkEntry, contentWidth: 680, style: baseStyle, expanded: false)
    let asciiEstH = TranscriptRowRenderer.estimateHeight(entry: asciiEntry, contentWidth: 680, style: baseStyle, expanded: false)
    check(abs(cjkEstH - asciiEstH) <= 24, "CJK display-column estimate (\(cjkEstH)) must match equivalent-width ASCII (\(asciiEstH)) without 3x UTF-8 inflation")

    let plainCodeLines = "line1\nline2\nline3\nline4"
    let fencedCodeEntry = TranscriptRowEntry(row: makeRow(position: 2, id: "fence-est", type: "assistant_message", text: "```swift\n\(plainCodeLines)\n```"))
    let unfencedEntry = TranscriptRowEntry(row: makeRow(position: 3, id: "nofence-est", type: "assistant_message", text: "swift\n\(plainCodeLines)\nend"))
    check(TranscriptRowRenderer.estimateHeight(entry: fencedCodeEntry, contentWidth: 680, style: baseStyle, expanded: false)
            >= TranscriptRowRenderer.estimateHeight(entry: unfencedEntry, contentWidth: 680, style: baseStyle, expanded: false) + 40,
          "Assistant estimateHeight must account for fenced code-card header/padding chrome")
}

@MainActor
private func runCoreTableLifecycleChecks(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock],
    strictBenchmark: Bool
) {
    // 2. Build a realistic 2,000-row conversation (400-line tool logs, real Markdown, CJK prose, fenced code blocks).
    let realisticToolLog = "running 128 workspace tests\n"
        + (1...400).map { "  [\($0)/400] crate::module_\($0 % 17)::test_incremental_diff_case_\($0) ... ok" }.joined(separator: "\n")

    var rows: [FfiTranscriptRow] = []
    rows.reserveCapacity(2_000)
    for idx in 0..<2_000 {
        let pos = UInt64(idx), id = "item-\(idx)"
        switch idx % 10 {
        case 0:
            rows.append(makeRow(position: pos, id: id, type: "user_message", text: "Prompt \(idx): Audit NSTableView scroll anchoring and cell reuse under realistic payloads."))
        case 1:
            rows.append(makeRow(position: pos, id: id, type: "reasoning", text: "Checking row \(idx) height cache invariants.\nVerifying intercellSpacing compensation and itemId refinement tracking."))
        case 2, 3, 4:
            rows.append(makeRow(position: pos, id: id, type: "command_execution", title: "cargo test --workspace --locked", text: realisticToolLog))
        case 5, 6:
            rows.append(makeRow(position: pos, id: id, type: "file_change", title: "clients/macos/apple/Sources/ZxczMac/Transcript/TranscriptTableView.swift", text: "@@ -510,7 +510,9 @@\n-let currentH = tableView.rect(ofRow: row).height\n+let currentRowH = max(0, currentRect.height - tableView.intercellSpacing.height)"))
        case 7:
            rows.append(makeRow(position: pos, id: id, type: "subagent", title: "Performance Auditor", text: "Verified 2,000-row frame budget and upward scroll anchoring."))
        case 8:
            rows.append(makeRow(position: pos, id: id, type: idx % 40 == 8 ? "error" : "checkpoint", title: idx % 40 == 8 ? "Command exited with status 1" : "Turn \(idx)", text: idx % 40 == 8 ? "error[E0308]: mismatched types in fixture \(idx)" : nil))
        default:
            let body: String
            if idx % 30 == 9 {
                body = """
                ## Update \(idx)

                Updated `TranscriptTableView.swift` to anchor visible rows accurately — 中文段落高度与向上滚动锚定验证 🚀。

                - Keep `usesAutomaticRowHeights = false`
                - Subtract `intercellSpacing.height` during refinement

                > Scroll anchoring keeps the active reading line stationary.

                ```swift
                func anchorDelta(for row: Int, oldMinY: CGFloat, in table: NSTableView) -> CGFloat {
                    table.rect(ofRow: row).minY - oldMinY
                }
                ```
                """
            } else {
                body = "Assistant reply \(idx): Refactored incremental row updates and cached `(itemId, contentHash, width, fontScale, expanded)` heights so scrolling stays smooth across multi-thousand-row transcripts."
            }
            rows.append(makeRow(position: pos, id: id, type: idx % 50 == 19 ? "proposed_plan" : "assistant_message", streaming: idx == 1999, text: body))
        }
    }

    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 960, height: 640),
        styleMask: [.titled, .resizable],
        backing: .buffered,
        defer: false
    )
    window.isReleasedWhenClosed = false
    defer { window.close() }

    let scrollView = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    scrollView.autoresizingMask = [.width, .height]
    scrollView.hasVerticalScroller = true; scrollView.automaticallyAdjustsContentInsets = false
    scrollView.contentInsets = NSEdgeInsets(top: TranscriptLayoutMetrics.topContentInset, left: 0, bottom: TranscriptLayoutMetrics.bottomContentInset, right: 0)

    let tableView = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    tableView.headerView = nil; tableView.usesAutomaticRowHeights = false; tableView.rowSizeStyle = .custom
    tableView.selectionHighlightStyle = .none
    tableView.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); column.width = 960
    tableView.addTableColumn(column)
    scrollView.documentView = tableView
    window.contentView = scrollView
    let hasDisplay = NSScreen.main != nil
    if hasDisplay {
        window.orderBack(nil)
    }

    let sharedHeightCache = TranscriptHeightCache()
    let sharedRenderCache = TranscriptRenderCache()
    let markdownRenderedIds = LockedStringList()
    let coordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: FixtureMarkdown.makeRecordingRenderer(recorder: markdownRenderedIds, base: renderMd),
        heightCache: sharedHeightCache,
        renderCache: sharedRenderCache
    )
    coordinator.attach(tableView: tableView, scrollView: scrollView)
    _ = window.makeFirstResponder(tableView)
    check(!tableView.acceptsFirstResponder && tableView.refusesFirstResponder && window.firstResponder !== tableView,
          "TranscriptContentTableView must refuse first responder so clicking empty transcript space never steals focus from composer")
    check(tableView.selectedRow == -1 && !coordinator.selectionShouldChange(in: tableView) && !coordinator.tableView(tableView, shouldSelectRow: 0),
          "TranscriptTableCoordinator must disable hidden row selection")

    TranscriptRowEstimateMetrics.sampleCallCount = 0
    TranscriptRowEstimateMetrics.totalSampledBytes = 0
    TranscriptRowEstimateMetrics.maxBytesScannedSingleRow = 0
    TranscriptRowRenderer.mainThreadSyntaxHighlightCount = 0
    TranscriptRowRenderer.mainThreadSegmentBuildCount = 0
    coordinator.apply(rows: rows, style: baseStyle)
    tableView.tile(); scrollView.layoutSubtreeIfNeeded(); tableView.layoutSubtreeIfNeeded()
    coordinator.drainPreparations()
    if hasDisplay {
        scrollView.displayIfNeeded()
        CATransaction.flush()
    }
    let initialSampleCalls = TranscriptRowEstimateMetrics.sampleCallCount
    let nonFixedRowCount = rows.filter { !["command_execution", "file_change", "subagent", "reasoning", "checkpoint"].contains($0.itemType) }.count
    check(initialSampleCalls <= nonFixedRowCount,
          "Collapsed tool/thinking/checkpoint rows must never sample body text on initial load: sampleCalls=\(initialSampleCalls) nonFixed=\(nonFixedRowCount)")
    check(TranscriptRowEstimateMetrics.maxBytesScannedSingleRow <= TranscriptRowEstimateMetrics.maxTextSampleBytes + TranscriptRowEstimateMetrics.maxDetailSampleBytes,
          "Cold estimate sampling must stay bounded per row, got \(TranscriptRowEstimateMetrics.maxBytesScannedSingleRow) bytes")
    check(coordinator.mainThreadParseCount == 0 && TranscriptRowRenderer.mainThreadSyntaxHighlightCount == 0 && TranscriptRowRenderer.mainThreadSegmentBuildCount == 0,
          "Coordinator must parse Markdown, build NSAttributedString segments, and highlight code off the main thread")

    // Growing a collapsed 400-line command_execution log across streaming ticks must perform 0 estimate samples.
    let samplesBeforeCollapsedToolStream = TranscriptRowEstimateMetrics.sampleCallCount
    for extra in 1...4 {
        rows[2] = makeRow(
            position: 2,
            id: "item-2",
            type: "command_execution",
            streaming: extra < 4,
            status: extra < 4 ? "running" : "completed",
            title: "cargo test --workspace --locked",
            text: realisticToolLog + "\n  extra streaming log line \(extra)"
        )
        coordinator.apply(rows: rows, style: baseStyle)
    }
    check(TranscriptRowEstimateMetrics.sampleCallCount == samplesBeforeCollapsedToolStream,
          "Streaming updates to a collapsed command_execution log must perform 0 estimate samples, got \(TranscriptRowEstimateMetrics.sampleCallCount - samplesBeforeCollapsedToolStream)")

    check(tableView.numberOfRows == 2_000 && coordinator.fullReloadCount == 1 && coordinator.tailFollow.isPinnedToBottom,
          "Expected 2,000 rows loaded and pinned on initial load")
    check(markdownRenderedIds.count > 0 && markdownRenderedIds.count <= 24,
          "Offscreen rows must not parse Markdown on initial load, got \(markdownRenderedIds.count)")

    // 3. Reopening the same thread on a new coordinator reuses persistent caches with 0 FFI parses.
    let revisitRenderedIds = LockedStringList()
    let revisitCoordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: FixtureMarkdown.makeRecordingRenderer(recorder: revisitRenderedIds, base: renderMd),
        heightCache: sharedHeightCache,
        renderCache: sharedRenderCache
    )
    let revisitScroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    let revisitTable = NSTableView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    revisitTable.usesAutomaticRowHeights = false; revisitTable.rowSizeStyle = .custom
    revisitTable.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let revisitCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); revisitCol.width = 960
    revisitTable.addTableColumn(revisitCol); revisitScroll.documentView = revisitTable
    revisitCoordinator.attach(tableView: revisitTable, scrollView: revisitScroll)
    let revisitHitsBefore = sharedHeightCache.hits
    revisitCoordinator.apply(rows: rows, style: baseStyle)
    revisitCoordinator.drainPreparations()
    check(sharedHeightCache.hits > revisitHitsBefore && revisitRenderedIds.isEmpty,
          "Reopening cached thread must hit heightCache with 0 FFI parses, got \(revisitRenderedIds.count)")

    // 4. Streaming updates reload ONLY row 1999 off-main with 1 renderMarkdown call per settled token,
    // and burst revisions discard stale digests both before off-main parse and on MainActor delivery.
    markdownRenderedIds.removeAll()
    let incBeforeStream = coordinator.incrementalUpdateCount
    for step in 1...5 {
        rows[1_999] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: String(repeating: "Streaming token \(step) with wrapping content. ", count: step * 3))
        coordinator.apply(rows: rows, style: baseStyle)
        coordinator.drainPreparations()
    }
    check(coordinator.fullReloadCount == 1 && coordinator.incrementalUpdateCount == incBeforeStream + 5,
          "Streaming tokens must apply incrementally without full reload")
    check(coordinator.lastReloadedIndexes == IndexSet(integer: 1_999),
          "Only row 1999 may reload during streaming, got \(coordinator.lastReloadedIndexes)")
    let streamSnap = markdownRenderedIds.snapshot()
    check(streamSnap.count == 5 && streamSnap.allSatisfy { $0 == "item-1999" } && coordinator.mainThreadParseCount == 0,
          "Each settled streaming token must parse Markdown once off-main for item-1999, got \(streamSnap.count)")

    markdownRenderedIds.removeAll()
    let discardsBeforeBurst = coordinator.stalePreparationDiscardCount
    let prepGate = DispatchSemaphore(value: 0)
    coordinator.setPreparationGateForTesting(prepGate)
    for burst in 1...3 {
        rows[1_999] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: "```swift\nlet burst = \(burst)\n```\n\nBurst token \(burst)")
        coordinator.apply(rows: rows, style: baseStyle)
    }
    coordinator.setPreparationGateForTesting(nil)
    prepGate.signal()
    coordinator.drainPreparations()
    check(coordinator.stalePreparationDiscardCount >= discardsBeforeBurst + 2 && markdownRenderedIds.count == 1,
          "Superseded burst streaming revisions must be discarded off-main by (itemId, contentHash), discards=\(coordinator.stalePreparationDiscardCount - discardsBeforeBurst) parses=\(markdownRenderedIds.count)")

    let staleRevA = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: "Stale revision A awaiting main-actor delivery")
    let freshRevB = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: String(repeating: "Fresh revision B supersedes A before main-actor delivery. ", count: 8))
    let discardsBeforePostParse = coordinator.stalePreparationDiscardCount
    rows[1_999] = staleRevA
    coordinator.apply(rows: rows, style: baseStyle)
    coordinator.waitForOffMainQueueForTesting()
    rows[1_999] = freshRevB
    coordinator.apply(rows: rows, style: baseStyle)
    coordinator.drainPreparations()
    let staleKeyA = TranscriptRowRenderer.cacheKey(for: TranscriptRowEntry(row: staleRevA), contentWidth: coordinator.currentContentWidth(), style: baseStyle, expanded: false)
    let freshKeyB = TranscriptRowRenderer.cacheKey(for: TranscriptRowEntry(row: freshRevB), contentWidth: coordinator.currentContentWidth(), style: baseStyle, expanded: false)
    check(coordinator.stalePreparationDiscardCount > discardsBeforePostParse && sharedHeightCache.peek(for: staleKeyA) == nil && sharedHeightCache.peek(for: freshKeyB) != nil,
          "Completed off-main payload for a superseded digest must be discarded on MainActor without polluting heightCache")

    // 5. Sticky thinking expansion stays expanded after streaming finishes, collapses on toggle.
    let thinkPos = UInt64(rows.count)
    rows.append(makeRow(position: thinkPos, id: "sticky-think", type: "reasoning", streaming: true, text: "Line 1\nLine 2"))
    coordinator.apply(rows: rows, style: baseStyle)
    let thinkIdx = rows.count - 1
    check(coordinator.isExpanded(for: rows[thinkIdx]), "Streaming reasoning row must auto-expand")
    let streamingThinkH = coordinator.tableView(tableView, heightOfRow: thinkIdx)
    rows[thinkIdx] = makeRow(position: thinkPos, id: "sticky-think", type: "reasoning", streaming: false, text: "Line 1\nLine 2")
    coordinator.apply(rows: rows, style: baseStyle)
    check(coordinator.isExpanded(for: rows[thinkIdx]) && coordinator.tableView(tableView, heightOfRow: thinkIdx) == streamingThinkH,
          "Completed streaming reasoning row must remain expanded until toggled")
    coordinator.toggleExpanded(itemId: "sticky-think")
    check(!coordinator.isExpanded(for: rows[thinkIdx]), "Toggling sticky reasoning row must collapse it")

    // 6. Viewport height shrink keeps tail-follow pinned at bottom.
    coordinator.scrollToBottom(animated: false)
    check(coordinator.tailFollow.isPinnedToBottom, "Must start pinned before viewport shrink")
    window.setContentSize(NSSize(width: 960, height: 400))
    scrollView.layoutSubtreeIfNeeded(); tableView.layoutSubtreeIfNeeded()
    let expectedShrinkBottom = tableView.frame.height + scrollView.contentInsets.bottom
    check(coordinator.tailFollow.isPinnedToBottom, "Shrinking viewport height while pinned must stay pinned")
    check(abs(scrollView.contentView.bounds.maxY - expectedShrinkBottom) <= 2,
          "Shrinking viewport must keep newest row anchored at bottom: maxY=\(scrollView.contentView.bounds.maxY) expected=\(expectedShrinkBottom)")
    window.setContentSize(NSSize(width: 960, height: 640))
    scrollView.layoutSubtreeIfNeeded(); tableView.layoutSubtreeIfNeeded()

    // 7. Live resize reflows visible rows without polluting persistent heightCache, and apply() updates streaming rows during drag.
    let widthCountBefore = coordinator.widthChangeCount
    let liveReflowBefore = coordinator.liveReflowCount
    let cacheCountBeforeDrag = sharedHeightCache.count
    scrollView.simulateInLiveResize = true
    for w in [720, 620, 520, 420] {
        window.setContentSize(NSSize(width: CGFloat(w), height: 640))
        scrollView.layoutSubtreeIfNeeded()
    }
    check(coordinator.liveReflowCount > liveReflowBefore && coordinator.widthChangeCount == widthCountBefore,
          "Live resize must reflow transiently without committing final width changes")
    check(sharedHeightCache.count == cacheCountBeforeDrag,
          "Live resize must not pollute persistent heightCache (before=\(cacheCountBeforeDrag), after=\(sharedHeightCache.count))")

    guard let streamIdxDuringDrag = rows.firstIndex(where: { $0.itemId == "item-1999" }) else {
        check(false, "Expected item-1999 before live resize drag")
        return
    }
    let dragHeightBefore = coordinator.tableView(tableView, heightOfRow: streamIdxDuringDrag)
    rows.remove(at: 10)
    guard let shiftedStreamIdx = rows.firstIndex(where: { $0.itemId == "item-1999" }) else {
        check(false, "Expected item-1999 after row removal during live resize")
        return
    }
    rows[shiftedStreamIdx] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: String(repeating: "Much longer streaming reply during drag. ", count: 25))
    coordinator.apply(rows: rows, style: baseStyle)
    let dragHeightAfter = coordinator.tableView(tableView, heightOfRow: shiftedStreamIdx)
    check(dragHeightAfter > dragHeightBefore,
          "Streaming row height must grow during live resize, before=\(dragHeightBefore) after=\(dragHeightAfter)")

    scrollView.simulateInLiveResize = false
    scrollView.viewDidEndLiveResize()
    check(coordinator.widthChangeCount == widthCountBefore + 1, "viewDidEndLiveResize must commit final width once")
    window.setContentSize(NSSize(width: 960, height: 640))
    scrollView.layoutSubtreeIfNeeded()
    column.width = 960
    coordinator.handleWidthChange(960)

    // 8. Font scale cache invalidation.
    guard let wrapIdx = rows.firstIndex(where: { $0.itemId == "item-1999" }) else {
        check(false, "Expected item-1999 before font scale check")
        return
    }
    let normalFontH = coordinator.tableView(tableView, heightOfRow: wrapIdx)
    let largerStyle = TranscriptRenderStyle(
        isDark: true,
        accentPreset: .fox,
        proseFontSize: 18.0,
        codeFontSize: 15.0,
        expandThinkingByDefault: false,
        showCodeLineNumbers: true,
        legacyScrollers: baseStyle.legacyScrollers
    )
    coordinator.apply(rows: rows, style: largerStyle)
    coordinator.drainPreparations()
    check(coordinator.tableView(tableView, heightOfRow: wrapIdx) > normalFontH, "Larger font scale must increase wrapped row height")
    coordinator.apply(rows: rows, style: baseStyle)
    coordinator.drainPreparations()

    // 9. Tail-follow unpin + animated handleScrollToLatestRequest completion + subsequent scroll unpin.
    coordinator.scrollToBottom(animated: false)
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 120))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    check(!coordinator.tailFollow.isPinnedToBottom, "Manual scroll away from bottom must unpin tail-follow")

    coordinator.handleScrollToLatestRequest(1)
    check(coordinator.tailFollow.isPinnedToBottom, "handleScrollToLatestRequest must immediately re-pin tail-follow")
    let animDeadline = Date(timeIntervalSinceNow: 2.0)
    while coordinator.isProgrammaticScroll && Date() < animDeadline {
        RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
    }
    check(!coordinator.isProgrammaticScroll, "Animated jump-to-latest must clear isProgrammaticScroll on completion")

    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 160))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    check(!coordinator.tailFollow.isPinnedToBottom,
          "User scroll after animated jump-to-latest finishes must unpin tail-follow")

    // 9b. Interleaved incremental removal above a pending height-refinement row before flushPendingHeightRefinements().
    coordinator.drainPreparations()
    let currentWidth = coordinator.currentContentWidth()
    let activeStyle = coordinator.style
    guard let targetInterleaveIdx = (100..<1_800).first(where: { idx in
        guard rows[idx].itemType == "assistant_message", rows[idx].text?.contains("```swift") == true else { return false }
        let entry = coordinator.entries[idx]
        let k = TranscriptRowRenderer.cacheKey(for: entry, contentWidth: currentWidth, style: activeStyle, expanded: false)
        return sharedHeightCache.peek(for: k) == nil && !sharedRenderCache.hasPreparedContent(for: entry, style: activeStyle, expanded: false)
    }) else {
        check(false, "Expected an uncached code-heavy assistant row in 100..<1800")
        return
    }
    let targetInterleaveId = rows[targetInterleaveIdx].itemId
    let targetKey = TranscriptRowRenderer.cacheKey(
        for: coordinator.entries[targetInterleaveIdx],
        contentWidth: currentWidth,
        style: activeStyle,
        expanded: false
    )
    let hlBeforeColdViewFor = TranscriptRowRenderer.mainThreadSyntaxHighlightCount
    _ = coordinator.tableView(tableView, viewFor: column, row: targetInterleaveIdx)
    check(sharedHeightCache.peek(for: targetKey) == nil && coordinator.mainThreadParseCount == 0 && TranscriptRowRenderer.mainThreadSyntaxHighlightCount == hlBeforeColdViewFor,
          "viewFor on an uncached code-heavy row must return immediately without main-thread parsing or syntax highlighting")
    coordinator.waitForOffMainQueueForTesting()
    coordinator.flushCompletedPreparations()
    guard let exactInterleaveH = sharedHeightCache.peek(for: targetKey) else {
        check(false, "Expected exact height cached for \(targetInterleaveId) after off-main preparation flush")
        return
    }
    check(coordinator.pendingRefinementCount > 0, "Completed off-main preparation must queue deferred height refinement")

    // Remove 3 rows above targetInterleaveIdx BEFORE the deferred main-queue flush runs.
    rows.removeSubrange(0..<3)
    coordinator.apply(rows: rows, style: activeStyle)
    guard let shiftedTargetIdx = rows.firstIndex(where: { $0.itemId == targetInterleaveId }) else {
        check(false, "Expected shifted target row \(targetInterleaveId) after removing 3 preceding rows")
        return
    }
    check(shiftedTargetIdx == targetInterleaveIdx - 3, "Target row index must shift by -3 after removing 3 preceding rows")
    coordinator.flushPendingHeightRefinements()
    tableView.tile()
    let appliedShiftedRowH = tableView.rect(ofRow: shiftedTargetIdx).height - tableView.intercellSpacing.height
    check(abs(appliedShiftedRowH - exactInterleaveH) <= 1.0,
          "Deferred height refinement must remap via itemId to shifted row \(shiftedTargetIdx): got \(appliedShiftedRowH), expected \(exactInterleaveH)")

    // Also verify intercellSpacing is subtracted in viewFor so exact-matching rows schedule 0 redundant refinements.
    coordinator.flushPendingHeightRefinements()
    guard let checkpointIdx = rows.firstIndex(where: { $0.itemType == "checkpoint" }) else {
        check(false, "Expected a checkpoint row in fixture")
        return
    }
    sharedHeightCache.invalidate(itemId: rows[checkpointIdx].itemId)
    _ = coordinator.tableView(tableView, viewFor: column, row: checkpointIdx)
    check(coordinator.pendingRefinementCount == 0,
          "Row whose rect(ofRow:).height - intercellSpacing.height already matches exact height must not queue refinement")

    // 10. Upward scroll-anchoring check: scrolling up into uncached rows must keep already-visible content anchored (0 drift, no 12pt shift).
    coordinator.scrollToBottom(animated: false)
    let unpinY = max(0, scrollView.contentView.bounds.minY - 120)
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: unpinY))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    tableView.layoutSubtreeIfNeeded()
    coordinator.flushPendingHeightRefinements()
    check(!coordinator.tailFollow.isPinnedToBottom, "Must be unpinned for upward scroll-anchoring check")

    var totalUpwardRefinements = 0
    let upwardStep: CGFloat = 180
    for step in 0..<35 {
        let nextUpY = max(0, scrollView.contentView.bounds.minY - upwardStep)
        guard nextUpY > 0 else { break }
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: nextUpY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        tableView.layoutSubtreeIfNeeded()
        coordinator.waitForOffMainQueueForTesting()
        coordinator.flushCompletedPreparations()

        let clipRect = tableView.convert(scrollView.contentView.bounds, from: scrollView.contentView).intersection(tableView.bounds)
        let visRange = tableView.rows(in: clipRect)
        check(visRange.length >= 2, "Expected visible rows during upward scroll at step \(step)")
        let anchorIdx = min(coordinator.entries.count - 1, visRange.location + visRange.length - 1)
        let screenOffsetBefore = tableView.rect(ofRow: anchorIdx).minY - scrollView.contentView.bounds.minY

        let hadPending = coordinator.pendingRefinementCount > 0
        coordinator.flushPendingHeightRefinements()
        tableView.tile()
        if hadPending { totalUpwardRefinements += coordinator.lastRefinedRowCount }

        let screenOffsetAfter = tableView.rect(ofRow: anchorIdx).minY - scrollView.contentView.bounds.minY
        check(abs(screenOffsetAfter - screenOffsetBefore) <= 1.0,
              "Upward scroll refinement drifted visible anchor row \(anchorIdx) at step \(step): before=\(screenOffsetBefore) after=\(screenOffsetAfter)")
    }
    check(totalUpwardRefinements >= 5,
          "Upward scroll test must exercise real height refinements on uncached rows, refined=\(totalUpwardRefinements)")

    // 13. Per-region displayed 2,000-row cold + warm 60-frame scroll check.
    // Asserts deterministic scroll-work invariants unconditionally (0 full reloads, 0 main-thread parses/highlights,
    // bounded off-main parses, 0 warm parses) and logs frame-time telemetry; strict <16.67ms wall-clock gating is opt-in via STRICT_BENCHMARK=1.
    if hasDisplay {
        window.orderBack(nil)
        scrollView.displayIfNeeded()
        CATransaction.flush()
        if let backing = scrollView.bitmapImageRepForCachingDisplay(in: scrollView.bounds) {
            scrollView.cacheDisplay(in: scrollView.bounds, to: backing)
            check(backing.pixelsWide > 0 && backing.pixelsHigh > 0, "Expected live WindowServer drawable backing for scroll benchmark")
        }
    }
    let reloadsBeforeScroll = coordinator.fullReloadCount
    let hlBeforeScrollBench = TranscriptRowRenderer.mainThreadSyntaxHighlightCount
    let segBeforeScrollBench = TranscriptRowRenderer.mainThreadSegmentBuildCount
    let scrollFrames = 60
    let stepY: CGFloat = 220
    let scrollRegions: [CGFloat] = [2_000, 22_000]
    let maxAttempts = strictBenchmark ? 3 : 1
    for regionStart in scrollRegions {
        var regionColdMedian = Double.greatestFiniteMagnitude
        var regionColdP95 = Double.greatestFiniteMagnitude
        var regionColdAvg = Double.greatestFiniteMagnitude
        var regionColdParses = 0
        for attempt in 0..<maxAttempts {
            let preRollY = max(0, regionStart - 720)
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: preRollY))
            scrollView.reflectScrolledClipView(scrollView.contentView)
            tableView.layoutSubtreeIfNeeded()
            coordinator.drainPreparations()
            markdownRenderedIds.removeAll()
            var trialFrames: [Double] = []
            trialFrames.reserveCapacity(scrollFrames)
            for frame in 0..<scrollFrames {
                let t0 = CFAbsoluteTimeGetCurrent()
                scrollView.contentView.scroll(to: NSPoint(x: 0, y: regionStart + CGFloat(frame) * stepY))
                scrollView.reflectScrolledClipView(scrollView.contentView)
                tableView.layoutSubtreeIfNeeded()
                coordinator.flushCompletedPreparations()
                coordinator.flushPendingHeightRefinements()
                scrollView.displayIfNeeded()
                CATransaction.flush()
                trialFrames.append((CFAbsoluteTimeGetCurrent() - t0) * 1_000.0)
            }
            coordinator.drainPreparations()
            let touchedIds = markdownRenderedIds.snapshot()
            let sorted = trialFrames.sorted()
            let p95 = percentile(sorted, 0.95)
            if p95 < regionColdP95 {
                regionColdP95 = p95
                regionColdMedian = percentile(sorted, 0.50)
                regionColdAvg = trialFrames.reduce(0, +) / Double(scrollFrames)
                regionColdParses = touchedIds.count
            }
            if regionColdP95 < 16.67 && regionColdParses > 0 { break }
            if attempt + 1 < maxAttempts {
                for id in Set(touchedIds) {
                    sharedHeightCache.invalidate(itemId: id)
                    sharedRenderCache.invalidate(itemId: id)
                }
            }
        }
        check(coordinator.fullReloadCount == reloadsBeforeScroll, "Scrolling must never trigger reloadData()")
        check(coordinator.mainThreadParseCount == 0 && TranscriptRowRenderer.mainThreadSyntaxHighlightCount == hlBeforeScrollBench && TranscriptRowRenderer.mainThreadSegmentBuildCount == segBeforeScrollBench,
              "Cold scrolling must perform 0 Markdown parses, 0 segment attribute builds, and 0 syntax highlights on the main thread")
        check(regionColdParses > 0 && regionColdParses < 120,
              "Cold 60-frame scroll at y=\(Int(regionStart)) must parse only newly revealed assistant rows off-main, got \(regionColdParses)")
        if strictBenchmark {
            check(regionColdMedian < 16.67 && regionColdP95 < 16.67,
                  "Strict benchmark: cold 2,000-row scroll at y=\(Int(regionStart)) median (\(String(format: "%.2f", regionColdMedian))ms) and p95 (\(String(format: "%.2f", regionColdP95))ms) must stay <16.67ms")
        }

        var regionWarmMedian = Double.greatestFiniteMagnitude
        var regionWarmP95 = Double.greatestFiniteMagnitude
        var regionWarmAvg = Double.greatestFiniteMagnitude
        var regionWarmParses = 0
        for _ in 0..<maxAttempts {
            markdownRenderedIds.removeAll()
            var trialFrames: [Double] = []
            trialFrames.reserveCapacity(scrollFrames)
            for frame in 0..<scrollFrames {
                let t0 = CFAbsoluteTimeGetCurrent()
                scrollView.contentView.scroll(to: NSPoint(x: 0, y: regionStart + CGFloat(frame) * stepY))
                scrollView.reflectScrolledClipView(scrollView.contentView)
                tableView.layoutSubtreeIfNeeded()
                coordinator.flushCompletedPreparations()
                coordinator.flushPendingHeightRefinements()
                scrollView.displayIfNeeded()
                CATransaction.flush()
                trialFrames.append((CFAbsoluteTimeGetCurrent() - t0) * 1_000.0)
            }
            coordinator.drainPreparations()
            regionWarmParses += markdownRenderedIds.count
            let sorted = trialFrames.sorted()
            let p95 = percentile(sorted, 0.95)
            if p95 < regionWarmP95 {
                regionWarmP95 = p95
                regionWarmMedian = percentile(sorted, 0.50)
                regionWarmAvg = trialFrames.reduce(0, +) / Double(scrollFrames)
            }
            if regionWarmP95 < 16.67 { break }
        }
        check(regionWarmParses == 0,
              "Warm re-scroll at y=\(Int(regionStart)) across cached rows must invoke 0 renderMarkdown calls, got \(regionWarmParses)")
        if strictBenchmark {
            check(regionWarmMedian < 16.67 && regionWarmP95 < 16.67,
                  "Strict benchmark: warm 2,000-row scroll at y=\(Int(regionStart)) median (\(String(format: "%.2f", regionWarmMedian))ms) and p95 (\(String(format: "%.2f", regionWarmP95))ms) must stay <16.67ms")
        }
        log(
            "2,000-row scroll region y=\(Int(regionStart)) (-O, display=\(hasDisplay ? "window" : "headless")): " +
            "cold median=\(String(format: "%.2f", regionColdMedian))ms p95=\(String(format: "%.2f", regionColdP95))ms " +
            "avg=\(String(format: "%.2f", regionColdAvg))ms (\(regionColdParses) off-main parses), " +
            "warm median=\(String(format: "%.2f", regionWarmMedian))ms p95=\(String(format: "%.2f", regionWarmP95))ms " +
            "avg=\(String(format: "%.2f", regionWarmAvg))ms (0 parses)"
        )
    }

    // 14. Disjoint thread switch resets tail-follow and clears expandedOverrides & stickyExpandedThinkingIds.
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 120))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    check(!coordinator.tailFollow.isPinnedToBottom, "Manual scroll before thread switch must unpin")
    let reloadsBeforeSwitch = coordinator.fullReloadCount
    let otherThread = [
        makeRow(position: 0, id: "other-0", type: "user_message", text: "New thread prompt"),
        makeRow(position: 1, id: "other-1", type: "reasoning", streaming: false, text: "New thread reasoning"),
    ]
    coordinator.apply(rows: otherThread, style: baseStyle)
    check(tableView.numberOfRows == 2 && coordinator.fullReloadCount == reloadsBeforeSwitch + 1,
          "Disjoint thread switch must perform 1 full reload to 2 rows")
    check(coordinator.tailFollow.isPinnedToBottom, "Disjoint thread switch must reset tail-follow to pinned")
    check(!coordinator.isExpanded(for: otherThread[1]), "Disjoint thread switch must start with clean expanded state")

    // 15. Rust/Swift contentDigest parity + independently decoded 2,000-row streaming snapshots while scrolling.
    let rustDigest = computeTranscriptRowDigest(
        itemType: "command_execution",
        status: "completed",
        streaming: false,
        title: "cargo test",
        text: "中文 🚀 payload",
        detail: "ok"
    )
    let swiftDigest = TranscriptRowDiff.computeContentDigest(
        itemType: "command_execution",
        status: "completed",
        streaming: false,
        title: "cargo test",
        text: "中文 🚀 payload",
        detail: "ok"
    )
    check(rustDigest != 0 && rustDigest == swiftDigest,
          "Rust FFI contentDigest (\(rustDigest)) must match Swift computeContentDigest (\(swiftDigest))")

    coordinator.apply(rows: rows, style: baseStyle)
    coordinator.drainPreparations()
    coordinator.scrollToBottom(animated: false)

    // 15b. Elastic rubber-band overscroll past bottom + upward springback must keep tail-follow pinned (and re-pin from scrolled-up state).
    let restingBottomMinY = scrollView.contentView.bounds.minY
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: max(0, restingBottomMinY - 140)))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    check(!coordinator.tailFollow.isPinnedToBottom, "Must unpin when scrolled 140pt above bottom before overscroll test")

    for overscrollOffset: CGFloat in [18, 38, 24, 9, 1, 0] {
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: restingBottomMinY + overscrollOffset))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
        check(coordinator.tailFollow.isPinnedToBottom,
              "Rubber-band overscroll/springback at bottom (+\(overscrollOffset)pt) must keep tail-follow pinned")
    }
    let postBounceIdx = rows.count - 1
    rows[postBounceIdx] = makeRow(
        position: UInt64(postBounceIdx),
        id: rows[postBounceIdx].itemId,
        type: "assistant_message",
        streaming: true,
        text: String(repeating: "Streaming line after elastic overscroll bounce must stay pinned. ", count: 16)
    )
    coordinator.apply(rows: rows, style: baseStyle)
    coordinator.drainPreparations()
    let expectedPostBounceBottom = tableView.frame.height + scrollView.contentInsets.bottom
    check(coordinator.tailFollow.isPinnedToBottom && abs(scrollView.contentView.bounds.maxY - expectedPostBounceBottom) <= 2.0,
          "Streaming update after rubber-band springback must continue following the tail")

    // Slow upward scroll (< 48pt threshold, e.g. 10pt) during active 33ms streaming must immediately unpin and NOT pull back.
    let pinnedBottomMinY = scrollView.contentView.bounds.minY
    let slowUpMinY = max(0, pinnedBottomMinY - 10)
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: slowUpMinY))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    check(!coordinator.tailFollow.isPinnedToBottom,
          "Slow upward scroll of 10pt (<48pt bottomThreshold) must immediately unpin tail-follow")

    let lastIdx = rows.count - 1
    var bestDiffMs = Double.greatestFiniteMagnitude
    let fallbackComparesBeforeDiff = TranscriptRowDiff.visualFallbackCompareCount
    for tick in 1...3 {
        var decoded = rows.map(freshDecodedRow)
        decoded[lastIdx] = makeRow(
            position: UInt64(lastIdx),
            id: rows[lastIdx].itemId,
            type: "assistant_message",
            streaming: true,
            text: String(repeating: "Streaming while user slowly scrolled up tick \(tick). ", count: 8 + tick * 4)
        )
        rows = decoded
        let diffT0 = CFAbsoluteTimeGetCurrent()
        coordinator.apply(rows: decoded, style: baseStyle)
        bestDiffMs = min(bestDiffMs, (CFAbsoluteTimeGetCurrent() - diffT0) * 1_000.0)
        check(coordinator.lastReloadedIndexes == IndexSet(integer: lastIdx), "Only streaming tail row may reload on decoded snapshot")
        check(!coordinator.tailFollow.isPinnedToBottom, "Streaming ticks must not re-pin after slow 10pt upward scroll")
        check(abs(scrollView.contentView.bounds.minY - slowUpMinY) <= 1.0,
              "Streaming ticks must not pull user back after slow upward scroll: minY=\(scrollView.contentView.bounds.minY) expected=\(slowUpMinY)")
    }
    check(TranscriptRowDiff.visualFallbackCompareCount == fallbackComparesBeforeDiff,
          "Main-actor apply on 2,000 digest-tagged rows must perform 0 full-string fallback comparisons, got \(TranscriptRowDiff.visualFallbackCompareCount - fallbackComparesBeforeDiff)")
    log("2,000-row decoded snapshot apply via contentDigest: best=\(String(format: "%.3f", bestDiffMs))ms (0 fallback string compares)")
    if strictBenchmark {
        check(bestDiffMs < 15.0, "Strict benchmark: main-actor apply took \(bestDiffMs)ms")
    }

    // Mid-flight user upward scroll during 0.16s animated jump-to-latest must cancel the jump and stay unpinned.
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 800))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    tableView.layoutSubtreeIfNeeded()
    coordinator.drainPreparations()
    check(!coordinator.tailFollow.isPinnedToBottom, "Must start unpinned before animated jump interrupt test")
    coordinator.handleScrollToLatestRequest(99)
    check(coordinator.isProgrammaticScroll && coordinator.tailFollow.isPinnedToBottom, "Animated jump must start active and pinned")
    RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.03))
    coordinator.cancelAnimatedScroll()
    let interruptY = max(0, scrollView.contentView.bounds.minY - 14)
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: interruptY))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.20))
    check(!coordinator.isProgrammaticScroll && !coordinator.tailFollow.isPinnedToBottom,
          "Interrupting animated jump-to-latest with upward user scroll must cancel animation and stay unpinned")
    let postInterruptBottom = tableView.frame.height + scrollView.contentInsets.bottom
    check(abs(scrollView.contentView.bounds.minY - interruptY) <= 1.0 && scrollView.contentView.bounds.maxY <= postInterruptBottom - 12,
          "Cancelled animated jump completion must not snap viewport back to bottom (minY=\(scrollView.contentView.bounds.minY) interruptY=\(interruptY) maxY=\(scrollView.contentView.bounds.maxY) bottom=\(postInterruptBottom))")

    // 16. Window/sidebar width change while scrolled up preserves visible reading anchor row.
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 12_000))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    tableView.layoutSubtreeIfNeeded()
    coordinator.flushPendingHeightRefinements()
    check(!coordinator.tailFollow.isPinnedToBottom, "Must be scrolled up before width-change anchor check")

    let preResizeClip = tableView.convert(scrollView.contentView.bounds, from: scrollView.contentView).intersection(tableView.bounds)
    let preResizeVis = tableView.rows(in: preResizeClip)
    var resizeAnchorRow = preResizeVis.location
    for r in preResizeVis.location..<(preResizeVis.location + preResizeVis.length) where tableView.rect(ofRow: r).maxY > scrollView.contentView.bounds.minY + 0.5 {
        resizeAnchorRow = r
        break
    }
    let resizeOffsetBefore = tableView.rect(ofRow: resizeAnchorRow).minY - scrollView.contentView.bounds.minY
    window.setContentSize(NSSize(width: 560, height: 640))
    scrollView.layoutSubtreeIfNeeded()
    coordinator.handleWidthChange(scrollView.contentSize.width)
    let resizeOffsetNarrow = tableView.rect(ofRow: resizeAnchorRow).minY - scrollView.contentView.bounds.minY
    check(!coordinator.tailFollow.isPinnedToBottom, "Width change while scrolled up must stay unpinned")
    check(abs(resizeOffsetNarrow - resizeOffsetBefore) <= 1.5,
          "Resizing width while scrolled up must keep top visible row \(resizeAnchorRow) anchored: before=\(resizeOffsetBefore) narrow=\(resizeOffsetNarrow)")
    window.setContentSize(NSSize(width: 960, height: 640))
    scrollView.layoutSubtreeIfNeeded()
    coordinator.handleWidthChange(scrollView.contentSize.width)

    // 20. Collapsing a long expanded thought while unpinned so the transcript fits re-pins tail-follow and follows subsequent streaming.
    let longThoughtBody = (1...90).map { "Thought step \($0): checking edge cases when collapsing a tall disclosure." }.joined(separator: "\n")
    var collapseThread = [
        makeRow(position: 0, id: "short-u", type: "user_message", text: "Explain the collapse transition."),
        makeRow(position: 1, id: "long-thought", type: "reasoning", streaming: true, text: longThoughtBody),
        makeRow(position: 2, id: "short-a", type: "assistant_message", streaming: true, text: "Initial short reply."),
    ]
    coordinator.apply(rows: collapseThread, style: baseStyle)
    coordinator.drainPreparations()
    check(coordinator.isExpanded(for: collapseThread[1]) && tableView.frame.height > 900,
          "Expanded 90-line thought must exceed viewport height, got \(tableView.frame.height)")
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 40))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    check(!coordinator.tailFollow.isPinnedToBottom, "Scrolling up >48pt in expanded thought must unpin")

    collapseThread[1] = makeRow(position: 1, id: "long-thought", type: "reasoning", streaming: false, text: longThoughtBody)
    coordinator.apply(rows: collapseThread, style: baseStyle)
    coordinator.toggleExpanded(itemId: "long-thought")
    check(!coordinator.isExpanded(for: collapseThread[1]), "Thought must collapse on toggle")
    check(coordinator.tailFollow.isPinnedToBottom,
          "Collapsing expanded thought so transcript fits in viewport must re-pin tail-follow")

    collapseThread[2] = makeRow(
        position: 2,
        id: "short-a",
        type: "assistant_message",
        streaming: true,
        text: (1...60).map { "Streaming line \($0) after re-pinning must stay visible at the bottom." }.joined(separator: "\n")
    )
    coordinator.apply(rows: collapseThread, style: baseStyle)
    coordinator.drainPreparations()
    let expectedPostCollapseBottom = tableView.frame.height + scrollView.contentInsets.bottom
    check(coordinator.tailFollow.isPinnedToBottom && abs(scrollView.contentView.bounds.maxY - expectedPostCollapseBottom) <= 2.0,
          "Subsequent streaming growth after collapse re-pin must follow tail: maxY=\(scrollView.contentView.bounds.maxY) expected=\(expectedPostCollapseBottom)")
}

@MainActor
private func runCellLayoutAndLegacyScrollerChecks(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
    // 11. CRLF line counting & non-wrapping tab+CJK layout + scroll-offset reset on cell reuse.
    check(TranscriptRowRenderer.lineCount(of: "a\r\nb\r\nc") == 3, "CRLF must count as 3 lines")

    let crlfRow = makeRow(position: 0, id: "crlf-code", type: "assistant_message", text: "```crlf")
    let crlfEntry = TranscriptRowEntry(row: crlfRow)
    let crlfH = TranscriptRowRenderer.measureHeight(for: crlfEntry, contentWidth: 380, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    let expectedCrlfCardH = TranscriptLayoutMetrics.codeCardHeight(lineCount: 3, codeFontSize: 12.0)
    check(crlfH >= expectedCrlfCardH, "CRLF code card height must fit all 3 lines")

    let tabCjkRow = makeRow(position: 1, id: "tab-cjk-code", type: "assistant_message", text: "```tabcjk")
    let tabCjkEntry = TranscriptRowEntry(row: tabCjkRow)
    let codeCell = TranscriptAssistantCellView(identifier: TranscriptRowKind.assistant.identifier)
    let codeCellH = TranscriptRowRenderer.measureHeight(for: tabCjkEntry, contentWidth: 380, style: baseStyle, expanded: false, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    codeCell.configure(entry: tabCjkEntry, style: baseStyle, renderMarkdown: renderMd, renderCache: TranscriptRenderCache())
    codeCell.frame = NSRect(x: 0, y: 0, width: 436, height: codeCellH)
    codeCell.layoutSubtreeIfNeeded()
    let codeCard = codeCell.segmentViews.compactMap { $0 as? TranscriptCodeCardView }.first!
    codeCard.codeView.layoutManager?.ensureLayout(for: codeCard.codeView.textContainer!)
    let usedRect = codeCard.codeView.layoutManager!.usedRect(for: codeCard.codeView.textContainer!)
    check(usedRect.height <= CGFloat(3) * TranscriptLayoutMetrics.codeLineHeight(fontSize: 12.0) + 2,
          "Tab+CJK code card must not wrap across extra lines, height=\(usedRect.height)")
    check(codeCard.documentFrame.width >= usedRect.width,
          "Code card document width (\(codeCard.documentFrame.width)) must fit text (\(usedRect.width))")

    codeCard.scrollContent(to: NSPoint(x: 80, y: 0))
    check(codeCard.scrollOrigin.x > 0, "Expected non-zero horizontal scroll offset before reuse")
    codeCell.configure(entry: crlfEntry, style: baseStyle, renderMarkdown: renderMd, renderCache: TranscriptRenderCache())
    check(codeCard.scrollOrigin == .zero, "Recycled code card must reset horizontal scroll offset")

    // 12. Tool cell wide-to-narrow reuse, CRLF drawer height, tab+CJK non-wrapping, and drawer scroll reset.
    let toolRenderCache = TranscriptRenderCache()
    let toolCell = TranscriptToolCellView(identifier: TranscriptRowKind.tool.identifier)
    let fileRow = makeRow(position: 0, id: "tool-wide", type: "file_change", title: "clients/macos/apple/Sources/ZxczMac/Transcript/TranscriptTableView.swift", text: "diff line")
    toolCell.configure(row: fileRow, style: baseStyle, expanded: false, renderCache: toolRenderCache, onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 900, height: TranscriptLayoutMetrics.toolHeaderHeight)
    toolCell.layoutSubtreeIfNeeded()
    check(toolCell.secondaryLabelFrame.width > 0, "Wide file tool row must show secondary directory label")

    let longFileRow = makeRow(position: 1, id: "tool-narrow", type: "file_change", title: "a/b/c/VeryLongFilenameThatConsumesEntireHeaderWidthSwift.swift", text: "preview that must not overlap")
    toolCell.configure(row: longFileRow, style: baseStyle, expanded: false, renderCache: toolRenderCache, onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 280, height: TranscriptLayoutMetrics.toolHeaderHeight)
    toolCell.layoutSubtreeIfNeeded()
    check(!toolCell.primaryLabelFrame.intersects(toolCell.secondaryLabelFrame) && !toolCell.primaryLabelFrame.intersects(toolCell.previewLabelFrame),
          "Recycled narrow tool row labels must never overlap primary label")

    let crlfToolRow = makeRow(position: 2, id: "tool-crlf", type: "command_execution", title: "make", text: "\t\t\techo\t中文测试\r\nline2\r\n// TOOL_LAST_LINE")
    let crlfToolH = TranscriptRowRenderer.measureHeight(for: TranscriptRowEntry(row: crlfToolRow), contentWidth: 360, style: baseStyle, expanded: true, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    check(crlfToolH >= TranscriptLayoutMetrics.toolHeaderHeight + TranscriptLayoutMetrics.toolDrawerGap + TranscriptLayoutMetrics.toolDrawerHeight(lineCount: 3, codeFontSize: 12.0),
          "Expanded CRLF tool row height must include 3-line drawer")
    toolCell.configure(row: crlfToolRow, style: baseStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 416, height: crlfToolH)
    toolCell.layoutSubtreeIfNeeded()
    toolCell.drawerTextView.layoutManager?.ensureLayout(for: toolCell.drawerTextView.textContainer!)
    let drawerUsed = toolCell.drawerTextView.layoutManager!.usedRect(for: toolCell.drawerTextView.textContainer!)
    check(drawerUsed.height <= CGFloat(3) * TranscriptLayoutMetrics.codeLineHeight(fontSize: 11.5) + 2,
          "Expanded tab+CJK tool drawer must not wrap lines")
    check(toolCell.drawerTextView.frame.width >= drawerUsed.width,
          "Expanded tool drawer width must fit rendered line width")

    let longDrawerRow = makeRow(position: 3, id: "tool-long-a", type: "command_execution", title: "seq", text: (1...40).map { "output line \($0)" }.joined(separator: "\n"))
    let longDrawerRowB = makeRow(position: 4, id: "tool-long-b", type: "command_execution", title: "seq", text: (1...40).map { "other line \($0)" }.joined(separator: "\n"))
    let longDrawerH = TranscriptRowRenderer.measureHeight(for: TranscriptRowEntry(row: longDrawerRow), contentWidth: 400, style: baseStyle, expanded: true, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    toolCell.configure(row: longDrawerRow, style: baseStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 456, height: longDrawerH)
    toolCell.layoutSubtreeIfNeeded()
    toolCell.scrollDrawer(to: NSPoint(x: 0, y: 60))
    check(toolCell.drawerScrollOrigin.y > 0, "Expected non-zero vertical drawer scroll offset before reuse")
    toolCell.configure(row: longDrawerRowB, style: baseStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    check(toolCell.drawerScrollOrigin == .zero, "Recycled tool drawer must reset vertical scroll offset")

    // 19. Legacy horizontal scrollers do not clip the last line of TranscriptCodeCardView or TranscriptToolCellView.
    let legacyStyle = TranscriptRenderStyle(
        isDark: true, accentPreset: .fox, proseFontSize: 13.5, codeFontSize: 12.0,
        expandThinkingByDefault: false, showCodeLineNumbers: true, legacyScrollers: true
    )
    let legacyCodeH = TranscriptRowRenderer.measureHeight(for: tabCjkEntry, contentWidth: 320, style: legacyStyle, expanded: false, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    let legacyCell = TranscriptAssistantCellView(identifier: TranscriptRowKind.assistant.identifier)
    legacyCell.configure(entry: tabCjkEntry, style: legacyStyle, renderMarkdown: renderMd, renderCache: TranscriptRenderCache())
    legacyCell.frame = NSRect(x: 0, y: 0, width: 376, height: legacyCodeH)
    legacyCell.layoutSubtreeIfNeeded()
    let legacyCard = legacyCell.segmentViews.compactMap { $0 as? TranscriptCodeCardView }.first!
    check(legacyCard.scrollerStyle == .legacy, "Expected legacy scroller style on code card")
    check(legacyCard.visibleClipHeight >= legacyCard.codeView.frame.maxY - 0.5,
          "Legacy horizontal scroller must not clip bottom code line: clipH=\(legacyCard.visibleClipHeight) codeMaxY=\(legacyCard.codeView.frame.maxY)")

    let legacyToolH = TranscriptRowRenderer.measureHeight(for: TranscriptRowEntry(row: crlfToolRow), contentWidth: 320, style: legacyStyle, expanded: true, renderMarkdown: renderMd, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    let legacyToolCell = TranscriptToolCellView(identifier: TranscriptRowKind.tool.identifier)
    legacyToolCell.configure(row: crlfToolRow, style: legacyStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    legacyToolCell.frame = NSRect(x: 0, y: 0, width: 376, height: legacyToolH)
    legacyToolCell.layoutSubtreeIfNeeded()
    legacyToolCell.drawerTextView.layoutManager?.ensureLayout(for: legacyToolCell.drawerTextView.textContainer!)
    let legacyDrawerUsed = legacyToolCell.drawerTextView.layoutManager!.usedRect(for: legacyToolCell.drawerTextView.textContainer!)
    check(legacyToolCell.drawerScrollerStyle == .legacy, "Expected legacy scroller style on tool drawer")
    check(legacyToolCell.visibleDrawerClipHeight >= legacyDrawerUsed.height + TranscriptLayoutMetrics.codePaddingV - 0.5,
          "Legacy horizontal scroller must not clip bottom tool drawer line: clipH=\(legacyToolCell.visibleDrawerClipHeight) textBottom=\(legacyDrawerUsed.height + TranscriptLayoutMetrics.codePaddingV)")
}

@MainActor
private func runZeroFrameAndInPlaceStreamingChecks(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
    // 17. Zero-frame makeNSView lifecycle defers initial measurement until first nonzero width (never measures at fallback 780pt).
    let sixtyRows = (0..<60).map { i in
        makeRow(position: UInt64(i), id: "zero-open-\(i)", type: i % 3 == 0 ? "user_message" : "assistant_message", text: "Initial open row \(i) with wrapping prose to verify single-pass width measurement.")
    }
    let zeroFrameRenderedIds = LockedStringList()
    let zeroFrameHeightCache = TranscriptHeightCache()
    let zeroFrameRenderCache = TranscriptRenderCache()
    let zeroScroll = TranscriptScrollView(frame: .zero)
    zeroScroll.hasVerticalScroller = true; zeroScroll.automaticallyAdjustsContentInsets = false
    let zeroTable = NSTableView(frame: .zero)
    zeroTable.headerView = nil; zeroTable.usesAutomaticRowHeights = false; zeroTable.rowSizeStyle = .custom
    zeroTable.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let zeroCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn"))
    zeroTable.addTableColumn(zeroCol)
    zeroScroll.documentView = zeroTable
    let zeroCoordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: FixtureMarkdown.makeRecordingRenderer(recorder: zeroFrameRenderedIds, base: renderMd),
        heightCache: zeroFrameHeightCache,
        renderCache: zeroFrameRenderCache
    )
    zeroCoordinator.attach(tableView: zeroTable, scrollView: zeroScroll)
    zeroCoordinator.apply(rows: sixtyRows, style: baseStyle)
    zeroCoordinator.drainPreparations()
    check(zeroFrameRenderedIds.isEmpty && zeroFrameHeightCache.count == 0,
          "makeNSView apply() at .zero frame must defer measurement instead of measuring at fallback 780pt")
    zeroScroll.frame = NSRect(x: 0, y: 0, width: 580, height: 640)
    zeroScroll.layoutSubtreeIfNeeded()
    zeroTable.layoutSubtreeIfNeeded()
    zeroCoordinator.drainPreparations()
    let expectedAssistantRows = sixtyRows.filter { $0.itemType == "assistant_message" }.count
    check(zeroTable.numberOfRows == 60 && zeroCoordinator.tailFollow.isPinnedToBottom,
          "First real layout must apply deferred rows and pin to bottom")
    check(zeroFrameRenderedIds.count > 0 && zeroFrameRenderedIds.count <= expectedAssistantRows && zeroCoordinator.liveReflowCount == 0 && zeroCoordinator.mainThreadParseCount == 0,
          "First real layout must prepare visible assistant rows off-main without live reflows, got \(zeroFrameRenderedIds.count) parses and \(zeroCoordinator.liveReflowCount) live reflows")
    let resolvedOpenWidth = Int(zeroCoordinator.currentContentWidth().rounded())
    let fallback780Key = TranscriptHeightCacheKey(itemId: "zero-open-59", contentHash: sixtyRows[59].contentDigest, width: 780, fontScale: baseStyle.fontScale, expanded: false)
    let resolvedOpenKey = TranscriptHeightCacheKey(itemId: "zero-open-59", contentHash: sixtyRows[59].contentDigest, width: resolvedOpenWidth, fontScale: baseStyle.fontScale, expanded: false)
    check(resolvedOpenWidth != 780 && zeroFrameHeightCache.peek(for: fallback780Key) == nil && zeroFrameHeightCache.peek(for: resolvedOpenKey) != nil,
          "Deferred open must populate resolved \(resolvedOpenWidth)pt width entries and never wrong 780pt fallback entries")

    // 18. End-to-end coordinator.apply streaming on a mounted TranscriptAssistantCellView updates in place without prepareForReuse(),
    // reconfigures ONLY the changed trailing segment, reuses measured segment heights, and preserves horizontal scroll in wide code cards.
    let wideCodeLine = String(repeating: "let horizontalColumnValue = 42; ", count: 16)
    let staticPrefix = """
    ## Streaming Plan

    First completed paragraph with `TranscriptCellView.swift` details.

    > Stable blockquote that must not reconfigure on every token.

    ```swift
    \(wideCodeLine)
    let secondLine = 2
    ```

    ---
    """
    let inPlaceCache = TranscriptRenderCache()
    let inPlaceHeightCache = TranscriptHeightCache()
    let inPlaceScroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 640))
    inPlaceScroll.hasVerticalScroller = true; inPlaceScroll.automaticallyAdjustsContentInsets = false
    let inPlaceTable = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 760, height: 640))
    inPlaceTable.headerView = nil; inPlaceTable.usesAutomaticRowHeights = false; inPlaceTable.rowSizeStyle = .custom
    inPlaceTable.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let inPlaceCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); inPlaceCol.width = 760
    inPlaceTable.addTableColumn(inPlaceCol)
    inPlaceScroll.documentView = inPlaceTable
    let inPlaceWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 640), styleMask: [.titled], backing: .buffered, defer: false)
    inPlaceWindow.isReleasedWhenClosed = false
    defer { inPlaceWindow.close() }
    inPlaceWindow.contentView = inPlaceScroll
    let inPlaceCoordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: renderMd,
        heightCache: inPlaceHeightCache,
        renderCache: inPlaceCache
    )
    inPlaceCoordinator.attach(tableView: inPlaceTable, scrollView: inPlaceScroll)

    var inPlaceRows = [
        makeRow(position: 0, id: "seg-user", type: "user_message", text: "Stream a multi-segment response with wide code."),
        makeRow(position: 1, id: "seg-stream", type: "assistant_message", streaming: true, text: staticPrefix + "\n\nTrailing token 1"),
    ]
    inPlaceCoordinator.apply(rows: inPlaceRows, style: baseStyle)
    inPlaceTable.tile(); inPlaceScroll.layoutSubtreeIfNeeded(); inPlaceTable.layoutSubtreeIfNeeded()
    inPlaceCoordinator.drainPreparations()

    let mountedCell = inPlaceTable.view(atColumn: 0, row: 1, makeIfNecessary: true) as! TranscriptAssistantCellView
    inPlaceTable.layoutSubtreeIfNeeded(); mountedCell.layoutSubtreeIfNeeded()
    let initialSegConfigures = mountedCell.segmentConfigureCount
    let stableHeadingView = mountedCell.segmentViews[0]
    let stableParaView = mountedCell.segmentViews[1]
    let codeCardIndex = mountedCell.segmentViews.firstIndex { $0 is TranscriptCodeCardView }!
    let mountedCodeCard = mountedCell.segmentViews[codeCardIndex] as! TranscriptCodeCardView
    mountedCodeCard.scrollContent(to: NSPoint(x: 96, y: 0))
    check(abs(mountedCodeCard.scrollOrigin.x - 96) <= 0.5,
          "Expected horizontal code-card scroll offset 96pt before streaming updates, got \(mountedCodeCard.scrollOrigin.x)")
    let initialMountedCellHeight = mountedCell.bounds.height

    for step in 2...5 {
        inPlaceRows[1] = makeRow(
            position: 1,
            id: "seg-stream",
            type: "assistant_message",
            streaming: true,
            text: staticPrefix + "\n\n" + String(repeating: "Trailing token \(step) wrapping across multiple prose lines. ", count: step * 3)
        )
        let beforeCfg = mountedCell.segmentConfigureCount
        inPlaceCoordinator.apply(rows: inPlaceRows, style: baseStyle)
        // Before off-main prep finishes, pending state must keep already-rendered segments and horizontal code scroll intact!
        check(mountedCell.segmentViews.count > codeCardIndex
              && mountedCell.segmentViews[0] === stableHeadingView
              && mountedCell.segmentViews[1] === stableParaView
              && mountedCell.segmentViews[codeCardIndex] === mountedCodeCard
              && abs(mountedCodeCard.scrollOrigin.x - 96) <= 0.5,
              "Pending off-main streaming revision must keep existing rendered segments and horizontal code scroll intact")
        inPlaceCoordinator.drainPreparations()
        let afterApplyMeas = inPlaceCache.segmentBoundingMeasureCount
        inPlaceScroll.layoutSubtreeIfNeeded(); inPlaceTable.layoutSubtreeIfNeeded(); mountedCell.layoutSubtreeIfNeeded()
        check(inPlaceTable.view(atColumn: 0, row: 1, makeIfNecessary: false) === mountedCell,
              "Streaming coordinator.apply must update mounted TranscriptAssistantCellView in place without recycling via prepareForReuse()")
        check(mountedCell.segmentConfigureCount == beforeCfg + 1,
              "Streaming coordinator.apply must reconfigure only the 1 changed trailing segment, configured \(mountedCell.segmentConfigureCount - beforeCfg)")
        check(inPlaceCache.segmentBoundingMeasureCount == afterApplyMeas,
              "Mounted cell layout() on streaming step \(step) must reuse computeExactHeight segment heights (0 extra boundingRect calls)")
        check(mountedCell.segmentViews[0] === stableHeadingView && mountedCell.segmentViews[1] === stableParaView && mountedCell.segmentViews[codeCardIndex] === mountedCodeCard,
              "Unchanged earlier prose and code card views must stay mounted in place during coordinator.apply")
        check(abs(mountedCodeCard.scrollOrigin.x - 96) <= 0.5,
              "Streaming coordinator.apply must preserve horizontal scroll offset in wide code card, got \(mountedCodeCard.scrollOrigin.x)")
    }
    check(inPlaceCoordinator.mainThreadParseCount == 0, "In-place streaming must parse Markdown off the main thread")
    let expectedFinalExactH = inPlaceCoordinator.tableView(inPlaceTable, heightOfRow: 1)
    check(initialSegConfigures >= 4 && mountedCell.bounds.height > initialMountedCellHeight && abs(mountedCell.bounds.height - expectedFinalExactH) <= 1.5,
          "In-place updated cell height (\(mountedCell.bounds.height)) must grow to match exact row height (\(expectedFinalExactH))")
}

// 21. Two-coordinator isolation: shared renderCache must never display Server A's fallback prose/code in Server B for a colliding itemId.
@MainActor
private func runCrossSessionIsolationCheck(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
        let crossHeightCache = TranscriptHeightCache()
        let crossRenderCache = TranscriptRenderCache()

        func makeIsolatedPair() -> (NSWindow, TranscriptScrollView, TranscriptContentTableView, TranscriptTableCoordinator) {
            let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 500), styleMask: [.titled], backing: .buffered, defer: false)
            win.isReleasedWhenClosed = false
            let sv = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 500))
            sv.hasVerticalScroller = true; sv.automaticallyAdjustsContentInsets = false
            let tv = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 760, height: 500))
            tv.headerView = nil; tv.usesAutomaticRowHeights = false; tv.rowSizeStyle = .custom
            tv.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
            let col = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); col.width = 760
            tv.addTableColumn(col)
            sv.documentView = tv
            win.contentView = sv
            let coord = TranscriptTableCoordinator(
                style: baseStyle,
                renderMarkdown: renderMd,
                heightCache: crossHeightCache,
                renderCache: crossRenderCache
            )
            coord.attach(tableView: tv, scrollView: sv)
            return (win, sv, tv, coord)
        }

        let (winA, svA, tvA, coordA) = makeIsolatedPair()
        defer { winA.close() }
        let serverARows = [
            makeRow(position: 0, id: "shared-item-1", type: "assistant_message", text: "Server A confidential answer.\n\n```swift\nlet serverASecret = 42\n```"),
        ]
        coordA.apply(rows: serverARows, style: baseStyle)
        tvA.tile(); svA.layoutSubtreeIfNeeded(); tvA.layoutSubtreeIfNeeded()
        coordA.drainPreparations()
        let cellA = tvA.view(atColumn: 0, row: 0, makeIfNecessary: true) as! TranscriptAssistantCellView
        check(cellA.renderedTextForTesting.contains("Server A confidential") && cellA.renderedTextForTesting.contains("serverASecret"),
              "Coordinator A must render Server A content")

        let (winB, svB, tvB, coordB) = makeIsolatedPair()
        defer { winB.close() }
        let crossGate = DispatchSemaphore(value: 0)
        coordB.setPreparationGateForTesting(crossGate)
        let serverBRows = [
            makeRow(position: 0, id: "shared-item-1", type: "assistant_message", text: "Server B independent reply."),
        ]
        coordB.apply(rows: serverBRows, style: baseStyle)
        tvB.tile(); svB.layoutSubtreeIfNeeded(); tvB.layoutSubtreeIfNeeded()
        let pendingCellB = tvB.view(atColumn: 0, row: 0, makeIfNecessary: true) as! TranscriptAssistantCellView
        let pendingTextB = pendingCellB.renderedTextForTesting
        check(!pendingTextB.contains("Server A confidential") && !pendingTextB.contains("serverASecret"),
              "Pending cell in Coordinator B must never display Server A's cached prose/code, got: \(pendingTextB)")
        check(pendingTextB.contains("Server B independent reply"),
              "Pending cell in Coordinator B must show Server B's own plain preview, got: \(pendingTextB)")

        coordB.setPreparationGateForTesting(nil)
        crossGate.signal()
        coordB.drainPreparations()
        let readyCellB = tvB.view(atColumn: 0, row: 0, makeIfNecessary: true) as! TranscriptAssistantCellView
        check(readyCellB.renderedTextForTesting.contains("Server B independent reply") && !readyCellB.renderedTextForTesting.contains("Server A"),
              "Prepared cell in Coordinator B must render Server B content only")
    }

// 22. Highlight cache eviction while row stays cached must render plain placeholder with 0 main-thread syntax highlights, then upgrade off-main.
@MainActor
private func runHighlightEvictionCheck(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
        let evictHeightCache = TranscriptHeightCache()
        let evictRenderCache = TranscriptRenderCache(maxRows: 64, maxCodeBlocks: 32)
        let evictScroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 500))
        evictScroll.hasVerticalScroller = true; evictScroll.automaticallyAdjustsContentInsets = false
        let evictTable = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 760, height: 500))
        evictTable.headerView = nil; evictTable.usesAutomaticRowHeights = false; evictTable.rowSizeStyle = .custom
        evictTable.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
        let evictCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); evictCol.width = 760
        evictTable.addTableColumn(evictCol)
        evictScroll.documentView = evictTable
        let evictCoordinator = TranscriptTableCoordinator(
            style: baseStyle,
            renderMarkdown: renderMd,
            heightCache: evictHeightCache,
            renderCache: evictRenderCache
        )
        evictCoordinator.attach(tableView: evictTable, scrollView: evictScroll)

        // 40 rows x 2 unique code blocks = 80 unique code blocks (> maxCodeBlocks=32) while 40 rows < maxRows=64.
        let multiBlockRows = (0..<40).map { i in
            makeRow(
                position: UInt64(i),
                id: "mb-\(i)",
                type: "assistant_message",
                text: "Reply \(i)\n\n```swift\nlet firstBlock_\(i) = \(i)\n```\n\n```swift\nlet secondBlock_\(i) = \(i * 2)\n```"
            )
        }
        evictCoordinator.apply(rows: multiBlockRows, style: baseStyle)
        evictTable.tile(); evictScroll.layoutSubtreeIfNeeded(); evictTable.layoutSubtreeIfNeeded()
        // Populate Row 0 first, then populate Rows 1..39 so Row 0 remains in rowLRU & sessionFallbackSegments while its highlights evict.
        _ = evictCoordinator.tableView(evictTable, viewFor: evictCol, row: 0)
        evictCoordinator.drainPreparations()
        _ = evictCoordinator.tableView(evictTable, viewFor: evictCol, row: 0)
        for i in 1..<multiBlockRows.count {
            _ = evictCoordinator.tableView(evictTable, viewFor: evictCol, row: i)
            evictCoordinator.drainPreparations()
            _ = evictCoordinator.tableView(evictTable, viewFor: evictCol, row: i)
        }
        check(!evictRenderCache.hasPreparedContent(for: evictCoordinator.entries[0], style: baseStyle, expanded: false),
              "Row 0 code highlights must be evicted after 80 unique code blocks exceed maxCodeBlocks=32")

        let evictGate = DispatchSemaphore(value: 0)
        evictCoordinator.setPreparationGateForTesting(evictGate)
        let hlBeforeRevisit = TranscriptRowRenderer.mainThreadSyntaxHighlightCount
        let revisitedCell = evictCoordinator.tableView(evictTable, viewFor: evictCol, row: 0) as! TranscriptAssistantCellView
        check(TranscriptRowRenderer.mainThreadSyntaxHighlightCount == hlBeforeRevisit,
              "Revisiting a row with evicted code highlights must perform 0 main-thread syntax highlights")
        check(revisitedCell.hasPlaceholderCodeCard,
              "Unprepared code cards must display a plain placeholder until off-main highlighting finishes")

        evictCoordinator.setPreparationGateForTesting(nil)
        evictGate.signal()
        evictCoordinator.drainPreparations()
        check(TranscriptRowRenderer.mainThreadSyntaxHighlightCount == hlBeforeRevisit,
              "Off-main highlight recovery must perform 0 main-thread syntax highlights")
        let upgradedCell = evictCoordinator.tableView(evictTable, viewFor: evictCol, row: 0) as! TranscriptAssistantCellView
        check(!upgradedCell.hasPlaceholderCodeCard,
              "Code cards must upgrade from plain placeholder to syntax highlights after off-main prep completes")
    }

// 23. Cold opening a thread with large (40KB) offscreen assistant bodies must sample at most O(1) bounded prefix bytes per row.
@MainActor
private func runColdOpenLargeAssistantCheck(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
        let largeAssistantBody = (0..<600).map { "Paragraph \($0): detailed technical analysis of incremental table layout and offscreen estimation." }.joined(separator: "\n")
        check(largeAssistantBody.utf8.count > 40_000, "Expected >40KB assistant fixture body")
        let coldLargeRows = (0..<240).map { i -> FfiTranscriptRow in
            if i % 2 == 0 {
                return makeRow(position: UInt64(i), id: "cold-lg-\(i)", type: "assistant_message", text: largeAssistantBody)
            }
            return makeRow(position: UInt64(i), id: "cold-lg-\(i)", type: "user_message", text: "Prompt \(i)")
        }
        let coldScroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 860, height: 600))
        coldScroll.hasVerticalScroller = true; coldScroll.automaticallyAdjustsContentInsets = false
        let coldTable = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 860, height: 600))
        coldTable.headerView = nil; coldTable.usesAutomaticRowHeights = false; coldTable.rowSizeStyle = .custom
        coldTable.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
        let coldCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); coldCol.width = 860
        coldTable.addTableColumn(coldCol)
        coldScroll.documentView = coldTable
        let coldCoord = TranscriptTableCoordinator(
            style: baseStyle,
            renderMarkdown: renderMd,
            heightCache: TranscriptHeightCache(),
            renderCache: TranscriptRenderCache()
        )
        coldCoord.attach(tableView: coldTable, scrollView: coldScroll)

        TranscriptRowEstimateMetrics.sampleCallCount = 0
        TranscriptRowEstimateMetrics.totalSampledBytes = 0
        TranscriptRowEstimateMetrics.maxBytesScannedSingleRow = 0
        coldCoord.apply(rows: coldLargeRows, style: baseStyle)
        coldTable.tile(); coldScroll.layoutSubtreeIfNeeded(); coldTable.layoutSubtreeIfNeeded()
        let totalRawBytes = coldLargeRows.reduce(0) { $0 + ($1.text?.utf8.count ?? 0) }
        check(TranscriptRowEstimateMetrics.maxBytesScannedSingleRow <= TranscriptRowEstimateMetrics.maxTextSampleBytes + TranscriptRowEstimateMetrics.maxDetailSampleBytes,
              "Cold open must scan at most bounded prefix bytes per row, got \(TranscriptRowEstimateMetrics.maxBytesScannedSingleRow)")
        check(TranscriptRowEstimateMetrics.totalSampledBytes * 20 < totalRawBytes,
              "Cold open of >4.8MB assistant bodies must sample <5% of total UTF-8 bytes, sampled=\(TranscriptRowEstimateMetrics.totalSampledBytes) total=\(totalRawBytes)")
        check(coldCoord.mainThreadParseCount == 0, "Cold open must perform 0 main-thread Markdown parses")
    }

// 24. Non-quadratic streaming: multi-paragraph assistant prose and streaming reasoning rows update incrementally (O(delta) per tick).
@MainActor
private func runNonQuadraticStreamingCheck(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
        let streamRenderCache = TranscriptRenderCache()
        let streamHeightCache = TranscriptHeightCache()
        let sScroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 1_000))
        sScroll.hasVerticalScroller = true; sScroll.automaticallyAdjustsContentInsets = false
        let sTable = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 760, height: 1_000))
        sTable.headerView = nil; sTable.usesAutomaticRowHeights = false; sTable.rowSizeStyle = .custom
        sTable.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
        let sCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); sCol.width = 760
        sTable.addTableColumn(sCol)
        sScroll.documentView = sTable
        let sWin = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 1_000), styleMask: [.titled], backing: .buffered, defer: false)
        sWin.isReleasedWhenClosed = false
        defer { sWin.close() }
        sWin.contentView = sScroll
        let sCoord = TranscriptTableCoordinator(
            style: baseStyle,
            renderMarkdown: renderMd,
            heightCache: streamHeightCache,
            renderCache: streamRenderCache
        )
        sCoord.attach(tableView: sTable, scrollView: sScroll)

        var paraTexts = ["Paragraph 1 initial settled prose line."]
        var sRows = [
            makeRow(position: 0, id: "mp-think", type: "reasoning", streaming: true, text: "Step 1: initial reasoning."),
            makeRow(position: 1, id: "mp-assist", type: "assistant_message", streaming: true, text: paraTexts.joined(separator: "\n\n")),
        ]
        sCoord.apply(rows: sRows, style: baseStyle)
        sTable.tile(); sScroll.layoutSubtreeIfNeeded(); sTable.layoutSubtreeIfNeeded()
        sCoord.drainPreparations()
        let thinkCell = sTable.view(atColumn: 0, row: 0, makeIfNecessary: true) as! TranscriptThinkingCellView
        let assistCell = sTable.view(atColumn: 0, row: 1, makeIfNecessary: true) as! TranscriptAssistantCellView
        let firstParaView = assistCell.segmentViews[0]

        for p in 2...10 {
            paraTexts.append("Paragraph \(p) newly streamed prose content with enough words to wrap across lines.")
            sRows[1] = makeRow(position: 1, id: "mp-assist", type: "assistant_message", streaming: true, text: paraTexts.joined(separator: "\n\n"))
            let cfgBefore = assistCell.segmentConfigureCount
            let measBefore = streamRenderCache.segmentBoundingMeasureCount
            let hitsBefore = streamRenderCache.proseAttributedCacheHits
            sCoord.apply(rows: sRows, style: baseStyle)
            sCoord.drainPreparations()
            check(assistCell.segmentViews[0] === firstParaView, "Earlier paragraph view must stay mounted across multi-paragraph streaming")
            check(assistCell.segmentConfigureCount == cfgBefore + 1,
                  "Streaming paragraph \(p) must configure only 1 new paragraph view, configured \(assistCell.segmentConfigureCount - cfgBefore)")
            check(streamRenderCache.segmentBoundingMeasureCount == measBefore + 1,
                  "Streaming paragraph \(p) must measure only 1 new paragraph via boundingRect, measured \(streamRenderCache.segmentBoundingMeasureCount - measBefore)")
            check(streamRenderCache.proseAttributedCacheHits >= hitsBefore + (p - 1),
                  "Streaming paragraph \(p) must reuse cached NSAttributedStrings for all \(p - 1) earlier paragraphs")
        }

        let initialThinkReplaces = thinkCell.fullBodyReplaceCount
        var thinkBody = "Step 1: initial reasoning."
        for step in 2...15 {
            thinkBody += "\nStep \(step): appending incremental reasoning token without resetting NSTextStorage."
            sRows[0] = makeRow(position: 0, id: "mp-think", type: "reasoning", streaming: true, text: thinkBody)
            sCoord.apply(rows: sRows, style: baseStyle)
        }
        check(thinkCell.fullBodyReplaceCount == initialThinkReplaces && thinkCell.incrementalBodyAppendCount == 14,
              "Streaming reasoning cell must append deltas incrementally: replaces=\(thinkCell.fullBodyReplaceCount) appends=\(thinkCell.incrementalBodyAppendCount)")
        check(streamRenderCache.incrementalThinkingMeasureAppendCount >= 14,
              "Streaming reasoning height measurement must append deltas incrementally, got \(streamRenderCache.incrementalThinkingMeasureAppendCount)")
    }

// 25. ThreadRowStore delta integration (`apply(models:style:)`) updates only the appended streaming row with 0 full reloads and 0 fallback compares.
@MainActor
private func runThreadRowStoreDeltaCheck(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
        let rowStore = ThreadRowStore<FfiTranscriptRow>()
        var deltaRows: [FfiTranscriptRow] = []
        deltaRows.reserveCapacity(200)
        for i in 0..<200 {
            deltaRows.append(
                makeRow(
                    position: UInt64(i),
                    id: "delta-\(i)",
                    type: i == 199 ? "assistant_message" : "user_message",
                    streaming: i == 199,
                    text: "Row \(i)"
                )
            )
        }
        rowStore.replaceAll(with: deltaRows)
        let dScroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 600))
        dScroll.hasVerticalScroller = true; dScroll.automaticallyAdjustsContentInsets = false
        let dTable = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 760, height: 600))
        dTable.headerView = nil; dTable.usesAutomaticRowHeights = false; dTable.rowSizeStyle = .custom
        dTable.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
        let dCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); dCol.width = 760
        dTable.addTableColumn(dCol)
        dScroll.documentView = dTable
        let dCoord = TranscriptTableCoordinator(
            style: baseStyle,
            renderMarkdown: renderMd,
            heightCache: TranscriptHeightCache(),
            renderCache: TranscriptRenderCache()
        )
        dCoord.attach(tableView: dTable, scrollView: dScroll)
        dCoord.apply(models: rowStore.rows, style: baseStyle)
        dCoord.drainPreparations()
        let revBefore = rowStore.mutationRevision
        let reloadsBefore = dCoord.fullReloadCount
        let comparesBefore = TranscriptRowDiff.visualFallbackCompareCount
        rowStore.apply(
            removedItemIds: [],
            upserts: [],
            textAppends: [
                FfiTranscriptRowTextAppend(
                    position: 199,
                    itemId: "delta-199",
                    textAppend: " streamed suffix",
                    detailAppend: nil,
                    status: "streaming",
                    streaming: true,
                    updatedAt: "2026-12-17T00:01:00Z"
                )
            ]
        )
        check(rowStore.mutationRevision == revBefore + 1 && rowStore.rows[199].row.contentDigest == 0,
              "ThreadRowStore textAppend must bump mutationRevision and clear stale contentDigest")
        dCoord.apply(models: rowStore.rows, style: baseStyle)
        dCoord.drainPreparations()
        check(dCoord.fullReloadCount == reloadsBefore && dCoord.lastReloadedIndexes == IndexSet(integer: 199),
              "apply(models:) after textAppend must update only row 199 incrementally")
        check(TranscriptRowDiff.visualFallbackCompareCount - comparesBefore <= 1,
              "apply(models:) must skip unchanged ObservableTranscriptRow boxes via reference+version check without comparing their strings")
    }

// 26. Work-group folding, fixed-max-height internal scroll, subagent card open callback, and highlightedRowId auto-expand.
@MainActor
private func runWorkGroupSubagentAndHighlightCheck(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
    var rawRows: [FfiTranscriptRow] = [
        makeRow(position: 0, id: "wg-u1", type: "user_message", text: "Run tests and check subagent."),
    ]
    for step in 0..<15 {
        let pos = UInt64(step + 1)
        let type = step % 3 == 0 ? "reasoning" : (step % 3 == 1 ? "command_execution" : "file_change")
        let title = type == "command_execution" ? "cargo test step \(step)" : (type == "file_change" ? "Sources/File\(step).swift" : nil)
        rawRows.append(makeRow(position: pos, id: "wg-step-\(step)", type: type, title: title, text: "Step output \(step)"))
    }
    rawRows.append(
        makeRow(
            position: 16,
            id: "wg-sub-1",
            type: "notification",
            title: "Codex review PR #298",
            text: "All invariants verified.",
            detail: "__subagent__:codex|thread-child-99|completed\nInspect NSTableView transcript."
        )
    )
    rawRows.append(
        makeRow(
            position: 17,
            id: "wg-notice-1",
            type: "system_notice",
            text: "Server reconnected cleanly."
        )
    )
    rawRows.append(
        makeRow(
            position: 18,
            id: "wg-a1",
            type: "assistant_message",
            text: "Done! Everything passed."
        )
    )

    let scroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 600))
    scroll.hasVerticalScroller = true; scroll.automaticallyAdjustsContentInsets = false
    let table = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 760, height: 600))
    table.headerView = nil; table.usesAutomaticRowHeights = false; table.rowSizeStyle = .custom
    table.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let col = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); col.width = 760
    table.addTableColumn(col)
    scroll.documentView = table

    var openedChildId: String?
    var forkedText: String?
    var reusedText: String?
    let coord = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: renderMd,
        heightCache: TranscriptHeightCache(),
        renderCache: TranscriptRenderCache()
    )
    coord.groupWorkItems = true
    coord.onOpenChildThread = { openedChildId = $0 }
    coord.onForkResponse = { text, _ in forkedText = text }
    coord.onReusePrompt = { reusedText = $0 }
    coord.formatTimestamp = { _ in "12:34" }
    coord.attach(tableView: table, scrollView: scroll)
    coord.apply(rows: rawRows, style: baseStyle)
    coord.drainPreparations()

    // 19 raw rows fold into 5 displayed rows: user, workGroup(15 steps), subagent, notice, assistant.
    check(coord.entries.count == 5, "Expected 5 grouped entries (user, workGroup, subagent, notice, assistant), got \(coord.entries.count)")
    check(TranscriptRowKind.classify(coord.entries[1].row) == .workGroup, "Second entry must be a folded workGroup")
    check(TranscriptRowKind.classify(coord.entries[2].row) == .subagent, "Notification with __subagent__: detail must classify as .subagent")
    check(TranscriptRowKind.classify(coord.entries[3].row) == .notice, "system_notice must classify as .notice")

    let wgCollapsedH = coord.tableView(table, heightOfRow: 1)
    check(wgCollapsedH == TranscriptLayoutMetrics.workGroupHeaderHeight, "Collapsed workGroup must use fixed header height, got \(wgCollapsedH)")

    // Highlighting a row inside a collapsed workGroup auto-expands it and caps drawer height at workGroupExpandedMaxHeight (320pt).
    coord.updateHighlightedRowId(ExactItemID("wg-step-12"))
    check(coord.isExpanded(for: coord.entries[1]), "Highlighting a nested step must auto-expand its containing workGroup")
    let wgExpandedH = coord.tableView(table, heightOfRow: 1)
    let expectedMaxH = TranscriptLayoutMetrics.workGroupHeaderHeight + TranscriptLayoutMetrics.workGroupDrawerGap + TranscriptLayoutMetrics.workGroupExpandedMaxHeight
    check(abs(wgExpandedH - expectedMaxH) < 0.5, "15-step expanded workGroup must cap height at \(expectedMaxH), got \(wgExpandedH)")

    if let wgCell = coord.tableView(table, viewFor: col, row: 1) as? TranscriptWorkGroupCellView {
        wgCell.frame = NSRect(x: 0, y: 0, width: 760, height: wgExpandedH)
        wgCell.layoutSubtreeIfNeeded()
        check(wgCell.drawerAllowsVerticalScrollForTesting, "15-step expanded workGroup must enable internal vertical scrolling")
    } else {
        check(false, "Expected TranscriptWorkGroupCellView for row 1")
    }

    // Verify subagent metadata parsing and expanded height.
    let meta = TranscriptRowRenderer.parseSubagentMeta(rawRows[16].detail)
    check(meta.driver == "codex" && meta.childThreadId == "thread-child-99" && meta.outcome == "completed" && meta.extraBody == "Inspect NSTableView transcript.",
          "parseSubagentMeta must extract driver, childThreadId, outcome, and extraBody")
    let subCollapsedH = coord.tableView(table, heightOfRow: 2)
    check(subCollapsedH == TranscriptLayoutMetrics.subagentCollapsedHeight, "Collapsed subagent row must use fixed height")
    coord.toggleExpanded(itemId: "wg-sub-1")
    let subExpandedH = coord.tableView(table, heightOfRow: 2)
    check(subExpandedH > subCollapsedH, "Expanded subagent row must grow beyond collapsed height")

    // Regression: checkpoint items (mid-turn or trailing after assistant_message) must be skipped
    // in grouped timelines rather than folded into a bogus trailing "Thought" work group.
    var rowsWithCheckpoints = rawRows
    rowsWithCheckpoints.insert(
        makeRow(position: 99, id: "wg-cp-mid", type: "checkpoint", title: "Checkpoint · 1 file"),
        at: 4
    )
    rowsWithCheckpoints.append(
        makeRow(position: 100, id: "wg-cp-tail", type: "checkpoint", title: nil)
    )
    let groupedWithCheckpoints = TranscriptWorkGroupInfo.buildEntries(from: rowsWithCheckpoints, isThreadRunLive: false)
    check(groupedWithCheckpoints.count == 5, "Checkpoints must be omitted from grouped timeline (got \(groupedWithCheckpoints.count) entries)")
    check(groupedWithCheckpoints.last?.row.itemType == "assistant_message", "Trailing checkpoint must not create a trailing Thought work group")
    check(groupedWithCheckpoints[1].workGroup?.rows.count == 15, "Mid-turn checkpoint must neither split the work group nor count as a step")

    let modelRows = rowsWithCheckpoints.map { ObservableTranscriptRow($0) }
    let groupedModels = TranscriptWorkGroupInfo.buildEntries(from: modelRows, isThreadRunLive: false)
    check(groupedModels.count == 5 && groupedModels.last?.row.itemType == "assistant_message",
          "Model-based buildEntries must also omit mid-turn and trailing checkpoints")

    // Regression: legacy pretty-printed JSON text must not produce a lone `{` inline preview,
    // and expanding an individual work step inside a work group must grow row height and hydrate detail.
    let legacyJsonRow = makeRow(
        position: 200,
        id: "mcp-shell-1",
        type: "dynamic_tool",
        title: "Run mcp_workspace_run_shell",
        text: "{\n  \"command\": \"pnpm test && pnpm build\"\n}"
    )
    let inlinePreview = TranscriptRowRenderer.previewLine(for: legacyJsonRow, maxCharacters: 140) ?? ""
    check(inlinePreview != "{" && inlinePreview.contains("pnpm test"),
          "Inline preview for JSON dynamic_tool must skip lone `{` (got: \(inlinePreview))")

    let smallGroupRows: [FfiTranscriptRow] = [
        makeRow(position: 0, id: "sg-u1", type: "user_message", text: "Run build"),
        makeRow(position: 1, id: "sg-mcp-1", type: "dynamic_tool", title: "Run mcp_workspace_run_shell", text: "command pnpm test"),
        makeRow(position: 2, id: "sg-a1", type: "assistant_message", text: "Passed."),
    ]
    let smallCoord = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: renderMd,
        heightCache: TranscriptHeightCache(),
        renderCache: TranscriptRenderCache()
    )
    smallCoord.groupWorkItems = true
    var fetchedIds: [String] = []
    smallCoord.onFetchStepDetail = { itemId in
        fetchedIds.append(itemId)
        return FfiTurnItemDetail(
            itemId: itemId,
            text: "command pnpm test",
            detail: "All 42 tests passed\nBuild succeeded in 1.4s"
        )
    }
    smallCoord.attach(tableView: table, scrollView: scroll)
    smallCoord.apply(rows: smallGroupRows, style: baseStyle)
    smallCoord.drainPreparations()
    let smallGroupId = smallCoord.entries[1].itemId
    smallCoord.toggleExpanded(itemId: smallGroupId)
    let collapsedStepGroupH = smallCoord.tableView(table, heightOfRow: 1)
    smallCoord.toggleWorkStepExpanded(groupId: smallGroupId, stepItemId: "sg-mcp-1")
    RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1))
    let expandedStepGroupH = smallCoord.tableView(table, heightOfRow: 1)
    check(fetchedIds == ["sg-mcp-1"], "Expanding dynamic_tool step must invoke onFetchStepDetail once (got \(fetchedIds))")
    check(expandedStepGroupH > collapsedStepGroupH + 20,
          "Expanding a step inside a work group must grow the work group height (before=\(collapsedStepGroupH), after=\(expandedStepGroupH))")
    smallCoord.toggleWorkStepExpanded(groupId: smallGroupId, stepItemId: "sg-mcp-1")
    let recollapsedStepGroupH = smallCoord.tableView(table, heightOfRow: 1)
    check(abs(recollapsedStepGroupH - collapsedStepGroupH) < 0.5,
          "Collapsing the step must restore exact original work group height")
    _ = (openedChildId, forkedText, reusedText)
}

// 27. Grouped streaming fast path: O(1) in-place streaming updates without rebuilding historical work groups or re-hashing full text.
@MainActor
private func runGroupedStreamingFastPathCheck(
    baseStyle: TranscriptRenderStyle,
    renderMd: @escaping @Sendable (String, String) -> [FfiRenderedBlock]
) {
    var seedRows: [FfiTranscriptRow] = []
    var pos: UInt64 = 0
    for turn in 0..<10 {
        seedRows.append(makeRow(position: pos, id: "perf-u-\(turn)", type: "user_message", text: "Prompt \(turn)"))
        pos += 1
        for step in 0..<5 {
            let type = step % 2 == 0 ? "reasoning" : "command_execution"
            seedRows.append(
                makeRow(
                    position: pos,
                    id: "perf-w-\(turn)-\(step)",
                    type: type,
                    title: type == "command_execution" ? "cmd \(turn)-\(step)" : nil,
                    text: "Work output \(turn)-\(step)"
                )
            )
            pos += 1
        }
        seedRows.append(makeRow(position: pos, id: "perf-a-\(turn)", type: "assistant_message", text: "Answer \(turn)"))
        pos += 1
    }
    let assistantStreamPos = pos
    let assistantStreamId = "perf-a-stream"
    seedRows.append(
        makeRow(
            position: assistantStreamPos,
            id: assistantStreamId,
            type: "assistant_message",
            streaming: true,
            status: "streaming",
            text: String(repeating: "Initial large streaming payload ", count: 256)
        )
    )

    let store = ThreadRowStore<FfiTranscriptRow>()
    store.replaceAll(with: seedRows)

    let scroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 760, height: 600))
    scroll.hasVerticalScroller = true; scroll.automaticallyAdjustsContentInsets = false
    let table = TranscriptContentTableView(frame: NSRect(x: 0, y: 0, width: 760, height: 600))
    table.headerView = nil; table.usesAutomaticRowHeights = false; table.rowSizeStyle = .custom
    table.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let col = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); col.width = 760
    table.addTableColumn(col)
    scroll.documentView = table

    let coord = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: renderMd,
        heightCache: TranscriptHeightCache(),
        renderCache: TranscriptRenderCache()
    )
    coord.groupWorkItems = true
    coord.isThreadRunLive = true
    coord.attach(tableView: table, scrollView: scroll)
    coord.apply(rowStore: store, style: baseStyle)
    coord.drainPreparations()

    // 10 turns * (user + workGroup + assistant) + 1 streaming assistant = 31 grouped entries.
    check(coord.entries.count == 31, "Expected 31 grouped entries, got \(coord.entries.count)")

    // Stream 80 tokens (>64 ring buffer size) into the trailing assistant message.
    let makesBeforeAssistantStream = TranscriptWorkGroupInfo.makeCallCount
    let digestsBeforeAssistantStream = TranscriptRowDiff.computeContentDigestCallCount
    let comparesBeforeAssistantStream = TranscriptRowDiff.visualFallbackCompareCount
    let reloadsBeforeAssistantStream = coord.fullReloadCount
    for tick in 1...80 {
        store.apply(
            removedItemIds: [],
            upserts: [],
            textAppends: [
                FfiTranscriptRowTextAppend(
                    position: assistantStreamPos,
                    itemId: assistantStreamId,
                    textAppend: " chunk-\(tick)",
                    detailAppend: nil,
                    status: "streaming",
                    streaming: true,
                    updatedAt: "2026-12-26T00:00:\(String(format: "%02d", tick % 60))Z"
                )
            ]
        )
        coord.apply(rowStore: store, style: baseStyle)
    }
    check(TranscriptWorkGroupInfo.makeCallCount == makesBeforeAssistantStream,
          "Streaming assistant tokens must trigger 0 work-group rebuilds, got \(TranscriptWorkGroupInfo.makeCallCount - makesBeforeAssistantStream)")
    check(TranscriptRowDiff.computeContentDigestCallCount == digestsBeforeAssistantStream,
          "Streaming assistant tokens must trigger 0 O(L) computeContentDigest calls, got \(TranscriptRowDiff.computeContentDigestCallCount - digestsBeforeAssistantStream)")
    check(TranscriptRowDiff.visualFallbackCompareCount == comparesBeforeAssistantStream,
          "Streaming assistant tokens must trigger 0 full-string fallback comparisons, got \(TranscriptRowDiff.visualFallbackCompareCount - comparesBeforeAssistantStream)")
    check(coord.fullReloadCount == reloadsBeforeAssistantStream && coord.lastReloadedIndexes == IndexSet(integer: 30),
          "Streaming assistant tokens must only incrementally update row 30")

    // Append a trailing streaming work step (structural change): all 10 historical work groups must be reused.
    let makesBeforeNewWorkGroup = TranscriptWorkGroupInfo.makeCallCount
    let trailingWorkPos = UInt64(store.count)
    let trailingWorkId = "perf-w-trailing-0"
    let noAppends: [FfiTranscriptRowTextAppend] = []
    store.apply(
        removedItemIds: [],
        upserts: [
            makeRow(
                position: trailingWorkPos,
                id: trailingWorkId,
                type: "reasoning",
                streaming: true,
                status: "streaming",
                text: "Thinking step"
            )
        ],
        textAppends: noAppends
    )
    coord.apply(rowStore: store, style: baseStyle)
    check(TranscriptWorkGroupInfo.makeCallCount - makesBeforeNewWorkGroup == 1,
          "Appending a new trailing work group must reuse all 10 historical work groups (expected 1 make call, got \(TranscriptWorkGroupInfo.makeCallCount - makesBeforeNewWorkGroup))")
    check(coord.entries.count == 32, "Expected 32 entries after appending trailing work group, got \(coord.entries.count)")

    // Stream 20 tokens into the trailing work step: only the trailing work group rebuilds (1 per tick), 0 full-text re-hashes.
    let makesBeforeWorkStream = TranscriptWorkGroupInfo.makeCallCount
    let digestsBeforeWorkStream = TranscriptRowDiff.computeContentDigestCallCount
    for tick in 1...20 {
        store.apply(
            removedItemIds: [],
            upserts: [],
            textAppends: [
                FfiTranscriptRowTextAppend(
                    position: trailingWorkPos,
                    itemId: trailingWorkId,
                    textAppend: " thought-\(tick)",
                    detailAppend: nil,
                    status: "streaming",
                    streaming: true,
                    updatedAt: "2026-12-26T00:01:\(String(format: "%02d", tick % 60))Z"
                )
            ]
        )
        coord.apply(rowStore: store, style: baseStyle)
    }
    check(TranscriptWorkGroupInfo.makeCallCount - makesBeforeWorkStream == 20,
          "Streaming 20 tokens inside trailing work group must rebuild only that group once per tick (expected 20, got \(TranscriptWorkGroupInfo.makeCallCount - makesBeforeWorkStream))")
    check(TranscriptRowDiff.computeContentDigestCallCount == digestsBeforeWorkStream,
          "Streaming tokens inside trailing work group must trigger 0 computeContentDigest calls, got \(TranscriptRowDiff.computeContentDigestCallCount - digestsBeforeWorkStream)")
    check(coord.lastReloadedIndexes == IndexSet(integer: 31),
          "Streaming inside trailing work group must only update displayed entry 31")

    // Direct apply(models:) with groupWorkItems=true must also reuse all 10 historical work groups and avoid re-hashing.
    let makesBeforeDirectModels = TranscriptWorkGroupInfo.makeCallCount
    let digestsBeforeDirectModels = TranscriptRowDiff.computeContentDigestCallCount
    store.apply(
        removedItemIds: [],
        upserts: [],
        textAppends: [
            FfiTranscriptRowTextAppend(
                position: assistantStreamPos,
                itemId: assistantStreamId,
                textAppend: " direct-model-tick",
                detailAppend: nil,
                status: "streaming",
                streaming: true,
                updatedAt: "2026-12-26T00:02:00Z"
            )
        ]
    )
    coord.apply(models: store.rows, style: baseStyle)
    check(TranscriptWorkGroupInfo.makeCallCount == makesBeforeDirectModels,
          "Direct apply(models:) with groupWorkItems=true must reuse all 11 unchanged work groups, got \(TranscriptWorkGroupInfo.makeCallCount - makesBeforeDirectModels)")
    check(TranscriptRowDiff.computeContentDigestCallCount == digestsBeforeDirectModels,
          "Direct apply(models:) after textAppend must trigger 0 computeContentDigest calls, got \(TranscriptRowDiff.computeContentDigestCallCount - digestsBeforeDirectModels)")
    coord.drainPreparations()
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let probeScroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 120, height: 120))
    probeScroll.hasVerticalScroller = true
    probeScroll.hasHorizontalScroller = true
    _ = probeScroll.scrollerStyle
    _ = NSScroller.preferredScrollerStyle
    RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.15))

    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("transcript-table-check-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    let core = try! ZxczClientCore(cacheDbPath: tempDir.appendingPathComponent("cache.sqlite").path)

    let strictBenchmark = ProcessInfo.processInfo.environment["STRICT_BENCHMARK"] == "1"
    let baseStyle = TranscriptRenderStyle(
        isDark: true,
        accentPreset: .fox,
        proseFontSize: 13.5,
        codeFontSize: 12.0,
        expandThinkingByDefault: false,
        showCodeLineNumbers: true,
        legacyScrollers: NSScroller.preferredScrollerStyle == .legacy
    )
    let renderMd = FixtureMarkdown.makeRenderer(core: core)

    runCacheAndEstimationChecks(baseStyle: baseStyle, renderMd: renderMd, strictBenchmark: strictBenchmark)
    runCoreTableLifecycleChecks(baseStyle: baseStyle, renderMd: renderMd, strictBenchmark: strictBenchmark)
    runCellLayoutAndLegacyScrollerChecks(baseStyle: baseStyle, renderMd: renderMd)
    runZeroFrameAndInPlaceStreamingChecks(baseStyle: baseStyle, renderMd: renderMd)
    runCrossSessionIsolationCheck(baseStyle: baseStyle, renderMd: renderMd)
    runHighlightEvictionCheck(baseStyle: baseStyle, renderMd: renderMd)
    runColdOpenLargeAssistantCheck(baseStyle: baseStyle, renderMd: renderMd)
    runNonQuadraticStreamingCheck(baseStyle: baseStyle, renderMd: renderMd)
    runThreadRowStoreDeltaCheck(baseStyle: baseStyle, renderMd: renderMd)
    runWorkGroupSubagentAndHighlightCheck(baseStyle: baseStyle, renderMd: renderMd)
    runGroupedStreamingFastPathCheck(baseStyle: baseStyle, renderMd: renderMd)

    // Regression: long user prompts collapse by default and toggle cleanly to full height.
    let shortLayout = TranscriptRowRenderer.userMessageLayout(naturalTextHeight: 42, expanded: false)
    check(!shortLayout.isCollapsible && shortLayout.visibleTextHeight == 42, "Short user message must not collapse")
    let longCollapsed = TranscriptRowRenderer.userMessageLayout(naturalTextHeight: 620, expanded: false)
    let longExpanded = TranscriptRowRenderer.userMessageLayout(naturalTextHeight: 620, expanded: true)
    check(
        longCollapsed.isCollapsible
            && longCollapsed.visibleTextHeight == TranscriptLayoutMetrics.userCollapsedMaxTextHeight
            && longExpanded.totalRowHeight > longCollapsed.totalRowHeight + 400,
        "Long user message must collapse by default and expand to full height"
    )

    log("TranscriptTable checks passed")
}
