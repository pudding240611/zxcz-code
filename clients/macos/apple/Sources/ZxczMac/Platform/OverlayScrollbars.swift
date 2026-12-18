import AppKit
import SwiftUI

/// Forces native overlay scrollbars (no opaque gray legacy track background) on every
/// `NSScrollView` in the hosting window, even when an external mouse is attached or
/// macOS System Settings prefers legacy scrollbars.
struct OverlayScrollbarsEnforcer: NSViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSView {
        let view = EnforcerHostView()
        view.coordinator = context.coordinator
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        if let window = nsView.window {
            context.coordinator.apply(to: window)
        }
    }

    @MainActor
    final class Coordinator {
        private var observer: NSObjectProtocol?
        private weak var attachedWindow: NSWindow?

        func attach(to window: NSWindow) {
            if attachedWindow !== window {
                attachedWindow = window
                if let observer {
                    NotificationCenter.default.removeObserver(observer)
                }
                observer = NotificationCenter.default.addObserver(
                    forName: NSScroller.preferredScrollerStyleDidChangeNotification,
                    object: nil,
                    queue: .main
                ) { [weak self] _ in
                    Task { @MainActor in
                        if let w = self?.attachedWindow {
                            self?.apply(to: w)
                        }
                    }
                }
            }
            apply(to: window)
        }

        func apply(to window: NSWindow) {
            guard let root = window.contentView else { return }
            applyRecursively(to: root)
        }

        private func applyRecursively(to view: NSView) {
            if let scrollView = view as? NSScrollView {
                if scrollView.scrollerStyle != .overlay {
                    scrollView.scrollerStyle = .overlay
                }
                scrollView.autohidesScrollers = true
                scrollView.drawsBackground = false
                if let v = scrollView.verticalScroller {
                    v.scrollerStyle = .overlay
                    v.knobStyle = .default
                }
                if let h = scrollView.horizontalScroller {
                    h.scrollerStyle = .overlay
                    h.knobStyle = .default
                }
            }
            for subview in view.subviews {
                applyRecursively(to: subview)
            }
        }

        deinit {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
            }
        }
    }

    private final class EnforcerHostView: NSView {
        weak var coordinator: Coordinator?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window {
                coordinator?.attach(to: window)
                DispatchQueue.main.async { [weak self, weak window] in
                    if let window { self?.coordinator?.apply(to: window) }
                }
            }
        }

        override func layout() {
            super.layout()
            if let window {
                coordinator?.apply(to: window)
            }
        }
    }
}

extension View {
    func borderlessOverlayScrollbars() -> some View {
        background(OverlayScrollbarsEnforcer().allowsHitTesting(false))
    }
}
