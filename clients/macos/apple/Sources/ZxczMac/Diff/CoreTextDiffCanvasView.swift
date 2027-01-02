import AppKit
import CoreText
import SwiftUI

struct DiffLineCommentRequest: Equatable {
    let side: DiffCommentSide
    let startLine: UInt32?
    let endLine: UInt32?
    let hunkIndex: Int
    let hunkHeader: String
    let quotedCode: String
}

/// High-performance CoreText dirty-rect virtualized diff canvas + 30pt dual-column overview ruler.
/// - Zero line cap (renders only rows intersecting `dirtyRect` in O(log N)).
/// - Word-level inline diff pills computed by Rust `alignDiffHunk` via exact `CTLineGetOffsetForStringIndex`.
/// - Automatic narrow-width Split -> Unified fallback (< 640pt).
/// - Dual-zone mouse interaction: line-number gutter drag selects line ranges for review comments;
///   code-area drag selects verbatim code for `⌘C` copy without line numbers or diff prefixes.
struct CoreTextDiffCanvasView: NSViewRepresentable {
    let file: FfiDiffFile
    let language: String?
    let viewStyle: DiffViewStyle
    let hideWhitespace: Bool
    let colorScheme: ColorScheme
    let comments: [DiffLineReviewComment]
    let hunkDecisions: [Int: DiffHunkDecision]
    let currentHunkIndex: Int?
    let scrollToHunkIndex: Int?
    let scrollToken: UInt64
    let canComment: Bool
    let onRequestComment: (DiffLineCommentRequest) -> Void
    let onRemoveComment: (UUID) -> Void
    let onDecideHunk: (Int, DiffHunkDecision) -> Void
    let onSelectHunk: (Int) -> Void

    func makeNSView(context: Context) -> DiffCanvasContainerView {
        let container = DiffCanvasContainerView()
        container.onRequestComment = onRequestComment
        container.onRemoveComment = onRemoveComment
        container.onDecideHunk = onDecideHunk
        container.onSelectHunk = onSelectHunk
        container.update(
            file: file,
            language: language,
            viewStyle: viewStyle,
            hideWhitespace: hideWhitespace,
            isDark: colorScheme == .dark,
            comments: comments,
            hunkDecisions: hunkDecisions,
            currentHunkIndex: currentHunkIndex,
            canComment: canComment
        )
        return container
    }

    func updateNSView(_ container: DiffCanvasContainerView, context: Context) {
        container.onRequestComment = onRequestComment
        container.onRemoveComment = onRemoveComment
        container.onDecideHunk = onDecideHunk
        container.onSelectHunk = onSelectHunk
        container.update(
            file: file,
            language: language,
            viewStyle: viewStyle,
            hideWhitespace: hideWhitespace,
            isDark: colorScheme == .dark,
            comments: comments,
            hunkDecisions: hunkDecisions,
            currentHunkIndex: currentHunkIndex,
            canComment: canComment
        )
        if context.coordinator.lastScrollToken != scrollToken {
            context.coordinator.lastScrollToken = scrollToken
            if let target = scrollToHunkIndex {
                container.scrollToHunk(index: target)
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        var lastScrollToken: UInt64 = 0
    }
}

// MARK: - Internal Model & Cache

private enum DiffCanvasRow {
    case hunkHeader(hunkIndex: Int, header: String, decision: DiffHunkDecision, isCurrent: Bool)
    case unifiedLine(
        hunkIndex: Int,
        hunkHeader: String,
        oldLine: UInt32?,
        newLine: UInt32?,
        kind: FfiAlignedDiffCellKind,
        text: String,
        inlineSpans: [FfiDiffInlineSpan],
        hasComment: Bool
    )
    case splitRow(
        hunkIndex: Int,
        hunkHeader: String,
        left: FfiAlignedDiffCell,
        right: FfiAlignedDiffCell,
        hasLeftComment: Bool,
        hasRightComment: Bool
    )
    case commentBanner(hunkIndex: Int, comment: DiffLineReviewComment)

    var height: CGFloat {
        switch self {
        case .hunkHeader: return 30
        case .unifiedLine, .splitRow: return 20
        case .commentBanner: return 32
        }
    }
}

private struct DiffRulerMarker {
    let rowIndex: Int
    let hasDeletion: Bool
    let hasAddition: Bool
    let hasComment: Bool
}

private final class CachedCTLineBox: NSObject {
    let line: CTLine
    let width: CGFloat
    init(line: CTLine) {
        self.line = line
        self.width = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
    }
}

private enum DiffCTLineCache {
    nonisolated(unsafe) private static let cache: NSCache<NSString, CachedCTLineBox> = {
        let c = NSCache<NSString, CachedCTLineBox>()
        c.countLimit = 4_096
        return c
    }()

    static func line(
        text: String,
        language: String?,
        isDark: Bool,
        muted: Bool,
        fontSize: CGFloat = 11.5
    ) -> CachedCTLineBox {
        let key = "\(isDark ? 1 : 0)|\(muted ? 1 : 0)|\(language ?? "")|\(text)" as NSString
        if let hit = cache.object(forKey: key) {
            return hit
        }
        let attr = CodeSyntaxHighlighter.highlightNSAttributed(
            text,
            language: language,
            colorScheme: isDark ? .dark : .light,
            fontSize: fontSize
        )
        let finalAttr: NSAttributedString
        if muted, attr.length > 0 {
            let m = NSMutableAttributedString(attributedString: attr)
            let mutedColor = isDark
                ? NSColor(white: 0.62, alpha: 0.55)
                : NSColor(white: 0.38, alpha: 0.55)
            m.addAttribute(.foregroundColor, value: mutedColor, range: NSRange(location: 0, length: m.length))
            finalAttr = m
        } else {
            finalAttr = attr
        }
        let ctLine = CTLineCreateWithAttributedString(finalAttr)
        let box = CachedCTLineBox(line: ctLine)
        if text.utf8.count <= 512 {
            cache.setObject(box, forKey: key)
        }
        return box
    }
}

// MARK: - Container (NSScrollView + 30pt DiffOverviewRulerView)

final class DiffCanvasContainerView: NSView {
    private let scrollView = NSScrollView()
    private let documentView = CoreTextDiffDocumentView()
    private let rulerView = DiffOverviewRulerView()
    private let rulerWidth: CGFloat = 30

    var onRequestComment: ((DiffLineCommentRequest) -> Void)? {
        didSet { documentView.onRequestComment = onRequestComment }
    }
    var onRemoveComment: ((UUID) -> Void)? {
        didSet { documentView.onRemoveComment = onRemoveComment }
    }
    var onDecideHunk: ((Int, DiffHunkDecision) -> Void)? {
        didSet { documentView.onDecideHunk = onDecideHunk }
    }
    var onSelectHunk: ((Int) -> Void)? {
        didSet { documentView.onSelectHunk = onSelectHunk }
    }

    private var lastFile: FfiDiffFile?
    private var lastLanguage: String?
    private var lastRequestedStyle: DiffViewStyle = .unified
    private var lastHideWhitespace = false
    private var lastIsDark = true
    private var lastComments: [DiffLineReviewComment] = []
    private var lastDecisions: [Int: DiffHunkDecision] = [:]
    private var lastCurrentHunk: Int?
    private var lastCanComment = true
    private var alignedByHunk: [[FfiAlignedDiffRow]] = []
    private var lastAlignmentKey: AlignmentKey?
    private var effectiveSplit: Bool = false
    nonisolated(unsafe) private var boundsObserver: NSObjectProtocol?

    private struct AlignmentKey: Equatable {
        let path: String
        let hunkCount: Int
        let totalLines: Int
        let hideWhitespace: Bool
        let firstLineHash: Int
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setup()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setup()
    }

    deinit {
        if let boundsObserver {
            NotificationCenter.default.removeObserver(boundsObserver)
        }
    }

    private func setup() {
        wantsLayer = true
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.scrollerStyle = .overlay
        scrollView.drawsBackground = false
        scrollView.documentView = documentView
        scrollView.contentView.postsBoundsChangedNotifications = true

        rulerView.onScrubFraction = { [weak self] fraction in
            self?.scrollToFraction(fraction)
        }

        addSubview(scrollView)
        addSubview(rulerView)

        boundsObserver = NotificationCenter.default.addObserver(
            forName: NSView.boundsDidChangeNotification,
            object: scrollView.contentView,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.syncRulerViewport()
            }
        }
    }

    override func layout() {
        super.layout()
        let rWidth = rulerWidth
        let contentW = max(1, bounds.width - rWidth)
        scrollView.frame = NSRect(x: 0, y: 0, width: contentW, height: bounds.height)
        rulerView.frame = NSRect(x: contentW, y: 0, width: rWidth, height: bounds.height)

        let shouldSplit = (lastRequestedStyle == .split) && (contentW >= 640)
        if shouldSplit != effectiveSplit {
            effectiveSplit = shouldSplit
            rebuildRows()
        } else {
            documentView.updateViewportWidth(contentW)
        }
        syncRulerViewport()
    }

    func update(
        file: FfiDiffFile,
        language: String?,
        viewStyle: DiffViewStyle,
        hideWhitespace: Bool,
        isDark: Bool,
        comments: [DiffLineReviewComment],
        hunkDecisions: [Int: DiffHunkDecision],
        currentHunkIndex: Int?,
        canComment: Bool
    ) {
        let totalLines = file.hunks.reduce(0) { $0 + $1.lines.count }
        var hasher = Hasher()
        hasher.combine(file.path)
        hasher.combine(file.additions)
        hasher.combine(file.deletions)
        for h in file.hunks.prefix(4) {
            hasher.combine(h.header)
            if let first = h.lines.first { hasher.combine(first.text) }
            if let last = h.lines.last { hasher.combine(last.text) }
        }
        let alignKey = AlignmentKey(
            path: file.path,
            hunkCount: file.hunks.count,
            totalLines: totalLines,
            hideWhitespace: hideWhitespace,
            firstLineHash: hasher.finalize()
        )

        let alignmentChanged = (alignKey != lastAlignmentKey)
        if alignmentChanged {
            lastAlignmentKey = alignKey
            alignedByHunk = file.hunks.map { hunk in
                alignDiffHunk(lines: hunk.lines, hideWhitespace: hideWhitespace)
            }
        }

        let contentW = max(1, bounds.width - rulerWidth)
        let shouldSplit = (viewStyle == .split) && (contentW >= 640 || bounds.width == 0)

        let needsRebuild = alignmentChanged
            || lastLanguage != language
            || lastRequestedStyle != viewStyle
            || effectiveSplit != shouldSplit
            || lastHideWhitespace != hideWhitespace
            || lastIsDark != isDark
            || lastComments != comments
            || lastDecisions != hunkDecisions
            || lastCurrentHunk != currentHunkIndex
            || lastCanComment != canComment

        lastFile = file
        lastLanguage = language
        lastRequestedStyle = viewStyle
        effectiveSplit = shouldSplit
        lastHideWhitespace = hideWhitespace
        lastIsDark = isDark
        lastComments = comments
        lastDecisions = hunkDecisions
        lastCurrentHunk = currentHunkIndex
        lastCanComment = canComment

        if needsRebuild {
            rebuildRows()
        }
    }

    func scrollToHunk(index: Int) {
        guard let y = documentView.topY(forHunkIndex: index) else { return }
        let targetPoint = NSPoint(x: 0, y: max(0, y - 4))
        scrollView.contentView.scroll(to: targetPoint)
        scrollView.reflectScrolledClipView(scrollView.contentView)
        syncRulerViewport()
    }

    private func scrollToFraction(_ fraction: CGFloat) {
        let docHeight = documentView.bounds.height
        let visHeight = scrollView.contentView.bounds.height
        let maxScroll = max(0, docHeight - visHeight)
        let targetY = min(max(0, fraction * docHeight - visHeight * 0.5), maxScroll)
        scrollView.contentView.scroll(to: NSPoint(x: scrollView.contentView.bounds.origin.x, y: targetY))
        scrollView.reflectScrolledClipView(scrollView.contentView)
        syncRulerViewport()
    }

    private func syncRulerViewport() {
        let docH = max(1, documentView.bounds.height)
        let visRect = scrollView.contentView.bounds
        let topFrac = min(max(0, visRect.minY / docH), 1)
        let heightFrac = min(max(0.02, visRect.height / docH), 1)
        rulerView.updateViewport(topFraction: topFrac, heightFraction: heightFrac)
    }

    private func rebuildRows() {
        guard let file = lastFile else { return }
        var rows: [DiffCanvasRow] = []
        var markers: [DiffRulerMarker] = []
        var hunkTopRow: [Int: Int] = [:]

        // Group comments by (side, endLine) or hunkHeader for inline attachment
        let fileComments = lastComments.filter { $0.filePath == file.path }
        let commentsByHunkHeader = Dictionary(grouping: fileComments.filter { $0.side == .hunk || $0.startLine == nil }, by: \.hunkHeader)
        var attachedCommentIds: Set<UUID> = []

        func matchingComments(side: DiffCommentSide, lineNum: UInt32?) -> [DiffLineReviewComment] {
            guard let lineNum else { return [] }
            return fileComments.filter { c in
                guard !attachedCommentIds.contains(c.id), c.side == side else { return false }
                let anchor = c.endLine ?? c.startLine
                return anchor == lineNum
            }
        }

        for (hunkIdx, hunk) in file.hunks.enumerated() {
            let decision = lastDecisions[hunkIdx] ?? .undecided
            let isCurrent = (lastCurrentHunk == hunkIdx)
            hunkTopRow[hunkIdx] = rows.count
            rows.append(.hunkHeader(hunkIndex: hunkIdx, header: hunk.header, decision: decision, isCurrent: isCurrent))

            if let hunkLevelComments = commentsByHunkHeader[hunk.header] {
                for c in hunkLevelComments where !attachedCommentIds.contains(c.id) {
                    attachedCommentIds.insert(c.id)
                    markers.append(DiffRulerMarker(rowIndex: rows.count, hasDeletion: false, hasAddition: false, hasComment: true))
                    rows.append(.commentBanner(hunkIndex: hunkIdx, comment: c))
                }
            }

            let aligned = hunkIdx < alignedByHunk.count ? alignedByHunk[hunkIdx] : []

            if effectiveSplit {
                for pair in aligned {
                    let leftComments = matchingComments(side: .old, lineNum: pair.left.lineNumber)
                    let rightComments = matchingComments(side: .new, lineNum: pair.right.lineNumber)
                    let hasDel = pair.left.kind == .removed
                    let hasAdd = pair.right.kind == .added
                    let hasCmt = !leftComments.isEmpty || !rightComments.isEmpty
                    if hasDel || hasAdd || hasCmt {
                        markers.append(DiffRulerMarker(rowIndex: rows.count, hasDeletion: hasDel, hasAddition: hasAdd, hasComment: hasCmt))
                    }
                    rows.append(.splitRow(
                        hunkIndex: hunkIdx,
                        hunkHeader: hunk.header,
                        left: pair.left,
                        right: pair.right,
                        hasLeftComment: !leftComments.isEmpty,
                        hasRightComment: !rightComments.isEmpty
                    ))
                    for c in leftComments + rightComments {
                        attachedCommentIds.insert(c.id)
                        rows.append(.commentBanner(hunkIndex: hunkIdx, comment: c))
                    }
                }
            } else {
                // Build map from sourceIndex -> (kind, inlineSpans) computed by Rust align_diff_hunk
                var cellMetaBySource: [Int: (FfiAlignedDiffCellKind, [FfiDiffInlineSpan])] = [:]
                for pair in aligned {
                    if let src = pair.left.sourceIndex {
                        cellMetaBySource[Int(src)] = (pair.left.kind, pair.left.inlineSpans)
                    }
                    if let src = pair.right.sourceIndex {
                        cellMetaBySource[Int(src)] = (pair.right.kind, pair.right.inlineSpans)
                    }
                }

                for (lineIdx, line) in hunk.lines.enumerated() {
                    let meta = cellMetaBySource[lineIdx]
                    let kind: FfiAlignedDiffCellKind
                    if let m = meta {
                        kind = m.0
                    } else {
                        switch line.kind {
                        case .added: kind = .added
                        case .removed: kind = .removed
                        case .context: kind = .context
                        }
                    }
                    let spans = meta?.1 ?? []
                    let oldMatches = matchingComments(side: .old, lineNum: line.oldLine)
                    let newMatches = matchingComments(side: .new, lineNum: line.newLine)
                    let lineComments = oldMatches + newMatches
                    let hasDel = kind == .removed
                    let hasAdd = kind == .added
                    if hasDel || hasAdd || !lineComments.isEmpty {
                        markers.append(DiffRulerMarker(rowIndex: rows.count, hasDeletion: hasDel, hasAddition: hasAdd, hasComment: !lineComments.isEmpty))
                    }
                    rows.append(.unifiedLine(
                        hunkIndex: hunkIdx,
                        hunkHeader: hunk.header,
                        oldLine: line.oldLine,
                        newLine: line.newLine,
                        kind: kind,
                        text: line.text,
                        inlineSpans: spans,
                        hasComment: !lineComments.isEmpty
                    ))
                    for c in lineComments {
                        attachedCommentIds.insert(c.id)
                        rows.append(.commentBanner(hunkIndex: hunkIdx, comment: c))
                    }
                }
            }
        }

        // Surface any remaining unattached/outdated comments at the bottom of the file so none disappear silently.
        let remaining = fileComments.filter { !attachedCommentIds.contains($0.id) }
        for c in remaining {
            markers.append(DiffRulerMarker(rowIndex: rows.count, hasDeletion: false, hasAddition: false, hasComment: true))
            rows.append(.commentBanner(hunkIndex: 0, comment: c))
        }

        let viewportW = max(320, bounds.width - rulerWidth)
        documentView.configure(
            rows: rows,
            hunkTopRow: hunkTopRow,
            language: lastLanguage,
            isDark: lastIsDark,
            isSplit: effectiveSplit,
            canComment: lastCanComment,
            viewportWidth: viewportW
        )
        rulerView.configure(totalRows: max(1, rows.count), markers: markers, isDark: lastIsDark)
        syncRulerViewport()
    }
}

// MARK: - CoreText Dirty-Rect Document View

private final class CoreTextDiffDocumentView: NSView {
    private var rows: [DiffCanvasRow] = []
    private var rowTops: [CGFloat] = []
    private var totalHeight: CGFloat = 0
    private var hunkTopRow: [Int: Int] = [:]
    private var language: String?
    private var isDark: Bool = true
    private var isSplit: Bool = false
    private var canComment: Bool = true
    private var viewportWidth: CGFloat = 700
    private var maxUnifiedTextWidth: CGFloat = 0

    // Interaction state
    private var hoveredRowIndex: Int? = nil
    private var hoveredSplitRight: Bool = false
    private var trackingArea: NSTrackingArea?

    // Gutter drag state (line-range review comment)
    private struct GutterDrag {
        let startRow: Int
        var currentRow: Int
        let side: DiffCommentSide
        let hunkIndex: Int
        let hunkHeader: String
    }
    private var gutterDrag: GutterDrag?

    // Code-area selection state (verbatim copy without line numbers)
    private struct CodeSelection {
        let startRow: Int
        var endRow: Int
        let splitRightSide: Bool
    }
    private var codeSelection: CodeSelection?

    // Painted button hit boxes (only for currently visible rows)
    private struct HunkButtonHit {
        let rect: NSRect
        let hunkIndex: Int
        let header: String
        enum Action { case keep, reject, comment }
        let action: Action
    }
    private struct CommentRemoveHit {
        let rect: NSRect
        let commentId: UUID
    }
    private var hunkButtonHits: [HunkButtonHit] = []
    private var commentRemoveHits: [CommentRemoveHit] = []

    var onRequestComment: ((DiffLineCommentRequest) -> Void)?
    var onRemoveComment: ((UUID) -> Void)?
    var onDecideHunk: ((Int, DiffHunkDecision) -> Void)?
    var onSelectHunk: ((Int) -> Void)?

    private let unifiedGutterWidth: CGFloat = 96 // old(38) + new(38) + prefix(20)
    private let splitGutterWidth: CGFloat = 56   // num(38) + prefix(18)
    private let monoLineNumFont = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .regular)
    private let headerMonoFont = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
    private let uiCaptionFont = NSFont.systemFont(ofSize: 11, weight: .medium)

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    func configure(
        rows: [DiffCanvasRow],
        hunkTopRow: [Int: Int],
        language: String?,
        isDark: Bool,
        isSplit: Bool,
        canComment: Bool,
        viewportWidth: CGFloat
    ) {
        self.rows = rows
        self.hunkTopRow = hunkTopRow
        self.language = language
        self.isDark = isDark
        self.isSplit = isSplit
        self.canComment = canComment
        self.viewportWidth = viewportWidth
        self.gutterDrag = nil
        self.codeSelection = nil

        var tops: [CGFloat] = []
        tops.reserveCapacity(rows.count)
        var y: CGFloat = 0
        var maxChars = 80
        for row in rows {
            tops.append(y)
            y += row.height
            if case .unifiedLine(_, _, _, _, _, let text, _, _) = row {
                maxChars = max(maxChars, text.count)
            }
        }
        self.rowTops = tops
        self.totalHeight = max(y + 16, 1)
        // Approximate horizontal width for unified scrolling without laying out every line upfront.
        self.maxUnifiedTextWidth = unifiedGutterWidth + CGFloat(min(maxChars, 320)) * 7.2 + 32
        updateFrameSize()
        needsDisplay = true
    }

    func updateViewportWidth(_ width: CGFloat) {
        guard abs(width - viewportWidth) > 0.5 else { return }
        viewportWidth = width
        updateFrameSize()
        needsDisplay = true
    }

    private func updateFrameSize() {
        let docWidth = isSplit ? max(viewportWidth, 640) : max(viewportWidth, maxUnifiedTextWidth)
        let targetSize = NSSize(width: docWidth, height: totalHeight)
        if frame.size != targetSize {
            frame = NSRect(origin: .zero, size: targetSize)
        }
    }

    func topY(forHunkIndex index: Int) -> CGFloat? {
        guard let rowIndex = hunkTopRow[index], rowIndex < rowTops.count else { return nil }
        return rowTops[rowIndex]
    }

    private func rowIndex(atY y: CGFloat) -> Int? {
        guard !rows.isEmpty, y >= 0 else { return nil }
        var lo = 0
        var hi = rows.count - 1
        while lo <= hi {
            let mid = (lo + hi) >> 1
            let top = rowTops[mid]
            let bottom = top + rows[mid].height
            if y < top {
                hi = mid - 1
            } else if y >= bottom {
                lo = mid + 1
            } else {
                return mid
            }
        }
        return nil
    }

    private func visibleRowRange(in rect: NSRect) -> Range<Int> {
        guard !rows.isEmpty else { return 0..<0 }
        let first = rowIndex(atY: max(0, rect.minY)) ?? 0
        var last = rowIndex(atY: max(0, rect.maxY)) ?? (rows.count - 1)
        last = min(rows.count - 1, last + 1)
        return first..<(last + 1)
    }

    // MARK: - Drawing (CoreText Dirty-Rect)

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        hunkButtonHits.removeAll(keepingCapacity: true)
        commentRemoveHits.removeAll(keepingCapacity: true)

        let bgBase = isDark
            ? NSColor(srgbRed: 0.10, green: 0.105, blue: 0.12, alpha: 1)
            : NSColor(srgbRed: 0.99, green: 0.99, blue: 0.995, alpha: 1)
        ctx.setFillColor(bgBase.cgColor)
        ctx.fill(dirtyRect)

        let range = visibleRowRange(in: dirtyRect)
        let docW = bounds.width

        for idx in range {
            let row = rows[idx]
            let y = rowTops[idx]
            let rowRect = NSRect(x: 0, y: y, width: docW, height: row.height)

            switch row {
            case .hunkHeader(let hunkIndex, let header, let decision, let isCurrent):
                drawHunkHeader(ctx: ctx, rect: rowRect, hunkIndex: hunkIndex, header: header, decision: decision, isCurrent: isCurrent)

            case .unifiedLine(_, _, let oldLine, let newLine, let kind, let text, let spans, let hasComment):
                drawUnifiedLine(
                    ctx: ctx,
                    rect: rowRect,
                    rowIndex: idx,
                    oldLine: oldLine,
                    newLine: newLine,
                    kind: kind,
                    text: text,
                    inlineSpans: spans,
                    hasComment: hasComment
                )

            case .splitRow(_, _, let left, let right, let hasLeftComment, let hasRightComment):
                drawSplitRow(
                    ctx: ctx,
                    rect: rowRect,
                    rowIndex: idx,
                    left: left,
                    right: right,
                    hasLeftComment: hasLeftComment,
                    hasRightComment: hasRightComment
                )

            case .commentBanner(_, let comment):
                drawCommentBanner(ctx: ctx, rect: rowRect, comment: comment)
            }
        }
    }

    private func rowBackgroundColor(for kind: FfiAlignedDiffCellKind) -> NSColor? {
        switch kind {
        case .added:
            return isDark
                ? NSColor(srgbRed: 0.12, green: 0.42, blue: 0.22, alpha: 0.22)
                : NSColor(srgbRed: 0.14, green: 0.68, blue: 0.30, alpha: 0.13)
        case .removed:
            return isDark
                ? NSColor(srgbRed: 0.56, green: 0.14, blue: 0.18, alpha: 0.24)
                : NSColor(srgbRed: 0.84, green: 0.18, blue: 0.22, alpha: 0.12)
        case .empty:
            return isDark
                ? NSColor(white: 1.0, alpha: 0.03)
                : NSColor(white: 0.0, alpha: 0.035)
        case .context, .whitespaceMuted:
            return nil
        }
    }

    private func inlineHighlightColor(for kind: FfiAlignedDiffCellKind) -> NSColor? {
        switch kind {
        case .added:
            return isDark
                ? NSColor(srgbRed: 0.18, green: 0.64, blue: 0.34, alpha: 0.42)
                : NSColor(srgbRed: 0.12, green: 0.66, blue: 0.28, alpha: 0.30)
        case .removed:
            return isDark
                ? NSColor(srgbRed: 0.78, green: 0.22, blue: 0.26, alpha: 0.44)
                : NSColor(srgbRed: 0.86, green: 0.20, blue: 0.24, alpha: 0.28)
        default:
            return nil
        }
    }

    private func prefixColor(for kind: FfiAlignedDiffCellKind) -> NSColor {
        switch kind {
        case .added:
            return isDark ? NSColor(srgbRed: 0.45, green: 0.88, blue: 0.56, alpha: 1) : NSColor(srgbRed: 0.08, green: 0.52, blue: 0.22, alpha: 1)
        case .removed:
            return isDark ? NSColor(srgbRed: 0.96, green: 0.48, blue: 0.52, alpha: 1) : NSColor(srgbRed: 0.76, green: 0.16, blue: 0.20, alpha: 1)
        default:
            return isDark ? NSColor(white: 0.54, alpha: 1) : NSColor(white: 0.46, alpha: 1)
        }
    }

    private func drawHunkHeader(
        ctx: CGContext,
        rect: NSRect,
        hunkIndex: Int,
        header: String,
        decision: DiffHunkDecision,
        isCurrent: Bool
    ) {
        let bg: NSColor = {
            switch decision {
            case .kept:
                return isDark ? NSColor(srgbRed: 0.10, green: 0.25, blue: 0.16, alpha: 0.65) : NSColor(srgbRed: 0.86, green: 0.96, blue: 0.89, alpha: 1)
            case .rejected:
                return isDark ? NSColor(srgbRed: 0.28, green: 0.12, blue: 0.14, alpha: 0.65) : NSColor(srgbRed: 0.98, green: 0.88, blue: 0.89, alpha: 1)
            case .undecided:
                if isCurrent {
                    return isDark ? NSColor(srgbRed: 0.16, green: 0.22, blue: 0.34, alpha: 0.85) : NSColor(srgbRed: 0.88, green: 0.93, blue: 1.0, alpha: 1)
                }
                return isDark ? NSColor(white: 0.145, alpha: 1) : NSColor(white: 0.945, alpha: 1)
            }
        }()
        ctx.setFillColor(bg.cgColor)
        ctx.fill(rect)

        let hairline = (isDark ? NSColor(white: 1, alpha: 0.09) : NSColor(white: 0, alpha: 0.09)).cgColor
        ctx.setFillColor(hairline)
        ctx.fill(CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: 0.75))
        ctx.fill(CGRect(x: rect.minX, y: rect.maxY - 0.75, width: rect.width, height: 0.75))

        let textColor = isCurrent
            ? (isDark ? NSColor(srgbRed: 0.62, green: 0.80, blue: 1.0, alpha: 1) : NSColor(srgbRed: 0.12, green: 0.36, blue: 0.76, alpha: 1))
            : (isDark ? NSColor(white: 0.72, alpha: 1) : NSColor(white: 0.34, alpha: 1))
        let headerAttr = NSAttributedString(
            string: header,
            attributes: [.font: headerMonoFont, .foregroundColor: textColor]
        )
        drawCTString(headerAttr, at: CGPoint(x: 12, y: rect.minY + 19.5), in: ctx)

        // Interactive action pills on trailing edge (visible within viewport width)
        var cursorRight = min(rect.maxX, viewportWidth) - 10
        let pillH: CGFloat = 20
        let pillY = rect.minY + (rect.height - pillH) * 0.5

        if canComment {
            let cmtW: CGFloat = 68
            cursorRight -= cmtW
            let cmtRect = NSRect(x: cursorRight, y: pillY, width: cmtW, height: pillH)
            drawHeaderPill(ctx: ctx, rect: cmtRect, title: "+ Note", active: false, tint: NSColor.controlAccentColor)
            hunkButtonHits.append(HunkButtonHit(rect: cmtRect, hunkIndex: hunkIndex, header: header, action: .comment))
            cursorRight -= 6
        }

        let rejectW: CGFloat = 62
        cursorRight -= rejectW
        let rejectRect = NSRect(x: cursorRight, y: pillY, width: rejectW, height: pillH)
        drawHeaderPill(
            ctx: ctx,
            rect: rejectRect,
            title: decision == .rejected ? "↩ Rej" : "Reject",
            active: decision == .rejected,
            tint: NSColor.systemRed
        )
        hunkButtonHits.append(HunkButtonHit(rect: rejectRect, hunkIndex: hunkIndex, header: header, action: .reject))
        cursorRight -= 6

        let keepW: CGFloat = 56
        cursorRight -= keepW
        let keepRect = NSRect(x: cursorRight, y: pillY, width: keepW, height: pillH)
        drawHeaderPill(
            ctx: ctx,
            rect: keepRect,
            title: decision == .kept ? "✓ Kept" : "Keep",
            active: decision == .kept,
            tint: NSColor.systemGreen
        )
        hunkButtonHits.append(HunkButtonHit(rect: keepRect, hunkIndex: hunkIndex, header: header, action: .keep))
    }

    private func drawHeaderPill(ctx: CGContext, rect: NSRect, title: String, active: Bool, tint: NSColor) {
        let path = CGPath(roundedRect: rect, cornerWidth: 5, cornerHeight: 5, transform: nil)
        let fill = active
            ? tint.withAlphaComponent(isDark ? 0.34 : 0.22)
            : (isDark ? NSColor(white: 1, alpha: 0.06) : NSColor(white: 0, alpha: 0.05))
        let stroke = active
            ? tint.withAlphaComponent(0.65)
            : (isDark ? NSColor(white: 1, alpha: 0.14) : NSColor(white: 0, alpha: 0.14))
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setFillColor(fill.cgColor)
        ctx.fillPath()
        ctx.addPath(path)
        ctx.setStrokeColor(stroke.cgColor)
        ctx.setLineWidth(0.75)
        ctx.strokePath()
        ctx.restoreGState()

        let fg = active
            ? (isDark ? NSColor.white : tint)
            : (isDark ? NSColor(white: 0.84, alpha: 1) : NSColor(white: 0.25, alpha: 1))
        let attr = NSAttributedString(string: title, attributes: [.font: uiCaptionFont, .foregroundColor: fg])
        let line = CTLineCreateWithAttributedString(attr)
        let w = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
        drawCTLine(line, at: CGPoint(x: rect.minX + (rect.width - w) * 0.5, y: rect.minY + 13.5), in: ctx)
    }

    private func drawUnifiedLine(
        ctx: CGContext,
        rect: NSRect,
        rowIndex: Int,
        oldLine: UInt32?,
        newLine: UInt32?,
        kind: FfiAlignedDiffCellKind,
        text: String,
        inlineSpans: [FfiDiffInlineSpan],
        hasComment: Bool
    ) {
        if let bg = rowBackgroundColor(for: kind) {
            ctx.setFillColor(bg.cgColor)
            ctx.fill(rect)
        }

        // Highlight gutter drag range or code selection
        if isRowInGutterDrag(rowIndex) {
            ctx.setFillColor(NSColor.controlAccentColor.withAlphaComponent(isDark ? 0.22 : 0.14).cgColor)
            ctx.fill(rect)
        } else if isRowInCodeSelection(rowIndex, splitRight: false) {
            ctx.setFillColor(NSColor.selectedTextBackgroundColor.withAlphaComponent(isDark ? 0.32 : 0.26).cgColor)
            ctx.fill(CGRect(x: unifiedGutterWidth, y: rect.minY, width: rect.width - unifiedGutterWidth, height: rect.height))
        }

        // Gutter separator
        let gutterSep = (isDark ? NSColor(white: 1, alpha: 0.06) : NSColor(white: 0, alpha: 0.07)).cgColor
        ctx.setFillColor(gutterSep)
        ctx.fill(CGRect(x: unifiedGutterWidth - 1, y: rect.minY, width: 0.75, height: rect.height))

        let pColor = prefixColor(for: kind)
        let numColor = isDark ? NSColor(white: 0.50, alpha: 1) : NSColor(white: 0.48, alpha: 1)
        let baselineY = rect.minY + 14.5

        if hasComment {
            ctx.setFillColor(NSColor.systemOrange.cgColor)
            ctx.fill(CGRect(x: 2, y: rect.minY + 3, width: 2.5, height: rect.height - 6))
        } else if canComment && hoveredRowIndex == rowIndex {
            let plusAttr = NSAttributedString(
                string: "+",
                attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .bold), .foregroundColor: NSColor.controlAccentColor]
            )
            drawCTString(plusAttr, at: CGPoint(x: 4, y: baselineY), in: ctx)
        }

        if let oldLine {
            drawRightAlignedNumber(oldLine, rightX: 40, baselineY: baselineY, color: kind == .removed ? pColor : numColor, in: ctx)
        }
        if let newLine {
            drawRightAlignedNumber(newLine, rightX: 78, baselineY: baselineY, color: kind == .added ? pColor : numColor, in: ctx)
        }
        let prefixChar: String = kind == .added ? "+" : (kind == .removed ? "-" : " ")
        if prefixChar != " " {
            let attr = NSAttributedString(string: prefixChar, attributes: [.font: monoLineNumFont, .foregroundColor: pColor])
            drawCTString(attr, at: CGPoint(x: 84, y: baselineY), in: ctx)
        }

        let textX = unifiedGutterWidth + 8
        drawCodeTextWithInlineSpans(
            ctx: ctx,
            text: text,
            kind: kind,
            inlineSpans: inlineSpans,
            originX: textX,
            rowRect: rect,
            clipRect: CGRect(x: unifiedGutterWidth, y: rect.minY, width: max(0, rect.width - unifiedGutterWidth), height: rect.height)
        )
    }

    private func drawSplitRow(
        ctx: CGContext,
        rect: NSRect,
        rowIndex: Int,
        left: FfiAlignedDiffCell,
        right: FfiAlignedDiffCell,
        hasLeftComment: Bool,
        hasRightComment: Bool
    ) {
        let midX = floor(rect.width * 0.5)
        let leftRect = NSRect(x: 0, y: rect.minY, width: midX, height: rect.height)
        let rightRect = NSRect(x: midX + 1, y: rect.minY, width: max(0, rect.width - midX - 1), height: rect.height)

        drawSplitCell(
            ctx: ctx,
            rect: leftRect,
            rowIndex: rowIndex,
            cell: left,
            isRightSide: false,
            hasComment: hasLeftComment
        )
        drawSplitCell(
            ctx: ctx,
            rect: rightRect,
            rowIndex: rowIndex,
            cell: right,
            isRightSide: true,
            hasComment: hasRightComment
        )

        // Center divider
        let divider = (isDark ? NSColor(white: 1, alpha: 0.10) : NSColor(white: 0, alpha: 0.11)).cgColor
        ctx.setFillColor(divider)
        ctx.fill(CGRect(x: midX, y: rect.minY, width: 1, height: rect.height))
    }

    private func drawSplitCell(
        ctx: CGContext,
        rect: NSRect,
        rowIndex: Int,
        cell: FfiAlignedDiffCell,
        isRightSide: Bool,
        hasComment: Bool
    ) {
        if let bg = rowBackgroundColor(for: cell.kind) {
            ctx.setFillColor(bg.cgColor)
            ctx.fill(rect)
        }

        let targetSide: DiffCommentSide = isRightSide ? .new : .old
        if isRowInGutterDrag(rowIndex, side: targetSide) {
            ctx.setFillColor(NSColor.controlAccentColor.withAlphaComponent(isDark ? 0.22 : 0.14).cgColor)
            ctx.fill(rect)
        } else if isRowInCodeSelection(rowIndex, splitRight: isRightSide) {
            ctx.setFillColor(NSColor.selectedTextBackgroundColor.withAlphaComponent(isDark ? 0.32 : 0.26).cgColor)
            ctx.fill(CGRect(x: rect.minX + splitGutterWidth, y: rect.minY, width: max(0, rect.width - splitGutterWidth), height: rect.height))
        }

        let gutterEnd = rect.minX + splitGutterWidth
        let gutterSep = (isDark ? NSColor(white: 1, alpha: 0.06) : NSColor(white: 0, alpha: 0.07)).cgColor
        ctx.setFillColor(gutterSep)
        ctx.fill(CGRect(x: gutterEnd - 1, y: rect.minY, width: 0.75, height: rect.height))

        let baselineY = rect.minY + 14.5
        if hasComment {
            ctx.setFillColor(NSColor.systemOrange.cgColor)
            ctx.fill(CGRect(x: rect.minX + 2, y: rect.minY + 3, width: 2.5, height: rect.height - 6))
        } else if canComment && hoveredRowIndex == rowIndex && hoveredSplitRight == isRightSide && cell.lineNumber != nil {
            let plusAttr = NSAttributedString(
                string: "+",
                attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .bold), .foregroundColor: NSColor.controlAccentColor]
            )
            drawCTString(plusAttr, at: CGPoint(x: rect.minX + 4, y: baselineY), in: ctx)
        }

        let pColor = prefixColor(for: cell.kind)
        if let num = cell.lineNumber {
            let color = (cell.kind == .added || cell.kind == .removed)
                ? pColor
                : (isDark ? NSColor(white: 0.50, alpha: 1) : NSColor(white: 0.48, alpha: 1))
            drawRightAlignedNumber(num, rightX: rect.minX + 40, baselineY: baselineY, color: color, in: ctx)
        }
        let prefixChar: String = cell.kind == .added ? "+" : (cell.kind == .removed ? "-" : " ")
        if prefixChar != " " {
            let attr = NSAttributedString(string: prefixChar, attributes: [.font: monoLineNumFont, .foregroundColor: pColor])
            drawCTString(attr, at: CGPoint(x: rect.minX + 44, y: baselineY), in: ctx)
        }

        if cell.kind != .empty {
            let clip = CGRect(x: gutterEnd, y: rect.minY, width: max(0, rect.maxX - gutterEnd - 4), height: rect.height)
            drawCodeTextWithInlineSpans(
                ctx: ctx,
                text: cell.text,
                kind: cell.kind,
                inlineSpans: cell.inlineSpans,
                originX: gutterEnd + 6,
                rowRect: rect,
                clipRect: clip
            )
        }
    }

    private func drawCodeTextWithInlineSpans(
        ctx: CGContext,
        text: String,
        kind: FfiAlignedDiffCellKind,
        inlineSpans: [FfiDiffInlineSpan],
        originX: CGFloat,
        rowRect: NSRect,
        clipRect: CGRect
    ) {
        let box = DiffCTLineCache.line(
            text: text,
            language: language,
            isDark: isDark,
            muted: kind == .whitespaceMuted
        )

        ctx.saveGState()
        ctx.clip(to: clipRect)

        // Draw word-level inline diff highlight pills behind changed tokens
        if let pillColor = inlineHighlightColor(for: kind), !inlineSpans.isEmpty {
            ctx.setFillColor(pillColor.cgColor)
            let utf16Total = (text as NSString).length
            for span in inlineSpans where span.changed && span.lenUtf16 > 0 {
                let startIdx = min(Int(span.startUtf16), utf16Total)
                let endIdx = min(Int(span.startUtf16 + span.lenUtf16), utf16Total)
                guard endIdx > startIdx else { continue }
                let x0 = originX + CTLineGetOffsetForStringIndex(box.line, startIdx, nil)
                let x1 = originX + CTLineGetOffsetForStringIndex(box.line, endIdx, nil)
                let w = max(2, x1 - x0)
                let pillRect = CGRect(x: x0, y: rowRect.minY + 2, width: w, height: rowRect.height - 4)
                let path = CGPath(roundedRect: pillRect, cornerWidth: 2.5, cornerHeight: 2.5, transform: nil)
                ctx.addPath(path)
                ctx.fillPath()
            }
        }

        drawCTLine(box.line, at: CGPoint(x: originX, y: rowRect.minY + 14.5), in: ctx)
        ctx.restoreGState()
    }

    private func drawCommentBanner(ctx: CGContext, rect: NSRect, comment: DiffLineReviewComment) {
        let cardRect = NSRect(x: 12, y: rect.minY + 3, width: max(120, min(rect.width, viewportWidth) - 24), height: rect.height - 6)
        let path = CGPath(roundedRect: cardRect, cornerWidth: 6, cornerHeight: 6, transform: nil)
        let tint = comment.isOutdated ? NSColor.systemOrange : NSColor.controlAccentColor
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setFillColor(tint.withAlphaComponent(isDark ? 0.16 : 0.10).cgColor)
        ctx.fillPath()
        ctx.addPath(path)
        ctx.setStrokeColor(tint.withAlphaComponent(0.38).cgColor)
        ctx.setLineWidth(0.75)
        ctx.strokePath()
        ctx.restoreGState()

        let prefix = comment.isOutdated ? "[\(comment.locationLabel) · Outdated] " : "[\(comment.locationLabel)] "
        let full = NSMutableAttributedString(
            string: prefix,
            attributes: [.font: NSFont.monospacedSystemFont(ofSize: 10.5, weight: .semibold), .foregroundColor: tint]
        )
        let bodyClean = comment.body.replacingOccurrences(of: "\n", with: " ")
        full.append(NSAttributedString(
            string: bodyClean,
            attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .regular),
                .foregroundColor: isDark ? NSColor(white: 0.90, alpha: 1) : NSColor(white: 0.14, alpha: 1),
            ]
        ))
        ctx.saveGState()
        ctx.clip(to: NSRect(x: cardRect.minX + 8, y: cardRect.minY, width: max(20, cardRect.width - 36), height: cardRect.height))
        drawCTString(full, at: CGPoint(x: cardRect.minX + 10, y: cardRect.minY + 17), in: ctx)
        ctx.restoreGState()

        let removeRect = NSRect(x: cardRect.maxX - 24, y: cardRect.minY + 3, width: 20, height: 20)
        let xAttr = NSAttributedString(
            string: "×",
            attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.secondaryLabelColor]
        )
        drawCTString(xAttr, at: CGPoint(x: removeRect.minX + 6, y: removeRect.minY + 14.5), in: ctx)
        commentRemoveHits.append(CommentRemoveHit(rect: removeRect, commentId: comment.id))
    }

    private func drawRightAlignedNumber(_ value: UInt32, rightX: CGFloat, baselineY: CGFloat, color: NSColor, in ctx: CGContext) {
        let attr = NSAttributedString(string: "\(value)", attributes: [.font: monoLineNumFont, .foregroundColor: color])
        let line = CTLineCreateWithAttributedString(attr)
        let w = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
        drawCTLine(line, at: CGPoint(x: rightX - w, y: baselineY), in: ctx)
    }

    private func drawCTString(_ attr: NSAttributedString, at point: CGPoint, in ctx: CGContext) {
        drawCTLine(CTLineCreateWithAttributedString(attr), at: point, in: ctx)
    }

    private func drawCTLine(_ line: CTLine, at baselineOrigin: CGPoint, in ctx: CGContext) {
        ctx.saveGState()
        // View is flipped (y increases downward); invert text matrix so CoreText draws right-side up.
        ctx.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        ctx.textPosition = baselineOrigin
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }

    // MARK: - Selection Helpers

    private func isRowInGutterDrag(_ rowIndex: Int, side: DiffCommentSide? = nil) -> Bool {
        guard let drag = gutterDrag else { return false }
        if let side, drag.side != side { return false }
        let lo = min(drag.startRow, drag.currentRow)
        let hi = max(drag.startRow, drag.currentRow)
        return rowIndex >= lo && rowIndex <= hi
    }

    private func isRowInCodeSelection(_ rowIndex: Int, splitRight: Bool) -> Bool {
        guard let sel = codeSelection else { return false }
        if isSplit && sel.splitRightSide != splitRight { return false }
        let lo = min(sel.startRow, sel.endRow)
        let hi = max(sel.startRow, sel.endRow)
        return rowIndex >= lo && rowIndex <= hi
    }

    // MARK: - Mouse & Keyboard Events (Dual-Zone)

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let nextRow = rowIndex(atY: pt.y)
        let nextRight = isSplit && pt.x > bounds.width * 0.5
        if nextRow != hoveredRowIndex || nextRight != hoveredSplitRight {
            hoveredRowIndex = nextRow
            hoveredSplitRight = nextRight
            needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        if hoveredRowIndex != nil {
            hoveredRowIndex = nil
            needsDisplay = true
        }
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        let pt = convert(event.locationInWindow, from: nil)

        // 1. Check inline comment remove buttons
        for hit in commentRemoveHits where hit.rect.contains(pt) {
            onRemoveComment?(hit.commentId)
            return
        }

        // 2. Check hunk header action pills
        for hit in hunkButtonHits where hit.rect.contains(pt) {
            switch hit.action {
            case .keep:
                onDecideHunk?(hit.hunkIndex, .kept)
            case .reject:
                onDecideHunk?(hit.hunkIndex, .rejected)
            case .comment:
                onRequestComment?(DiffLineCommentRequest(
                    side: .hunk,
                    startLine: nil,
                    endLine: nil,
                    hunkIndex: hit.hunkIndex,
                    hunkHeader: hit.header,
                    quotedCode: ""
                ))
            }
            return
        }

        guard let idx = rowIndex(atY: pt.y) else { return }
        switch rows[idx] {
        case .hunkHeader(let hunkIndex, _, _, _):
            onSelectHunk?(hunkIndex)
            return
        case .commentBanner:
            return
        case .unifiedLine(let hunkIndex, let hunkHeader, let oldLine, let newLine, let kind, _, _, _):
            if pt.x < unifiedGutterWidth, canComment {
                let side: DiffCommentSide = (kind == .removed || (newLine == nil && oldLine != nil)) ? .old : .new
                gutterDrag = GutterDrag(startRow: idx, currentRow: idx, side: side, hunkIndex: hunkIndex, hunkHeader: hunkHeader)
                codeSelection = nil
            } else {
                gutterDrag = nil
                codeSelection = CodeSelection(startRow: idx, endRow: idx, splitRightSide: false)
            }
            needsDisplay = true

        case .splitRow(let hunkIndex, let hunkHeader, let left, let right, _, _):
            let midX = floor(bounds.width * 0.5)
            let onRight = pt.x > midX
            let localX = onRight ? (pt.x - midX - 1) : pt.x
            if localX < splitGutterWidth, canComment {
                let hasNum = onRight ? (right.lineNumber != nil) : (left.lineNumber != nil)
                if hasNum {
                    gutterDrag = GutterDrag(
                        startRow: idx,
                        currentRow: idx,
                        side: onRight ? .new : .old,
                        hunkIndex: hunkIndex,
                        hunkHeader: hunkHeader
                    )
                    codeSelection = nil
                }
            } else {
                gutterDrag = nil
                codeSelection = CodeSelection(startRow: idx, endRow: idx, splitRightSide: onRight)
            }
            needsDisplay = true
        }
    }

    override func mouseDragged(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard let idx = rowIndex(atY: pt.y) else { return }
        if gutterDrag != nil {
            if gutterDrag?.currentRow != idx {
                gutterDrag?.currentRow = idx
                needsDisplay = true
            }
        } else if codeSelection != nil {
            if codeSelection?.endRow != idx {
                codeSelection?.endRow = idx
                needsDisplay = true
            }
        }
    }

    override func mouseUp(with event: NSEvent) {
        guard let drag = gutterDrag else { return }
        gutterDrag = nil
        needsDisplay = true
        emitLineComment(for: drag)
    }

    private func emitLineComment(for drag: GutterDrag) {
        let lo = min(drag.startRow, drag.currentRow)
        let hi = max(drag.startRow, drag.currentRow)
        var lineNumbers: [UInt32] = []
        var excerptLines: [String] = []

        for idx in lo...hi where idx < rows.count {
            switch rows[idx] {
            case .unifiedLine(_, _, let oldLine, let newLine, _, let text, _, _):
                let num = drag.side == .old ? (oldLine ?? newLine) : (newLine ?? oldLine)
                if let num { lineNumbers.append(num) }
                excerptLines.append(text)
            case .splitRow(_, _, let left, let right, _, _):
                let cell = drag.side == .old ? left : right
                if cell.kind != .empty {
                    if let num = cell.lineNumber { lineNumbers.append(num) }
                    excerptLines.append(cell.text)
                }
            default:
                break
            }
        }

        let startLine = lineNumbers.min()
        let endLine = lineNumbers.max()
        onRequestComment?(DiffLineCommentRequest(
            side: drag.side,
            startLine: startLine,
            endLine: endLine,
            hunkIndex: drag.hunkIndex,
            hunkHeader: drag.hunkHeader,
            quotedCode: excerptLines.joined(separator: "\n")
        ))
    }

    private func selectedCodeText() -> String? {
        guard let sel = codeSelection else { return nil }
        let lo = min(sel.startRow, sel.endRow)
        let hi = max(sel.startRow, sel.endRow)
        var lines: [String] = []
        for idx in lo...hi where idx < rows.count {
            switch rows[idx] {
            case .unifiedLine(_, _, _, _, _, let text, _, _):
                lines.append(text)
            case .splitRow(_, _, let left, let right, _, _):
                let cell = sel.splitRightSide ? right : left
                if cell.kind != .empty {
                    lines.append(cell.text)
                }
            default:
                break
            }
        }
        return lines.isEmpty ? nil : lines.joined(separator: "\n")
    }

    @objc func copy(_ sender: Any?) {
        guard let text = selectedCodeText() else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard let text = selectedCodeText(), !text.isEmpty else { return nil }
        let menu = NSMenu()
        let copyItem = NSMenuItem(title: "Copy Code (No Line Numbers)", action: #selector(copy(_:)), keyEquivalent: "c")
        copyItem.target = self
        menu.addItem(copyItem)
        if canComment, let sel = codeSelection {
            let cmtItem = NSMenuItem(title: "Add Review Comment on Selection", action: #selector(commentOnCodeSelection(_:)), keyEquivalent: "")
            cmtItem.target = self
            cmtItem.representedObject = sel
            menu.addItem(cmtItem)
        }
        return menu
    }

    @objc private func commentOnCodeSelection(_ sender: NSMenuItem) {
        guard let sel = codeSelection else { return }
        let lo = min(sel.startRow, sel.endRow)
        var hunkIdx = 0
        var hunkHeader = ""
        let side: DiffCommentSide = isSplit ? (sel.splitRightSide ? .new : .old) : .new
        if lo < rows.count {
            switch rows[lo] {
            case .unifiedLine(let hi, let hh, _, _, _, _, _, _):
                hunkIdx = hi; hunkHeader = hh
            case .splitRow(let hi, let hh, _, _, _, _):
                hunkIdx = hi; hunkHeader = hh
            default: break
            }
        }
        emitLineComment(for: GutterDrag(startRow: sel.startRow, currentRow: sel.endRow, side: side, hunkIndex: hunkIdx, hunkHeader: hunkHeader))
    }
}

// MARK: - 30pt Dual-Column Diff Overview Ruler

private final class DiffOverviewRulerView: NSView {
    private var totalRows: Int = 1
    private var markers: [DiffRulerMarker] = []
    private var isDark: Bool = true
    private var viewportTopFraction: CGFloat = 0
    private var viewportHeightFraction: CGFloat = 1
    var onScrubFraction: ((CGFloat) -> Void)?

    override var isFlipped: Bool { true }

    func configure(totalRows: Int, markers: [DiffRulerMarker], isDark: Bool) {
        self.totalRows = max(1, totalRows)
        self.markers = markers
        self.isDark = isDark
        needsDisplay = true
    }

    func updateViewport(topFraction: CGFloat, heightFraction: CGFloat) {
        guard abs(topFraction - viewportTopFraction) > 0.001
            || abs(heightFraction - viewportHeightFraction) > 0.001 else { return }
        viewportTopFraction = topFraction
        viewportHeightFraction = heightFraction
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let bg = isDark ? NSColor(white: 0.115, alpha: 1) : NSColor(white: 0.96, alpha: 1)
        ctx.setFillColor(bg.cgColor)
        ctx.fill(dirtyRect)

        // Left hairline border
        let border = (isDark ? NSColor(white: 1, alpha: 0.08) : NSColor(white: 0, alpha: 0.08)).cgColor
        ctx.setFillColor(border)
        ctx.fill(CGRect(x: 0, y: 0, width: 0.75, height: bounds.height))

        let h = max(1, bounds.height)
        let rowScale = h / CGFloat(totalRows)
        let tickH = max(2.0, min(6.0, rowScale))

        let delColor = (isDark ? NSColor(srgbRed: 0.92, green: 0.32, blue: 0.36, alpha: 0.78) : NSColor(srgbRed: 0.84, green: 0.22, blue: 0.26, alpha: 0.72)).cgColor
        let addColor = (isDark ? NSColor(srgbRed: 0.24, green: 0.78, blue: 0.42, alpha: 0.78) : NSColor(srgbRed: 0.14, green: 0.64, blue: 0.30, alpha: 0.72)).cgColor
        let cmtColor = NSColor.systemOrange.cgColor

        for m in markers {
            let y = CGFloat(m.rowIndex) * rowScale
            if m.hasDeletion {
                ctx.setFillColor(delColor)
                ctx.fill(CGRect(x: 3, y: y, width: 10, height: tickH))
            }
            if m.hasAddition {
                ctx.setFillColor(addColor)
                ctx.fill(CGRect(x: 15, y: y, width: 10, height: tickH))
            }
            if m.hasComment {
                ctx.setFillColor(cmtColor)
                ctx.fill(CGRect(x: 26, y: y, width: 3, height: max(4, tickH)))
            }
        }

        // Translucent viewport indicator
        let vpY = viewportTopFraction * h
        let vpH = max(16, viewportHeightFraction * h)
        let vpRect = CGRect(x: 1, y: vpY, width: bounds.width - 2, height: min(vpH, h - vpY))
        ctx.setFillColor((isDark ? NSColor(white: 1, alpha: 0.12) : NSColor(white: 0, alpha: 0.09)).cgColor)
        ctx.fill(vpRect)
        ctx.setStrokeColor((isDark ? NSColor(white: 1, alpha: 0.24) : NSColor(white: 0, alpha: 0.20)).cgColor)
        ctx.setLineWidth(0.75)
        ctx.stroke(vpRect)
    }

    override func mouseDown(with event: NSEvent) {
        scrub(with: event)
    }

    override func mouseDragged(with event: NSEvent) {
        scrub(with: event)
    }

    private func scrub(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let frac = min(max(0, pt.y / max(1, bounds.height)), 1)
        onScrubFraction?(frac)
    }
}
