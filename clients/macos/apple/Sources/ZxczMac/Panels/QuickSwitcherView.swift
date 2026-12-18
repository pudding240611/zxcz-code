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
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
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
                        open(items[idx], inSplit: NSEvent.modifierFlags.contains(.command))
                    },
                    cancel: { dismiss() }
                )
                if isSearchingServer {
                    ProgressView().controlSize(.small)
                }
                Text("⌘P")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.tertiary)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 4))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)

            Divider()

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
                        LazyVStack(spacing: 2) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                                let isSelected = idx == min(selectedIndex, items.count - 1)
                                Button {
                                    open(item, inSplit: NSEvent.modifierFlags.contains(.command))
                                } label: {
                                    HStack(alignment: .top, spacing: 10) {
                                        Circle()
                                            .fill(item.isLiveRun ? theme.accent : Color.secondary.opacity(0.35))
                                            .frame(width: 7, height: 7)
                                            .padding(.top, 5)
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                Text(item.title)
                                                    .font(.system(size: 13, weight: .semibold))
                                                    .foregroundStyle(.primary)
                                                    .lineLimit(1)
                                                if !item.projectTitle.isEmpty {
                                                    Text(item.projectTitle)
                                                        .font(.caption2)
                                                        .foregroundStyle(.secondary)
                                                        .padding(.horizontal, 5)
                                                        .padding(.vertical, 1)
                                                        .background(theme.bgSubtle, in: Capsule())
                                                }
                                                if let branch = item.branch, !branch.isEmpty {
                                                    Text(branch)
                                                        .font(.caption2.monospaced())
                                                        .foregroundStyle(.tertiary)
                                                        .lineLimit(1)
                                                }
                                            }
                                            if let snippet = item.snippet, !snippet.isEmpty {
                                                HStack(spacing: 5) {
                                                    if let source = item.source {
                                                        Text(source == "user" ? "You" : "AI")
                                                            .font(.system(size: 9.5, weight: .semibold))
                                                            .foregroundStyle(source == "user" ? theme.accent : Color.secondary)
                                                            .padding(.horizontal, 4)
                                                            .padding(.vertical, 1)
                                                            .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 3))
                                                    }
                                                    Text(snippet.replacingOccurrences(of: "\n", with: " "))
                                                        .font(.caption)
                                                        .foregroundStyle(.secondary)
                                                        .lineLimit(1)
                                                }
                                            }
                                        }
                                        Spacer(minLength: 4)
                                        if isSelected {
                                            Text("↩")
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.tertiary)
                                        }
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 7)
                                    .background(
                                        isSelected ? theme.accent.opacity(0.14) : Color.clear,
                                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    )
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .id(idx)
                            }
                        }
                        .padding(6)
                    }
                    .onChange(of: selectedIndex) { _, newIdx in
                        proxy.scrollTo(newIdx, anchor: .center)
                    }
                }
            }
        }
        .frame(width: 580, height: 400)
        .background(theme.bgSurface)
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
                let res = try await store.callRpc("orchestration.searchThreads", payload: [
                    "query": String(trimmed.prefix(200)),
                    "limit": 20,
                ])
                guard !Task.isCancelled else { return }
                let matches = res["matches"] as? [[String: Any]] ?? []
                let titlesByThread: [String: String] = Dictionary(
                    uniqueKeysWithValues: store.sidebar.threads.map { ($0.id, $0.title) }
                )
                let branchesByThread: [String: String] = Dictionary(
                    uniqueKeysWithValues: store.sidebar.threads.compactMap { t in
                        t.branch.map { (t.id, $0) }
                    }
                )
                let liveSet = Set(store.sidebar.threads.filter(\.isLiveRun).map(\.id))
                let extraThreads = res["threads"] as? [[String: Any]] ?? []
                var extraTitles: [String: String] = [:]
                for t in extraThreads {
                    if let id = t["id"] as? String, let title = t["title"] as? String {
                        extraTitles[id] = title
                    }
                }
                serverMatches = matches.compactMap { m in
                    guard let tid = m["threadId"] as? String,
                          let pid = m["projectId"] as? String else { return nil }
                    let title = titlesByThread[tid] ?? extraTitles[tid] ?? "Thread"
                    let snippet = m["snippet"] as? String
                    let source = m["source"] as? String
                    return ThreadSearchMatchItem(
                        threadId: tid,
                        projectId: pid,
                        title: title,
                        projectTitle: projectTitles[pid] ?? "",
                        branch: branchesByThread[tid],
                        snippet: snippet,
                        source: source,
                        isLiveRun: liveSet.contains(tid)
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
