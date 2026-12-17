import AppKit
import QuartzCore
import SwiftUI

/// Native AppKit `NSTableView` transcript view with incremental diffable row updates,
/// per-row height caching, tail-follow pinning, and a floating jump-to-latest control.
struct TranscriptTableView: View {
    let rows: [FfiTranscriptRow]
    let renderMarkdown: (String, String) -> [FfiRenderedBlock]

    @Environment(\.colorScheme) private var colorScheme
    @State private var prefs = MacPreferences.shared
    @State private var isPinnedToBottom = true
    @State private var scrollToLatestToken = 0

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            TranscriptTableRepresentable(
                rows: rows,
                style: TranscriptRenderStyle.current(colorScheme: colorScheme, prefs: prefs),
                renderMarkdown: renderMarkdown,
                scrollToLatestToken: scrollToLatestToken,
                onPinnedChange: { isPinnedToBottom = $0 }
            )

            if !isPinnedToBottom && !rows.isEmpty {
                Button {
                    isPinnedToBottom = true
                    scrollToLatestToken &+= 1
                } label: {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 28, height: 28)
                        .background(.regularMaterial, in: Circle())
                        .overlay(Circle().strokeBorder(Color(nsColor: .separatorColor).opacity(0.7), lineWidth: 0.7))
                        .shadow(color: .black.opacity(0.22), radius: 6, y: 2)
                }
                .buttonStyle(.plain)
                .help("Scroll to latest message")
                .padding(.trailing, 22)
                .padding(.bottom, 12)
            }
        }
    }
}

private struct TranscriptTableRepresentable: NSViewRepresentable {
    let rows: [FfiTranscriptRow]
    let style: TranscriptRenderStyle
    let renderMarkdown: (String, String) -> [FfiRenderedBlock]
    let scrollToLatestToken: Int
    let onPinnedChange: (Bool) -> Void

    func makeCoordinator() -> TranscriptTableCoordinator {
        TranscriptTableCoordinator(style: style, renderMarkdown: renderMarkdown, onPinnedChange: onPinnedChange)
    }

    func makeNSView(context: Context) -> TranscriptScrollView {
        let scrollView = TranscriptScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.contentInsets = NSEdgeInsets(top: TranscriptLayoutMetrics.topContentInset, left: 0, bottom: TranscriptLayoutMetrics.bottomContentInset, right: 0)

        let tableView = NSTableView()
        tableView.headerView = nil
        tableView.backgroundColor = .clear
        tableView.selectionHighlightStyle = .none
        tableView.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
        tableView.usesAutomaticRowHeights = false
        tableView.rowSizeStyle = .custom
        tableView.floatsGroupRows = false
        tableView.columnAutoresizingStyle = .uniformColumnAutoresizingStyle

        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn"))
        column.resizingMask = .autoresizingMask
        tableView.addTableColumn(column)

        scrollView.documentView = tableView
        context.coordinator.attach(tableView: tableView, scrollView: scrollView)
        scrollView.onWidthChange = { [weak coordinator = context.coordinator] in coordinator?.handleWidthChange($0) }
        context.coordinator.apply(rows: rows, style: style)
        return scrollView
    }

    func updateNSView(_ scrollView: TranscriptScrollView, context: Context) {
        context.coordinator.renderMarkdown = renderMarkdown
        context.coordinator.onPinnedChange = onPinnedChange
        context.coordinator.apply(rows: rows, style: style)
        context.coordinator.handleScrollToLatestRequest(scrollToLatestToken)
    }
}

final class TranscriptScrollView: NSScrollView {
    var onWidthChange: ((CGFloat) -> Void)?
    private var lastWidth: CGFloat = 0

    override func layout() {
        super.layout()
        let width = contentSize.width
        if let col = (documentView as? NSTableView)?.tableColumns.first, width > 1 {
            let target = max(200, width)
            if abs(col.width - target) > 0.5 { col.width = target }
        }
        if width > 1, abs(width - lastWidth) > 0.5 {
            lastWidth = width
            onWidthChange?(width)
        }
    }
}

@MainActor
final class TranscriptTableCoordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
    weak var tableView: NSTableView?
    weak var scrollView: NSScrollView?
    var renderMarkdown: (String, String) -> [FfiRenderedBlock]
    var onPinnedChange: ((Bool) -> Void)?

    let heightCache: TranscriptHeightCache
    private(set) var entries: [TranscriptRowEntry] = []
    private(set) var style: TranscriptRenderStyle
    private(set) var tailFollow = TranscriptTailFollowState()
    private(set) var fullReloadCount = 0
    private(set) var incrementalUpdateCount = 0
    private(set) var lastReloadedIndexes = IndexSet()
    private(set) var lastInsertedIndexes = IndexSet()
    private(set) var lastRemovedIndexes = IndexSet()

    private var expandedOverrides: [String: Bool] = [:]
    private var programmaticScrollDepth = 0
    private var isProgrammaticScroll: Bool { programmaticScrollDepth > 0 }
    private var lastContentWidth = 0
    private var lastReportedPinned = true
    private var lastScrollToLatestToken = 0

    init(
        style: TranscriptRenderStyle,
        renderMarkdown: @escaping (String, String) -> [FfiRenderedBlock],
        heightCache: TranscriptHeightCache = TranscriptHeightCache(),
        onPinnedChange: ((Bool) -> Void)? = nil
    ) {
        self.style = style
        self.renderMarkdown = renderMarkdown
        self.heightCache = heightCache
        self.onPinnedChange = onPinnedChange
        super.init()
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    func attach(tableView: NSTableView, scrollView: NSScrollView) {
        NotificationCenter.default.removeObserver(self)
        self.tableView = tableView
        self.scrollView = scrollView
        tableView.delegate = self
        tableView.dataSource = self
        scrollView.appearance = NSAppearance(named: style.isDark ? .darkAqua : .aqua)
        scrollView.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(clipViewBoundsDidChange(_:)),
            name: NSView.boundsDidChangeNotification,
            object: scrollView.contentView
        )
        lastContentWidth = Int(currentContentWidth().rounded())
    }

    func isExpanded(for row: FfiTranscriptRow) -> Bool {
        expandedOverrides[row.itemId] ?? TranscriptRowRenderer.defaultExpanded(for: row, style: style)
    }

    func currentContentWidth() -> CGFloat {
        let tw = tableView?.bounds.width ?? 0
        let sw = scrollView?.contentSize.width ?? 0
        return TranscriptLayoutMetrics.contentWidth(forTableWidth: tw > 1 ? tw : sw)
    }

    func apply(rows next: [FfiTranscriptRow], style nextStyle: TranscriptRenderStyle) {
        let prevStyle = style
        let fontChanged = prevStyle.fontScale != nextStyle.fontScale
        let lookChanged = prevStyle.isDark != nextStyle.isDark || prevStyle.accentPreset != nextStyle.accentPreset
        let thinkingChanged = prevStyle.expandThinkingByDefault != nextStyle.expandThinkingByDefault
        let styleChanged = fontChanged || lookChanged || thinkingChanged

        style = nextStyle
        if lookChanged { scrollView?.appearance = NSAppearance(named: nextStyle.isDark ? .darkAqua : .aqua) }

        let prevEntries = entries
        let (nextEntries, changes) = TranscriptRowDiff.diff(from: prevEntries, to: next)
        guard let tableView else { entries = nextEntries; return }

        if changes == .noChange && !styleChanged {
            if !tailFollow.hasInitializedScroll && !entries.isEmpty {
                withProgrammaticScroll { scrollToBottomImmediate(); tailFollow.markInitialScrollDone() }
            }
            return
        }

        let wasPinned = tailFollow.isPinnedToBottom
        withProgrammaticScroll {
            switch changes {
            case .noChange:
                applyStyleOnlyChanges(in: tableView, fontChanged: fontChanged, lookChanged: lookChanged, thinkingChanged: thinkingChanged)
                if wasPinned && (fontChanged || thinkingChanged) { scrollToBottomImmediate() }

            case .reloadAll:
                if !prevEntries.isEmpty {
                    let prevIds = Set(prevEntries.map(\.itemId))
                    if !nextEntries.contains(where: { prevIds.contains($0.itemId) }) {
                        tailFollow.resetForThreadSwitch()
                        expandedOverrides.removeAll(keepingCapacity: true)
                        reportPinnedIfNeeded(true)
                    }
                }
                entries = nextEntries
                heightCache.prune(keeping: Set(nextEntries.map(\.itemId)))
                fullReloadCount += 1
                lastRemovedIndexes = IndexSet(); lastInsertedIndexes = IndexSet(); lastReloadedIndexes = IndexSet()
                tableView.reloadData()
                if (wasPinned || !tailFollow.hasInitializedScroll) && !nextEntries.isEmpty {
                    scrollToBottomImmediate()
                    tailFollow.markInitialScrollDone()
                }

            case .incremental(let removed, let inserted, let updated):
                for i in removed where i < prevEntries.count {
                    let id = prevEntries[i].itemId
                    heightCache.invalidate(itemId: id)
                    expandedOverrides.removeValue(forKey: id)
                }
                for i in updated where i < nextEntries.count { heightCache.invalidate(itemId: nextEntries[i].itemId) }

                entries = nextEntries
                incrementalUpdateCount += 1
                lastRemovedIndexes = removed; lastInsertedIndexes = inserted; lastReloadedIndexes = updated

                withoutAnimation {
                    if !removed.isEmpty || !inserted.isEmpty {
                        tableView.beginUpdates()
                        if !removed.isEmpty { tableView.removeRows(at: removed, withAnimation: []) }
                        if !inserted.isEmpty { tableView.insertRows(at: inserted, withAnimation: []) }
                        tableView.endUpdates()
                    }
                    var reloadSet = updated
                    if lookChanged || fontChanged { reloadSet.formUnion(visibleRowIndexes(in: tableView)) }
                    if thinkingChanged { reloadSet.formUnion(defaultThinkingRowIndexes()) }
                    if nextEntries.isEmpty { reloadSet.removeAll() } else { reloadSet.formIntersection(IndexSet(integersIn: 0..<nextEntries.count)) }
                    if !reloadSet.isEmpty && tableView.numberOfColumns > 0 {
                        tableView.reloadData(forRowIndexes: reloadSet, columnIndexes: IndexSet(integer: 0))
                        tableView.noteHeightOfRows(withIndexesChanged: reloadSet)
                    }
                    if fontChanged && !nextEntries.isEmpty {
                        tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<nextEntries.count))
                    }
                }
                if wasPinned && !nextEntries.isEmpty {
                    scrollToBottomImmediate()
                    tailFollow.markInitialScrollDone()
                }
            }
        }
    }

    func handleScrollToLatestRequest(_ token: Int) {
        guard token != lastScrollToLatestToken else { return }
        lastScrollToLatestToken = token
        scrollToBottom(animated: true)
    }

    func scrollToBottom(animated: Bool) {
        if tailFollow.pinToBottom() { reportPinnedIfNeeded(true) }
        guard let scrollView, let tableView, !entries.isEmpty else { return }
        tableView.tile()
        let targetY = bottomOriginY()
        if animated {
            programmaticScrollDepth += 1
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                scrollView.contentView.animator().setBoundsOrigin(NSPoint(x: 0, y: targetY))
            }, completionHandler: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.programmaticScrollDepth = max(0, self.programmaticScrollDepth - 1)
                    if let sv = self.scrollView { sv.reflectScrolledClipView(sv.contentView) }
                }
            })
        } else {
            withProgrammaticScroll {
                scrollView.contentView.scroll(to: NSPoint(x: 0, y: targetY))
                scrollView.reflectScrolledClipView(scrollView.contentView)
            }
        }
    }

    func handleWidthChange(_ tableWidth: CGFloat) {
        let bucket = Int(TranscriptLayoutMetrics.contentWidth(forTableWidth: tableWidth).rounded())
        guard bucket != lastContentWidth else { return }
        lastContentWidth = bucket
        guard let tableView, !entries.isEmpty else { return }
        let wasPinned = tailFollow.isPinnedToBottom
        withProgrammaticScroll {
            withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<entries.count)) }
            if wasPinned { scrollToBottomImmediate() }
        }
    }

    func toggleExpanded(itemId: String) {
        guard let idx = entries.firstIndex(where: { $0.itemId == itemId }) else { return }
        expandedOverrides[itemId] = !isExpanded(for: entries[idx].row)
        guard let tableView, tableView.numberOfColumns > 0 else { return }
        let wasPinned = tailFollow.isPinnedToBottom
        withProgrammaticScroll {
            let set = IndexSet(integer: idx)
            withoutAnimation {
                tableView.reloadData(forRowIndexes: set, columnIndexes: IndexSet(integer: 0))
                tableView.noteHeightOfRows(withIndexesChanged: set)
            }
            if wasPinned { scrollToBottomImmediate() }
        }
    }

    @objc func clipViewBoundsDidChange(_ notification: Notification) {
        guard let scrollView, let docView = scrollView.documentView else { return }
        let changed = tailFollow.observeScroll(
            visibleMaxY: scrollView.contentView.bounds.maxY,
            documentHeight: docView.frame.height,
            viewportHeight: scrollView.contentView.bounds.height,
            bottomInset: scrollView.contentInsets.bottom,
            isProgrammaticScroll: isProgrammaticScroll
        )
        if changed { reportPinnedIfNeeded(tailFollow.isPinnedToBottom) }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { entries.count }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        guard row >= 0, row < entries.count else { return 24 }
        return TranscriptRowRenderer.measureHeight(
            for: entries[row],
            contentWidth: currentContentWidth(),
            style: style,
            expanded: isExpanded(for: entries[row].row),
            renderMarkdown: renderMarkdown,
            heightCache: heightCache
        )
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard row >= 0, row < entries.count else { return nil }
        let entry = entries[row], item = entry.row
        let kind = TranscriptRowKind.classify(item)
        let id = kind.identifier
        switch kind {
        case .user:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptUserCellView) ?? TranscriptUserCellView(identifier: id)
            cell.configure(row: item, style: style); return cell
        case .assistant:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptAssistantCellView) ?? TranscriptAssistantCellView(identifier: id)
            cell.configure(entry: entry, style: style, renderMarkdown: renderMarkdown); return cell
        case .thinking:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptThinkingCellView) ?? TranscriptThinkingCellView(identifier: id)
            cell.configure(row: item, style: style, expanded: isExpanded(for: item), onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) }); return cell
        case .tool:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptToolCellView) ?? TranscriptToolCellView(identifier: id)
            cell.configure(row: item, style: style, expanded: isExpanded(for: item), onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) }); return cell
        case .checkpoint:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptCheckpointCellView) ?? TranscriptCheckpointCellView(identifier: id)
            cell.configure(row: item, style: style); return cell
        case .error:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptErrorCellView) ?? TranscriptErrorCellView(identifier: id)
            cell.configure(row: item, style: style); return cell
        }
    }

    private func applyStyleOnlyChanges(in tableView: NSTableView, fontChanged: Bool, lookChanged: Bool, thinkingChanged: Bool) {
        guard !entries.isEmpty, tableView.numberOfColumns > 0 else { return }
        withoutAnimation {
            if fontChanged || lookChanged {
                let visible = visibleRowIndexes(in: tableView)
                if !visible.isEmpty { tableView.reloadData(forRowIndexes: visible, columnIndexes: IndexSet(integer: 0)) }
            }
            if fontChanged {
                tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<entries.count))
            } else if thinkingChanged {
                let affected = defaultThinkingRowIndexes()
                if !affected.isEmpty {
                    tableView.reloadData(forRowIndexes: affected, columnIndexes: IndexSet(integer: 0))
                    tableView.noteHeightOfRows(withIndexesChanged: affected)
                }
            }
        }
    }

    private func visibleRowIndexes(in tableView: NSTableView) -> IndexSet {
        let r = tableView.rows(in: tableView.visibleRect)
        guard r.location >= 0, r.length > 0 else { return IndexSet() }
        let upper = min(entries.count, r.location + r.length)
        return r.location < upper ? IndexSet(integersIn: r.location..<upper) : IndexSet()
    }

    private func defaultThinkingRowIndexes() -> IndexSet {
        var set = IndexSet()
        for (i, e) in entries.enumerated() where e.row.itemType == "reasoning" && !e.row.streaming && expandedOverrides[e.itemId] == nil {
            set.insert(i)
        }
        return set
    }

    private func scrollToBottomImmediate() {
        guard let scrollView, let tableView, !entries.isEmpty else { return }
        tableView.tile()
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: bottomOriginY()))
        scrollView.reflectScrolledClipView(scrollView.contentView)
    }

    private func bottomOriginY() -> CGFloat {
        guard let scrollView, let docView = scrollView.documentView else { return 0 }
        return max(-scrollView.contentInsets.top, docView.frame.height + scrollView.contentInsets.bottom - scrollView.contentView.bounds.height)
    }

    private func withProgrammaticScroll(_ body: () -> Void) {
        programmaticScrollDepth += 1
        defer { programmaticScrollDepth = max(0, programmaticScrollDepth - 1) }
        body()
    }

    private func withoutAnimation(_ body: () -> Void) {
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = 0
        body()
        NSAnimationContext.endGrouping()
    }

    private func reportPinnedIfNeeded(_ pinned: Bool) {
        guard pinned != lastReportedPinned else { return }
        lastReportedPinned = pinned
        let cb = onPinnedChange
        DispatchQueue.main.async { cb?(pinned) }
    }
}
