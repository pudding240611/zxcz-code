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

    // 1. O(1) doubly-linked LRU height cache: incremental eviction, zero leaked bookkeeping on repeated invalidation.
    let smallCache = TranscriptHeightCache(maxEntries: 64)
    for i in 0..<100 {
        let k = TranscriptHeightCacheKey(itemId: "k-\(i)", contentHash: UInt64(i), width: 780, fontScale: baseStyle.fontScale, expanded: false)
        smallCache.store(CGFloat(40 + i), for: k)
    }
    precondition(smallCache.count == 64 && smallCache.linkedNodeCount == 64, "Bounded cache must evict incrementally, got \(smallCache.count)")
    let newestKey = TranscriptHeightCacheKey(itemId: "k-99", contentHash: 99, width: 780, fontScale: baseStyle.fontScale, expanded: false)
    precondition(smallCache.height(for: newestKey) == 139, "Newest entry must remain cached after incremental eviction")
    smallCache.invalidate(itemId: "k-99")
    precondition(smallCache.peek(for: newestKey) == nil && smallCache.count == 63 && smallCache.linkedNodeCount == 63)

    // Repeated invalidation + re-store below capacity must never grow bookkeeping or evict live key early.
    let streamCache = TranscriptHeightCache(maxEntries: 128)
    for step in 0..<5_000 {
        streamCache.invalidate(itemId: "stream-item")
        let key = TranscriptHeightCacheKey(itemId: "stream-item", contentHash: UInt64(step % 3), width: 780, fontScale: baseStyle.fontScale, expanded: false)
        streamCache.store(CGFloat(50 + (step % 10)), for: key)
    }
    precondition(streamCache.count == 1 && streamCache.linkedNodeCount == 1,
                 "Repeated invalidation below capacity must keep 1 node, got count=\(streamCache.count) linked=\(streamCache.linkedNodeCount)")

    // 1b. Render cache replaces streaming item's prior snapshot instead of evicting other on-screen rows.
    let streamRenderCache = TranscriptRenderCache(maxRows: 64, maxCodeBlocks: 64)
    for i in 0..<40 {
        let r = makeRow(position: UInt64(i), id: "static-\(i)", type: "assistant_message", text: "Static row \(i)")
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: TranscriptRowEntry(row: r), style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: streamRenderCache)
    }
    for token in 0..<200 {
        let r = makeRow(position: 99, id: "streaming-msg", type: "assistant_message", streaming: true, text: "```stream:let v = \(token)\nprint(\(token))")
        _ = TranscriptRowRenderer.buildAssistantSegments(entry: TranscriptRowEntry(row: r), style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: streamRenderCache)
    }
    precondition(streamRenderCache.rowCount == 41, "Streaming must occupy 1 render-cache slot, got \(streamRenderCache.rowCount)")
    precondition(streamRenderCache.codeCount == 1, "Streaming must drop dead code snapshots, got \(streamRenderCache.codeCount)")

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
    let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn"))
    column.width = 960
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
    scrollView.onLiveWidthChange = { [weak coordinator] in coordinator?.handleLiveWidthChange($0) }
    scrollView.onWidthChange = { [weak coordinator] in coordinator?.handleWidthChange($0) }

    let loadStart = CFAbsoluteTimeGetCurrent()
    coordinator.apply(rows: rows, style: baseStyle)
    tableView.tile()
    scrollView.layoutSubtreeIfNeeded()
    tableView.layoutSubtreeIfNeeded()
    let loadElapsed = CFAbsoluteTimeGetCurrent() - loadStart

    precondition(tableView.numberOfRows == 2_000, "Expected 2,000 rows in NSTableView")
    precondition(coordinator.fullReloadCount == 1)
    precondition(coordinator.tailFollow.isPinnedToBottom)
    precondition(markdownRenderedIds.count <= 10, "Offscreen rows must not synchronously parse Markdown on initial load, got \(markdownRenderedIds.count)")
    precondition(loadElapsed < 1.0, "2,000-row initial load should stay fast, took \(loadElapsed)s")

    // 3. Reopening the same thread on a new coordinator (simulating .id(visit)) reuses the shared height/render cache.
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
    precondition(sharedHeightCache.hits > revisitHitsBefore, "Thread revisit must hit persistent height cache")
    precondition(revisitMarkdownCalls == 0, "Thread revisit must not re-parse already cached tail rows, got \(revisitMarkdownCalls)")

    // 4. Streaming updates on row 1999 reload ONLY row 1999 and parse Markdown at most ONCE per token.
    markdownRenderedIds.removeAll()
    for step in 1...5 {
        rows[1_999] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: String(repeating: "Streaming token \(step) with wrapping content. ", count: step * 3))
        coordinator.apply(rows: rows, style: baseStyle)
    }
    precondition(coordinator.fullReloadCount == 1, "Streaming must not trigger full reloadData()")
    precondition(coordinator.incrementalUpdateCount == 5)
    precondition(coordinator.lastReloadedIndexes == IndexSet(integer: 1_999))
    precondition(markdownRenderedIds.count == 5 && markdownRenderedIds.allSatisfy { $0 == "item-1999" },
                 "Expected exactly 1 renderMarkdown call per streaming token for item-1999, got \(markdownRenderedIds.count)")
    precondition(coordinator.tailFollow.isPinnedToBottom)

    // 5. Sticky thinking expansion: reasoning row stays expanded after streaming ends, then collapses on toggle.
    let thinkRowPos = UInt64(rows.count)
    rows.append(makeRow(position: thinkRowPos, id: "sticky-think", type: "reasoning", streaming: true, text: "Step-by-step analysis line 1\nStep-by-step analysis line 2"))
    coordinator.apply(rows: rows, style: baseStyle)
    let thinkIdx = rows.count - 1
    precondition(coordinator.isExpanded(for: rows[thinkIdx]), "Streaming thinking row should expand")
    let streamingThinkH = coordinator.tableView(tableView, heightOfRow: thinkIdx)
    rows[thinkIdx] = makeRow(position: thinkRowPos, id: "sticky-think", type: "reasoning", streaming: false, text: "Step-by-step analysis line 1\nStep-by-step analysis line 2")
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(coordinator.isExpanded(for: rows[thinkIdx]), "Thinking row must stay expanded when streaming finishes")
    precondition(coordinator.tableView(tableView, heightOfRow: thinkIdx) == streamingThinkH, "Finishing thinking stream must not jump height")
    coordinator.toggleExpanded(itemId: "sticky-think")
    precondition(!coordinator.isExpanded(for: rows[thinkIdx]), "Explicit toggle must collapse thinking row")

    // 6. Middle removal + surviving row update exercises general CollectionDifference path.
    let countBeforeRemove = rows.count
    rows.remove(at: 10)
    rows[10] = makeRow(position: 11, id: "item-11", type: "reasoning", text: "Updated reasoning after middle removal.")
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(tableView.numberOfRows == countBeforeRemove - 1 && coordinator.fullReloadCount == 1)
    precondition(coordinator.lastRemovedIndexes == IndexSet(integer: 10) && coordinator.lastReloadedIndexes == IndexSet(integer: 10))

    // 7. Live resize reflows visible rows without polluting persistent heightCache, then commits once on end.
    let widthCountBefore = coordinator.widthChangeCount
    let liveReflowBefore = coordinator.liveReflowCount
    let cacheCountBeforeDrag = sharedHeightCache.count
    scrollView.simulateInLiveResize = true
    for w in [720, 620, 520, 420] {
        scrollView.frame = NSRect(x: 0, y: 0, width: CGFloat(w), height: 640)
        scrollView.layoutSubtreeIfNeeded()
    }
    precondition(coordinator.liveReflowCount > liveReflowBefore, "Live resize must reflow visible rows during drag")
    precondition(coordinator.widthChangeCount == widthCountBefore, "Live resize must defer full-table width commit")
    precondition(sharedHeightCache.count == cacheCountBeforeDrag, "Live resize must not pollute persistent heightCache with drag widths")
    scrollView.simulateInLiveResize = false
    scrollView.viewDidEndLiveResize()
    precondition(coordinator.widthChangeCount == widthCountBefore + 1, "viewDidEndLiveResize must trigger one full width commit")

    // Restore wide frame.
    scrollView.frame = NSRect(x: 0, y: 0, width: 960, height: 640)
    tableView.frame = NSRect(x: 0, y: 0, width: 960, height: tableView.frame.height)
    column.width = 960
    coordinator.handleWidthChange(960)

    // 8. Font scale + width height cache invalidation on a tail row.
    let wrapIdx = rows.firstIndex(where: { $0.itemId == "item-1999" })!
    let wideH = coordinator.tableView(tableView, heightOfRow: wrapIdx)
    let largerStyle = TranscriptRenderStyle(isDark: true, accentPreset: .fox, proseFontSize: 18.0, codeFontSize: 15.0, expandThinkingByDefault: false, showCodeLineNumbers: true)
    coordinator.apply(rows: rows, style: largerStyle)
    precondition(coordinator.tableView(tableView, heightOfRow: wrapIdx) > wideH, "Larger font scale must grow cached height")
    coordinator.apply(rows: rows, style: baseStyle)

    scrollView.frame = NSRect(x: 0, y: 0, width: 340, height: 640)
    tableView.frame = NSRect(x: 0, y: 0, width: 340, height: tableView.frame.height)
    column.width = 340
    coordinator.handleWidthChange(340)
    precondition(coordinator.tableView(tableView, heightOfRow: wrapIdx) > wideH, "Narrower width must wrap taller")
    scrollView.frame = NSRect(x: 0, y: 0, width: 960, height: 640)
    tableView.frame = NSRect(x: 0, y: 0, width: 960, height: tableView.frame.height)
    column.width = 960
    coordinator.handleWidthChange(960)

    // 9. Tail-follow unpins on scroll up, stays stable while streaming, re-pins on Jump to Latest.
    coordinator.scrollToBottom(animated: false)
    precondition(coordinator.tailFollow.isPinnedToBottom && scrollView.contentView.bounds.origin.y > 500)
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 120))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    precondition(!coordinator.tailFollow.isPinnedToBottom)
    rows[wrapIdx] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: "More tokens while unpinned.")
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(!coordinator.tailFollow.isPinnedToBottom && abs(scrollView.contentView.bounds.origin.y - 120) < 2)
    coordinator.scrollToBottom(animated: false)
    precondition(coordinator.tailFollow.isPinnedToBottom && scrollView.contentView.bounds.origin.y > 500)

    // 10. Tab-indented + full-width CJK code blocks must never wrap or clip the last line.
    let tabCjkRow = makeRow(position: 0, id: "tab-cjk-code", type: "assistant_message", text: "```tabcjk")
    let tabCjkEntry = TranscriptRowEntry(row: tabCjkRow, contentHash: TranscriptRowDiff.contentHash(for: tabCjkRow))
    let codeCell = TranscriptAssistantCellView(identifier: TranscriptRowKind.assistant.identifier)
    let codeCellH = TranscriptRowRenderer.measureHeight(for: tabCjkEntry, contentWidth: 380, style: baseStyle, expanded: false, renderMarkdown: stubRenderMarkdown, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    codeCell.configure(entry: tabCjkEntry, style: baseStyle, renderMarkdown: stubRenderMarkdown, renderCache: TranscriptRenderCache())
    codeCell.frame = NSRect(x: 0, y: 0, width: 436, height: codeCellH)
    codeCell.layoutSubtreeIfNeeded()
    let codeCard = codeCell.segmentViews.compactMap { $0 as? TranscriptCodeCardView }.first!
    codeCard.codeView.layoutManager?.ensureLayout(for: codeCard.codeView.textContainer!)
    let usedRect = codeCard.codeView.layoutManager!.usedRect(for: codeCard.codeView.textContainer!)
    let expectedCodeH = CGFloat(3) * TranscriptLayoutMetrics.codeLineHeight(fontSize: 12.0)
    precondition(usedRect.height <= expectedCodeH + 2 && usedRect.height <= codeCard.codeView.frame.height + 2,
                 "Tab/CJK code lines wrapped or clipped: used=\(usedRect.height) expected=\(expectedCodeH) frame=\(codeCard.codeView.frame.height)")
    precondition(codeCard.documentFrame.width >= usedRect.width, "Code card scroll document must accommodate full tab/CJK width")

    // 11. Wide-to-narrow reuse on TranscriptToolCellView clears secondary & preview frames (zero overlap).
    let toolCell = TranscriptToolCellView(identifier: TranscriptRowKind.tool.identifier)
    let fileRow = makeRow(position: 0, id: "tool-wide", type: "file_change", title: "clients/macos/apple/Sources/ZxczMac/Transcript/TranscriptTableView.swift", text: "diff line")
    toolCell.configure(row: fileRow, style: baseStyle, expanded: false, renderCache: sharedRenderCache, onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 900, height: TranscriptLayoutMetrics.toolHeaderHeight)
    toolCell.layoutSubtreeIfNeeded()
    precondition(toolCell.secondaryLabelFrame.width > 0, "Expected visible directory label at wide width")

    let longFileRow = makeRow(position: 1, id: "tool-narrow", type: "file_change", title: "a/b/c/VeryLongFilenameThatConsumesEntireHeaderWidthSwift.swift", text: "preview that must not overlap")
    toolCell.configure(row: longFileRow, style: baseStyle, expanded: false, renderCache: sharedRenderCache, onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 280, height: TranscriptLayoutMetrics.toolHeaderHeight)
    toolCell.layoutSubtreeIfNeeded()
    precondition(!toolCell.primaryLabelFrame.intersects(toolCell.secondaryLabelFrame), "Secondary label must not overlap primary label on narrow reuse")
    precondition(!toolCell.primaryLabelFrame.intersects(toolCell.previewLabelFrame), "Preview label must not overlap primary label on narrow reuse")

    // 12. Expanded tool drawer with tabs + CJK does not wrap or clip last line.
    let tabToolRow = makeRow(position: 2, id: "tool-tab-cjk", type: "command_execution", title: "make", text: "\t\t\techo\t中文测试宽字符对齐\n// TOOL_LAST_LINE")
    let tabToolEntry = TranscriptRowEntry(row: tabToolRow, contentHash: TranscriptRowDiff.contentHash(for: tabToolRow))
    let tabToolH = TranscriptRowRenderer.measureHeight(for: tabToolEntry, contentWidth: 360, style: baseStyle, expanded: true, renderMarkdown: stubRenderMarkdown, heightCache: TranscriptHeightCache(), renderCache: TranscriptRenderCache())
    toolCell.configure(row: tabToolRow, style: baseStyle, expanded: true, renderCache: TranscriptRenderCache(), onToggleExpand: { _ in })
    toolCell.frame = NSRect(x: 0, y: 0, width: 416, height: tabToolH)
    toolCell.layoutSubtreeIfNeeded()
    toolCell.drawerTextView.layoutManager?.ensureLayout(for: toolCell.drawerTextView.textContainer!)
    let drawerUsed = toolCell.drawerTextView.layoutManager!.usedRect(for: toolCell.drawerTextView.textContainer!)
    let expectedDrawerH = CGFloat(2) * TranscriptLayoutMetrics.codeLineHeight(fontSize: 11.5)
    precondition(drawerUsed.height <= expectedDrawerH + 2 && drawerUsed.height <= toolCell.drawerTextView.frame.height + 2,
                 "Expanded tool drawer wrapped/clipped tab+CJK lines: used=\(drawerUsed.height) expected=\(expectedDrawerH)")
    precondition(toolCell.drawerTextView.frame.width >= drawerUsed.width, "Tool drawer must accommodate full tab+CJK width")

    // 13. Successive-frame scroll benchmark across uncached middle rows of the 2,000-row transcript.
    let docHeight = tableView.frame.height
    let maxScrollY = max(0, docHeight - scrollView.contentView.bounds.height)
    let scrollFrames = 60
    let scrollStart = CFAbsoluteTimeGetCurrent()
    for frame in 0..<scrollFrames {
        let targetY = floor(maxScrollY * CGFloat(frame) / CGFloat(scrollFrames))
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: targetY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        tableView.layoutSubtreeIfNeeded()
        coordinator.flushPendingHeightRefinements()
    }
    let scrollElapsedMs = (CFAbsoluteTimeGetCurrent() - scrollStart) * 1_000.0
    let avgFrameMs = scrollElapsedMs / Double(scrollFrames)
    print(String(format: "2,000-row scroll benchmark: %d frames in %.1f ms (avg %.2f ms/frame)", scrollFrames, scrollElapsedMs, avgFrameMs))
    precondition(avgFrameMs < 16.6, "Average scroll frame exceeded 60fps 16.6ms budget: \(avgFrameMs) ms/frame")

    print("TranscriptTable checks passed")
}
