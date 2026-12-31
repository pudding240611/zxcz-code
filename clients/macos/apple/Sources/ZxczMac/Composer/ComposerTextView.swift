import AppKit
import SwiftUI

/// Native AppKit `NSTextView` composer with full Chinese Pinyin IME support
/// and true single-line-to-multiline auto-growing height.
struct ComposerTextView: NSViewRepresentable {
    @Binding var text: String
    @Binding var measuredHeight: CGFloat
    var isEditable: Bool
    var sendWithCommandEnter: Bool = false
    var minHeight: CGFloat = 28
    var maxHeight: CGFloat = 160
    var hasActivePopup: Bool = false
    var requestedCursorLocation: Int? = nil
    var cursorSyncToken: Int = 0
    var onSubmit: () -> Void
    var onInvertSubmit: (() -> Void)? = nil
    var onInvertModifierPreviewChange: ((Bool) -> Void)? = nil
    var onSteerNextQueued: () -> Bool = { false }
    var onEditLatestQueued: () -> Bool = { false }
    var onCursorChange: (Int) -> Void = { _ in }
    var onPasteImageURLs: ([URL]) -> Void = { _ in }
    var onPasteImageTiff: (Data) -> Void = { _ in }
    var onPopupMove: (Int) -> Void = { _ in }
    var onPopupAccept: () -> Void = {}
    var onPopupDismiss: () -> Void = {}
    var onFocusChange: (Bool) -> Void = { _ in }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = AutoSizingScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder
        ModernScrollbarsManager.shared.patch(scrollView: scrollView)
        scrollView.onWidthChange = { [weak coordinator = context.coordinator] in
            coordinator?.recalculateHeight()
        }

        let textView = IMEAwareTextView(frame: NSRect(x: 0, y: 0, width: 400, height: minHeight))
        textView.delegate = context.coordinator
        textView.sendWithCommandEnter = sendWithCommandEnter
        textView.hasActivePopup = hasActivePopup
        textView.onSubmit = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onSubmit()
        }
        textView.onInvertSubmit = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onInvertSubmit?()
        }
        textView.onInvertModifierPreviewChange = { [weak coordinator = context.coordinator] active in
            DispatchQueue.main.async {
                coordinator?.parent.onInvertModifierPreviewChange?(active)
            }
        }
        textView.onSteerNextQueued = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onSteerNextQueued() ?? false
        }
        textView.onEditLatestQueued = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onEditLatestQueued() ?? false
        }
        textView.onPasteImageURLs = { [weak coordinator = context.coordinator] urls in
            coordinator?.parent.onPasteImageURLs(urls)
        }
        textView.onPasteImageTiff = { [weak coordinator = context.coordinator] tiff in
            coordinator?.parent.onPasteImageTiff(tiff)
        }
        textView.onPopupMove = { [weak coordinator = context.coordinator] delta in
            coordinator?.parent.onPopupMove(delta)
        }
        textView.onPopupAccept = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onPopupAccept()
        }
        textView.onPopupDismiss = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onPopupDismiss()
        }
        textView.onFocusChange = { [weak coordinator = context.coordinator] focused in
            DispatchQueue.main.async {
                coordinator?.parent.onFocusChange(focused)
            }
        }
        textView.isEditable = isEditable
        textView.isSelectable = true
        textView.isRichText = false
        textView.allowsUndo = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.font = NSFont.systemFont(ofSize: 13.5)
        textView.textColor = .labelColor
        textView.insertionPointColor = .labelColor
        textView.backgroundColor = .clear
        textView.textContainerInset = NSSize(width: 2, height: 5)
        textView.textContainer?.lineFragmentPadding = 2
        textView.minSize = NSSize(width: 0, height: minHeight)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.containerSize = NSSize(width: 400, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainer?.widthTracksTextView = true
        textView.string = text

        scrollView.documentView = textView
        context.coordinator.textView = textView
        DispatchQueue.main.async {
            scrollView.syncDocumentFrame()
            context.coordinator.recalculateHeight()
        }
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let textView = scrollView.documentView as? IMEAwareTextView else { return }
        context.coordinator.textView = textView
        textView.isEditable = isEditable
        textView.sendWithCommandEnter = sendWithCommandEnter
        textView.hasActivePopup = hasActivePopup
        if !textView.hasMarkedText(), textView.string != text {
            textView.string = text
            DispatchQueue.main.async {
                context.coordinator.recalculateHeight()
            }
        }
        if context.coordinator.lastCursorSyncToken != cursorSyncToken {
            context.coordinator.lastCursorSyncToken = cursorSyncToken
            if let loc = requestedCursorLocation, !textView.hasMarkedText() {
                let nsText = textView.string as NSString
                let clamped = max(0, min(loc, nsText.length))
                // Never split a UTF-16 surrogate pair (emoji / CJK Extension B) when programmatically placing caret.
                let safeLoc: Int
                if clamped > 0 && clamped < nsText.length {
                    let seq = nsText.rangeOfComposedCharacterSequence(at: clamped)
                    safeLoc = (clamped > seq.location && clamped < NSMaxRange(seq)) ? NSMaxRange(seq) : clamped
                } else {
                    safeLoc = clamped
                }
                textView.setSelectedRange(NSRange(location: safeLoc, length: 0))
            }
        }
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerTextView
        weak var textView: NSTextView?
        var lastCursorSyncToken: Int = 0

        init(_ parent: ComposerTextView) {
            self.parent = parent
        }

        func textDidChange(_ notification: Notification) {
            guard let textView = notification.object as? NSTextView else { return }
            self.textView = textView
            recalculateHeight()
            if textView.hasMarkedText() { return }
            parent.onCursorChange(textView.selectedRange().location)
            parent.text = textView.string
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let textView = notification.object as? NSTextView, !textView.hasMarkedText() else { return }
            parent.onCursorChange(textView.selectedRange().location)
        }

        func recalculateHeight() {
            guard let textView,
                  let layoutManager = textView.layoutManager,
                  let textContainer = textView.textContainer else { return }
            layoutManager.ensureLayout(for: textContainer)
            let used = layoutManager.usedRect(for: textContainer).height
            let inset = textView.textContainerInset.height * 2
            let extraLine: CGFloat = textView.string.hasSuffix("\n")
                ? (textView.font?.boundingRectForFont.height ?? 18)
                : 0
            let clamped = min(max(ceil(used + inset + extraLine), parent.minHeight), parent.maxHeight)
            if abs(parent.measuredHeight - clamped) > 0.5 {
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.parent.measuredHeight = clamped
                }
            }
        }
    }
}

private final class AutoSizingScrollView: NSScrollView {
    var onWidthChange: (() -> Void)?
    private var lastWidth: CGFloat = 0

    func syncDocumentFrame() {
        guard let tv = documentView as? NSTextView else { return }
        let targetWidth = max(contentSize.width, 100)
        let targetHeight = max(tv.frame.height, contentSize.height, 28)
        if abs(tv.frame.width - targetWidth) > 0.5 || tv.frame.height < contentSize.height {
            tv.frame = NSRect(x: 0, y: 0, width: targetWidth, height: targetHeight)
            tv.textContainer?.containerSize = NSSize(width: targetWidth, height: CGFloat.greatestFiniteMagnitude)
        }
    }

    override func layout() {
        super.layout()
        syncDocumentFrame()
        let width = bounds.width
        if abs(width - lastWidth) > 1 {
            lastWidth = width
            onWidthChange?()
        }
    }

    override func mouseDown(with event: NSEvent) {
        if let tv = documentView as? NSTextView {
            window?.makeFirstResponder(tv)
        }
        super.mouseDown(with: event)
    }
}

enum ComposerPasteSanitizer {
    /// Returns safe plain text or basenames for non-image Finder file URLs without leaking host home paths.
    static func safeTextForNonImageFileURLs(_ urls: [URL], plainText: String?) -> String {
        if let plain = plainText?.trimmingCharacters(in: .whitespacesAndNewlines),
           !plain.isEmpty,
           !containsLeakedLocalFilePath(plain, urls: urls)
        {
            return plain
        }
        return urls
            .map(\.lastPathComponent)
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
    }

    private static func containsLeakedLocalFilePath(_ text: String, urls: [URL]) -> Bool {
        let lower = text.lowercased()
        if lower.contains("file://") || lower.contains("/users/") || lower.contains("/private/var/") {
            return true
        }
        return urls.contains { url in
            let path = url.path
            return !path.isEmpty && path.contains("/") && text.contains(path)
        }
    }
}

private final class IMEAwareTextView: NSTextView {
    var sendWithCommandEnter: Bool = false
    var hasActivePopup: Bool = false
    var onSubmit: (() -> Void)?
    var onInvertSubmit: (() -> Void)?
    var onInvertModifierPreviewChange: ((Bool) -> Void)?
    var onSteerNextQueued: (() -> Bool)?
    var onEditLatestQueued: (() -> Bool)?
    var onPasteImageURLs: (([URL]) -> Void)?
    var onPasteImageTiff: ((Data) -> Void)?
    var onPopupMove: ((Int) -> Void)?
    var onPopupAccept: (() -> Void)?
    var onPopupDismiss: (() -> Void)?
    var onFocusChange: ((Bool) -> Void)?

    private var invertPreviewWorkItem: DispatchWorkItem?
    private var isInvertPreviewActive = false
    private var lastMarkedTextCommitTime: TimeInterval = -1

    override var acceptsFirstResponder: Bool { true }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        cancelInvertPreview()
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
    }

    override func unmarkText() {
        if hasMarkedText(), let ev = NSApp?.currentEvent, ev.type == .keyDown {
            lastMarkedTextCommitTime = ev.timestamp
        }
        super.unmarkText()
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onFocusChange?(true) }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok {
            cancelInvertPreview()
            onFocusChange?(false)
        }
        return ok
    }

    private func cancelInvertPreview() {
        invertPreviewWorkItem?.cancel()
        invertPreviewWorkItem = nil
        if isInvertPreviewActive {
            isInvertPreviewActive = false
            onInvertModifierPreviewChange?(false)
        }
    }

    override func flagsChanged(with event: NSEvent) {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let wantsInvert = flags == [.option] && !hasMarkedText()
        if wantsInvert {
            if !isInvertPreviewActive && invertPreviewWorkItem == nil {
                let work = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    self.invertPreviewWorkItem = nil
                    let liveFlags = NSEvent.modifierFlags.intersection(.deviceIndependentFlagsMask)
                    guard liveFlags == [.option], self.window?.firstResponder === self else { return }
                    self.isInvertPreviewActive = true
                    self.onInvertModifierPreviewChange?(true)
                }
                invertPreviewWorkItem = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
            }
        } else {
            cancelInvertPreview()
        }
        super.flagsChanged(with: event)
    }

    private static let imagePasteboardTypes: Set<NSPasteboard.PasteboardType> = [
        .tiff,
        .png,
        NSPasteboard.PasteboardType("public.jpeg"),
        NSPasteboard.PasteboardType("public.heic"),
    ]

    override func paste(_ sender: Any?) {
        let pb = NSPasteboard.general
        // Inspect available pasteboard types first so we avoid superfluous Universal Clipboard probes.
        let types = Set(pb.types ?? [])

        // 1. Check for file URLs only when `.fileURL` is advertised on the pasteboard.
        if types.contains(.fileURL),
           let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           !urls.isEmpty
        {
            let imageUrls = urls.filter { PendingImageAttachment.isSupportedImageURL($0) }
            if !imageUrls.isEmpty {
                onPasteImageURLs?(imageUrls)
                return
            }
            // Intercept non-image Finder `.fileURL` pastes instead of falling back to `super.paste`
            // (which inserts `/Users/<realname>/...`). Keep only safe plain text or filenames.
            let plain = types.contains(.string) ? pb.string(forType: .string) : nil
            let sanitized = ComposerPasteSanitizer.safeTextForNonImageFileURLs(urls, plainText: plain)
            if !sanitized.isEmpty {
                insertText(sanitized, replacementRange: selectedRange())
            }
            return
        }

        // 2. Check for raw screenshot / image data only when no plain text is present and image types exist.
        if !types.contains(.string),
           !types.isDisjoint(with: Self.imagePasteboardTypes),
           let images = pb.readObjects(forClasses: [NSImage.self], options: nil) as? [NSImage],
           let first = images.first,
           let tiff = first.tiffRepresentation
        {
            onPasteImageTiff?(tiff)
            return
        }

        if types.contains(.string), let plain = pb.string(forType: .string) {
            insertText(plain, replacementRange: selectedRange())
            return
        }
        super.paste(sender)
    }

    override func keyDown(with event: NSEvent) {
        // Ignore the keyDown event that just committed a CJK/Hangul IME composition candidate.
        let justCommittedIME = (event.timestamp == lastMarkedTextCommitTime)
        if hasActivePopup && !hasMarkedText() && !justCommittedIME {
            switch event.keyCode {
            case 126: // Up arrow
                onPopupMove?(-1)
                return
            case 125: // Down arrow
                onPopupMove?(1)
                return
            case 48, 36, 76: // Tab, Return, Enter
                onPopupAccept?()
                return
            case 53: // Escape
                onPopupDismiss?()
                return
            default:
                break
            }
        }
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if !hasActivePopup && !hasMarkedText() {
            // Option+Up (⌥↑) edits the latest queued run into the composer.
            if event.keyCode == 126 && flags == [.option] {
                if onEditLatestQueued?() == true { return }
            }
            // Option+Return (⌥↩) single-shot inverts Steer <-> Queue when an active run exists.
            if (event.keyCode == 36 || event.keyCode == 76) && flags == [.option] {
                if let onInvertSubmit {
                    cancelInvertPreview()
                    onInvertSubmit()
                    return
                }
            }
            // Cmd+Shift+Return (⌘⇧↩): if composer has text, single-shot invert Steer/Queue;
            // if composer is empty, promote the next queued run to steer now.
            if (event.keyCode == 36 || event.keyCode == 76) && flags == [.command, .shift] {
                if !string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let onInvertSubmit {
                    cancelInvertPreview()
                    onInvertSubmit()
                    return
                }
                if onSteerNextQueued?() == true { return }
            }
        }
        let isReturn = event.keyCode == 36 || event.keyCode == 76
        if isReturn, !hasMarkedText(), !justCommittedIME {
            if sendWithCommandEnter {
                if flags.contains(.command) {
                    onSubmit?()
                    return
                }
            } else {
                if flags.contains(.shift) {
                    insertNewline(nil)
                    return
                }
                if flags.isEmpty || flags.contains(.command) {
                    onSubmit?()
                    return
                }
            }
        }
        super.keyDown(with: event)
    }
}
