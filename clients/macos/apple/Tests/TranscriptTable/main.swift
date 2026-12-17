import AppKit
import Foundation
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
    FfiTranscriptRow(
        position: position, itemId: id, itemType: type, ordinal: Int64(position),
        runId: "run-1", status: status, streaming: streaming, title: title,
        text: text, detail: detail, createdAt: "2026-12-17T00:00:00Z", updatedAt: "2026-12-17T00:00:00Z"
    )
}

private func fixtureRenderMarkdown(core: T3ClientCore, itemId: String, text: String) -> [FfiRenderedBlock] {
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

MainActor.assumeIsolated {
    _ = NSApplication.shared

    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("transcript-table-check-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    let core = try! T3ClientCore(cacheDbPath: tempDir.appendingPathComponent("cache.sqlite").path)

    let baseStyle = TranscriptRenderStyle(
        isDark: true, accentPreset: .fox, proseFontSize: 13.5, codeFontSize: 12.0,
        expandThinkingByDefault: false, showCodeLineNumbers: true
    )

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
    let renderMd: (String, String) -> [FfiRenderedBlock] = { id, text in
        fixtureRenderMarkdown(core: core, itemId: id, text: text)
    }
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
    check(TranscriptRowRenderer.firstNonEmptyLine(of: largeCommandLog) == "running 512 integration tests",
          "firstNonEmptyLine must trim and return the first usable line")
    let previewStart = CFAbsoluteTimeGetCurrent()
    for _ in 0..<1_000 {
        _ = TranscriptRowRenderer.firstNonEmptyLine(of: largeCommandLog)
    }
    let previewElapsedMs = (CFAbsoluteTimeGetCurrent() - previewStart) * 1_000.0
    check(previewElapsedMs < 50.0,
          "1,000 firstNonEmptyLine calls on an 8,000-line log must stop after line 1 (<50ms, took \(previewElapsedMs)ms)")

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

    let tableView = NSTableView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    tableView.headerView = nil; tableView.usesAutomaticRowHeights = false; tableView.rowSizeStyle = .custom
    tableView.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); column.width = 960
    tableView.addTableColumn(column)
    scrollView.documentView = tableView
    window.contentView = scrollView

    let sharedHeightCache = TranscriptHeightCache()
    let sharedRenderCache = TranscriptRenderCache()
    var markdownRenderedIds: [String] = []
    let coordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: { id, text in markdownRenderedIds.append(id); return renderMd(id, text) },
        heightCache: sharedHeightCache,
        renderCache: sharedRenderCache
    )
    coordinator.attach(tableView: tableView, scrollView: scrollView)
    coordinator.apply(rows: rows, style: baseStyle)
    tableView.tile(); scrollView.layoutSubtreeIfNeeded(); tableView.layoutSubtreeIfNeeded()

    check(tableView.numberOfRows == 2_000 && coordinator.fullReloadCount == 1 && coordinator.tailFollow.isPinnedToBottom,
          "Expected 2,000 rows loaded and pinned on initial load")
    check(markdownRenderedIds.count <= 12,
          "Offscreen rows must not synchronously parse Markdown on initial load, got \(markdownRenderedIds.count)")

    // 3. Reopening the same thread on a new coordinator reuses persistent caches with 0 FFI parses.
    var revisitMarkdownCalls = 0
    let revisitCoordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: { id, text in revisitMarkdownCalls += 1; return renderMd(id, text) },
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
    check(sharedHeightCache.hits > revisitHitsBefore && revisitMarkdownCalls == 0,
          "Reopening cached thread must hit heightCache with 0 FFI parses, got \(revisitMarkdownCalls)")

    // 4. Streaming updates reload ONLY row 1999 with 1 renderMarkdown call per token.
    markdownRenderedIds.removeAll()
    for step in 1...5 {
        rows[1_999] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: String(repeating: "Streaming token \(step) with wrapping content. ", count: step * 3))
        coordinator.apply(rows: rows, style: baseStyle)
    }
    check(coordinator.fullReloadCount == 1 && coordinator.incrementalUpdateCount == 5,
          "Streaming tokens must apply incrementally without full reload")
    check(coordinator.lastReloadedIndexes == IndexSet(integer: 1_999),
          "Only row 1999 may reload during streaming, got \(coordinator.lastReloadedIndexes)")
    check(markdownRenderedIds.count == 5 && markdownRenderedIds.allSatisfy { $0 == "item-1999" },
          "Each streaming token must parse Markdown once for item-1999, got \(markdownRenderedIds.count)")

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

    let streamIdxDuringDrag = rows.firstIndex(where: { $0.itemId == "item-1999" })!
    let dragHeightBefore = coordinator.tableView(tableView, heightOfRow: streamIdxDuringDrag)
    rows.remove(at: 10)
    let shiftedStreamIdx = rows.firstIndex(where: { $0.itemId == "item-1999" })!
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
    let wrapIdx = rows.firstIndex(where: { $0.itemId == "item-1999" })!
    let normalFontH = coordinator.tableView(tableView, heightOfRow: wrapIdx)
    let largerStyle = TranscriptRenderStyle(isDark: true, accentPreset: .fox, proseFontSize: 18.0, codeFontSize: 15.0, expandThinkingByDefault: false, showCodeLineNumbers: true)
    coordinator.apply(rows: rows, style: largerStyle)
    check(coordinator.tableView(tableView, heightOfRow: wrapIdx) > normalFontH, "Larger font scale must increase wrapped row height")
    coordinator.apply(rows: rows, style: baseStyle)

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
    coordinator.flushPendingHeightRefinements()
    let currentWidth = coordinator.currentContentWidth()
    let targetInterleaveIdx = (100..<1_800).first { idx in
        guard rows[idx].itemType == "assistant_message", rows[idx].text?.contains("```swift") == true else { return false }
        let k = TranscriptRowRenderer.cacheKey(for: coordinator.entries[idx], contentWidth: currentWidth, style: baseStyle, expanded: false)
        return sharedHeightCache.peek(for: k) == nil
    }!
    let targetInterleaveId = rows[targetInterleaveIdx].itemId
    let targetKey = TranscriptRowRenderer.cacheKey(
        for: coordinator.entries[targetInterleaveIdx],
        contentWidth: currentWidth,
        style: baseStyle,
        expanded: false
    )
    _ = coordinator.tableView(tableView, viewFor: column, row: targetInterleaveIdx)
    let exactInterleaveH = sharedHeightCache.peek(for: targetKey)!
    check(coordinator.pendingRefinementCount > 0, "Uncached rich row whose exact height differs from estimate must queue refinement")

    // Remove 3 rows above targetInterleaveIdx BEFORE the deferred main-queue flush runs.
    rows.removeSubrange(0..<3)
    coordinator.apply(rows: rows, style: baseStyle)
    let shiftedTargetIdx = rows.firstIndex(where: { $0.itemId == targetInterleaveId })!
    check(shiftedTargetIdx == targetInterleaveIdx - 3, "Target row index must shift by -3 after removing 3 preceding rows")
    coordinator.flushPendingHeightRefinements()
    tableView.tile()
    let appliedShiftedRowH = tableView.rect(ofRow: shiftedTargetIdx).height - tableView.intercellSpacing.height
    check(abs(appliedShiftedRowH - exactInterleaveH) <= 1.0,
          "Deferred height refinement must remap via itemId to shifted row \(shiftedTargetIdx): got \(appliedShiftedRowH), expected \(exactInterleaveH)")

    // Also verify intercellSpacing is subtracted in viewFor so exact-matching rows schedule 0 redundant refinements.
    coordinator.flushPendingHeightRefinements()
    let checkpointIdx = rows.firstIndex(where: { $0.itemType == "checkpoint" })!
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
    let toolCell = TranscriptToolCellView(identifier: TranscriptRowKind.tool.identifier)
    let fileRow = makeRow(position: 0, id: "tool-wide", type: "file_change", title: "clients/macos/apple/Sources/ZxczMac/Transcript/TranscriptTableView.swift", text: "diff line")
    toolCell.configure(row: fileRow, style: baseStyle, expanded: false, renderCache: sharedRenderCache, onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 900, height: TranscriptLayoutMetrics.toolHeaderHeight)
    toolCell.layoutSubtreeIfNeeded()
    check(toolCell.secondaryLabelFrame.width > 0, "Wide file tool row must show secondary directory label")

    let longFileRow = makeRow(position: 1, id: "tool-narrow", type: "file_change", title: "a/b/c/VeryLongFilenameThatConsumesEntireHeaderWidthSwift.swift", text: "preview that must not overlap")
    toolCell.configure(row: longFileRow, style: baseStyle, expanded: false, renderCache: sharedRenderCache, onToggleExpand: { _ in })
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

    // 13. 60-fps cold + warm 60-frame scroll benchmark across uncached rows of the 2,000-row realistic transcript.
    let reloadsBeforeScroll = coordinator.fullReloadCount
    markdownRenderedIds.removeAll()
    let scrollFrames = 60
    let startY: CGFloat = 6_000
    let stepY: CGFloat = 240
    var coldFrameMs: [Double] = []
    coldFrameMs.reserveCapacity(scrollFrames)
    for frame in 0..<scrollFrames {
        let t0 = CFAbsoluteTimeGetCurrent()
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: startY + CGFloat(frame) * stepY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        tableView.layoutSubtreeIfNeeded()
        coordinator.flushPendingHeightRefinements()
        coldFrameMs.append((CFAbsoluteTimeGetCurrent() - t0) * 1_000.0)
    }
    let coldMarkdownCount = markdownRenderedIds.count
    let sortedCold = coldFrameMs.sorted()
    let coldMedianMs = percentile(sortedCold, 0.50)
    let coldP95Ms = percentile(sortedCold, 0.95)
    let coldAvgMs = coldFrameMs.reduce(0, +) / Double(scrollFrames)
    check(coordinator.fullReloadCount == reloadsBeforeScroll, "Scrolling must never trigger reloadData()")
    check(coldMarkdownCount > 0 && coldMarkdownCount < 100,
          "Cold 60-frame scroll must parse only newly revealed assistant rows, got \(coldMarkdownCount)")
    check(coldMedianMs < 16.67,
          "Cold 2,000-row scroll median frame time must stay within 60 fps (<16.67ms), got \(String(format: "%.2f", coldMedianMs))ms")

    markdownRenderedIds.removeAll()
    var warmFrameMs: [Double] = []
    warmFrameMs.reserveCapacity(scrollFrames)
    for frame in 0..<scrollFrames {
        let t0 = CFAbsoluteTimeGetCurrent()
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: startY + CGFloat(frame) * stepY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        tableView.layoutSubtreeIfNeeded()
        coordinator.flushPendingHeightRefinements()
        warmFrameMs.append((CFAbsoluteTimeGetCurrent() - t0) * 1_000.0)
    }
    let sortedWarm = warmFrameMs.sorted()
    let warmMedianMs = percentile(sortedWarm, 0.50)
    let warmP95Ms = percentile(sortedWarm, 0.95)
    let warmAvgMs = warmFrameMs.reduce(0, +) / Double(scrollFrames)
    check(markdownRenderedIds.isEmpty,
          "Warm re-scroll across cached rows must invoke 0 renderMarkdown calls, got \(markdownRenderedIds.count)")
    check(warmMedianMs < 16.67,
          "Warm 2,000-row scroll median frame time must stay within 60 fps (<16.67ms), got \(String(format: "%.2f", warmMedianMs))ms")
    log(String(
        format: "2,000-row scroll (-O, real FFI Markdown + 400-line tool logs): cold median=%.2fms p95=%.2fms avg=%.2fms (%d parses), warm median=%.2fms p95=%.2fms avg=%.2fms (0 parses)",
        coldMedianMs, coldP95Ms, coldAvgMs, coldMarkdownCount, warmMedianMs, warmP95Ms, warmAvgMs
    ))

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

    log("TranscriptTable checks passed")
}
