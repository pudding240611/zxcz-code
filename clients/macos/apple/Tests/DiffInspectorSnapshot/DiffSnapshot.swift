import AppKit
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

@main @MainActor
private enum DiffSnapshot: ComponentSnapshot {
    static func visible(_ host: NSView, _ marker: String, excluding: [String]) async throws -> NSBitmapImageRep {
        try await until("visible \(marker) and offscreen \(excluding) in the real viewport") {
            let shot = try bitmap(host)
            guard let image = shot.cgImage else { return nil }
            let text = try recognizedText(image)
            return [marker, "thread diff", "truncated"].allSatisfy { text.contains($0) }
                && !excluding.contains(where: { text.contains($0) }) ? shot : nil
        }
    }

    // Only traverse the fixture's views and accessibility tree, never other processes.
    static func node(_ label: String, in host: NSView, role: NSAccessibility.Role? = nil) -> NSAccessibilityProtocol? {
        var stack: [Any] = [host], seen: Set<ObjectIdentifier> = []
        while let item = stack.popLast(), seen.count < 4096 {
            guard let node = item as? NSAccessibilityProtocol, seen.insert(ObjectIdentifier(node)).inserted else { continue }
            if (role == nil || node.accessibilityRole() == role),
               [node.accessibilityTitle(), node.accessibilityLabel(), node.accessibilityValue() as? String].contains(label) {
                return node
            }
            if let view = item as? NSView { stack.append(contentsOf: view.subviews) }
            stack.append(contentsOf: node.accessibilityChildren() ?? [])
        }
        return nil
    }

    static func button(_ label: String, enabled: Bool, in host: NSView) async throws -> NSAccessibilityProtocol {
        try await until("\(enabled ? "enabled" : "disabled") accessible \(label) button") {
            guard let item = node(label, in: host, role: .button), item.isAccessibilityEnabled() == enabled else { return nil }
            return item
        }
    }

    static func press(_ label: String, in host: NSView) async throws {
        guard try await button(label, enabled: true, in: host).accessibilityPerformPress() else {
            throw Failure("Could not press the real \(label) button")
        }
    }

    static func run() async throws {
        let args = CommandLine.arguments
        guard args.count >= 3, ["before", "after"].contains(args[1]) else { throw Failure("Expected phase and output paths") }
        let store = ClientStore()
        let (window, host) = Self.host(DiffInspectorView().environment(store), size: .init(width: 960, height: 640))
        defer { window.close() }
        let initial = try await visible(host, "sunrise meadow", excluding: ["cobalt harbor", "cedar trail"])
        guard store.refreshes == 1 else { throw Failure("Expected only the opening read") }
        if args[1] == "before" {
            guard args.count == 3, node("Next change", in: host, role: .button) == nil else {
                throw Failure("Expected a baseline inspector without change navigation")
            }
            try writePNG(initial, to: args[2])
            return
        }
        guard args.count == 4 else { throw Failure("Expected candidate PNG and GIF destinations") }
        _ = try await button("Previous change", enabled: false, in: host)
        let next = try await button("Next change", enabled: true, in: host)
        next.setAccessibilityFocused(true)
        let _: Bool = try await until("actual native control focus on Next change") {
            node("Next change", in: host, role: .button)?.isAccessibilityFocused() == true ? true : nil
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
        let middle = try await visible(host, "cobalt harbor", excluding: ["sunrise meadow", "cedar trail"])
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
        _ = try await button("Next change", enabled: false, in: host)
        try sample()
        try await press("Previous change", in: host)
        _ = try await visible(host, "cobalt harbor", excluding: ["cedar trail", "sunrise meadow"])
        try sample()
        let stopTime = ProcessInfo.processInfo.systemUptime
        recording.cancel()
        do { try await recording.value } catch is CancellationError {}

        try await press("Refresh", in: host)
        _ = try await visible(host, "fresh morning", excluding: ["cobalt harbor", "sunrise meadow"])
        _ = try await button("Previous change", enabled: false, in: host)
        guard store.refreshes == 2 else { throw Failure("Expected one explicit same-path refresh") }
        try writePNG(middle, to: args[2])
        try writeGIF(frames, endedAt: stopTime, to: args[3])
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
