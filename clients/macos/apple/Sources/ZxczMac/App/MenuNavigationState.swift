import Foundation

/// Describes a menu bar keyboard shortcut binding for conflict auditing and tests.
struct MenuShortcutDescriptor: Equatable, Hashable, Sendable {
    enum Modifier: String, Hashable, Sendable {
        case command
        case shift
        case option
        case control
    }

    let id: String
    let menu: String
    let title: String
    let key: String
    let modifiers: Set<Modifier>

    struct Signature: Hashable, Sendable {
        let key: String
        let modifiers: Set<Modifier>
    }

    var signature: Signature {
        Signature(key: key.lowercased(), modifiers: modifiers)
    }
}

/// Canonical registry of all custom menu bar keyboard shortcuts in `ZxczMenuCommands`.
/// Keeping this alongside the menu definitions allows unit tests to guarantee zero duplicates.
enum ZxczMenuShortcutCatalog {
    static let allBindings: [MenuShortcutDescriptor] = [
        // App menu
        .init(id: "app.pair", menu: "App", title: "Connect / Pair Server…", key: ",", modifiers: [.command, .shift]),
        .init(id: "app.reconnect", menu: "App", title: "Reconnect Now", key: "r", modifiers: [.command]),

        // File menu
        .init(id: "file.newThread", menu: "File", title: "New Thread", key: "n", modifiers: [.command]),
        .init(id: "file.newCustomThread", menu: "File", title: "New Worktree / Custom Thread…", key: "n", modifiers: [.command, .shift]),
        .init(id: "file.newProject", menu: "File", title: "New Project…", key: "n", modifiers: [.command, .option]),
        .init(id: "file.multiModel", menu: "File", title: "Multi-Model Broadcast…", key: "m", modifiers: [.command, .option]),
        .init(id: "file.quickPrompt", menu: "File", title: "Quick Prompt Panel…", key: "j", modifiers: [.command, .shift]),
        .init(id: "file.openInBrowser", menu: "File", title: "Open Primary Thread in Browser", key: "o", modifiers: [.command, .shift]),

        // Edit menu
        .init(id: "edit.find", menu: "Edit", title: "Find in Conversation…", key: "f", modifiers: [.command]),
        .init(id: "edit.findNext", menu: "Edit", title: "Find Next", key: "g", modifiers: [.command]),
        .init(id: "edit.findPrevious", menu: "Edit", title: "Find Previous", key: "g", modifiers: [.command, .shift]),

        // View menu
        .init(id: "view.toggleSidebar", menu: "View", title: "Toggle Sidebar", key: "b", modifiers: [.command]),
        .init(id: "view.toggleTerminal", menu: "View", title: "Toggle Terminal Drawer", key: "j", modifiers: [.command]),
        .init(id: "view.inspectDiff", menu: "View", title: "Inspect Primary Thread Diff", key: "d", modifiers: [.command]),
        .init(id: "view.gridMonitor", menu: "View", title: "Toggle 2×2 Grid Monitor", key: "g", modifiers: [.command, .option]),
        .init(id: "view.commandPalette", menu: "View", title: "Command Palette…", key: "k", modifiers: [.command]),
        .init(id: "view.controlCenter", menu: "View", title: "Personal Command Center…", key: "d", modifiers: [.command, .shift]),
        .init(id: "view.approvalsInbox", menu: "View", title: "Approvals & Input Inbox…", key: "a", modifiers: [.command, .shift]),

        // Thread menu
        .init(id: "thread.selectModel", menu: "Thread", title: "Select Model…", key: "m", modifiers: [.command, .shift]),
        .init(id: "thread.cycleEffort", menu: "Thread", title: "Cycle Reasoning Effort", key: "e", modifiers: [.command, .shift]),
        .init(id: "thread.toggleSettle", menu: "Thread", title: "Settle / Unsettle Thread", key: "s", modifiers: [.command, .shift]),
        .init(id: "thread.togglePin", menu: "Thread", title: "Pin / Unpin Thread", key: "p", modifiers: [.command, .shift]),
        .init(id: "thread.stopRun", menu: "Thread", title: "Stop Active Run", key: ".", modifiers: [.command]),

        // Go menu
        .init(id: "go.quickSwitcher", menu: "Go", title: "Quick Switcher (Search Threads)…", key: "p", modifiers: [.command]),
        .init(id: "go.back", menu: "Go", title: "Back", key: "[", modifiers: [.command]),
        .init(id: "go.forward", menu: "Go", title: "Forward", key: "]", modifiers: [.command]),
        .init(id: "go.previousThread", menu: "Go", title: "Previous Thread", key: "[", modifiers: [.command, .shift]),
        .init(id: "go.nextThread", menu: "Go", title: "Next Thread", key: "]", modifiers: [.command, .shift]),
        .init(id: "go.thread1", menu: "Go", title: "Jump to Thread 1", key: "1", modifiers: [.command]),
        .init(id: "go.thread2", menu: "Go", title: "Jump to Thread 2", key: "2", modifiers: [.command]),
        .init(id: "go.thread3", menu: "Go", title: "Jump to Thread 3", key: "3", modifiers: [.command]),
        .init(id: "go.thread4", menu: "Go", title: "Jump to Thread 4", key: "4", modifiers: [.command]),
        .init(id: "go.thread5", menu: "Go", title: "Jump to Thread 5", key: "5", modifiers: [.command]),
        .init(id: "go.thread6", menu: "Go", title: "Jump to Thread 6", key: "6", modifiers: [.command]),
        .init(id: "go.thread7", menu: "Go", title: "Jump to Thread 7", key: "7", modifiers: [.command]),
        .init(id: "go.thread8", menu: "Go", title: "Jump to Thread 8", key: "8", modifiers: [.command]),
        .init(id: "go.thread9", menu: "Go", title: "Jump to Thread 9", key: "9", modifiers: [.command]),
        .init(id: "go.section.chat", menu: "Go", title: "Chat", key: "1", modifiers: [.command, .control]),
        .init(id: "go.section.usage", menu: "Go", title: "Usage & Quotas", key: "2", modifiers: [.command, .control]),
        .init(id: "go.section.pullRequests", menu: "Go", title: "Pull Requests", key: "3", modifiers: [.command, .control]),
        .init(id: "go.section.issues", menu: "Go", title: "Issues", key: "4", modifiers: [.command, .control]),
        .init(id: "go.section.workflows", menu: "Go", title: "Workflows", key: "5", modifiers: [.command, .control]),
        .init(id: "go.section.scheduledTasks", menu: "Go", title: "Scheduled Tasks", key: "6", modifiers: [.command, .control]),

        // Window menu
        .init(id: "window.openThreadWindow", menu: "Window", title: "Open Primary Thread in New Window / Tab", key: "t", modifiers: [.command, .shift]),
    ]

    static func duplicateGroups() -> [[MenuShortcutDescriptor]] {
        var grouped: [MenuShortcutDescriptor.Signature: [MenuShortcutDescriptor]] = [:]
        for binding in allBindings {
            grouped[binding.signature, default: []].append(binding)
        }
        return grouped.values.filter { $0.count > 1 }
    }
}

/// Bounded browser-style navigation history stack for `⌘[` / `⌘]`.
struct ThreadNavigationHistory: Equatable, Sendable {
    private(set) var entries: [String] = []
    private(set) var cursor: Int = -1
    let maxEntries: Int

    init(maxEntries: Int = 64) {
        self.maxEntries = max(1, maxEntries)
    }

    var currentThreadId: String? {
        guard cursor >= 0, cursor < entries.count else { return nil }
        return entries[cursor]
    }

    var canGoBack: Bool {
        cursor > 0
    }

    var canGoForward: Bool {
        cursor >= 0 && cursor + 1 < entries.count
    }

    func canGoBack(validThreadIds: Set<String>) -> Bool {
        guard cursor > 0 else { return false }
        for idx in stride(from: cursor - 1, through: 0, by: -1) {
            if validThreadIds.contains(entries[idx]) {
                return true
            }
        }
        return false
    }

    func canGoForward(validThreadIds: Set<String>) -> Bool {
        guard cursor >= 0, cursor + 1 < entries.count else { return false }
        for idx in (cursor + 1)..<entries.count {
            if validThreadIds.contains(entries[idx]) {
                return true
            }
        }
        return false
    }

    mutating func record(_ threadId: String) {
        let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if cursor >= 0, cursor < entries.count, entries[cursor] == trimmed {
            return
        }
        if cursor >= 0, cursor + 1 < entries.count {
            entries.removeSubrange((cursor + 1)...)
        }
        entries.append(trimmed)
        if entries.count > maxEntries {
            let overflow = entries.count - maxEntries
            entries.removeFirst(overflow)
        }
        cursor = entries.count - 1
    }

    mutating func goBack(validThreadIds: Set<String>) -> String? {
        guard cursor > 0 else { return nil }
        var idx = cursor - 1
        while idx >= 0 {
            let candidate = entries[idx]
            if validThreadIds.contains(candidate) {
                cursor = idx
                return candidate
            }
            idx -= 1
        }
        return nil
    }

    mutating func goForward(validThreadIds: Set<String>) -> String? {
        guard cursor >= 0, cursor + 1 < entries.count else { return nil }
        var idx = cursor + 1
        while idx < entries.count {
            let candidate = entries[idx]
            if validThreadIds.contains(candidate) {
                cursor = idx
                return candidate
            }
            idx += 1
        }
        return nil
    }

    mutating func reset() {
        entries.removeAll()
        cursor = -1
    }
}

/// Pure helpers for sidebar-ordered thread jumping (`⌘1…9`) and cycling (`⌘⇧[` / `⌘⇧]`).
enum ThreadSidebarNavigation {
    /// Builds the deduplicated sidebar thread ID order: pinned threads first, then remaining project threads.
    static func orderedThreadIds(pinnedIds: [String], sectionThreadIds: [String]) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []
        result.reserveCapacity(pinnedIds.count + sectionThreadIds.count)
        for id in pinnedIds where seen.insert(id).inserted {
            result.append(id)
        }
        for id in sectionThreadIds where seen.insert(id).inserted {
            result.append(id)
        }
        return result
    }

    /// Resolves `⌘1…9` (1-based) to a thread ID in sidebar order.
    static func threadId(atOneBasedIndex oneBased: Int, orderedThreadIds: [String]) -> String? {
        guard oneBased >= 1, oneBased <= 9 else { return nil }
        let idx = oneBased - 1
        guard idx < orderedThreadIds.count else { return nil }
        return orderedThreadIds[idx]
    }

    /// Resolves `⌘⇧[` (`direction < 0`) and `⌘⇧]` (`direction > 0`) with wrap-around.
    static func adjacentThreadId(
        from currentThreadId: String?,
        direction: Int,
        orderedThreadIds: [String]
    ) -> String? {
        guard !orderedThreadIds.isEmpty, direction != 0 else { return nil }
        if orderedThreadIds.count == 1 {
            return orderedThreadIds[0]
        }
        guard let currentThreadId,
              let idx = orderedThreadIds.firstIndex(of: currentThreadId) else {
            return direction > 0 ? orderedThreadIds.first : orderedThreadIds.last
        }
        let step = direction > 0 ? 1 : -1
        let nextIndex = (idx + step + orderedThreadIds.count) % orderedThreadIds.count
        return orderedThreadIds[nextIndex]
    }
}

/// Pure helper for cycling reasoning effort (`⌘⇧E`) through available choices.
enum ReasoningEffortCycler {
    static func nextChoiceIndex(currentIndex: Int?, count: Int) -> Int? {
        guard count > 1 else { return nil }
        guard let currentIndex, currentIndex >= 0, currentIndex < count else {
            return 0
        }
        return (currentIndex + 1) % count
    }
}

/// Pure helper formatting macOS window title and subtitle (`project › branch`) for Mission Control & Window tabs.
enum WindowTitleFormatter {
    struct Metadata: Equatable, Sendable {
        let title: String
        let subtitle: String
    }

    static func format(
        threadTitle: String?,
        projectTitle: String?,
        branch: String?,
        destinationLabel: String? = nil,
        isGridMonitor: Bool = false
    ) -> Metadata {
        if isGridMonitor {
            return Metadata(title: "Grid Monitor", subtitle: "zxcz Code")
        }
        if let destinationLabel, !destinationLabel.isEmpty {
            return Metadata(title: destinationLabel, subtitle: "zxcz Code")
        }
        let cleanTitle = threadTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let title = cleanTitle.isEmpty ? "zxcz Code" : cleanTitle

        let cleanProject = projectTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleanBranch = branch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let subtitle: String
        if !cleanProject.isEmpty && !cleanBranch.isEmpty {
            subtitle = "\(cleanProject) › \(cleanBranch)"
        } else if !cleanProject.isEmpty {
            subtitle = cleanProject
        } else if !cleanBranch.isEmpty {
            subtitle = cleanBranch
        } else {
            subtitle = ""
        }
        return Metadata(title: title, subtitle: subtitle)
    }
}
