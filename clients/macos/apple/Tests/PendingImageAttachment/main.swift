import Foundation

private func check() async throws {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("zxcz-mac-attachment-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    // 1. Disallowed extension is rejected before any read.
    let txtUrl = tempDir.appendingPathComponent("notes.txt")
    try Data("hello".utf8).write(to: txtUrl)
    precondition(!PendingImageAttachment.isSupportedImageURL(txtUrl))
    precondition(PendingImageAttachment.fromFileURL(txtUrl) == nil)

    // 2. Empty PNG is rejected.
    let emptyPng = tempDir.appendingPathComponent("empty.png")
    try Data().write(to: emptyPng)
    precondition(PendingImageAttachment.fromFileURL(emptyPng) == nil)

    // 3. Oversized file (> maxBytes) is rejected via metadata/bounded read.
    let bigPng = tempDir.appendingPathComponent("huge.png")
    try Data(repeating: 0xAB, count: 2048).write(to: bigPng)
    precondition(PendingImageAttachment.fromFileURL(bigPng, maxBytes: 1024) == nil)

    // 4. Valid PNG loads asynchronously off the main thread.
    let validPng = tempDir.appendingPathComponent("shot.png")
    let sampleBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    try sampleBytes.write(to: validPng)
    let loaded = await PendingImageAttachment.loadFromFileURLs([txtUrl, emptyPng, bigPng, validPng], maxBytes: 1024)
    precondition(loaded.count == 1)
    precondition(loaded[0].name == "shot.png")
    precondition(loaded[0].mimeType == "image/png")
    precondition(loaded[0].data == sampleBytes)

    // 4b. Structured import reports partial and single failures instead of silently dropping files.
    let partial = await PendingImageAttachment.importFileURLs([txtUrl, emptyPng, bigPng, validPng], maxBytes: 1024)
    precondition(partial.attachments.count == 1 && partial.attachments[0].name == "shot.png")
    precondition(partial.failures.map(\.name) == ["notes.txt", "empty.png", "huge.png"])
    precondition(partial.errorSummary?.contains("3 files") == true)
    let singleOversized = await PendingImageAttachment.importFileURLs([bigPng], maxBytes: 1024)
    precondition(singleOversized.attachments.isEmpty && singleOversized.failures.count == 1)
    precondition(singleOversized.errorSummary?.contains("huge.png") == true)

    // 4c. Off-main upload encoding produces valid JSON with unescaped data URLs and extracts persisted attachments.
    let encodedJson = try PendingImageAttachment.encodePersistAttachmentsRequestJson(
        threadId: "t1", messageId: "msg:1", images: loaded
    )
    precondition(encodedJson.contains("\"threadId\":\"t1\"") && encodedJson.contains("data:image/png;base64,"))
    let extracted = try PendingImageAttachment.extractPersistedAttachmentsJson(
        from: #"{"attachments":[{"id":"persisted-1","type":"image"}]}"#,
        expectedCount: 1
    )
    precondition(extracted.contains("persisted-1"))
    // Invalid, empty, or partial upload responses must throw rather than silently dispatching text without images.
    do {
        _ = try PendingImageAttachment.extractPersistedAttachmentsJson(from: "{}", expectedCount: 1)
        preconditionFailure("missing attachments array must throw")
    } catch let err as PendingImageAttachment.UploadResponseError {
        precondition(err == .invalidResponse)
    }
    do {
        _ = try PendingImageAttachment.extractPersistedAttachmentsJson(from: "not json", expectedCount: 1)
        preconditionFailure("malformed JSON must throw")
    } catch let err as PendingImageAttachment.UploadResponseError {
        precondition(err == .invalidResponse)
    }
    do {
        _ = try PendingImageAttachment.extractPersistedAttachmentsJson(
            from: #"{"attachments":[{"id":"persisted-1","type":"image"}]}"#,
            expectedCount: 2
        )
        preconditionFailure("partial attachment upload must throw")
    } catch let err as PendingImageAttachment.UploadResponseError {
        precondition(err == .incompleteUpload(expected: 2, received: 1))
    }
    do {
        _ = try PendingImageAttachment.extractPersistedAttachmentsJson(
            from: #"{"attachments":[]}"#,
            expectedCount: 1
        )
        preconditionFailure("empty persisted attachment list for non-empty upload must throw")
    } catch let err as PendingImageAttachment.UploadResponseError {
        precondition(err == .incompleteUpload(expected: 1, received: 0))
    }

    // 5. RunSpeedTracker updates incrementally without transcript scanning and resets on thread switch.
    var tracker = RunSpeedTracker()
    let t0 = Date(timeIntervalSince1970: 1_000)
    tracker.observe(threadId: "thread-1", activeRunId: "run-1", latestRunOutputChars: 0, now: t0)
    precondition(tracker.liveTps == nil)
    tracker.observe(threadId: "thread-1", activeRunId: "run-1", latestRunOutputChars: 380, now: t0.addingTimeInterval(2.0))
    precondition(tracker.liveTps != nil && abs(tracker.liveTps! - 50.0) < 0.01)
    tracker.observe(threadId: "thread-1", activeRunId: nil, latestRunOutputChars: 760, now: t0.addingTimeInterval(4.0))
    precondition(tracker.liveTps != nil && abs(tracker.liveTps! - 50.0) < 0.01)
    precondition(tracker.lastTurnDurationSec != nil && abs(tracker.lastTurnDurationSec! - 4.0) < 0.01)
    tracker.observe(threadId: "thread-2", activeRunId: nil, latestRunOutputChars: 0, now: t0.addingTimeInterval(5.0))
    precondition(tracker.liveTps == nil && tracker.lastTurnDurationSec == nil)

    print("Pending image attachment and incremental run speed tracker tests passed.")
}

try await check()
