import AppKit
import Quartz
import UniformTypeIdentifiers

/// Native macOS Quick Look preview controller for pending attachments and local preview files.
@MainActor
final class QuickLookPreviewController: NSObject, QLPreviewPanelDataSource, QLPreviewPanelDelegate {
    static let shared = QuickLookPreviewController()

    private var previewURLs: [URL] = []

    private static var tempDirectory: URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("zxcz-quicklook", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func previewAttachment(_ attachment: PendingImageAttachment) {
        let safeName = attachment.name
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
        let dest = Self.tempDirectory.appendingPathComponent("\(attachment.id)-\(safeName)")
        do {
            try attachment.data.write(to: dest, options: .atomic)
            previewFileURLs([dest])
        } catch {
            NSSound.beep()
        }
    }

    func previewFileURLs(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        previewURLs = urls
        guard let panel = QLPreviewPanel.shared() else { return }
        panel.dataSource = self
        panel.delegate = self
        if panel.isVisible {
            panel.reloadData()
        } else {
            panel.makeKeyAndOrderFront(nil)
            panel.reloadData()
        }
    }

    // MARK: - QLPreviewPanelDataSource

    nonisolated func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
        MainActor.assumeIsolated { previewURLs.count }
    }

    nonisolated func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
        let url: URL? = MainActor.assumeIsolated {
            guard index >= 0, index < previewURLs.count else { return nil }
            return previewURLs[index]
        }
        return url as NSURL?
    }
}

/// Native macOS Save / Share Markdown exporter for threads.
@MainActor
enum ThreadShareExporter {
    static func buildMarkdown(
        title: String?,
        branch: String?,
        rows: [FfiTranscriptRow]
    ) -> String {
        let entries = rows.map { row in
            ExportableTranscriptEntry(
                kind: row.itemType,
                title: row.title,
                text: row.text,
                detail: row.detail,
                timestamp: row.updatedAt.flatMap { SystemTimeFormatter.formatClock($0) }
            )
        }
        return ThreadMarkdownExporter.export(title: title, branch: branch, entries: entries)
    }

    static func saveMarkdownWithPanel(
        title: String?,
        branch: String?,
        rows: [FfiTranscriptRow]
    ) {
        let markdown = buildMarkdown(title: title, branch: branch, rows: rows)
        let panel = NSSavePanel()
        panel.title = "Export Thread as Markdown"
        panel.nameFieldStringValue = ThreadMarkdownExporter.suggestedFilename(title: title)
        panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText]
        panel.canCreateDirectories = true
        if panel.runModal() == .OK, let url = panel.url {
            try? markdown.write(to: url, atomically: true, encoding: .utf8)
        }
    }

    static func shareMarkdown(
        title: String?,
        branch: String?,
        rows: [FfiTranscriptRow],
        from anchorView: NSView? = nil
    ) {
        let markdown = buildMarkdown(title: title, branch: branch, rows: rows)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("zxcz-share", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let fileURL = dir.appendingPathComponent(ThreadMarkdownExporter.suggestedFilename(title: title))
        do {
            try markdown.write(to: fileURL, atomically: true, encoding: .utf8)
        } catch {
            return
        }
        let picker = NSSharingServicePicker(items: [fileURL])
        if let view = anchorView ?? NSApp.keyWindow?.contentView {
            let rect = NSRect(x: view.bounds.maxX - 80, y: view.bounds.maxY - 40, width: 1, height: 1)
            picker.show(relativeTo: rect, of: view, preferredEdge: .minY)
        }
    }
}
