import AppKit
import Observation
import SwiftUI
import Vision

// Compile the actual palette view against data that cannot connect, open URLs, or read Keychain.
struct FfiThreadRow {
    let id: String
    let title: String
    let branch: String?
    let archived = false
    let isLiveRun = false
}
struct FixtureSidebar { let threads: [FfiThreadRow] }
struct FixtureThread { let threadId, title, interactionMode: String }
struct FixtureProfile { let environmentId = "fixture" }
enum ControlCenterTab { case quota, dispatch }

@Observable @MainActor final class ClientStore {
    let connectionGeneration = UUID()
    let sidebar = FixtureSidebar(threads: [
        FfiThreadRow(id: "alpha", title: "Fixture Alpha", branch: "example/alpha"),
        FfiThreadRow(id: "bravo", title: "Fixture Bravo", branch: "example/bravo"),
    ])
    let activeThread: FixtureThread? = nil
    let activeProfile: FixtureProfile? = FixtureProfile()
    var selectedThreadId: String?
    var actionableSelectedThreadId: String? { selectedThreadId }
    var isSwitchingPrimaryThread: Bool { false }
    var opened: [String] = []
    var showNewThreadSheet = false
    var showDiffInspector = false
    func openDiffInspector() { preconditionFailure("Unexpected command") }
    func selectThread(_ id: String) { selectedThreadId = id; opened.append(id) }
    func openControlCenter(_ tab: ControlCenterTab) { preconditionFailure("Unexpected command") }
    func openReleases() { preconditionFailure("Unexpected command") }
    func reconnectNow() { preconditionFailure("Unexpected command") }
    func openSelectedThreadInBrowser() { preconditionFailure("Unexpected command") }
    func setActiveThreadInteractionMode(_ mode: String) { preconditionFailure("Unexpected command") }
}

private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

@main @MainActor
private enum PaletteSnapshot {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        Task { @MainActor in
            do { try await run(); exit(0) }
            catch {
                FileHandle.standardError.write(Data("Palette fixture: \(error)\n".utf8))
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

    static func field(in view: NSView) -> NSTextField? {
        if let input = view as? NSTextField, input.isEditable, !input.isHiddenOrHasHiddenAncestor {
            return input
        }
        for child in view.subviews { if let input = field(in: child) { return input } }
        return nil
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

    static func hasFixtureTitles(_ image: CGImage) throws -> Bool {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        do { try VNImageRequestHandler(cgImage: image).perform([request]) }
        catch { throw Failure("Vision OCR is unavailable: \(error.localizedDescription)") }
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string.lowercased() }
            .joined(separator: " ")
        return text.contains("fixture alpha") && text.contains("fixture bravo") && !text.contains("new thread")
    }

    // Ignore the search field/caret. A successful command alone does not prove the highlight rendered.
    static func listPixels(_ image: CGImage) throws -> [UInt8] {
        let top = image.height / 4
        guard let crop = image.cropping(to: CGRect(x: 0, y: top, width: image.width, height: image.height - top)) else {
            throw Failure("Cannot crop fixture result list")
        }
        var pixels = [UInt8](repeating: 0, count: 160 * 90)
        try pixels.withUnsafeMutableBytes { bytes in
            guard let ctx = CGContext(data: bytes.baseAddress, width: 160, height: 90, bitsPerComponent: 8,
                                      bytesPerRow: 160, space: CGColorSpaceCreateDeviceGray(),
                                      bitmapInfo: CGImageAlphaInfo.none.rawValue) else {
                throw Failure("Cannot inspect the fixture bitmap")
            }
            ctx.draw(crop, in: CGRect(x: 0, y: 0, width: 160, height: 90))
        }
        return pixels
    }

    static func run() async throws {
        guard CommandLine.arguments.count == 3, ["before", "after"].contains(CommandLine.arguments[1]) else {
            throw Failure("Expected before|after and a new PNG destination")
        }
        guard NSScreen.main != nil else { throw Failure("No WindowServer display is available for the fixture") }
        let after = CommandLine.arguments[1] == "after"
        let store = ClientStore()
        let host = NSHostingView(rootView: CommandPaletteView().environment(store)
            .environment(\.locale, Locale(identifier: "en_US")).background(Color(nsColor: .windowBackgroundColor)))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 420),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .aqua)
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        defer { window.close() }
        let search = try await until("search field") { field(in: host) }
        guard window.makeFirstResponder(search), let editor = search.currentEditor() as? NSTextView else {
            throw Failure("Could not focus the fixture's field editor")
        }
        editor.insertText("Fixture", replacementRange: NSRange(location: 0, length: (editor.string as NSString).length))
        var captured: NSBitmapImageRep = try await until("Vision OCR to identify both filtered synthetic thread titles") {
            let shot = try bitmap(host)
            guard let cg = shot.cgImage, try hasFixtureTitles(cg) else { return nil }
            return shot
        }
        if after {
            guard let initial = captured.cgImage else { throw Failure("Missing initial highlight image") }
            let previous = try listPixels(initial)
            func handle(_ selector: Selector) -> Bool {
                search.delegate?.control?(search, textView: editor, doCommandBy: selector) == true
            }
            guard handle(#selector(NSStandardKeyBindingResponding.moveDown(_:))) else {
                throw Failure("The real search field delegate did not handle Down")
            }
            captured = try await until("the native row highlight to render in the fixture result list") {
                let shot = try bitmap(host)
                guard let cg = shot.cgImage else { return nil }
                let changed = zip(previous, try listPixels(cg)).filter { abs(Int($0.0) - Int($0.1)) > 5 }.count
                guard changed >= 35, try hasFixtureTitles(cg) else { return nil }
                return shot
            }
            guard handle(#selector(NSStandardKeyBindingResponding.insertNewline(_:))),
                  store.opened == ["bravo"] else { throw Failure("Return did not activate only Fixture Bravo") }
        } else if !store.opened.isEmpty { throw Failure("Unexpected activation while filtering") }
        guard !store.showNewThreadSheet, !store.showDiffInspector else { throw Failure("Unexpected sheet command") }
        guard let png = captured.representation(using: .png, properties: [:]) else { throw Failure("PNG failed") }
        try png.write(to: URL(fileURLWithPath: CommandLine.arguments[2]), options: .withoutOverwriting)
        print("Captured only the real palette view with two synthetic thread records.")
    }
}
