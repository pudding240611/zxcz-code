import AppKit
import SwiftUI

/// Sleek, modern, completely trackless overlay scrollbar used app-wide.
/// Unlike stock `NSScroller`, it NEVER draws the opaque gray hover slot/track box
/// (`drawKnobSlot` is intentionally empty), rendering only a crisp thin pill knob
/// that subtly thickens and brightens on hover.
final class ModernOverlayScroller: NSScroller {
    private var isPointerInside = false
    private var hoverTrackingArea: NSTrackingArea?

    override class var isCompatibleWithOverlayScrollers: Bool { true }

    override class func scrollerWidth(
        for controlSize: NSControl.ControlSize,
        scrollerStyle: NSScroller.Style
    ) -> CGFloat {
        11
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        scrollerStyle = .overlay
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        scrollerStyle = .overlay
    }

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {
        // Intentionally empty: never render the legacy/hover track background box.
    }

    override func drawKnob() {
        let knobRect = rect(for: .knob)
        guard knobRect.width > 0.5 && knobRect.height > 0.5 else { return }

        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let isVertical = bounds.height >= bounds.width
        let pillThickness: CGFloat = isPointerInside ? 6.0 : 4.5
        let edgeInset: CGFloat = 2.5

        let drawRect: NSRect
        if isVertical {
            let x = bounds.maxX - pillThickness - edgeInset
            let y = knobRect.minY + 2
            let h = max(18, knobRect.height - 4)
            drawRect = NSRect(x: x, y: y, width: pillThickness, height: h)
        } else {
            let x = knobRect.minX + 2
            let y = bounds.maxY - pillThickness - edgeInset
            let w = max(18, knobRect.width - 4)
            drawRect = NSRect(x: x, y: y, width: w, height: pillThickness)
        }

        let fillColor: NSColor
        if isDark {
            fillColor = NSColor.white.withAlphaComponent(isPointerInside ? 0.42 : 0.22)
        } else {
            fillColor = NSColor.black.withAlphaComponent(isPointerInside ? 0.36 : 0.18)
        }

        let path = NSBezierPath(
            roundedRect: drawRect,
            xRadius: pillThickness / 2,
            yRadius: pillThickness / 2
        )
        fillColor.setFill()
        path.fill()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = hoverTrackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        hoverTrackingArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        super.mouseEntered(with: event)
        if !isPointerInside {
            isPointerInside = true
            needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        if isPointerInside {
            isPointerInside = false
            needsDisplay = true
        }
    }
}

/// App-wide coordinator that ensures EVERY `NSScrollView` across all windows, sheets,
/// popovers, and dynamically mounted views uses `ModernOverlayScroller` with zero track chrome.
@MainActor
final class ModernScrollbarsManager {
    static let shared = ModernScrollbarsManager()

    private var installed = false
    private var tokens: [NSObjectProtocol] = []
    private var lastWindowPatchTime: [ObjectIdentifier: CFTimeInterval] = [:]

    func installIfNeeded() {
        guard !installed else { return }
        installed = true
        let nc = NotificationCenter.default

        // Patch any scroll view immediately the moment the user begins scrolling it.
        tokens.append(
            nc.addObserver(
                forName: NSScrollView.willStartLiveScrollNotification,
                object: nil,
                queue: .main
            ) { note in
                guard let scrollView = note.object as? NSScrollView else { return }
                Task { @MainActor in
                    ModernScrollbarsManager.shared.patch(scrollView: scrollView)
                }
            }
        )

        // Patch all windows whenever a window becomes key, resizes, or system scrollbar prefs change.
        for name in [
            NSWindow.didBecomeKeyNotification,
            NSWindow.didResizeNotification,
            NSScroller.preferredScrollerStyleDidChangeNotification,
        ] {
            tokens.append(
                nc.addObserver(forName: name, object: nil, queue: .main) { note in
                    let window = note.object as? NSWindow
                    Task { @MainActor in
                        if let window {
                            ModernScrollbarsManager.shared.patch(window: window)
                        } else {
                            ModernScrollbarsManager.shared.patchAllWindows()
                        }
                    }
                }
            )
        }

        tokens.append(
            nc.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: .main) { note in
                guard let window = note.object as? NSWindow else { return }
                let key = ObjectIdentifier(window)
                Task { @MainActor in
                    ModernScrollbarsManager.shared.forget(windowKey: key)
                }
            }
        )

        patchAllWindows()
    }

    private func forget(windowKey: ObjectIdentifier) {
        lastWindowPatchTime.removeValue(forKey: windowKey)
    }

    func patchAllWindows() {
        for window in NSApp.windows {
            patch(window: window)
        }
    }

    func patch(window: NSWindow, force: Bool = false) {
        let key = ObjectIdentifier(window)
        let now = CFAbsoluteTimeGetCurrent()
        if !force, let last = lastWindowPatchTime[key], now - last < 0.75 {
            return
        }
        if lastWindowPatchTime[key] == nil && lastWindowPatchTime.count >= 64 {
            lastWindowPatchTime.removeAll(keepingCapacity: true)
        }
        lastWindowPatchTime[key] = now
        guard let root = window.contentView else { return }
        patchRecursively(root)
    }

    func patchLocalScrollView(around view: NSView) {
        var cur: NSView? = view
        while let node = cur {
            if let sv = node as? NSScrollView {
                patch(scrollView: sv)
                return
            }
            cur = node.superview
        }
        if let superview = view.superview {
            for sibling in superview.subviews {
                if let sv = sibling as? NSScrollView {
                    patch(scrollView: sv)
                }
            }
        }
    }

    func patch(scrollView: NSScrollView) {
        if scrollView.scrollerStyle != .overlay {
            scrollView.scrollerStyle = .overlay
        }
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false

        if scrollView.hasVerticalScroller {
            if !(scrollView.verticalScroller is ModernOverlayScroller) {
                let frame = scrollView.verticalScroller?.frame ?? NSRect(x: 0, y: 0, width: 11, height: 100)
                let scroller = ModernOverlayScroller(frame: frame)
                scroller.scrollerStyle = .overlay
                scrollView.verticalScroller = scroller
            } else if scrollView.verticalScroller?.scrollerStyle != .overlay {
                scrollView.verticalScroller?.scrollerStyle = .overlay
            }
        }

        if scrollView.hasHorizontalScroller {
            if !(scrollView.horizontalScroller is ModernOverlayScroller) {
                let frame = scrollView.horizontalScroller?.frame ?? NSRect(x: 0, y: 0, width: 100, height: 11)
                let scroller = ModernOverlayScroller(frame: frame)
                scroller.scrollerStyle = .overlay
                scrollView.horizontalScroller = scroller
            } else if scrollView.horizontalScroller?.scrollerStyle != .overlay {
                scrollView.horizontalScroller?.scrollerStyle = .overlay
            }
        }
    }

    private func patchRecursively(_ view: NSView) {
        if let scrollView = view as? NSScrollView {
            patch(scrollView: scrollView)
        }
        for subview in view.subviews {
            patchRecursively(subview)
        }
    }
}

/// SwiftUI view modifier hook that activates `ModernScrollbarsManager` and keeps
/// dynamically created scroll views inside the hosting window patched on layout.
struct OverlayScrollbarsEnforcer: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        ModernScrollbarsManager.shared.installIfNeeded()
        return EnforcerHostView()
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        ModernScrollbarsManager.shared.installIfNeeded()
        ModernScrollbarsManager.shared.patchLocalScrollView(around: nsView)
    }

    private final class EnforcerHostView: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            ModernScrollbarsManager.shared.installIfNeeded()
            if let window {
                ModernScrollbarsManager.shared.patchLocalScrollView(around: self)
                DispatchQueue.main.async { [weak self, weak window] in
                    if let self {
                        ModernScrollbarsManager.shared.patchLocalScrollView(around: self)
                    }
                    if let window {
                        ModernScrollbarsManager.shared.patch(window: window)
                    }
                }
            }
        }
    }
}

extension View {
    func borderlessOverlayScrollbars() -> some View {
        background(OverlayScrollbarsEnforcer().allowsHitTesting(false))
    }
}
