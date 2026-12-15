import AppKit
import SwiftUI

@main @MainActor
private enum SessionPickerSnapshot: ComponentSnapshot {
    static func run() async throws {
        // Reproduce the two static segments from 00290a8 at their original width.
        let before = Picker("Visible session", selection: Binding.constant(WorkbenchSession.primary)) {
            Text("Session 1").tag(WorkbenchSession.primary)
            Text("Session 2").tag(WorkbenchSession.secondary)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(maxWidth: 260)
        .padding(10)
        .frame(maxWidth: .infinity)
        .background(.bar)

        let after = CompactSessionPicker(
            selection: .constant(.primary),
            primary: .init(status: .active, rawTitle: "Alpha"),
            secondary: .init(status: .attention, rawTitle: "Bravo")
        )
        try await capture(before, expecting: ["session 1", "session 2"], name: "before")
        try await capture(after, expecting: ["alpha", "bravo", "needs attention"], name: "after")
    }

    static func capture<V: View>(_ view: V, expecting words: [String], name: String) async throws {
        let (window, hostView) = host(view, size: NSSize(width: 590, height: 66))
        defer { window.close() }
        let image: NSBitmapImageRep = try await until("visible \(name) session labels") {
            let result = try bitmap(hostView)
            guard let cg = result.cgImage else { return nil }
            let text = try recognizedText(cg)
            return words.allSatisfy { text.contains($0) } ? result : nil
        }
        try writePNG(image, to: "\(CommandLine.arguments[1])/\(name).png")
    }
}
