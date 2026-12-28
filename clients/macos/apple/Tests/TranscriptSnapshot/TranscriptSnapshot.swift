import AppKit
import Foundation
import SwiftUI

@main @MainActor
private enum TranscriptSnapshot: ComponentSnapshot {
    static func run() async throws {
        guard CommandLine.arguments.count >= 2 else {
            throw Failure("Expected output PNG path argument")
        }
        let outputPath = CommandLine.arguments[1]
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("transcript-snapshot-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let core = try ZxczClientCore(cacheDbPath: tempDir.appendingPathComponent("cache.sqlite").path)

        let assistantMarkdown = """
        ## Incremental Diff Summary

        Updated `TranscriptTableView.swift` to update mounted rows in place.

        > Visible code scroll state and reading anchors stay preserved.

        ```swift
        func heightOfRow(_ row: Int) -> CGFloat {
            cache.height(for: row) ?? estimate(for: row)
        }
        ```
        """

        let rows: [FfiTranscriptRow] = [
            row(0, id: "snap-u", type: "user_message", text: "Audit transcript parity across all six native row types."),
            row(1, id: "snap-t", type: "reasoning", text: "Checking AppKit table cell styling against SwiftUI reference."),
            row(2, id: "snap-c", type: "command_execution", title: "cargo test --workspace", text: "test result: ok. 72 passed"),
            row(3, id: "snap-k", type: "checkpoint", title: "Turn 1"),
            row(4, id: "snap-a", type: "assistant_message", text: assistantMarkdown),
            row(5, id: "snap-e", type: "error", title: "Command exited with status 1", text: "error: sample diagnostic"),
        ]

        let view = TranscriptTableView(
            rows: rows,
            renderMarkdown: Self.makeMarkdownRenderer(core: core)
        )
        let (window, hostView) = host(view, size: NSSize(width: 860, height: 680))
        defer { window.close() }

        let expectedWords = ["audit transcript", "thought", "cargo test", "incremental diff", "command exited"]
        let image: NSBitmapImageRep = try await until("visible transcript rows") {
            let result = try bitmap(hostView)
            guard let cg = result.cgImage else { return nil }
            let text = try recognizedText(cg)
            return expectedWords.allSatisfy { text.contains($0) } ? result : nil
        }
        try writePNG(image, to: outputPath)
    }

    nonisolated private static func makeMarkdownRenderer(core: ZxczClientCore) -> @Sendable (String, String) -> [FfiRenderedBlock] {
        { [core] id, md in core.renderMarkdown(itemId: id, markdown: md) }
    }

    private static func row(
        _ pos: UInt64,
        id: String,
        type: String,
        title: String? = nil,
        text: String? = nil
    ) -> FfiTranscriptRow {
        let digest = computeTranscriptRowDigest(
            itemType: type,
            status: "completed",
            streaming: false,
            title: title,
            text: text,
            detail: nil
        )
        return FfiTranscriptRow(
            position: pos,
            itemId: id,
            itemType: type,
            ordinal: Int64(pos),
            runId: "run-snap",
            status: "completed",
            streaming: false,
            title: title,
            text: text,
            detail: nil,
            createdAt: "2026-12-17T00:00:00Z",
            updatedAt: "2026-12-17T00:00:00Z",
            contentDigest: digest
        )
    }
}
