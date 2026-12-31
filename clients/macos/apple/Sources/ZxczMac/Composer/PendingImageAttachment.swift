import Foundation
#if canImport(AppKit)
import AppKit
#endif
#if canImport(ImageIO)
import ImageIO
#endif
#if canImport(CoreGraphics)
import CoreGraphics
#endif

struct AttachmentImportFailure: Error, Equatable, Sendable {
    let name: String
    let reason: String
}

struct AttachmentImportResult: Equatable, Sendable {
    let attachments: [PendingImageAttachment]
    let failures: [AttachmentImportFailure]

    var errorSummary: String? {
        guard !failures.isEmpty else { return nil }
        if failures.count == 1, let only = failures.first {
            return "Could not attach \(only.name): \(only.reason)."
        }
        let names = failures.prefix(3).map(\.name).joined(separator: ", ")
        let extra = failures.count > 3 ? " and \(failures.count - 3) more" : ""
        return "Could not attach \(failures.count) files (\(names)\(extra)): \(failures[0].reason)."
    }
}

struct PendingImageAttachment: Identifiable, Equatable, Sendable {
    enum Kind: String, Equatable, Sendable {
        case image
        case file
    }

    static let maxBytes = 10 * 1024 * 1024
    static let maxFileBytes = 50 * 1024 * 1024
    static let imageCompressionThresholdBytes = 4 * 1024 * 1024

    let id: String
    let name: String
    let mimeType: String
    let data: Data
    let kind: Kind

    init(
        id: String,
        name: String,
        mimeType: String,
        data: Data,
        kind: Kind = .image
    ) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.data = data
        self.kind = kind
    }

    var isImage: Bool { kind == .image }

    var sizeBytes: Int { data.count }

    var dataUrl: String {
        "data:\(mimeType);base64,\(data.base64EncodedString())"
    }

    var formattedSize: String {
        ByteCountFormatter.string(fromByteCount: Int64(sizeBytes), countStyle: .file)
    }

    static func mimeType(forExtension ext: String) -> String? {
        switch ext.lowercased() {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "heic": return "image/heic"
        case "heif": return "image/heif"
        case "tif", "tiff": return "image/tiff"
        default: return nil
        }
    }

    static func inferredMimeType(forExtension ext: String) -> String {
        if let imageMime = mimeType(forExtension: ext) {
            return imageMime
        }
        switch ext.lowercased() {
        case "pdf": return "application/pdf"
        case "json": return "application/json"
        case "md", "markdown": return "text/markdown"
        case "txt", "log", "env", "ini", "toml", "yaml", "yml": return "text/plain"
        case "csv": return "text/csv"
        case "html", "htm": return "text/html"
        case "css": return "text/css"
        case "js", "mjs", "cjs": return "text/javascript"
        case "ts", "tsx", "jsx", "swift", "rs", "py", "go", "java", "kt", "c", "h", "cpp", "hpp", "sh", "zsh", "sql":
            return "text/plain"
        case "xml", "svg": return "application/xml"
        case "zip": return "application/zip"
        case "gz", "tgz": return "application/gzip"
        default: return "application/octet-stream"
        }
    }

    static func isSupportedImageURL(_ url: URL) -> Bool {
        url.isFileURL && mimeType(forExtension: url.pathExtension) != nil
    }

    /// Generates a neutral upload filename (e.g. `image-01.png`, `file-01.pdf`) so local names never leave the device.
    static func neutralUploadFileName(
        kind: Kind,
        mimeType: String,
        originalName: String,
        index: Int
    ) -> String {
        let ordinal = String(format: "%02d", max(1, index))
        switch kind {
        case .image:
            let ext = imageExtension(forMimeType: mimeType)
                ?? safeLowercaseAsciiExtension(from: originalName)
                ?? "png"
            return "image-\(ordinal).\(ext)"
        case .file:
            if let ext = safeLowercaseAsciiExtension(from: originalName) {
                return "file-\(ordinal).\(ext)"
            }
            return "file-\(ordinal)"
        }
    }

    private static func imageExtension(forMimeType mimeType: String) -> String? {
        let base = mimeType.split(separator: ";", maxSplits: 1).first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        switch base {
        case "image/png": return "png"
        case "image/jpeg", "image/jpg": return "jpg"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        default: return nil
        }
    }

    private static func safeLowercaseAsciiExtension(from name: String) -> String? {
        let ext = (name as NSString).pathExtension.lowercased()
        guard !ext.isEmpty, ext.count <= 10 else { return nil }
        guard ext.unicodeScalars.allSatisfy({ scalar in
            (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || (scalar.value >= 0x30 && scalar.value <= 0x39)
        }) else {
            return nil
        }
        return ext
    }

    #if canImport(ImageIO) && canImport(CoreGraphics)
    private static let maxSanitizedPixelEdge = 8192

    /// Re-exports image bytes through CGImageSourceCreateThumbnailAtIndex(withTransform) -> sRGB CGContext -> CGImageDestination
    /// to strip all EXIF/GPS/TIFF/IPTC/XMP/ICC/HDRGainMap auxiliary data and bake orientation without using
    /// CGImageDestinationCopyImageSource (avoiding Apple FB13285956 crashes).
    static func sanitizeImageData(
        _ data: Data,
        mimeType: String,
        maxBytes: Int = PendingImageAttachment.maxBytes
    ) -> (data: Data, mimeType: String)? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return nil
        }
        let frameCount = CGImageSourceGetCount(source)
        guard frameCount > 0 else { return nil }

        let normalizedMime = mimeType.split(separator: ";", maxSplits: 1).first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? "image/png"

        if normalizedMime == "image/gif", frameCount > 1 {
            guard let sanitizedGif = reexportAnimatedGif(source: source, frameCount: frameCount) else {
                return nil
            }
            return (sanitizedGif, "image/gif")
        }

        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let pixelWidth = (props?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        let pixelHeight = (props?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        let maxSourceEdge = max(pixelWidth, pixelHeight)

        var thumbnailOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if maxSourceEdge > 0 {
            thumbnailOptions[kCGImageSourceThumbnailMaxPixelSize] = min(maxSourceEdge, maxSanitizedPixelEdge)
        }
        guard let decoded = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary) else {
            return nil
        }

        let isHeif = normalizedMime == "image/heic" || normalizedMime == "image/heif"
        let isJpeg = normalizedMime == "image/jpeg" || normalizedMime == "image/jpg" || isHeif

        guard let srgbImage = redrawIntoSRGB(decoded, opaqueWhiteMatte: isJpeg) else {
            return nil
        }

        let shouldCompress = data.count > imageCompressionThresholdBytes
        if isJpeg {
            let qualities: [Double] = shouldCompress ? [0.82, 0.68, 0.52] : [0.90, 0.78, 0.64]
            var fallback: Data?
            for quality in qualities {
                if let encoded = encodeCGImage(srgbImage, uti: "public.jpeg", quality: quality) {
                    if encoded.count <= maxBytes {
                        return (encoded, "image/jpeg")
                    }
                    fallback = encoded
                }
            }
            return fallback.map { ($0, "image/jpeg") }
        }

        if normalizedMime == "image/gif" {
            guard let encoded = encodeCGImage(srgbImage, uti: "com.compuserve.gif", quality: nil) else {
                return nil
            }
            return (encoded, "image/gif")
        }

        if normalizedMime == "image/webp" {
            if let encoded = encodeCGImage(srgbImage, uti: "org.webmproject.webp", quality: 0.90),
               encoded.count <= maxBytes {
                return (encoded, "image/webp")
            }
            // Fall through to clean PNG/JPEG export when WebP encoding is unavailable on this host.
        }

        if let png = encodeCGImage(srgbImage, uti: "public.png", quality: nil) {
            if png.count <= imageCompressionThresholdBytes {
                return (png, "image/png")
            }
            let opaqueForJpeg = redrawIntoSRGB(decoded, opaqueWhiteMatte: true) ?? srgbImage
            for quality in [0.82, 0.68, 0.52] {
                if let jpeg = encodeCGImage(opaqueForJpeg, uti: "public.jpeg", quality: quality),
                   jpeg.count < png.count && jpeg.count <= maxBytes {
                    return (jpeg, "image/jpeg")
                }
            }
            return (png, "image/png")
        }
        return nil
    }

    private static func reexportAnimatedGif(source: CGImageSource, frameCount: Int) -> Data? {
        let outData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            outData,
            "com.compuserve.gif" as CFString,
            frameCount,
            nil
        ) else {
            return nil
        }
        if let containerProps = CGImageSourceCopyProperties(source, nil) as? [CFString: Any],
           let gifDict = containerProps[kCGImagePropertyGIFDictionary] as? [CFString: Any],
           let loopCount = gifDict[kCGImagePropertyGIFLoopCount] {
            let safeContainer: [CFString: Any] = [
                kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: loopCount]
            ]
            CGImageDestinationSetProperties(dest, safeContainer as CFDictionary)
        }
        for idx in 0..<frameCount {
            guard let frame = CGImageSourceCreateImageAtIndex(source, idx, nil),
                  let srgbFrame = redrawIntoSRGB(frame, opaqueWhiteMatte: false) else {
                return nil
            }
            var safeGif: [CFString: Any] = [:]
            if let frameProps = CGImageSourceCopyPropertiesAtIndex(source, idx, nil) as? [CFString: Any],
               let gifDict = frameProps[kCGImagePropertyGIFDictionary] as? [CFString: Any] {
                if let delay = gifDict[kCGImagePropertyGIFUnclampedDelayTime] {
                    safeGif[kCGImagePropertyGIFUnclampedDelayTime] = delay
                }
                if let delay = gifDict[kCGImagePropertyGIFDelayTime] {
                    safeGif[kCGImagePropertyGIFDelayTime] = delay
                }
            }
            let props: CFDictionary? = safeGif.isEmpty
                ? nil
                : ([kCGImagePropertyGIFDictionary: safeGif] as CFDictionary)
            CGImageDestinationAddImage(dest, srgbFrame, props)
        }
        guard CGImageDestinationFinalize(dest), outData.length > 0 else {
            return nil
        }
        return outData as Data
    }

    private static func encodeCGImage(_ image: CGImage, uti: String, quality: Double?) -> Data? {
        let outData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(outData, uti as CFString, 1, nil) else {
            return nil
        }
        let options: CFDictionary? = quality.map {
            [kCGImageDestinationLossyCompressionQuality: $0] as CFDictionary
        }
        CGImageDestinationAddImage(dest, image, options)
        guard CGImageDestinationFinalize(dest), outData.length > 0 else {
            return nil
        }
        return outData as Data
    }

    /// Redraws decoded pixels into a clean 8-bit sRGB bitmap context, stripping wide-gamut/monitor ICC profiles
    /// and ensuring no source metadata or auxiliary gain maps can survive.
    private static func redrawIntoSRGB(_ image: CGImage, opaqueWhiteMatte: Bool) -> CGImage? {
        let width = image.width
        let height = image.height
        guard width > 0, height > 0 else { return nil }
        guard let srgb = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let alphaInfo: CGImageAlphaInfo = opaqueWhiteMatte ? .noneSkipLast : .premultipliedLast
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: srgb,
            bitmapInfo: alphaInfo.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .high
        let rect = CGRect(x: 0, y: 0, width: width, height: height)
        if opaqueWhiteMatte {
            ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
            ctx.fill(rect)
        }
        ctx.draw(image, in: rect)
        return ctx.makeImage()
    }
    #endif

    private struct PersistAttachmentsRequest: Encodable {
        struct Item: Encodable {
            let id: String
            let type: String
            let name: String
            let mimeType: String
            let sizeBytes: Int
            let dataUrl: String
        }
        let threadId: String
        let messageId: String
        let attachments: [Item]
    }

    static func encodePersistAttachmentsRequestJson(
        threadId: String,
        messageId: String,
        images: [PendingImageAttachment]
    ) throws -> String {
        let items: [PersistAttachmentsRequest.Item] = images.enumerated().map { idx, img in
            var finalData = img.data
            var finalMime = img.mimeType
            #if canImport(ImageIO) && canImport(CoreGraphics)
            if let sanitized = sanitizeImageData(img.data, mimeType: img.mimeType, maxBytes: PendingImageAttachment.maxBytes) {
                finalData = sanitized.data
                finalMime = sanitized.mimeType
            }
            #endif
            let neutralName = neutralUploadFileName(
                kind: .image,
                mimeType: finalMime,
                originalName: img.name,
                index: idx + 1
            )
            return .init(
                id: img.id,
                type: "image",
                name: neutralName,
                mimeType: finalMime,
                sizeBytes: finalData.count,
                dataUrl: "data:\(finalMime);base64,\(finalData.base64EncodedString())"
            )
        }
        let payload = PersistAttachmentsRequest(
            threadId: threadId,
            messageId: messageId,
            attachments: items
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let data = try encoder.encode(payload)
        return String(data: data, encoding: .utf8) ?? "{}"
    }

    enum UploadResponseError: LocalizedError, Equatable, Sendable {
        case invalidResponse
        case incompleteUpload(expected: Int, received: Int)

        var errorDescription: String? {
            switch self {
            case .invalidResponse:
                return "Image upload returned an invalid response from the server."
            case .incompleteUpload(let expected, let received):
                return "Image upload was incomplete (uploaded \(received) of \(expected) attachment\(expected == 1 ? "" : "s"))."
            }
        }
    }

    static func extractPersistedAttachmentsJson(
        from responseJson: String,
        expectedCount: Int = 1
    ) throws -> String {
        guard let data = responseJson.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = obj["attachments"] as? [[String: Any]] else {
            throw UploadResponseError.invalidResponse
        }
        if expectedCount > 0 && list.count != expectedCount {
            throw UploadResponseError.incompleteUpload(expected: expectedCount, received: list.count)
        }
        guard let encoded = try? JSONSerialization.data(withJSONObject: list, options: []),
              let json = String(data: encoded, encoding: .utf8) else {
            throw UploadResponseError.invalidResponse
        }
        return json
    }

    private static func limitLabel(for maxBytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(maxBytes), countStyle: .file)
    }

    /// Validates extension, regular-file metadata, and size before performing a bounded read.
    static func importFileURL(
        _ url: URL,
        maxBytes: Int = PendingImageAttachment.maxBytes
    ) -> Result<PendingImageAttachment, AttachmentImportFailure> {
        let name = url.lastPathComponent.isEmpty ? url.path : url.lastPathComponent
        guard url.isFileURL,
              let mime = mimeType(forExtension: url.pathExtension) else {
            return .failure(.init(name: name, reason: "unsupported image format (use PNG, JPEG, WebP, GIF, HEIC, HEIF, or TIFF)"))
        }
        if let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]) {
            if values.isRegularFile == false {
                return .failure(.init(name: name, reason: "not a regular file"))
            }
            if let fileSize = values.fileSize {
                if fileSize <= 0 {
                    return .failure(.init(name: name, reason: "file is empty"))
                }
                if fileSize > maxBytes {
                    return .failure(.init(name: name, reason: "exceeds the \(limitLabel(for: maxBytes)) limit"))
                }
            }
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return .failure(.init(name: name, reason: "file could not be read"))
        }
        defer { try? handle.close() }
        guard let data = (try? handle.read(upToCount: maxBytes + 1)) ?? nil else {
            return .failure(.init(name: name, reason: "file could not be read"))
        }
        if data.isEmpty {
            return .failure(.init(name: name, reason: "file is empty"))
        }
        if data.count > maxBytes {
            return .failure(.init(name: name, reason: "exceeds the \(limitLabel(for: maxBytes)) limit"))
        }
        var finalData = data
        var finalMime = mime
        #if canImport(ImageIO) && canImport(CoreGraphics)
        guard let sanitized = sanitizeImageData(data, mimeType: mime, maxBytes: maxBytes) else {
            return .failure(.init(name: name, reason: "could not be read as a valid image"))
        }
        finalData = sanitized.data
        finalMime = sanitized.mimeType
        #endif
        if finalData.count > maxBytes {
            return .failure(.init(name: name, reason: "exceeds the \(limitLabel(for: maxBytes)) limit"))
        }
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        return .success(PendingImageAttachment(
            id: "img_\(cleanId)",
            name: name,
            mimeType: finalMime,
            data: finalData
        ))
    }

    static func fromFileURL(_ url: URL, maxBytes: Int = PendingImageAttachment.maxBytes) -> PendingImageAttachment? {
        try? importFileURL(url, maxBytes: maxBytes).get()
    }

    static func importFileURLs(
        _ urls: [URL],
        maxBytes: Int = PendingImageAttachment.maxBytes
    ) async -> AttachmentImportResult {
        guard !urls.isEmpty else { return AttachmentImportResult(attachments: [], failures: []) }
        return await Task.detached(priority: .userInitiated) {
            var attachments: [PendingImageAttachment] = []
            var failures: [AttachmentImportFailure] = []
            for url in urls {
                switch importFileURL(url, maxBytes: maxBytes) {
                case .success(let attachment): attachments.append(attachment)
                case .failure(let failure): failures.append(failure)
                }
            }
            return AttachmentImportResult(attachments: attachments, failures: failures)
        }.value
    }

    /// Imports either a supported image (with optional compression when oversized) or any regular file up to `maxFileBytes`.
    static func importAnyFileURL(
        _ url: URL,
        maxImageBytes: Int = PendingImageAttachment.maxBytes,
        maxFileBytes: Int = PendingImageAttachment.maxFileBytes
    ) -> Result<PendingImageAttachment, AttachmentImportFailure> {
        let name = url.lastPathComponent.isEmpty ? url.path : url.lastPathComponent
        guard url.isFileURL else {
            return .failure(.init(name: name, reason: "not a local file URL"))
        }
        let isImg = mimeType(forExtension: url.pathExtension) != nil
        let limit = isImg ? maxImageBytes : maxFileBytes

        if let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]) {
            if values.isRegularFile == false {
                return .failure(.init(name: name, reason: "not a regular file"))
            }
            if let fileSize = values.fileSize {
                if fileSize <= 0 {
                    return .failure(.init(name: name, reason: "file is empty"))
                }
                // Allow oversized compressible images up to 2x limit so compression can attempt to fit them.
                let hardCap = isImg ? max(limit * 2, limit) : limit
                if fileSize > hardCap {
                    return .failure(.init(name: name, reason: "exceeds the \(limitLabel(for: limit)) limit"))
                }
            }
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return .failure(.init(name: name, reason: "file could not be read"))
        }
        defer { try? handle.close() }
        let readCap = isImg ? max(limit * 2, limit) : limit
        guard let rawData = (try? handle.read(upToCount: readCap + 1)) ?? nil else {
            return .failure(.init(name: name, reason: "file could not be read"))
        }
        if rawData.isEmpty {
            return .failure(.init(name: name, reason: "file is empty"))
        }
        if rawData.count > readCap {
            return .failure(.init(name: name, reason: "exceeds the \(limitLabel(for: limit)) limit"))
        }

        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        if isImg {
            var finalData = rawData
            var finalMime = mimeType(forExtension: url.pathExtension) ?? "image/png"
            #if canImport(ImageIO) && canImport(CoreGraphics)
            guard let sanitized = sanitizeImageData(finalData, mimeType: finalMime, maxBytes: limit) else {
                return .failure(.init(name: name, reason: "could not be read as a valid image"))
            }
            finalData = sanitized.data
            finalMime = sanitized.mimeType
            #endif
            guard finalData.count <= limit else {
                return .failure(.init(name: name, reason: "exceeds the \(limitLabel(for: limit)) limit"))
            }
            return .success(PendingImageAttachment(
                id: "img_\(cleanId)",
                name: name,
                mimeType: finalMime,
                data: finalData,
                kind: .image
            ))
        } else {
            let mime = inferredMimeType(forExtension: url.pathExtension)
            return .success(PendingImageAttachment(
                id: "file_\(cleanId)",
                name: name,
                mimeType: mime,
                data: rawData,
                kind: .file
            ))
        }
    }

    static func importAnyFileURLs(
        _ urls: [URL],
        maxImageBytes: Int = PendingImageAttachment.maxBytes,
        maxFileBytes: Int = PendingImageAttachment.maxFileBytes
    ) async -> AttachmentImportResult {
        guard !urls.isEmpty else { return AttachmentImportResult(attachments: [], failures: []) }
        return await Task.detached(priority: .userInitiated) {
            var attachments: [PendingImageAttachment] = []
            var failures: [AttachmentImportFailure] = []
            for url in urls {
                switch importAnyFileURL(url, maxImageBytes: maxImageBytes, maxFileBytes: maxFileBytes) {
                case .success(let attachment): attachments.append(attachment)
                case .failure(let failure): failures.append(failure)
                }
            }
            return AttachmentImportResult(attachments: attachments, failures: failures)
        }.value
    }

    static func loadFromFileURLs(
        _ urls: [URL],
        maxBytes: Int = PendingImageAttachment.maxBytes
    ) async -> [PendingImageAttachment] {
        await importFileURLs(urls, maxBytes: maxBytes).attachments
    }

    #if canImport(AppKit)
    static func fromPasteboardImage(_ image: NSImage, maxBytes: Int = PendingImageAttachment.maxBytes) -> PendingImageAttachment? {
        guard let tiff = image.tiffRepresentation else { return nil }
        return try? importTiffData(tiff, maxBytes: maxBytes).get()
    }

    static func importPasteboardTiff(
        _ tiffData: Data,
        maxBytes: Int = PendingImageAttachment.maxBytes
    ) async -> Result<PendingImageAttachment, AttachmentImportFailure> {
        await Task.detached(priority: .userInitiated) {
            importTiffData(tiffData, maxBytes: maxBytes)
        }.value
    }

    static func loadFromPasteboardTiff(_ tiffData: Data, maxBytes: Int = PendingImageAttachment.maxBytes) async -> PendingImageAttachment? {
        try? await importPasteboardTiff(tiffData, maxBytes: maxBytes).get()
    }

    private static func importTiffData(
        _ tiff: Data,
        maxBytes: Int
    ) -> Result<PendingImageAttachment, AttachmentImportFailure> {
        #if canImport(ImageIO) && canImport(CoreGraphics)
        guard let sanitized = sanitizeImageData(tiff, mimeType: "image/png", maxBytes: maxBytes),
              !sanitized.data.isEmpty else {
            return .failure(.init(name: "pasted image", reason: "could not be converted to PNG"))
        }
        guard sanitized.data.count <= maxBytes else {
            return .failure(.init(name: "pasted image", reason: "exceeds the \(limitLabel(for: maxBytes)) limit"))
        }
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let ext = imageExtension(forMimeType: sanitized.mimeType) ?? "png"
        return .success(PendingImageAttachment(
            id: "img_\(cleanId)",
            name: "image-01.\(ext)",
            mimeType: sanitized.mimeType,
            data: sanitized.data
        ))
        #else
        guard let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]),
              !png.isEmpty else {
            return .failure(.init(name: "pasted image", reason: "could not be converted to PNG"))
        }
        guard png.count <= maxBytes else {
            return .failure(.init(name: "pasted image", reason: "exceeds the \(limitLabel(for: maxBytes)) limit"))
        }
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        return .success(PendingImageAttachment(
            id: "img_\(cleanId)",
            name: "image-01.png",
            mimeType: "image/png",
            data: png
        ))
        #endif
    }
    #endif
}
