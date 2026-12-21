import Foundation

/// Encodes and decodes sidebar thread drag-and-drop payloads for dropping a thread into a split pane.
enum ThreadDragTransfer {
    static let prefix = "zxcz-thread:"

    static func encode(threadId: String) -> String {
        "\(prefix)\(threadId)"
    }

    static func decode(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix(prefix) else { return nil }
        let id = String(trimmed.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        return id.isEmpty ? nil : id
    }
}

struct ExportableTranscriptEntry: Equatable, Sendable {
    let kind: String
    let title: String?
    let text: String?
    let detail: String?
    let timestamp: String?
}

/// Pure Markdown exporter for sharing or archiving a thread conversation.
enum ThreadMarkdownExporter {
    static func suggestedFilename(title: String?) -> String {
        let raw = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let base = raw.isEmpty ? "zxcz-thread" : raw
        let sanitized = base
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
            .replacingOccurrences(of: "\\", with: "-")
            .replacingOccurrences(of: "\n", with: " ")
        let clipped = String(sanitized.prefix(64)).trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = clipped.isEmpty ? "zxcz-thread" : clipped
        return finalName.lowercased().hasSuffix(".md") ? finalName : "\(finalName).md"
    }

    static func export(
        title: String?,
        branch: String?,
        entries: [ExportableTranscriptEntry]
    ) -> String {
        var lines: [String] = []
        let heading = (title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Conversation"
        lines.append("# \(heading)")
        if let branch, !branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            lines.append("")
            lines.append("> Branch: `\(branch)`")
        }

        for entry in entries {
            let text = entry.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let detail = entry.detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let label = entry.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if text.isEmpty && detail.isEmpty && label.isEmpty { continue }

            lines.append("")
            let tsSuffix = (entry.timestamp?.isEmpty == false) ? " (\(entry.timestamp!))" : ""
            switch entry.kind.lowercased() {
            case "user", "user_message":
                lines.append("## User\(tsSuffix)")
                if !text.isEmpty { lines.append(""); lines.append(text) }
            case "assistant", "assistant_message", "plan":
                lines.append("## Assistant\(tsSuffix)")
                if !label.isEmpty && label.lowercased() != "assistant" {
                    lines.append("_\(label)_")
                }
                if !text.isEmpty { lines.append(""); lines.append(text) }
            case "reasoning", "thinking":
                lines.append("<details>")
                lines.append("<summary>Reasoning\(tsSuffix)</summary>")
                lines.append("")
                lines.append(text.isEmpty ? detail : text)
                lines.append("")
                lines.append("</details>")
            default:
                let toolTitle = label.isEmpty ? entry.kind : label
                lines.append("### \(toolTitle)\(tsSuffix)")
                if !text.isEmpty {
                    lines.append("")
                    lines.append(text)
                }
                if !detail.isEmpty {
                    lines.append("")
                    lines.append("```")
                    lines.append(detail)
                    lines.append("```")
                }
            }
        }

        lines.append("")
        return lines.joined(separator: "\n")
    }
}
