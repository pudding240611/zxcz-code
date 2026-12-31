import Foundation
#if canImport(ImageIO)
import ImageIO
#endif
#if canImport(CoreGraphics)
import CoreGraphics
#endif

#if canImport(ImageIO) && canImport(CoreGraphics)
private func makeTestImageData(
    width: Int,
    height: Int,
    uti: String,
    colorSpace: CGColorSpace = CGColorSpaceCreateDeviceRGB(),
    properties: [CFString: Any]? = nil
) -> Data {
    let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.setFillColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let cgImage = ctx.makeImage()!
    let out = NSMutableData()
    let dest = CGImageDestinationCreateWithData(out, uti as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, cgImage, properties as CFDictionary?)
    precondition(CGImageDestinationFinalize(dest))
    return out as Data
}
#endif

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
    try Data(repeating: 0xAB, count: 128 * 1024).write(to: bigPng)
    precondition(PendingImageAttachment.fromFileURL(bigPng, maxBytes: 64 * 1024) == nil)

    // 4. Valid PNG loads asynchronously off the main thread and strips PNG text metadata.
    let validPng = tempDir.appendingPathComponent("截屏2026-12-30 上午10.05.23.png")
    #if canImport(ImageIO) && canImport(CoreGraphics)
    let sampleBytes = makeTestImageData(
        width: 4,
        height: 2,
        uti: "public.png",
        properties: [
            kCGImagePropertyPNGDictionary: [
                kCGImagePropertyPNGDescription: "Secret screenshot description",
                kCGImagePropertyPNGAuthor: "Alice",
                kCGImagePropertyPNGSoftware: "macOS Screencapture",
            ]
        ]
    )
    #else
    let sampleBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    #endif
    try sampleBytes.write(to: validPng)
    let loaded = await PendingImageAttachment.loadFromFileURLs([txtUrl, emptyPng, bigPng, validPng], maxBytes: 64 * 1024)
    precondition(loaded.count == 1)
    precondition(loaded[0].name == "截屏2026-12-30 上午10.05.23.png")
    precondition(loaded[0].mimeType == "image/png")
    #if canImport(ImageIO) && canImport(CoreGraphics)
    do {
        let src = CGImageSourceCreateWithData(loaded[0].data as CFData, nil)!
        let props = (CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]) ?? [:]
        let pngDict = props[kCGImagePropertyPNGDictionary] as? [CFString: Any]
        precondition(pngDict?[kCGImagePropertyPNGDescription] == nil, "PNG Description metadata must be stripped")
        precondition(pngDict?[kCGImagePropertyPNGAuthor] == nil, "PNG Author metadata must be stripped")
        precondition(pngDict?[kCGImagePropertyPNGSoftware] == nil, "PNG Software metadata must be stripped")
        precondition(!String(decoding: loaded[0].data, as: UTF8.self).contains("Secret screenshot"))
    }
    #endif

    // 4a. JPEG with EXIF, GPS, TIFF, IPTC, and Orientation=6 is stripped and rotated into pixel orientation.
    #if canImport(ImageIO) && canImport(CoreGraphics)
    do {
        let exifJpgUrl = tempDir.appendingPathComponent("IMG_4821.jpg")
        let jpegWithMeta = makeTestImageData(
            width: 8,
            height: 4,
            uti: "public.jpeg",
            properties: [
                kCGImagePropertyOrientation: 6,
                kCGImagePropertyExifDictionary: [
                    kCGImagePropertyExifUserComment: "Private EXIF note",
                    kCGImagePropertyExifDateTimeOriginal: "2026:12:30 10:05:23",
                ],
                kCGImagePropertyGPSDictionary: [
                    kCGImagePropertyGPSLatitude: 37.7749,
                    kCGImagePropertyGPSLatitudeRef: "N",
                    kCGImagePropertyGPSLongitude: 122.4194,
                    kCGImagePropertyGPSLongitudeRef: "W",
                ],
                kCGImagePropertyTIFFDictionary: [
                    kCGImagePropertyTIFFMake: "Apple",
                    kCGImagePropertyTIFFModel: "iPhone 17 Pro",
                    kCGImagePropertyTIFFArtist: "Alice",
                    kCGImagePropertyTIFFHostComputer: "Alice-MacBook-Pro",
                ],
                kCGImagePropertyIPTCDictionary: [
                    kCGImagePropertyIPTCCaptionAbstract: "Confidential caption",
                ],
            ]
        )
        try jpegWithMeta.write(to: exifJpgUrl)
        let imported = try PendingImageAttachment.importAnyFileURL(exifJpgUrl).get()
        precondition(imported.mimeType == "image/jpeg")
        let outSrc = CGImageSourceCreateWithData(imported.data as CFData, nil)!
        let outProps = (CGImageSourceCopyPropertiesAtIndex(outSrc, 0, nil) as? [CFString: Any]) ?? [:]
        precondition(outProps[kCGImagePropertyGPSDictionary] == nil, "GPS metadata must be stripped")
        precondition(outProps[kCGImagePropertyIPTCDictionary] == nil, "IPTC metadata must be stripped")
        let outExif = outProps[kCGImagePropertyExifDictionary] as? [CFString: Any]
        precondition(outExif?[kCGImagePropertyExifUserComment] == nil, "EXIF user comment must be stripped")
        precondition(outExif?[kCGImagePropertyExifDateTimeOriginal] == nil, "EXIF DateTimeOriginal must be stripped")
        let outTiff = outProps[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
        precondition(outTiff?[kCGImagePropertyTIFFMake] == nil, "TIFF Make must be stripped")
        precondition(outTiff?[kCGImagePropertyTIFFModel] == nil, "TIFF Model must be stripped")
        precondition(outTiff?[kCGImagePropertyTIFFArtist] == nil, "TIFF Artist must be stripped")
        precondition(outTiff?[kCGImagePropertyTIFFHostComputer] == nil, "TIFF HostComputer must be stripped")
        let outOrientation = (outProps[kCGImagePropertyOrientation] as? NSNumber)?.uint32Value
        precondition(outOrientation == nil || outOrientation == 1, "Orientation must be baked into pixels")
        let outImg = CGImageSourceCreateImageAtIndex(outSrc, 0, nil)!
        precondition(outImg.width == 4 && outImg.height == 8, "Orientation 6 (90 CW) must swap 8x4 to 4x8")
    }

    // 4a-1. HEIC, HEIF, and TIFF map to image MIME types (never bypassing sanitization as .file),
    // strip EXIF/GPS, and normalize Display P3 images into sRGB.
    precondition(PendingImageAttachment.mimeType(forExtension: "heic") == "image/heic")
    precondition(PendingImageAttachment.mimeType(forExtension: "HEIF") == "image/heif")
    precondition(PendingImageAttachment.mimeType(forExtension: "tiff") == "image/tiff")
    precondition(PendingImageAttachment.mimeType(forExtension: "tif") == "image/tiff")

    do {
        let p3 = CGColorSpace(name: CGColorSpace.displayP3) ?? CGColorSpaceCreateDeviceRGB()
        let tiffUrl = tempDir.appendingPathComponent("scan.tiff")
        let tiffWithMeta = makeTestImageData(
            width: 6,
            height: 4,
            uti: "public.tiff",
            colorSpace: p3,
            properties: [
                kCGImagePropertyGPSDictionary: [
                    kCGImagePropertyGPSLatitude: 37.7749,
                    kCGImagePropertyGPSLatitudeRef: "N",
                ],
                kCGImagePropertyTIFFDictionary: [
                    kCGImagePropertyTIFFMake: "Apple",
                    kCGImagePropertyTIFFHostComputer: "Secret-Mac",
                ],
            ]
        )
        try tiffWithMeta.write(to: tiffUrl)
        let importedTiff = try PendingImageAttachment.importAnyFileURL(tiffUrl).get()
        precondition(importedTiff.kind == .image, "TIFF must import as .image, not .file")
        precondition(importedTiff.mimeType == "image/png" || importedTiff.mimeType == "image/jpeg")
        let tiffOutSrc = CGImageSourceCreateWithData(importedTiff.data as CFData, nil)!
        let tiffOutProps = (CGImageSourceCopyPropertiesAtIndex(tiffOutSrc, 0, nil) as? [CFString: Any]) ?? [:]
        precondition(tiffOutProps[kCGImagePropertyGPSDictionary] == nil, "TIFF GPS must be stripped")
        let tiffOutImg = CGImageSourceCreateImageAtIndex(tiffOutSrc, 0, nil)!
        precondition(tiffOutImg.colorSpace?.name != CGColorSpace.displayP3, "Display P3 ICC must be normalized to sRGB")

        // Synthesize a HEIC when the host ImageIO supports public.heic encoding (macOS 15+).
        let heicProbe = NSMutableData()
        if CGImageDestinationCreateWithData(heicProbe, "public.heic" as CFString, 1, nil) != nil {
            let heicUrl = tempDir.appendingPathComponent("IMG_9999.HEIC")
            let heicWithMeta = makeTestImageData(
                width: 8,
                height: 6,
                uti: "public.heic",
                colorSpace: p3,
                properties: [
                    kCGImagePropertyGPSDictionary: [
                        kCGImagePropertyGPSLatitude: 35.6762,
                        kCGImagePropertyGPSLatitudeRef: "N",
                    ],
                    kCGImagePropertyExifDictionary: [
                        kCGImagePropertyExifUserComment: "HEIC private GPS",
                    ],
                ]
            )
            try heicWithMeta.write(to: heicUrl)
            let importedHeic = try PendingImageAttachment.importAnyFileURL(heicUrl).get()
            precondition(importedHeic.kind == .image, "HEIC must import as .image, not .file")
            precondition(importedHeic.mimeType == "image/jpeg", "HEIC must re-encode to JPEG")
            let heicOutSrc = CGImageSourceCreateWithData(importedHeic.data as CFData, nil)!
            let heicOutProps = (CGImageSourceCopyPropertiesAtIndex(heicOutSrc, 0, nil) as? [CFString: Any]) ?? [:]
            precondition(heicOutProps[kCGImagePropertyGPSDictionary] == nil, "HEIC GPS must be stripped")
            let heicOutImg = CGImageSourceCreateImageAtIndex(heicOutSrc, 0, nil)!
            precondition(heicOutImg.colorSpace?.name != CGColorSpace.displayP3, "HEIC Display P3 must be normalized to sRGB")
        }
    }
    #endif

    // 4a-2. Neutral upload filenames strip local/non-ASCII names and keep only safe lowercase extensions.
    precondition(
        PendingImageAttachment.neutralUploadFileName(
            kind: .image,
            mimeType: "image/png",
            originalName: "截屏2026-12-30 上午10.05.23.png",
            index: 1
        ) == "image-01.png"
    )
    precondition(
        PendingImageAttachment.neutralUploadFileName(
            kind: .image,
            mimeType: "image/jpeg",
            originalName: "IMG_4821.JPEG",
            index: 2
        ) == "image-02.jpg"
    )
    precondition(
        PendingImageAttachment.neutralUploadFileName(
            kind: .file,
            mimeType: "application/pdf",
            originalName: "个人简历 (最终版).PDF",
            index: 1
        ) == "file-01.pdf"
    )
    precondition(
        PendingImageAttachment.neutralUploadFileName(
            kind: .file,
            mimeType: "application/octet-stream",
            originalName: "secret_notes",
            index: 2
        ) == "file-02"
    )
    precondition(
        PendingImageAttachment.neutralUploadFileName(
            kind: .file,
            mimeType: "application/octet-stream",
            originalName: "weird.中文",
            index: 3
        ) == "file-03"
    )

    // 4b. Structured import reports partial and single failures instead of silently dropping files.
    let partial = await PendingImageAttachment.importFileURLs([txtUrl, emptyPng, bigPng, validPng], maxBytes: 64 * 1024)
    precondition(partial.attachments.count == 1 && partial.attachments[0].name == "截屏2026-12-30 上午10.05.23.png")
    precondition(partial.failures.map(\.name) == ["notes.txt", "empty.png", "huge.png"])
    precondition(partial.errorSummary?.contains("3 files") == true)
    let singleOversized = await PendingImageAttachment.importFileURLs([bigPng], maxBytes: 64 * 1024)
    precondition(singleOversized.attachments.isEmpty && singleOversized.failures.count == 1)
    precondition(singleOversized.errorSummary?.contains("huge.png") == true)

    // 4c. Off-main upload encoding produces valid JSON with neutralized names, unescaped data URLs, and extracts persisted attachments.
    let encodedJson = try PendingImageAttachment.encodePersistAttachmentsRequestJson(
        threadId: "t1", messageId: "msg:1", images: loaded
    )
    precondition(encodedJson.contains("\"threadId\":\"t1\"") && encodedJson.contains("data:image/png;base64,"))
    precondition(encodedJson.contains("\"name\":\"image-01.png\""), "Uploaded image name must be neutralized")
    precondition(!encodedJson.contains("截屏"), "Local screenshot filename must not leak into upload payload")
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
