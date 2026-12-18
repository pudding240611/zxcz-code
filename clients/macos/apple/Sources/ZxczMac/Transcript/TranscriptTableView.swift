import AppKit
import SwiftUI

/// Kettu-inspired native macOS conversation transcript view.
/// - Clean borderless editorial prose for Assistant responses
/// - Quiet borderless inline disclosure with left rail & full word-wrapping for Thinking
/// - Compact timeline rows for Shell / File / Subagent tool calls (expanding cleanly on demand)
/// - Crisp right-aligned bubbles for User messages
struct TranscriptTableView: View, Equatable {
    let rowStore: ThreadRowStore<FfiTranscriptRow>
    let core: T3ClientCore
    var highlightedRowId: ExactItemID? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var pinnedToBottom = true
    @State private var lastScrolledRowId: ExactItemID?
    @State private var activeTurnId: ExactItemID?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.rowStore === rhs.rowStore
            && lhs.core === rhs.core
            && lhs.highlightedRowId == rhs.highlightedRowId
    }

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var turnSummaries: [TurnMinimapEntry] {
        var entries: [TurnMinimapEntry] = []
        let rows = rowStore.rows
        var idx = 0
        while idx < rows.count {
            let model = rows[idx]
            if model.row.itemType == "user_message" {
                let promptText = combinedBody(for: model.row)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                var replyPreview = ""
                var scan = idx + 1
                while scan < rows.count && rows[scan].row.itemType != "user_message" {
                    if rows[scan].row.itemType == "assistant_message" || rows[scan].row.itemType == "proposed_plan" {
                        let body = combinedBody(for: rows[scan].row).trimmingCharacters(in: .whitespacesAndNewlines)
                        if !body.isEmpty {
                            replyPreview = body
                        }
                    }
                    scan += 1
                }
                entries.append(
                    TurnMinimapEntry(
                        id: model.exactId,
                        index: entries.count + 1,
                        promptTitle: firstNonEmptyLine(of: promptText) ?? "Message",
                        replySnippet: replyPreview.replacingOccurrences(of: "\n", with: " ")
                    )
                )
            }
            idx += 1
        }
        return entries
    }

    private var displaySegments: [TranscriptDisplaySegment] {
        var segments: [TranscriptDisplaySegment] = []
        var workBuffer: [ObservableTranscriptRow<FfiTranscriptRow>] = []
        let hideTools = MacPreferences.shared.toolCallVisibility == .hidden

        func flushWorkBuffer() {
            guard !workBuffer.isEmpty else { return }
            let filtered = workBuffer.filter { model in
                let t = model.row.itemType
                if t == "checkpoint" { return false }
                if hideTools && t != "reasoning" { return false }
                return true
            }
            if !filtered.isEmpty, let first = filtered.first {
                segments.append(.workGroup(id: first.exactId, rows: filtered))
            }
            workBuffer.removeAll(keepingCapacity: true)
        }

        for model in rowStore.rows {
            if isWorkTranscriptItemType(model.row.itemType) {
                workBuffer.append(model)
            } else {
                flushWorkBuffer()
                segments.append(.single(model))
            }
        }
        flushWorkBuffer()
        return segments
    }

    var body: some View {
        let turns = turnSummaries
        let segments = displaySegments
        ScrollViewReader { proxy in
            ZStack(alignment: .leading) {
                ZStack(alignment: .bottomTrailing) {
                    ScrollView(.vertical) {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(segments) { segment in
                                switch segment {
                                case .single(let model):
                                    let isHighlighted = highlightedRowId == model.exactId
                                    TranscriptRowView(model: model, core: core)
                                        .equatable()
                                        .padding(isHighlighted ? 4 : 0)
                                        .background(
                                            isHighlighted
                                                ? RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                    .fill(Color.accentColor.opacity(0.10))
                                                : nil
                                        )
                                        .overlay(
                                            isHighlighted
                                                ? RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                    .strokeBorder(Color.accentColor.opacity(0.65), lineWidth: 1.2)
                                                : nil
                                        )
                                        .id(model.exactId)
                                        .onAppear {
                                            if model.row.itemType == "user_message" {
                                                activeTurnId = model.exactId
                                            }
                                        }
                                case .workGroup(let groupId, let rows):
                                    WorkGroupAccordionView(
                                        rows: rows,
                                        highlightedRowId: highlightedRowId,
                                        isTrailingSegment: segment.id == segments.last?.id
                                    )
                                    .id(groupId)
                                }
                            }
                            TailScrollObserver(lastRow: rowStore.rows.last) {
                                if pinnedToBottom {
                                    scrollToBottom(proxy: proxy, animated: false)
                                }
                            }
                            Color.clear
                                .frame(height: 1)
                                .id("__transcript_bottom__")
                                .onAppear {
                                    pinnedToBottom = true
                                    if let lastTurn = turns.last {
                                        activeTurnId = lastTurn.id
                                    }
                                }
                                .onDisappear { pinnedToBottom = false }
                        }
                        .frame(maxWidth: 780, alignment: .leading)
                        .padding(.leading, turns.count > 1 ? 42 : 28)
                        .padding(.trailing, 28)
                        .padding(.top, 20)
                        .padding(.bottom, 18)
                        .frame(maxWidth: .infinity)
                    }
                    .scrollIndicators(.automatic)
                    .borderlessOverlayScrollbars()
                    .onAppear {
                        scrollToBottom(proxy: proxy, animated: false)
                    }
                    .onChange(of: rowStore.rows.last?.exactId) { _, newLastId in
                        guard let newLastId, newLastId != lastScrolledRowId else { return }
                        lastScrolledRowId = newLastId
                        if pinnedToBottom {
                            scrollToBottom(proxy: proxy, animated: true)
                        }
                    }
                    .onChange(of: highlightedRowId) { _, targetId in
                        if let targetId {
                            pinnedToBottom = false
                            withAnimation(.easeInOut(duration: 0.16)) {
                                proxy.scrollTo(targetId, anchor: .center)
                            }
                        }
                    }

                    if !pinnedToBottom && !rowStore.rows.isEmpty {
                        Button {
                            pinnedToBottom = true
                            scrollToBottom(proxy: proxy, animated: true)
                        } label: {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 28, height: 28)
                                .background(theme.bgSurface, in: Circle())
                                .overlay(Circle().strokeBorder(theme.borderDefault, lineWidth: 0.8))
                                .shadow(color: .black.opacity(0.28), radius: 8, y: 2)
                        }
                        .buttonStyle(.plain)
                        .help("Scroll to latest message")
                        .padding(.trailing, 22)
                        .padding(.bottom, 14)
                    }
                }

                // Left Turn Minimap Rail with floating hover preview card (Antigravity style)
                if turns.count > 1 {
                    TurnMinimapRail(
                        turns: turns,
                        activeTurnId: activeTurnId ?? turns.last?.id,
                        onJumpToTurn: { targetId in
                            pinnedToBottom = false
                            activeTurnId = targetId
                            withAnimation(.easeInOut(duration: 0.22)) {
                                proxy.scrollTo(targetId, anchor: .top)
                            }
                        }
                    )
                    .padding(.leading, 8)
                    .padding(.vertical, 16)
                }
            }
        }
    }

    private func scrollToBottom(proxy: ScrollViewProxy, animated: Bool) {
        if animated {
            withAnimation(.easeOut(duration: 0.16)) {
                proxy.scrollTo("__transcript_bottom__", anchor: .bottom)
            }
        } else {
            proxy.scrollTo("__transcript_bottom__", anchor: .bottom)
        }
    }
}

private struct TurnMinimapEntry: Identifiable, Equatable {
    let id: ExactItemID
    let index: Int
    let promptTitle: String
    let replySnippet: String
}

private struct TurnMinimapRail: View {
    let turns: [TurnMinimapEntry]
    let activeTurnId: ExactItemID?
    let onJumpToTurn: (ExactItemID) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var hoveredTurnId: ExactItemID?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    /// Show up to 28 recent/even-sampled turns so the rail stays crisp even in 200+ turn threads.
    private var displayedTurns: [TurnMinimapEntry] {
        guard turns.count > 28 else { return turns }
        var result: [TurnMinimapEntry] = []
        let headCount = 8
        let tailCount = 20
        let step = max(1, (turns.count - tailCount) / headCount)
        var i = 0
        while i < turns.count - tailCount && result.count < headCount {
            result.append(turns[i])
            i += step
        }
        result.append(contentsOf: turns.suffix(tailCount))
        return result
    }

    var body: some View {
        let items = displayedTurns
        let totalCount = turns.count
        let hoveredEntry = items.first(where: { $0.id == hoveredTurnId })

        HStack(alignment: .center, spacing: 10) {
            VStack(spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.element.id) { idx, entry in
                    let isActive = entry.id == activeTurnId
                    let isHovered = entry.id == hoveredTurnId
                    let isCompressedOlder = turns.count > 28 && idx < 8
                    Button {
                        onJumpToTurn(entry.id)
                    } label: {
                        Group {
                            if isCompressedOlder {
                                Capsule()
                                    .fill(dotColor(active: isActive, hovered: isHovered))
                                    .frame(width: isHovered ? 5 : 4, height: 11)
                            } else {
                                Circle()
                                    .fill(dotColor(active: isActive, hovered: isHovered))
                                    .frame(width: (isActive || isHovered) ? 6.5 : 5, height: (isActive || isHovered) ? 6.5 : 5)
                            }
                        }
                        .frame(width: 16, height: isCompressedOlder ? 13 : 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { inside in
                        if inside {
                            hoveredTurnId = entry.id
                        } else if hoveredTurnId == entry.id {
                            hoveredTurnId = nil
                        }
                    }
                }
            }
            .padding(.vertical, 8)
            .padding(.horizontal, 2)

            if let entry = hoveredEntry {
                VStack(alignment: .leading, spacing: 7) {
                    Text(entry.promptTitle)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(2)

                    if !entry.replySnippet.isEmpty {
                        Text(entry.replySnippet)
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .lineSpacing(3)
                            .lineLimit(3)
                    }

                    HStack {
                        Text("\(entry.index) of \(totalCount)")
                            .font(.system(size: 11).monospacedDigit())
                            .foregroundStyle(.tertiary)
                        Spacer()
                        Text("Click to jump")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.top, 2)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(width: 296, alignment: .leading)
                .background(theme.bgSurface.opacity(0.97), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(theme.borderDefault, lineWidth: 0.9)
                )
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.45 : 0.12), radius: 16, y: 6)
                .allowsHitTesting(false)
                .transition(.opacity.combined(with: .scale(scale: 0.97, anchor: .leading)))
            }
        }
        .animation(.easeOut(duration: 0.12), value: hoveredTurnId)
    }

    private func dotColor(active: Bool, hovered: Bool) -> Color {
        if hovered { return colorScheme == .dark ? Color.white : Color.primary }
        if active { return colorScheme == .dark ? Color.white.opacity(0.88) : Color.primary.opacity(0.85) }
        return colorScheme == .dark ? Color.white.opacity(0.20) : Color.black.opacity(0.18)
    }
}

private struct TailScrollObserver: View {
    let lastRow: ObservableTranscriptRow<FfiTranscriptRow>?
    let onGrow: () -> Void

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .onChange(of: lastRow?.row.text?.count) { _, _ in
                onGrow()
            }
    }
}

private enum TranscriptDisplaySegment: Identifiable {
    case single(ObservableTranscriptRow<FfiTranscriptRow>)
    case workGroup(id: ExactItemID, rows: [ObservableTranscriptRow<FfiTranscriptRow>])

    var id: ExactItemID {
        switch self {
        case .single(let model): return model.exactId
        case .workGroup(let id, _): return id
        }
    }
}

private func isWorkTranscriptItemType(_ itemType: String) -> Bool {
    switch itemType {
    case "user_message", "assistant_message", "proposed_plan", "error", "system_notice":
        return false
    default:
        return true
    }
}

// MARK: - Antigravity-Style Working / Collapsed Steps Accordion

private struct WorkGroupAccordionView: View {
    let rows: [ObservableTranscriptRow<FfiTranscriptRow>]
    let highlightedRowId: ExactItemID?
    let isTrailingSegment: Bool

    @Environment(\.colorScheme) private var colorScheme
    @State private var userExpanded: Bool = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var containsHighlightedRow: Bool {
        guard let highlightedRowId else { return false }
        return rows.contains(where: { $0.exactId == highlightedRowId })
    }

    private var isWorking: Bool {
        rows.contains { model in
            let r = model.row
            if r.streaming { return true }
            let st = (r.status ?? "").lowercased()
            return st == "running" || st == "pending" || st == "in_progress" || st == "inprogress" || st == "waiting"
        }
    }

    private var isExpanded: Bool {
        userExpanded || containsHighlightedRow
    }

    private var thoughtCount: Int {
        rows.filter { $0.row.itemType == "reasoning" }.count
    }

    private var toolRows: [ObservableTranscriptRow<FfiTranscriptRow>] {
        rows.filter { $0.row.itemType != "reasoning" }
    }

    private var failedRows: [ObservableTranscriptRow<FfiTranscriptRow>] {
        rows.filter {
            let st = ($0.row.status ?? "").lowercased()
            return st == "failed" || st == "error" || st == "denied"
        }
    }

    private var editedFileCount: Int {
        toolRows.filter {
            let t = $0.row.itemType
            let title = ($0.row.title ?? "").lowercased()
            return t == "file_change" || title.hasPrefix("edited ") || title.hasPrefix("changed ")
        }.count
    }

    private var commandCount: Int {
        toolRows.filter {
            let t = $0.row.itemType
            let title = ($0.row.title ?? "").lowercased()
            return t == "command_execution" || title.hasPrefix("ran ")
        }.count
    }

    /// Important rows to surface while actively Working (like agy): active steps, edits, commands, failures, and latest thought preview.
    private var liveImportantRows: [ObservableTranscriptRow<FfiTranscriptRow>] {
        let activeOrImportant = rows.filter { model in
            let r = model.row
            let st = (r.status ?? "").lowercased()
            if r.streaming || st == "running" || st == "pending" || st == "in_progress" || st == "failed" {
                return true
            }
            if r.itemType == "file_change" || r.itemType == "command_execution" || r.itemType == "subagent" || r.itemType == "todo_list" {
                return true
            }
            let title = (r.title ?? "").lowercased()
            return title.hasPrefix("edited ") || title.hasPrefix("ran ")
        }
        let tail = Array(activeOrImportant.suffix(4))
        if !tail.isEmpty {
            return tail
        }
        return Array(rows.suffix(2))
    }

    /// Important completed outcomes worth a subtle 1-line highlight even when collapsed (failures or edited files).
    private var completedHighlights: [ObservableTranscriptRow<FfiTranscriptRow>] {
        var out: [ObservableTranscriptRow<FfiTranscriptRow>] = []
        for model in failedRows.prefix(2) {
            out.append(model)
        }
        return out
    }

    private var summaryTitle: String {
        if isWorking {
            if let active = rows.last(where: {
                $0.row.streaming || ["running", "pending", "in_progress", "inprogress"].contains(($0.row.status ?? "").lowercased())
            }) {
                if active.row.itemType == "reasoning" {
                    return "Thinking…"
                }
                if let label = active.row.title, !label.isEmpty {
                    return "Working · \(label)"
                }
            }
            return "Working…"
        }

        let tools = toolRows.count
        let thoughts = thoughtCount
        if tools == 0 && thoughts > 0 {
            if thoughts == 1, let preview = firstNonEmptyLine(of: combinedBody(for: rows[0].row)) {
                return "Thought · \(preview)"
            }
            return thoughts == 1 ? "Thought" : "Thought (\(thoughts))"
        }
        var parts: [String] = []
        if thoughts > 0 {
            parts.append("Thought")
        }
        if tools > 0 {
            parts.append(tools == 1 ? "1 step" : "\(tools) steps")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            headerButton

            if isExpanded {
                expandedStepList
            } else if isWorking {
                workingLivePreview
            } else if !completedHighlights.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(completedHighlights) { model in
                        WorkStepItemRow(model: model, isHighlighted: highlightedRowId == model.exactId)
                    }
                }
                .padding(.leading, 12)
            }
        }
        .padding(.vertical, isWorking ? 8 : 2)
        .padding(.horizontal, isWorking ? 10 : 0)
        .background {
            if isWorking {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(theme.bgSurface.opacity(0.55))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
                    )
            }
        }
    }

    private var headerButton: some View {
        Button {
            withAnimation(.easeInOut(duration: 0.15)) {
                userExpanded.toggle()
            }
        } label: {
            HStack(spacing: 7) {
                if isWorking {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.75)
                        .frame(width: 12, height: 12)
                } else {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .frame(width: 12)
                }

                Text(summaryTitle)
                    .font(.system(size: 12, weight: isWorking ? .semibold : .medium))
                    .foregroundStyle(isWorking ? .primary : .secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if editedFileCount > 0 {
                    summaryBadge(
                        icon: "pencil",
                        text: editedFileCount == 1 ? "1 file" : "\(editedFileCount) files",
                        color: Color(red: 0.36, green: 0.72, blue: 0.98)
                    )
                }
                if commandCount > 0 && !isExpanded {
                    summaryBadge(
                        icon: "terminal",
                        text: "\(commandCount)",
                        color: Color(red: 0.54, green: 0.84, blue: 0.48)
                    )
                }
                if !failedRows.isEmpty {
                    summaryBadge(
                        icon: "exclamationmark.triangle.fill",
                        text: "\(failedRows.count) failed",
                        color: .red
                    )
                }

                Spacer(minLength: 4)

                if isWorking {
                    Text(isExpanded ? "Collapse" : "\(rows.count) steps")
                        .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.vertical, 3)
            .padding(.horizontal, isWorking ? 2 : 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var workingLivePreview: some View {
        VStack(alignment: .leading, spacing: 3) {
            ForEach(liveImportantRows) { model in
                WorkStepItemRow(
                    model: model,
                    isHighlighted: highlightedRowId == model.exactId,
                    compactLiveMode: true
                )
            }
        }
        .padding(.leading, 14)
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1)
                .fill(theme.accent.opacity(0.35))
                .frame(width: 1.5)
                .padding(.leading, 5)
                .padding(.vertical, 2)
        }
    }

    private var expandedStepList: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(rows) { model in
                WorkStepItemRow(
                    model: model,
                    isHighlighted: highlightedRowId == model.exactId
                )
                .id(model.exactId)
            }
        }
        .padding(.leading, 14)
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1)
                .fill(Color(nsColor: .separatorColor).opacity(0.45))
                .frame(width: 1.5)
                .padding(.leading, 5)
                .padding(.vertical, 3)
        }
    }

    private func summaryBadge(icon: String, text: String, color: Color) -> some View {
        HStack(spacing: 3) {
            Image(systemName: icon)
                .font(.system(size: 9))
            Text(text)
                .font(.system(size: 10, weight: .medium).monospacedDigit())
        }
        .foregroundStyle(color.opacity(0.9))
        .padding(.horizontal, 6)
        .padding(.vertical, 1.5)
        .background(color.opacity(0.12), in: Capsule())
    }
}

private struct WorkStepItemRow: View {
    let model: ObservableTranscriptRow<FfiTranscriptRow>
    var isHighlighted: Bool = false
    var compactLiveMode: Bool = false

    var body: some View {
        let row = model.row
        Group {
            if row.itemType == "reasoning" {
                ThinkingDisclosureView(row: row, compactOneLine: true)
            } else {
                let style = toolVisualStyle(for: row)
                ToolTimelineRow(
                    row: row,
                    icon: style.icon,
                    iconColor: style.color,
                    label: style.label,
                    fileStyle: style.fileStyle,
                    highlightLanguage: style.language
                )
            }
        }
        .padding(isHighlighted ? 3 : 0)
        .background(
            isHighlighted
                ? RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.accentColor.opacity(0.10))
                : nil
        )
        .overlay(
            isHighlighted
                ? RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(Color.accentColor.opacity(0.65), lineWidth: 1.1)
                : nil
        )
    }
}

private struct ToolVisualStyle {
    let icon: String
    let color: Color
    let label: String
    let fileStyle: FileTypeStyle?
    let language: String?
}

private func toolVisualStyle(for row: FfiTranscriptRow) -> ToolVisualStyle {
    let title = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = title.lowercased()

    switch row.itemType {
    case "command_execution":
        let fallbackCmd = firstNonEmptyLine(of: row.text ?? "") ?? "Shell"
        let label = !title.isEmpty ? title : fallbackCmd
        return ToolVisualStyle(
            icon: "terminal",
            color: Color(red: 0.54, green: 0.84, blue: 0.48),
            label: label,
            fileStyle: nil,
            language: "bash"
        )
    case "file_change":
        let path = !title.isEmpty ? title : "File edit"
        let fStyle = FileTypeStyle.forPath(path)
        return ToolVisualStyle(
            icon: fStyle.symbol,
            color: fStyle.color,
            label: path,
            fileStyle: fStyle,
            language: "diff"
        )
    case "file_search":
        return ToolVisualStyle(
            icon: "magnifyingglass",
            color: Color(red: 0.94, green: 0.74, blue: 0.36),
            label: !title.isEmpty ? title : "Searched files",
            fileStyle: nil,
            language: nil
        )
    case "web_search":
        return ToolVisualStyle(
            icon: "globe",
            color: Color(red: 0.42, green: 0.76, blue: 0.98),
            label: !title.isEmpty ? title : "Searched the web",
            fileStyle: nil,
            language: nil
        )
    case "subagent", "thread_created":
        return ToolVisualStyle(
            icon: "person.2",
            color: Color(red: 0.75, green: 0.58, blue: 0.97),
            label: !title.isEmpty ? title : "Subagent",
            fileStyle: nil,
            language: nil
        )
    case "todo_list":
        return ToolVisualStyle(
            icon: "checklist",
            color: Color(red: 0.46, green: 0.82, blue: 0.68),
            label: !title.isEmpty ? title : "Tasks",
            fileStyle: nil,
            language: nil
        )
    case "compaction", "handoff":
        return ToolVisualStyle(
            icon: "arrow.triangle.2.circlepath",
            color: .secondary,
            label: !title.isEmpty ? title : "Context compacted",
            fileStyle: nil,
            language: nil
        )
    case "dynamic_tool":
        let label = !title.isEmpty ? title : "Tool call"
        if lower.contains("pull request") || lower.contains("pr #") || lower.contains("ci ") || lower.hasSuffix(" ci") {
            return ToolVisualStyle(
                icon: "arrow.triangle.pull",
                color: Color(red: 0.58, green: 0.74, blue: 0.98),
                label: label,
                fileStyle: nil,
                language: "json"
            )
        }
        if lower.hasPrefix("read ") || lower.hasPrefix("viewed ") {
            return ToolVisualStyle(
                icon: "eye",
                color: Color(red: 0.52, green: 0.78, blue: 0.96),
                label: label,
                fileStyle: nil,
                language: nil
            )
        }
        if lower.hasPrefix("searched ") {
            return ToolVisualStyle(
                icon: "magnifyingglass",
                color: Color(red: 0.94, green: 0.74, blue: 0.36),
                label: label,
                fileStyle: nil,
                language: nil
            )
        }
        if lower.hasPrefix("edited ") || lower.hasPrefix("changed ") {
            return ToolVisualStyle(
                icon: "pencil.line",
                color: Color(red: 0.95, green: 0.68, blue: 0.38),
                label: label,
                fileStyle: nil,
                language: "diff"
            )
        }
        if lower.hasPrefix("ran ") {
            return ToolVisualStyle(
                icon: "terminal",
                color: Color(red: 0.54, green: 0.84, blue: 0.48),
                label: label,
                fileStyle: nil,
                language: "bash"
            )
        }
        if lower.contains("zxcz code thread") || lower.contains("child task") || lower.contains("delegated") {
            return ToolVisualStyle(
                icon: "sparkles",
                color: Color(red: 0.75, green: 0.58, blue: 0.97),
                label: label,
                fileStyle: nil,
                language: "json"
            )
        }
        if lower.contains("preview browser") || lower.contains("preview page") {
            return ToolVisualStyle(
                icon: "globe",
                color: Color(red: 0.42, green: 0.76, blue: 0.98),
                label: label,
                fileStyle: nil,
                language: "json"
            )
        }
        return ToolVisualStyle(
            icon: "wrench.and.screwdriver",
            color: .secondary,
            label: label,
            fileStyle: nil,
            language: "json"
        )
    default:
        return ToolVisualStyle(
            icon: "wrench.and.screwdriver",
            color: .secondary,
            label: !title.isEmpty ? title : row.itemType,
            fileStyle: nil,
            language: nil
        )
    }
}

private struct TranscriptRowView: View, Equatable {
    let model: ObservableTranscriptRow<FfiTranscriptRow>
    let core: T3ClientCore

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.core === rhs.core
    }

    var body: some View {
        let row = model.row
        switch row.itemType {
        case "user_message":
            UserMessageBubble(row: row)
                .padding(.top, 6)
        case "assistant_message", "proposed_plan":
            AssistantMessageView(row: row, core: core)
                .equatable()
        case "reasoning":
            ThinkingDisclosureView(row: row)
        case "error":
            ErrorCalloutView(row: row)
        case "system_notice":
            SystemNoticeBannerView(row: row)
        default:
            let style = toolVisualStyle(for: row)
            ToolTimelineRow(
                row: row,
                icon: style.icon,
                iconColor: style.color,
                label: style.label,
                fileStyle: style.fileStyle,
                highlightLanguage: style.language
            )
        }
    }
}

private struct SystemNoticeBannerView: View {
    let row: FfiTranscriptRow

    var body: some View {
        let text = combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "info.circle")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                Text(text)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }
}

// MARK: - User Message

private struct UserMessageBubble: View {
    let row: FfiTranscriptRow
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @State private var hovered = false
    @State private var copied = false

    private var content: String { combinedBody(for: row) }
    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        HStack(alignment: .bottom, spacing: 6) {
            Spacer(minLength: 72)
            if hovered || copied {
                HStack(spacing: 4) {
                    Button {
                        store.reusePromptInActiveComposer(content)
                    } label: {
                        Image(systemName: "arrow.uturn.left")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(4)
                            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("Edit / reuse in composer")
                    CopyIconButton(text: content, copied: $copied)
                }
                .padding(.bottom, 4)
            }
            Text(content.isEmpty ? " " : content)
                .font(.system(size: prefs.proseFontSize))
                .lineSpacing(3.5)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(theme.userBubbleBg)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(theme.userBubbleBorder, lineWidth: 0.8)
                )
                .frame(maxWidth: 580, alignment: .trailing)
        }
        .onHover { hovered = $0 }
    }
}

// MARK: - Assistant Message (Clean Editorial Prose)

private struct AssistantMessageView: View, Equatable {
    let row: FfiTranscriptRow
    let core: T3ClientCore
    @Environment(ClientStore.self) private var store
    @State private var hovered = false
    @State private var copied = false

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row && lhs.core === rhs.core
    }

    private var content: String { combinedBody(for: row) }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if row.itemType == "proposed_plan" {
                HStack(spacing: 6) {
                    Image(systemName: "list.bullet.clipboard")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                    Text("Proposed Plan")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                }
            } else if row.streaming {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Responding…")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.tertiary)
                }
            }

            if !content.isEmpty {
                let blocks = core.renderMarkdown(itemId: row.itemId, markdown: content)
                if blocks.isEmpty {
                    Text(content)
                        .font(.system(size: prefs.proseFontSize))
                        .lineSpacing(5)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    MarkdownBlocksView(blocks: blocks)
                }
            }

            // Quiet Antigravity-style bottom action bar (Copy & Fork) directly beneath completed response
            if !content.isEmpty && !row.streaming {
                HStack(spacing: 10) {
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(content, forType: .string)
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                            copied = false
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 11.5, weight: .regular))
                            .foregroundStyle(copied ? Color.green : Color.secondary.opacity(hovered ? 0.95 : 0.55))
                    }
                    .buttonStyle(.plain)
                    .help(copied ? "Copied" : "Copy response")

                    Button {
                        store.forkThreadFromResponse(content)
                    } label: {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 11.5, weight: .regular))
                            .foregroundStyle(Color.secondary.opacity(hovered ? 0.95 : 0.55))
                    }
                    .buttonStyle(.plain)
                    .help("Fork new thread from this response")

                    Spacer()
                }
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(row.itemType == "proposed_plan" ? 14 : 2)
        .background {
            if row.itemType == "proposed_plan" {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Color.accentColor.opacity(0.06))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(Color.accentColor.opacity(0.22), lineWidth: 0.8)
                    )
            }
        }
        .padding(.vertical, 4)
        .onHover { hovered = $0 }
    }
}

// MARK: - Thinking (Collapsed by Default, Quiet One-Line Summary Like Web & agy)

private struct ThinkingDisclosureView: View {
    let row: FfiTranscriptRow
    var compactOneLine: Bool = false
    @State private var expanded: Bool

    init(row: FfiTranscriptRow, compactOneLine: Bool = false) {
        self.row = row
        self.compactOneLine = compactOneLine
        self._expanded = State(initialValue: MacPreferences.shared.expandThinkingByDefault)
    }

    private var content: String { combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines) }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                guard !content.isEmpty else { return }
                withAnimation(.easeInOut(duration: 0.14)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    if row.streaming {
                        ProgressView()
                            .controlSize(.mini)
                            .scaleEffect(0.72)
                            .frame(width: 12, height: 12)
                    } else {
                        Image(systemName: "brain.head.profile")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary.opacity(0.75))
                            .frame(width: 12)
                    }

                    if let firstLine = firstNonEmptyLine(of: content) {
                        Text(firstLine)
                            .font(.system(size: 12))
                            .foregroundStyle(expanded ? .primary : .secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else {
                        Text(row.streaming ? "Thinking…" : "Thought")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.secondary)
                    }

                    Spacer(minLength: 4)

                    if !content.isEmpty {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded && !content.isEmpty {
                HStack(alignment: .top, spacing: 10) {
                    RoundedRectangle(cornerRadius: 1)
                        .fill(Color(nsColor: .separatorColor).opacity(0.75))
                        .frame(width: 2)
                        .padding(.leading, 12)

                    Text(content)
                        .font(.system(size: max(prefs.proseFontSize - 1, 11)))
                        .lineSpacing(4)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.bottom, 4)
            }
        }
    }
}

// MARK: - Tool / Shell / File Timeline Row (Compact by default, clean drawer on expand)

private struct ToolTimelineRow: View {
    let row: FfiTranscriptRow
    let icon: String
    let iconColor: Color
    let label: String
    let fileStyle: FileTypeStyle?
    let highlightLanguage: String?

    @Environment(\.colorScheme) private var colorScheme
    @State private var expanded: Bool
    @State private var copied = false

    init(
        row: FfiTranscriptRow,
        icon: String,
        iconColor: Color,
        label: String,
        fileStyle: FileTypeStyle?,
        highlightLanguage: String?
    ) {
        self.row = row
        self.icon = icon
        self.iconColor = iconColor
        self.label = label
        self.fileStyle = fileStyle
        self.highlightLanguage = highlightLanguage
        self._expanded = State(initialValue: false)
    }

    private var content: String { combinedBody(for: row) }
    private var hasBody: Bool { !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                guard hasBody else { return }
                withAnimation(.easeInOut(duration: 0.14)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    statusGlyph
                        .frame(width: 12)

                    Image(systemName: icon)
                        .font(.system(size: 11.5))
                        .foregroundStyle(iconColor)

                    if fileStyle != nil {
                        let split = FileTypeStyle.splitPath(label)
                        Text(split.name)
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .foregroundStyle(.primary.opacity(0.9))
                            .lineLimit(1)
                        if let dir = split.directory {
                            Text(dir)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                    } else {
                        Text(label)
                            .font(.system(size: 12, weight: .medium, design: .monospaced))
                            .foregroundStyle(.primary.opacity(0.85))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    if !expanded,
                       row.itemType != "dynamic_tool",
                       let preview = firstNonEmptyLine(of: content),
                       preview != label,
                       !preview.hasPrefix("{") && !preview.hasPrefix("[")
                    {
                        Text(preview)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: 4)

                    if let ts = shortRowTimestamp(row.createdAt ?? row.updatedAt) {
                        Text(ts)
                            .font(.system(size: 10.5).monospacedDigit())
                            .foregroundStyle(.quaternary)
                    }

                    if hasBody {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(expanded ? Color(nsColor: .controlBackgroundColor).opacity(0.45) : Color.clear)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded && hasBody {
                ZStack(alignment: .topTrailing) {
                    ScrollView([.vertical, .horizontal], showsIndicators: false) {
                        Text(CodeSyntaxHighlighter.highlight(content, language: highlightLanguage, colorScheme: colorScheme))
                            .font(.system(size: max(prefs.codeFontSize - 0.5, 10), design: .monospaced))
                            .lineSpacing(3.5)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                    }
                    .frame(maxHeight: 280)
                    .background(ideEditorBackground(colorScheme))
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(Color(nsColor: .separatorColor).opacity(0.55), lineWidth: 0.7)
                    )

                    CopyIconButton(text: content, copied: $copied)
                        .padding(6)
                }
                .padding(.leading, 18)
            }
        }
    }

    @ViewBuilder
    private var statusGlyph: some View {
        if row.streaming {
            ProgressView().controlSize(.mini)
        } else {
            switch (row.status ?? "").lowercased() {
            case "failed", "error", "denied":
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
            case "running", "in_progress", "pending":
                ProgressView().controlSize(.mini)
            default:
                Image(systemName: "checkmark.circle")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary.opacity(0.75))
            }
        }
    }
}

// MARK: - Checkpoint & Error

private struct CheckpointDividerView: View {
    let title: String?

    var body: some View {
        HStack(spacing: 10) {
            Rectangle()
                .fill(Color(nsColor: .separatorColor).opacity(0.32))
                .frame(height: 0.6)
            if let title, !title.isEmpty, title.lowercased() != "checkpoint" {
                Text(title)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.quaternary)
                    .lineLimit(1)
                Rectangle()
                    .fill(Color(nsColor: .separatorColor).opacity(0.32))
                    .frame(height: 0.6)
            }
        }
        .padding(.vertical, 2)
    }
}

private struct ErrorCalloutView: View {
    let row: FfiTranscriptRow

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 12.5))
                .foregroundStyle(.red)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 4) {
                Text(row.title?.isEmpty == false ? row.title! : "Error")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.red)
                let bodyText = combinedBody(for: row)
                if !bodyText.isEmpty {
                    Text(bodyText)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.red.opacity(0.09))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Color.red.opacity(0.25), lineWidth: 0.7)
        )
    }
}

// MARK: - Markdown Rendering

private struct MarkdownBlocksView: View {
    let blocks: [FfiRenderedBlock]
    @Environment(\.colorScheme) private var colorScheme
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        let base = prefs.proseFontSize
        let code = prefs.codeFontSize
        VStack(alignment: .leading, spacing: 11) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let level, let spans):
                    let size: CGFloat = level <= 1 ? base + 4 : (level == 2 ? base + 1.8 : base + 0.5)
                    Text(attributedSpans(spans, baseSize: size, codeSize: code, forceBold: true, colorScheme: colorScheme))
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, level <= 2 ? 7 : 3)
                case .paragraph(let spans):
                    Text(attributedSpans(spans, baseSize: base, codeSize: code, forceBold: false, colorScheme: colorScheme))
                        .lineSpacing(5.2)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                case .quote(let spans):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 1.5)
                            .fill(Color.secondary.opacity(0.45))
                            .frame(width: 2.5)
                        Text(attributedSpans(spans, baseSize: max(base - 0.5, 11.5), codeSize: code, forceBold: false, muted: true, colorScheme: colorScheme))
                            .lineSpacing(4.5)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                case .listItem(let orderedIndex, let spans):
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(orderedIndex.map { "\($0)." } ?? "•")
                            .font(.system(size: max(base - 0.5, 11.5), weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(minWidth: 16, alignment: .trailing)
                        Text(attributedSpans(spans, baseSize: base, codeSize: code, forceBold: false, colorScheme: colorScheme))
                            .lineSpacing(4.8)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                case .codeBlock(let language, let code):
                    CodeBlockCard(language: language, code: code)
                case .thematicBreak:
                    Divider().opacity(0.5).padding(.vertical, 4)
                }
            }
        }
    }
}

private struct CodeBlockCard: View {
    let language: String?
    let code: String
    @Environment(\.colorScheme) private var colorScheme
    @State private var copied = false

    private var prefs: MacPreferences { MacPreferences.shared }
    private var langStyle: FileTypeStyle { FileTypeStyle.forLanguage(language) }
    private var lineCount: Int { max(1, code.split(separator: "\n", omittingEmptySubsequences: false).count) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: langStyle.symbol)
                    .font(.system(size: 10.5))
                    .foregroundStyle(langStyle.color)
                Text(langStyle.badge)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary)
                if lineCount > 1 {
                    Text("· \(lineCount) lines")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
                Spacer()
                CopyIconButton(text: code, copied: $copied)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(ideHeaderBackground(colorScheme))

            Divider().opacity(0.45)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 0) {
                    if prefs.showCodeLineNumbers && lineCount > 1 {
                        let gutter = (1...lineCount).map(String.init).joined(separator: "\n")
                        Text(gutter)
                            .font(.system(size: max(prefs.codeFontSize - 0.5, 10), design: .monospaced))
                            .lineSpacing(3.5)
                            .foregroundStyle(.quaternary)
                            .multilineTextAlignment(.trailing)
                            .padding(.leading, 10)
                            .padding(.trailing, 10)
                            .padding(.vertical, 10)
                            .accessibilityHidden(true)
                        Rectangle()
                            .fill(Color(nsColor: .separatorColor).opacity(0.28))
                            .frame(width: 0.7)
                    }
                    Text(CodeSyntaxHighlighter.highlight(code, language: language, colorScheme: colorScheme))
                        .font(.system(size: prefs.codeFontSize, design: .monospaced))
                        .lineSpacing(3.5)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                }
            }
        }
        .background(ideEditorBackground(colorScheme))
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Color(nsColor: .separatorColor).opacity(0.55), lineWidth: 0.7)
        )
    }
}

private struct CopyIconButton: View {
    let text: String
    @Binding var copied: Bool

    var body: some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                copied = false
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(copied ? Color.green : Color.secondary)
                .padding(4)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        }
        .buttonStyle(.plain)
        .help(copied ? "Copied" : "Copy")
    }
}

@MainActor
private enum TranscriptDateFormatters {
    static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static let isoStandard: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
    static let shortTime: DateFormatter = {
        let f = DateFormatter()
        f.timeStyle = .short
        f.dateStyle = .none
        return f
    }()
}

@MainActor
private func shortRowTimestamp(_ iso: String?) -> String? {
    guard let iso, !iso.isEmpty else { return nil }
    guard let date = TranscriptDateFormatters.isoFractional.date(from: iso)
        ?? TranscriptDateFormatters.isoStandard.date(from: iso)
    else { return nil }
    return TranscriptDateFormatters.shortTime.string(from: date)
}

private func combinedBody(for row: FfiTranscriptRow) -> String {
    var combined = row.text ?? ""
    if let detail = row.detail, !detail.isEmpty {
        if !combined.isEmpty { combined += "\n\n" }
        combined += detail
    }
    return combined
}

private func firstNonEmptyLine(of text: String) -> String? {
    text.split(whereSeparator: \.isNewline)
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .first(where: { !$0.isEmpty })
}

private func ideEditorBackground(_ scheme: ColorScheme) -> Color {
    AppTheme(scheme: scheme).bgCodeBlock
}

private func ideHeaderBackground(_ scheme: ColorScheme) -> Color {
    AppTheme(scheme: scheme).bgCodeHeader
}

@MainActor
private func attributedSpans(
    _ spans: [FfiStyledSpan],
    baseSize: CGFloat,
    codeSize: CGFloat = 12,
    forceBold: Bool,
    muted: Bool = false,
    colorScheme: ColorScheme = .dark
) -> AttributedString {
    let theme = AppTheme(scheme: colorScheme)
    var result = AttributedString()
    for span in spans {
        var piece = AttributedString(span.text)
        let isBold = forceBold || span.bold
        if span.code {
            piece = AttributedString("\u{200A}\(span.text)\u{200A}")
            piece.font = .system(size: max(codeSize, 10.5), design: .monospaced)
            if FileTypeStyle.looksLikeFilePath(span.text) {
                let style = FileTypeStyle.forPath(span.text)
                piece.foregroundColor = style.color
                piece.backgroundColor = style.color.opacity(colorScheme == .dark ? 0.14 : 0.10)
            } else {
                piece.foregroundColor = theme.codeInlineFg
                piece.backgroundColor = theme.codeInlineBg
            }
        } else {
            var font = Font.system(size: baseSize, weight: isBold ? .semibold : .regular)
            if span.italic { font = font.italic() }
            piece.font = font
        }
        if span.strikethrough {
            piece.strikethroughStyle = .single
        }
        if let link = span.linkUrl, let url = URL(string: link) {
            piece.link = url
            piece.foregroundColor = theme.accent
        } else if muted && !span.code {
            piece.foregroundColor = .secondary
        }
        result.append(piece)
    }
    return result
}
