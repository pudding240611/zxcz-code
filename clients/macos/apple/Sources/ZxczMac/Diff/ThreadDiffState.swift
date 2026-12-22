import Foundation

struct DiffNoticeMetadata: Equatable, Sendable {
    let truncated: Bool
    let incomplete: Bool
    let fallbackPreviewTitle: String?

    static let none = DiffNoticeMetadata(truncated: false, incomplete: false, fallbackPreviewTitle: nil)

    var hasWarning: Bool {
        truncated || incomplete
    }

    var hasNotice: Bool {
        truncated || incomplete || fallbackPreviewTitle != nil
    }

    var badgeLabel: String? {
        if truncated && incomplete { return "Partial & Incomplete" }
        if incomplete { return "Incomplete" }
        if truncated { return "Truncated" }
        if fallbackPreviewTitle != nil { return "Read-only Preview" }
        return nil
    }

    var bannerMessage: String? {
        var parts: [String] = []
        if let title = fallbackPreviewTitle, !title.isEmpty {
            parts.append("Checkpoint diff is unavailable for this workspace; showing read-only \(title) preview.")
        }
        if incomplete && truncated {
            parts.append("This diff preview is incomplete and truncated — some files or hunks were omitted by the server.")
        } else if incomplete {
            parts.append("This diff preview is incomplete — some untracked or pending files may be omitted.")
        } else if truncated {
            parts.append("This diff was truncated because it exceeded the server size limit.")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    var emptyStateMessage: String? {
        if incomplete && truncated {
            return "The server returned an incomplete, truncated diff with no displayable hunks."
        }
        if incomplete {
            return "The diff preview is incomplete and did not include any file hunks yet."
        }
        if truncated {
            return "The diff exceeded the server truncation limit before any file hunks could be displayed."
        }
        return nil
    }
}

enum CheckpointDiffFallback {
    /// Returns true when a `getFullThreadDiff` error indicates checkpoint diffs are unsupported or unavailable
    /// (for example on an A+ remote workspace) rather than a transient connection or authentication failure.
    static func isEligible(errorMessage: String) -> Bool {
        let lower = errorMessage.lowercased()
        let transportOrAuthMarkers = [
            "not connected",
            "broken pipe",
            "connection reset",
            "connection closed",
            "connection timed out",
            "websocket",
            "liveness timeout",
            "rpc session closed",
            "auth error",
            "unauthorized",
            "cloudflare access",
            "http request failed",
            "error sending request for url",
        ]
        if transportOrAuthMarkers.contains(where: { lower.contains($0) }) {
            return false
        }
        let fallbackMarkers = [
            "orchestrationgetfullthreaddifferror",
            "vcsprocessexiterror",
            "diffcheck",
            "remote workspace",
            "remote-only",
            "checkpoint",
            "unsupported",
            "not available",
            "not found",
        ]
        return fallbackMarkers.contains(where: { lower.contains($0) })
    }
}

struct ThreadDiffState<Value> {
    private(set) var value: Value?
    private(set) var isLoading = false
    private var generation: UInt64 = 0

    init() {}

    mutating func reset() {
        value = nil
        isLoading = false
    }

    mutating func begin() -> UInt64 {
        generation &+= 1
        isLoading = true
        return generation
    }

    mutating func finish(_ id: UInt64, _ result: Result<Value?, Error>) -> String? {
        guard isLoading, generation == id else { return nil }
        isLoading = false
        switch result {
        case .success(let next):
            value = next
            return nil
        case .failure(let error):
            return error.localizedDescription
        }
    }
}
