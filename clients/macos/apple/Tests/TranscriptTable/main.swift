import AppKit
import Foundation
import SwiftUI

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

private func stubRenderMarkdown(itemId: String, text: String) -> [FfiRenderedBlock] {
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
    if text.contains("```") {
        return [
            .heading(level: 2, spans: [FfiStyledSpan(text: "Summary", bold: true, italic: false, code: false, strikethrough: false, linkUrl: nil)]),
            .paragraph(spans: [
                FfiStyledSpan(text: "Updated ", bold: false, italic: false, code: false, strikethrough: false, linkUrl: nil),
                FfiStyledSpan(text: "TranscriptTableView.swift", bold: false, italic: false, code: true, strikethrough: false, linkUrl: nil),
            ]),
            .quote(spans: [FfiStyledSpan(text: "Keep the main thread free.", bold: false, italic: true, code: false, strikethrough: false, linkUrl: nil)]),
            .listItem(orderedIndex: 1, spans: [FfiStyledSpan(text: "Cache heights.", bold: false, italic: false, code: false, strikethrough: false, linkUrl: nil)]),
            .codeBlock(language: "swift", code: "let x = 42\nprint(x)\n// comment"),
            .thematicBreak,
        ]
    }
    return [.paragraph(spans: [FfiStyledSpan(text: text, bold: false, italic: false, code: false, strikethrough: false, linkUrl: nil)])]
}

MainActor.assumeIsolated {
    _ = NSApplication.shared

    let baseStyle = TranscriptRenderStyle(
        isDark: true, accentPreset: .fox, proseFontSize: 13.5, codeFontSize: 12.0,
        expandThinkingByDefault: false, showCodeLineNumbers: true
    )

    // 1. O(1) doubly-linked LRU height cache: incremental eviction + zero leaked bookkeeping on repeated invalidation.
    let smallCache = TranscriptHeightCache(maxEntries: 64)
    for i in 0..<100 {
        let k = TranscriptHeightCacheKey(itemId: "k-\(i)", contentHash: UInt64(i), width: 780, fontScale: baseStyle.fontScale, expanded: false)
        smallCache.store(CGFloat(40 + i), for: k)
    }
    precondition(smallCache.count == 64 && smallCache.linkedNodeCount == 64)
    let newestKey = TranscriptHeightCacheKey(itemId: "k-99", contentHash: 99, width: 780, fontScale: baseStyle.fontScale, expanded: false)
    precondition(smallCache.height(for: newestKey) == 139)
    smallCache.invalidate(itemId: "k-99")
    precondition(smallCache.peek(for: newestKey) == nil && smallCache.count == 63 && smallCache.linkedNodeCount == 63)

    let streamCache = TranscriptHeightCache(maxEntries: 128)
    for step in 0..<5_000 {
        streamCache.invalidate(itemId: "stream-item")
        let key = TranscriptHeightCacheKey(itemId: "stream-item", contentHash: UInt64(step % 3), width: 780, fontScale: baseStyle.fontScale, expanded: false)
        streamCache.store(CGFloat(50 + (step % 10)), for: key)
    }
    precondition(streamCache.count == 1 && streamCache.linkedNodeCount == 1)

    // 1b. Render cache deduplicates streaming revisions and cleans up streaming metadata on row eviction.
    let streamRenderCache = TranscriptRenderCache(maxRows: 64, maxCodeBlocks: 64)
    for i in 0..<40 {
        let r = makeRow(position: UInt64(i), id: "static-\(i)", type: "assistant_message", text: "Static row \(i)")
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: TranscriptRowEntry(row: r), style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: streamRenderCache)
    }
    for token in 0..<200 {
        let r = makeRow(position: 99, id: "streaming-msg", type: "assistant_message", streaming: true, text: "```stream:let v = \(token)\nprint(\(token))")
        let entry = TranscriptRowEntry(row: r)
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: entry, style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: streamRenderCache)
        _ = streamRenderCache.highlightedCode("let v = \(token)\nprint(\(token))", language: "swift", fontSize: 12, style: baseStyle)
    }
    precondition(streamRenderCache.rowCount == 41, "Streaming must occupy 1 render-cache slot, got \(streamRenderCache.rowCount)")
    precondition(streamRenderCache.codeCount == 1, "Streaming must drop dead code snapshots, got \(streamRenderCache.codeCount)")

    // Evicting >maxRows distinct streaming itemIds must also bound streamingMetadataCount.
    for i in 0..<100 {
        let r = makeRow(position: UInt64(i), id: "abandoned-stream-\(i)", type: "assistant_message", streaming: true, text: "```stream:let z = \(i)")
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: TranscriptRowEntry(row: r), style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: streamRenderCache)
    }
    precondition(streamRenderCache.streamingMetadataCount <= 64, "Evicted streaming rows must not leak metadata, got \(streamRenderCache.streamingMetadataCount)")

    // 2. Build a 2,000-row conversation exercising every row kind.
    var rows: [FfiTranscriptRow] = []
    rows.reserveCapacity(2_000)
    for idx in 0..<2_000 {
        let pos = UInt64(idx), id = "item-\(idx)"
        switch idx % 10 {
        case 0: rows.append(makeRow(position: pos, id: id, type: "user_message", text: "Prompt \(idx): Please inspect table performance."))
        case 1: rows.append(makeRow(position: pos, id: id, type: "reasoning", text: "Reasoning for row \(idx) with details."))
        case 2, 3, 4: rows.append(makeRow(position: pos, id: id, type: "command_execution", title: "cargo test --workspace", text: "running 42 tests\nok. 42 passed"))
        case 5, 6: rows.append(makeRow(position: pos, id: id, type: "file_change", title: "clients/macos/apple/Sources/ZxczMac/Transcript/TranscriptTableView.swift", text: "+func apply()\n-struct LazyVStack"))
        case 7: rows.append(makeRow(position: pos, id: id, type: "subagent", title: "Researcher", text: "Audited layout constants"))
        case 8: rows.append(makeRow(position: pos, id: id, type: idx == 8 ? "error" : "checkpoint", title: idx == 8 ? "Build failed" : "Turn \(idx)", text: idx == 8 ? "exit status 1" : nil))
        default:
            let body = idx == 9 ? "## Rich\n```swift\nlet x = 42\n```" : "Assistant response \(idx) with enough words to wrap across multiple lines when narrow."
            rows.append(makeRow(position: pos, id: id, type: idx == 19 ? "proposed_plan" : "assistant_message", streaming: idx == 1999, text: body))
        }
    }

    let scrollView = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    scrollView.hasVerticalScroller = true; scrollView.automaticallyAdjustsContentInsets = false
    scrollView.contentInsets = NSEdgeInsets(top: TranscriptLayoutMetrics.topContentInset, left: 0, bottom: TranscriptLayoutMetrics.bottomContentInset, right: 0)

    let tableView = NSTableView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    tableView.headerView = nil; tableView.usesAutomaticRowHeights = false; tableView.rowSizeStyle = .custom
    tableView.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); column.width = 960
    tableView.addTableColumn(column)
    scrollView.documentView = tableView

    let sharedHeightCache = TranscriptHeightCache()
    let sharedRenderCache = TranscriptRenderCache()
    var markdownRenderedIds: [String] = []
    let coordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: { id, text in markdownRenderedIds.append(id); return stubRenderMarkdown(itemId: id, text: text) },
        heightCache: sharedHeightCache,
        renderCache: sharedRenderCache
    )
    coordinator.attach(tableView: tableView, scrollView: scrollView)
    coordinator.apply(rows: rows, style: baseStyle)
    tableView.tile(); scrollView.layoutSubtreeIfNeeded(); tableView.layoutSubtreeIfNeeded()

    precondition(tableView.numberOfRows == 2_000 && coordinator.fullReloadCount == 1 && coordinator.tailFollow.isPinnedToBottom)
    precondition(markdownRenderedIds.count <= 10, "Offscreen rows must not synchronously parse Markdown on initial load, got \(markdownRenderedIds.count)")

    // 3. Reopening the same thread on a new coordinator reuses persistent caches with 0 FFI parses.
    var revisitMarkdownCalls = 0
    let revisitCoordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: { id, text in revisitMarkdownCalls += 1; return stubRenderMarkdown(itemId: id, text: text) },
        heightCache: sharedHeightCache,
        renderCache: sharedRenderCache
    )
    let revisitScroll = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    let revisitTable = NSTableView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    revisitTable.usesAutomaticRowHeights = false; revisitTable.rowSizeStyle = .custom
    let revisitCol = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn")); revisitCol.width = 960
    revisitTable.addTableColumn(revisitCol); revisitScroll.documentView = revisitTable
    revisitCoordinator.attach(tableView: revisitTable, scrollView: revisitScroll)
    let revisitHitsBefore = sharedHeightCache.hits
    revisitCoordinator.apply(rows: rows, style: baseStyle)
    precondition(sharedHeightCache.hits > revisitHitsBefore && revisitMarkdownCalls == 0)

    // 4. Streaming updates reload ONLY row 1999 with 1 renderMarkdown call per token.
    markdownRenderedIds.removeAll()
    for step in 1...5 {
        rows[1_999] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: String(repeating: "Streaming token \(step) with wrapping content. ", count: step * 3))
        coordinator.apply(rows: rows, style: baseStyle)
    }
    precondition(coordinator.fullReloadCount == 1 && coordinator.incrementalUpdateCount == 5)
    precondition(coordinator.lastReloadedIndexes == IndexSet(integer: 1_999))
    precondition(markdownRenderedIds.count == 5 && markdownRenderedIds.allSatisfy { $0 == "item-1999" })

    // 5. Sticky thinking expansion stays expanded after streaming finishes, collapses on toggle.
    let thinkPos = UInt64(rows.count)
    rows.append(makeRow(position: thinkPos, id: "sticky-think", type: "reasoning", streaming: true, text: "Line 1\nLine 2"))
    coordinator.apply(rows: rows, style: baseStyle)
    let thinkIdx = rows.count - 1
    precondition(coordinator.isExpanded(for: rows[thinkIdx]))
    let streamingThinkH = coordinator.tableView(tableView, heightOfRow: thinkIdx)
    rows[thinkIdx] = makeRow(position: thinkPos, id: "sticky-think", type: "reasoning", streaming: false, text: "Line 1\nLine 2")
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(coordinator.isExpanded(for: rows[thinkIdx]) && coordinator.tableView(tableView, heightOfRow: thinkIdx) == streamingThinkH)
    coordinator.toggleExpanded(itemId: "sticky-think")
    precondition(!coordinator.isExpanded(for: rows[thinkIdx]))

    // 6. Viewport height shrink (e.g. approval banner / composer growth / terminal drawer) keeps tail-follow pinned at bottom.
    coordinator.scrollToBottom(animated: false)
    precondition(coordinator.tailFollow.isPinnedToBottom)
    scrollView.frame = NSRect(x: 0, y: 0, width: 960, height: 400)
    scrollView.layoutSubtreeIfNeeded()
    let expectedBottom = tableView.frame.height + scrollView.contentInsets.bottom
    precondition(coordinator.tailFollow.isPinnedToBottom, "Shrinking viewport height while pinned must stay pinned")
    precondition(abs(scrollView.contentView.bounds.maxY - expectedBottom) <= 2,
                 "Shrinking viewport must keep newest row anchored at bottom: maxY=\(scrollView.contentView.bounds.maxY) expected=\(expectedBottom)")
    scrollView.frame = NSRect(x: 0, y: 0, width: 960, height: 640)
    scrollView.layoutSubtreeIfNeeded()

    // 7. Live resize reflows visible rows without polluting persistent heightCache, and apply() updates streaming rows accurately during drag.
    let widthCountBefore = coordinator.widthChangeCount
    let liveReflowBefore = coordinator.liveReflowCount
    let cacheCountBeforeDrag = sharedHeightCache.count
    scrollView.simulateInLiveResize = true
    for w in [720, 620, 520, 420] {
        scrollView.frame = NSRect(x: 0, y: 0, width: CGFloat(w), height: 640)
        scrollView.layoutSubtreeIfNeeded()
    }
    precondition(coordinator.liveReflowCount > liveReflowBefore && coordinator.widthChangeCount == widthCountBefore)
    precondition(sharedHeightCache.count == cacheCountBeforeDrag, "Live resize must not pollute persistent heightCache")

    // Streaming growth + middle removal during live resize must update heights immediately without index shift.
    let streamIdxDuringDrag = rows.firstIndex(where: { $0.itemId == "item-1999" })!
    let dragHeightBefore = coordinator.tableView(tableView, heightOfRow: streamIdxDuringDrag)
    rows.remove(at: 10)
    let shiftedStreamIdx = rows.firstIndex(where: { $0.itemId == "item-1999" })!
    rows[shiftedStreamIdx] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: String(repeating: "Much longer streaming reply during drag. ", count: 25))
    coordinator.apply(rows: rows, style: baseStyle)
    let dragHeightAfter = coordinator.tableView(tableView, heightOfRow: shiftedStreamIdx)
    precondition(dragHeightAfter > dragHeightBefore, "Streaming row height must grow during live resize, before=\(dragHeightBefore) after=\(dragHeightAfter)")

    scrollView.simulateInLiveResize = false
    scrollView.viewDidEndLiveResize()
    precondition(coordinator.widthChangeCount == widthCountBefore + 1)
    scrollView.frame = NSRect(x: 0, y: 0, width: 960, height: 640)
    tableView.frame = NSRect(x: 0, y: 0, width: 960, height: tableView.frame.height)
    column.width = 960
    coordinator.handleWidthChange(960)

    // 8. Font scale + width cache invalidation.
    let wrapIdx = rows.firstIndex(where: { $0.itemId == "item-1999" })!
    let wideH = coordinator.tableView(tableView, heightOfRow: wrapIdx)
    let largerStyle = TranscriptRenderStyle(isDark: true, accentPreset: .fox, proseFontSize: 18.0, codeFontSize: 15.0, expandThinkingByDefault: false, showCodeLineNumbers: true)
    coordinator.apply(rows: rows, style: largerStyle)
    precondition(coordinator.tableView(tableView, heightOfRow: wrapIdx) > wideH)
    coordinator.apply(rows: rows, style: baseStyle)

    // 9. Tail-follow unpin + handleScrollToLatestRequest re-pin.
    coordinator.scrollToBottom(animated: false)
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 120))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    precondition(!coordinator.tailFollow.isPinnedToBottom)
    coordinator.handleScrollToLatestRequest(1)
    precondition(coordinator.tailFollow.isPinnedToBottom, "handleScrollToLatestRequest must re-pin tail-follow")

    // 10. CRLF line counting & non-wrapping tab+CJK layout + scroll-offset reset on cell reuse.
    precondition(TranscriptRowRenderer.lineCount(of: "a\r\nb\r\nc") == 3, "CRLF must count as 3 lines")

    let crlfRow = makeRow(position: 0, id: "crlf-code", type: "assistant_message", text: "```crlf")
    let crlfEntry = TranscriptRowEntry(row: crlfRow)
    let crlfH = TranscriptRowRenderer.measureHeight(for: crlfEntry, contentWidth: 380, style: baseStyle, expanded: false, renderMarkdown: stubRenderMarkdown, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    let expectedCrlfCardH = TranscriptLayoutMetrics.codeCardHeight(lineCount: 3, codeFontSize: 12.0)
    precondition(crlfH >= expectedCrlfCardH, "CRLF code card height must fit all 3 lines")

    let tabCjkRow = makeRow(position: 1, id: "tab-cjk-code", type: "assistant_message", text: "```tabcjk")
    let tabCjkEntry = TranscriptRowEntry(row: tabCjkRow)
    let codeCell = TranscriptAssistantCellView(identifier: TranscriptRowKind.assistant.identifier)
    let codeCellH = TranscriptRowRenderer.measureHeight(for: tabCjkEntry, contentWidth: 380, style: baseStyle, expanded: false, renderMarkdown: stubRenderMarkdown, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    codeCell.configure(entry: tabCjkEntry, style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: TranscriptRenderCache())
    codeCell.frame = NSRect(x: 0, y: 0, width: 436, height: codeCellH)
    codeCell.layoutSubtreeIfNeeded()
    let codeCard = codeCell.segmentViews.compactMap { $0 as? TranscriptCodeCardView }.first!
    codeCard.codeView.layoutManager?.ensureLayout(for: codeCard.codeView.textContainer!)
    let usedRect = codeCard.codeView.layoutManager!.usedRect(for: codeCard.codeView.textContainer!)
    precondition(usedRect.height <= CGFloat(3) * TranscriptLayoutMetrics.codeLineHeight(fontSize: 12.0) + 2)
    precondition(codeCard.documentFrame.width >= usedRect.width)

    // Scroll code card horizontally, then recycle cell for a different row -> scroll origin must reset to zero.
    codeCard.scrollContent(to: NSPoint(x: 80, y: 0))
    precondition(codeCard.scrollOrigin.x > 0)
    codeCell.configure(entry: crlfEntry, style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: TranscriptRenderCache())
    precondition(codeCard.scrollOrigin == .zero, "Recycled code card must reset horizontal scroll offset")

    // 11. Tool cell wide-to-narrow reuse, CRLF drawer height, tab+CJK non-wrapping, and drawer scroll reset.
    let toolCell = TranscriptToolCellView(identifier: TranscriptRowKind.tool.identifier)
    let fileRow = makeRow(position: 0, id: "tool-wide", type: "file_change", title: "clients/macos/apple/Sources/ZxczMac/Transcript/TranscriptTableView.swift", text: "diff line")
    toolCell.configure(row: fileRow, style: baseStyle, expanded: false, renderCache: sharedRenderCache, onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 900, height: TranscriptLayoutMetrics.toolHeaderHeight)
    toolCell.layoutSubtreeIfNeeded()
    precondition(toolCell.secondaryLabelFrame.width > 0)

    let longFileRow = makeRow(position: 1, id: "tool-narrow", type: "file_change", title: "a/b/c/VeryLongFilenameThatConsumesEntireHeaderWidthSwift.swift", text: "preview that must not overlap")
    toolCell.configure(row: longFileRow, style: baseStyle, expanded: false, renderCache: sharedRenderCache, onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 280, height: TranscriptLayoutMetrics.toolHeaderHeight)
    toolCell.layoutSubtreeIfNeeded()
    precondition(!toolCell.primaryLabelFrame.intersects(toolCell.secondaryLabelFrame) && !toolCell.primaryLabelFrame.intersects(toolCell.previewLabelFrame))

    let crlfToolRow = makeRow(position: 2, id: "tool-crlf", type: "command_execution", title: "make", text: "\t\t\techo\t中文测试\r\nline2\r\n// TOOL_LAST_LINE")
    let crlfToolH = TranscriptRowRenderer.measureHeight(for: TranscriptRowEntry(row: crlfToolRow), contentWidth: 360, style: baseStyle, expanded: true, renderMarkdown: stubRenderMarkdown, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    precondition(crlfToolH >= TranscriptLayoutMetrics.toolHeaderHeight + TranscriptLayoutMetrics.toolDrawerGap + TranscriptLayoutMetrics.toolDrawerHeight(lineCount: 3, codeFontSize: 12.0))
    toolCell.configure(row: crlfToolRow, style: baseStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 416, height: crlfToolH)
    toolCell.layoutSubtreeIfNeeded()
    toolCell.drawerTextView.layoutManager?.ensureLayout(for: toolCell.drawerTextView.textContainer!)
    let drawerUsed = toolCell.drawerTextView.layoutManager!.usedRect(for: toolCell.drawerTextView.textContainer!)
    precondition(drawerUsed.height <= CGFloat(3) * TranscriptLayoutMetrics.codeLineHeight(fontSize: 11.5) + 2)
    precondition(toolCell.drawerTextView.frame.width >= drawerUsed.width)

    let longDrawerRow = makeRow(position: 3, id: "tool-long-a", type: "command_execution", title: "seq", text: (1...40).map { "output line \($0)" }.joined(separator: "\n"))
    let longDrawerRowB = makeRow(position: 4, id: "tool-long-b", type: "command_execution", title: "seq", text: (1...40).map { "other line \($0)" }.joined(separator: "\n"))
    let longDrawerH = TranscriptRowRenderer.measureHeight(for: TranscriptRowEntry(row: longDrawerRow), contentWidth: 400, style: baseStyle, expanded: true, renderMarkdown: stubRenderMarkdown, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    toolCell.configure(row: longDrawerRow, style: baseStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 456, height: longDrawerH)
    toolCell.layoutSubtreeIfNeeded()
    toolCell.scrollDrawer(to: NSPoint(x: 0, y: 60))
    precondition(toolCell.drawerScrollOrigin.y > 0)
    toolCell.configure(row: longDrawerRowB, style: baseStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    precondition(toolCell.drawerScrollOrigin == .zero, "Recycled tool drawer must reset vertical scroll offset")

    // 12. Deterministic cold + warm 60-frame scroll check across uncached rows of the 2,000-row transcript.
    let reloadsBeforeScroll = coordinator.fullReloadCount
    markdownRenderedIds.removeAll()
    let scrollFrames = 60
    let startY: CGFloat = 10_000
    let stepY: CGFloat = 240
    let coldStart = CFAbsoluteTimeGetCurrent()
    for frame in 0..<scrollFrames {
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: startY + CGFloat(frame) * stepY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        tableView.layoutSubtreeIfNeeded()
        coordinator.flushPendingHeightRefinements()
    }
    let coldAvgMs = (CFAbsoluteTimeGetCurrent() - coldStart) * 1_000.0 / Double(scrollFrames)
    let coldMarkdownCount = markdownRenderedIds.count
    precondition(coordinator.fullReloadCount == reloadsBeforeScroll, "Scrolling must never trigger reloadData()")
    precondition(coldMarkdownCount < 100, "Scrolling 60 frames must only parse newly revealed assistant rows, got \(coldMarkdownCount)")

    markdownRenderedIds.removeAll()
    let warmStart = CFAbsoluteTimeGetCurrent()
    for frame in 0..<scrollFrames {
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: startY + CGFloat(frame) * stepY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        tableView.layoutSubtreeIfNeeded()
        coordinator.flushPendingHeightRefinements()
    }
    let warmAvgMs = (CFAbsoluteTimeGetCurrent() - warmStart) * 1_000.0 / Double(scrollFrames)
    precondition(markdownRenderedIds.isEmpty, "Warm re-scroll across cached rows must invoke 0 renderMarkdown calls, got \(markdownRenderedIds.count)")
    print(String(format: "2,000-row scroll (-O): cold=%.2f ms/frame (%d parses), warm=%.2f ms/frame (0 parses)", coldAvgMs, coldMarkdownCount, warmAvgMs))

    // 13. Disjoint thread switch resets tail-follow and clears expandedOverrides & stickyExpandedThinkingIds.
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 120))
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    precondition(!coordinator.tailFollow.isPinnedToBottom)
    let reloadsBeforeSwitch = coordinator.fullReloadCount
    let otherThread = [
        makeRow(position: 0, id: "other-0", type: "user_message", text: "New thread prompt"),
        makeRow(position: 1, id: "other-1", type: "reasoning", streaming: false, text: "New thread reasoning"),
    ]
    coordinator.apply(rows: otherThread, style: baseStyle)
    precondition(tableView.numberOfRows == 2 && coordinator.fullReloadCount == reloadsBeforeSwitch + 1)
    precondition(coordinator.tailFollow.isPinnedToBottom, "Disjoint thread switch must reset tail-follow to pinned")
    precondition(!coordinator.isExpanded(for: otherThread[1]), "Disjoint thread switch must start with clean expanded state")

    print("TranscriptTable checks passed")
}
