import SwiftUI

struct ThreadSearchMatchItem: Identifiable, Hashable {
    var id: String { "\(threadId)::\(isArchived ? "arch" : "act")::\((snippet ?? "").prefix(32))" }
    let threadId: String
    let projectId: String
    let title: String
    let projectTitle: String
    let branch: String?
    let snippet: String?
    let source: String?
    let isLiveRun: Bool
    var isArchived: Bool = false
}

/// ⌘P Global Cross-Thread Search & Quick Switcher (active + archived threads, CamelCase + Frecency,
/// IME-safe `hasMarkedText()` search field, debounced server `orchestration.searchThreads`, and right-side
/// highlighted match preview pane).
struct QuickSwitcherView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    var onClose: (() -> Void)? = nil

    @State private var query: String = ""
    @State private var includeArchived: Bool = true
    @State private var navigation = QuickSwitcherNavigation()
    @State private var serverMatches: [ThreadSearchMatchItem] = []
    @State private var serverMatchesQuery: String = ""
    @State private var isSearchingServer = false
    @State private var searchTask: Task<Void, Never>?
    @State private var armedHover = PaletteArmedHover()
    private let frecency = PaletteFrecencyStore()

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private func closeSwitcher() {
        if let onClose { onClose() } else { dismiss() }
    }

    private var combinedItems: [ThreadSearchMatchItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let now = Date().timeIntervalSince1970
        let pool = store.sidebar.threads.filter { includeArchived || !$0.archived }

        let localRanked: [ThreadSearchMatchItem] = pool.compactMap { t -> (ThreadSearchMatchItem, Double)? in
            let pTitle = store.projectsById[t.projectId]?.title ?? ""
            var score: Double = 0
            if !trimmed.isEmpty {
                let secondary = [pTitle, t.branch ?? "", t.latestMessagePreview ?? ""].joined(separator: " ")
                guard let fuzzy = PaletteFuzzyMatcher.score(query: trimmed, candidate: t.title, secondary: secondary) else {
                    return nil
                }
                score = fuzzy
            }
            if t.archived { score -= 35 }
            score += frecency.score(for: PaletteResultID.thread(t.id).frecencyKey, now: now)
            let item = ThreadSearchMatchItem(
                threadId: t.id,
                projectId: t.projectId,
                title: t.title,
                projectTitle: pTitle,
                branch: t.branch,
                snippet: t.latestMessagePreview,
                source: nil,
                isLiveRun: t.isLiveRun,
                isArchived: t.archived
            )
            return (item, score)
        }
        .sorted { a, b in
            if a.1 != b.1 { return a.1 > b.1 }
            return false
        }
        .map(\.0)

        let normalizedQuery = trimmed.lowercased()
        if trimmed.count < 2 || serverMatchesQuery != normalizedQuery {
            return Array(localRanked.prefix(32))
        }
        var indexByThreadId = Dictionary(
            localRanked.enumerated().map { ($0.element.threadId, $0.offset) },
            uniquingKeysWith: { first, _ in first }
        )
        var merged = localRanked
        for m in serverMatches where includeArchived || !m.isArchived {
            if let existingIndex = indexByThreadId[m.threadId] {
                if m.snippet != nil {
                    merged[existingIndex] = m
                }
            } else {
                indexByThreadId[m.threadId] = merged.count
                merged.append(m)
            }
        }
        return Array(merged.prefix(40))
    }

    var body: some View {
        let items = combinedItems
        let itemThreadIds = items.map(\.threadId)
        let activeThreadId = navigation.resolvedSelection(in: itemThreadIds)
        let selectedItem = activeThreadId.flatMap { tid in items.first(where: { $0.threadId == tid }) }
        let quickShortcut = store.resolvedMenuBindingsById["go.quickSwitcher"]?.displayShortcut

        VStack(spacing: 0) {
            HStack(spacing: 9) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(theme.textSecondary)
                PaletteSearchField(
                    text: $query,
                    placeholder: "Search active & archived threads or message content…",
                    move: { down in
                        guard !itemThreadIds.isEmpty else { return }
                        armedHover.disarmForKeyboardNavigation(currentHoverId: activeThreadId)
                        navigation.move(down: down, in: itemThreadIds)
                    },
                    submit: {
                        guard let selectedItem else { return }
                        open(selectedItem, inSplit: false)
                    },
                    onCommandSubmit: {
                        guard let selectedItem else { return }
                        open(selectedItem, inSplit: true)
                    },
                    cancel: { closeSwitcher() }
                )
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.textTertiary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search query")
                }
                if isSearchingServer {
                    ProgressView().controlSize(.small)
                }
                Button {
                    includeArchived.toggle()
                    navigation.selectedThreadId = nil
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "archivebox")
                            .font(.system(size: 9.5))
                        Text("Archived")
                            .font(.system(size: 10, weight: .medium))
                    }
                    .foregroundStyle(includeArchived ? theme.accentText : theme.textTertiary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2.5)
                    .background(includeArchived ? theme.accentSoft : theme.bgSubtle, in: Capsule())
                    .overlay(Capsule().strokeBorder(includeArchived ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.65))
                }
                .buttonStyle(.plain)
                .help("Include archived threads in search results")

                if let quickShortcut, !quickShortcut.isEmpty {
                    Text(quickShortcut)
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if items.isEmpty {
                ContentUnavailableView(
                    "No Matching Threads",
                    systemImage: "magnifyingglass",
                    description: Text(query.count < 2 ? "Type at least 2 characters to search message content across the server." : "No threads or messages matched \"\(query)\".")
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(spacing: 0) {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(spacing: AppSpacing.xxs) {
                                ForEach(items) { item in
                                    let isSelected = item.threadId == activeThreadId
                                    Button {
                                        open(item, inSplit: NSEvent.modifierFlags.contains(.command))
                                    } label: {
                                        HStack(alignment: .top, spacing: 9) {
                                            Circle()
                                                .fill(item.isArchived ? theme.textTertiary.opacity(0.5) : (item.isLiveRun ? theme.statusRunning : theme.textQuaternary))
                                                .frame(width: 6.5, height: 6.5)
                                                .padding(.top, 5)
                                            VStack(alignment: .leading, spacing: 2.5) {
                                                HStack(spacing: 5) {
                                                    Text(highlightedText(item.title, query: query))
                                                        .font(isSelected ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                                                        .foregroundStyle(theme.textPrimary)
                                                        .lineLimit(1)
                                                        .truncationMode(.tail)
                                                    if item.isArchived {
                                                        Text("Archived")
                                                            .font(.system(size: 9, weight: .medium))
                                                            .foregroundStyle(theme.textSecondary)
                                                            .padding(.horizontal, 5)
                                                            .padding(.vertical, 1)
                                                            .background(theme.bgSubtle, in: Capsule())
                                                    }
                                                }
                                                HStack(spacing: 5) {
                                                    if !item.projectTitle.isEmpty {
                                                        Text(item.projectTitle)
                                                            .font(AppTypography.micro)
                                                            .foregroundStyle(theme.textSecondary)
                                                            .lineLimit(1)
                                                            .truncationMode(.tail)
                                                    }
                                                    if let branch = item.branch, !branch.isEmpty {
                                                        Text("· \(branch)")
                                                            .font(AppTypography.monoCaption)
                                                            .foregroundStyle(theme.textSecondary)
                                                            .lineLimit(1)
                                                            .truncationMode(.middle)
                                                    }
                                                }
                                                if let snippet = item.snippet, !snippet.isEmpty {
                                                    Text(highlightedText(snippet.replacingOccurrences(of: "\n", with: " "), query: query))
                                                        .font(AppTypography.caption)
                                                        .foregroundStyle(theme.textSecondary)
                                                        .lineLimit(1)
                                                }
                                            }
                                            Spacer(minLength: 4)
                                            if isSelected {
                                                Text("↩")
                                                    .font(AppTypography.monoCaption)
                                                    .foregroundStyle(theme.textSecondary)
                                            }
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 7)
                                        .interactiveRowBackground(isSelected: isSelected, cornerRadius: AppRadius.md)
                                    }
                                    .buttonStyle(.plain)
                                    .id(item.threadId)
                                    .onHover { hovering in
                                        if hovering, armedHover.handleHover(id: item.threadId) {
                                            navigation.selectedThreadId = item.threadId
                                        }
                                    }
                                }
                            }
                            .padding(8)
                        }
                        .onChange(of: activeThreadId) { _, newId in
                            if let newId {
                                proxy.scrollTo(newId, anchor: .center)
                            }
                        }
                    }
                    .frame(width: 410)

                    Rectangle().fill(theme.hairlineBorder).frame(width: 0.75)

                    // Right-side highlighted context preview pane
                    if let selectedItem {
                        previewPane(for: selectedItem)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            HStack(spacing: 12) {
                Text("↑↓ / ⌃N⌃P Navigate · ↩ Open · ⌘↩ Split · Esc Close")
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textSecondary)
                Spacer()
                Text("\(items.count) result\(items.count == 1 ? "" : "s")")
                    .font(AppTypography.micro.monospacedDigit())
                    .foregroundStyle(theme.textTertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(theme.surface)
        }
        .frame(width: 680, height: 444)
        .background(theme.canvas)
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(theme.strongBorder, lineWidth: 0.85)
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onAppear {
            navigation.reconcile(query: query, threadIds: itemThreadIds)
        }
        .onChange(of: itemThreadIds) { _, nextIds in
            navigation.reconcile(query: query, threadIds: nextIds)
        }
        .onChange(of: query) { _, newQuery in
            scheduleServerSearch(for: newQuery)
            navigation.reconcile(query: newQuery, threadIds: combinedItems.map(\.threadId))
        }
        .onDisappear {
            searchTask?.cancel()
            searchTask = nil
        }
    }

    private func previewPane(for item: ThreadSearchMatchItem) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(item.isArchived ? theme.textTertiary : (item.isLiveRun ? theme.statusRunning : theme.accent))
                        .frame(width: 7, height: 7)
                    Text(item.isArchived ? "Archived Thread" : (item.isLiveRun ? "Running Thread" : "Thread"))
                        .font(AppTypography.microSemibold)
                        .foregroundStyle(theme.textSecondary)
                }

                Text(highlightedText(item.title, query: query))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)

                if !item.projectTitle.isEmpty || (item.branch?.isEmpty == false) {
                    VStack(alignment: .leading, spacing: 3) {
                        if !item.projectTitle.isEmpty {
                            Label(item.projectTitle, systemImage: "folder")
                                .font(AppTypography.caption)
                                .foregroundStyle(theme.textSecondary)
                        }
                        if let branch = item.branch, !branch.isEmpty {
                            Label(branch, systemImage: "arrow.triangle.branch")
                                .font(AppTypography.monoCaption)
                                .foregroundStyle(theme.textTertiary)
                        }
                    }
                }

                Divider().opacity(0.45)

                if let snippet = item.snippet, !snippet.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        if let source = item.source {
                            Text(source == "user" ? "Matched User Message" : "Matched Assistant Message")
                                .font(AppTypography.microSemibold)
                                .foregroundStyle(source == "user" ? theme.accentText : theme.textSecondary)
                        } else {
                            Text("Latest Preview")
                                .font(AppTypography.microSemibold)
                                .foregroundStyle(theme.textTertiary)
                        }
                        Text(highlightedText(snippet, query: query))
                            .font(.system(size: 12))
                            .foregroundStyle(theme.textPrimary.opacity(0.9))
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous).strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
                } else {
                    Text("Select to open this thread.")
                        .font(AppTypography.caption)
                        .foregroundStyle(theme.textTertiary)
                }

                Spacer(minLength: 4)

                HStack(spacing: 8) {
                    Button {
                        open(item, inSplit: false)
                    } label: {
                        Label(item.isArchived ? "Restore & Open" : "Open", systemImage: "arrow.up.forward.app")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)

                    if !item.isArchived {
                        Button("Open Split") {
                            open(item, inSplit: true)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
            }
            .padding(14)
        }
        .background(theme.bgApp.opacity(0.6))
    }

    private func highlightedText(_ source: String, query: String) -> AttributedString {
        var attr = AttributedString(source)
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return attr }
        var searchStart = attr.startIndex
        while searchStart < attr.endIndex,
              let range = attr[searchStart..<attr.endIndex].range(of: needle, options: .caseInsensitive) {
            attr[range].backgroundColor = theme.accent.opacity(0.26)
            attr[range].foregroundColor = theme.textPrimary
            searchStart = range.upperBound
        }
        return attr
    }

    private func open(_ item: ThreadSearchMatchItem, inSplit: Bool) {
        frecency.recordUse(key: PaletteResultID.thread(item.threadId).frecencyKey)
        store.showGridMonitor = false
        store.mainDestination = .chat
        if item.isArchived {
            let gen = store.connectionGeneration
            _ = store.setThreadArchived(item.threadId, archived: false, on: gen)
            _ = store.selectThread(item.threadId)
        } else if inSplit {
            _ = store.selectSecondaryThread(item.threadId)
        } else {
            _ = store.selectThread(item.threadId)
        }
        closeSwitcher()
    }

    private func scheduleServerSearch(for raw: String) {
        searchTask?.cancel()
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.lowercased()
        if serverMatchesQuery != normalized {
            serverMatches = []
            serverMatchesQuery = ""
        }
        guard trimmed.count >= 2 else {
            isSearchingServer = false
            serverMatches = []
            serverMatchesQuery = ""
            return
        }
        isSearchingServer = true
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 180_000_000)
            guard !Task.isCancelled else { return }
            do {
                let queryPrefix = String(trimmed.prefix(200))
                let matches = try await store.runTypedCore { core, env in
                    try core.searchThreads(environmentId: env, query: queryPrefix, limit: 25)
                }
                guard !Task.isCancelled else { return }
                let currentNormalized = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard currentNormalized == normalized else { return }
                serverMatches = matches.map { m in
                    let localRow = store.threadsById[m.threadId]
                    let title = localRow?.title ?? m.title ?? "Thread"
                    return ThreadSearchMatchItem(
                        threadId: m.threadId,
                        projectId: m.projectId,
                        title: title,
                        projectTitle: store.projectsById[m.projectId]?.title ?? "",
                        branch: localRow?.branch,
                        snippet: m.snippet,
                        source: m.source,
                        isLiveRun: localRow?.isLiveRun ?? false,
                        isArchived: localRow?.archived ?? false
                    )
                }
                serverMatchesQuery = normalized
            } catch {
                // Keep local matches if server search fails.
            }
            if !Task.isCancelled,
               query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == normalized
            {
                isSearchingServer = false
            }
        }
    }
}
