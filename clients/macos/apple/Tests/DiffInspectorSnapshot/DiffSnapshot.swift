import AppKit
import ApplicationServices
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

@main @MainActor
private enum DiffSnapshot: ComponentSnapshot {
    static func visible(_ host: NSView, _ marker: String, excluding: [String], also: [String] = []) async throws -> NSBitmapImageRep {
        try await until("visible \(marker) and offscreen \(excluding) in the real viewport") {
            let shot = try bitmap(host)
            guard let image = shot.cgImage else { return nil }
            let text = try recognizedText(image)
            return ([marker, "thread diff", "truncated"] + also).allSatisfy { text.contains($0) }
                && !excluding.contains(where: { text.contains($0) }) ? shot : nil
        }
    }

    // NSHostingView exposes SwiftUI's navigation children separately from ordinary AppKit subviews.
    static func find(in host: NSView, matching: (NSAccessibilityProtocol) -> Bool) -> NSAccessibilityProtocol? {
        var queue: [AnyObject] = [host], seen: Set<ObjectIdentifier> = [ObjectIdentifier(host)], i = 0
        func enqueue(_ child: AnyObject) {
            if queue.count < 4096, seen.insert(ObjectIdentifier(child)).inserted { queue.append(child) }
        }
        func appendChildren(_ item: AnyObject, _ name: String) {
            // AppKit can mix views and private splitters in an AX array imported with a narrower element type.
            let selector = NSSelectorFromString(name)
            guard let object = item as? NSObject, object.responds(to: selector),
                  let children = object.perform(selector)?.takeUnretainedValue() as? NSArray else { return }
            for index in 0..<children.count {
                guard queue.count < 4096 else { break }
                enqueue(children.object(at: index) as AnyObject)
            }
        }
        while i < queue.count {
            let item = queue[i]
            i += 1
            if let view = item as? NSView {
                for subview in view.subviews { enqueue(subview) }
                appendChildren(view, "accessibilityChildrenInNavigationOrder")
            }
            guard let element = item as? NSAccessibilityProtocol else { continue }
            if matching(element) { return element }
            appendChildren(item, "accessibilityChildren")
            appendChildren(item, "accessibilityVisibleChildren")
        }
        return nil
    }

    static func names(_ element: NSAccessibilityProtocol) -> [String] {
        func own(_ item: NSAccessibilityProtocol) -> [String] {
            let value = item.accessibilityValue()
            return [item.accessibilityTitle(), item.accessibilityLabel(), value as? String,
                    (value as? NSAttributedString)?.string].compactMap { $0 }.filter { !$0.isEmpty }
        }
        let title = element.accessibilityTitleUIElement() as? NSAccessibilityProtocol
        return own(element) + (title.map(own) ?? [])
    }

    static func node(_ label: String, in host: NSView, role: NSAccessibility.Role? = nil,
                     enabled: Bool? = nil, withCounts: Bool = false) -> NSAccessibilityProtocol? {
        find(in: host) { element in
            guard role == nil || element.accessibilityRole() == role,
                  enabled == nil || element.isAccessibilityEnabled() == enabled else { return false }
            return names(element).contains { $0 == label || (withCounts && $0.hasPrefix(label + ",")) }
        }
    }

    static func diagnostics(_ host: NSView) {
        var roles: [String: Int] = [:], buttons: [String] = [], examples: [String] = []
        _ = find(in: host) { element in
            let role = element.accessibilityRole()?.rawValue ?? "unreported"
            roles[role, default: 0] += 1
            let title = names(element).first.map { String($0.prefix(80)) } ?? "(unnamed)"
            if element.accessibilityRole() == .button, buttons.count < 12 {
                buttons.append("\(title) enabled=\(element.isAccessibilityEnabled()) focused=\(element.isAccessibilityFocused())")
            } else if examples.count < 20, title != "(unnamed)" {
                examples.append("\(role): \(title)")
            }
            return false
        }
        print("Fixture-only AX diagnostic: windowVisible=\(host.window?.isVisible == true), key=\(host.window?.isKeyWindow == true), trusted=\(AXIsProcessTrusted()); roles=\(roles); buttons=\(buttons); samples=\(examples)")
    }

    static func button(_ label: String, in host: NSView) async throws -> NSAccessibilityProtocol {
        try await until("enabled accessible \(label) button") { node(label, in: host, role: .button, enabled: true) }
    }

    static func press(_ label: String, in host: NSView) async throws {
        guard try await button(label, in: host).accessibilityPerformPress() else {
            throw Failure("Could not press the real \(label) button")
        }
    }

    static func selectFile(_ label: String, in host: NSView, window: NSWindow) async throws {
        let (table, row): (NSTableView, Int) = try await until("a native file row announced as \(label)") {
            guard let element = node(label, in: host, withCounts: true) else { return nil }
            let rect = window.convertFromScreen(element.accessibilityFrame())
            var views = [host]
            while let view = views.popLast() {
                if let table = view as? NSTableView {
                    let point = table.convert(NSPoint(x: rect.midX, y: rect.midY), from: nil)
                    let row = table.row(at: point)
                    if table.visibleRect.contains(point), row >= 0 { return (table, row) }
                }
                views.append(contentsOf: view.subviews)
            }
            return nil
        }
        table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
    }

    static func checkBoundary(_ label: String, enabledFrame: NSRect, opposite: String, in host: NSView,
                              window: NSWindow, marker: String, counter: String, excluding: [String]) async throws {
        _ = try await button(opposite, in: host)
        let currentFrame = node(label, in: host, role: .button, enabled: false)?.accessibilityFrame() ?? enabledFrame
        let center = NSPoint(x: currentFrame.midX, y: currentFrame.midY)
        let hit = host.accessibilityHitTest(center) as? NSAccessibilityProtocol
        guard node(label, in: host, role: .button, enabled: true) == nil,
              !(hit?.accessibilityRole() == .button && hit?.isAccessibilityEnabled() == true) else {
            throw Failure("\(label) is still actionable at the boundary")
        }
        // A disabled control may leave the AX tree. Click its actual frame measured when enabled, not a guessed pixel.
        let rect = window.convertFromScreen(currentFrame)
        let point = NSPoint(x: rect.midX, y: rect.midY)
        guard rect.width > 0, rect.height > 0, host.bounds.contains(host.convert(point, from: nil)) else {
            throw Failure("No usable fixture bounds for \(label)")
        }
        var delivered = false
        guard let monitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown, handler: { event in
            if event.windowNumber == window.windowNumber && event.locationInWindow == point { delivered = true }
            return event
        }) else { throw Failure("Could not observe the window-local boundary click") }
        defer { NSEvent.removeMonitor(monitor) }
        for type: NSEvent.EventType in [.leftMouseUp, .leftMouseDown] {
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                                                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)
            else { throw Failure("Could not create fixture mouse event") }
            NSApp.postEvent(event, atStart: true)
        }
        let _: Bool = try await until("mouse event delivered to the fixture window") { delivered ? true : nil }
        _ = try await visible(host, marker, excluding: excluding, also: [counter])
    }

    static func run() async throws {
        let args = CommandLine.arguments
        guard args.count >= 3, ["before", "after"].contains(args[1]) else { throw Failure("Expected phase and output paths") }
        let store = ClientStore()
        let (window, host) = Self.host(DiffInspectorView().environment(store), size: .init(width: 960, height: 640))
        var passed = false
        defer {
            if !passed { diagnostics(host) }
            window.close()
        }
        let initial = try await visible(host, "sunrise meadow", excluding: ["cobalt harbor", "cedar trail"])
        guard store.refreshes == 1 else { throw Failure("Expected only the opening read") }
        if args[1] == "before" {
            guard args.count == 3, node("Next change", in: host, role: .button) == nil else {
                throw Failure("Expected a baseline inspector without change navigation")
            }
            try writePNG(initial, to: args[2])
            passed = true
            return
        }
        guard args.count == 4 else { throw Failure("Expected candidate PNG and GIF destinations") }
        guard node("Previous change", in: host, role: .button, enabled: true) == nil else {
            throw Failure("Previous change is actionable at the first change")
        }
        let next = try await button("Next change", in: host)
        let nextFrame = next.accessibilityFrame()
        next.setAccessibilityFocused(true)
        if !next.isAccessibilityFocused(), let responder = next as? NSResponder { _ = window.makeFirstResponder(responder) }
        let _: Bool = try await until("actual native control focus on Next change") {
            guard let item = node("Next change", in: host, role: .button, enabled: true) else { return nil }
            if item.isAccessibilityFocused() { return true }
            return (item as? NSResponder).map { window.firstResponder === $0 } == true ? true : nil
        }

        // Keep the actual component in the samples, not the desktop, and timestamp every sampled bitmap.
        var frames: [(Double, CGImage)] = []
        @MainActor func sample() throws {
            guard frames.count < 120, let image = try bitmap(host).cgImage else { throw Failure("Frame budget or bitmap unavailable") }
            let w = 640, h = w * image.height / image.width
            guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
                throw Failure("Could not allocate a component frame")
            }
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(w), height: CGFloat(h)))
            guard let frame = ctx.makeImage() else { throw Failure("Could not sample a component frame") }
            frames.append((ProcessInfo.processInfo.systemUptime, frame))
        }
        try sample()
        let recording = Task { @MainActor in
            while !Task.isCancelled {
                try await Task.sleep(for: .milliseconds(120))
                if !Task.isCancelled { try sample() }
            }
        }
        defer { recording.cancel() }
        try await Task.sleep(for: .milliseconds(300)) // A readable lead-in for the recording, not a test wait.
        try await press("Next change", in: host)
        _ = try await visible(host, "cobalt harbor", excluding: ["sunrise meadow", "cedar trail"])
        let previous = try await button("Previous change", in: host)
        let previousFrame = previous.accessibilityFrame()
        let labels = [
            "Change 2 of 3, old start line 80, new start line 82, @@ -80,48 +82,48 @@ Cobalt Harbor",
            "Deleted, old line 80: Cobalt Harbor before", "Added, new line 82: Cobalt Harbor after",
            "Unchanged, old line 81, new line 83: Keep this context",
        ]
        let viewport = window.convertToScreen(host.convert(host.visibleRect, to: nil))
        for label in labels {
            let _: Bool = try await until("onscreen AX element: \(label)") {
                guard let element = node(label, in: host), viewport.intersects(element.accessibilityFrame()) else { return nil }
                return true
            }
        }
        try sample()
        try await press("Next change", in: host)
        _ = try await visible(host, "cedar trail", excluding: ["cobalt harbor", "sunrise meadow"])
        try await checkBoundary("Next change", enabledFrame: nextFrame, opposite: "Previous change", in: host,
                                window: window, marker: "cedar trail", counter: "change 3 of 3", excluding: ["cobalt harbor", "sunrise meadow"])
        try sample()
        try await press("Previous change", in: host)
        _ = try await visible(host, "cobalt harbor", excluding: ["cedar trail", "sunrise meadow"])
        try sample()
        let stopTime = ProcessInfo.processInfo.systemUptime
        recording.cancel()
        do { try await recording.value } catch is CancellationError {}

        try await press("Previous change", in: host)
        _ = try await visible(host, "sunrise meadow", excluding: ["cobalt harbor", "cedar trail"])
        try await checkBoundary("Previous change", enabledFrame: previousFrame, opposite: "Next change", in: host,
                                window: window, marker: "sunrise meadow", counter: "change 1 of 3", excluding: ["cobalt harbor", "cedar trail"])
        try await press("Next change", in: host)
        _ = try await visible(host, "cobalt harbor", excluding: ["sunrise meadow", "cedar trail"])
        try await press("Refresh", in: host)
        _ = try await visible(host, "fresh morning", excluding: ["cobalt harbor", "sunrise meadow"])
        guard node("Previous change", in: host, role: .button, enabled: true) == nil else {
            throw Failure("Refreshed review resumed in the middle of the file")
        }
        guard store.refreshes == 2 else { throw Failure("Expected one explicit same-path refresh") }
        for (label, marker) in [("Repository: West", "copper valley"), ("Repository: East", "indigo lake"),
                                ("Thread folder", "fresh morning")] {
            try await selectFile("alpha.swift, \(label)", in: host, window: window)
            let others = ["copper valley", "indigo lake", "fresh morning"].filter { $0 != marker }
            _ = try await visible(host, marker, excluding: others)
        }
        try await press("Next change", in: host)
        let scoped = try await visible(host, "cobalt harbor", excluding: ["fresh morning", "indigo lake", "copper valley"],
                                       also: ["thread folder", "west", "east"])
        try writePNG(scoped, to: args[2])
        try writeGIF(frames, endedAt: stopTime, to: args[3])
        passed = true
        print("Verified actual native button focus/press, viewport, and spoken AX labels. VoiceOver cursor/speech was not tested.")
    }

    static func writeGIF(_ frames: [(Double, CGImage)], endedAt: Double, to path: String) throws {
        guard frames.count >= 5, !FileManager.default.fileExists(atPath: path),
              let gif = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL,
                                                      UTType.gif.identifier as CFString, frames.count, nil) else {
            throw Failure("Fresh GIF destination or enough real frames unavailable")
        }
        for (i, frame) in frames.enumerated() {
            let end = i + 1 < frames.count ? frames[i + 1].0 : endedAt
            let properties = [kCGImagePropertyGIFDictionary as String:
                                [kCGImagePropertyGIFDelayTime as String: max(0.02, end - frame.0)]]
            CGImageDestinationAddImage(gif, frame.1, properties as CFDictionary)
        }
        guard CGImageDestinationFinalize(gif),
              let decoded = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
              CGImageSourceGetCount(decoded) == frames.count else { throw Failure("Could not verify the complete timing clip") }
    }
}
