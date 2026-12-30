import Foundation

func check(_ condition: Bool, _ message: String) {
    if !condition {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

// 1. Thread drag-and-drop payload encoding/decoding.
do {
    let encoded = ThreadDragTransfer.encode(threadId: "thread-abc-123")
    check(encoded == "zxcz-thread:thread-abc-123", "Encoded thread drag payload")
    check(ThreadDragTransfer.decode(encoded) == "thread-abc-123", "Decoded thread ID")
    check(ThreadDragTransfer.decode("  zxcz-thread:t-9  \n") == "t-9", "Trimmed whitespace")
    check(ThreadDragTransfer.decode("zxcz-thread:") == nil, "Empty ID rejected")
    check(ThreadDragTransfer.decode("hello world") == nil, "Non-thread plain text ignored")
}

// 2. Arbitrary file attachment import (images + non-image files + size caps).
do {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("zxcz-dnd-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let pdfURL = dir.appendingPathComponent("report.pdf")
    try Data("%PDF-1.7 sample".utf8).write(to: pdfURL)
    let pdfResult = PendingImageAttachment.importAnyFileURL(pdfURL)
    if case .success(let file) = pdfResult {
        check(file.kind == .file && !file.isImage, "PDF should import as .file")
        check(file.mimeType == "application/pdf", "PDF mime inferred: \(file.mimeType)")
        check(file.name == "report.pdf", "Filename preserved")
    } else {
        check(false, "Expected PDF import to succeed: \(pdfResult)")
    }

    let logURL = dir.appendingPathComponent("server.log")
    try Data("ERROR: disk full\n".utf8).write(to: logURL)
    let logResult = PendingImageAttachment.importAnyFileURL(logURL)
    if case .success(let file) = logResult {
        check(file.kind == .file && file.mimeType == "text/plain", "Log file should import as text/plain")
    } else {
        check(false, "Expected log import to succeed")
    }

    let pngURL = dir.appendingPathComponent("shot.png")
    // Valid 1x1 transparent PNG so ImageIO sanitization accepts and re-exports it.
    let minimalPng = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=")!
    try minimalPng.write(to: pngURL)
    let pngResult = PendingImageAttachment.importAnyFileURL(pngURL)
    if case .success(let img) = pngResult {
        check(img.kind == .image && img.isImage && img.mimeType == "image/png", "PNG imports as .image")
    } else {
        check(false, "Expected PNG import to succeed")
    }

    let hugeResult = PendingImageAttachment.importAnyFileURL(logURL, maxImageBytes: 1024, maxFileBytes: 4)
    if case .failure(let failure) = hugeResult {
        check(failure.reason.contains("limit"), "Oversized file should report limit failure")
    } else {
        check(false, "Expected oversized file to fail")
    }
}

// 3. Markdown thread export & filename sanitization.
do {
    check(ThreadMarkdownExporter.suggestedFilename(title: "Fix / auth: bug") == "Fix - auth- bug.md", "Sanitized filename")
    check(ThreadMarkdownExporter.suggestedFilename(title: "   ") == "zxcz-thread.md", "Empty title fallback")

    let md = ThreadMarkdownExporter.export(
        title: "Refactor Diff View",
        branch: "feat/diff-split",
        entries: [
            .init(kind: "user", title: nil, text: "Add split view", detail: nil, timestamp: "10:00"),
            .init(kind: "reasoning", title: nil, text: "Check DiffInspectorView", detail: nil, timestamp: "10:01"),
            .init(kind: "assistant", title: nil, text: "Implemented split diff view.", detail: nil, timestamp: "10:02"),
        ]
    )
    check(md.contains("# Refactor Diff View"), "Title heading present")
    check(md.contains("> Branch: `feat/diff-split`"), "Branch metadata present")
    check(md.contains("## User (10:00)\n\nAdd split view"), "User section present")
    check(md.contains("<summary>Reasoning (10:01)</summary>"), "Reasoning collapsed in details")
    check(md.contains("## Assistant (10:02)\n\nImplemented split diff view."), "Assistant section present")
}

print("DragDropAndExport tests passed.")
