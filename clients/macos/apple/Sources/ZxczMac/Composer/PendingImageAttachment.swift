import Foundation
#if canImport(AppKit)
import AppKit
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
    static let maxBytes = 10 * 1024 * 1024

    let id: String
    let name: String
    let mimeType: String
    let data: Data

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
        default: return nil
        }
    }

    static func isSupportedImageURL(_ url: URL) -> Bool {
        url.isFileURL && mimeType(forExtension: url.pathExtension) != nil
    }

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
        let payload = PersistAttachmentsRequest(
            threadId: threadId,
            messageId: messageId,
            attachments: images.map {
                .init(
                    id: $0.id,
                    type: "image",
                    name: $0.name,
                    mimeType: $0.mimeType,
                    sizeBytes: $0.sizeBytes,
                    dataUrl: $0.dataUrl
                )
            }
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
            return .failure(.init(name: name, reason: "unsupported image format (use PNG, JPEG, WebP, or GIF)"))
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
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        return .success(PendingImageAttachment(
            id: "img_\(cleanId)",
            name: name,
            mimeType: mime,
            data: data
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
            name: "pasted-\(cleanId.prefix(6)).png",
            mimeType: "image/png",
            data: png
        ))
    }
    #endif
}
