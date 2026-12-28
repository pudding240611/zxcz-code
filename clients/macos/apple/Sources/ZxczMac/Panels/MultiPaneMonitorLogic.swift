import Foundation

/// Layout presets for the Multi-Pane Workspace grid.
enum MultiPaneLayoutPreset: String, CaseIterable, Identifiable, Sendable {
    case twoCol = "2-col"
    case grid2x2 = "2x2"
    case grid3x2 = "3x2"

    var id: Self { self }

    var label: String {
        switch self {
        case .twoCol: return "2-Col"
        case .grid2x2: return "2×2"
        case .grid3x2: return "3×2"
        }
    }

    var columns: Int {
        switch self {
        case .twoCol: return 2
        case .grid2x2: return 2
        case .grid3x2: return 3
        }
    }

    var rows: Int {
        switch self {
        case .twoCol: return 1
        case .grid2x2: return 2
        case .grid3x2: return 2
        }
    }

    var slotCount: Int { columns * rows }

    var minCardHeight: CGFloat {
        switch self {
        case .twoCol: return 420
        case .grid2x2: return 280
        case .grid3x2: return 240
        }
    }

    /// Computes card height so the grid fills the available viewport cleanly without dead space.
    func cardHeight(viewportHeight: CGFloat, spacing: CGFloat = 12, padding: CGFloat = 14) -> CGFloat {
        let usable = viewportHeight - padding * 2 - spacing * CGFloat(max(0, rows - 1))
        let fitted = floor(usable / CGFloat(max(1, rows)))
        return max(minCardHeight, fitted)
    }
}

/// Filter modes for narrowing candidate threads in the Multi-Pane Workspace.
enum MultiPaneFilterMode: String, CaseIterable, Identifiable, Sendable {
    case all = "all"
    case running = "running"
    case attention = "attention"
    case families = "families"

    var id: Self { self }

    var label: String {
        switch self {
        case .all: return "All"
        case .running: return "Running"
        case .attention: return "Attention"
        case .families: return "Subagents"
        }
    }
}

/// Pure lightweight descriptor for Multi-Pane slot planning and unit testing.
struct MultiPaneThreadDescriptor: Equatable, Sendable {
    let id: String
    let projectId: String
    let title: String
    let branch: String?
    let isLiveRun: Bool
    let hasPendingRequest: Bool
    let isUnread: Bool
    let hasFamilyRelation: Bool
    let updatedAt: String
    let archived: Bool
}

enum MultiPaneSlotPlanner {
    static func sortCandidates(_ threads: [MultiPaneThreadDescriptor]) -> [MultiPaneThreadDescriptor] {
        threads
            .filter { !$0.archived }
            .sorted { a, b in
                let scoreA = (a.hasPendingRequest ? 4 : 0) + (a.isLiveRun ? 2 : 0) + (a.isUnread ? 1 : 0)
                let scoreB = (b.hasPendingRequest ? 4 : 0) + (b.isLiveRun ? 2 : 0) + (b.isUnread ? 1 : 0)
                if scoreA != scoreB { return scoreA > scoreB }
                if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
                return a.id < b.id
            }
    }

    static func filterCandidates(
        _ sorted: [MultiPaneThreadDescriptor],
        mode: MultiPaneFilterMode,
        projectId: String?,
        query: String
    ) -> [MultiPaneThreadDescriptor] {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return sorted.filter { item in
            if let projectId, !projectId.isEmpty, item.projectId != projectId {
                return false
            }
            switch mode {
            case .all:
                break
            case .running:
                if !item.isLiveRun { return false }
            case .attention:
                if !item.hasPendingRequest && !item.isUnread { return false }
            case .families:
                if !item.hasFamilyRelation { return false }
            }
            if !trimmedQuery.isEmpty {
                let titleHit = item.title.lowercased().contains(trimmedQuery)
                let branchHit = item.branch?.lowercased().contains(trimmedQuery) == true
                if !titleHit && !branchHit { return false }
            }
            return true
        }
    }

    static func resolveSlots(
        slotCount: Int,
        pinnedSlotIds: [Int: String],
        allById: [String: MultiPaneThreadDescriptor],
        filteredPool: [MultiPaneThreadDescriptor]
    ) -> [String?] {
        guard slotCount > 0 else { return [] }
        var validPins: [Int: String] = [:]
        var usedIds: Set<String> = []
        for slot in 0..<slotCount {
            if let pinnedId = pinnedSlotIds[slot],
               let item = allById[pinnedId],
               !item.archived,
               !usedIds.contains(pinnedId) {
                validPins[slot] = pinnedId
                usedIds.insert(pinnedId)
            }
        }
        let autoPool = filteredPool.filter { !usedIds.contains($0.id) }
        var autoCursor = 0
        var result: [String?] = []
        result.reserveCapacity(slotCount)
        for slot in 0..<slotCount {
            if let pinned = validPins[slot] {
                result.append(pinned)
            } else if autoCursor < autoPool.count {
                result.append(autoPool[autoCursor].id)
                autoCursor += 1
            } else {
                result.append(nil)
            }
        }
        return result
    }

    /// Loads a thread and its family members (parent / children) into consecutive pinned grid slots.
    static func assignFamilyToSlots(
        rootId: String,
        familyIds: [String],
        slotCount: Int
    ) -> [Int: String] {
        guard slotCount > 0 else { return [:] }
        var ordered: [String] = [rootId]
        var seen: Set<String> = [rootId]
        for id in familyIds where !seen.contains(id) {
            seen.insert(id)
            ordered.append(id)
        }
        var pins: [Int: String] = [:]
        for (idx, tid) in ordered.prefix(slotCount).enumerated() {
            pins[idx] = tid
        }
        return pins
    }

    /// Pins a child/related thread into an adjacent slot without clobbering the originating slot.
    static func pinRelatedAdjacent(
        relatedId: String,
        fromSlot: Int,
        slotCount: Int,
        currentPins: [Int: String]
    ) -> [Int: String] {
        guard slotCount > 0 else { return currentPins }
        var next = currentPins
        // If already pinned in another slot, keep it there.
        if let existingSlot = next.first(where: { $0.value == relatedId })?.key, existingSlot < slotCount {
            return next
        }
        let targetSlot = slotCount == 1 ? 0 : (fromSlot + 1) % slotCount
        next[targetSlot] = relatedId
        return next
    }
}

/// Pure input representation of a transcript row for mini-transcript condensing and preview extraction.
struct MultiPaneRowInput: Equatable, Sendable {
    let id: String
    let itemType: String
    let title: String?
    let text: String?
    let detail: String?
    let status: String?
    let streaming: Bool
}

enum MultiPaneCondensedKind: Equatable, Sendable {
    case userMessage
    case assistantMessage
    case activity
    case subagent
    case error
    case notice
}

struct MultiPaneCondensedEntry: Identifiable, Equatable, Sendable {
    let id: String
    let kind: MultiPaneCondensedKind
    let title: String
    let body: String
    let detail: String?
    let status: String?
    let streaming: Bool
    let groupedCount: Int
}

enum MultiPaneTranscriptCondenser {
    static func condense(_ rows: [MultiPaneRowInput], maxEntries: Int = 18) -> [MultiPaneCondensedEntry] {
        var entries: [MultiPaneCondensedEntry] = []
        entries.reserveCapacity(min(rows.count, maxEntries))

        for row in rows {
            let kind = classify(row.itemType)
            let cleanedText = (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanedTitle = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanedDetail = row.detail?.trimmingCharacters(in: .whitespacesAndNewlines)

            switch kind {
            case .userMessage:
                let body = cleanedText.isEmpty ? cleanedTitle : cleanedText
                guard !body.isEmpty else { continue }
                entries.append(MultiPaneCondensedEntry(
                    id: row.id,
                    kind: .userMessage,
                    title: "You",
                    body: clip(body, limit: 360),
                    detail: nil,
                    status: row.status,
                    streaming: false,
                    groupedCount: 1
                ))

            case .assistantMessage:
                let body = cleanedText.isEmpty ? cleanedTitle : cleanedText
                guard !body.isEmpty || row.streaming else { continue }
                entries.append(MultiPaneCondensedEntry(
                    id: row.id,
                    kind: .assistantMessage,
                    title: "Assistant",
                    body: clip(body.isEmpty ? "Thinking…" : body, limit: 900),
                    detail: nil,
                    status: row.status,
                    streaming: row.streaming,
                    groupedCount: 1
                ))

            case .subagent:
                let label = !cleanedTitle.isEmpty ? cleanedTitle : (!cleanedText.isEmpty ? cleanedText : "Subagent")
                entries.append(MultiPaneCondensedEntry(
                    id: row.id,
                    kind: .subagent,
                    title: clip(label, limit: 120),
                    body: clip(cleanedText, limit: 240),
                    detail: cleanedDetail,
                    status: row.status,
                    streaming: row.streaming,
                    groupedCount: 1
                ))

            case .error:
                let body = !cleanedText.isEmpty ? cleanedText : cleanedTitle
                guard !body.isEmpty else { continue }
                entries.append(MultiPaneCondensedEntry(
                    id: row.id,
                    kind: .error,
                    title: cleanedTitle.isEmpty ? "Error" : clip(cleanedTitle, limit: 80),
                    body: clip(body, limit: 320),
                    detail: cleanedDetail,
                    status: row.status,
                    streaming: false,
                    groupedCount: 1
                ))

            case .notice:
                let body = !cleanedText.isEmpty ? cleanedText : cleanedTitle
                guard !body.isEmpty else { continue }
                entries.append(MultiPaneCondensedEntry(
                    id: row.id,
                    kind: .notice,
                    title: cleanedTitle.isEmpty ? "Notice" : clip(cleanedTitle, limit: 80),
                    body: clip(body, limit: 240),
                    detail: cleanedDetail,
                    status: row.status,
                    streaming: false,
                    groupedCount: 1
                ))

            case .activity:
                let label = !cleanedTitle.isEmpty
                    ? cleanedTitle
                    : (!cleanedText.isEmpty ? firstLine(cleanedText) : friendlyItemType(row.itemType))
                guard !label.isEmpty else { continue }
                // Merge consecutive completed/non-streaming activity rows so tool bursts stay crisp.
                let isLiveStep = row.streaming || row.status == "running" || row.status == "in_progress"
                if let last = entries.last,
                   last.kind == .activity,
                   !last.streaming,
                   last.status != "running",
                   last.status != "in_progress",
                   !isLiveStep {
                    entries[entries.count - 1] = MultiPaneCondensedEntry(
                        id: row.id,
                        kind: .activity,
                        title: clip(label, limit: 110),
                        body: clip(cleanedText, limit: 240),
                        detail: cleanedDetail,
                        status: row.status,
                        streaming: false,
                        groupedCount: last.groupedCount + 1
                    )
                } else {
                    entries.append(MultiPaneCondensedEntry(
                        id: row.id,
                        kind: .activity,
                        title: clip(label, limit: 110),
                        body: clip(cleanedText, limit: 240),
                        detail: cleanedDetail,
                        status: row.status,
                        streaming: isLiveStep,
                        groupedCount: 1
                    ))
                }
            }
        }

        if entries.count > maxEntries {
            return Array(entries.suffix(maxEntries))
        }
        return entries
    }

    static func latestAssistantSummary(from rows: [MultiPaneRowInput], maxLength: Int = 600) -> String? {
        for row in rows.reversed() {
            if classify(row.itemType) == .assistantMessage {
                let trimmed = (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    return clip(trimmed, limit: maxLength)
                }
            }
        }
        return nil
    }

    private static func classify(_ itemType: String) -> MultiPaneCondensedKind {
        switch itemType {
        case "user_message":
            return .userMessage
        case "assistant_message", "plan", "proposed_plan":
            return .assistantMessage
        case "subagent":
            return .subagent
        case "error", "run_error", "provider_error":
            return .error
        case "notification", "notice", "checkpoint", "run_interrupt_request":
            return .notice
        default:
            return .activity
        }
    }

    private static func friendlyItemType(_ itemType: String) -> String {
        switch itemType {
        case "reasoning", "thinking": return "Thinking"
        case "command_execution", "command": return "Command"
        case "file_change", "file_edit": return "File change"
        case "tool_call", "mcp_tool_call": return "Tool call"
        default: return itemType.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    private static func firstLine(_ text: String) -> String {
        text.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
    }

    private static func clip(_ text: String, limit: Int) -> String {
        guard text.count > limit else { return text }
        let prefix = String(text.prefix(limit)).trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(prefix)…"
    }
}

/// Formats cross-thread handoff and coordination prompts for Multi-Pane Monitor interactions.
enum MultiPaneCrossThreadComposer {
    static func buildRelayMessage(
        sourceThreadId: String,
        sourceTitle: String,
        sourceBranch: String?,
        excerpt: String?,
        customNote: String?
    ) -> String {
        var lines: [String] = []
        let cleanTitle = sourceTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let branchSuffix = sourceBranch.flatMap { b in
            let t = b.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : " (branch: `\(t)`)"
        } ?? ""
        lines.append("Context relayed from thread \"\(cleanTitle.isEmpty ? sourceThreadId : cleanTitle)\" (`\(sourceThreadId)`)\(branchSuffix):")
        if let excerpt {
            let trimmed = excerpt.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                let quoted = trimmed
                    .split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
                    .map { "> \($0)" }
                    .joined(separator: "\n")
                lines.append("")
                lines.append(quoted)
            }
        }
        if let customNote {
            let trimmed = customNote.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                lines.append("")
                lines.append(trimmed)
            }
        } else {
            lines.append("")
            lines.append("Use `thread_read` on `\(sourceThreadId)` if you need additional details from that thread.")
        }
        return lines.joined(separator: "\n")
    }

    static func buildWatchInstruction(
        sourceThreadId: String,
        sourceTitle: String,
        followUpGoal: String?
    ) -> String {
        let cleanTitle = sourceTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = cleanTitle.isEmpty ? sourceThreadId : "\"\(cleanTitle)\" (`\(sourceThreadId)`)"
        let goal = followUpGoal?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let goal, !goal.isEmpty {
            return "Watch thread \(label) with `thread_watch` (or inspect its latest output with `thread_read` if already finished). Once it completes, \(goal)"
        }
        return "Watch thread \(label) with `thread_watch` (or inspect its latest output with `thread_read` if already finished), then coordinate and continue based on its result."
    }
}
