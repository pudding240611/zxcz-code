import AppKit
import SwiftUI

/// Kettu-inspired native macOS conversation transcript view.
/// - Clean borderless editorial prose for Assistant responses
/// - Quiet borderless inline disclosure with left rail & full word-wrapping for Thinking
/// - Compact timeline rows for Shell / File / Subagent tool calls (expanding cleanly on demand)
/// - Crisp right-aligned bubbles for User messages
@MainActor
@Observable
private final class TranscriptScrollChromeState {
    var pinnedToBottom: Bool = true
    var activeTurnId: ExactItemID? = nil
}

/// Caches derived transcript segments and minimap turn summaries across SwiftUI body passes,
/// recomputing only when `rowStore.structureVersion` or tool visibility preference changes.
@MainActor
private final class TranscriptDerivedLayoutCache {
    private var cachedStructureVersion: UInt64 = .max
    private var cachedHideTools: Bool = false
    private(set) var segments: [TranscriptDisplaySegment] = []
    private(set) var turns: [TurnMinimapEntry] = []

    func resolve(
        rowStore: ThreadRowStore<FfiTranscriptRow>,
        hideTools: Bool
    ) -> (segments: [TranscriptDisplaySegment], turns: [TurnMinimapEntry]) {
        // Touch `rows` once so SwiftUI observes structural row array replacements/appends.
        let rows = rowStore.rows
        let version = rowStore.structureVersion
        if cachedStructureVersion == version && cachedHideTools == hideTools {
            return (segments, turns)
        }
        cachedStructureVersion = version
        cachedHideTools = hideTools

        // 1. Build display segments in a single linear pass
        var nextSegments: [TranscriptDisplaySegment] = []
        nextSegments.reserveCapacity(rows.count)
        var workBuffer: [ObservableTranscriptRow<FfiTranscriptRow>] = []

        func flushWorkBuffer() {
            guard !workBuffer.isEmpty else { return }
            let filtered = workBuffer.filter { model in
                let t = model.row.itemType
                if t == "checkpoint" { return false }
                if hideTools && t != "reasoning" { return false }
                return true
            }
            if !filtered.isEmpty, let first = filtered.first {
                nextSegments.append(.workGroup(id: first.exactId, rows: filtered))
            }
            workBuffer.removeAll(keepingCapacity: true)
        }

        // 2. Build turn minimap entries in the same pass, capping snippet allocation to 200 chars
        var nextTurns: [TurnMinimapEntry] = []
        var activeTurnIndex: Int? = nil

        for model in rows {
            let itemType = model.row.itemType
            if isWorkTranscriptItemType(itemType) {
                workBuffer.append(model)
            } else {
                flushWorkBuffer()
                nextSegments.append(.single(model))
                if itemType == "user_message" {
                    let promptText = combinedBody(for: model.row)
                    let title = firstNonEmptyLine(of: promptText) ?? "Message"
                    activeTurnIndex = nextTurns.count
                    nextTurns.append(
                        TurnMinimapEntry(
                            id: model.exactId,
                            index: nextTurns.count + 1,
                            promptTitle: title,
                            replySnippet: ""
                        )
                    )
                } else if let idx = activeTurnIndex,
                          (itemType == "assistant_message" || itemType == "proposed_plan")
                {
                    let raw = combinedBody(for: model.row)
                    if !raw.isEmpty {
                        let snippetPrefix = String(raw.prefix(200))
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                            .replacingOccurrences(of: "\n", with: " ")
                        if !snippetPrefix.isEmpty {
                            let existing = nextTurns[idx]
                            nextTurns[idx] = TurnMinimapEntry(
                                id: existing.id,
                                index: existing.index,
                                promptTitle: existing.promptTitle,
                                replySnippet: snippetPrefix
                            )
                        }
                    }
                }
            }
        }
        flushWorkBuffer()

        segments = nextSegments
        turns = nextTurns
        return (nextSegments, nextTurns)
    }
}

/// Swift-side LRU cache for UniFFI `core.renderMarkdown(...)` calls so scrolling back/forth
/// and hovering over messages never cross the Rust FFI boundary repeatedly.
@MainActor
private enum RenderedMarkdownBlockCache {
    private struct Key: Hashable {
        let itemId: String
        let utf8Count: Int
        let textHash: Int
    }

    private static var storage: [Key: [FfiRenderedBlock]] = [:]
    private static var order: [Key] = []
    private static let maxEntries = 256

    static func blocks(core: T3ClientCore, itemId: String, markdown: String) -> [FfiRenderedBlock] {
        var hasher = Hasher()
        hasher.combine(markdown)
        let key = Key(itemId: itemId, utf8Count: markdown.utf8.count, textHash: hasher.finalize())
        if let hit = storage[key] {
            return hit
        }
        let rendered = core.renderMarkdown(itemId: itemId, markdown: markdown)
        if storage.count >= maxEntries, let oldest = order.first {
            order.removeFirst()
            storage.removeValue(forKey: oldest)
        }
        storage[key] = rendered
        order.append(key)
        return rendered
    }
}

struct TranscriptTableView: View, Equatable {
    let rowStore: ThreadRowStore<FfiTranscriptRow>
    let core: T3ClientCore
    var highlightedRowId: ExactItemID? = nil
    var isSecondary: Bool = false
    var isThreadRunLive: Bool = false

    @Environment(\.colorScheme) private var colorScheme
    @State private var scrollChrome = TranscriptScrollChromeState()
    @State private var layoutCache = TranscriptDerivedLayoutCache()
    @State private var lastScrolledRowId: ExactItemID?
    @State private var didInitialBottomSettle: Bool = false
    @State private var initialSettleTask: Task<Void, Never>?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.rowStore === rhs.rowStore
            && lhs.core === rhs.core
            && lhs.highlightedRowId == rhs.highlightedRowId
            && lhs.isSecondary == rhs.isSecondary
            && lhs.isThreadRunLive == rhs.isThreadRunLive
    }

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        let hideTools = MacPreferences.shared.toolCallVisibility == .hidden
        let resolved = layoutCache.resolve(rowStore: rowStore, hideTools: hideTools)
        let turns = resolved.turns
        let segments = resolved.segments
        ScrollViewReader { proxy in
            ZStack(alignment: .leading) {
                ZStack(alignment: .bottomTrailing) {
                    ScrollView(.vertical) {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(segments) { segment in
                                switch segment {
                                case .single(let model):
                                    let isHighlighted = highlightedRowId == model.exactId
                                    TranscriptRowView(model: model, core: core, isSecondary: isSecondary)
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
                                                if scrollChrome.activeTurnId != model.exactId {
                                                    scrollChrome.activeTurnId = model.exactId
                                                }
                                            }
                                        }
                                case .workGroup(let groupId, let rows):
                                    let isTrailing = segment.id == segments.last?.id
                                    WorkGroupAccordionView(
                                        rows: rows,
                                        highlightedRowId: highlightedRowId,
                                        isTrailingLiveRun: isTrailing && isThreadRunLive,
                                        isSecondary: isSecondary
                                    )
                                    .equatable()
                                    .id(groupId)
                                }
                            }
                            TailScrollObserver(lastRow: rowStore.rows.last) {
                                if scrollChrome.pinnedToBottom {
                                    scrollToBottom(proxy: proxy, animated: false)
                                }
                            }
                            Color.clear
                                .frame(height: 1)
                                .id("__transcript_bottom__")
                                .onAppear {
                                    if !scrollChrome.pinnedToBottom {
                                        scrollChrome.pinnedToBottom = true
                                    }
                                    if let lastTurn = turns.last, scrollChrome.activeTurnId != lastTurn.id {
                                        scrollChrome.activeTurnId = lastTurn.id
                                    }
                                }
                                .onDisappear {
                                    // Do not unpin while the initial thread snapshot is still settling at the bottom.
                                    if didInitialBottomSettle && scrollChrome.pinnedToBottom {
                                        scrollChrome.pinnedToBottom = false
                                    }
                                }
                        }
                        .frame(maxWidth: 780, alignment: .leading)
                        .padding(.leading, turns.count > 1 ? 42 : 28)
                        .padding(.trailing, 28)
                        .padding(.top, 20)
                        .padding(.bottom, 18)
                        .frame(maxWidth: .infinity)
                    }
                    .defaultScrollAnchor(.bottom)
                    .scrollIndicators(.automatic)
                    .borderlessOverlayScrollbars()
                    .onAppear {
                        if !rowStore.rows.isEmpty {
                            triggerInitialScrollToBottom(proxy: proxy)
                        }
                    }
                    .onDisappear {
                        initialSettleTask?.cancel()
                        initialSettleTask = nil
                    }
                    .onChange(of: rowStore.rows.last?.exactId) { _, newLastId in
                        guard let newLastId else { return }
                        if !didInitialBottomSettle {
                            lastScrolledRowId = newLastId
                            triggerInitialScrollToBottom(proxy: proxy)
                            return
                        }
                        guard newLastId != lastScrolledRowId else { return }
                        lastScrolledRowId = newLastId
                        if scrollChrome.pinnedToBottom {
                            scrollToBottom(proxy: proxy, animated: true)
                        }
                    }
                    .onChange(of: highlightedRowId) { _, targetId in
                        if let targetId {
                            didInitialBottomSettle = true
                            scrollChrome.pinnedToBottom = false
                            withAnimation(.easeInOut(duration: 0.16)) {
                                proxy.scrollTo(targetId, anchor: .center)
                            }
                        }
                    }

                    ScrollToBottomOverlayView(
                        chrome: scrollChrome,
                        hasRows: !rowStore.rows.isEmpty,
                        theme: theme
                    ) {
                        scrollChrome.pinnedToBottom = true
                        scrollToBottom(proxy: proxy, animated: true)
                    }
                }

                // Left Turn Minimap Rail with floating hover preview card (Antigravity style)
                if turns.count > 1 {
                    TurnMinimapOverlayView(
                        turns: turns,
                        chrome: scrollChrome,
                        onJumpToTurn: { targetId in
                            didInitialBottomSettle = true
                            scrollChrome.pinnedToBottom = false
                            scrollChrome.activeTurnId = targetId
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

    private func triggerInitialScrollToBottom(proxy: ScrollViewProxy) {
        scrollChrome.pinnedToBottom = true
        scrollToBottom(proxy: proxy, animated: false)
        initialSettleTask?.cancel()
        initialSettleTask = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled else { return }
            scrollToBottom(proxy: proxy, animated: false)
            try? await Task.sleep(nanoseconds: 60_000_000)
            guard !Task.isCancelled else { return }
            scrollToBottom(proxy: proxy, animated: false)
            didInitialBottomSettle = true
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

private struct ScrollToBottomOverlayView: View {
    let chrome: TranscriptScrollChromeState
    let hasRows: Bool
    let theme: AppTheme
    let onTap: () -> Void

    var body: some View {
        if !chrome.pinnedToBottom && hasRows {
            Button(action: onTap) {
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
}

private struct TurnMinimapOverlayView: View {
    let turns: [TurnMinimapEntry]
    let chrome: TranscriptScrollChromeState
    let onJumpToTurn: (ExactItemID) -> Void

    var body: some View {
        TurnMinimapRail(
            turns: turns,
            activeTurnId: chrome.activeTurnId ?? turns.last?.id,
            onJumpToTurn: onJumpToTurn
        )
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
    case "user_message",
         "assistant_message",
         "proposed_plan",
         "subagent",
         "notification",
         "thread_created",
         "fork",
         "error",
         "system_notice":
        return false
    default:
        return true
    }
}

// MARK: - Web + Antigravity Style Borderless Working / Worked Accordion

private struct WorkGroupAccordionView: View, Equatable {
    let rows: [ObservableTranscriptRow<FfiTranscriptRow>]
    let highlightedRowId: ExactItemID?
    let isTrailingLiveRun: Bool
    let isSecondary: Bool

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.rows.count == rhs.rows.count
            && lhs.highlightedRowId == rhs.highlightedRowId
            && lhs.isTrailingLiveRun == rhs.isTrailingLiveRun
            && lhs.isSecondary == rhs.isSecondary
            && zip(lhs.rows, rhs.rows).allSatisfy { $0 === $1 }
    }

    @Environment(\.colorScheme) private var colorScheme
    @State private var userExpanded: Bool = false

    private var containsHighlightedRow: Bool {
        guard let highlightedRowId else { return false }
        return rows.contains(where: { $0.exactId == highlightedRowId })
    }

    private var isWorking: Bool {
        if isTrailingLiveRun { return true }
        return rows.contains { model in
            let r = model.row
            if r.streaming { return true }
            let st = (r.status ?? "").lowercased()
            return st == "running" || st == "pending" || st == "in_progress" || st == "inprogress" || st == "waiting"
        }
    }

    private var isExpanded: Bool {
        userExpanded || containsHighlightedRow
    }

    private var groupStartDate: Date? {
        for model in rows {
            if let iso = model.row.createdAt ?? model.row.updatedAt,
               let d = parseIsoDate(iso)
            {
                return d
            }
        }
        return nil
    }

    private var groupEndDate: Date? {
        for model in rows.reversed() {
            if let iso = model.row.updatedAt ?? model.row.createdAt,
               let d = parseIsoDate(iso)
            {
                return d
            }
        }
        return nil
    }

    private var toolRows: [ObservableTranscriptRow<FfiTranscriptRow>] {
        rows.filter { $0.row.itemType != "reasoning" }
    }

    private var latestReasoningRow: ObservableTranscriptRow<FfiTranscriptRow>? {
        rows.last(where: {
            $0.row.itemType == "reasoning"
                && !combinedBody(for: $0.row).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        })
    }

    private var latestToolRow: ObservableTranscriptRow<FfiTranscriptRow>? {
        toolRows.last
    }

    /// Natural-language Web-parity summary: e.g. "Ran 2 commands, changed 4 files, and performed 18 other actions"
    /// or "Read 1 file and used 1 tool" or "Worked for 3m".
    private var completedSummaryText: String {
        let tools = toolRows
        if tools.isEmpty {
            if let start = groupStartDate, let end = groupEndDate {
                let secs = max(0, Int(end.timeIntervalSince(start)))
                if secs >= 3 {
                    return "Thought for \(formatCompactDuration(secs))"
                }
            }
            return "Thought"
        }

        var commands = 0
        var edits = 0
        var reads = 0
        var searches = 0
        var others = 0

        for model in tools {
            let r = model.row
            let lower = (r.title ?? "").lowercased()
            if r.itemType == "command_execution" || lower.hasPrefix("ran ") {
                commands += 1
            } else if r.itemType == "file_change" || lower.hasPrefix("edited ") || lower.hasPrefix("changed ") {
                edits += 1
            } else if lower.hasPrefix("read ") || lower.hasPrefix("viewed ") {
                reads += 1
            } else if r.itemType == "file_search" || r.itemType == "web_search" || lower.hasPrefix("searched ") {
                searches += 1
            } else {
                others += 1
            }
        }

        var clauses: [String] = []
        if commands > 0 {
            clauses.append(commands == 1 ? "Ran 1 command" : "Ran \(commands) commands")
        }
        if edits > 0 {
            let verb = clauses.isEmpty ? "Changed" : "changed"
            clauses.append(edits == 1 ? "\(verb) 1 file" : "\(verb) \(edits) files")
        }
        if reads > 0 {
            let verb = clauses.isEmpty ? "Read" : "read"
            clauses.append(reads == 1 ? "\(verb) 1 file" : "\(verb) \(reads) files")
        }
        if searches > 0 {
            let verb = clauses.isEmpty ? "Ran" : "ran"
            clauses.append(searches == 1 ? "\(verb) 1 search" : "\(verb) \(searches) searches")
        }
        if others > 0 {
            if clauses.isEmpty {
                clauses.append(others == 1 ? "Used 1 tool" : "Used \(others) tools")
            } else if others == 1 {
                clauses.append("used 1 tool")
            } else {
                clauses.append("performed \(others) other actions")
            }
        }

        switch clauses.count {
        case 0: return "Worked"
        case 1: return clauses[0]
        case 2: return "\(clauses[0]) and \(clauses[1])"
        default:
            let head = clauses.dropLast().joined(separator: ", ")
            return "\(head), and \(clauses.last!)"
        }
    }

    private var completedDurationLabel: String? {
        guard let start = groupStartDate, let end = groupEndDate else { return nil }
        let secs = Int(end.timeIntervalSince(start))
        guard secs >= 10 else { return nil }
        return formatCompactDuration(secs)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if isWorking {
                workingSection
            } else {
                completedHeaderButton
                if isExpanded {
                    expandedStepList
                }
            }
        }
        .padding(.vertical, 2)
    }

    /// Quiet borderless completed header — matches Web ("Ran 2 commands, changed 4 files...") + agy ("Worked for 3m >").
    private var completedHeaderButton: some View {
        Button {
            withAnimation(.easeInOut(duration: 0.14)) {
                userExpanded.toggle()
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: toolRows.isEmpty ? "brain.head.profile" : "wrench.and.screwdriver")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary.opacity(0.65))
                    .frame(width: 14)

                Text(completedSummaryText)
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if rows.count > 1 {
                    Text("· \(rows.count) steps")
                        .font(.system(size: 11.5).monospacedDigit())
                        .foregroundStyle(.tertiary)
                }

                if let dur = completedDurationLabel {
                    Text("· \(dur)")
                        .font(.system(size: 11.5).monospacedDigit())
                        .foregroundStyle(.tertiary)
                }

                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(.tertiary)

                Spacer(minLength: 4)
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// Borderless live Working section — matches Web Screenshot 3 ("Working for 55m 48s" + hairline + live thought + latest tool).
    private var workingSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.14)) {
                    userExpanded.toggle()
                }
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        if let start = groupStartDate {
                            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                                let secs = max(0, Int(ctx.date.timeIntervalSince(start)))
                                Text("Working for \(formatWorkingClock(secs))")
                                    .font(.system(size: 13).monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        } else {
                            Text("Working…")
                                .font(.system(size: 13))
                                .foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 4)
                        Text(isExpanded ? "Hide steps" : "\(rows.count) steps")
                            .font(.system(size: 11).monospacedDigit())
                            .foregroundStyle(.tertiary)
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.horizontal, 4)

                    Rectangle()
                        .fill(Color(nsColor: .separatorColor).opacity(0.35))
                        .frame(height: 0.6)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                expandedStepList
            } else {
                VStack(alignment: .leading, spacing: 7) {
                    if let reasoning = latestReasoningRow {
                        let preview = liveThoughtSummary(combinedBody(for: reasoning.row))
                        if !preview.isEmpty {
                            HStack(alignment: .top, spacing: 9) {
                                Image(systemName: "brain.head.profile")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(.secondary.opacity(0.75))
                                    .frame(width: 16, alignment: .center)
                                    .padding(.top, 2)
                                Text(preview)
                                    .font(.system(size: 13))
                                    .lineSpacing(4)
                                    .foregroundStyle(.primary.opacity(0.84))
                                    .lineLimit(4)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 4)
                        }
                    }

                    if let tool = latestToolRow {
                        let style = toolVisualStyle(for: tool.row)
                        HStack(alignment: .center, spacing: 9) {
                            Image(systemName: style.icon)
                                .font(.system(size: 12.5))
                                .foregroundStyle(.secondary.opacity(0.75))
                                .frame(width: 16, alignment: .center)
                            Text(style.label)
                                .font(.system(size: 13))
                                .foregroundStyle(.primary.opacity(0.82))
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 4)
                    }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        userExpanded.toggle()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var expandedStepList: some View {
        let useInternalScroll = rows.count > 8
        Group {
            if useInternalScroll {
                ScrollView(.vertical) {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(rows) { model in
                            WorkStepItemRow(
                                model: model,
                                isHighlighted: highlightedRowId == model.exactId
                            )
                            .id(model.exactId)
                        }
                    }
                    .padding(.trailing, 8)
                    .padding(.vertical, 3)
                }
                .frame(height: 320)
                .scrollIndicators(.automatic)
                .borderlessOverlayScrollbars()
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(rows) { model in
                        WorkStepItemRow(
                            model: model,
                            isHighlighted: highlightedRowId == model.exactId
                        )
                        .id(model.exactId)
                    }
                }
                .padding(.vertical, 3)
            }
        }
        .padding(.leading, 10)
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1)
                .fill(Color(nsColor: .separatorColor).opacity(0.35))
                .frame(width: 1)
                .padding(.leading, 4)
                .padding(.vertical, 3)
        }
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
    let isSecondary: Bool

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.core === rhs.core && lhs.isSecondary == rhs.isSecondary
    }

    var body: some View {
        let row = model.row
        switch row.itemType {
        case "user_message":
            UserMessageBubble(row: row, isSecondary: isSecondary)
                .padding(.top, 6)
        case "assistant_message", "proposed_plan":
            AssistantMessageView(row: row, core: core, isSecondary: isSecondary)
                .equatable()
        case "reasoning":
            ThinkingDisclosureView(row: row)
        case "subagent":
            SubagentResultCardView(row: row, core: core, isSecondary: isSecondary)
        case "notification":
            if (row.detail ?? "").hasPrefix("__subagent__:") {
                SubagentResultCardView(row: row, core: core, isSecondary: isSecondary)
            } else {
                NotificationRowView(row: row)
            }
        case "thread_created", "fork":
            NotificationRowView(row: row)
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

// MARK: - Subagent & Notification Cards (Exact Web Parity)

private struct ParsedSubagentMeta {
    let driver: String
    let childThreadId: String?
    let outcome: String
    let extraBody: String?
}

private func parseSubagentMeta(_ detail: String?) -> ParsedSubagentMeta {
    guard let detail, detail.hasPrefix("__subagent__:") else {
        return ParsedSubagentMeta(driver: "", childThreadId: nil, outcome: "", extraBody: detail)
    }
    let lines = detail.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
    let header = String(lines[0].dropFirst("__subagent__:".count))
    let parts = header.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
    let driver = parts.count > 0 ? parts[0] : ""
    let childTid = parts.count > 1 && !parts[1].isEmpty ? parts[1] : nil
    let outcome = parts.count > 2 ? parts[2] : ""
    let extra = lines.count > 1 ? String(lines[1]).trimmingCharacters(in: .whitespacesAndNewlines) : nil
    return ParsedSubagentMeta(
        driver: driver,
        childThreadId: childTid,
        outcome: outcome,
        extraBody: extra?.isEmpty == false ? extra : nil
    )
}

private struct SubagentResultCardView: View {
    let row: FfiTranscriptRow
    let core: T3ClientCore
    let isSecondary: Bool

    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @State private var expanded = false
    @State private var hovered = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var meta: ParsedSubagentMeta { parseSubagentMeta(row.detail) }
    private var titleText: String {
        let t = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? "Subagent" : t
    }
    private var primaryResultText: String {
        (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    private var singleLinePreview: String {
        primaryResultText
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "  ", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var statusInfo: (label: String, dotColor: Color, isRunning: Bool) {
        let st = (!meta.outcome.isEmpty ? meta.outcome : (row.status ?? "")).lowercased()
        switch st {
        case "completed", "finished":
            return ("Finished", Color(red: 0.24, green: 0.78, blue: 0.50), false)
        case "failed", "error":
            return ("Failed", .red, false)
        case "cancelled", "interrupted", "stopped":
            return ("Stopped", .secondary, false)
        case "running", "pending", "waiting", "in_progress", "inprogress":
            return ("Running", Color(red: 0.36, green: 0.72, blue: 0.98), true)
        case "updated":
            return ("Updated", .orange, false)
        case "unknown":
            return ("Updated", .secondary, false)
        default:
            return ("Finished", Color(red: 0.24, green: 0.78, blue: 0.50), false)
        }
    }

    private var avatarVisual: (symbol: String, color: Color, bg: Color) {
        let d = meta.driver.lowercased()
        let lowerTitle = titleText.lowercased()
        if d.contains("claude") || lowerTitle.hasPrefix("claude") {
            return ("asterisk", Color(red: 0.93, green: 0.49, blue: 0.33), Color(red: 0.93, green: 0.49, blue: 0.33).opacity(0.14))
        }
        if d.contains("codex") || d.contains("openai") || lowerTitle.hasPrefix("codex") {
            return ("hurricane", Color.primary.opacity(0.9), Color.primary.opacity(0.08))
        }
        if d.contains("antigravity") || d.contains("gemini") || lowerTitle.hasPrefix("gemini") {
            return ("sparkles", Color(red: 0.56, green: 0.66, blue: 0.99), Color(red: 0.56, green: 0.66, blue: 0.99).opacity(0.14))
        }
        return ("cpu", Color.secondary, Color.secondary.opacity(0.12))
    }

    var body: some View {
        let st = statusInfo
        let av = avatarVisual
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.14)) {
                    expanded.toggle()
                }
            } label: {
                HStack(alignment: .center, spacing: 10) {
                    ZStack(alignment: .topTrailing) {
                        Circle()
                            .fill(av.bg)
                            .frame(width: 26, height: 26)
                            .overlay(
                                Circle()
                                    .strokeBorder(Color(nsColor: .separatorColor).opacity(0.55), lineWidth: 0.7)
                            )
                            .overlay(
                                Image(systemName: av.symbol)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(av.color)
                            )

                        Circle()
                            .fill(st.dotColor)
                            .frame(width: 7.5, height: 7.5)
                            .overlay(
                                Circle().strokeBorder(theme.bgApp, lineWidth: 1.5)
                            )
                            .offset(x: 1, y: -1)
                    }

                    VStack(alignment: .leading, spacing: 2.5) {
                        Text(titleText)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        if !singleLinePreview.isEmpty {
                            Text(singleLinePreview)
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }

                    Spacer(minLength: 10)

                    HStack(spacing: 6) {
                        if st.isRunning {
                            ProgressView()
                                .controlSize(.mini)
                                .scaleEffect(0.7)
                        }
                        Text(st.label)
                            .font(.system(size: 12))
                            .foregroundStyle(st.label == "Failed" ? .red : .secondary)

                        if let ts = shortRowTimestamp(row.updatedAt ?? row.createdAt) {
                            Text(ts)
                                .font(.system(size: 11.5).monospacedDigit())
                                .foregroundStyle(.tertiary)
                        }

                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(hovered || expanded ? Color.primary.opacity(colorScheme == .dark ? 0.04 : 0.035) : Color.clear)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hovered = $0 }

            if expanded {
                VStack(alignment: .leading, spacing: 10) {
                    if !primaryResultText.isEmpty {
                        let blocks = RenderedMarkdownBlockCache.blocks(
                            core: core,
                            itemId: "\(row.itemId):subagent",
                            markdown: primaryResultText
                        )
                        if blocks.isEmpty {
                            Text(primaryResultText)
                                .font(.system(size: 12.5))
                                .lineSpacing(4)
                                .foregroundStyle(.primary.opacity(0.9))
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        } else {
                            MarkdownBlocksView(blocks: blocks)
                        .equatable()
                        }
                    }
                    if let extra = meta.extraBody {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Task Prompt")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(.tertiary)
                            Text(extra)
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.top, 4)
                    }
                    if let childId = meta.childThreadId {
                        HStack {
                            Button {
                                store.openRelatedThread(childId, secondary: isSecondary)
                            } label: {
                                Label("Open Subagent Thread", systemImage: "arrow.up.right.square")
                                    .font(.system(size: 11.5, weight: .medium))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            Spacer()
                        }
                        .padding(.top, 2)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(theme.bgSurface.opacity(0.6))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
                )
                .padding(.leading, 34)
            }
        }
    }
}

private struct NotificationRowView: View {
    let row: FfiTranscriptRow
    @State private var expanded = false

    private var titleText: String {
        let t = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? (firstNonEmptyLine(of: row.text ?? "") ?? "Update") : t
    }
    private var bodyText: String {
        (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                guard !bodyText.isEmpty && bodyText != titleText else { return }
                withAnimation(.easeInOut(duration: 0.14)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: row.itemType == "fork" ? "arrow.triangle.branch" : "bell")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary.opacity(0.75))
                        .frame(width: 14)
                    Text(titleText)
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    if let ts = shortRowTimestamp(row.updatedAt ?? row.createdAt) {
                        Text(ts)
                            .font(.system(size: 11).monospacedDigit())
                            .foregroundStyle(.quaternary)
                    }
                    if !bodyText.isEmpty && bodyText != titleText {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 3)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded && !bodyText.isEmpty {
                Text(bodyText)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 26)
                    .padding(.vertical, 2)
            }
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
    let isSecondary: Bool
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
                        store.reusePromptInActiveComposer(content, secondary: isSecondary)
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
    let isSecondary: Bool

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row && lhs.core === rhs.core && lhs.isSecondary == rhs.isSecondary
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
                let blocks = RenderedMarkdownBlockCache.blocks(core: core, itemId: row.itemId, markdown: content)
                if blocks.isEmpty {
                    Text(content)
                        .font(.system(size: prefs.proseFontSize))
                        .lineSpacing(5)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    MarkdownBlocksView(blocks: blocks)
                        .equatable()
                }
            }

            // Quiet Antigravity-style bottom action bar (Copy & Fork) isolated so hover never re-renders markdown
            if !content.isEmpty && !row.streaming {
                AssistantResponseActionBar(
                    content: content,
                    runId: row.runId,
                    isSecondary: isSecondary
                )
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
    }
}

private struct AssistantResponseActionBar: View {
    let content: String
    let runId: String?
    let isSecondary: Bool
    @Environment(ClientStore.self) private var store
    @State private var hovered = false
    @State private var copied = false

    var body: some View {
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
                store.forkThreadFromResponse(content, runId: runId, secondary: isSecondary)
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
        .contentShape(Rectangle())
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

private struct MarkdownBlocksView: View, Equatable {
    let blocks: [FfiRenderedBlock]
    @Environment(\.colorScheme) private var colorScheme
    private var prefs: MacPreferences { MacPreferences.shared }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.blocks == rhs.blocks
    }

    var body: some View {
        let base = prefs.proseFontSize
        let code = prefs.codeFontSize
        VStack(alignment: .leading, spacing: 11) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let level, let spans):
                    let size: CGFloat = level <= 1 ? base + 4 : (level == 2 ? base + 1.8 : base + 0.5)
                    Text(cachedAttributedSpans(spans, baseSize: size, codeSize: code, forceBold: true, colorScheme: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, level <= 2 ? 7 : 3)
                case .paragraph(let spans):
                    Text(cachedAttributedSpans(spans, baseSize: base, codeSize: code, forceBold: false, colorScheme: colorScheme))
                        .lineSpacing(5.2)
                        .fixedSize(horizontal: false, vertical: true)
                case .quote(let spans):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 1.5)
                            .fill(Color.secondary.opacity(0.45))
                            .frame(width: 2.5)
                        Text(cachedAttributedSpans(spans, baseSize: max(base - 0.5, 11.5), codeSize: code, forceBold: false, muted: true, colorScheme: colorScheme))
                            .lineSpacing(4.5)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                case .listItem(let orderedIndex, let spans):
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(orderedIndex.map { "\($0)." } ?? "•")
                            .font(.system(size: max(base - 0.5, 11.5), weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(minWidth: 16, alignment: .trailing)
                        Text(cachedAttributedSpans(spans, baseSize: base, codeSize: code, forceBold: false, colorScheme: colorScheme))
                            .lineSpacing(4.8)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                case .codeBlock(let language, let code):
                    CodeBlockCard(language: language, code: code)
                        .equatable()
                case .thematicBreak:
                    Divider().opacity(0.5).padding(.vertical, 4)
                }
            }
        }
        .textSelection(.enabled)
    }
}

private struct CodeBlockCard: View, Equatable {
    let language: String?
    let code: String
    @Environment(\.colorScheme) private var colorScheme
    @State private var copied = false

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.language == rhs.language && lhs.code == rhs.code
    }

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
private func parseIsoDate(_ iso: String?) -> Date? {
    SystemTimeFormatter.parseISO(iso)
}

@MainActor
private func shortRowTimestamp(_ iso: String?) -> String? {
    SystemTimeFormatter.formatClock(iso)
}

private func formatWorkingClock(_ totalSeconds: Int) -> String {
    let clamped = max(0, totalSeconds)
    let hours = clamped / 3600
    let mins = (clamped % 3600) / 60
    let secs = clamped % 60
    if hours > 0 {
        return "\(hours)h \(mins)m"
    }
    if mins > 0 {
        return "\(mins)m \(secs)s"
    }
    return "\(secs)s"
}

private func formatCompactDuration(_ totalSeconds: Int) -> String {
    let clamped = max(0, totalSeconds)
    let hours = clamped / 3600
    let mins = (clamped % 3600) / 60
    let secs = clamped % 60
    if hours > 0 {
        return mins > 0 ? "\(hours)h \(mins)m" : "\(hours)h"
    }
    if mins > 0 {
        return "\(mins)m"
    }
    return "\(secs)s"
}

private func liveThoughtSummary(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let paragraphs = trimmed
        .components(separatedBy: "\n\n")
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
    let chosen = paragraphs.last ?? trimmed
    return chosen.replacingOccurrences(of: "\n", with: " ")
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
private enum MarkdownSpanCache {
    struct Key: Hashable {
        let spans: [FfiStyledSpan]
        let baseTenths: Int
        let codeTenths: Int
        let forceBold: Bool
        let muted: Bool
        let isDark: Bool
        let accent: MacAccentPreset
    }

    private static var entries: [Key: AttributedString] = [:]
    private static let maxEntries = 600

    static func getOrBuild(
        _ spans: [FfiStyledSpan],
        baseSize: CGFloat,
        codeSize: CGFloat,
        forceBold: Bool,
        muted: Bool,
        colorScheme: ColorScheme
    ) -> AttributedString {
        let key = Key(
            spans: spans,
            baseTenths: Int((baseSize * 10).rounded()),
            codeTenths: Int((codeSize * 10).rounded()),
            forceBold: forceBold,
            muted: muted,
            isDark: colorScheme == .dark,
            accent: MacPreferences.shared.accentPreset
        )
        if let hit = entries[key] {
            return hit
        }
        let built = attributedSpans(
            spans,
            baseSize: baseSize,
            codeSize: codeSize,
            forceBold: forceBold,
            muted: muted,
            colorScheme: colorScheme
        )
        if entries.count >= maxEntries {
            entries.removeAll(keepingCapacity: true)
        }
        entries[key] = built
        return built
    }
}

@MainActor
private func cachedAttributedSpans(
    _ spans: [FfiStyledSpan],
    baseSize: CGFloat,
    codeSize: CGFloat = 12,
    forceBold: Bool,
    muted: Bool = false,
    colorScheme: ColorScheme = .dark
) -> AttributedString {
    MarkdownSpanCache.getOrBuild(
        spans,
        baseSize: baseSize,
        codeSize: codeSize,
        forceBold: forceBold,
        muted: muted,
        colorScheme: colorScheme
    )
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
