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
        position: position,
        itemId: id,
        itemType: type,
        ordinal: Int64(position),
        runId: "run-1",
        status: status,
        streaming: streaming,
        title: title,
        text: text,
        detail: detail,
        createdAt: "2026-12-17T00:00:00Z",
        updatedAt: "2026-12-17T00:00:00Z"
    )
}

private func stubRenderMarkdown(itemId: String, text: String) -> [FfiRenderedBlock] {
    if text.contains("```") {
        return [
            .heading(level: 2, spans: [
                FfiStyledSpan(text: "Summary", bold: true, italic: false, code: false, strikethrough: false, linkUrl: nil),
            ]),
            .paragraph(spans: [
                FfiStyledSpan(text: "Updated ", bold: false, italic: false, code: false, strikethrough: false, linkUrl: nil),
                FfiStyledSpan(text: "TranscriptTableView.swift", bold: false, italic: false, code: true, strikethrough: false, linkUrl: nil),
                FfiStyledSpan(text: " with incremental diffs.", bold: false, italic: false, code: false, strikethrough: false, linkUrl: nil),
            ]),
            .quote(spans: [
                FfiStyledSpan(text: "Keep the main thread free.", bold: false, italic: true, code: false, strikethrough: false, linkUrl: nil),
            ]),
            .listItem(orderedIndex: 1, spans: [
                FfiStyledSpan(text: "Cache heights by (itemId, hash, width, font scale).", bold: false, italic: false, code: false, strikethrough: false, linkUrl: nil),
            ]),
            .codeBlock(language: "swift", code: "let x = 42\nprint(x)\n// comment"),
            .thematicBreak,
        ]
    }
    return [
        .paragraph(spans: [
            FfiStyledSpan(text: text, bold: false, italic: false, code: false, strikethrough: false, linkUrl: nil),
        ]),
    ]
}

MainActor.assumeIsolated {
    _ = NSApplication.shared

    let baseStyle = TranscriptRenderStyle(
        isDark: true,
        accentPreset: .fox,
        proseFontSize: 13.5,
        codeFontSize: 12.0,
        expandThinkingByDefault: false,
        showCodeLineNumbers: true
    )

    // 1. Build a 2,000-row conversation exercising every row kind.
    var rows: [FfiTranscriptRow] = []
    rows.reserveCapacity(2_000)
    for idx in 0..<2_000 {
        let pos = UInt64(idx)
        let id = "item-\(idx)"
        switch idx % 10 {
        case 0:
            rows.append(makeRow(position: pos, id: id, type: "user_message", text: "Prompt \(idx): Please inspect the table view performance and optimize streaming."))
        case 1:
            rows.append(makeRow(position: pos, id: id, type: "reasoning", text: "Considering height cache keys and NSTableView incremental reloads for row \(idx)."))
        case 2, 3, 4:
            rows.append(makeRow(position: pos, id: id, type: "command_execution", title: "cargo test --workspace", text: "running 42 tests\nok. 42 passed"))
        case 5, 6:
            rows.append(makeRow(position: pos, id: id, type: "file_change", title: "clients/macos/apple/Sources/ZxczMac/Transcript/TranscriptTableView.swift", text: "+func apply()\n-struct LazyVStack"))
        case 7:
            rows.append(makeRow(position: pos, id: id, type: "subagent", title: "Researcher", text: "Audited layout constants"))
        case 8:
            rows.append(makeRow(position: pos, id: id, type: idx == 8 ? "error" : "checkpoint", title: idx == 8 ? "Build failed" : "Turn \(idx)", text: idx == 8 ? "exit status 1" : nil))
        default:
            let body = idx == 9
                ? "## Rich\n```swift\nlet x = 42\n```"
                : "Assistant response \(idx) with enough words to wrap across multiple lines when narrow."
            rows.append(makeRow(position: pos, id: id, type: idx == 19 ? "proposed_plan" : "assistant_message", streaming: idx == 1999, text: body))
        }
    }

    let scrollView = TranscriptScrollView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    scrollView.hasVerticalScroller = true
    scrollView.automaticallyAdjustsContentInsets = false
    scrollView.contentInsets = NSEdgeInsets(
        top: TranscriptLayoutMetrics.topContentInset,
        left: 0,
        bottom: TranscriptLayoutMetrics.bottomContentInset,
        right: 0
    )

    let tableView = NSTableView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
    tableView.headerView = nil
    tableView.usesAutomaticRowHeights = false
    tableView.rowSizeStyle = .custom
    tableView.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
    let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn"))
    column.width = 960
    tableView.addTableColumn(column)
    scrollView.documentView = tableView

    var markdownRenderedIds: [String] = []
    let coordinator = TranscriptTableCoordinator(
        style: baseStyle,
        renderMarkdown: { id, text in
            markdownRenderedIds.append(id)
            return stubRenderMarkdown(itemId: id, text: text)
        }
    )
    coordinator.attach(tableView: tableView, scrollView: scrollView)
    coordinator.apply(rows: rows, style: baseStyle)
    tableView.tile()
    scrollView.layoutSubtreeIfNeeded()
    tableView.layoutSubtreeIfNeeded()

    precondition(tableView.numberOfRows == 2_000, "Expected 2,000 rows in NSTableView")
    precondition(coordinator.fullReloadCount == 1, "Initial load should trigger exactly one full reload")
    precondition(coordinator.tailFollow.isPinnedToBottom, "Should start pinned to bottom")

    // 2. Streaming updates on row 1999 must reload ONLY row 1999 (never full reload, never other rows).
    markdownRenderedIds.removeAll()
    let streamMissesBefore = coordinator.heightCache.misses
    for step in 1...5 {
        rows[1_999] = makeRow(
            position: 1_999,
            id: "item-1999",
            type: "assistant_message",
            streaming: true,
            text: String(repeating: "Streaming token \(step) with wrapping content. ", count: step * 3)
        )
        coordinator.apply(rows: rows, style: baseStyle)
    }

    precondition(coordinator.fullReloadCount == 1, "Streaming must not trigger full reloadData()")
    precondition(coordinator.incrementalUpdateCount == 5, "Expected 5 incremental streaming updates")
    precondition(coordinator.lastReloadedIndexes == IndexSet(integer: 1_999), "Only streaming row 1999 should reload")
    precondition(coordinator.lastInsertedIndexes.isEmpty && coordinator.lastRemovedIndexes.isEmpty)
    precondition(
        coordinator.heightCache.misses - streamMissesBefore == 5,
        "Expected exactly 5 height cache misses for 5 streaming updates, got \(coordinator.heightCache.misses - streamMissesBefore)"
    )
    precondition(
        !markdownRenderedIds.isEmpty && markdownRenderedIds.allSatisfy { $0 == "item-1999" },
        "Streaming must only re-render markdown for the streaming row, got \(Set(markdownRenderedIds))"
    )
    precondition(coordinator.tailFollow.isPinnedToBottom, "Pinned state must survive streaming row growth")

    // 3. No-op update must not trigger any reload.
    let prevInc = coordinator.incrementalUpdateCount
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(coordinator.incrementalUpdateCount == prevInc && coordinator.fullReloadCount == 1)

    // 4. Tail append must insert incrementally without full reload.
    rows.append(makeRow(position: 2_000, id: "item-2000", type: "user_message", text: "Follow-up message"))
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(tableView.numberOfRows == 2_001)
    precondition(coordinator.fullReloadCount == 1)
    precondition(coordinator.lastInsertedIndexes == IndexSet(integer: 2_000))

    // 4b. Middle removal + surviving row update exercises general CollectionDifference path.
    rows.remove(at: 10)
    rows[10] = makeRow(position: 11, id: "item-11", type: "reasoning", text: "Updated reasoning after middle removal.")
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(tableView.numberOfRows == 2_000)
    precondition(coordinator.fullReloadCount == 1)
    precondition(coordinator.lastRemovedIndexes == IndexSet(integer: 10))
    precondition(coordinator.lastReloadedIndexes == IndexSet(integer: 10))

    // 5. Height cache verification: hit on repeat, miss on font scale / width / content hash / expand state.
    let targetRowIdx = 9 // rich assistant row with code block
    let initialHeight = coordinator.tableView(tableView, heightOfRow: targetRowIdx)
    precondition(initialHeight > 100 && initialHeight.isFinite)

    let hitsBefore = coordinator.heightCache.hits
    let missesBefore = coordinator.heightCache.misses
    let cachedHeight = coordinator.tableView(tableView, heightOfRow: targetRowIdx)
    precondition(cachedHeight == initialHeight)
    precondition(coordinator.heightCache.hits == hitsBefore + 1 && coordinator.heightCache.misses == missesBefore)

    // Font scale change invalidates cache key and grows row height.
    let largerFontStyle = TranscriptRenderStyle(
        isDark: true,
        accentPreset: .fox,
        proseFontSize: 18.0,
        codeFontSize: 15.0,
        expandThinkingByDefault: false,
        showCodeLineNumbers: true
    )
    coordinator.apply(rows: rows, style: largerFontStyle)
    let largerFontHeight = coordinator.tableView(tableView, heightOfRow: targetRowIdx)
    precondition(largerFontHeight > initialHeight, "Larger font scale must increase cached height")
    coordinator.apply(rows: rows, style: baseStyle)

    // Width change invalidates cache key and wraps long prose taller.
    let wrapRowIdx = rows.firstIndex(where: { $0.itemId == "item-29" })!
    let wideHeight = coordinator.tableView(tableView, heightOfRow: wrapRowIdx)
    scrollView.frame = NSRect(x: 0, y: 0, width: 340, height: 640)
    tableView.frame = NSRect(x: 0, y: 0, width: 340, height: tableView.frame.height)
    column.width = 340
    coordinator.handleWidthChange(340)
    let narrowHeight = coordinator.tableView(tableView, heightOfRow: wrapRowIdx)
    precondition(narrowHeight > wideHeight, "Narrower width must recompute taller wrapped height")

    // Restore wide layout.
    scrollView.frame = NSRect(x: 0, y: 0, width: 960, height: 640)
    tableView.frame = NSRect(x: 0, y: 0, width: 960, height: tableView.frame.height)
    column.width = 960
    coordinator.handleWidthChange(960)

    // Expand / collapse reasoning and tool rows.
    let thinkingIdx = 1
    let collapsedThinkingH = coordinator.tableView(tableView, heightOfRow: thinkingIdx)
    coordinator.toggleExpanded(itemId: "item-\(thinkingIdx)")
    let expandedThinkingH = coordinator.tableView(tableView, heightOfRow: thinkingIdx)
    precondition(expandedThinkingH > collapsedThinkingH, "Expanded thinking row must be taller than collapsed")
    coordinator.toggleExpanded(itemId: "item-\(thinkingIdx)")
    precondition(coordinator.tableView(tableView, heightOfRow: thinkingIdx) == collapsedThinkingH)

    let toolIdx = 2
    let collapsedToolH = coordinator.tableView(tableView, heightOfRow: toolIdx)
    coordinator.toggleExpanded(itemId: "item-\(toolIdx)")
    let expandedToolH = coordinator.tableView(tableView, heightOfRow: toolIdx)
    precondition(expandedToolH > collapsedToolH, "Expanded tool row must be taller than collapsed")

    // 6. Tail-follow unpins when user scrolls up and re-pins on Jump to Latest.
    coordinator.scrollToBottom(animated: false)
    precondition(coordinator.tailFollow.isPinnedToBottom)
    let bottomY = scrollView.contentView.bounds.origin.y
    precondition(bottomY > 500, "2,000-row table should have scrolled well past 500pt, got \(bottomY)")

    // Simulate user scrolling up to y = 120.
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 120))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    precondition(!coordinator.tailFollow.isPinnedToBottom, "Scrolling up must unpin tail-follow")

    // Streaming while unpinned must NOT yank the user back to bottom.
    let streamIdx = rows.firstIndex(where: { $0.itemId == "item-1999" })!
    rows[streamIdx] = makeRow(position: 1_999, id: "item-1999", type: "assistant_message", streaming: true, text: "More tokens while reading history.")
    coordinator.apply(rows: rows, style: baseStyle)
    precondition(!coordinator.tailFollow.isPinnedToBottom, "Streaming while scrolled up must stay unpinned")
    precondition(abs(scrollView.contentView.bounds.origin.y - 120) < 2, "Scroll position must remain stable while unpinned")

    // Jump to latest re-pins and scrolls back to bottom.
    coordinator.scrollToBottom(animated: false)
    precondition(coordinator.tailFollow.isPinnedToBottom, "Jump to latest must re-pin tail-follow")
    precondition(scrollView.contentView.bounds.origin.y > 500, "Jump to latest must scroll back to bottom")

    // 7. Verify all 6 cell kinds construct and lay out cleanly.
    let kindSampleIndexes = [0, 1, 2, 5, 7, 8, 9, 18, 19]
    for sampleIdx in kindSampleIndexes {
        let view = coordinator.tableView(tableView, viewFor: column, row: sampleIdx)
        precondition(view != nil, "Expected non-nil cell for row \(sampleIdx)")
        let h = coordinator.tableView(tableView, heightOfRow: sampleIdx)
        view!.frame = NSRect(x: 0, y: 0, width: 960, height: h)
        view!.layoutSubtreeIfNeeded()
    }

    // 8. Disjoint thread switch resets pinning and prunes stale cache entries.
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: 120))
    NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
    precondition(!coordinator.tailFollow.isPinnedToBottom)

    let otherThreadRows = [
        makeRow(position: 0, id: "other-0", type: "user_message", text: "New thread prompt"),
        makeRow(position: 1, id: "other-1", type: "assistant_message", text: "New thread answer"),
    ]
    coordinator.apply(rows: otherThreadRows, style: baseStyle)
    precondition(tableView.numberOfRows == 2)
    precondition(coordinator.fullReloadCount == 2)
    precondition(coordinator.tailFollow.isPinnedToBottom, "Disjoint thread switch must reset tail-follow to pinned")
    precondition(coordinator.heightCache.count <= 4, "Disjoint thread switch must prune stale height cache entries")

    print("TranscriptTable checks passed")
}
