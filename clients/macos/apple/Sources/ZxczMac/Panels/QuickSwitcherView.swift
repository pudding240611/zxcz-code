import SwiftUI

struct ThreadSearchMatchItem: Identifiable, Hashable {
    var id: String { "\(threadId)::\((snippet ?? "").prefix(32))" }
    let threadId: String
    let projectId: String
    let title: String
    let projectTitle: String
    let branch: String?
    let snippet: String?
    let source: String?
    let isLiveRun: Bool
}

/// ⌘P Quick Switcher with instant local thread filtering + debounced server `orchestration.searchThreads` message search.
struct QuickSwitcherView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var query: String = ""
    @State private var selectedIndex: Int = 0
    @State private var serverMatches: [ThreadSearchMatchItem] = []
    @State private var isSearchingServer = false
    @State private var searchTask: Task<Void, Never>?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var combinedItems: [ThreadSearchMatchItem] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let activeThreads = store.sidebar.threads.filter { !$0.archived }
        let localMatches: [ThreadSearchMatchItem] = activeThreads.compactMap { t in
            let pTitle = store.projectsById[t.projectId]?.title ?? ""
            if !q.isEmpty {
                let hit = t.title.lowercased().contains(q)
                    || pTitle.lowercased().contains(q)
                    || (t.branch?.lowercased().contains(q) ?? false)
                guard hit else { return nil }
            }
            return ThreadSearchMatchItem(
                threadId: t.id,
                projectId: t.projectId,
                title: t.title,
                projectTitle: pTitle,
                branch: t.branch,
                snippet: t.latestMessagePreview,
                source: nil,
                isLiveRun: t.isLiveRun
            )
        }
        if q.count < 2 {
            return Array(localMatches.prefix(30))
        }
        var indexByThreadId = Dictionary(
            localMatches.enumerated().map { ($0.element.threadId, $0.offset) },
            uniquingKeysWith: { first, _ in first }
        )
        var merged = localMatches
        for m in serverMatches {
            if let existingIndex = indexByThreadId[m.threadId] {
                if m.snippet != nil {
                    merged[existingIndex] = m
                }
            } else {
                indexByThreadId[m.threadId] = merged.count
                merged.append(m)
            }
        }
        return Array(merged.prefix(35))
    }

    var body: some View {
        let items = combinedItems
        let quickShortcut = store.resolvedMenuBindingsById["go.quickSwitcher"]?.displayShortcut
        VStack(spacing: 0) {
            HStack(spacing: 9) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(theme.textSecondary)
                PaletteSearchField(
                    text: $query,
                    move: { down in
                        guard !items.isEmpty else { return }
                        let delta = down ? 1 : -1
                        selectedIndex = (selectedIndex + delta + items.count) % items.count
                    },
                    submit: {
                        guard !items.isEmpty else { return }
                        let idx = min(max(selectedIndex, 0), items.count - 1)
                        open(items[idx], inSplit: false)
                    },
                    onCommandSubmit: {
                        guard !items.isEmpty else { return }
                        let idx = min(max(selectedIndex, 0), items.count - 1)
                        open(items[idx], inSplit: true)
                    },
                    cancel: { dismiss() }
                )
                if isSearchingServer {
                    ProgressView().controlSize(.small)
                }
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
            .padding(.vertical, 12)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if items.isEmpty {
                ContentUnavailableView(
                    "No Matching Threads",
                    systemImage: "magnifyingglass",
                    description: Text(query.count < 2 ? "Type at least 2 characters to search message content on the server." : "No threads or messages matched \"\(query)\".")
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: AppSpacing.xxs) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                                let isSelected = idx == min(selectedIndex, items.count - 1)
                                Button {
                                    open(item, inSplit: NSEvent.modifierFlags.contains(.command))
                                } label: {
                                    HStack(alignment: .top, spacing: 10) {
                                        Circle()
                                            .fill(item.isLiveRun ? theme.statusRunning : theme.textQuaternary)
                                            .frame(width: 7, height: 7)
                                            .padding(.top, 5)
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                Text(item.title)
                                                    .font(isSelected ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                                                    .foregroundStyle(theme.textPrimary)
                                                    .lineLimit(1)
                                                if !item.projectTitle.isEmpty {
                                                    Text(item.projectTitle)
                                                        .font(AppTypography.micro)
                                                        .foregroundStyle(theme.textSecondary)
                                                        .padding(.horizontal, 6)
                                                        .padding(.vertical, 1.5)
                                                        .background(theme.bgSubtle, in: Capsule())
                                                }
                                                if let branch = item.branch, !branch.isEmpty {
                                                    Text(branch)
                                                        .font(AppTypography.monoCaption)
                                                        .foregroundStyle(theme.textSecondary)
                                                        .lineLimit(1)
                                                }
                                            }
                                            if let snippet = item.snippet, !snippet.isEmpty {
                                                HStack(spacing: 5) {
                                                    if let source = item.source {
                                                        Text(source == "user" ? "You" : "AI")
                                                            .font(AppTypography.microSemibold)
                                                            .foregroundStyle(source == "user" ? theme.accentText : theme.textSecondary)
                                                            .padding(.horizontal, 5)
                                                            .padding(.vertical, 1)
                                                            .background(
                                                                source == "user" ? theme.accentSoft : theme.bgSubtle,
                                                                in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                                            )
                                                    }
                                                    Text(snippet.replacingOccurrences(of: "\n", with: " "))
                                                        .font(AppTypography.caption)
                                                        .foregroundStyle(theme.textSecondary)
                                                        .lineLimit(1)
                                                }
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
                                .id(idx)
                            }
                        }
                        .padding(8)
                    }
                    .onChange(of: selectedIndex) { _, newIdx in
                        proxy.scrollTo(newIdx, anchor: .center)
                    }
                }
            }

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            HStack(spacing: 12) {
                Text("↑↓ Navigate · ↩ Open · ⌘↩ Open in Split · Esc Close")
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textSecondary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(theme.surface)
        }
        .frame(width: 580, height: 424)
        .background(theme.canvas)
        .onChange(of: query) { _, newQuery in
            selectedIndex = 0
            scheduleServerSearch(for: newQuery)
        }
        .onDisappear { searchTask?.cancel() }
    }

    private func open(_ item: ThreadSearchMatchItem, inSplit: Bool) {
        store.showGridMonitor = false
        store.mainDestination = .chat
        if inSplit {
            store.selectSecondaryThread(item.threadId)
        } else {
            store.selectThread(item.threadId)
        }
        dismiss()
    }

    private func scheduleServerSearch(for raw: String) {
        searchTask?.cancel()
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 else {
            isSearchingServer = false
            serverMatches = []
            return
        }
        isSearchingServer = true
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 180_000_000)
            guard !Task.isCancelled else { return }
            do {
                let queryPrefix = String(trimmed.prefix(200))
                let matches = try await store.runTypedCore { core, env in
                    try core.searchThreads(environmentId: env, query: queryPrefix, limit: 20)
                }
                guard !Task.isCancelled else { return }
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
                        isLiveRun: localRow?.isLiveRun ?? false
                    )
                }
            } catch {
                // Keep local matches if server search fails.
            }
            if !Task.isCancelled {
                isSearchingServer = false
            }
        }
    }
}
