import AppKit
import QuartzCore
import SwiftUI

private struct TranscriptMarkdownRendererBox: Sendable {
    let render: @Sendable (String, String) -> [FfiRenderedBlock]
    let renderStreaming: (@Sendable (String, String, Bool) -> [FfiRenderedBlock])?

    nonisolated init(
        _ render: @escaping @Sendable (String, String) -> [FfiRenderedBlock],
        streaming: (@Sendable (String, String, Bool) -> [FfiRenderedBlock])? = nil
    ) {
        self.render = render
        self.renderStreaming = streaming
    }
}

private enum TranscriptCoreMarkdownBridge {
    nonisolated static func make(
        core: ZxczClientCore?,
        custom: TranscriptMarkdownRendererBox?
    ) -> TranscriptMarkdownRendererBox {
        if let custom { return custom }
        if let core {
            return TranscriptMarkdownRendererBox(
                { [core] id, text in
                    core.renderMarkdown(itemId: id, markdown: text)
                },
                streaming: { [core] id, text, isStreaming in
                    core.renderMarkdownStreaming(itemId: id, markdown: text, isStreaming: isStreaming)
                }
            )
        }
        return TranscriptMarkdownRendererBox { _, _ in [] }
    }
}

/// Native AppKit `NSTableView` transcript view with incremental diffable row updates,
/// persistent O(1) height/render caching, offscreen height estimation, tail-follow pinning,
/// and a floating jump-to-latest control.
struct TranscriptTableView: View, Equatable {
    private let rowStore: ThreadRowStore<FfiTranscriptRow>?
    private let staticRows: [FfiTranscriptRow]?
    private let core: ZxczClientCore?
    private let customRenderMarkdown: TranscriptMarkdownRendererBox?
    private let highlightedRowId: ExactItemID?
    private let isSecondary: Bool
    private let isThreadRunLive: Bool
    private let groupWorkItems: Bool
    private let onReusePrompt: ((String) -> Void)?
    private let onRevertPrompt: ((String, String?) -> Void)?
    private let onForkResponse: ((String, String?) -> Void)?
    private let onAskInSideThread: ((String) -> Void)?
    private let onOpenChildThread: ((String) -> Void)?
    private let onClickLink: ((String) -> Bool)?
    private let onFetchStepDetail: ((String) async -> FfiTurnItemDetail?)?
    private let formatTimestamp: ((String?) -> String?)?
    private let hasMoreHistory: Bool
    private let isLoadingOlderHistory: Bool
    private let olderHistoryError: String?
    private let onLoadOlderHistory: (() -> Void)?
    private let initialScrollAnchor: FfiScrollAnchor?
    private let onScrollAnchorChanged: ((String?, Bool) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var prefs = MacPreferences.shared
    @State private var isPinnedToBottom = true
    @State private var isNearTop = false
    @State private var scrollToLatestToken = 0

    init(
        rowStore: ThreadRowStore<FfiTranscriptRow>,
        core: ZxczClientCore,
        highlightedRowId: ExactItemID? = nil,
        isSecondary: Bool = false,
        isThreadRunLive: Bool = false,
        groupWorkItems: Bool = false,
        onReusePrompt: ((String) -> Void)? = nil,
        onRevertPrompt: ((String, String?) -> Void)? = nil,
        onForkResponse: ((String, String?) -> Void)? = nil,
        onAskInSideThread: ((String) -> Void)? = nil,
        onOpenChildThread: ((String) -> Void)? = nil,
        onClickLink: ((String) -> Bool)? = nil,
        onFetchStepDetail: ((String) async -> FfiTurnItemDetail?)? = nil,
        formatTimestamp: ((String?) -> String?)? = nil,
        hasMoreHistory: Bool = false,
        isLoadingOlderHistory: Bool = false,
        olderHistoryError: String? = nil,
        onLoadOlderHistory: (() -> Void)? = nil,
        initialScrollAnchor: FfiScrollAnchor? = nil,
        onScrollAnchorChanged: ((String?, Bool) -> Void)? = nil
    ) {
        self.rowStore = rowStore
        self.staticRows = nil
        self.core = core
        self.customRenderMarkdown = nil
        self.highlightedRowId = highlightedRowId
        self.isSecondary = isSecondary
        self.isThreadRunLive = isThreadRunLive
        self.groupWorkItems = groupWorkItems
        self.onReusePrompt = onReusePrompt
        self.onRevertPrompt = onRevertPrompt
        self.onForkResponse = onForkResponse
        self.onAskInSideThread = onAskInSideThread
        self.onOpenChildThread = onOpenChildThread
        self.onClickLink = onClickLink
        self.onFetchStepDetail = onFetchStepDetail
        self.formatTimestamp = formatTimestamp
        self.hasMoreHistory = hasMoreHistory
        self.isLoadingOlderHistory = isLoadingOlderHistory
        self.olderHistoryError = olderHistoryError
        self.onLoadOlderHistory = onLoadOlderHistory
        self.initialScrollAnchor = initialScrollAnchor
        self.onScrollAnchorChanged = onScrollAnchorChanged
    }

    init(
        rows: [FfiTranscriptRow],
        renderMarkdown: @escaping @Sendable (String, String) -> [FfiRenderedBlock],
        highlightedRowId: ExactItemID? = nil,
        isThreadRunLive: Bool = false,
        groupWorkItems: Bool = false,
        hasMoreHistory: Bool = false,
        isLoadingOlderHistory: Bool = false,
        olderHistoryError: String? = nil,
        onLoadOlderHistory: (() -> Void)? = nil,
        initialScrollAnchor: FfiScrollAnchor? = nil,
        onScrollAnchorChanged: ((String?, Bool) -> Void)? = nil
    ) {
        self.rowStore = nil
        self.staticRows = rows
        self.core = nil
        self.customRenderMarkdown = TranscriptMarkdownRendererBox(renderMarkdown)
        self.highlightedRowId = highlightedRowId
        self.isSecondary = false
        self.isThreadRunLive = isThreadRunLive
        self.groupWorkItems = groupWorkItems
        self.onReusePrompt = nil
        self.onRevertPrompt = nil
        self.onForkResponse = nil
        self.onAskInSideThread = nil
        self.onOpenChildThread = nil
        self.onClickLink = nil
        self.onFetchStepDetail = nil
        self.formatTimestamp = nil
        self.hasMoreHistory = hasMoreHistory
        self.isLoadingOlderHistory = isLoadingOlderHistory
        self.olderHistoryError = olderHistoryError
        self.onLoadOlderHistory = onLoadOlderHistory
        self.initialScrollAnchor = initialScrollAnchor
        self.onScrollAnchorChanged = onScrollAnchorChanged
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        guard lhs.highlightedRowId == rhs.highlightedRowId,
              lhs.isSecondary == rhs.isSecondary,
              lhs.isThreadRunLive == rhs.isThreadRunLive,
              lhs.groupWorkItems == rhs.groupWorkItems,
              lhs.hasMoreHistory == rhs.hasMoreHistory,
              lhs.isLoadingOlderHistory == rhs.isLoadingOlderHistory,
              lhs.olderHistoryError == rhs.olderHistoryError else { return false }
        if let lStore = lhs.rowStore, let rStore = rhs.rowStore {
            return lStore === rStore && lhs.core === rhs.core
        }
        return lhs.rowStore == nil && rhs.rowStore == nil && lhs.staticRows == rhs.staticRows
    }

    var body: some View {
        let storeRevision = rowStore?.mutationRevision ?? 0
        let isEmpty = rowStore?.rows.isEmpty ?? (staticRows?.isEmpty ?? true)
        let renderBox = TranscriptCoreMarkdownBridge.make(core: core, custom: customRenderMarkdown)

        ZStack(alignment: .bottomTrailing) {
            TranscriptTableRepresentable(
                rowStore: rowStore,
                staticRows: staticRows,
                storeRevision: storeRevision,
                style: TranscriptRenderStyle.current(colorScheme: colorScheme, prefs: prefs),
                renderMarkdown: renderBox,
                scrollToLatestToken: scrollToLatestToken,
                highlightedRowId: highlightedRowId,
                isThreadRunLive: isThreadRunLive,
                groupWorkItems: groupWorkItems,
                onReusePrompt: onReusePrompt,
                onRevertPrompt: onRevertPrompt,
                onForkResponse: onForkResponse,
                onAskInSideThread: onAskInSideThread,
                onOpenChildThread: onOpenChildThread,
                onClickLink: onClickLink,
                onFetchStepDetail: onFetchStepDetail,
                formatTimestamp: formatTimestamp,
                hasMoreHistory: hasMoreHistory,
                isLoadingOlderHistory: isLoadingOlderHistory,
                olderHistoryError: olderHistoryError,
                onLoadOlderHistory: onLoadOlderHistory,
                initialScrollAnchor: initialScrollAnchor,
                onScrollAnchorChanged: onScrollAnchorChanged,
                onPinnedChange: { isPinnedToBottom = $0 },
                onNearTopChange: { isNearTop = $0 }
            )

            if !isPinnedToBottom && !isEmpty {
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
        .overlay(alignment: .top) {
            if !isEmpty && (isLoadingOlderHistory || olderHistoryError != nil || (hasMoreHistory && isNearTop)) {
                historyTopBanner
                    .padding(.top, 8)
            }
        }
    }

    @ViewBuilder
    private var historyTopBanner: some View {
        if isLoadingOlderHistory {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Loading earlier messages…")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 5)
            .background(.regularMaterial, in: Capsule())
            .overlay(Capsule().strokeBorder(Color(nsColor: .separatorColor).opacity(0.6), lineWidth: 0.6))
            .shadow(color: .black.opacity(0.16), radius: 5, y: 1)
        } else if let olderHistoryError {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.orange)
                Text(olderHistoryError)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                if let onLoadOlderHistory {
                    Button("Retry") { onLoadOlderHistory() }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 5)
            .background(.regularMaterial, in: Capsule())
            .overlay(Capsule().strokeBorder(Color.orange.opacity(0.45), lineWidth: 0.7))
            .shadow(color: .black.opacity(0.16), radius: 5, y: 1)
        } else if hasMoreHistory, let onLoadOlderHistory {
            Button {
                onLoadOlderHistory()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.up.circle")
                        .font(.system(size: 11))
                    Text("Load earlier messages")
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 11)
                .padding(.vertical, 5)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(Color(nsColor: .separatorColor).opacity(0.6), lineWidth: 0.6))
                .shadow(color: .black.opacity(0.16), radius: 5, y: 1)
            }
            .buttonStyle(.plain)
        }
    }
}

private struct TranscriptTableRepresentable: NSViewRepresentable {
    let rowStore: ThreadRowStore<FfiTranscriptRow>?
    let staticRows: [FfiTranscriptRow]?
    let storeRevision: UInt64
    let style: TranscriptRenderStyle
    let renderMarkdown: TranscriptMarkdownRendererBox
    let scrollToLatestToken: Int
    let highlightedRowId: ExactItemID?
    let isThreadRunLive: Bool
    let groupWorkItems: Bool
    let onReusePrompt: ((String) -> Void)?
    let onRevertPrompt: ((String, String?) -> Void)?
    let onForkResponse: ((String, String?) -> Void)?
    let onAskInSideThread: ((String) -> Void)?
    let onOpenChildThread: ((String) -> Void)?
    let onClickLink: ((String) -> Bool)?
    let onFetchStepDetail: ((String) async -> FfiTurnItemDetail?)?
    let formatTimestamp: ((String?) -> String?)?
    let hasMoreHistory: Bool
    let isLoadingOlderHistory: Bool
    let olderHistoryError: String?
    let onLoadOlderHistory: (() -> Void)?
    let initialScrollAnchor: FfiScrollAnchor?
    let onScrollAnchorChanged: ((String?, Bool) -> Void)?
    let onPinnedChange: (Bool) -> Void
    let onNearTopChange: (Bool) -> Void

    init(
        rowStore: ThreadRowStore<FfiTranscriptRow>?,
        staticRows: [FfiTranscriptRow]?,
        storeRevision: UInt64,
        style: TranscriptRenderStyle,
        renderMarkdown: TranscriptMarkdownRendererBox,
        scrollToLatestToken: Int,
        highlightedRowId: ExactItemID?,
        isThreadRunLive: Bool,
        groupWorkItems: Bool,
        onReusePrompt: ((String) -> Void)?,
        onRevertPrompt: ((String, String?) -> Void)?,
        onForkResponse: ((String, String?) -> Void)?,
        onAskInSideThread: ((String) -> Void)?,
        onOpenChildThread: ((String) -> Void)?,
        onClickLink: ((String) -> Bool)?,
        onFetchStepDetail: ((String) async -> FfiTurnItemDetail?)?,
        formatTimestamp: ((String?) -> String?)?,
        hasMoreHistory: Bool,
        isLoadingOlderHistory: Bool,
        olderHistoryError: String?,
        onLoadOlderHistory: (() -> Void)?,
        initialScrollAnchor: FfiScrollAnchor?,
        onScrollAnchorChanged: ((String?, Bool) -> Void)?,
        onPinnedChange: @escaping (Bool) -> Void,
        onNearTopChange: @escaping (Bool) -> Void
    ) {
        self.rowStore = rowStore
        self.staticRows = staticRows
        self.storeRevision = storeRevision
        self.style = style
        self.renderMarkdown = renderMarkdown
        self.scrollToLatestToken = scrollToLatestToken
        self.highlightedRowId = highlightedRowId
        self.isThreadRunLive = isThreadRunLive
        self.groupWorkItems = groupWorkItems
        self.onReusePrompt = onReusePrompt
        self.onRevertPrompt = onRevertPrompt
        self.onForkResponse = onForkResponse
        self.onAskInSideThread = onAskInSideThread
        self.onOpenChildThread = onOpenChildThread
        self.onClickLink = onClickLink
        self.onFetchStepDetail = onFetchStepDetail
        self.formatTimestamp = formatTimestamp
        self.hasMoreHistory = hasMoreHistory
        self.isLoadingOlderHistory = isLoadingOlderHistory
        self.olderHistoryError = olderHistoryError
        self.onLoadOlderHistory = onLoadOlderHistory
        self.initialScrollAnchor = initialScrollAnchor
        self.onScrollAnchorChanged = onScrollAnchorChanged
        self.onPinnedChange = onPinnedChange
        self.onNearTopChange = onNearTopChange
    }

    func makeCoordinator() -> TranscriptTableCoordinator {
        let coord = TranscriptTableCoordinator(
            style: style,
            renderMarkdown: renderMarkdown.render,
            heightCache: .shared,
            renderCache: .shared,
            onPinnedChange: onPinnedChange
        )
        coord.renderMarkdownStreaming = renderMarkdown.renderStreaming
        coord.groupWorkItems = groupWorkItems
        coord.isThreadRunLive = isThreadRunLive
        coord.onReusePrompt = onReusePrompt
        coord.onRevertPrompt = onRevertPrompt
        coord.onForkResponse = onForkResponse
        coord.onOpenChildThread = onOpenChildThread
        coord.onFetchStepDetail = onFetchStepDetail
        coord.formatTimestamp = formatTimestamp
        coord.hasMoreHistory = hasMoreHistory
        coord.isLoadingOlderHistory = isLoadingOlderHistory
        coord.olderHistoryError = olderHistoryError
        coord.onLoadOlderHistory = onLoadOlderHistory
        coord.initialScrollAnchor = initialScrollAnchor
        coord.onScrollAnchorChanged = onScrollAnchorChanged
        coord.onNearTopChange = onNearTopChange
        return coord
    }

    func makeNSView(context: Context) -> TranscriptScrollView {
        let scrollView = TranscriptScrollView()
        let canvasBg = style.palette.canvas.nsColor
        scrollView.hasVerticalScroller = true; scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true; scrollView.drawsBackground = true; scrollView.backgroundColor = canvasBg; scrollView.borderType = .noBorder
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.contentInsets = NSEdgeInsets(top: TranscriptLayoutMetrics.topContentInset, left: 0, bottom: TranscriptLayoutMetrics.bottomContentInset, right: 0)

        let tableView = TranscriptContentTableView()
        tableView.onClickLink = onClickLink
        tableView.onAskInSideThread = onAskInSideThread
        tableView.headerView = nil; tableView.backgroundColor = canvasBg; tableView.selectionHighlightStyle = .none
        tableView.refusesFirstResponder = true; tableView.focusRingType = .none; tableView.allowsEmptySelection = true
        tableView.intercellSpacing = NSSize(width: 0, height: TranscriptLayoutMetrics.intercellSpacing)
        tableView.usesAutomaticRowHeights = false; tableView.rowSizeStyle = .custom
        tableView.floatsGroupRows = false; tableView.columnAutoresizingStyle = .uniformColumnAutoresizingStyle

        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn"))
        column.resizingMask = .autoresizingMask
        tableView.addTableColumn(column)

        scrollView.documentView = tableView
        context.coordinator.attach(tableView: tableView, scrollView: scrollView)
        applyCurrentSource(to: context.coordinator)
        context.coordinator.updateHighlightedRowId(highlightedRowId)
        return scrollView
    }

    func updateNSView(_ scrollView: TranscriptScrollView, context: Context) {
        _ = storeRevision
        let coord = context.coordinator
        if let table = scrollView.documentView as? TranscriptContentTableView {
            table.onClickLink = onClickLink
            table.onAskInSideThread = onAskInSideThread
        }
        coord.renderMarkdown = renderMarkdown.render
        coord.renderMarkdownStreaming = renderMarkdown.renderStreaming
        coord.onPinnedChange = onPinnedChange
        coord.groupWorkItems = groupWorkItems
        coord.isThreadRunLive = isThreadRunLive
        coord.onReusePrompt = onReusePrompt
        coord.onRevertPrompt = onRevertPrompt
        coord.onForkResponse = onForkResponse
        coord.onOpenChildThread = onOpenChildThread
        coord.onFetchStepDetail = onFetchStepDetail
        coord.formatTimestamp = formatTimestamp
        coord.hasMoreHistory = hasMoreHistory
        coord.isLoadingOlderHistory = isLoadingOlderHistory
        coord.olderHistoryError = olderHistoryError
        coord.onLoadOlderHistory = onLoadOlderHistory
        coord.onScrollAnchorChanged = onScrollAnchorChanged
        coord.onNearTopChange = onNearTopChange
        applyCurrentSource(to: coord)
        coord.updateHighlightedRowId(highlightedRowId)
        coord.handleScrollToLatestRequest(scrollToLatestToken)
    }

    private func applyCurrentSource(to coordinator: TranscriptTableCoordinator) {
        if let rowStore {
            coordinator.apply(rowStore: rowStore, style: style)
        } else {
            coordinator.apply(rows: staticRows ?? [], style: style)
        }
    }
}

final class TranscriptContentTableView: NSTableView {
    override var acceptsFirstResponder: Bool { false }
    var onClickLink: ((String) -> Bool)?
    var onAskInSideThread: ((String) -> Void)?
}

/// Zero-AttributeGraph AppKit turn-tracker scrubber rail docked along the leading edge of long transcripts.
final class TranscriptTurnScrubberView: NSView {
    struct TurnMarker: Equatable {
        let rowIndex: Int
        let isUser: Bool
        let snippet: String
    }

    override var isFlipped: Bool { true }
    var onSelectRow: ((Int) -> Void)?
    private(set) var markers: [TurnMarker] = []
    private var activeRowIndex: Int = -1
    private var hoveredMarkerIndex: Int?
    private var isDarkTheme: Bool = true
    private var accentColor: NSColor = .controlAccentColor
    private var trackingAreaRef: NSTrackingArea?

    func configure(markers: [TurnMarker], activeRowIndex: Int, isDark: Bool, accent: NSColor) {
        let changed = self.markers != markers || self.activeRowIndex != activeRowIndex || self.isDarkTheme != isDark
        self.markers = markers
        self.activeRowIndex = activeRowIndex
        self.isDarkTheme = isDark
        self.accentColor = accent
        isHidden = markers.count < 3
        if changed {
            needsDisplay = true
        }
    }

    func updateActiveRow(_ rowIndex: Int) {
        guard rowIndex != activeRowIndex else { return }
        activeRowIndex = rowIndex
        if !isHidden { needsDisplay = true }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingAreaRef { removeTrackingArea(trackingAreaRef) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingAreaRef = area
    }

    private func markerIndex(at point: NSPoint) -> Int? {
        guard !markers.isEmpty else { return nil }
        let padY: CGFloat = 14
        let usableH = max(1, bounds.height - padY * 2)
        let clampedY = min(max(point.y - padY, 0), usableH)
        let ratio = clampedY / usableH
        let idx = Int((ratio * CGFloat(max(1, markers.count - 1))).rounded())
        return max(0, min(markers.count - 1, idx))
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let idx = markerIndex(at: pt)
        if idx != hoveredMarkerIndex {
            hoveredMarkerIndex = idx
            if let idx, idx < markers.count {
                let m = markers[idx]
                let role = m.isUser ? "You" : "Agent"
                toolTip = "\(role) · \(m.snippet)"
            } else {
                toolTip = nil
            }
            needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        if hoveredMarkerIndex != nil {
            hoveredMarkerIndex = nil
            toolTip = nil
            needsDisplay = true
        }
    }

    override func mouseDown(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let idx = markerIndex(at: pt), idx < markers.count {
            onSelectRow?(markers[idx].rowIndex)
        }
    }

    override func mouseDragged(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let idx = markerIndex(at: pt), idx < markers.count {
            onSelectRow?(markers[idx].rowIndex)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard markers.count >= 3 else { return }
        let padY: CGFloat = 14
        let usableH = max(12, bounds.height - padY * 2)
        let count = markers.count
        let maxTicks = min(count, 44)
        let step = count > maxTicks ? Double(count - 1) / Double(maxTicks - 1) : 1.0

        var activeMarkerIdx = -1
        for (idx, m) in markers.enumerated() {
            if m.rowIndex <= activeRowIndex {
                activeMarkerIdx = idx
            } else {
                break
            }
        }

        for slot in 0..<maxTicks {
            let idx = count > maxTicks ? min(count - 1, Int((Double(slot) * step).rounded())) : slot
            let m = markers[idx]
            let ratio = maxTicks > 1 ? CGFloat(slot) / CGFloat(maxTicks - 1) : 0.5
            let y = floor(padY + ratio * usableH)
            let isActive = idx == activeMarkerIdx
            let isHovered = hoveredMarkerIndex == idx

            let tickW: CGFloat = isActive || isHovered ? 10 : (m.isUser ? 7.5 : 4.5)
            let tickH: CGFloat = isActive || isHovered ? 2.5 : (m.isUser ? 2.0 : 1.5)
            let x: CGFloat = 2
            let rect = NSRect(x: x, y: y - tickH / 2, width: tickW, height: tickH)
            let color: NSColor
            if isActive || isHovered {
                color = accentColor
            } else if m.isUser {
                color = isDarkTheme ? NSColor(white: 1, alpha: 0.34) : NSColor(white: 0, alpha: 0.32)
            } else {
                color = isDarkTheme ? NSColor(white: 1, alpha: 0.16) : NSColor(white: 0, alpha: 0.16)
            }
            color.setFill()
            NSBezierPath(roundedRect: rect, xRadius: tickH / 2, yRadius: tickH / 2).fill()
        }
    }
}

final class TranscriptScrollView: NSScrollView {
    let turnScrubber = TranscriptTurnScrubberView(frame: .zero)
    var onInitialWidthResolved: ((CGFloat) -> Void)?
    var onLiveWidthChange: ((CGFloat) -> Void)?
    var onWidthChange: ((CGFloat) -> Void)?
    var onUserScrollInterrupt: (() -> Void)?
    var onViewportResizePass: ((_ performResize: () -> Void) -> Void)?
    private var lastWidth: CGFloat = 0
    private var debounceWorkItem: DispatchWorkItem?
    var simulateInLiveResize = false

    private var isLiveResizing: Bool { inLiveResize || simulateInLiveResize }

    func seedInitialWidthIfAvailable() {
        if contentSize.width > 1 && lastWidth <= 1 {
            lastWidth = contentSize.width
        }
    }

    override func scrollWheel(with event: NSEvent) {
        onUserScrollInterrupt?()
        super.scrollWheel(with: event)
    }

    override func setFrameSize(_ newSize: NSSize) {
        let sizeChanged = frame.width > 1 && frame.height > 1 && newSize.width > 1 && newSize.height > 1
            && (abs(newSize.width - frame.width) > 0.5 || abs(newSize.height - frame.height) > 0.5)
        if sizeChanged, let pass = onViewportResizePass {
            pass {
                super.setFrameSize(newSize)
                self.tile()
            }
        } else {
            super.setFrameSize(newSize)
        }
    }

    override func layout() {
        if let pass = onViewportResizePass {
            pass { super.layout() }
        } else {
            super.layout()
        }
        let width = contentSize.width
        if turnScrubber.superview !== self {
            addSubview(turnScrubber)
        }
        let showRail = bounds.width >= 440 && bounds.height >= 160 && turnScrubber.markers.count >= 3
        turnScrubber.isHidden = !showRail
        if showRail {
            let railH = min(max(80, bounds.height - 96), 340)
            let railY = floor((bounds.height - railH) / 2)
            turnScrubber.frame = NSRect(x: 4, y: railY, width: 16, height: railH)
        }
        if let col = (documentView as? NSTableView)?.tableColumns.first, width > 1 {
            let target = max(200, width)
            if abs(col.width - target) > 0.5 { col.width = target }
        }
        guard width > 1 else { return }
        if lastWidth <= 1 {
            lastWidth = width
            onInitialWidthResolved?(width)
            return
        }
        guard abs(width - lastWidth) > 0.5 else { return }
        lastWidth = width
        if isLiveResizing {
            onLiveWidthChange?(width)
        } else {
            scheduleWidthChange(width)
        }
    }

    override func viewDidEndLiveResize() {
        super.viewDidEndLiveResize()
        debounceWorkItem?.cancel(); debounceWorkItem = nil
        let width = contentSize.width
        if width > 1 {
            lastWidth = width
            onWidthChange?(width)
        }
    }

    private func scheduleWidthChange(_ width: CGFloat) {
        debounceWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self, !self.isLiveResizing else { return }
            self.onWidthChange?(self.contentSize.width)
        }
        debounceWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08, execute: item)
    }
}

private final class TranscriptAsyncPrepState: @unchecked Sendable {
    struct InFlightKey: Hashable {
        let generation: UInt64
        let itemId: String
        let contentHash: UInt64
        let style: TranscriptRenderStyle
        let expandedTool: Bool
    }

    struct CompletedPayload: @unchecked Sendable {
        let generation: UInt64
        let itemId: String
        let contentHash: UInt64
        let style: TranscriptRenderStyle
        let isStreaming: Bool
        let blocks: [FfiRenderedBlock]?
        let segments: [TranscriptAssistantSegment]?
        let highlights: [TranscriptCodeHighlightKey: AttributedString]
        let preformattedCode: [TranscriptCodeBlockKey: NSAttributedString]
    }

    let lock = NSLock()
    var generation: UInt64 = 0
    var latestHashByItemId: [String: UInt64] = [:]
    var inFlightKeys: Set<InFlightKey> = []
    var completedPayloads: [CompletedPayload] = []
    var flushScheduled = false
    var staleDiscardCount = 0
    var testGate: DispatchSemaphore?

    func recordStaleDiscard() {
        lock.lock()
        staleDiscardCount += 1
        lock.unlock()
    }
}

private enum TranscriptAsyncPrepRunner {
    nonisolated static func enqueue(
        on prepQueue: DispatchQueue,
        coordinator: TranscriptTableCoordinator,
        prepState: TranscriptAsyncPrepState,
        markdownLock: NSLock,
        preformattedCodeStore: TranscriptPreformattedCodeStore,
        segmentStore: TranscriptSegmentAttributedStore,
        gen: UInt64,
        flightKey: TranscriptAsyncPrepState.InFlightKey,
        itemId: String,
        contentHash: UInt64,
        style: TranscriptRenderStyle,
        isAssistant: Bool,
        isStreaming: Bool,
        cachedBlocks: [FfiRenderedBlock]?,
        highlightLanguage: String?,
        body: String,
        renderFn: @escaping @Sendable (String, String) -> [FfiRenderedBlock],
        renderStreamingFn: (@Sendable (String, String, Bool) -> [FfiRenderedBlock])?
    ) {
        let work: @Sendable () -> Void = { [weak coordinator] in
            prepState.lock.lock()
            let gate = prepState.testGate
            prepState.lock.unlock()
            if let gate {
                gate.wait()
                gate.signal()
            }

            let isStillCurrent: @Sendable () -> Bool = {
                prepState.lock.lock()
                defer { prepState.lock.unlock() }
                return prepState.generation == gen && prepState.latestHashByItemId[itemId] == contentHash
            }
            let abortAsStale: @Sendable () -> Void = {
                prepState.lock.lock()
                prepState.inFlightKeys.remove(flightKey)
                prepState.staleDiscardCount += 1
                prepState.lock.unlock()
            }

            guard isStillCurrent() else { abortAsStale(); return }

            var parsedBlocks: [FfiRenderedBlock]?
            var preparedSegments: [TranscriptAssistantSegment]?
            var preformattedCode: [TranscriptCodeBlockKey: NSAttributedString] = [:]

            if isAssistant {
                let blocks: [FfiRenderedBlock]
                if let cachedBlocks {
                    blocks = cachedBlocks
                } else {
                    markdownLock.lock()
                    blocks = if let renderStreamingFn {
                        renderStreamingFn(itemId, body, isStreaming)
                    } else {
                        renderFn(itemId, body)
                    }
                    markdownLock.unlock()
                    parsedBlocks = blocks
                }
                guard isStillCurrent() else { abortAsStale(); return }
                let codeFontSize = CGFloat(style.codeFontSize)
                let codeTenths = Int((codeFontSize * 10).rounded())
                for block in blocks {
                    if case .codeBlock(let lang, let rawCode) = block {
                        guard isStillCurrent() else { abortAsStale(); return }
                        let normalized = TranscriptRowRenderer.normalizeCodeLineEndings(rawCode)
                        let codeHash = TranscriptRowDiff.hashString(normalized)
                        let ck = TranscriptCodeBlockKey(language: lang, codeHash: codeHash, fontTenths: codeTenths, isDark: style.isDark, paletteDigest: style.palette.digest)
                        if preformattedCode[ck] == nil && preformattedCodeStore.peek(for: ck) == nil {
                            preformattedCode[ck] = TranscriptRowRenderer.buildHighlightedCode(
                                normalized,
                                language: lang,
                                fontSize: codeFontSize,
                                style: style
                            )
                        }
                    }
                }
                guard isStillCurrent() else { abortAsStale(); return }
                preparedSegments = TranscriptRowRenderer.buildSegmentsFromBlocks(
                    body: body,
                    blocks: blocks,
                    style: style,
                    segmentStore: segmentStore
                )
            } else {
                let normalized = TranscriptRowRenderer.normalizeCodeLineEndings(body)
                let codeHash = TranscriptRowDiff.hashString(normalized)
                let drawerFontSize = max(CGFloat(style.codeFontSize) - 0.5, 10)
                let ck = TranscriptCodeBlockKey(
                    language: highlightLanguage,
                    codeHash: codeHash,
                    fontTenths: Int((drawerFontSize * 10).rounded()),
                    isDark: style.isDark,
                    paletteDigest: style.palette.digest
                )
                if preformattedCodeStore.peek(for: ck) == nil {
                    preformattedCode[ck] = TranscriptRowRenderer.buildHighlightedCode(
                        normalized,
                        language: highlightLanguage,
                        fontSize: drawerFontSize,
                        style: style
                    )
                }
            }

            guard isStillCurrent() else { abortAsStale(); return }

            let payload = TranscriptAsyncPrepState.CompletedPayload(
                generation: gen, itemId: itemId, contentHash: contentHash, style: style,
                isStreaming: isStreaming, blocks: parsedBlocks, segments: preparedSegments,
                highlights: [:], preformattedCode: preformattedCode
            )
            prepState.lock.lock()
            prepState.inFlightKeys.remove(flightKey)
            prepState.completedPayloads.append(payload)
            let shouldScheduleFlush = !prepState.flushScheduled
            prepState.flushScheduled = true
            prepState.lock.unlock()

            if shouldScheduleFlush {
                DispatchQueue.main.async { [weak coordinator] in
                    MainActor.assumeIsolated { coordinator?.flushCompletedPreparations() }
                }
            }
        }
        prepQueue.async(execute: work)
    }
}

@MainActor
final class TranscriptTableCoordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
    private static let exactTailWindow = 30
    private static let smallThreadThreshold = 80

    weak var tableView: NSTableView?
    weak var scrollView: NSScrollView?
    var renderMarkdown: @Sendable (String, String) -> [FfiRenderedBlock]
    var renderMarkdownStreaming: (@Sendable (String, String, Bool) -> [FfiRenderedBlock])?
    var onPinnedChange: ((Bool) -> Void)?
    var groupWorkItems: Bool = false
    var isThreadRunLive: Bool = false
    var onReusePrompt: ((String) -> Void)?
    var onRevertPrompt: ((String, String?) -> Void)?
    var onForkResponse: ((String, String?) -> Void)?
    var onOpenChildThread: ((String) -> Void)?
    var onFetchStepDetail: ((String) async -> FfiTurnItemDetail?)?
    var formatTimestamp: ((String?) -> String?)?
    var hasMoreHistory: Bool = false
    var isLoadingOlderHistory: Bool = false
    var olderHistoryError: String?
    var onLoadOlderHistory: (() -> Void)?
    var onNearTopChange: ((Bool) -> Void)?
    private var lastReportedNearTop = false
    private(set) var highlightedRowId: ExactItemID?
    private var showAssistantActionBar: Bool { onForkResponse != nil }

    let heightCache: TranscriptHeightCache
    let renderCache: TranscriptRenderCache
    private(set) var entries: [TranscriptRowEntry] = []
    private(set) var style: TranscriptRenderStyle
    private(set) var tailFollow = TranscriptTailFollowState()
    private(set) var fullReloadCount = 0
    private(set) var incrementalUpdateCount = 0
    private(set) var liveReflowCount = 0
    private(set) var widthChangeCount = 0
    private(set) var mainThreadParseCount = 0
    private(set) var lastReloadedIndexes = IndexSet()
    private(set) var lastInsertedIndexes = IndexSet()
    private(set) var lastRemovedIndexes = IndexSet()

    private struct ScrollAnchor {
        let row: Int
        let offsetFromClipTop: CGFloat
    }

    private struct ItemScrollAnchor {
        let itemId: String
        let offsetFromClipTop: CGFloat
    }

    private let prepQueue = DispatchQueue(label: "com.zxcz.transcript.prepare", qos: .userInteractive)
    private let prepState = TranscriptAsyncPrepState()
    private let markdownLock = NSLock()
    var stalePreparationDiscardCount: Int {
        prepState.lock.lock()
        defer { prepState.lock.unlock() }
        return prepState.staleDiscardCount
    }
    private enum PendingApplySource {
        case rows([FfiTranscriptRow])
        case models([ObservableTranscriptRow<FfiTranscriptRow>])
        case store(ThreadRowStore<FfiTranscriptRow>)
    }

    private weak var lastAppliedStore: ThreadRowStore<FfiTranscriptRow>?
    private var lastAppliedStoreStructureVersion: UInt64 = 0
    private var lastAppliedStoreRevision: UInt64 = 0
    private var lastAppliedGroupWorkItems: Bool = false
    private var lastAppliedIsThreadRunLive: Bool = false
    private var entryIndexByRawIndex: [Int] = []
    private var rawRangeByEntryIndex: [Range<Int>] = []

    private var sessionGeneration: UInt64 = 1
    private var sessionFallbackSegments: [String: (style: TranscriptRenderStyle, segments: [TranscriptAssistantSegment])] = [:]
    private var lastExactHeightByItemId: [String: CGFloat] = [:]
    private var expandedOverrides: [String: Bool] = [:]
    private(set) var expandedWorkStepIds = Set<String>()
    private var hydratedStepDetails: [String: FfiTurnItemDetail] = [:]
    private var loadingStepIds = Set<String>()
    private var stickyExpandedThinkingIds: Set<String> = []
    private var pendingInitialApply: (source: PendingApplySource, style: TranscriptRenderStyle)?
    private var pendingRefinementItemIds: Set<String> = []
    private var refinementScheduled = false
    private(set) var lastRefinedRowCount = 0
    var pendingRefinementCount: Int { pendingRefinementItemIds.count }
    private var transientLiveHeights: [String: CGFloat] = [:]
    private var isInTransientLiveResize = false
    private var lastLiveReflowWidth: CGFloat = 0
    private var pendingWidthResizeAnchor: ScrollAnchor?
    private var programmaticScrollDepth = 0
    private var activeAnimatedScrolls = 0
    private var scrollGeneration: UInt64 = 0
    var isProgrammaticScroll: Bool { programmaticScrollDepth > 0 || activeAnimatedScrolls > 0 }
    private var lastContentWidth = 0
    private var previousBoundsMinY: CGFloat = 0
    private var lastScrollMovedUp = false
    private var lastReportedPinned = true
    private var lastScrollToLatestToken = 0
    var initialScrollAnchor: FfiScrollAnchor?
    var onScrollAnchorChanged: ((String?, Bool) -> Void)?
    private var didConsumeInitialScrollAnchor = false
    private var scrollAnchorSaveWorkItem: DispatchWorkItem?
    private var lastPersistedAnchorItemId: String?
    private var lastPersistedPinnedToBottom: Bool?

    init(
        style: TranscriptRenderStyle,
        renderMarkdown: @escaping @Sendable (String, String) -> [FfiRenderedBlock],
        heightCache: TranscriptHeightCache? = nil,
        renderCache: TranscriptRenderCache? = nil,
        onPinnedChange: ((Bool) -> Void)? = nil
    ) {
        self.style = style
        self.renderMarkdown = renderMarkdown
        self.heightCache = heightCache ?? .shared
        self.renderCache = renderCache ?? .shared
        self.onPinnedChange = onPinnedChange
        super.init()
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    private func syncBackdropAppearance(for targetStyle: TranscriptRenderStyle, redraw: Bool = false) {
        let bg = targetStyle.palette.canvas.nsColor
        scrollView?.appearance = NSAppearance(named: targetStyle.isDark ? .darkAqua : .aqua)
        scrollView?.drawsBackground = true
        scrollView?.backgroundColor = bg
        tableView?.backgroundColor = bg
        if redraw {
            tableView?.needsDisplay = true
        }
    }

    func attach(tableView: NSTableView, scrollView: NSScrollView) {
        NotificationCenter.default.removeObserver(self)
        self.tableView = tableView; self.scrollView = scrollView
        tableView.refusesFirstResponder = true; tableView.focusRingType = .none; tableView.allowsEmptySelection = true
        tableView.delegate = self; tableView.dataSource = self
        syncBackdropAppearance(for: style)
        scrollView.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(clipViewBoundsDidChange(_:)),
            name: NSView.boundsDidChangeNotification,
            object: scrollView.contentView
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(preferredScrollerStyleDidChange(_:)),
            name: NSScroller.preferredScrollerStyleDidChangeNotification,
            object: nil
        )
        if let tsv = scrollView as? TranscriptScrollView {
            tsv.seedInitialWidthIfAvailable()
            tsv.onInitialWidthResolved = { [weak self] in self?.handleInitialWidthResolved($0) }
            tsv.turnScrubber.onSelectRow = { [weak self] rowIdx in
                self?.jumpToRowFromScrubber(rowIdx)
            }
            tsv.onUserScrollInterrupt = { [weak self] in self?.cancelAnimatedScroll() }
            tsv.onLiveWidthChange = { [weak self] in self?.handleLiveWidthChange($0) }
            tsv.onWidthChange = { [weak self] in self?.handleWidthChange($0) }
            tsv.onViewportResizePass = { [weak self] performResize in
                guard let self else { performResize(); return }
                let wasPinned = self.tailFollow.isPinnedToBottom
                let prevContentH = self.scrollView?.contentView.bounds.height ?? 0
                let prevContentW = self.scrollView?.contentSize.width ?? 0
                let preResizeAnchor = (!wasPinned && self.pendingWidthResizeAnchor == nil && !self.entries.isEmpty)
                    ? self.captureVisibleScrollAnchor()
                    : nil
                self.withProgrammaticScroll {
                    performResize()
                    let nextContentW = self.scrollView?.contentSize.width ?? 0
                    if let preResizeAnchor, prevContentW > 1, nextContentW > 1, abs(nextContentW - prevContentW) > 0.5 {
                        self.pendingWidthResizeAnchor = preResizeAnchor
                    }
                    let nextContentH = self.scrollView?.contentView.bounds.height ?? 0
                    if prevContentH > 1, nextContentH > 1, abs(nextContentH - prevContentH) > 0.5, !self.entries.isEmpty {
                        if wasPinned {
                            self.scrollToBottomImmediate()
                        } else {
                            self.recheckPinnedAfterClamp(docShrankOrViewportGrew: nextContentH > prevContentH + 0.5)
                        }
                    }
                }
            }
        }
        if hasResolvedWidth {
            let cw = currentContentWidth()
            lastContentWidth = Int(cw.rounded())
            lastLiveReflowWidth = cw
        } else {
            lastContentWidth = 0
            lastLiveReflowWidth = 0
        }
    }

    var hasResolvedWidth: Bool {
        if let scrollView { return scrollView.contentSize.width > 1 }
        return (tableView?.bounds.width ?? 0) > 1
    }

    func handleInitialWidthResolved(_ tableWidth: CGFloat) {
        let cw = TranscriptLayoutMetrics.contentWidth(forTableWidth: tableWidth)
        lastContentWidth = Int(cw.rounded())
        lastLiveReflowWidth = cw
        if let pending = pendingInitialApply {
            pendingInitialApply = nil
            switch pending.source {
            case .rows(let rows): apply(rows: rows, style: pending.style)
            case .models(let models): apply(models: models, style: pending.style)
            case .store(let store): apply(rowStore: store, style: pending.style)
            }
        }
    }

    @objc private func preferredScrollerStyleDidChange(_ notification: Notification) {
        let legacy = NSScroller.preferredScrollerStyle == .legacy
        guard legacy != style.legacyScrollers else { return }
        let nextStyle = TranscriptRenderStyle(
            isDark: style.isDark,
            accentPreset: style.accentPreset,
            proseFontSize: style.proseFontSize,
            codeFontSize: style.codeFontSize,
            expandThinkingByDefault: style.expandThinkingByDefault,
            showCodeLineNumbers: style.showCodeLineNumbers,
            legacyScrollers: legacy,
            palette: style.palette,
            themeId: style.themeId,
            themeRevision: style.themeRevision
        )
        applyDiff(nextEntries: entries, changes: .noChange, style: nextStyle)
    }

    func isExpanded(for row: FfiTranscriptRow) -> Bool {
        if let override = expandedOverrides[row.itemId] { return override }
        if row.itemType == "reasoning" {
            return row.streaming || stickyExpandedThinkingIds.contains(row.itemId) || style.expandThinkingByDefault
        }
        return false
    }

    func isExpanded(for entry: TranscriptRowEntry) -> Bool {
        if let override = expandedOverrides[entry.itemId] { return override }
        if entry.row.itemType == "user_message",
           let highlightedRowId,
           highlightedRowId == ExactItemID(entry.itemId) {
            return true
        }
        if let wg = entry.workGroup {
            if wg.hasPendingApprovalStep {
                return true
            }
            if let highlightedRowId, wg.rowExactIds.contains(highlightedRowId) {
                return true
            }
        }
        return isExpanded(for: entry.row)
    }

    private func refreshTurnScrubber() {
        guard let tsv = scrollView as? TranscriptScrollView else { return }
        var markers: [TranscriptTurnScrubberView.TurnMarker] = []
        for (idx, entry) in entries.enumerated() {
            let t = entry.row.itemType
            guard t == "user_message" || t == "assistant_message" || t == "proposed_plan" else { continue }
            let preview = TranscriptRowRenderer.previewLine(for: entry.row, maxCharacters: 48) ?? (t == "user_message" ? "User message" : "Assistant response")
            markers.append(TranscriptTurnScrubberView.TurnMarker(rowIndex: idx, isUser: t == "user_message", snippet: preview))
        }
        let activeRow = currentTopVisibleRowIndex()
        tsv.turnScrubber.configure(
            markers: markers,
            activeRowIndex: activeRow,
            isDark: style.isDark,
            accent: style.accentNSColor
        )
        tsv.needsLayout = true
    }

    private func currentTopVisibleRowIndex() -> Int {
        guard let tableView, let scrollView, !entries.isEmpty else { return -1 }
        let clipRect = tableView.convert(scrollView.contentView.bounds, from: scrollView.contentView)
            .intersection(tableView.bounds)
        guard !clipRect.isEmpty else { return -1 }
        let vis = tableView.rows(in: clipRect)
        guard vis.location >= 0, vis.length > 0 else { return -1 }
        return min(entries.count - 1, vis.location + max(0, vis.length / 2))
    }

    private func jumpToRowFromScrubber(_ rowIndex: Int) {
        guard rowIndex >= 0, rowIndex < entries.count, let tableView, let scrollView else { return }
        cancelAnimatedScroll()
        tailFollow.unpinForRestoredAnchor()
        reportPinnedIfNeeded(false)
        tableView.tile()
        let rect = tableView.rect(ofRow: rowIndex)
        let targetY = min(bottomOriginY(), max(-scrollView.contentInsets.top, rect.minY - 12))
        withProgrammaticScroll {
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: targetY))
            scrollView.reflectScrolledClipView(scrollView.contentView)
            previousBoundsMinY = scrollView.contentView.bounds.minY
        }
        (scrollView as? TranscriptScrollView)?.turnScrubber.updateActiveRow(rowIndex)
    }

    func updateHighlightedRowId(_ nextId: ExactItemID?) {
        guard nextId != highlightedRowId else { return }
        let prevId = highlightedRowId
        highlightedRowId = nextId
        guard let tableView, !entries.isEmpty else { return }

        var affected = IndexSet()
        var targetIdx: Int?
        for (idx, entry) in entries.enumerated() {
            if let prevId, entry.contains(exactId: prevId) {
                affected.insert(idx)
            }
            if let nextId, entry.contains(exactId: nextId) {
                affected.insert(idx)
                targetIdx = idx
            }
        }
        if !affected.isEmpty && tableView.numberOfColumns > 0 {
            withProgrammaticScroll {
                withoutAnimation {
                    reconfigureMountedCellsAndNoteHeights(affected, in: tableView)
                }
            }
        }
        if let targetIdx {
            scrollToRowCentered(targetIdx)
        }
    }

    func scrollToRowCentered(_ row: Int) {
        guard let tableView, let scrollView, row >= 0, row < entries.count else { return }
        cancelAnimatedScroll()
        if tailFollow.isPinnedToBottom {
            let docH = tableView.frame.height
            let vpH = scrollView.contentView.bounds.height
            if docH + scrollView.contentInsets.bottom > vpH + 1 {
                _ = tailFollow.observeScroll(
                    visibleMaxY: 0,
                    documentHeight: docH,
                    viewportHeight: vpH,
                    bottomInset: scrollView.contentInsets.bottom,
                    isProgrammaticScroll: false,
                    movedUp: true
                )
                reportPinnedIfNeeded(tailFollow.isPinnedToBottom)
            }
        }
        withProgrammaticScroll {
            tableView.tile()
            let rect = tableView.rect(ofRow: row)
            let vpH = scrollView.contentView.bounds.height
            let centeredY = rect.midY - vpH / 2
            let clampedY = min(bottomOriginY(), max(-scrollView.contentInsets.top, centeredY))
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: clampedY))
            scrollView.reflectScrolledClipView(scrollView.contentView)
            previousBoundsMinY = scrollView.contentView.bounds.minY
            lastScrollMovedUp = false
        }
    }

    func currentContentWidth() -> CGFloat {
        let sw = scrollView?.contentSize.width ?? 0, tw = tableView?.bounds.width ?? 0
        return TranscriptLayoutMetrics.contentWidth(forTableWidth: sw > 1 ? sw : tw)
    }

    private func resetStoreFastPathTracking() {
        lastAppliedStore = nil
        entryIndexByRawIndex.removeAll(keepingCapacity: true)
        rawRangeByEntryIndex.removeAll(keepingCapacity: true)
    }

    func apply(rowStore: ThreadRowStore<FfiTranscriptRow>, style nextStyle: TranscriptRenderStyle) {
        if tableView != nil && !hasResolvedWidth {
            let lookChanged = style.lookSignature != nextStyle.lookSignature
            if lookChanged { syncBackdropAppearance(for: nextStyle, redraw: true) }
            pendingInitialApply = (source: .store(rowStore), style: nextStyle)
            return
        }
        pendingInitialApply = nil

        if lastAppliedStore === rowStore,
           lastAppliedGroupWorkItems == groupWorkItems,
           lastAppliedIsThreadRunLive == isThreadRunLive,
           entryIndexByRawIndex.count == rowStore.rows.count,
           rawRangeByEntryIndex.count == entries.count,
           let dirtyRawIndices = rowStore.inPlaceMutatedIndices(
               sinceRevision: lastAppliedStoreRevision,
               expectedStructureVersion: lastAppliedStoreStructureVersion
           ) {
            if dirtyRawIndices.isEmpty {
                applyDiff(nextEntries: entries, changes: .noChange, style: nextStyle)
                return
            }

            var classificationStable = true
            var dirtyEntryIndices = IndexSet()
            for rawIdx in dirtyRawIndices {
                guard rawIdx < rowStore.rows.count else { classificationStable = false; break }
                let itemType = rowStore.rows[rawIdx].row.itemType
                let mappedEntryIdx = entryIndexByRawIndex[rawIdx]
                if groupWorkItems {
                    let isHidden = TranscriptWorkGroupInfo.isHiddenTimelineItemType(itemType)
                    if mappedEntryIdx < 0 {
                        if !isHidden { classificationStable = false; break }
                        continue
                    }
                    if isHidden { classificationStable = false; break }
                    let isWork = TranscriptWorkGroupInfo.isWorkItemType(itemType)
                    let wasWork = entries[mappedEntryIdx].workGroup != nil
                    if isWork != wasWork { classificationStable = false; break }
                }
                if mappedEntryIdx >= 0 {
                    dirtyEntryIndices.insert(mappedEntryIdx)
                }
            }

            if classificationStable {
                var nextEntries = entries
                var updated = IndexSet()
                for entryIdx in dirtyEntryIndices {
                    let prev = entries[entryIdx]
                    let rawRange = rawRangeByEntryIndex[entryIdx]
                    if prev.workGroup != nil {
                        var groupModels: [ObservableTranscriptRow<FfiTranscriptRow>] = []
                        groupModels.reserveCapacity(rawRange.count)
                        for rawIdx in rawRange {
                            let model = rowStore.rows[rawIdx]
                            if !TranscriptWorkGroupInfo.isHiddenTimelineItemType(model.row.itemType) {
                                groupModels.append(model)
                            }
                        }
                        guard !groupModels.isEmpty else { classificationStable = false; break }
                        let trailingLive = (entryIdx == entries.count - 1) && isThreadRunLive
                        if let wg = prev.workGroup, wg.matches(models: groupModels, isTrailingLiveRun: trailingLive) {
                            continue
                        }
                        let rebuilt = TranscriptWorkGroupInfo.makeEntry(models: groupModels, isTrailingLiveRun: trailingLive)
                        if rebuilt.contentHash != prev.contentHash {
                            nextEntries[entryIdx] = rebuilt
                            updated.insert(entryIdx)
                        }
                    } else {
                        let model = rowStore.rows[rawRange.lowerBound]
                        if !TranscriptRowDiff.isUnchanged(prev, model) {
                            nextEntries[entryIdx] = TranscriptRowEntry(model: model)
                            updated.insert(entryIdx)
                        }
                    }
                }
                if classificationStable {
                    lastAppliedStoreRevision = rowStore.mutationRevision
                    let changes: TranscriptRowChangeSet = updated.isEmpty
                        ? .noChange
                        : .incremental(removed: IndexSet(), inserted: IndexSet(), updated: updated)
                    applyDiff(nextEntries: nextEntries, changes: changes, style: nextStyle)
                    return
                }
            }
        }

        let built = TranscriptWorkGroupInfo.buildEntriesWithMapping(
            from: rowStore.rows,
            reusing: entries,
            groupWorkItems: groupWorkItems,
            isThreadRunLive: isThreadRunLive
        )
        let (nextEntries, changes) = TranscriptRowDiff.diffEntries(from: entries, to: built.entries)
        lastAppliedStore = rowStore
        lastAppliedStoreStructureVersion = rowStore.structureVersion
        lastAppliedStoreRevision = rowStore.mutationRevision
        lastAppliedGroupWorkItems = groupWorkItems
        lastAppliedIsThreadRunLive = isThreadRunLive
        entryIndexByRawIndex = built.entryIndexByRawIndex
        rawRangeByEntryIndex = built.rawRangeByEntryIndex
        applyDiff(nextEntries: nextEntries, changes: changes, style: nextStyle)
    }

    func apply(models next: [ObservableTranscriptRow<FfiTranscriptRow>], style nextStyle: TranscriptRenderStyle) {
        if tableView != nil && !hasResolvedWidth {
            let lookChanged = style.lookSignature != nextStyle.lookSignature
            if lookChanged { syncBackdropAppearance(for: nextStyle, redraw: true) }
            pendingInitialApply = (source: .models(next), style: nextStyle)
            return
        }
        pendingInitialApply = nil
        resetStoreFastPathTracking()
        let nextEntries: [TranscriptRowEntry]
        let changes: TranscriptRowChangeSet
        if groupWorkItems {
            let grouped = TranscriptWorkGroupInfo.buildEntries(from: next, reusing: entries, isThreadRunLive: isThreadRunLive)
            (nextEntries, changes) = TranscriptRowDiff.diffEntries(from: entries, to: grouped)
        } else {
            (nextEntries, changes) = TranscriptRowDiff.diff(from: entries, to: next)
        }
        applyDiff(nextEntries: nextEntries, changes: changes, style: nextStyle)
    }

    func apply(rows next: [FfiTranscriptRow], style nextStyle: TranscriptRenderStyle) {
        if tableView != nil && !hasResolvedWidth {
            let lookChanged = style.lookSignature != nextStyle.lookSignature
            if lookChanged { syncBackdropAppearance(for: nextStyle, redraw: true) }
            pendingInitialApply = (source: .rows(next), style: nextStyle)
            return
        }
        pendingInitialApply = nil
        resetStoreFastPathTracking()
        let nextEntries: [TranscriptRowEntry]
        let changes: TranscriptRowChangeSet
        if groupWorkItems {
            let grouped = TranscriptWorkGroupInfo.buildEntries(from: next, isThreadRunLive: isThreadRunLive)
            (nextEntries, changes) = TranscriptRowDiff.diffEntries(from: entries, to: grouped)
        } else {
            (nextEntries, changes) = TranscriptRowDiff.diff(from: entries, to: next)
        }
        applyDiff(nextEntries: nextEntries, changes: changes, style: nextStyle)
    }

    private func fallbackSegmentsForSession(itemId: String) -> [TranscriptAssistantSegment]? {
        guard let saved = sessionFallbackSegments[itemId], saved.style == style else { return nil }
        return saved.segments
    }

    private func recordSessionFallbackSegments(_ segments: [TranscriptAssistantSegment], forItemId itemId: String) {
        guard !segments.isEmpty else { return }
        if sessionFallbackSegments.count >= 64 && sessionFallbackSegments[itemId] == nil {
            sessionFallbackSegments.removeAll(keepingCapacity: true)
        }
        sessionFallbackSegments[itemId] = (style: style, segments: segments)
    }

    private func applyDiff(
        nextEntries: [TranscriptRowEntry],
        changes: TranscriptRowChangeSet,
        style nextStyle: TranscriptRenderStyle
    ) {
        switch changes {
        case .incremental(_, let inserted, let updated):
            for i in inserted where i < nextEntries.count {
                let entry = nextEntries[i]
                if entry.row.itemType == "reasoning" && entry.row.streaming {
                    stickyExpandedThinkingIds.insert(entry.itemId)
                }
            }
            for i in updated where i < nextEntries.count {
                let entry = nextEntries[i]
                if entry.row.itemType == "reasoning" && entry.row.streaming {
                    stickyExpandedThinkingIds.insert(entry.itemId)
                }
            }
        case .reloadAll:
            for entry in nextEntries where entry.row.itemType == "reasoning" && entry.row.streaming {
                stickyExpandedThinkingIds.insert(entry.itemId)
            }
        case .noChange:
            break
        }

        let prevStyle = style
        let fontChanged = prevStyle.fontScale != nextStyle.fontScale
        let lookChanged = prevStyle.lookSignature != nextStyle.lookSignature
        let thinkingChanged = prevStyle.expandThinkingByDefault != nextStyle.expandThinkingByDefault
        let styleChanged = fontChanged || lookChanged || thinkingChanged

        style = nextStyle
        if lookChanged { syncBackdropAppearance(for: nextStyle, redraw: true) }

        let prevEntries = entries
        guard let tableView else { entries = nextEntries; return }

        if fontChanged || lookChanged {
            sessionFallbackSegments.removeAll(keepingCapacity: true)
        }
        if fontChanged || thinkingChanged {
            lastExactHeightByItemId.removeAll(keepingCapacity: true)
        }

        if changes == .noChange && !styleChanged {
            if !tailFollow.hasInitializedScroll && !entries.isEmpty {
                withProgrammaticScroll {
                    if !applyInitialPersistedScrollAnchorIfNeeded() {
                        scrollToBottomImmediate()
                    }
                    tailFollow.markInitialScrollDone()
                }
            }
            return
        }

        let wasPinned = tailFollow.isPinnedToBottom
        let prevDocH = tableView.frame.height
        let styleAnchor = (!wasPinned && (fontChanged || thinkingChanged)) ? captureVisibleScrollAnchor() : nil
        let itemAnchor = (!wasPinned && !prevEntries.isEmpty) ? captureVisibleItemScrollAnchor() : nil
        withProgrammaticScroll {
            switch changes {
            case .noChange:
                applyStyleOnlyChanges(in: tableView, fontChanged: fontChanged, lookChanged: lookChanged, thinkingChanged: thinkingChanged)
                if wasPinned && (fontChanged || thinkingChanged) {
                    scrollToBottomImmediate()
                } else if !wasPinned {
                    if fontChanged || thinkingChanged { restoreVisibleScrollAnchor(styleAnchor) }
                    recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
                }

            case .reloadAll:
                var isThreadSwitch = false
                if !prevEntries.isEmpty {
                    let prevIds = Set(prevEntries.map(\.itemId))
                    if !nextEntries.contains(where: { prevIds.contains($0.itemId) }) {
                        isThreadSwitch = true
                        scrollGeneration &+= 1
                        activeAnimatedScrolls = 0
                        tailFollow.resetForThreadSwitch()
                        expandedOverrides.removeAll(keepingCapacity: true)
                        expandedWorkStepIds.removeAll(keepingCapacity: true)
                        hydratedStepDetails.removeAll(keepingCapacity: true)
                        loadingStepIds.removeAll(keepingCapacity: true)
                        stickyExpandedThinkingIds.removeAll(keepingCapacity: true)
                        for entry in nextEntries where entry.row.itemType == "reasoning" && entry.row.streaming {
                            stickyExpandedThinkingIds.insert(entry.itemId)
                        }
                        reportPinnedIfNeeded(true)
                        reportNearTopIfNeeded(false)
                    }
                }
                sessionGeneration &+= 1
                sessionFallbackSegments.removeAll(keepingCapacity: true)
                pendingRefinementItemIds.removeAll()
                transientLiveHeights.removeAll(keepingCapacity: true)
                pendingWidthResizeAnchor = nil
                lastExactHeightByItemId.removeAll(keepingCapacity: true)
                prepState.lock.lock()
                prepState.generation &+= 1
                prepState.latestHashByItemId.removeAll(keepingCapacity: true)
                prepState.inFlightKeys.removeAll(keepingCapacity: true)
                prepState.completedPayloads.removeAll(keepingCapacity: true)
                for e in nextEntries { prepState.latestHashByItemId[e.itemId] = e.contentHash }
                prepState.lock.unlock()
                entries = nextEntries
                fullReloadCount += 1
                lastRemovedIndexes = IndexSet(); lastInsertedIndexes = IndexSet(); lastReloadedIndexes = IndexSet()
                tableView.reloadData()
                if (isThreadSwitch || wasPinned || !tailFollow.hasInitializedScroll) && !nextEntries.isEmpty {
                    if !applyInitialPersistedScrollAnchorIfNeeded() {
                        scrollToBottomImmediate()
                    }
                    tailFollow.markInitialScrollDone()
                } else if !wasPinned && !nextEntries.isEmpty {
                    restoreVisibleItemScrollAnchor(itemAnchor)
                    tableView.tile()
                    recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
                }
                scheduleAsyncPreparationForRows(availableAndPreparedRowIndexes(in: tableView))
                refreshTurnScrubber()

            case .incremental(let removed, let inserted, let updated):
                var removedIds: [String] = []
                for i in removed where i < prevEntries.count {
                    let id = prevEntries[i].itemId
                    removedIds.append(id)
                    heightCache.invalidate(itemId: id)
                    renderCache.invalidate(itemId: id)
                    sessionFallbackSegments.removeValue(forKey: id)
                    pendingRefinementItemIds.remove(id)
                    transientLiveHeights.removeValue(forKey: id)
                    lastExactHeightByItemId.removeValue(forKey: id)
                    expandedOverrides.removeValue(forKey: id)
                    stickyExpandedThinkingIds.remove(id)
                }
                prepState.lock.lock()
                for id in removedIds { prepState.latestHashByItemId.removeValue(forKey: id) }
                for i in updated where i < nextEntries.count {
                    prepState.latestHashByItemId[nextEntries[i].itemId] = nextEntries[i].contentHash
                }
                for i in inserted where i < nextEntries.count {
                    prepState.latestHashByItemId[nextEntries[i].itemId] = nextEntries[i].contentHash
                }
                prepState.lock.unlock()

                for i in updated where i < nextEntries.count {
                    let entry = nextEntries[i]
                    heightCache.invalidate(itemId: entry.itemId)
                    pendingRefinementItemIds.remove(entry.itemId)
                    if isInTransientLiveResize {
                        let exp = isExpanded(for: entry)
                        if renderCache.hasPreparedContent(for: entry, style: style, expanded: exp) {
                            transientLiveHeights[entry.itemId] = TranscriptRowRenderer.computeExactHeight(
                                entry: entry, contentWidth: lastLiveReflowWidth, style: style, expanded: exp,
                                showAssistantActionBar: showAssistantActionBar,
                                renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
                            )
                        } else {
                            transientLiveHeights[entry.itemId] = TranscriptRowRenderer.estimateHeight(
                                entry: entry, contentWidth: lastLiveReflowWidth, style: style, expanded: exp,
                                showAssistantActionBar: showAssistantActionBar
                            )
                            scheduleAsyncPreparation(for: entry, expanded: exp)
                        }
                    } else {
                        transientLiveHeights.removeValue(forKey: entry.itemId)
                    }
                }
                if isInTransientLiveResize {
                    for i in inserted where i < nextEntries.count {
                        let entry = nextEntries[i]
                        let exp = isExpanded(for: entry)
                        if renderCache.hasPreparedContent(for: entry, style: style, expanded: exp) {
                            transientLiveHeights[entry.itemId] = TranscriptRowRenderer.computeExactHeight(
                                entry: entry, contentWidth: lastLiveReflowWidth, style: style, expanded: exp,
                                showAssistantActionBar: showAssistantActionBar,
                                renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
                            )
                        } else {
                            transientLiveHeights[entry.itemId] = TranscriptRowRenderer.estimateHeight(
                                entry: entry, contentWidth: lastLiveReflowWidth, style: style, expanded: exp,
                                showAssistantActionBar: showAssistantActionBar
                            )
                            scheduleAsyncPreparation(for: entry, expanded: exp)
                        }
                    }
                }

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
                    if lookChanged || fontChanged { reloadSet.formUnion(availableAndPreparedRowIndexes(in: tableView)) }
                    if thinkingChanged { reloadSet.formUnion(defaultThinkingRowIndexes()) }
                    if nextEntries.isEmpty { reloadSet.removeAll() } else { reloadSet.formIntersection(IndexSet(integersIn: 0..<nextEntries.count)) }
                    if !reloadSet.isEmpty && tableView.numberOfColumns > 0 {
                        reconfigureMountedCellsAndNoteHeights(reloadSet, in: tableView)
                    }
                    if fontChanged && !nextEntries.isEmpty {
                        tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<nextEntries.count))
                    }
                }
                if wasPinned && !nextEntries.isEmpty {
                    scrollToBottomImmediate()
                    tailFollow.markInitialScrollDone()
                } else if !wasPinned && !nextEntries.isEmpty {
                    if !inserted.isEmpty || !removed.isEmpty {
                        restoreVisibleItemScrollAnchor(itemAnchor)
                    } else if fontChanged || thinkingChanged {
                        restoreVisibleScrollAnchor(styleAnchor)
                    }
                    tableView.tile()
                    recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
                }
                if !inserted.isEmpty {
                    scheduleAsyncPreparationForRows(inserted.intersection(availableAndPreparedRowIndexes(in: tableView)))
                }
                if !inserted.isEmpty || !removed.isEmpty {
                    refreshTurnScrubber()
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
        if animated, scrollView.window != nil {
            previousBoundsMinY = scrollView.contentView.bounds.minY
            lastScrollMovedUp = false
            activeAnimatedScrolls += 1
            let gen = scrollGeneration
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.16; ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                scrollView.contentView.animator().setBoundsOrigin(NSPoint(x: 0, y: targetY))
            }, completionHandler: { [weak self] in
                if Thread.isMainThread {
                    MainActor.assumeIsolated { self?.completeAnimatedScroll(generation: gen) }
                } else {
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated { self?.completeAnimatedScroll(generation: gen) }
                    }
                }
            })
        } else {
            withProgrammaticScroll {
                scrollView.contentView.scroll(to: NSPoint(x: 0, y: targetY))
                scrollView.reflectScrolledClipView(scrollView.contentView)
                previousBoundsMinY = scrollView.contentView.bounds.minY
                lastScrollMovedUp = false
            }
        }
    }

    func cancelAnimatedScroll() {
        guard activeAnimatedScrolls > 0 else { return }
        scrollGeneration &+= 1
        activeAnimatedScrolls = 0
        if let sv = scrollView {
            let liveOrigin = sv.contentView.layer?.presentation()?.bounds.origin ?? sv.contentView.bounds.origin
            sv.contentView.layer?.removeAllAnimations()
            withProgrammaticScroll {
                withoutAnimation {
                    sv.contentView.animator().setBoundsOrigin(NSPoint(x: 0, y: liveOrigin.y))
                    sv.contentView.scroll(to: NSPoint(x: 0, y: liveOrigin.y))
                    sv.reflectScrolledClipView(sv.contentView)
                }
            }
            previousBoundsMinY = sv.contentView.bounds.minY
        }
    }

    private func completeAnimatedScroll(generation gen: UInt64) {
        guard scrollGeneration == gen else { return }
        activeAnimatedScrolls = max(0, activeAnimatedScrolls - 1)
        if tailFollow.isPinnedToBottom, !entries.isEmpty {
            withProgrammaticScroll { scrollToBottomImmediate() }
        } else if let sv = scrollView {
            sv.reflectScrolledClipView(sv.contentView)
            previousBoundsMinY = sv.contentView.bounds.minY
            lastScrollMovedUp = false
        }
    }

    /// Reflows only currently visible/prepared rows during live drag without polluting the persistent height cache.
    func handleLiveWidthChange(_ tableWidth: CGFloat) {
        let liveWidth = TranscriptLayoutMetrics.contentWidth(forTableWidth: tableWidth)
        guard abs(liveWidth - lastLiveReflowWidth) >= 12 else { return }
        lastLiveReflowWidth = liveWidth
        guard let tableView, !entries.isEmpty else { return }
        isInTransientLiveResize = true
        liveReflowCount += 1

        let liveRows = availableAndPreparedRowIndexes(in: tableView)
        guard !liveRows.isEmpty else { return }
        let wasPinned = tailFollow.isPinnedToBottom
        let prevDocH = tableView.frame.height
        let anchor = wasPinned ? nil : (pendingWidthResizeAnchor ?? captureVisibleScrollAnchor())
        transientLiveHeights.removeAll(keepingCapacity: true)
        for row in liveRows where row < entries.count {
            let entry = entries[row]
            let exp = isExpanded(for: entry)
            if renderCache.hasPreparedContent(for: entry, style: style, expanded: exp) {
                transientLiveHeights[entry.itemId] = TranscriptRowRenderer.computeExactHeight(
                    entry: entry, contentWidth: liveWidth, style: style, expanded: exp,
                    showAssistantActionBar: showAssistantActionBar,
                    renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
                )
            } else {
                transientLiveHeights[entry.itemId] = TranscriptRowRenderer.estimateHeight(
                    entry: entry, contentWidth: liveWidth, style: style, expanded: exp,
                    showAssistantActionBar: showAssistantActionBar
                )
                scheduleAsyncPreparation(for: entry, expanded: exp)
            }
        }
        withProgrammaticScroll {
            withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: liveRows) }
            if wasPinned {
                scrollToBottomImmediate()
            } else {
                restoreVisibleScrollAnchor(anchor)
                recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
            }
        }
    }

    func handleWidthChange(_ tableWidth: CGFloat) {
        let hadLiveResize = isInTransientLiveResize
        let bucket = Int(TranscriptLayoutMetrics.contentWidth(forTableWidth: tableWidth).rounded())
        guard bucket != lastContentWidth || hadLiveResize else {
            pendingWidthResizeAnchor = nil
            return
        }
        let wasPinned = tailFollow.isPinnedToBottom
        let anchor = wasPinned ? nil : (pendingWidthResizeAnchor ?? captureVisibleScrollAnchor())
        pendingWidthResizeAnchor = nil
        let prevDocH = tableView?.frame.height ?? 0

        isInTransientLiveResize = false
        transientLiveHeights.removeAll(keepingCapacity: false)
        lastLiveReflowWidth = CGFloat(bucket)
        lastContentWidth = bucket
        widthChangeCount += 1
        pendingRefinementItemIds.removeAll()
        lastExactHeightByItemId.removeAll(keepingCapacity: true)
        guard let tableView, !entries.isEmpty else { return }
        let width = CGFloat(bucket)
        let liveRows = availableAndPreparedRowIndexes(in: tableView)
        for row in liveRows where row < entries.count {
            let entry = entries[row]
            let exp = isExpanded(for: entry)
            if renderCache.hasPreparedContent(for: entry, style: style, expanded: exp) {
                let h = TranscriptRowRenderer.measureHeight(
                    for: entry, contentWidth: width, style: style, expanded: exp,
                    showAssistantActionBar: showAssistantActionBar,
                    renderMarkdown: guardedRenderMarkdown, heightCache: heightCache, renderCache: renderCache
                )
                lastExactHeightByItemId[entry.itemId] = h
            } else {
                scheduleAsyncPreparation(for: entry, expanded: exp)
            }
        }
        withProgrammaticScroll {
            withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<entries.count)) }
            if wasPinned {
                scrollToBottomImmediate()
            } else {
                restoreVisibleScrollAnchor(anchor)
                recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
            }
        }
    }

    func toggleExpanded(itemId: String) {
        guard let idx = entries.firstIndex(where: { $0.itemId == itemId }) else { return }
        let nextExpanded = !isExpanded(for: entries[idx])
        expandedOverrides[itemId] = nextExpanded
        lastExactHeightByItemId.removeValue(forKey: itemId)
        guard let tableView, tableView.numberOfColumns > 0 else { return }
        let h = TranscriptRowRenderer.measureHeight(
            for: entries[idx], contentWidth: currentContentWidth(), style: style, expanded: nextExpanded,
            showAssistantActionBar: showAssistantActionBar,
            renderMarkdown: guardedRenderMarkdown, heightCache: heightCache, renderCache: renderCache
        )
        lastExactHeightByItemId[itemId] = h
        let wasPinned = tailFollow.isPinnedToBottom
        let prevDocH = tableView.frame.height
        withProgrammaticScroll {
            let set = IndexSet(integer: idx)
            withoutAnimation {
                reconfigureMountedCellsAndNoteHeights(set, in: tableView)
            }
            if wasPinned {
                scrollToBottomImmediate()
            } else {
                tableView.tile()
                recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
            }
        }
    }

    func toggleWorkStepExpanded(groupId: String, stepItemId: String) {
        let nowExpanded: Bool
        if expandedWorkStepIds.contains(stepItemId) {
            expandedWorkStepIds.remove(stepItemId)
            nowExpanded = false
        } else {
            expandedWorkStepIds.insert(stepItemId)
            nowExpanded = true
        }
        refreshWorkGroupLayout(groupId: groupId)

        guard nowExpanded,
              hydratedStepDetails[stepItemId] == nil,
              !loadingStepIds.contains(stepItemId),
              let onFetchStepDetail,
              let groupEntry = entries.first(where: { $0.itemId == groupId }),
              let stepRow = groupEntry.workGroup?.rows.first(where: { $0.itemId == stepItemId }),
              TranscriptRowRenderer.workStepNeedsHydration(stepRow) else {
            return
        }

        loadingStepIds.insert(stepItemId)
        refreshWorkGroupLayout(groupId: groupId)
        let expectedGen = sessionGeneration
        Task { @MainActor [weak self] in
            let fetched = await onFetchStepDetail(stepItemId)
            guard let self, self.sessionGeneration == expectedGen else { return }
            self.loadingStepIds.remove(stepItemId)
            if let fetched {
                self.hydratedStepDetails[stepItemId] = fetched
            }
            self.refreshWorkGroupLayout(groupId: groupId)
        }
    }

    private func refreshWorkGroupLayout(groupId: String) {
        guard let idx = entries.firstIndex(where: { $0.itemId == groupId }) else { return }
        heightCache.invalidate(itemId: groupId)
        lastExactHeightByItemId.removeValue(forKey: groupId)
        guard let tableView, tableView.numberOfColumns > 0 else { return }
        let wasPinned = tailFollow.isPinnedToBottom
        let prevDocH = tableView.frame.height
        withProgrammaticScroll {
            let set = IndexSet(integer: idx)
            withoutAnimation {
                reconfigureMountedCellsAndNoteHeights(set, in: tableView)
            }
            if wasPinned {
                scrollToBottomImmediate()
            } else {
                tableView.tile()
                recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
            }
        }
    }

    @objc func clipViewBoundsDidChange(_ notification: Notification) {
        guard let scrollView, let docView = scrollView.documentView else { return }
        let curMinY = scrollView.contentView.bounds.minY
        let effectiveBottom = docView.frame.height + scrollView.contentInsets.bottom
        let distanceFromBottom = effectiveBottom - scrollView.contentView.bounds.maxY
        if activeAnimatedScrolls > 0 && programmaticScrollDepth == 0 {
            if curMinY < previousBoundsMinY - 1.0 && distanceFromBottom > 1.5 {
                scrollGeneration &+= 1
                activeAnimatedScrolls = 0
                scrollView.contentView.layer?.removeAllAnimations()
            } else {
                previousBoundsMinY = max(previousBoundsMinY, curMinY)
            }
        }
        var movedUp = false
        var movedDown = false
        if !isProgrammaticScroll {
            if abs(curMinY - previousBoundsMinY) > 0.5 {
                pendingWidthResizeAnchor = nil
                movedUp = curMinY < previousBoundsMinY
                movedDown = curMinY > previousBoundsMinY
                lastScrollMovedUp = movedUp && distanceFromBottom > 1.5
                previousBoundsMinY = curMinY
            }
        }
        let changed = tailFollow.observeScroll(
            visibleMaxY: scrollView.contentView.bounds.maxY,
            documentHeight: docView.frame.height,
            viewportHeight: scrollView.contentView.bounds.height,
            bottomInset: scrollView.contentInsets.bottom,
            isProgrammaticScroll: isProgrammaticScroll,
            movedUp: movedUp,
            movedDown: movedDown
        )
        if changed { reportPinnedIfNeeded(tailFollow.isPinnedToBottom) }
        let topThreshold = -scrollView.contentInsets.top + 80
        let nearTop = !entries.isEmpty && curMinY <= topThreshold
        reportNearTopIfNeeded(nearTop)
        if !isProgrammaticScroll,
           nearTop,
           movedUp || curMinY <= -scrollView.contentInsets.top + 4,
           hasMoreHistory,
           !isLoadingOlderHistory,
           olderHistoryError == nil {
            onLoadOlderHistory?()
        }
        if !isProgrammaticScroll && !entries.isEmpty {
            scheduleScrollAnchorPersistence()
        }
        if let tsv = scrollView as? TranscriptScrollView, !tsv.turnScrubber.isHidden {
            tsv.turnScrubber.updateActiveRow(currentTopVisibleRowIndex())
        }
    }

    private func applyInitialPersistedScrollAnchorIfNeeded() -> Bool {
        guard !didConsumeInitialScrollAnchor else { return false }
        didConsumeInitialScrollAnchor = true
        guard let anchor = initialScrollAnchor,
              !anchor.pinnedToBottom,
              let targetItemId = anchor.anchorItemId,
              !targetItemId.isEmpty else {
            return false
        }
        guard let rowIndex = entries.firstIndex(where: { $0.itemId == targetItemId }) else {
            return false
        }
        tailFollow.unpinForRestoredAnchor()
        restoreVisibleScrollAnchor(ScrollAnchor(row: rowIndex, offsetFromClipTop: 0))
        reportPinnedIfNeeded(false)
        return true
    }

    private func scheduleScrollAnchorPersistence() {
        guard onScrollAnchorChanged != nil else { return }
        scrollAnchorSaveWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, !self.entries.isEmpty else { return }
            let pinned = self.tailFollow.isPinnedToBottom
            let anchorId = pinned ? nil : self.captureVisibleItemScrollAnchor()?.itemId
            if anchorId == self.lastPersistedAnchorItemId && pinned == self.lastPersistedPinnedToBottom {
                return
            }
            self.lastPersistedAnchorItemId = anchorId
            self.lastPersistedPinnedToBottom = pinned
            self.onScrollAnchorChanged?(anchorId, pinned)
        }
        scrollAnchorSaveWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
    }

    private func reportNearTopIfNeeded(_ nearTop: Bool) {
        guard nearTop != lastReportedNearTop else { return }
        lastReportedNearTop = nearTop
        onNearTopChange?(nearTop)
    }

    func numberOfRows(in tableView: NSTableView) -> Int { entries.count }

    func selectionShouldChange(in tableView: NSTableView) -> Bool { false }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        guard row >= 0, row < entries.count else { return 24 }
        let entry = entries[row]
        if let liveH = transientLiveHeights[entry.itemId] { return liveH }
        let expanded = isExpanded(for: entry)
        let width = currentContentWidth()
        if isInTransientLiveResize {
            return TranscriptRowRenderer.estimateHeight(entry: entry, contentWidth: width, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
        }
        let kind = TranscriptRowKind.classify(entry.row)
        if kind == .workGroup {
            let exact = TranscriptRowRenderer.workGroupExactHeight(
                entry: entry,
                contentWidth: width,
                style: style,
                expanded: expanded,
                expandedStepIds: expandedWorkStepIds,
                hydratedDetails: hydratedStepDetails,
                loadingStepIds: loadingStepIds
            )
            lastExactHeightByItemId[entry.itemId] = exact
            return exact
        }
        let key = TranscriptRowRenderer.cacheKey(for: entry, contentWidth: width, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
        if let cached = heightCache.height(for: key) {
            lastExactHeightByItemId[entry.itemId] = cached
            return cached
        }

        if kind == .assistant {
            if renderCache.hasPreparedContent(for: entry, style: style, expanded: expanded) {
                let exact = TranscriptRowRenderer.computeExactHeight(
                    entry: entry, contentWidth: CGFloat(key.width), style: style, expanded: expanded,
                    showAssistantActionBar: showAssistantActionBar,
                    renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
                )
                heightCache.store(exact, for: key)
                lastExactHeightByItemId[entry.itemId] = exact
                return exact
            }
            if let prevExact = lastExactHeightByItemId[entry.itemId] {
                return prevExact
            }
            return TranscriptRowRenderer.estimateHeight(entry: entry, contentWidth: width, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
        }

        let isFixedOrCheap = kind == .checkpoint
            || kind == .workGroup
            || (!expanded && (kind == .tool || kind == .thinking || kind == .subagent || (kind == .notice && entry.row.itemType != "system_notice")))
        let isNearTail = entries.count <= Self.smallThreadThreshold || row >= entries.count - Self.exactTailWindow
        if isFixedOrCheap || isNearTail {
            let exact = TranscriptRowRenderer.computeExactHeight(
                entry: entry, contentWidth: CGFloat(key.width), style: style, expanded: expanded,
                showAssistantActionBar: showAssistantActionBar,
                renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
            )
            heightCache.store(exact, for: key)
            lastExactHeightByItemId[entry.itemId] = exact
            return exact
        }
        return TranscriptRowRenderer.estimateHeight(entry: entry, contentWidth: width, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard row >= 0, row < entries.count else { return nil }
        let entry = entries[row], item = entry.row
        let expanded = isExpanded(for: entry)
        let width = currentContentWidth()
        let prepared = renderCache.hasPreparedContent(for: entry, style: style, expanded: expanded)
        if !prepared {
            scheduleAsyncPreparation(for: entry, expanded: expanded)
        } else if !isInTransientLiveResize && TranscriptRowKind.classify(item) != .workGroup {
            let key = TranscriptRowRenderer.cacheKey(for: entry, contentWidth: width, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
            if heightCache.peek(for: key) == nil {
                let currentRect = tableView.rect(ofRow: row)
                let currentRowH = currentRect.height > 0
                    ? max(0, currentRect.height - tableView.intercellSpacing.height)
                    : TranscriptRowRenderer.estimateHeight(entry: entry, contentWidth: width, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
                let exact = TranscriptRowRenderer.computeExactHeight(
                    entry: entry, contentWidth: CGFloat(key.width), style: style, expanded: expanded,
                    showAssistantActionBar: showAssistantActionBar,
                    renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
                )
                heightCache.store(exact, for: key)
                lastExactHeightByItemId[entry.itemId] = exact
                if abs(exact - currentRowH) > 0.5 {
                    scheduleHeightRefinement(forItemId: entry.itemId)
                }
            }
        }

        let isHighlighted = highlightedRowId.map { $0 == ExactItemID(item.itemId) } ?? false
        let formattedTs = formatTimestamp?(item.updatedAt ?? item.createdAt)
        let kind = TranscriptRowKind.classify(item), id = kind.identifier
        switch kind {
        case .user:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptUserCellView) ?? TranscriptUserCellView(identifier: id)
            cell.configure(
                row: item,
                style: style,
                expanded: expanded,
                onReusePrompt: onReusePrompt,
                onRevertPrompt: onRevertPrompt,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) }
            )
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        case .assistant:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptAssistantCellView) ?? TranscriptAssistantCellView(identifier: id)
            if prepared {
                cell.configure(
                    entry: entry,
                    style: style,
                    renderMarkdown: guardedRenderMarkdown,
                    renderCache: renderCache,
                    ownerGeneration: sessionGeneration,
                    allowSyncHighlight: false,
                    onForkResponse: onForkResponse,
                    formattedTimestamp: formattedTs
                )
                recordSessionFallbackSegments(cell.segments, forItemId: entry.itemId)
                if cell.hasPlaceholderCodeCard {
                    scheduleAsyncPreparation(for: entry, expanded: expanded)
                }
            } else {
                cell.configurePending(
                    entry: entry,
                    style: style,
                    renderCache: renderCache,
                    ownerGeneration: sessionGeneration,
                    fallbackSegments: fallbackSegmentsForSession(itemId: entry.itemId),
                    onForkResponse: onForkResponse,
                    formattedTimestamp: formattedTs
                )
            }
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        case .thinking:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptThinkingCellView) ?? TranscriptThinkingCellView(identifier: id)
            cell.configure(entry: entry, style: style, expanded: expanded, onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) })
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        case .tool:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptToolCellView) ?? TranscriptToolCellView(identifier: id)
            cell.configure(entry: entry, style: style, expanded: expanded, renderCache: renderCache, allowSyncHighlight: false, onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) })
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        case .subagent:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptSubagentCellView) ?? TranscriptSubagentCellView(identifier: id)
            cell.configure(
                entry: entry,
                style: style,
                expanded: expanded,
                formattedTimestamp: formattedTs,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) },
                onOpenChildThread: onOpenChildThread
            )
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        case .notice:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptNoticeCellView) ?? TranscriptNoticeCellView(identifier: id)
            cell.configure(
                entry: entry,
                style: style,
                expanded: expanded,
                formattedTimestamp: formattedTs,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) }
            )
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        case .workGroup:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptWorkGroupCellView) ?? TranscriptWorkGroupCellView(identifier: id)
            cell.configure(
                entry: entry,
                style: style,
                expanded: expanded,
                highlightedRowId: highlightedRowId,
                expandedStepIds: expandedWorkStepIds,
                hydratedDetails: hydratedStepDetails,
                loadingStepIds: loadingStepIds,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) },
                onToggleStep: { [weak self] gid, sid in self?.toggleWorkStepExpanded(groupId: gid, stepItemId: sid) }
            )
            cell.applySearchHighlight(false, style: style)
            return cell
        case .checkpoint:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptCheckpointCellView) ?? TranscriptCheckpointCellView(identifier: id)
            cell.configure(row: item, style: style)
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        case .error:
            let cell = (tableView.makeView(withIdentifier: id, owner: self) as? TranscriptErrorCellView) ?? TranscriptErrorCellView(identifier: id)
            cell.configure(row: item, style: style)
            cell.applySearchHighlight(isHighlighted, style: style)
            return cell
        }
    }

    private func scheduleHeightRefinement(forItemId itemId: String) {
        pendingRefinementItemIds.insert(itemId)
        guard !refinementScheduled else { return }
        refinementScheduled = true
        DispatchQueue.main.async { [weak self] in self?.flushPendingHeightRefinements() }
    }

    func flushPendingHeightRefinements() {
        refinementScheduled = false
        guard let tableView, let scrollView, !pendingRefinementItemIds.isEmpty, !entries.isEmpty else {
            pendingRefinementItemIds.removeAll()
            return
        }
        let pendingIds = pendingRefinementItemIds
        pendingRefinementItemIds.removeAll()
        var batch = IndexSet()
        for (idx, entry) in entries.enumerated() where pendingIds.contains(entry.itemId) {
            batch.insert(idx)
        }
        guard !batch.isEmpty else { return }
        lastRefinedRowCount = batch.count

        let wasPinned = tailFollow.isPinnedToBottom
        let prevDocH = tableView.frame.height
        let prevMinY = scrollView.contentView.bounds.minY
        let movedUp = lastScrollMovedUp
        var anchorRow: Int?
        var oldAnchorMinY: CGFloat = 0
        var fallbackDeltaAbove: CGFloat = 0

        if !wasPinned {
            let clipRect = tableView.convert(scrollView.contentView.bounds, from: scrollView.contentView)
                .intersection(tableView.bounds)
            if !clipRect.isEmpty {
                let vis = tableView.rows(in: clipRect)
                if vis.location >= 0, vis.length > 0 {
                    let visStart = vis.location
                    let visEnd = min(entries.count, vis.location + vis.length)
                    if visStart < visEnd {
                        let visibleBatch = batch.intersection(IndexSet(integersIn: visStart..<visEnd))
                        let chosen: Int
                        if movedUp, let lastRefined = visibleBatch.last, lastRefined + 1 < visEnd {
                            chosen = lastRefined + 1
                        } else if let firstRefined = visibleBatch.first, let lastRefined = visibleBatch.last {
                            let cleanPrefix = firstRefined - visStart
                            let suffixStart = lastRefined + 1
                            let cleanSuffix = max(0, visEnd - suffixStart)
                            chosen = (cleanSuffix > cleanPrefix && suffixStart < visEnd) ? suffixStart : visStart
                        } else {
                            chosen = visStart
                        }
                        anchorRow = chosen
                        oldAnchorMinY = tableView.rect(ofRow: chosen).minY
                    }
                }
            }
            if anchorRow == nil {
                let spacing = tableView.intercellSpacing.height
                for r in batch {
                    let oldRect = tableView.rect(ofRow: r)
                    if oldRect.maxY <= prevMinY + 1 {
                        let oldRowH = max(0, oldRect.height - spacing)
                        let exact = self.tableView(tableView, heightOfRow: r)
                        fallbackDeltaAbove += (exact - oldRowH)
                    }
                }
            }
        }

        withProgrammaticScroll {
            withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: batch) }
            syncMountedCellFrames(for: batch, in: tableView)
            if wasPinned {
                if activeAnimatedScrolls == 0 {
                    scrollToBottomImmediate()
                }
            } else {
                let delta = anchorRow.map { tableView.rect(ofRow: $0).minY - oldAnchorMinY } ?? fallbackDeltaAbove
                if abs(delta) > 0.5 {
                    let nextY = max(-scrollView.contentInsets.top, prevMinY + delta)
                    scrollView.contentView.scroll(to: NSPoint(x: 0, y: nextY))
                    scrollView.reflectScrolledClipView(scrollView.contentView)
                }
                previousBoundsMinY = scrollView.contentView.bounds.minY
                recheckPinnedAfterClamp(docShrankOrViewportGrew: tableView.frame.height < prevDocH - 0.5)
            }
        }
    }

    private func captureVisibleScrollAnchor() -> ScrollAnchor? {
        guard let tableView, let scrollView, !entries.isEmpty else { return nil }
        let clipBounds = scrollView.contentView.bounds
        let clipRect = tableView.convert(clipBounds, from: scrollView.contentView).intersection(tableView.bounds)
        guard !clipRect.isEmpty else { return nil }
        let vis = tableView.rows(in: clipRect)
        guard vis.location >= 0, vis.length > 0 else { return nil }
        let visStart = vis.location
        let visEnd = min(entries.count, vis.location + vis.length)
        guard visStart < visEnd else { return nil }
        var chosen = visStart
        for r in visStart..<visEnd where tableView.rect(ofRow: r).maxY > clipBounds.minY + 0.5 {
            chosen = r
            break
        }
        return ScrollAnchor(row: chosen, offsetFromClipTop: tableView.rect(ofRow: chosen).minY - clipBounds.minY)
    }

    private func restoreVisibleScrollAnchor(_ anchor: ScrollAnchor?) {
        guard let anchor, anchor.row >= 0, anchor.row < entries.count, let tableView, let scrollView else { return }
        for _ in 0..<2 {
            tableView.tile()
            let newRowMinY = tableView.rect(ofRow: anchor.row).minY
            let targetY = min(bottomOriginY(), max(-scrollView.contentInsets.top, newRowMinY - anchor.offsetFromClipTop))
            if abs(scrollView.contentView.bounds.minY - targetY) <= 0.25 { break }
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: targetY))
            scrollView.reflectScrolledClipView(scrollView.contentView)
        }
        previousBoundsMinY = scrollView.contentView.bounds.minY
    }

    private func captureVisibleItemScrollAnchor() -> ItemScrollAnchor? {
        guard let anchor = captureVisibleScrollAnchor(), anchor.row < entries.count else { return nil }
        return ItemScrollAnchor(itemId: entries[anchor.row].itemId, offsetFromClipTop: anchor.offsetFromClipTop)
    }

    private func restoreVisibleItemScrollAnchor(_ anchor: ItemScrollAnchor?) {
        guard let anchor,
              let newRow = entries.firstIndex(where: { $0.itemId == anchor.itemId }) else { return }
        restoreVisibleScrollAnchor(ScrollAnchor(row: newRow, offsetFromClipTop: anchor.offsetFromClipTop))
    }

    private func recheckPinnedAfterClamp(docShrankOrViewportGrew: Bool) {
        guard !tailFollow.isPinnedToBottom, let scrollView, let tableView else { return }
        tableView.tile()
        let effectiveBottom = tableView.frame.height + scrollView.contentInsets.bottom
        let viewportH = scrollView.contentView.bounds.height
        let visibleMaxY = scrollView.contentView.bounds.maxY
        let fitsInViewport = effectiveBottom <= viewportH + 1
        let clampedToBottom = docShrankOrViewportGrew && (effectiveBottom - visibleMaxY) <= 2.0
        if (fitsInViewport || clampedToBottom), tailFollow.pinToBottom() {
            previousBoundsMinY = scrollView.contentView.bounds.minY
            lastScrollMovedUp = false
            reportPinnedIfNeeded(true)
        }
    }

    private func guardedRenderMarkdown(_ itemId: String, _ text: String) -> [FfiRenderedBlock] {
        if Thread.isMainThread { mainThreadParseCount += 1 }
        markdownLock.lock()
        defer { markdownLock.unlock() }
        return renderMarkdown(itemId, text)
    }

    func setPreparationGateForTesting(_ gate: DispatchSemaphore?) {
        prepState.lock.lock()
        prepState.testGate = gate
        prepState.lock.unlock()
    }

    func waitForOffMainQueueForTesting() {
        prepQueue.sync {}
    }

    func drainPreparations() {
        for _ in 0..<8 {
            prepQueue.sync {}
            flushCompletedPreparations()
            flushPendingHeightRefinements()
            prepState.lock.lock()
            let idle = prepState.inFlightKeys.isEmpty && prepState.completedPayloads.isEmpty
            prepState.lock.unlock()
            if idle && pendingRefinementItemIds.isEmpty { break }
        }
    }

    private func scheduleAsyncPreparationForRows(_ rows: IndexSet) {
        for row in rows where row >= 0 && row < entries.count {
            let entry = entries[row]
            scheduleAsyncPreparation(for: entry, expanded: isExpanded(for: entry.row))
        }
    }

    private func scheduleAsyncPreparation(for entry: TranscriptRowEntry, expanded: Bool) {
        guard !renderCache.hasPreparedContent(for: entry, style: style, expanded: expanded) else { return }
        let kind = TranscriptRowKind.classify(entry.row)
        let isAssistant = kind == .assistant
        let isExpandedTool = kind == .tool && expanded
        guard (isAssistant || isExpandedTool), entry.hasNonEmptyBody else { return }

        let itemId = entry.itemId
        let contentHash = entry.contentHash
        let currentStyle = style
        let cachedBlocks = isAssistant ? renderCache.parsedBlocks(itemId: itemId, contentHash: contentHash) : nil
        let highlightLanguage = isAssistant ? nil : TranscriptRowRenderer.toolAppearance(for: entry.row).highlightLanguage
        let body = TranscriptRowRenderer.combinedBody(for: entry.row)

        prepState.lock.lock()
        let gen = prepState.generation
        prepState.latestHashByItemId[itemId] = contentHash
        let flightKey = TranscriptAsyncPrepState.InFlightKey(
            generation: gen, itemId: itemId, contentHash: contentHash, style: currentStyle, expandedTool: isExpandedTool
        )
        let inserted = prepState.inFlightKeys.insert(flightKey).inserted
        prepState.lock.unlock()
        guard inserted else { return }

        TranscriptAsyncPrepRunner.enqueue(
            on: prepQueue,
            coordinator: self,
            prepState: prepState,
            markdownLock: markdownLock,
            preformattedCodeStore: renderCache.preformattedCodeStore,
            segmentStore: renderCache.segmentAttributedStore,
            gen: gen,
            flightKey: flightKey,
            itemId: itemId,
            contentHash: contentHash,
            style: currentStyle,
            isAssistant: isAssistant,
            isStreaming: entry.row.streaming,
            cachedBlocks: cachedBlocks,
            highlightLanguage: highlightLanguage,
            body: body,
            renderFn: renderMarkdown,
            renderStreamingFn: renderMarkdownStreaming
        )
    }

    func flushCompletedPreparations() {
        prepState.lock.lock()
        let batch = prepState.completedPayloads
        prepState.completedPayloads.removeAll(keepingCapacity: true)
        prepState.flushScheduled = false
        let currentGen = prepState.generation
        prepState.lock.unlock()
        guard !batch.isEmpty else { return }

        let width = currentContentWidth()
        for payload in batch {
            guard payload.generation == currentGen,
                  payload.style == style,
                  let idx = entries.firstIndex(where: { $0.itemId == payload.itemId && $0.contentHash == payload.contentHash })
            else {
                prepState.recordStaleDiscard()
                continue
            }
            renderCache.seedPreparedContent(
                itemId: payload.itemId,
                contentHash: payload.contentHash,
                style: payload.style,
                blocks: payload.blocks,
                segments: payload.segments,
                highlights: payload.highlights,
                preformattedCode: payload.preformattedCode,
                isStreaming: payload.isStreaming
            )
            let entry = entries[idx]
            let expanded = isExpanded(for: entry)
            if isInTransientLiveResize {
                transientLiveHeights[entry.itemId] = TranscriptRowRenderer.computeExactHeight(
                    entry: entry, contentWidth: lastLiveReflowWidth, style: style, expanded: expanded,
                    showAssistantActionBar: showAssistantActionBar,
                    renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
                )
                scheduleHeightRefinement(forItemId: entry.itemId)
            } else if let tableView {
                let key = TranscriptRowRenderer.cacheKey(for: entry, contentWidth: width, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
                let currentRect = tableView.rect(ofRow: idx)
                let currentRowH = currentRect.height > 0 ? max(0, currentRect.height - tableView.intercellSpacing.height) : -1
                let exact = TranscriptRowRenderer.computeExactHeight(
                    entry: entry, contentWidth: CGFloat(key.width), style: style, expanded: expanded,
                    showAssistantActionBar: showAssistantActionBar,
                    renderMarkdown: guardedRenderMarkdown, renderCache: renderCache
                )
                heightCache.store(exact, for: key)
                lastExactHeightByItemId[entry.itemId] = exact
                if abs(exact - currentRowH) > 0.5 {
                    scheduleHeightRefinement(forItemId: entry.itemId)
                }
            }
            if let tableView, let mounted = tableView.view(atColumn: 0, row: idx, makeIfNecessary: false) {
                _ = configureCellInPlace(mounted, for: entry, expanded: expanded, prepared: true)
            }
        }
    }

    private func syncMountedCellFrames(for indexes: IndexSet, in tableView: NSTableView) {
        for row in indexes where row >= 0 && row < entries.count {
            if let rowView = tableView.rowView(atRow: row, makeIfNecessary: false),
               let mounted = tableView.view(atColumn: 0, row: row, makeIfNecessary: false) {
                let cellFrame = rowView.convert(tableView.frameOfCell(atColumn: 0, row: row), from: tableView)
                if cellFrame.width > 1, cellFrame.height > 1, mounted.frame != cellFrame {
                    mounted.frame = cellFrame
                    mounted.needsLayout = true
                    mounted.needsDisplay = true
                }
            }
        }
    }

    private func reconfigureMountedCells(in indexes: IndexSet, tableView: NSTableView) {
        guard !indexes.isEmpty, tableView.numberOfColumns > 0 else { return }
        let width = currentContentWidth()
        var fallbackReload = IndexSet()
        for row in indexes where row >= 0 && row < entries.count {
            let entry = entries[row]
            let expanded = isExpanded(for: entry)
            let prepared = renderCache.hasPreparedContent(for: entry, style: style, expanded: expanded)
            if !prepared {
                scheduleAsyncPreparation(for: entry, expanded: expanded)
            }
            guard let mounted = tableView.view(atColumn: 0, row: row, makeIfNecessary: false) else {
                if tableView.rowView(atRow: row, makeIfNecessary: false) != nil {
                    fallbackReload.insert(row)
                }
                continue
            }
            if prepared && !isInTransientLiveResize {
                let h = TranscriptRowRenderer.measureHeight(
                    for: entry, contentWidth: width, style: style, expanded: expanded,
                    showAssistantActionBar: showAssistantActionBar,
                    renderMarkdown: guardedRenderMarkdown, heightCache: heightCache, renderCache: renderCache
                )
                lastExactHeightByItemId[entry.itemId] = h
            }
            if !configureCellInPlace(mounted, for: entry, expanded: expanded, prepared: prepared) {
                fallbackReload.insert(row)
            }
        }
        if !fallbackReload.isEmpty {
            tableView.reloadData(forRowIndexes: fallbackReload, columnIndexes: IndexSet(integer: 0))
        }
    }

    private func reconfigureMountedCellsAndNoteHeights(_ indexes: IndexSet, in tableView: NSTableView) {
        guard !indexes.isEmpty, tableView.numberOfColumns > 0 else { return }
        reconfigureMountedCells(in: indexes, tableView: tableView)
        tableView.noteHeightOfRows(withIndexesChanged: indexes)
        syncMountedCellFrames(for: indexes, in: tableView)
    }

    private func configureCellInPlace(_ view: NSView, for entry: TranscriptRowEntry, expanded: Bool, prepared: Bool) -> Bool {
        let item = entry.row
        let isHighlighted = highlightedRowId.map { $0 == ExactItemID(item.itemId) } ?? false
        let formattedTs = formatTimestamp?(item.updatedAt ?? item.createdAt)
        switch TranscriptRowKind.classify(item) {
        case .user:
            guard let cell = view as? TranscriptUserCellView else { return false }
            cell.configure(
                row: item,
                style: style,
                expanded: expanded,
                onReusePrompt: onReusePrompt,
                onRevertPrompt: onRevertPrompt,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) }
            )
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        case .assistant:
            guard let cell = view as? TranscriptAssistantCellView else { return false }
            if prepared {
                cell.configure(
                    entry: entry,
                    style: style,
                    renderMarkdown: guardedRenderMarkdown,
                    renderCache: renderCache,
                    ownerGeneration: sessionGeneration,
                    allowSyncHighlight: false,
                    onForkResponse: onForkResponse,
                    formattedTimestamp: formattedTs
                )
                recordSessionFallbackSegments(cell.segments, forItemId: entry.itemId)
                if cell.hasPlaceholderCodeCard {
                    scheduleAsyncPreparation(for: entry, expanded: expanded)
                }
            } else {
                cell.configurePending(
                    entry: entry,
                    style: style,
                    renderCache: renderCache,
                    ownerGeneration: sessionGeneration,
                    fallbackSegments: fallbackSegmentsForSession(itemId: entry.itemId),
                    onForkResponse: onForkResponse,
                    formattedTimestamp: formattedTs
                )
            }
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        case .thinking:
            guard let cell = view as? TranscriptThinkingCellView else { return false }
            cell.configure(entry: entry, style: style, expanded: expanded, onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) })
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        case .tool:
            guard let cell = view as? TranscriptToolCellView else { return false }
            cell.configure(entry: entry, style: style, expanded: expanded, renderCache: renderCache, allowSyncHighlight: false, onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) })
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        case .subagent:
            guard let cell = view as? TranscriptSubagentCellView else { return false }
            cell.configure(
                entry: entry,
                style: style,
                expanded: expanded,
                formattedTimestamp: formattedTs,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) },
                onOpenChildThread: onOpenChildThread
            )
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        case .notice:
            guard let cell = view as? TranscriptNoticeCellView else { return false }
            cell.configure(
                entry: entry,
                style: style,
                expanded: expanded,
                formattedTimestamp: formattedTs,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) }
            )
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        case .workGroup:
            guard let cell = view as? TranscriptWorkGroupCellView else { return false }
            cell.configure(
                entry: entry,
                style: style,
                expanded: expanded,
                highlightedRowId: highlightedRowId,
                expandedStepIds: expandedWorkStepIds,
                hydratedDetails: hydratedStepDetails,
                loadingStepIds: loadingStepIds,
                onToggleExpand: { [weak self] in self?.toggleExpanded(itemId: $0) },
                onToggleStep: { [weak self] gid, sid in self?.toggleWorkStepExpanded(groupId: gid, stepItemId: sid) }
            )
            cell.applySearchHighlight(false, style: style)
            return true
        case .checkpoint:
            guard let cell = view as? TranscriptCheckpointCellView else { return false }
            cell.configure(row: item, style: style)
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        case .error:
            guard let cell = view as? TranscriptErrorCellView else { return false }
            cell.configure(row: item, style: style)
            cell.applySearchHighlight(isHighlighted, style: style)
            return true
        }
    }

    private func applyStyleOnlyChanges(in tableView: NSTableView, fontChanged: Bool, lookChanged: Bool, thinkingChanged: Bool) {
        guard !entries.isEmpty, tableView.numberOfColumns > 0 else { return }
        withoutAnimation {
            if fontChanged || lookChanged {
                let live = availableAndPreparedRowIndexes(in: tableView)
                if !live.isEmpty { reconfigureMountedCells(in: live, tableView: tableView) }
            }
            if fontChanged {
                let all = IndexSet(integersIn: 0..<entries.count)
                tableView.noteHeightOfRows(withIndexesChanged: all)
                syncMountedCellFrames(for: availableAndPreparedRowIndexes(in: tableView), in: tableView)
            } else if thinkingChanged {
                let affected = defaultThinkingRowIndexes()
                if !affected.isEmpty {
                    reconfigureMountedCellsAndNoteHeights(affected, in: tableView)
                }
            }
        }
    }

    func availableAndPreparedRowIndexes(in tableView: NSTableView) -> IndexSet {
        var set = IndexSet()
        func addRows(in rect: NSRect) {
            let clamped = rect.intersection(tableView.bounds)
            guard !clamped.isEmpty else { return }
            let r = tableView.rows(in: clamped)
            guard r.location >= 0, r.length > 0 else { return }
            let upper = min(entries.count, r.location + r.length)
            if r.location < upper { set.formUnion(IndexSet(integersIn: r.location..<upper)) }
        }
        tableView.enumerateAvailableRowViews { _, row in
            if row >= 0 && row < self.entries.count { set.insert(row) }
        }
        var clipRect = NSRect.zero
        if let scrollView {
            clipRect = tableView.convert(scrollView.contentView.bounds, from: scrollView.contentView)
                .intersection(tableView.bounds)
            addRows(in: clipRect)
        }
        addRows(in: tableView.visibleRect)
        let prepRect = tableView.preparedContentRect
        if !prepRect.isEmpty && (clipRect.isEmpty || prepRect.intersects(clipRect)) {
            addRows(in: prepRect)
        }
        return set
    }

    private func defaultThinkingRowIndexes() -> IndexSet {
        var set = IndexSet()
        for (i, e) in entries.enumerated()
        where e.row.itemType == "reasoning" && !e.row.streaming && expandedOverrides[e.itemId] == nil && !stickyExpandedThinkingIds.contains(e.itemId) {
            set.insert(i)
        }
        return set
    }

    private func scrollToBottomImmediate() {
        guard let scrollView, let tableView, !entries.isEmpty else { return }
        tableView.tile()
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: bottomOriginY()))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        previousBoundsMinY = scrollView.contentView.bounds.minY
        lastScrollMovedUp = false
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
