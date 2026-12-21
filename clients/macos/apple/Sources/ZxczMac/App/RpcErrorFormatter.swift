import Foundation

/// Extracts human-readable messages from Effect / JSON RPC error payloads
/// (e.g. `protocol error: rpc call failed: [{"_tag":"Fail","error":{...}}]`)
/// so UI banners never dump raw JSON envelopes or internal thread/command IDs.
enum RpcErrorFormatter {
    static func friendlyMessage(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return raw }

        if let extracted = extractEffectRpcError(from: trimmed) {
            return sanitizeInternalIds(extracted)
        }
        return raw
    }

    private static func extractEffectRpcError(from raw: String) -> String? {
        // Locate embedded JSON array or object after prefixes such as
        // "protocol error: rpc call failed: ..."
        guard let jsonStart = raw.firstIndex(where: { $0 == "[" || $0 == "{" }) else {
            return nil
        }
        let slice = String(raw[jsonStart...])
        guard let data = slice.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data) else {
            return nil
        }

        if let arr = parsed as? [[String: Any]] {
            for item in arr {
                if let msg = extractFromFailureObject(item) {
                    return msg
                }
            }
        } else if let obj = parsed as? [String: Any] {
            if let msg = extractFromFailureObject(obj) {
                return msg
            }
        }
        return nil
    }

    private static func extractFromFailureObject(_ obj: [String: Any]) -> String? {
        let inner = (obj["error"] as? [String: Any]) ?? obj
        let cause = inner["cause"] as? [String: Any]

        let errorTag = (inner["_tag"] as? String) ?? (inner["name"] as? String) ?? ""
        let causeTag = (cause?["_tag"] as? String) ?? (cause?["name"] as? String) ?? ""

        if errorTag == "OrchestratorProviderSelectionBusyError"
            || causeTag == "OrchestratorProviderSelectionBusyError" {
            return "This thread has an active turn. Wait for it to finish before switching providers."
        }

        for candidate in [
            inner["detail"] as? String,
            inner["message"] as? String,
            cause?["detail"] as? String,
            cause?["message"] as? String,
            obj["message"] as? String,
        ] {
            if let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                return text
            }
        }
        return nil
    }

    private static func sanitizeInternalIds(_ text: String) -> String {
        // Replace verbose internal "Thread thread:project:<uuid>:<uuid>" with "This thread"
        let pattern = #"Thread\s+thread:[A-Za-z0-9:_-]+"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            return text
        }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.stringByReplacingMatches(in: text, range: range, withTemplate: "This thread")
    }
}
