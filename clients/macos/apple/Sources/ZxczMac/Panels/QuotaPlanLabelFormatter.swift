import Foundation

/// Pure formatting helpers for quota plan badges and percentage clamping,
/// kept SwiftUI-free so they can be compiled and tested directly with `swiftc`.
enum QuotaPlanLabelFormatter {
    static func remainingPercent(from usedPercent: Double) -> Int {
        guard usedPercent.isFinite else { return 0 }
        let clampedUsed = max(0.0, min(100.0, usedPercent))
        return max(0, min(100, Int((100.0 - clampedUsed).rounded())))
    }

    static func compactLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        let normalized = trimmed
            .lowercased()
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")

        switch normalized {
        case "chatgpt business subscription",
             "chatgpt business",
             "business",
             "team",
             "self serve business usage based":
            return "Team"
        case "chatgpt business premium subscription",
             "chatgpt business premium",
             "self serve business prolite":
            return "Team Pro"
        case "chatgpt plus subscription", "chatgpt plus", "plus":
            return "Plus"
        case "chatgpt pro 200 subscription", "chatgpt pro 200":
            return "Pro 200"
        case "chatgpt pro 100 subscription", "chatgpt pro 100", "prolite":
            return "Pro 100"
        case "chatgpt pro 500 subscription", "chatgpt pro 500", "promax":
            return "Pro 500"
        case "chatgpt pro subscription", "chatgpt pro", "pro":
            return "Pro"
        case "chatgpt enterprise subscription",
             "chatgpt enterprise",
             "enterprise",
             "ent26",
             "enterprise cbp automation",
             "enterprise cbp usage based":
            return "Enterprise"
        case "chatgpt edu subscription", "chatgpt edu", "edu", "edu plus", "edu pro":
            return "Edu"
        case "chatgpt free subscription", "chatgpt free", "free":
            return "Free"
        case "chatgpt go subscription", "chatgpt go", "go":
            return "Go"
        case "chatgpt subscription":
            return "ChatGPT"
        case "claude subscription":
            return "Claude"
        default:
            break
        }

        // Generic fallback: strip verbose "ChatGPT " prefix / " Subscription" suffix if present.
        var candidate = trimmed
        if candidate.lowercased().hasPrefix("chatgpt ") {
            candidate = String(candidate.dropFirst("chatgpt ".count))
        }
        if candidate.lowercased().hasSuffix(" subscription") {
            candidate = String(candidate.dropLast(" subscription".count))
        }
        candidate = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        return candidate.isEmpty ? trimmed : candidate
    }

    static func compactDriverLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        switch trimmed.lowercased() {
        case "antigravity":
            return "Antigravity"
        case "codex":
            return "Codex"
        case "claudeagent", "claude":
            return "Claude"
        case "cursor":
            return "Cursor"
        case "grok", "xai":
            return "Grok"
        case "opencode":
            return "OpenCode"
        case "devin":
            return "Devin"
        default:
            return trimmed
        }
    }
}
