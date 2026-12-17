import Foundation
#if canImport(AppKit)
import AppKit
#endif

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

    /// Validates extension, regular-file metadata, and size before performing a bounded read.
    static func fromFileURL(_ url: URL, maxBytes: Int = PendingImageAttachment.maxBytes) -> PendingImageAttachment? {
        guard url.isFileURL,
              let mime = mimeType(forExtension: url.pathExtension) else {
            return nil
        }
        if let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]) {
            if values.isRegularFile == false {
                return nil
            }
            if let fileSize = values.fileSize, fileSize <= 0 || fileSize > maxBytes {
                return nil
            }
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return nil
        }
        defer { try? handle.close() }
        guard let data = (try? handle.read(upToCount: maxBytes + 1)) ?? nil,
              !data.isEmpty,
              data.count <= maxBytes else {
            return nil
        }
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        return PendingImageAttachment(
            id: "img_\(cleanId)",
            name: url.lastPathComponent,
            mimeType: mime,
            data: data
        )
    }

    static func loadFromFileURLs(
        _ urls: [URL],
        maxBytes: Int = PendingImageAttachment.maxBytes
    ) async -> [PendingImageAttachment] {
        guard !urls.isEmpty else { return [] }
        return await Task.detached(priority: .userInitiated) {
            urls.compactMap { fromFileURL($0, maxBytes: maxBytes) }
        }.value
    }

    #if canImport(AppKit)
    static func fromPasteboardImage(_ image: NSImage, maxBytes: Int = PendingImageAttachment.maxBytes) -> PendingImageAttachment? {
        guard let tiff = image.tiffRepresentation else { return nil }
        return fromTiffData(tiff, maxBytes: maxBytes)
    }

    static func loadFromPasteboardTiff(_ tiffData: Data, maxBytes: Int = PendingImageAttachment.maxBytes) async -> PendingImageAttachment? {
        await Task.detached(priority: .userInitiated) {
            fromTiffData(tiffData, maxBytes: maxBytes)
        }.value
    }

    private static func fromTiffData(_ tiff: Data, maxBytes: Int) -> PendingImageAttachment? {
        guard let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]),
              !png.isEmpty,
              png.count <= maxBytes else {
            return nil
        }
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        return PendingImageAttachment(
            id: "img_\(cleanId)",
            name: "pasted-\(cleanId.prefix(6)).png",
            mimeType: "image/png",
            data: png
        )
    }
    #endif
}
