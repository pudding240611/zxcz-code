import AppKit
import SwiftUI

final class TranscriptFlippedView: NSView {
    override var isFlipped: Bool { true }
}

final class TranscriptPassthroughScrollView: NSScrollView {
    var allowVerticalScroll = false

    override func scrollWheel(with event: NSEvent) {
        if abs(event.scrollingDeltaY) >= abs(event.scrollingDeltaX) {
            if !allowVerticalScroll || (documentView?.frame.height ?? 0) <= contentView.bounds.height + 1 {
                nextResponder?.scrollWheel(with: event)
                return
            }
        }
        super.scrollWheel(with: event)
    }
}

final class TranscriptCopyButton: NSButton {
    private var textToCopy = "", copied = false
    private var resetWorkItem: DispatchWorkItem?
    var onCopiedStateChange: ((Bool) -> Void)?
    var isShowingCopied: Bool { copied }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true; isBordered = false; setButtonType(.momentaryChange); imagePosition = .imageOnly
        layer?.cornerRadius = 5; target = self; action = #selector(handleCopy)
        configure(text: "", isDark: true)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(text: String, isDark: Bool) {
        textToCopy = text
        layer?.backgroundColor = TranscriptRowRenderer.resolvedCGColor(NSColor.controlBackgroundColor.withAlphaComponent(isDark ? 0.85 : 0.92), isDark: isDark)
        updateIcon()
    }

    func reset() { resetWorkItem?.cancel(); resetWorkItem = nil; copied = false; updateIcon() }

    private func updateIcon() {
        let sym = copied ? "checkmark" : "doc.on.doc"
        image = NSImage(systemSymbolName: sym, accessibilityDescription: copied ? "Copied" : "Copy")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .medium))
        contentTintColor = copied ? .systemGreen : .secondaryLabelColor
        toolTip = copied ? "Copied" : "Copy"
    }

    @objc private func handleCopy() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(textToCopy, forType: .string)
        copied = true; updateIcon(); onCopiedStateChange?(true)
        resetWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.copied = false; self.updateIcon(); self.onCopiedStateChange?(false)
        }
        resetWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4, execute: item)
    }
}

class TranscriptBaseCellView: NSTableCellView {
    override var isFlipped: Bool { true }

    func contentRect() -> NSRect {
        let w = TranscriptLayoutMetrics.contentWidth(forTableWidth: bounds.width)
        return NSRect(x: TranscriptLayoutMetrics.contentX(forCellWidth: bounds.width, contentWidth: w), y: 0, width: w, height: bounds.height)
    }

    static func styleLayer(_ view: NSView, bg: NSColor?, border: NSColor? = nil, borderWidth: CGFloat = 0, radius: CGFloat = 0, isDark: Bool) {
        view.wantsLayer = true; view.layer?.cornerRadius = radius; view.layer?.borderWidth = borderWidth
        view.layer?.backgroundColor = bg.map { TranscriptRowRenderer.resolvedCGColor($0, isDark: isDark) }
        view.layer?.borderColor = border.map { TranscriptRowRenderer.resolvedCGColor($0, isDark: isDark) }
    }

    static func makeProseTextView() -> NSTextView {
        let storage = NSTextStorage()
        let layoutManager = NSLayoutManager()
        storage.addLayoutManager(layoutManager)
        let container = NSTextContainer()
        container.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
        container.lineFragmentPadding = 0
        container.widthTracksTextView = false
        container.heightTracksTextView = false
        layoutManager.addTextContainer(container)

        let tv = NSTextView(frame: .zero, textContainer: container)
        tv.isEditable = false; tv.isSelectable = true; tv.isRichText = true
        tv.importsGraphics = false; tv.allowsUndo = false; tv.drawsBackground = false
        tv.isVerticallyResizable = false; tv.isHorizontallyResizable = false
        tv.textContainerInset = .zero
        tv.linkTextAttributes = [.cursor: NSCursor.pointingHand]
        return tv
    }

    static func makeLabel(font: NSFont, color: NSColor, lineBreakMode: NSLineBreakMode = .byTruncatingTail) -> NSTextField {
        let l = NSTextField(labelWithString: "")
        l.font = font; l.textColor = color; l.lineBreakMode = lineBreakMode
        l.maximumNumberOfLines = 1; l.usesSingleLineMode = true
        return l
    }

    static func makeSymbolView() -> NSImageView {
        let iv = NSImageView(); iv.imageScaling = .scaleProportionallyDown; return iv
    }

    static func setSymbol(_ iv: NSImageView, name: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor) {
        iv.image = NSImage(systemSymbolName: name, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: size, weight: weight))
        iv.contentTintColor = color
    }
}

class TranscriptHoverCopyCellView: TranscriptBaseCellView {
    let copyButton = TranscriptCopyButton(frame: .zero)
    private var hoverArea: NSTrackingArea?
    private var isHovered = false
    var copyableText = ""

    func installCopyButton() {
        copyButton.isHidden = true
        copyButton.onCopiedStateChange = { [weak self] _ in self?.syncCopyVisibility() }
        addSubview(copyButton)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        isHovered = false; copyButton.reset(); copyButton.isHidden = true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverArea { removeTrackingArea(hoverArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area); hoverArea = area
    }

    override func mouseEntered(with event: NSEvent) { isHovered = true; syncCopyVisibility() }
    override func mouseExited(with event: NSEvent) { isHovered = false; syncCopyVisibility() }
    func syncCopyVisibility() { copyButton.isHidden = copyableText.isEmpty || (!isHovered && !copyButton.isShowingCopied) }
}

final class TranscriptUserCellView: TranscriptHoverCopyCellView {
    private let bubbleView = TranscriptFlippedView()
    private let textView = TranscriptBaseCellView.makeProseTextView()
    private var attributed = NSAttributedString()

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(bubbleView); bubbleView.addSubview(textView); installCopyButton()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(row: FfiTranscriptRow, style: TranscriptRenderStyle) {
        let content = TranscriptRowRenderer.combinedBody(for: row)
        copyableText = content
        attributed = TranscriptRowRenderer.styledText(content.isEmpty ? " " : content, font: .systemFont(ofSize: CGFloat(style.proseFontSize)), color: .labelColor, lineSpacing: 3.5)
        textView.textStorage?.setAttributedString(attributed)
        Self.styleLayer(bubbleView, bg: NSColor(style.theme.userBubbleBg), border: NSColor(style.theme.userBubbleBorder), borderWidth: 0.8, radius: 16, isDark: style.isDark)
        copyButton.configure(text: content, isDark: style.isDark)
        syncCopyVisibility(); needsLayout = true
    }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self
        let maxBubbleW = min(M.userBubbleMaxWidth, max(140, content.width - M.userBubbleMinLeadingGap))
        let maxTextW = max(80, maxBubbleW - M.userBubblePaddingH * 2)
        let natural = attributed.boundingRect(with: NSSize(width: maxTextW, height: CGFloat.greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading])
        let textW = min(maxTextW, max(24, ceil(natural.width) + 8))
        let textH = max(18, ceil(natural.height) + 2)
        let bubbleW = min(maxBubbleW, textW + M.userBubblePaddingH * 2)
        let bubbleH = textH + M.userBubblePaddingV * 2
        let bubbleX = content.maxX - bubbleW

        bubbleView.frame = NSRect(x: bubbleX, y: M.userBubbleTopPadding, width: bubbleW, height: bubbleH)
        textView.frame = NSRect(x: M.userBubblePaddingH, y: M.userBubblePaddingV, width: bubbleW - M.userBubblePaddingH * 2, height: textH)
        textView.textContainer?.containerSize = NSSize(width: textView.frame.width, height: .greatestFiniteMagnitude)
        copyButton.frame = NSRect(x: max(content.minX, bubbleX - 28), y: M.userBubbleTopPadding + bubbleH - 26, width: 22, height: 22)
    }
}

private final class TranscriptQuoteView: NSView {
    override var isFlipped: Bool { true }
    private let rail = NSView()
    private let textView = TranscriptBaseCellView.makeProseTextView()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        addSubview(rail); addSubview(textView)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(_ attr: NSAttributedString, isDark: Bool) {
        textView.textStorage?.setAttributedString(attr)
        TranscriptBaseCellView.styleLayer(rail, bg: NSColor.secondaryLabelColor.withAlphaComponent(0.45), radius: 1.25, isDark: isDark)
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let M = TranscriptLayoutMetrics.self
        let textX = M.quoteRailWidth + M.quoteRailGap
        let textW = max(40, bounds.width - textX), textH = max(0, bounds.height - M.quotePaddingV * 2)
        rail.frame = NSRect(x: 0, y: M.quotePaddingV, width: M.quoteRailWidth, height: textH)
        textView.frame = NSRect(x: textX, y: M.quotePaddingV, width: textW, height: textH)
        textView.textContainer?.containerSize = NSSize(width: textW, height: .greatestFiniteMagnitude)
    }
}

final class TranscriptCodeCardView: NSView {
    override var isFlipped: Bool { true }
    private let headerBar = TranscriptFlippedView()
    private let langIcon = TranscriptBaseCellView.makeSymbolView()
    private let langBadge = TranscriptBaseCellView.makeLabel(font: .monospacedSystemFont(ofSize: 11, weight: .semibold), color: .secondaryLabelColor)
    private let lineCountLabel = TranscriptBaseCellView.makeLabel(font: .monospacedSystemFont(ofSize: 10, weight: .regular), color: .tertiaryLabelColor)
    private let copyButton = TranscriptCopyButton(frame: .zero)
    private let headerDivider = NSView()
    private let scrollView = TranscriptPassthroughScrollView()
    private let docView = TranscriptFlippedView()
    private let gutterView = TranscriptBaseCellView.makeProseTextView()
    private let gutterDivider = NSView()
    let codeView = TranscriptBaseCellView.makeProseTextView()

    private var lineCount = 1, showLineNumbers = true
    private var codeFontSize: CGFloat = 12, measuredCodeWidth: CGFloat = 80
    private var lastOwnerItemId: String?
    private var lastGutterKey: (lines: Int, fontTenths: Int)?
    private(set) var isShowingPlainPlaceholder = false
    var documentFrame: NSRect { docView.frame }
    var scrollOrigin: NSPoint { scrollView.contentView.bounds.origin }
    var visibleClipHeight: CGFloat { scrollView.contentView.bounds.height }
    var scrollerStyle: NSScroller.Style {
        get { scrollView.scrollerStyle }
        set { scrollView.scrollerStyle = newValue; needsLayout = true }
    }
    func scrollContent(to point: NSPoint) {
        scrollView.contentView.scroll(to: point)
        scrollView.reflectScrolledClipView(scrollView.contentView)
    }
    func resetForReuse() {
        copyButton.reset()
        lastOwnerItemId = nil
        lastGutterKey = nil
        isShowingPlainPlaceholder = false
        scrollContent(to: .zero)
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true; layer?.masksToBounds = true
        ([headerBar, headerDivider, scrollView] as [NSView]).forEach { addSubview($0) }
        ([langIcon, langBadge, lineCountLabel, copyButton] as [NSView]).forEach { headerBar.addSubview($0) }
        scrollView.hasHorizontalScroller = true; scrollView.hasVerticalScroller = false
        scrollView.autohidesScrollers = true; scrollView.drawsBackground = false; scrollView.borderType = .noBorder
        scrollView.documentView = docView
        gutterView.isSelectable = false
        // Unlimited container width prevents tabs/CJK/emoji from wrapping and clipping against fixed height.
        codeView.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        ([gutterView, gutterDivider, codeView] as [NSView]).forEach { docView.addSubview($0) }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(
        language: String?,
        code: String,
        lineCount: Int,
        style: TranscriptRenderStyle,
        renderCache: TranscriptRenderCache,
        ownerItemId: String,
        allowSyncHighlight: Bool = true
    ) {
        if lastOwnerItemId != ownerItemId {
            lastOwnerItemId = ownerItemId
            scrollContent(to: .zero)
        }
        self.lineCount = max(1, lineCount)
        showLineNumbers = style.showCodeLineNumbers && self.lineCount > 1
        codeFontSize = CGFloat(style.codeFontSize)
        let targetScrollerStyle: NSScroller.Style = style.legacyScrollers ? .legacy : NSScroller.preferredScrollerStyle
        if scrollView.scrollerStyle != targetScrollerStyle {
            scrollView.scrollerStyle = targetScrollerStyle
        }

        let prepared = renderCache.cachedOrPlaceholderCode(
            code,
            language: language,
            fontSize: codeFontSize,
            style: style,
            allowSyncHighlight: allowSyncHighlight
        )
        isShowingPlainPlaceholder = prepared.isPlaceholder
        measuredCodeWidth = prepared.measuredWidth

        let langStyle = FileTypeStyle.forLanguage(language)
        TranscriptBaseCellView.setSymbol(langIcon, name: langStyle.symbol, size: 10.5, color: NSColor(langStyle.color))
        langBadge.stringValue = langStyle.badge
        lineCountLabel.stringValue = self.lineCount > 1 ? "· \(self.lineCount) lines" : ""
        lineCountLabel.isHidden = self.lineCount <= 1
        copyButton.configure(text: code, isDark: style.isDark)

        TranscriptBaseCellView.styleLayer(self, bg: NSColor(style.theme.bgCodeBlock), border: NSColor.separatorColor.withAlphaComponent(0.55), borderWidth: 0.7, radius: 9, isDark: style.isDark)
        TranscriptBaseCellView.styleLayer(headerBar, bg: NSColor(style.theme.bgCodeHeader), isDark: style.isDark)
        TranscriptBaseCellView.styleLayer(headerDivider, bg: NSColor.separatorColor.withAlphaComponent(0.45), isDark: style.isDark)
        TranscriptBaseCellView.styleLayer(gutterDivider, bg: NSColor.separatorColor.withAlphaComponent(0.28), isDark: style.isDark)

        codeView.textStorage?.setAttributedString(prepared.attributed)
        gutterView.isHidden = !showLineNumbers; gutterDivider.isHidden = !showLineNumbers
        if showLineNumbers {
            let gutterKey = (lines: self.lineCount, fontTenths: style.fontScale.codeTenths)
            if lastGutterKey == nil || lastGutterKey! != gutterKey {
                lastGutterKey = gutterKey
                let lineH = TranscriptLayoutMetrics.codeLineHeight(fontSize: codeFontSize)
                let para = NSMutableParagraphStyle(); para.alignment = .right; para.minimumLineHeight = lineH; para.maximumLineHeight = lineH
                gutterView.textStorage?.setAttributedString(NSAttributedString(
                    string: (1...self.lineCount).map(String.init).joined(separator: "\n"),
                    attributes: [.font: NSFont.monospacedSystemFont(ofSize: max(codeFontSize - 0.5, 10), weight: .regular), .foregroundColor: NSColor.quaternaryLabelColor, .paragraphStyle: para]
                ))
            }
        } else {
            lastGutterKey = nil
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let M = TranscriptLayoutMetrics.self, w = bounds.width, headerH = M.codeHeaderHeight
        headerBar.frame = NSRect(x: 0, y: 0, width: w, height: headerH)
        langIcon.frame = NSRect(x: 11, y: (headerH - 14) / 2, width: 14, height: 14)
        langBadge.sizeToFit()
        langBadge.frame = NSRect(x: 31, y: (headerH - langBadge.frame.height) / 2, width: langBadge.frame.width, height: langBadge.frame.height)
        if !lineCountLabel.isHidden {
            lineCountLabel.sizeToFit()
            lineCountLabel.frame = NSRect(x: langBadge.frame.maxX + 6, y: (headerH - lineCountLabel.frame.height) / 2, width: lineCountLabel.frame.width, height: lineCountLabel.frame.height)
        }
        copyButton.frame = NSRect(x: max(11, w - 33), y: (headerH - 22) / 2, width: 22, height: 22)
        headerDivider.frame = NSRect(x: 0, y: headerH, width: w, height: M.codeSeparatorHeight)

        let bodyY = headerH + M.codeSeparatorHeight, bodyH = max(20, bounds.height - bodyY)
        scrollView.frame = NSRect(x: 0, y: bodyY, width: w, height: bodyH)

        let charW = ("M" as NSString).size(withAttributes: [.font: NSFont.monospacedSystemFont(ofSize: codeFontSize, weight: .regular)]).width
        let gutterW: CGFloat = showLineNumbers ? (ceil(CGFloat(max(2, String(lineCount).count)) * charW) + M.codeGutterPaddingH * 2) : 0
        let codeX = showLineNumbers ? (gutterW + 1) : 0
        let neededCodeW = max(80, measuredCodeWidth + 16)
        let docW = max(w, codeX + neededCodeW + M.codePaddingH * 2)
        let textH = CGFloat(lineCount) * M.codeLineHeight(fontSize: codeFontSize)
        let minContentH = textH + M.codePaddingV * 2
        docView.frame = NSRect(x: 0, y: 0, width: docW, height: max(bodyH, minContentH))
        scrollView.tile()
        let clipH = max(20, scrollView.contentView.bounds.height)
        let docH = max(clipH, minContentH)
        docView.frame = NSRect(x: 0, y: 0, width: docW, height: docH)
        scrollView.allowVerticalScroll = docH > clipH + 1

        if showLineNumbers {
            gutterView.frame = NSRect(x: M.codeGutterPaddingH, y: M.codePaddingV, width: gutterW - M.codeGutterPaddingH * 2, height: textH)
            gutterView.textContainer?.containerSize = NSSize(width: gutterView.frame.width, height: .greatestFiniteMagnitude)
            gutterDivider.frame = NSRect(x: gutterW, y: 0, width: 0.7, height: docH)
        }
        let codeW = max(neededCodeW, docW - codeX - M.codePaddingH * 2)
        codeView.frame = NSRect(x: codeX + M.codePaddingH, y: M.codePaddingV, width: codeW, height: textH)
        codeView.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
    }
}

final class TranscriptAssistantCellView: TranscriptHoverCopyCellView {
    private let cardView = TranscriptFlippedView()
    private let headerIcon = TranscriptBaseCellView.makeSymbolView()
    private let headerLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 11.5, weight: .semibold), color: .secondaryLabelColor)

    private(set) var segmentViews: [NSView] = []
    private(set) var segmentConfigureCount = 0
    private(set) var segments: [TranscriptAssistantSegment] = []
    private var appliedSegmentDigests: [UInt64] = []
    private var appliedSegmentStyle: TranscriptRenderStyle?
    private var appliedOwnerItemId: String?
    private var appliedOwnerGeneration: UInt64 = 0
    private var cachedSegmentHeights: [CGFloat] = []
    private var cachedHeightsWidth: CGFloat = -1
    private var isPlan = false, showHeader = false
    private var currentStyle: TranscriptRenderStyle?
    private weak var currentRenderCache: TranscriptRenderCache?
    private var lastKey: (itemId: String, contentHash: UInt64, style: TranscriptRenderStyle, generation: UInt64)?

    var hasPlaceholderCodeCard: Bool {
        segmentViews.contains { ($0 as? TranscriptCodeCardView)?.isShowingPlainPlaceholder == true }
    }

    var renderedTextForTesting: String {
        segmentViews.compactMap { view -> String? in
            if let tv = view as? NSTextView { return tv.string }
            if let cv = view as? TranscriptCodeCardView { return cv.codeView.string }
            return nil
        }.joined(separator: "\n")
    }

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(cardView)
        ([headerIcon, headerLabel] as [NSView]).forEach { cardView.addSubview($0) }
        installCopyButton()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func prepareForReuse() {
        super.prepareForReuse()
        lastKey = nil
        appliedSegmentDigests.removeAll(keepingCapacity: true)
        appliedSegmentStyle = nil
        appliedOwnerItemId = nil
        appliedOwnerGeneration = 0
        for view in segmentViews {
            (view as? TranscriptCodeCardView)?.resetForReuse()
        }
    }

    func configure(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        renderMarkdown: (String, String) -> [FfiRenderedBlock],
        renderCache: TranscriptRenderCache,
        ownerGeneration: UInt64 = 0,
        allowSyncHighlight: Bool = true
    ) {
        if let lastKey,
           lastKey.itemId == entry.itemId,
           lastKey.contentHash == entry.contentHash,
           lastKey.style == style,
           lastKey.generation == ownerGeneration,
           !hasPlaceholderCodeCard {
            return
        }
        lastKey = (entry.itemId, entry.contentHash, style, ownerGeneration)
        currentStyle = style
        currentRenderCache = renderCache
        cachedHeightsWidth = -1

        applyChrome(row: entry.row, style: style)
        segments = TranscriptRowRenderer.buildAssistantSegments(entry: entry, style: style, renderMarkdown: renderMarkdown, renderCache: renderCache)
        rebuildSegmentViews(
            style: style,
            renderCache: renderCache,
            ownerItemId: entry.itemId,
            ownerGeneration: ownerGeneration,
            allowSyncHighlight: allowSyncHighlight
        )
        needsLayout = true
    }

    func configurePending(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        renderCache: TranscriptRenderCache,
        ownerGeneration: UInt64 = 0,
        fallbackSegments: [TranscriptAssistantSegment]?
    ) {
        lastKey = nil
        currentStyle = style
        currentRenderCache = renderCache
        applyChrome(row: entry.row, style: style)
        if appliedOwnerGeneration == ownerGeneration,
           appliedOwnerItemId == entry.itemId,
           appliedSegmentStyle == style,
           !segmentViews.isEmpty {
            needsLayout = true
            return
        }
        cachedHeightsWidth = -1
        if let fallbackSegments, !fallbackSegments.isEmpty {
            segments = fallbackSegments
        } else {
            let preview = String(copyableText.prefix(4_000))
            segments = preview.isEmpty ? [] : [
                .prose(
                    TranscriptRowRenderer.styledText(preview, font: .systemFont(ofSize: CGFloat(style.proseFontSize)), color: .labelColor, lineSpacing: 4.5),
                    digest: 0
                )
            ]
        }
        rebuildSegmentViews(
            style: style,
            renderCache: renderCache,
            ownerItemId: entry.itemId,
            ownerGeneration: ownerGeneration,
            allowSyncHighlight: false
        )
        needsLayout = true
    }

    private func applyChrome(row: FfiTranscriptRow, style: TranscriptRenderStyle) {
        isPlan = row.itemType == "proposed_plan"; showHeader = isPlan || row.streaming
        copyableText = TranscriptRowRenderer.combinedBody(for: row)
        copyButton.configure(text: copyableText, isDark: style.isDark)
        syncCopyVisibility()
        if isPlan {
            Self.styleLayer(cardView, bg: style.accentNSColor.withAlphaComponent(0.06), border: style.accentNSColor.withAlphaComponent(0.22), borderWidth: 0.8, radius: 12, isDark: style.isDark)
            Self.setSymbol(headerIcon, name: "list.bullet.clipboard", size: 11, weight: .semibold, color: style.accentNSColor)
            headerLabel.stringValue = "Proposed Plan"; headerLabel.font = .systemFont(ofSize: 11.5, weight: .semibold); headerLabel.textColor = style.accentNSColor
        } else {
            Self.styleLayer(cardView, bg: nil, isDark: style.isDark)
            if row.streaming {
                Self.setSymbol(headerIcon, name: "waveform", size: 10.5, weight: .medium, color: style.accentNSColor)
                headerLabel.stringValue = "Responding…"; headerLabel.font = .systemFont(ofSize: 11, weight: .medium); headerLabel.textColor = .tertiaryLabelColor
            }
        }
        headerIcon.isHidden = !showHeader; headerLabel.isHidden = !showHeader
    }

    private func rebuildSegmentViews(
        style: TranscriptRenderStyle,
        renderCache: TranscriptRenderCache,
        ownerItemId: String,
        ownerGeneration: UInt64,
        allowSyncHighlight: Bool
    ) {
        let sameOwnerAndStyle = appliedOwnerGeneration == ownerGeneration && appliedOwnerItemId == ownerItemId && appliedSegmentStyle == style
        var next: [NSView] = []
        next.reserveCapacity(segments.count)
        for (i, seg) in segments.enumerated() {
            let cur = i < segmentViews.count ? segmentViews[i] : nil
            let unchanged = sameOwnerAndStyle && i < appliedSegmentDigests.count && appliedSegmentDigests[i] == seg.digest
            switch seg {
            case .prose(let attr, _):
                if unchanged, let tv = cur as? NSTextView, tv.superview === cardView {
                    next.append(tv)
                } else {
                    let tv = (cur as? NSTextView) ?? Self.makeProseTextView()
                    tv.textStorage?.setAttributedString(attr)
                    if tv.superview !== cardView { cur?.removeFromSuperview(); cardView.addSubview(tv) }
                    segmentConfigureCount += 1
                    next.append(tv)
                }
            case .quote(let attr, _):
                if unchanged, let qv = cur as? TranscriptQuoteView, qv.superview === cardView {
                    next.append(qv)
                } else {
                    let qv = (cur as? TranscriptQuoteView) ?? TranscriptQuoteView(frame: .zero)
                    qv.configure(attr, isDark: style.isDark)
                    if qv.superview !== cardView { cur?.removeFromSuperview(); cardView.addSubview(qv) }
                    segmentConfigureCount += 1
                    next.append(qv)
                }
            case .codeBlock(let lang, let code, let lines, _):
                if unchanged, let cv = cur as? TranscriptCodeCardView, cv.superview === cardView, !cv.isShowingPlainPlaceholder {
                    next.append(cv)
                } else {
                    let cv = (cur as? TranscriptCodeCardView) ?? TranscriptCodeCardView(frame: .zero)
                    cv.configure(
                        language: lang,
                        code: code,
                        lineCount: lines,
                        style: style,
                        renderCache: renderCache,
                        ownerItemId: ownerItemId,
                        allowSyncHighlight: allowSyncHighlight
                    )
                    if cv.superview !== cardView { cur?.removeFromSuperview(); cardView.addSubview(cv) }
                    segmentConfigureCount += 1
                    next.append(cv)
                }
            case .thematicBreak:
                if unchanged, let cur, type(of: cur) == NSView.self, cur.superview === cardView {
                    next.append(cur)
                } else {
                    let line: NSView
                    if let cur, type(of: cur) == NSView.self { line = cur }
                    else { cur?.removeFromSuperview(); let v = NSView(); cardView.addSubview(v); line = v }
                    Self.styleLayer(line, bg: NSColor.separatorColor.withAlphaComponent(0.5), isDark: style.isDark)
                    segmentConfigureCount += 1
                    next.append(line)
                }
            }
        }
        if segmentViews.count > segments.count {
            for idx in segments.count..<segmentViews.count { segmentViews[idx].removeFromSuperview() }
        }
        segmentViews = next
        appliedSegmentDigests = segments.map(\.digest)
        appliedSegmentStyle = style
        appliedOwnerItemId = ownerItemId
        appliedOwnerGeneration = ownerGeneration
    }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self
        let inset: CGFloat = isPlan ? M.planCardPadding : 2
        cardView.frame = NSRect(x: content.minX, y: M.assistantPaddingV, width: content.width, height: max(20, bounds.height - M.assistantPaddingV * 2))
        let innerW = max(80, cardView.frame.width - inset * 2)
        var y = inset

        if showHeader {
            headerIcon.frame = NSRect(x: inset, y: y + 2, width: 14, height: 14)
            headerLabel.sizeToFit()
            headerLabel.frame = NSRect(x: inset + 20, y: y + (M.assistantHeaderHeight - headerLabel.frame.height) / 2, width: min(innerW - 20, headerLabel.frame.width), height: headerLabel.frame.height)
            y += M.assistantHeaderHeight + (segments.isEmpty ? 0 : M.assistantHeaderGap)
        }

        if abs(cachedHeightsWidth - innerW) > 0.5 || cachedSegmentHeights.count != segments.count {
            cachedHeightsWidth = innerW
            let rc = currentRenderCache ?? .shared
            if let style = currentStyle {
                cachedSegmentHeights = segments.map { rc.segmentHeight(for: $0, innerWidth: innerW, style: style) }
            } else {
                cachedSegmentHeights = Array(repeating: 20, count: segments.count)
            }
        }

        for (i, seg) in segments.enumerated() where i < segmentViews.count {
            if i > 0 { y += M.assistantSegmentSpacing }
            let h = cachedSegmentHeights[i], view = segmentViews[i]
            switch seg {
            case .prose:
                view.frame = NSRect(x: inset, y: y, width: innerW, height: h)
                (view as? NSTextView)?.textContainer?.containerSize = NSSize(width: innerW, height: .greatestFiniteMagnitude)
            case .quote, .codeBlock:
                view.frame = NSRect(x: inset, y: y, width: innerW, height: h)
            case .thematicBreak:
                view.frame = NSRect(x: inset, y: y + 4, width: innerW, height: 0.7)
            }
            y += h
        }
        copyButton.frame = NSRect(x: content.maxX - 24, y: M.assistantPaddingV + 2, width: 22, height: 22)
    }
}

final class TranscriptThinkingCellView: TranscriptBaseCellView {
    private let chevronView = TranscriptBaseCellView.makeSymbolView()
    private let titleLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 12, weight: .medium), color: .secondaryLabelColor)
    private let previewLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 12, weight: .regular), color: .tertiaryLabelColor)
    private let headerButton = NSButton(), leftRail = NSView(), bodyTextView = TranscriptBaseCellView.makeProseTextView()
    private var itemId = "", expanded = false, hasBody = false
    private var lastBodyItemId: String?
    private var lastBodyFontTenths = 0
    private var lastBodyIsDark = false
    private var lastBodyText = ""
    private(set) var incrementalBodyAppendCount = 0
    private(set) var fullBodyReplaceCount = 0
    private var onToggleExpand: ((String) -> Void)?

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        ([chevronView, titleLabel, previewLabel, leftRail, bodyTextView] as [NSView]).forEach { addSubview($0) }
        headerButton.isBordered = false; headerButton.title = ""; headerButton.target = self; headerButton.action = #selector(handleToggle)
        addSubview(headerButton)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func prepareForReuse() {
        super.prepareForReuse()
        lastBodyItemId = nil
        lastBodyText = ""
    }

    func configure(row: FfiTranscriptRow, style: TranscriptRenderStyle, expanded: Bool, onToggleExpand: @escaping (String) -> Void) {
        configure(entry: TranscriptRowEntry(row: row), style: style, expanded: expanded, onToggleExpand: onToggleExpand)
    }

    func configure(entry: TranscriptRowEntry, style: TranscriptRenderStyle, expanded: Bool, onToggleExpand: @escaping (String) -> Void) {
        let row = entry.row
        itemId = row.itemId; self.expanded = expanded; self.onToggleExpand = onToggleExpand
        hasBody = entry.hasNonEmptyBody

        if row.streaming {
            Self.setSymbol(chevronView, name: "ellipsis.circle", size: 10.5, weight: .medium, color: style.accentNSColor)
            titleLabel.stringValue = "Thinking…"
        } else {
            Self.setSymbol(chevronView, name: expanded ? "chevron.down" : "chevron.right", size: 9.5, weight: .semibold, color: .tertiaryLabelColor)
            titleLabel.stringValue = "Thought"
        }

        if !expanded, hasBody, let preview = TranscriptRowRenderer.previewLine(for: row) {
            previewLabel.stringValue = preview; previewLabel.isHidden = false
        } else {
            previewLabel.stringValue = ""; previewLabel.isHidden = true
        }
        headerButton.setAccessibilityLabel(expanded ? "Collapse thought" : "Expand thought")

        let showBody = expanded && hasBody
        leftRail.isHidden = !showBody; bodyTextView.isHidden = !showBody
        if showBody {
            let body = TranscriptRowRenderer.combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines)
            let fontSize = max(CGFloat(style.proseFontSize) - 1, 11)
            let fontTenths = Int((fontSize * 10).rounded())
            Self.styleLayer(leftRail, bg: NSColor.separatorColor.withAlphaComponent(0.75), radius: 1, isDark: style.isDark)
            let font = NSFont.systemFont(ofSize: fontSize)
            if lastBodyItemId == row.itemId && lastBodyFontTenths == fontTenths && lastBodyIsDark == style.isDark && !lastBodyText.isEmpty {
                if body == lastBodyText {
                    // Unchanged body text; skip NSTextStorage reset.
                } else if body.count > lastBodyText.count && body.hasPrefix(lastBodyText) {
                    let suffix = String(body.dropFirst(lastBodyText.count))
                    bodyTextView.textStorage?.append(TranscriptRowRenderer.styledText(suffix, font: font, color: .secondaryLabelColor, lineSpacing: 4))
                    lastBodyText = body
                    incrementalBodyAppendCount += 1
                } else {
                    bodyTextView.textStorage?.setAttributedString(TranscriptRowRenderer.styledText(body, font: font, color: .secondaryLabelColor, lineSpacing: 4))
                    lastBodyText = body
                    fullBodyReplaceCount += 1
                }
            } else {
                bodyTextView.textStorage?.setAttributedString(TranscriptRowRenderer.styledText(body, font: font, color: .secondaryLabelColor, lineSpacing: 4))
                lastBodyItemId = row.itemId
                lastBodyFontTenths = fontTenths
                lastBodyIsDark = style.isDark
                lastBodyText = body
                fullBodyReplaceCount += 1
            }
        } else {
            lastBodyItemId = nil
            lastBodyText = ""
        }
        needsLayout = true
    }

    @objc private func handleToggle() { onToggleExpand?(itemId) }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self, h = M.thinkingHeaderHeight
        headerButton.frame = NSRect(x: content.minX, y: 0, width: content.width, height: h)
        chevronView.frame = NSRect(x: content.minX, y: (h - 12) / 2, width: 12, height: 12)
        titleLabel.sizeToFit()
        titleLabel.frame = NSRect(x: chevronView.frame.maxX + 6, y: (h - titleLabel.frame.height) / 2, width: titleLabel.frame.width, height: titleLabel.frame.height)
        if !previewLabel.isHidden {
            let x = titleLabel.frame.maxX + 6
            previewLabel.frame = x < content.maxX - 12 ? NSRect(x: x, y: (h - 16) / 2, width: content.maxX - x, height: 16) : .zero
        } else {
            previewLabel.frame = .zero
        }
        if expanded && hasBody {
            let y = h + M.thinkingExpandedGap
            let textX = content.minX + M.thinkingRailLeading + M.thinkingRailWidth + M.thinkingRailGap
            let textW = max(60, content.maxX - textX), textH = max(16, bounds.height - y - M.thinkingExpandedBottomPad)
            leftRail.frame = NSRect(x: content.minX + M.thinkingRailLeading, y: y, width: M.thinkingRailWidth, height: textH)
            bodyTextView.frame = NSRect(x: textX, y: y, width: textW, height: textH)
            bodyTextView.textContainer?.containerSize = NSSize(width: textW, height: .greatestFiniteMagnitude)
        }
    }
}

final class TranscriptToolCellView: TranscriptBaseCellView {
    private let headerBg = TranscriptFlippedView(), headerButton = NSButton()
    private let statusIcon = TranscriptBaseCellView.makeSymbolView(), toolIcon = TranscriptBaseCellView.makeSymbolView()
    private let primaryLabel = TranscriptBaseCellView.makeLabel(font: .monospacedSystemFont(ofSize: 12, weight: .medium), color: .labelColor, lineBreakMode: .byTruncatingMiddle)
    private let secondaryLabel = TranscriptBaseCellView.makeLabel(font: .monospacedSystemFont(ofSize: 11, weight: .regular), color: .tertiaryLabelColor, lineBreakMode: .byTruncatingHead)
    private let previewLabel = TranscriptBaseCellView.makeLabel(font: .monospacedSystemFont(ofSize: 11.5, weight: .regular), color: .tertiaryLabelColor)
    private let chevronView = TranscriptBaseCellView.makeSymbolView()
    private let drawerBox = TranscriptFlippedView(), drawerScroll = TranscriptPassthroughScrollView()
    let drawerTextView = TranscriptBaseCellView.makeProseTextView()
    private let copyButton = TranscriptCopyButton(frame: .zero)

    private var itemId = "", expanded = false, hasBody = false
    private var drawerLines = 1, drawerFontSize: CGFloat = 11.5, drawerMeasuredWidth: CGFloat = 80
    private var lastDrawerItemId: String?
    private var onToggleExpand: ((String) -> Void)?

    var primaryLabelFrame: NSRect { primaryLabel.frame }
    var secondaryLabelFrame: NSRect { secondaryLabel.frame }
    var previewLabelFrame: NSRect { previewLabel.frame }
    var drawerScrollOrigin: NSPoint { drawerScroll.contentView.bounds.origin }
    var visibleDrawerClipHeight: CGFloat { drawerScroll.contentView.bounds.height }
    var drawerScrollerStyle: NSScroller.Style {
        get { drawerScroll.scrollerStyle }
        set { drawerScroll.scrollerStyle = newValue; needsLayout = true }
    }
    func scrollDrawer(to point: NSPoint) {
        drawerScroll.contentView.scroll(to: point)
        drawerScroll.reflectScrolledClipView(drawerScroll.contentView)
    }

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(headerBg); addSubview(drawerBox)
        ([statusIcon, toolIcon, primaryLabel, secondaryLabel, previewLabel, chevronView] as [NSView]).forEach { headerBg.addSubview($0) }
        headerButton.isBordered = false; headerButton.title = ""; headerButton.target = self; headerButton.action = #selector(handleToggle)
        headerBg.addSubview(headerButton)

        drawerBox.wantsLayer = true; drawerBox.layer?.masksToBounds = true
        drawerScroll.hasVerticalScroller = true; drawerScroll.hasHorizontalScroller = true
        drawerScroll.autohidesScrollers = true; drawerScroll.drawsBackground = false; drawerScroll.borderType = .noBorder
        drawerTextView.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        drawerScroll.documentView = drawerTextView
        drawerBox.addSubview(drawerScroll); drawerBox.addSubview(copyButton)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }
    override func prepareForReuse() {
        super.prepareForReuse()
        copyButton.reset()
        lastDrawerItemId = nil
        scrollDrawer(to: .zero)
    }

    func configure(
        row: FfiTranscriptRow,
        style: TranscriptRenderStyle,
        expanded: Bool,
        renderCache: TranscriptRenderCache,
        onToggleExpand: @escaping (String) -> Void
    ) {
        configure(entry: TranscriptRowEntry(row: row), style: style, expanded: expanded, renderCache: renderCache, onToggleExpand: onToggleExpand)
    }

    func configure(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        expanded: Bool,
        renderCache: TranscriptRenderCache,
        allowSyncHighlight: Bool = true,
        onToggleExpand: @escaping (String) -> Void
    ) {
        let row = entry.row
        itemId = row.itemId; self.expanded = expanded; self.onToggleExpand = onToggleExpand
        let app = TranscriptRowRenderer.toolAppearance(for: row)
        hasBody = entry.hasNonEmptyBody

        let statusLower = (row.status ?? "").lowercased()
        if row.streaming || ["running", "in_progress", "pending"].contains(statusLower) {
            Self.setSymbol(statusIcon, name: "circle.inset.filled", size: 10.5, weight: .semibold, color: style.accentNSColor)
        } else if ["failed", "error", "denied"].contains(statusLower) {
            Self.setSymbol(statusIcon, name: "xmark.circle.fill", size: 11, color: .systemRed)
        } else {
            Self.setSymbol(statusIcon, name: "checkmark.circle", size: 11, color: NSColor.secondaryLabelColor.withAlphaComponent(0.75))
        }
        Self.setSymbol(toolIcon, name: app.symbol, size: 11.5, color: app.iconColor)

        if app.fileStyle != nil {
            let split = FileTypeStyle.splitPath(app.label)
            primaryLabel.font = .monospacedSystemFont(ofSize: 12, weight: .semibold); primaryLabel.stringValue = split.name; primaryLabel.lineBreakMode = .byTruncatingTail
            secondaryLabel.stringValue = split.directory ?? ""; secondaryLabel.isHidden = split.directory == nil
        } else {
            primaryLabel.font = .monospacedSystemFont(ofSize: 12, weight: .medium); primaryLabel.stringValue = app.label; primaryLabel.lineBreakMode = .byTruncatingMiddle
            secondaryLabel.stringValue = ""; secondaryLabel.isHidden = true
        }

        if !expanded, hasBody, let preview = TranscriptRowRenderer.previewLine(for: row), preview != app.label {
            previewLabel.stringValue = preview; previewLabel.isHidden = false
        } else {
            previewLabel.stringValue = ""; previewLabel.isHidden = true
        }

        chevronView.isHidden = !hasBody
        if hasBody { Self.setSymbol(chevronView, name: expanded ? "chevron.down" : "chevron.right", size: 9, weight: .semibold, color: .tertiaryLabelColor) }
        Self.styleLayer(headerBg, bg: expanded ? NSColor.controlBackgroundColor.withAlphaComponent(0.45) : nil, radius: 7, isDark: style.isDark)
        headerButton.isEnabled = hasBody; headerButton.setAccessibilityLabel(app.label)

        let showDrawer = expanded && hasBody
        drawerBox.isHidden = !showDrawer
        if showDrawer {
            let body = TranscriptRowRenderer.combinedBody(for: row)
            if lastDrawerItemId != row.itemId {
                lastDrawerItemId = row.itemId
                scrollDrawer(to: .zero)
            }
            let targetScrollerStyle: NSScroller.Style = style.legacyScrollers ? .legacy : NSScroller.preferredScrollerStyle
            if drawerScroll.scrollerStyle != targetScrollerStyle {
                drawerScroll.scrollerStyle = targetScrollerStyle
            }
            drawerFontSize = max(CGFloat(style.codeFontSize) - 0.5, 10)
            drawerLines = TranscriptRowRenderer.lineCount(of: body)
            Self.styleLayer(drawerBox, bg: NSColor(style.theme.bgCodeBlock), border: NSColor.separatorColor.withAlphaComponent(0.55), borderWidth: 0.7, radius: 8, isDark: style.isDark)
            drawerTextView.textContainerInset = NSSize(width: TranscriptLayoutMetrics.codePaddingH, height: TranscriptLayoutMetrics.codePaddingV)
            let prepared = renderCache.cachedOrPlaceholderCode(
                body,
                language: app.highlightLanguage,
                fontSize: drawerFontSize,
                style: style,
                allowSyncHighlight: allowSyncHighlight
            )
            drawerMeasuredWidth = prepared.measuredWidth
            drawerTextView.textStorage?.setAttributedString(prepared.attributed)
            copyButton.configure(text: body, isDark: style.isDark)
        }
        needsLayout = true
    }

    @objc private func handleToggle() { if hasBody { onToggleExpand?(itemId) } }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self, h = M.toolHeaderHeight
        headerBg.frame = NSRect(x: content.minX, y: 0, width: content.width, height: h)
        headerButton.frame = headerBg.bounds

        var x: CGFloat = 8
        statusIcon.frame = NSRect(x: x, y: (h - 12) / 2, width: 12, height: 12); x += 19
        toolIcon.frame = NSRect(x: x, y: (h - 13) / 2, width: 14, height: 13); x += 20
        let limit = hasBody ? (headerBg.bounds.width - 24) : (headerBg.bounds.width - 8)
        if hasBody { chevronView.frame = NSRect(x: headerBg.bounds.width - 18, y: (h - 11) / 2, width: 10, height: 11) }

        primaryLabel.sizeToFit()
        let maxPrimaryW = max(0, min(primaryLabel.frame.width, limit - x))
        primaryLabel.frame = NSRect(x: x, y: (h - primaryLabel.frame.height) / 2, width: maxPrimaryW, height: primaryLabel.frame.height)
        x = primaryLabel.frame.maxX + 7

        if !secondaryLabel.isHidden && x < limit - 20 {
            secondaryLabel.sizeToFit()
            secondaryLabel.frame = NSRect(x: x, y: (h - secondaryLabel.frame.height) / 2, width: min(secondaryLabel.frame.width, max(0, limit - x)), height: secondaryLabel.frame.height)
            x = secondaryLabel.frame.maxX + 7
        } else {
            secondaryLabel.frame = .zero
        }

        if !previewLabel.isHidden && x < limit - 20 {
            previewLabel.frame = NSRect(x: x, y: (h - 15) / 2, width: max(0, limit - x), height: 15)
        } else {
            previewLabel.frame = .zero
        }

        if expanded && hasBody {
            let y = h + M.toolDrawerGap, w = max(80, content.width - M.toolDrawerLeading), dh = max(36, bounds.height - y)
            drawerBox.frame = NSRect(x: content.minX + M.toolDrawerLeading, y: y, width: w, height: dh)
            drawerScroll.frame = drawerBox.bounds
            let docW = max(w, drawerMeasuredWidth + M.codePaddingH * 2 + 24)
            let naturalH = CGFloat(drawerLines) * M.codeLineHeight(fontSize: drawerFontSize) + M.codePaddingV * 2
            drawerTextView.frame = NSRect(x: 0, y: 0, width: docW, height: max(dh, naturalH))
            drawerScroll.tile()
            let clipH = max(20, drawerScroll.contentView.bounds.height)
            let docH = max(clipH, naturalH)
            drawerScroll.allowVerticalScroll = docH > clipH + 1
            drawerTextView.frame = NSRect(x: 0, y: 0, width: docW, height: docH)
            drawerTextView.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
            copyButton.frame = NSRect(x: max(6, w - 28), y: 6, width: 22, height: 22)
        }
    }
}

final class TranscriptCheckpointCellView: TranscriptBaseCellView {
    private let leftLine = NSView(), rightLine = NSView()
    private let titleLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 10, weight: .medium), color: .quaternaryLabelColor)
    private var hasLabel = false

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        ([leftLine, rightLine, titleLabel] as [NSView]).forEach { addSubview($0) }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(row: FfiTranscriptRow, style: TranscriptRenderStyle) {
        let raw = row.title ?? (row.itemType == "checkpoint" ? nil : row.itemType)
        hasLabel = raw.map { !$0.isEmpty && $0.lowercased() != "checkpoint" } ?? false
        titleLabel.stringValue = hasLabel ? (raw ?? "") : ""
        titleLabel.isHidden = !hasLabel; rightLine.isHidden = !hasLabel
        let lineColor = NSColor.separatorColor.withAlphaComponent(0.32)
        Self.styleLayer(leftLine, bg: lineColor, isDark: style.isDark)
        Self.styleLayer(rightLine, bg: lineColor, isDark: style.isDark)
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let content = contentRect(), midY = floor(bounds.height / 2)
        if hasLabel {
            titleLabel.sizeToFit()
            let lw = min(content.width - 40, titleLabel.frame.width), lx = content.minX + floor((content.width - lw) / 2)
            titleLabel.frame = NSRect(x: lx, y: floor((bounds.height - titleLabel.frame.height) / 2), width: lw, height: titleLabel.frame.height)
            leftLine.frame = NSRect(x: content.minX, y: midY, width: max(0, lx - content.minX - 10), height: 0.6)
            rightLine.frame = NSRect(x: titleLabel.frame.maxX + 10, y: midY, width: max(0, content.maxX - titleLabel.frame.maxX - 10), height: 0.6)
        } else {
            leftLine.frame = NSRect(x: content.minX, y: midY, width: content.width, height: 0.6)
        }
    }
}

final class TranscriptErrorCellView: TranscriptBaseCellView {
    private let cardView = TranscriptFlippedView(), iconView = TranscriptBaseCellView.makeSymbolView()
    private let titleLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 12, weight: .semibold), color: .systemRed)
    private let bodyTextView = TranscriptBaseCellView.makeProseTextView()
    private var hasBody = false

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(cardView)
        ([iconView, titleLabel, bodyTextView] as [NSView]).forEach { cardView.addSubview($0) }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(row: FfiTranscriptRow, style: TranscriptRenderStyle) {
        Self.styleLayer(cardView, bg: NSColor.systemRed.withAlphaComponent(0.09), border: NSColor.systemRed.withAlphaComponent(0.25), borderWidth: 0.7, radius: 10, isDark: style.isDark)
        Self.setSymbol(iconView, name: "exclamationmark.triangle.fill", size: 12.5, color: .systemRed)
        titleLabel.stringValue = row.title?.isEmpty == false ? row.title! : "Error"
        let body = TranscriptRowRenderer.combinedBody(for: row)
        hasBody = !body.isEmpty; bodyTextView.isHidden = !hasBody
        if hasBody {
            bodyTextView.textStorage?.setAttributedString(TranscriptRowRenderer.styledText(body, font: .monospacedSystemFont(ofSize: 12, weight: .regular), color: .labelColor, lineSpacing: 3))
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self
        cardView.frame = NSRect(x: content.minX, y: 0, width: content.width, height: bounds.height)
        iconView.frame = NSRect(x: M.errorCardPadding, y: M.errorCardPadding + 1, width: 15, height: 15)
        let textX = M.errorCardPadding + M.errorIconColumnWidth, textW = max(60, cardView.frame.width - textX - M.errorCardPadding)
        titleLabel.frame = NSRect(x: textX, y: M.errorCardPadding, width: textW, height: M.errorTitleHeight)
        if hasBody {
            let y = M.errorCardPadding + M.errorTitleHeight + M.errorBodyGap
            bodyTextView.frame = NSRect(x: textX, y: y, width: textW, height: max(16, cardView.frame.height - y - M.errorCardPadding))
            bodyTextView.textContainer?.containerSize = NSSize(width: textW, height: .greatestFiniteMagnitude)
        }
    }
}
