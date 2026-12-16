import AppKit
import SwiftUI
import Vision

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

@MainActor protocol ComponentSnapshot {
    static func run() async throws
}

extension ComponentSnapshot {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        Task { @MainActor in
            do {
                guard NSScreen.main != nil else { throw Failure("No WindowServer display is available for the fixture") }
                try await run(); exit(0)
            } catch {
                FileHandle.standardError.write(Data("Native component fixture: \(error)\n".utf8))
                exit(1)
            }
        }
        app.run()
    }

    static func until<T>(_ label: String, _ attempt: () throws -> T?) async throws -> T {
        let deadline = ContinuousClock.now + .seconds(6)
        repeat {
            if let result = try attempt() { return result }
            try await Task.sleep(for: .milliseconds(60))
        } while ContinuousClock.now < deadline
        throw Failure("Timed out waiting for \(label); no evidence written")
    }

    static func bitmap(_ view: NSView) throws -> NSBitmapImageRep {
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
            throw Failure("The fixture view has no drawable backing")
        }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        return bitmap
    }

    static func recognizedText(_ image: CGImage) throws -> String {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        do { try VNImageRequestHandler(cgImage: image).perform([request]) }
        catch { throw Failure("Vision OCR is unavailable: \(error.localizedDescription)") }
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string.lowercased() }
            .joined(separator: " ")
    }

    static func host<V: View>(_ content: V, size: NSSize) -> (NSWindow, NSView) {
        let host = NSHostingView(rootView: content
            .environment(\.locale, Locale(identifier: "en_US")).background(Color(nsColor: .windowBackgroundColor)))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: size.width, height: size.height),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .aqua)
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        return (window, host)
    }

    static func writePNG(_ bitmap: NSBitmapImageRep, to path: String) throws {
        guard let png = bitmap.representation(using: .png, properties: [:]) else { throw Failure("PNG failed") }
        try png.write(to: URL(fileURLWithPath: path), options: .withoutOverwriting)
    }
}
