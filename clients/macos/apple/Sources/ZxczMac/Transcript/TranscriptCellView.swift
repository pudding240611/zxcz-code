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
    private var showLabel = false
    private var isDarkTheme = true
    private var hasConfiguredAppearance = false
    private var resetWorkItem: DispatchWorkItem?
    var onCopiedStateChange: ((Bool) -> Void)?
    var isShowingCopied: Bool { copied }

    init(frame frameRect: NSRect, showLabel: Bool = false) {
        self.showLabel = showLabel
        super.init(frame: frameRect)
        wantsLayer = true; isBordered = false; setButtonType(.momentaryChange)
        imagePosition = showLabel ? .imageLeading : .imageOnly
        font = .systemFont(ofSize: 10.5, weight: .medium)
        layer?.cornerRadius = showLabel ? 5.5 : 5
        target = self; action = #selector(handleCopy)
        configure(text: "", isDark: true)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(text: String, isDark: Bool) {
        var needsAppearanceUpdate = !hasConfiguredAppearance || isDark != isDarkTheme
        if copied {
            let changed = text.utf8.count != textToCopy.utf8.count || text != textToCopy
            if changed {
                resetWorkItem?.cancel()
                resetWorkItem = nil
                copied = false
                needsAppearanceUpdate = true
            }
        }
        textToCopy = text
        isDarkTheme = isDark
        if needsAppearanceUpdate {
            hasConfiguredAppearance = true
            updateAppearance()
        }
    }

    func reset() { resetWorkItem?.cancel(); resetWorkItem = nil; copied = false; updateAppearance() }

    private func updateAppearance() {
        let sym = copied ? "checkmark" : "doc.on.doc"
        image = NSImage(systemSymbolName: sym, accessibilityDescription: copied ? "Copied" : "Copy")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10, weight: .medium))
        let copiedTint: NSColor = isDarkTheme
            ? NSColor(srgbRed: 0.431, green: 0.906, blue: 0.718, alpha: 1.0)
            : NSColor(srgbRed: 0.086, green: 0.396, blue: 0.204, alpha: 1.0)
        let tint: NSColor = copied ? copiedTint : .secondaryLabelColor
        contentTintColor = tint
        if showLabel {
            let label = copied ? "Copied" : "Copy"
            attributedTitle = NSAttributedString(
                string: " \(label)",
                attributes: [
                    .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                    .foregroundColor: tint,
                ]
            )
            let bg = copied
                ? NSColor.systemGreen.withAlphaComponent(isDarkTheme ? 0.14 : 0.10)
                : NSColor.labelColor.withAlphaComponent(isDarkTheme ? 0.06 : 0.045)
            let border = copied
                ? NSColor.systemGreen.withAlphaComponent(0.32)
                : NSColor.labelColor.withAlphaComponent(isDarkTheme ? 0.10 : 0.08)
            layer?.backgroundColor = TranscriptRowRenderer.resolvedCGColor(bg, isDark: isDarkTheme)
            layer?.borderColor = TranscriptRowRenderer.resolvedCGColor(border, isDark: isDarkTheme)
            layer?.borderWidth = 0.7
        } else {
            title = ""
            layer?.backgroundColor = TranscriptRowRenderer.resolvedCGColor(
                NSColor.controlBackgroundColor.withAlphaComponent(isDarkTheme ? 0.85 : 0.92),
                isDark: isDarkTheme
            )
            layer?.borderColor = TranscriptRowRenderer.resolvedCGColor(
                NSColor.labelColor.withAlphaComponent(isDarkTheme ? 0.10 : 0.08),
                isDark: isDarkTheme
            )
            layer?.borderWidth = 0.6
        }
        toolTip = copied ? "Copied" : "Copy"
    }

    @objc private func handleCopy() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(textToCopy, forType: .string)
        copied = true; updateAppearance(); onCopiedStateChange?(true)
        resetWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.copied = false; self.updateAppearance(); self.onCopiedStateChange?(false)
        }
        resetWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4, execute: item)
    }
}

class TranscriptBaseCellView: NSTableCellView {
    override var isFlipped: Bool { true }
    private var highlightBackdrop: NSView?
    private var isSearchHighlighted = false

    func contentRect() -> NSRect {
        let w = TranscriptLayoutMetrics.contentWidth(forTableWidth: bounds.width)
        return NSRect(x: TranscriptLayoutMetrics.contentX(forCellWidth: bounds.width, contentWidth: w), y: 0, width: w, height: bounds.height)
    }

    func applySearchHighlight(_ highlighted: Bool, style: TranscriptRenderStyle) {
        isSearchHighlighted = highlighted
        if highlighted {
            let backdrop: NSView
            if let existing = highlightBackdrop {
                backdrop = existing
            } else {
                let v = NSView()
                addSubview(v, positioned: .below, relativeTo: subviews.first)
                highlightBackdrop = v
                backdrop = v
            }
            backdrop.isHidden = false
            Self.styleLayer(
                backdrop,
                bg: style.accentNSColor.withAlphaComponent(0.10),
                border: style.accentNSColor.withAlphaComponent(0.65),
                borderWidth: 1.2,
                radius: 10,
                isDark: style.isDark
            )
            needsLayout = true
        } else {
            highlightBackdrop?.isHidden = true
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        isSearchHighlighted = false
        highlightBackdrop?.isHidden = true
    }

    override func layout() {
        super.layout()
        if isSearchHighlighted, let backdrop = highlightBackdrop {
            let content = contentRect()
            backdrop.frame = NSRect(x: max(4, content.minX - 6), y: 0, width: min(bounds.width - 8, content.width + 12), height: bounds.height)
        }
    }

    static func styleLayer(_ view: NSView, bg: NSColor?, border: NSColor? = nil, borderWidth: CGFloat = 0, radius: CGFloat = 0, isDark: Bool) {
        view.wantsLayer = true; view.layer?.cornerRadius = radius; view.layer?.borderWidth = borderWidth
        view.layer?.backgroundColor = bg.map { TranscriptRowRenderer.resolvedCGColor($0, isDark: isDark) }
        view.layer?.borderColor = border.map { TranscriptRowRenderer.resolvedCGColor($0, isDark: isDark) }
    }

    private final class TranscriptLinkTextView: NSTextView {
        override func clicked(onLink link: Any, at charIndex: Int) {
            let raw: String? = (link as? URL)?.absoluteString ?? (link as? String)
            if let raw {
                var cursor = superview
                while let current = cursor {
                    if let table = current as? TranscriptContentTableView,
                       let handler = table.onClickLink,
                       handler(raw) {
                        return
                    }
                    cursor = current.superview
                }
            }
            super.clicked(onLink: link, at: charIndex)
        }
    }

    static var makeProseTextViewCallCount = 0

    static func makeProseTextView() -> NSTextView {
        makeProseTextViewCallCount += 1
        // Initialize directly as pure TextKit 1 (usingTextLayoutManager: false) so AppKit owns
        // NSTextStorage/NSLayoutManager without allocating and downgrading a TextKit 2 stack.
        let tv = TranscriptLinkTextView(usingTextLayoutManager: false)
        tv.frame = .zero
        if let layoutManager = tv.layoutManager {
            layoutManager.backgroundLayoutEnabled = false
        }
        if let container = tv.textContainer {
            container.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
            container.lineFragmentPadding = 0
            container.widthTracksTextView = false
            container.heightTracksTextView = false
        }
        tv.minSize = .zero
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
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
    private let reuseButton = NSButton(frame: .zero)
    private var attributed = NSAttributedString()
    private var onReusePrompt: ((String) -> Void)?

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(bubbleView); bubbleView.addSubview(textView); installCopyButton()
        reuseButton.wantsLayer = true
        reuseButton.isBordered = false
        reuseButton.setButtonType(.momentaryChange)
        reuseButton.imagePosition = .imageOnly
        reuseButton.layer?.cornerRadius = 5
        reuseButton.image = NSImage(systemSymbolName: "arrow.uturn.left", accessibilityDescription: "Reuse prompt")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .medium))
        reuseButton.contentTintColor = .secondaryLabelColor
        reuseButton.toolTip = "Edit / reuse in composer"
        reuseButton.target = self
        reuseButton.action = #selector(handleReuse)
        reuseButton.isHidden = true
        addSubview(reuseButton)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func prepareForReuse() {
        super.prepareForReuse()
        onReusePrompt = nil
        reuseButton.isHidden = true
    }

    override func syncCopyVisibility() {
        super.syncCopyVisibility()
        reuseButton.isHidden = copyButton.isHidden || onReusePrompt == nil
    }

    func configure(row: FfiTranscriptRow, style: TranscriptRenderStyle, onReusePrompt: ((String) -> Void)? = nil) {
        self.onReusePrompt = onReusePrompt
        let content = TranscriptRowRenderer.combinedBody(for: row)
        copyableText = content
        attributed = TranscriptRowRenderer.styledText(content.isEmpty ? " " : content, font: .systemFont(ofSize: CGFloat(style.proseFontSize)), color: .labelColor, lineSpacing: 3.5)
        textView.textStorage?.setAttributedString(attributed)
        Self.styleLayer(bubbleView, bg: NSColor(style.theme.userBubbleBg), border: NSColor(style.theme.userBubbleBorder), borderWidth: 0.75, radius: 14, isDark: style.isDark)
        Self.styleLayer(reuseButton, bg: NSColor.controlBackgroundColor.withAlphaComponent(style.isDark ? 0.85 : 0.92), border: NSColor(style.theme.hairlineBorder), borderWidth: 0.6, radius: 5, isDark: style.isDark)
        copyButton.configure(text: content, isDark: style.isDark)
        syncCopyVisibility(); needsLayout = true
    }

    @objc private func handleReuse() {
        guard !copyableText.isEmpty else { return }
        onReusePrompt?(copyableText)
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
        let copyX = max(content.minX, bubbleX - 28)
        let actionY = M.userBubbleTopPadding + bubbleH - 26
        copyButton.frame = NSRect(x: copyX, y: actionY, width: 22, height: 22)
        reuseButton.frame = NSRect(x: max(content.minX, copyX - 26), y: actionY, width: 22, height: 22)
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

    func resetForReuse() {
        textView.textStorage?.setAttributedString(NSAttributedString())
    }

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
    private let copyButton = TranscriptCopyButton(frame: .zero, showLabel: true)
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
        TranscriptBaseCellView.setSymbol(langIcon, name: langStyle.symbol, size: 10.5, color: langStyle.nsColor)
        langBadge.stringValue = langStyle.badge
        lineCountLabel.stringValue = self.lineCount > 1 ? "· \(self.lineCount) lines" : ""
        lineCountLabel.isHidden = self.lineCount <= 1
        copyButton.configure(text: code, isDark: style.isDark)

        TranscriptBaseCellView.styleLayer(self, bg: NSColor(style.theme.bgCodeBlock), border: NSColor(style.theme.subtleBorder), borderWidth: 0.75, radius: 10, isDark: style.isDark)
        TranscriptBaseCellView.styleLayer(headerBar, bg: NSColor(style.theme.bgCodeHeader), isDark: style.isDark)
        TranscriptBaseCellView.styleLayer(headerDivider, bg: NSColor(style.theme.hairlineBorder), isDark: style.isDark)
        TranscriptBaseCellView.styleLayer(gutterDivider, bg: NSColor(style.theme.hairlineBorder), isDark: style.isDark)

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
        let copyW: CGFloat = 62
        copyButton.frame = NSRect(x: max(11, w - copyW - 8), y: (headerH - 20) / 2, width: copyW, height: 20)
        let leftLimit = max(31, copyButton.frame.minX - 8)
        langIcon.frame = NSRect(x: 11, y: (headerH - 14) / 2, width: 14, height: 14)
        langBadge.sizeToFit()
        let badgeW = min(langBadge.frame.width, max(0, leftLimit - 31))
        langBadge.frame = NSRect(x: 31, y: (headerH - langBadge.frame.height) / 2, width: badgeW, height: langBadge.frame.height)
        if !lineCountLabel.isHidden {
            lineCountLabel.sizeToFit()
            let countX = langBadge.frame.maxX + 6
            let availW = leftLimit - countX
            if availW >= lineCountLabel.frame.width {
                lineCountLabel.frame = NSRect(x: countX, y: (headerH - lineCountLabel.frame.height) / 2, width: lineCountLabel.frame.width, height: lineCountLabel.frame.height)
            } else {
                lineCountLabel.frame = .zero
            }
        }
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
    private let bottomCopyButton = TranscriptCopyButton(frame: .zero)
    private let forkButton = NSButton(frame: .zero)
    private let timestampLabel = TranscriptBaseCellView.makeLabel(font: .monospacedDigitSystemFont(ofSize: 10.5, weight: .regular), color: .tertiaryLabelColor)

    private(set) var segmentViews: [NSView] = []
    private(set) var segmentConfigureCount = 0
    private(set) var segments: [TranscriptAssistantSegment] = []
    private var spareProseViews: [NSTextView] = []
    private var spareQuoteViews: [TranscriptQuoteView] = []
    private var spareCodeViews: [TranscriptCodeCardView] = []
    private var appliedSegmentDigests: [UInt64] = []
    private var appliedSegmentStyle: TranscriptRenderStyle?
    private var appliedOwnerItemId: String?
    private var appliedOwnerGeneration: UInt64 = 0
    private var cachedSegmentHeights: [CGFloat] = []
    private var cachedHeightsWidth: CGFloat = -1
    private var isPlan = false, showHeader = false, showBottomActionBar = false
    private var currentRunId: String?
    private var onForkResponse: ((String, String?) -> Void)?
    private var currentStyle: TranscriptRenderStyle?
    private weak var currentRenderCache: TranscriptRenderCache?
    private var lastKey: (itemId: String, contentHash: UInt64, style: TranscriptRenderStyle, generation: UInt64, showBar: Bool)?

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
        ([headerIcon, headerLabel, bottomCopyButton, forkButton, timestampLabel] as [NSView]).forEach { cardView.addSubview($0) }
        bottomCopyButton.isHidden = true
        forkButton.wantsLayer = true
        forkButton.isBordered = false
        forkButton.setButtonType(.momentaryChange)
        forkButton.imagePosition = .imageOnly
        forkButton.layer?.cornerRadius = 5
        forkButton.image = NSImage(systemSymbolName: "arrow.triangle.branch", accessibilityDescription: "Fork thread")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 10.5, weight: .medium))
        forkButton.contentTintColor = .secondaryLabelColor
        forkButton.toolTip = "Fork new thread from this response"
        forkButton.target = self
        forkButton.action = #selector(handleFork)
        forkButton.isHidden = true
        timestampLabel.isHidden = true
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
        showBottomActionBar = false
        currentRunId = nil
        onForkResponse = nil
        bottomCopyButton.reset()
        bottomCopyButton.isHidden = true
        forkButton.isHidden = true
        timestampLabel.isHidden = true
        for view in segmentViews {
            (view as? TranscriptCodeCardView)?.resetForReuse()
        }
    }

    override func syncCopyVisibility() {
        if showBottomActionBar {
            copyButton.isHidden = true
        } else {
            super.syncCopyVisibility()
        }
    }

    @objc private func handleFork() {
        guard !copyableText.isEmpty else { return }
        onForkResponse?(copyableText, currentRunId)
    }

    func configure(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        renderMarkdown: (String, String) -> [FfiRenderedBlock],
        renderCache: TranscriptRenderCache,
        ownerGeneration: UInt64 = 0,
        allowSyncHighlight: Bool = true,
        onForkResponse: ((String, String?) -> Void)? = nil,
        formattedTimestamp: String? = nil
    ) {
        let wantBar = onForkResponse != nil && !entry.row.streaming && entry.hasNonEmptyBody
        self.onForkResponse = onForkResponse
        self.currentRunId = entry.row.runId
        if let lastKey,
           lastKey.itemId == entry.itemId,
           lastKey.contentHash == entry.contentHash,
           lastKey.style == style,
           lastKey.generation == ownerGeneration,
           lastKey.showBar == wantBar,
           !hasPlaceholderCodeCard {
            updateTimestamp(formattedTimestamp)
            return
        }
        lastKey = (entry.itemId, entry.contentHash, style, ownerGeneration, wantBar)
        currentStyle = style
        currentRenderCache = renderCache
        cachedHeightsWidth = -1

        applyChrome(row: entry.row, style: style, showBar: wantBar, formattedTimestamp: formattedTimestamp)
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
        fallbackSegments: [TranscriptAssistantSegment]?,
        onForkResponse: ((String, String?) -> Void)? = nil,
        formattedTimestamp: String? = nil
    ) {
        let wantBar = onForkResponse != nil && !entry.row.streaming && entry.hasNonEmptyBody
        self.onForkResponse = onForkResponse
        self.currentRunId = entry.row.runId
        lastKey = nil
        currentStyle = style
        currentRenderCache = renderCache
        applyChrome(row: entry.row, style: style, showBar: wantBar, formattedTimestamp: formattedTimestamp)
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

    private func updateTimestamp(_ ts: String?) {
        if showBottomActionBar, let ts, !ts.isEmpty {
            if timestampLabel.stringValue != ts || timestampLabel.isHidden {
                timestampLabel.stringValue = ts
                timestampLabel.isHidden = false
                needsLayout = true
            }
        } else if !timestampLabel.isHidden {
            timestampLabel.stringValue = ""
            timestampLabel.isHidden = true
        }
    }

    private func applyChrome(row: FfiTranscriptRow, style: TranscriptRenderStyle, showBar: Bool, formattedTimestamp: String?) {
        isPlan = row.itemType == "proposed_plan"; showHeader = isPlan || row.streaming
        showBottomActionBar = showBar
        copyableText = TranscriptRowRenderer.combinedBody(for: row)
        copyButton.configure(text: copyableText, isDark: style.isDark)
        bottomCopyButton.configure(text: copyableText, isDark: style.isDark)
        bottomCopyButton.layer?.backgroundColor = NSColor.clear.cgColor
        forkButton.layer?.backgroundColor = NSColor.clear.cgColor
        bottomCopyButton.isHidden = !showBar
        forkButton.isHidden = !showBar
        updateTimestamp(formattedTimestamp)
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

    private func recycleSegmentView(_ view: NSView?) {
        guard let view else { return }
        view.removeFromSuperview()
        if let tv = view as? NSTextView {
            tv.textStorage?.setAttributedString(NSAttributedString())
            if spareProseViews.count < 8 { spareProseViews.append(tv) }
        } else if let cv = view as? TranscriptCodeCardView {
            cv.resetForReuse()
            if spareCodeViews.count < 4 { spareCodeViews.append(cv) }
        } else if let qv = view as? TranscriptQuoteView {
            qv.resetForReuse()
            if spareQuoteViews.count < 4 { spareQuoteViews.append(qv) }
        }
    }

    private func rebuildSegmentViews(
        style: TranscriptRenderStyle,
        renderCache: TranscriptRenderCache,
        ownerItemId: String,
        ownerGeneration: UInt64,
        allowSyncHighlight: Bool
    ) {
        let sameOwnerAndStyle = appliedOwnerGeneration == ownerGeneration && appliedOwnerItemId == ownerItemId && appliedSegmentStyle == style
        if segmentViews.count > segments.count {
            for idx in segments.count..<segmentViews.count {
                recycleSegmentView(segmentViews[idx])
            }
        }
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
                    let tv: NSTextView
                    if let existing = cur as? NSTextView {
                        tv = existing
                    } else {
                        if cur != nil { recycleSegmentView(cur) }
                        tv = spareProseViews.popLast() ?? Self.makeProseTextView()
                    }
                    tv.textStorage?.setAttributedString(attr)
                    if tv.superview !== cardView { cardView.addSubview(tv) }
                    segmentConfigureCount += 1
                    next.append(tv)
                }
            case .quote(let attr, _):
                if unchanged, let qv = cur as? TranscriptQuoteView, qv.superview === cardView {
                    next.append(qv)
                } else {
                    let qv: TranscriptQuoteView
                    if let existing = cur as? TranscriptQuoteView {
                        qv = existing
                    } else {
                        if cur != nil { recycleSegmentView(cur) }
                        qv = spareQuoteViews.popLast() ?? TranscriptQuoteView(frame: .zero)
                    }
                    qv.configure(attr, isDark: style.isDark)
                    if qv.superview !== cardView { cardView.addSubview(qv) }
                    segmentConfigureCount += 1
                    next.append(qv)
                }
            case .codeBlock(let lang, let code, let lines, _):
                if unchanged, let cv = cur as? TranscriptCodeCardView, cv.superview === cardView, !cv.isShowingPlainPlaceholder {
                    next.append(cv)
                } else {
                    let cv: TranscriptCodeCardView
                    if let existing = cur as? TranscriptCodeCardView {
                        cv = existing
                    } else {
                        if cur != nil { recycleSegmentView(cur) }
                        cv = spareCodeViews.popLast() ?? TranscriptCodeCardView(frame: .zero)
                    }
                    cv.configure(
                        language: lang,
                        code: code,
                        lineCount: lines,
                        style: style,
                        renderCache: renderCache,
                        ownerItemId: ownerItemId,
                        allowSyncHighlight: allowSyncHighlight
                    )
                    if cv.superview !== cardView { cardView.addSubview(cv) }
                    segmentConfigureCount += 1
                    next.append(cv)
                }
            case .thematicBreak:
                if unchanged, let cur, type(of: cur) == NSView.self, cur.superview === cardView {
                    next.append(cur)
                } else {
                    let line: NSView
                    if let cur, type(of: cur) == NSView.self { line = cur }
                    else {
                        if cur != nil { recycleSegmentView(cur) }
                        let v = NSView()
                        cardView.addSubview(v)
                        line = v
                    }
                    Self.styleLayer(line, bg: NSColor.separatorColor.withAlphaComponent(0.5), isDark: style.isDark)
                    segmentConfigureCount += 1
                    next.append(line)
                }
            }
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
        if showBottomActionBar {
            let barY = y + M.assistantActionBarGap
            bottomCopyButton.frame = NSRect(x: inset, y: barY + 1, width: 22, height: 22)
            forkButton.frame = NSRect(x: inset + 26, y: barY + 1, width: 22, height: 22)
            if !timestampLabel.isHidden {
                timestampLabel.sizeToFit()
                timestampLabel.frame = NSRect(
                    x: inset + 54,
                    y: barY + (M.assistantActionBarHeight - timestampLabel.frame.height) / 2,
                    width: min(120, timestampLabel.frame.width),
                    height: timestampLabel.frame.height
                )
            }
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
        Self.styleLayer(
            headerBg,
            bg: expanded
                ? NSColor(style.theme.bgSubtle)
                : NSColor(style.theme.surface).withAlphaComponent(style.isDark ? 0.65 : 0.78),
            border: NSColor(expanded ? style.theme.subtleBorder : style.theme.hairlineBorder),
            borderWidth: 0.75,
            radius: 8,
            isDark: style.isDark
        )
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
            Self.styleLayer(drawerBox, bg: NSColor(style.theme.bgCodeBlock), border: NSColor(style.theme.subtleBorder), borderWidth: 0.75, radius: 9, isDark: style.isDark)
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

final class TranscriptSubagentCellView: TranscriptBaseCellView {
    private let headerBg = TranscriptFlippedView(), headerButton = NSButton()
    private let avatarCircle = TranscriptFlippedView(), avatarIcon = TranscriptBaseCellView.makeSymbolView()
    private let statusDot = NSView()
    private let titleLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 13, weight: .semibold), color: .labelColor)
    private let previewLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 12, weight: .regular), color: .secondaryLabelColor)
    private let statusLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 12, weight: .regular), color: .secondaryLabelColor)
    private let timeLabel = TranscriptBaseCellView.makeLabel(font: .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular), color: .tertiaryLabelColor)
    private let chevronView = TranscriptBaseCellView.makeSymbolView()

    private let drawerBox = TranscriptFlippedView(), drawerScroll = TranscriptPassthroughScrollView()
    private let drawerTextView = TranscriptBaseCellView.makeProseTextView()
    private let openThreadButton = NSButton(frame: .zero)

    private var itemId = "", expanded = false
    private var childThreadId: String?
    private var hasPreview = false
    private var drawerNaturalH: CGFloat = 40
    private var onToggleExpand: ((String) -> Void)?
    private var onOpenChildThread: ((String) -> Void)?

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(headerBg); addSubview(drawerBox); addSubview(openThreadButton)
        avatarCircle.addSubview(avatarIcon)
        ([avatarCircle, statusDot, titleLabel, previewLabel, statusLabel, timeLabel, chevronView] as [NSView]).forEach { headerBg.addSubview($0) }
        headerButton.isBordered = false; headerButton.title = ""; headerButton.target = self; headerButton.action = #selector(handleToggle)
        headerBg.addSubview(headerButton)

        drawerBox.wantsLayer = true; drawerBox.layer?.masksToBounds = true
        drawerScroll.hasVerticalScroller = true; drawerScroll.hasHorizontalScroller = false
        drawerScroll.autohidesScrollers = true; drawerScroll.drawsBackground = false; drawerScroll.borderType = .noBorder
        drawerScroll.documentView = drawerTextView
        drawerBox.addSubview(drawerScroll)

        openThreadButton.bezelStyle = .rounded
        openThreadButton.controlSize = .small
        openThreadButton.title = "Open in Right Pane"
        openThreadButton.image = NSImage(systemSymbolName: "rectangle.righthalf.inset.filled", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 11, weight: .medium))
        openThreadButton.imagePosition = .imageLeading
        openThreadButton.font = .systemFont(ofSize: 11.5, weight: .medium)
        openThreadButton.target = self
        openThreadButton.action = #selector(handleOpenChild)
        openThreadButton.isHidden = true
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func prepareForReuse() {
        super.prepareForReuse()
        childThreadId = nil
        onToggleExpand = nil
        onOpenChildThread = nil
        openThreadButton.isHidden = true
    }

    func configure(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        expanded: Bool,
        formattedTimestamp: String?,
        onToggleExpand: @escaping (String) -> Void,
        onOpenChildThread: ((String) -> Void)?
    ) {
        let row = entry.row
        itemId = row.itemId
        self.expanded = expanded
        self.onToggleExpand = onToggleExpand
        self.onOpenChildThread = onOpenChildThread

        let meta = TranscriptRowRenderer.parseSubagentMeta(row.detail)
        childThreadId = meta.childThreadId

        let rawTitle = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let titleText = rawTitle.isEmpty ? "Subagent" : rawTitle
        let primaryText = (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let preview = primaryText.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        hasPreview = !preview.isEmpty

        let statusRaw = (!meta.outcome.isEmpty ? meta.outcome : (row.status ?? "")).lowercased()
        let statusText: String
        let dotColor: NSColor
        switch statusRaw {
        case "failed", "error":
            statusText = "Failed"; dotColor = .systemRed
        case "cancelled", "interrupted", "stopped":
            statusText = "Stopped"; dotColor = .secondaryLabelColor
        case "running", "pending", "waiting", "in_progress", "inprogress":
            statusText = "Running"; dotColor = NSColor(Color(red: 0.36, green: 0.72, blue: 0.98))
        case "updated":
            statusText = "Updated"; dotColor = .systemOrange
        default:
            statusText = "Finished"; dotColor = NSColor(Color(red: 0.24, green: 0.78, blue: 0.50))
        }

        let driverLower = meta.driver.lowercased()
        let titleLower = titleText.lowercased()
        let avatarSymbol: String
        let avatarFg: NSColor
        let avatarBg: NSColor
        if driverLower.contains("claude") || titleLower.hasPrefix("claude") {
            let c = NSColor(Color(red: 0.93, green: 0.49, blue: 0.33))
            avatarSymbol = "asterisk"; avatarFg = c; avatarBg = c.withAlphaComponent(0.14)
        } else if driverLower.contains("codex") || driverLower.contains("openai") || titleLower.hasPrefix("codex") {
            avatarSymbol = "hurricane"; avatarFg = NSColor.labelColor.withAlphaComponent(0.9); avatarBg = NSColor.labelColor.withAlphaComponent(0.08)
        } else if driverLower.contains("antigravity") || driverLower.contains("gemini") || titleLower.hasPrefix("gemini") {
            let c = NSColor(Color(red: 0.56, green: 0.66, blue: 0.99))
            avatarSymbol = "sparkles"; avatarFg = c; avatarBg = c.withAlphaComponent(0.14)
        } else {
            avatarSymbol = "cpu"; avatarFg = .secondaryLabelColor; avatarBg = NSColor.secondaryLabelColor.withAlphaComponent(0.12)
        }

        Self.styleLayer(avatarCircle, bg: avatarBg, border: NSColor.separatorColor.withAlphaComponent(0.55), borderWidth: 0.7, radius: 13, isDark: style.isDark)
        Self.setSymbol(avatarIcon, name: avatarSymbol, size: 12, weight: .semibold, color: avatarFg)
        Self.styleLayer(statusDot, bg: dotColor, border: NSColor(style.theme.bgApp), borderWidth: 1.5, radius: 4, isDark: style.isDark)
        Self.styleLayer(
            headerBg,
            bg: expanded
                ? NSColor(style.theme.bgSubtle)
                : NSColor(style.theme.surface).withAlphaComponent(style.isDark ? 0.55 : 0.72),
            border: NSColor(style.theme.hairlineBorder),
            borderWidth: 0.75,
            radius: 10,
            isDark: style.isDark
        )

        titleLabel.stringValue = titleText
        previewLabel.stringValue = preview
        previewLabel.isHidden = !hasPreview
        statusLabel.stringValue = statusText
        statusLabel.textColor = statusText == "Failed" ? .systemRed : .secondaryLabelColor
        if let ts = formattedTimestamp, !ts.isEmpty {
            timeLabel.stringValue = ts
            timeLabel.isHidden = false
        } else {
            timeLabel.stringValue = ""
            timeLabel.isHidden = true
        }
        Self.setSymbol(chevronView, name: expanded ? "chevron.down" : "chevron.right", size: 9.5, weight: .semibold, color: .tertiaryLabelColor)
        headerButton.setAccessibilityLabel(titleText)

        drawerBox.isHidden = !expanded
        openThreadButton.isHidden = !(expanded && childThreadId != nil && onOpenChildThread != nil)
        if expanded {
            let out = NSMutableAttributedString()
            if !primaryText.isEmpty {
                out.append(TranscriptRowRenderer.styledText(primaryText, font: .systemFont(ofSize: 12.5), color: .labelColor, lineSpacing: 3.5))
            }
            if let extra = meta.extraBody, !extra.isEmpty {
                if out.length > 0 { out.append(NSAttributedString(string: "\n\n")) }
                out.append(TranscriptRowRenderer.styledText("Task Prompt\n", font: .systemFont(ofSize: 10.5, weight: .semibold), color: .tertiaryLabelColor, lineSpacing: 2))
                out.append(TranscriptRowRenderer.styledText(extra, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lineSpacing: 3))
            }
            if out.length == 0 {
                out.append(TranscriptRowRenderer.styledText("No output yet.", font: .systemFont(ofSize: 12), color: .tertiaryLabelColor, lineSpacing: 3))
            }
            drawerTextView.textStorage?.setAttributedString(out)
            drawerTextView.textContainerInset = NSSize(width: TranscriptLayoutMetrics.subagentDrawerPaddingH, height: TranscriptLayoutMetrics.subagentDrawerPaddingV)
            Self.styleLayer(drawerBox, bg: NSColor(style.theme.bgSurface).withAlphaComponent(0.65), border: NSColor(style.theme.borderSubtle), borderWidth: 0.7, radius: 9, isDark: style.isDark)
        }
        needsLayout = true
    }

    @objc private func handleToggle() { onToggleExpand?(itemId) }
    @objc private func handleOpenChild() {
        guard let childThreadId else { return }
        onOpenChildThread?(childThreadId)
    }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self
        let headerH = M.subagentCollapsedHeight
        headerBg.frame = NSRect(x: content.minX, y: 0, width: content.width, height: headerH)
        headerButton.frame = headerBg.bounds

        avatarCircle.frame = NSRect(x: 8, y: floor((headerH - 26) / 2), width: 26, height: 26)
        avatarIcon.frame = NSRect(x: 6, y: 6, width: 14, height: 14)
        statusDot.frame = NSRect(x: avatarCircle.frame.maxX - 6, y: avatarCircle.frame.minY - 1, width: 8, height: 8)

        var rightX = headerBg.bounds.width - 10
        chevronView.frame = NSRect(x: rightX - 10, y: floor((headerH - 11) / 2), width: 10, height: 11)
        rightX -= 18
        if !timeLabel.isHidden {
            timeLabel.sizeToFit()
            let tw = min(64, timeLabel.frame.width)
            timeLabel.frame = NSRect(x: rightX - tw, y: floor((headerH - timeLabel.frame.height) / 2), width: tw, height: timeLabel.frame.height)
            rightX -= (tw + 8)
        }
        statusLabel.sizeToFit()
        let sw = min(72, statusLabel.frame.width)
        statusLabel.frame = NSRect(x: rightX - sw, y: floor((headerH - statusLabel.frame.height) / 2), width: sw, height: statusLabel.frame.height)
        rightX -= (sw + 10)

        let textX: CGFloat = 44
        let textW = max(60, rightX - textX)
        if hasPreview {
            titleLabel.frame = NSRect(x: textX, y: 7, width: textW, height: 16)
            previewLabel.frame = NSRect(x: textX, y: 24, width: textW, height: 15)
        } else {
            titleLabel.frame = NSRect(x: textX, y: floor((headerH - 16) / 2), width: textW, height: 16)
            previewLabel.frame = .zero
        }

        if expanded {
            let y = headerH + M.subagentDrawerGap
            let drawerX = content.minX + M.subagentDrawerLeading
            let drawerW = max(80, content.width - M.subagentDrawerLeading)
            let btnExtra: CGFloat = !openThreadButton.isHidden ? (M.subagentOpenButtonHeight + 8) : 0
            let drawerH = max(36, bounds.height - y - btnExtra)
            drawerBox.frame = NSRect(x: drawerX, y: y, width: drawerW, height: drawerH)
            drawerScroll.frame = drawerBox.bounds

            let innerW = max(60, drawerW - M.subagentDrawerPaddingH * 2)
            let attr = drawerTextView.attributedString()
            let measuredH = TranscriptRowRenderer.measureAttributedHeight(attr, width: innerW) + M.subagentDrawerPaddingV * 2
            let docH = max(drawerH, measuredH)
            drawerTextView.frame = NSRect(x: 0, y: 0, width: drawerW, height: docH)
            drawerTextView.textContainer?.containerSize = NSSize(width: innerW, height: .greatestFiniteMagnitude)
            drawerScroll.allowVerticalScroll = docH > drawerH + 1

            if !openThreadButton.isHidden {
                openThreadButton.sizeToFit()
                openThreadButton.frame = NSRect(x: drawerX, y: drawerBox.frame.maxY + 6, width: min(drawerW, max(160, openThreadButton.frame.width + 12)), height: M.subagentOpenButtonHeight)
            }
        }
    }
}

final class TranscriptNoticeCellView: TranscriptBaseCellView {
    private let cardBg = TranscriptFlippedView(), headerButton = NSButton()
    private let iconView = TranscriptBaseCellView.makeSymbolView()
    private let titleLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 12.5, weight: .regular), color: .secondaryLabelColor)
    private let timeLabel = TranscriptBaseCellView.makeLabel(font: .monospacedDigitSystemFont(ofSize: 11, weight: .regular), color: .quaternaryLabelColor)
    private let chevronView = TranscriptBaseCellView.makeSymbolView()
    private let bodyTextView = TranscriptBaseCellView.makeProseTextView()

    private var itemId = "", isSystemNotice = false, expanded = false, canExpand = false
    private var onToggleExpand: ((String) -> Void)?

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(cardBg); addSubview(bodyTextView)
        ([iconView, titleLabel, timeLabel, chevronView] as [NSView]).forEach { cardBg.addSubview($0) }
        headerButton.isBordered = false; headerButton.title = ""; headerButton.target = self; headerButton.action = #selector(handleToggle)
        cardBg.addSubview(headerButton)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        expanded: Bool,
        formattedTimestamp: String?,
        onToggleExpand: @escaping (String) -> Void
    ) {
        let row = entry.row
        itemId = row.itemId
        self.expanded = expanded
        self.onToggleExpand = onToggleExpand
        isSystemNotice = row.itemType == "system_notice"

        if isSystemNotice {
            canExpand = false
            Self.styleLayer(cardBg, bg: NSColor.secondaryLabelColor.withAlphaComponent(0.08), radius: 8, isDark: style.isDark)
            Self.setSymbol(iconView, name: "info.circle", size: 11.5, color: .secondaryLabelColor)
            titleLabel.isHidden = true; timeLabel.isHidden = true; chevronView.isHidden = true; headerButton.isEnabled = false
            let text = TranscriptRowRenderer.combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines)
            bodyTextView.isHidden = text.isEmpty
            if !text.isEmpty {
                bodyTextView.textStorage?.setAttributedString(TranscriptRowRenderer.styledText(text, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lineSpacing: 3))
            }
        } else {
            Self.styleLayer(cardBg, bg: nil, isDark: style.isDark)
            let sym = row.itemType == "fork" ? "arrow.triangle.branch" : "bell"
            Self.setSymbol(iconView, name: sym, size: 11.5, color: NSColor.secondaryLabelColor.withAlphaComponent(0.75))
            let rawTitle = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let body = (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let title = !rawTitle.isEmpty ? rawTitle : (TranscriptRowRenderer.firstNonEmptyLine(of: body) ?? "Update")
            canExpand = !body.isEmpty && body != title
            titleLabel.isHidden = false; titleLabel.stringValue = title
            if let ts = formattedTimestamp, !ts.isEmpty {
                timeLabel.stringValue = ts; timeLabel.isHidden = false
            } else {
                timeLabel.stringValue = ""; timeLabel.isHidden = true
            }
            chevronView.isHidden = !canExpand
            if canExpand { Self.setSymbol(chevronView, name: expanded ? "chevron.down" : "chevron.right", size: 9, weight: .semibold, color: .tertiaryLabelColor) }
            headerButton.isEnabled = canExpand
            let showBody = expanded && canExpand
            bodyTextView.isHidden = !showBody
            if showBody {
                bodyTextView.textStorage?.setAttributedString(TranscriptRowRenderer.styledText(body, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lineSpacing: 3))
            }
        }
        needsLayout = true
    }

    @objc private func handleToggle() { if canExpand { onToggleExpand?(itemId) } }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self
        if isSystemNotice {
            cardBg.frame = NSRect(x: content.minX, y: 0, width: content.width, height: bounds.height)
            iconView.frame = NSRect(x: M.noticeCardPaddingH, y: M.noticeCardPaddingV + 2, width: 14, height: 14)
            let tx = content.minX + M.noticeCardPaddingH + 22
            let tw = max(60, content.maxX - tx - M.noticeCardPaddingH)
            bodyTextView.frame = NSRect(x: tx, y: M.noticeCardPaddingV, width: tw, height: max(16, bounds.height - M.noticeCardPaddingV * 2))
            bodyTextView.textContainer?.containerSize = NSSize(width: tw, height: .greatestFiniteMagnitude)
        } else {
            let h = M.noticeCollapsedHeight
            cardBg.frame = NSRect(x: content.minX, y: 0, width: content.width, height: h)
            headerButton.frame = cardBg.bounds
            iconView.frame = NSRect(x: 6, y: floor((h - 14) / 2), width: 14, height: 14)
            var rightX = cardBg.bounds.width - 8
            if !chevronView.isHidden {
                chevronView.frame = NSRect(x: rightX - 10, y: floor((h - 11) / 2), width: 10, height: 11)
                rightX -= 16
            }
            if !timeLabel.isHidden {
                timeLabel.sizeToFit()
                let tw = min(64, timeLabel.frame.width)
                timeLabel.frame = NSRect(x: rightX - tw, y: floor((h - timeLabel.frame.height) / 2), width: tw, height: timeLabel.frame.height)
                rightX -= (tw + 8)
            }
            titleLabel.frame = NSRect(x: 28, y: floor((h - 16) / 2), width: max(40, rightX - 28), height: 16)
            if expanded && canExpand {
                let y = h + 4
                let tx = content.minX + 28
                let tw = max(60, content.maxX - tx - 4)
                bodyTextView.frame = NSRect(x: tx, y: y, width: tw, height: max(16, bounds.height - y - 4))
                bodyTextView.textContainer?.containerSize = NSSize(width: tw, height: .greatestFiniteMagnitude)
            }
        }
    }
}

private final class TranscriptWorkStepRowView: NSView {
    override var isFlipped: Bool { true }
    private let headerBg = TranscriptFlippedView()
    private let headerButton = NSButton()
    private let statusIcon = TranscriptBaseCellView.makeSymbolView()
    private let stepIcon = TranscriptBaseCellView.makeSymbolView()
    private let titleLabel = TranscriptBaseCellView.makeLabel(font: .monospacedSystemFont(ofSize: 11.5, weight: .medium), color: .labelColor, lineBreakMode: .byTruncatingMiddle)
    private let previewLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 11.5, weight: .regular), color: .tertiaryLabelColor)
    private let chevronView = TranscriptBaseCellView.makeSymbolView()

    private let bodyCard = TranscriptFlippedView()
    private let bodyTextView = TranscriptBaseCellView.makeProseTextView()
    private let copyButton = NSButton()

    private var itemId = ""
    private var hasPreview = false
    private var canExpand = false
    private var isStepExpanded = false
    private var copyPayload = ""
    private var onToggle: ((String) -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        addSubview(headerBg)
        ([statusIcon, stepIcon, titleLabel, previewLabel, chevronView] as [NSView]).forEach { headerBg.addSubview($0) }
        headerButton.isBordered = false
        headerButton.title = ""
        headerButton.target = self
        headerButton.action = #selector(handleToggle)
        headerBg.addSubview(headerButton)

        bodyCard.isHidden = true
        bodyTextView.textContainer?.lineBreakMode = .byWordWrapping
        copyButton.isBordered = false
        copyButton.imagePosition = .imageOnly
        copyButton.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "Copy")
        copyButton.contentTintColor = .tertiaryLabelColor
        copyButton.toolTip = "Copy"
        copyButton.target = self
        copyButton.action = #selector(handleCopy)
        bodyCard.addSubview(bodyTextView)
        bodyCard.addSubview(copyButton)
        addSubview(bodyCard)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func configure(
        row: FfiTranscriptRow,
        style: TranscriptRenderStyle,
        isHighlighted: Bool,
        isExpanded: Bool,
        hydratedDetail: FfiTurnItemDetail?,
        isLoading: Bool,
        onToggle: ((String) -> Void)?
    ) {
        self.itemId = row.itemId
        self.onToggle = onToggle
        self.canExpand = TranscriptRowRenderer.workStepCanExpand(row)
        self.isStepExpanded = isExpanded && canExpand

        if isHighlighted {
            TranscriptBaseCellView.styleLayer(headerBg, bg: style.accentNSColor.withAlphaComponent(0.12), border: style.accentNSColor.withAlphaComponent(0.65), borderWidth: 1.0, radius: 6, isDark: style.isDark)
        } else {
            TranscriptBaseCellView.styleLayer(headerBg, bg: nil, isDark: style.isDark)
        }

        headerButton.isEnabled = canExpand
        chevronView.isHidden = !canExpand
        if canExpand {
            TranscriptBaseCellView.setSymbol(
                chevronView,
                name: isStepExpanded ? "chevron.down" : "chevron.right",
                size: 8.5,
                weight: .semibold,
                color: .tertiaryLabelColor
            )
        }

        if row.itemType == "reasoning" {
            TranscriptBaseCellView.setSymbol(statusIcon, name: row.streaming ? "ellipsis.circle" : "brain.head.profile", size: 10.5, weight: .medium, color: row.streaming ? style.accentNSColor : .secondaryLabelColor)
            stepIcon.isHidden = true
            titleLabel.font = .systemFont(ofSize: 11.5, weight: .medium)
            titleLabel.textColor = .secondaryLabelColor
            titleLabel.stringValue = row.streaming ? "Thinking…" : "Thought"
            let preview = isStepExpanded ? "" : (TranscriptRowRenderer.previewLine(for: row, maxCharacters: 180) ?? "")
            hasPreview = !preview.isEmpty
            previewLabel.stringValue = preview
            previewLabel.isHidden = !hasPreview
        } else {
            let statusLower = (row.status ?? "").lowercased()
            if row.streaming || ["running", "in_progress", "pending"].contains(statusLower) {
                TranscriptBaseCellView.setSymbol(statusIcon, name: "circle.inset.filled", size: 10, weight: .semibold, color: style.accentNSColor)
            } else if ["failed", "error", "denied"].contains(statusLower) {
                TranscriptBaseCellView.setSymbol(statusIcon, name: "xmark.circle.fill", size: 10.5, color: .systemRed)
            } else {
                TranscriptBaseCellView.setSymbol(statusIcon, name: "checkmark.circle", size: 10.5, color: NSColor.secondaryLabelColor.withAlphaComponent(0.75))
            }
            let app = TranscriptRowRenderer.toolAppearance(for: row)
            stepIcon.isHidden = false
            TranscriptBaseCellView.setSymbol(stepIcon, name: app.symbol, size: 11, color: app.iconColor)
            titleLabel.font = .monospacedSystemFont(ofSize: 11.5, weight: .medium)
            titleLabel.textColor = .labelColor
            titleLabel.stringValue = app.label
            let preview = isStepExpanded ? nil : TranscriptRowRenderer.previewLine(for: row, maxCharacters: 140)
            if let preview, !preview.isEmpty, preview != app.label {
                hasPreview = true
                previewLabel.stringValue = preview
                previewLabel.isHidden = false
            } else {
                hasPreview = false
                previewLabel.stringValue = ""
                previewLabel.isHidden = true
            }
        }
        headerButton.setAccessibilityLabel(titleLabel.stringValue)

        if isStepExpanded {
            let body = TranscriptRowRenderer.workStepBodyText(for: row, hydrated: hydratedDetail, isLoading: isLoading)
            copyPayload = body
            if body.isEmpty {
                bodyCard.isHidden = true
            } else {
                bodyCard.isHidden = false
                let surfaceBg = style.isDark ? NSColor(white: 1, alpha: 0.035) : NSColor(white: 0, alpha: 0.03)
                let borderCol = NSColor.separatorColor.withAlphaComponent(style.isDark ? 0.28 : 0.22)
                TranscriptBaseCellView.styleLayer(bodyCard, bg: surfaceBg, border: borderCol, borderWidth: 0.75, radius: 7, isDark: style.isDark)
                let attr = TranscriptRowRenderer.workStepAttributedBody(for: row, bodyText: body, style: style)
                bodyTextView.textStorage?.setAttributedString(attr)
                copyButton.isHidden = isLoading && body == "Loading…"
            }
        } else {
            copyPayload = ""
            bodyCard.isHidden = true
        }
        needsLayout = true
    }

    @objc private func handleToggle() {
        guard canExpand else { return }
        onToggle?(itemId)
    }

    @objc private func handleCopy() {
        guard !copyPayload.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(copyPayload, forType: .string)
        copyButton.image = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "Copied")
        copyButton.contentTintColor = .systemGreen
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
            self?.copyButton.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "Copy")
            self?.copyButton.contentTintColor = .tertiaryLabelColor
        }
    }

    override func layout() {
        super.layout()
        let M = TranscriptLayoutMetrics.self
        let headerH = M.workGroupStepRowHeight
        headerBg.frame = NSRect(x: 0, y: 0, width: bounds.width, height: headerH)
        headerButton.frame = headerBg.bounds

        var x: CGFloat = 6
        statusIcon.frame = NSRect(x: x, y: floor((headerH - 12) / 2), width: 12, height: 12); x += 18
        if !stepIcon.isHidden {
            stepIcon.frame = NSRect(x: x, y: floor((headerH - 12) / 2), width: 13, height: 12); x += 18
        }
        let maxRight = canExpand ? (bounds.width - 22) : (bounds.width - 8)
        if canExpand {
            chevronView.frame = NSRect(x: bounds.width - 16, y: floor((headerH - 10) / 2), width: 10, height: 10)
        }
        titleLabel.sizeToFit()
        let maxTitleW = hasPreview ? min(titleLabel.frame.width, max(80, (maxRight - x) * 0.58)) : max(40, maxRight - x)
        titleLabel.frame = NSRect(x: x, y: floor((headerH - titleLabel.frame.height) / 2), width: maxTitleW, height: titleLabel.frame.height)
        x = titleLabel.frame.maxX + 8
        if hasPreview && x < maxRight - 20 {
            previewLabel.frame = NSRect(x: x, y: floor((headerH - 15) / 2), width: maxRight - x, height: 15)
        } else {
            previewLabel.frame = .zero
        }

        if isStepExpanded && !bodyCard.isHidden {
            let cardX = M.workGroupStepBodyLeading
            let cardY = headerH + M.workGroupStepBodyGap
            let cardW = max(60, bounds.width - cardX - 4)
            let cardH = max(28, bounds.height - cardY - M.workGroupStepBodyBottomPad)
            bodyCard.frame = NSRect(x: cardX, y: cardY, width: cardW, height: cardH)
            let textW = max(40, cardW - M.workGroupStepBodyPaddingH * 2 - 22)
            let textH = max(14, cardH - M.workGroupStepBodyPaddingV * 2)
            bodyTextView.frame = NSRect(x: M.workGroupStepBodyPaddingH, y: M.workGroupStepBodyPaddingV, width: textW, height: textH)
            bodyTextView.textContainer?.containerSize = NSSize(width: textW, height: .greatestFiniteMagnitude)
            copyButton.frame = NSRect(x: max(6, cardW - 24), y: 5, width: 18, height: 18)
        }
    }
}

final class TranscriptWorkGroupCellView: TranscriptBaseCellView {
    private let headerBg = TranscriptFlippedView(), headerButton = NSButton()
    private let leadIcon = TranscriptBaseCellView.makeSymbolView()
    private let summaryLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 13, weight: .regular), color: .secondaryLabelColor)
    private let metaLabel = TranscriptBaseCellView.makeLabel(font: .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular), color: .tertiaryLabelColor)
    private let chevronView = TranscriptBaseCellView.makeSymbolView()
    private let livePreviewLabel = TranscriptBaseCellView.makeLabel(font: .systemFont(ofSize: 12, weight: .regular), color: .secondaryLabelColor)

    private let leftRail = NSView()
    private let drawerScroll = TranscriptPassthroughScrollView()
    private let drawerDoc = TranscriptFlippedView()
    private var stepViews: [TranscriptWorkStepRowView] = []

    private var groupId = "", expanded = false, showLivePreview = false
    private var stepCount = 0
    private var lastGroupId: String?
    private var currentRows: [FfiTranscriptRow] = []
    private var currentStyle: TranscriptRenderStyle?
    private var currentExpandedStepIds: Set<String> = []
    private var currentHydratedDetails: [String: FfiTurnItemDetail] = [:]
    private var currentLoadingStepIds: Set<String> = []
    private var onToggleExpand: ((String) -> Void)?
    private var onToggleStep: ((String, String) -> Void)?

    var drawerClipHeightForTesting: CGFloat { drawerScroll.contentView.bounds.height }
    var drawerAllowsVerticalScrollForTesting: Bool { drawerScroll.allowVerticalScroll }

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        addSubview(headerBg); addSubview(livePreviewLabel); addSubview(leftRail); addSubview(drawerScroll)
        ([leadIcon, summaryLabel, metaLabel, chevronView] as [NSView]).forEach { headerBg.addSubview($0) }
        headerButton.isBordered = false; headerButton.title = ""; headerButton.target = self; headerButton.action = #selector(handleToggle)
        headerBg.addSubview(headerButton)

        drawerScroll.hasVerticalScroller = true; drawerScroll.hasHorizontalScroller = false
        drawerScroll.autohidesScrollers = true; drawerScroll.drawsBackground = false; drawerScroll.borderType = .noBorder
        drawerScroll.documentView = drawerDoc
        livePreviewLabel.isHidden = true
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func prepareForReuse() {
        super.prepareForReuse()
        lastGroupId = nil
        onToggleExpand = nil
        onToggleStep = nil
        currentRows = []
        currentExpandedStepIds = []
        currentHydratedDetails = [:]
        currentLoadingStepIds = []
        drawerScroll.contentView.scroll(to: .zero)
        drawerScroll.reflectScrolledClipView(drawerScroll.contentView)
    }

    func configure(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        expanded: Bool,
        highlightedRowId: ExactItemID?,
        expandedStepIds: Set<String> = [],
        hydratedDetails: [String: FfiTurnItemDetail] = [:],
        loadingStepIds: Set<String> = [],
        onToggleExpand: @escaping (String) -> Void,
        onToggleStep: ((String, String) -> Void)? = nil
    ) {
        guard let info = entry.workGroup else { return }
        groupId = info.groupId
        self.expanded = expanded
        self.onToggleExpand = onToggleExpand
        self.onToggleStep = onToggleStep
        stepCount = info.rows.count
        currentRows = info.rows
        currentStyle = style
        currentExpandedStepIds = expandedStepIds
        currentHydratedDetails = hydratedDetails
        currentLoadingStepIds = loadingStepIds

        if lastGroupId != info.groupId {
            lastGroupId = info.groupId
            drawerScroll.contentView.scroll(to: .zero)
            drawerScroll.reflectScrolledClipView(drawerScroll.contentView)
        }

        if info.isWorking {
            Self.setSymbol(leadIcon, name: "circle.inset.filled", size: 11, weight: .semibold, color: style.accentNSColor)
            summaryLabel.textColor = .labelColor
            summaryLabel.font = .systemFont(ofSize: 13, weight: .medium)
        } else {
            Self.setSymbol(leadIcon, name: info.isReasoningOnly ? "brain.head.profile" : "wrench.and.screwdriver", size: 11.5, color: NSColor.secondaryLabelColor.withAlphaComponent(0.70))
            summaryLabel.textColor = .secondaryLabelColor
            summaryLabel.font = .systemFont(ofSize: 13, weight: .regular)
        }
        summaryLabel.stringValue = info.summaryText

        var metaParts: [String] = []
        if !info.isWorking && info.rows.count > 1 {
            metaParts.append("· \(info.rows.count) steps")
        }
        if let dur = info.durationLabel {
            metaParts.append("· \(dur)")
        }
        let metaText = metaParts.joined(separator: " ")
        metaLabel.stringValue = metaText
        metaLabel.isHidden = metaText.isEmpty

        Self.setSymbol(chevronView, name: expanded ? "chevron.down" : "chevron.right", size: 9.5, weight: .semibold, color: .tertiaryLabelColor)
        headerButton.setAccessibilityLabel(info.summaryText)

        showLivePreview = info.isWorking && !expanded && (info.latestPreview?.isEmpty == false)
        livePreviewLabel.isHidden = !showLivePreview
        livePreviewLabel.stringValue = info.latestPreview ?? ""

        leftRail.isHidden = !expanded
        drawerScroll.isHidden = !expanded
        if expanded {
            Self.styleLayer(leftRail, bg: NSColor.separatorColor.withAlphaComponent(0.40), radius: 1, isDark: style.isDark)
            let targetScrollerStyle: NSScroller.Style = style.legacyScrollers ? .legacy : NSScroller.preferredScrollerStyle
            if drawerScroll.scrollerStyle != targetScrollerStyle {
                drawerScroll.scrollerStyle = targetScrollerStyle
            }
            while stepViews.count < info.rows.count {
                let v = TranscriptWorkStepRowView(frame: .zero)
                drawerDoc.addSubview(v)
                stepViews.append(v)
            }
            let gid = info.groupId
            for (idx, step) in info.rows.enumerated() {
                let v = stepViews[idx]
                v.isHidden = false
                v.configure(
                    row: step,
                    style: style,
                    isHighlighted: highlightedRowId == ExactItemID(step.itemId),
                    isExpanded: expandedStepIds.contains(step.itemId),
                    hydratedDetail: hydratedDetails[step.itemId],
                    isLoading: loadingStepIds.contains(step.itemId),
                    onToggle: { [weak self] stepId in
                        self?.onToggleStep?(gid, stepId)
                    }
                )
            }
            if stepViews.count > info.rows.count {
                for idx in info.rows.count..<stepViews.count {
                    stepViews[idx].isHidden = true
                }
            }
        }
        needsLayout = true
    }

    @objc private func handleToggle() { onToggleExpand?(groupId) }

    override func layout() {
        super.layout()
        let content = contentRect(), M = TranscriptLayoutMetrics.self
        let h = M.workGroupHeaderHeight
        headerBg.frame = NSRect(x: content.minX, y: 0, width: content.width, height: h)
        headerButton.frame = headerBg.bounds

        leadIcon.frame = NSRect(x: 4, y: floor((h - 14) / 2), width: 14, height: 14)
        var x: CGFloat = 24
        let maxHeaderX = headerBg.bounds.width - 18

        summaryLabel.sizeToFit()
        let sumW = min(summaryLabel.frame.width, max(60, maxHeaderX - x - (metaLabel.isHidden ? 16 : 90)))
        summaryLabel.frame = NSRect(x: x, y: floor((h - summaryLabel.frame.height) / 2), width: sumW, height: summaryLabel.frame.height)
        x = summaryLabel.frame.maxX + 6

        if !metaLabel.isHidden && x < maxHeaderX - 24 {
            metaLabel.sizeToFit()
            let mw = min(metaLabel.frame.width, max(0, maxHeaderX - x - 16))
            metaLabel.frame = NSRect(x: x, y: floor((h - metaLabel.frame.height) / 2), width: mw, height: metaLabel.frame.height)
            x = metaLabel.frame.maxX + 6
        } else {
            metaLabel.frame = .zero
        }
        chevronView.frame = NSRect(x: min(x, maxHeaderX), y: floor((h - 11) / 2), width: 10, height: 11)

        if showLivePreview {
            livePreviewLabel.frame = NSRect(x: content.minX + 24, y: h, width: max(60, content.width - 28), height: M.workGroupLivePreviewHeight)
        } else {
            livePreviewLabel.frame = .zero
        }

        if expanded {
            let drawerY = h + M.workGroupDrawerGap
            let drawerH = max(M.workGroupStepRowHeight, bounds.height - drawerY)
            leftRail.frame = NSRect(x: content.minX + 9, y: drawerY + 3, width: 1.2, height: max(12, drawerH - 6))
            let scrollX = content.minX + 18
            let scrollW = max(80, content.width - 18)
            drawerScroll.frame = NSRect(x: scrollX, y: drawerY, width: scrollW, height: drawerH)

            var y: CGFloat = M.workGroupExpandedPaddingV
            let stepW = max(40, scrollW - 10)
            for idx in 0..<stepCount where idx < stepViews.count {
                let rowH: CGFloat
                if idx < currentRows.count, let style = currentStyle {
                    let step = currentRows[idx]
                    rowH = TranscriptRowRenderer.workStepRowHeight(
                        for: step,
                        contentWidth: content.width,
                        style: style,
                        isExpanded: currentExpandedStepIds.contains(step.itemId),
                        hydrated: currentHydratedDetails[step.itemId],
                        isLoading: currentLoadingStepIds.contains(step.itemId)
                    )
                } else {
                    rowH = M.workGroupStepRowHeight
                }
                stepViews[idx].frame = NSRect(x: 0, y: y, width: stepW, height: rowH)
                y += rowH
            }
            let naturalH = max(M.workGroupStepRowHeight + M.workGroupExpandedPaddingV * 2, y + M.workGroupExpandedPaddingV)
            let docH = max(drawerH, naturalH)
            drawerDoc.frame = NSRect(x: 0, y: 0, width: scrollW, height: docH)
            drawerScroll.allowVerticalScroll = naturalH > drawerH + 1
            let maxScrollY = max(0, docH - drawerH)
            if drawerScroll.contentView.bounds.minY > maxScrollY {
                drawerScroll.contentView.scroll(to: NSPoint(x: 0, y: maxScrollY))
                drawerScroll.reflectScrolledClipView(drawerScroll.contentView)
            }
        }
    }
}
