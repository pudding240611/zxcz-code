import Foundation

func check(_ condition: Bool, _ message: String) {
    if !condition {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

// 1. Verify zero duplicate keyboard shortcuts across all menu items.
do {
    let duplicates = ZxczMenuShortcutCatalog.duplicateGroups()
    check(duplicates.isEmpty, "Duplicate menu shortcuts found: \(duplicates)")
    check(ZxczMenuShortcutCatalog.allBindings.count >= 35, "Expected full menu shortcut catalog")

    // Verify all required web-aligned shortcuts from #280 are present.
    let byId = Dictionary(uniqueKeysWithValues: ZxczMenuShortcutCatalog.allBindings.map { ($0.id, $0) })
    check(byId["view.toggleSidebar"]?.signature == .init(key: "b", modifiers: [.command]), "⌘B should toggle sidebar")
    check(byId["view.toggleTerminal"]?.signature == .init(key: "j", modifiers: [.command]), "⌘J should toggle terminal")
    check(byId["view.inspectDiff"]?.signature == .init(key: "d", modifiers: [.command]), "⌘D should inspect diff")
    check(byId["view.commandPalette"]?.signature == .init(key: "k", modifiers: [.command]), "⌘K should open command palette")
    check(byId["go.quickSwitcher"]?.signature == .init(key: "p", modifiers: [.command]), "⌘P should open quick switcher")
    check(byId["edit.find"]?.signature == .init(key: "f", modifiers: [.command]), "⌘F should find in conversation")
    check(byId["edit.findNext"]?.signature == .init(key: "g", modifiers: [.command]), "⌘G should find next")
    check(byId["edit.findPrevious"]?.signature == .init(key: "g", modifiers: [.command, .shift]), "⌘⇧G should find previous")
    check(byId["thread.toggleSettle"]?.signature == .init(key: "s", modifiers: [.command, .shift]), "⌘⇧S should toggle settle")
    check(byId["thread.togglePin"]?.signature == .init(key: "p", modifiers: [.command, .shift]), "⌘⇧P should toggle pin")
    check(byId["thread.selectModel"]?.signature == .init(key: "m", modifiers: [.command, .shift]), "⌘⇧M should open model picker")
    check(byId["thread.cycleEffort"]?.signature == .init(key: "e", modifiers: [.command, .shift]), "⌘⇧E should cycle reasoning effort")
    check(byId["view.approvalsInbox"]?.signature == .init(key: "a", modifiers: [.command, .shift]), "⌘⇧A should open approvals inbox")
    check(byId["go.back"]?.signature == .init(key: "[", modifiers: [.command]), "⌘[ should go back")
    check(byId["go.forward"]?.signature == .init(key: "]", modifiers: [.command]), "⌘] should go forward")
    check(byId["go.previousThread"]?.signature == .init(key: "[", modifiers: [.command, .shift]), "⌘⇧[ should go to previous thread")
    check(byId["go.nextThread"]?.signature == .init(key: "]", modifiers: [.command, .shift]), "⌘⇧] should go to next thread")
    for n in 1...9 {
        check(
            byId["go.thread\(n)"]?.signature == .init(key: "\(n)", modifiers: [.command]),
            "⌘\(n) should jump to thread \(n)"
        )
    }
    for (idx, id) in [
        "go.section.chat", "go.section.usage", "go.section.pullRequests",
        "go.section.issues", "go.section.workflows", "go.section.scheduledTasks",
    ].enumerated() {
        check(
            byId[id]?.signature == .init(key: "\(idx + 1)", modifiers: [.command, .control]),
            "⌃⌘\(idx + 1) should open section \(id)"
        )
    }
}

// 2. Verify ThreadNavigationHistory back/forward, deduplication, branch truncation, and skipping deleted threads.
do {
    var history = ThreadNavigationHistory(maxEntries: 5)
    let allValid: Set<String> = ["t1", "t2", "t3", "t4", "t5", "t6"]

    check(!history.canGoBack && !history.canGoForward, "Empty history cannot navigate")
    history.record("t1")
    history.record("t1") // duplicate ignored
    check(history.entries == ["t1"], "Consecutive duplicate thread IDs should not append")

    history.record("t2")
    history.record("t3")
    check(history.currentThreadId == "t3", "Cursor at latest thread")
    check(history.canGoBack(validThreadIds: allValid), "Can go back from t3")
    check(!history.canGoForward(validThreadIds: allValid), "Cannot go forward from tail")

    check(history.goBack(validThreadIds: allValid) == "t2", "Back to t2")
    check(history.goBack(validThreadIds: allValid) == "t1", "Back to t1")
    check(history.goBack(validThreadIds: allValid) == nil, "At start, back returns nil")
    check(history.goForward(validThreadIds: allValid) == "t2", "Forward to t2")

    // Recording a new thread while mid-history drops forward entries.
    history.record("t4")
    check(history.entries == ["t1", "t2", "t4"], "Forward branch replaced by new visit")
    check(!history.canGoForward(validThreadIds: allValid), "No forward history after new branch")

    // Skipping deleted/archived threads when going back.
    let withoutT2: Set<String> = ["t1", "t4"]
    check(history.goBack(validThreadIds: withoutT2) == "t1", "Back should skip missing t2 and land on t1")
    check(history.goForward(validThreadIds: withoutT2) == "t4", "Forward should skip missing t2 and land on t4")

    // Max capacity cap.
    history.record("t5")
    history.record("t6")
    history.record("t7")
    check(history.entries.count == 5, "History bounded to maxEntries")
    check(history.entries.last == "t7", "Latest thread retained")

    history.reset()
    check(history.entries.isEmpty && history.cursor == -1, "Reset clears history")
}

// 3. Verify ThreadSidebarNavigation ordering, ⌘1…9 jump, and ⌘⇧[ / ⌘⇧] wrap-around.
do {
    let ordered = ThreadSidebarNavigation.orderedThreadIds(
        pinnedIds: ["p1", "p2"],
        sectionThreadIds: ["a1", "p1", "a2", "p2", "a3"]
    )
    check(ordered == ["p1", "p2", "a1", "a2", "a3"], "Pinned first, deduplicated in sidebar order")

    check(ThreadSidebarNavigation.threadId(atOneBasedIndex: 1, orderedThreadIds: ordered) == "p1", "⌘1 -> p1")
    check(ThreadSidebarNavigation.threadId(atOneBasedIndex: 5, orderedThreadIds: ordered) == "a3", "⌘5 -> a3")
    check(ThreadSidebarNavigation.threadId(atOneBasedIndex: 6, orderedThreadIds: ordered) == nil, "⌘6 out of bounds")
    check(ThreadSidebarNavigation.threadId(atOneBasedIndex: 0, orderedThreadIds: ordered) == nil, "0 invalid")

    check(ThreadSidebarNavigation.adjacentThreadId(from: "p1", direction: 1, orderedThreadIds: ordered) == "p2", "Next from p1 -> p2")
    check(ThreadSidebarNavigation.adjacentThreadId(from: "a3", direction: 1, orderedThreadIds: ordered) == "p1", "Next wraps from last to first")
    check(ThreadSidebarNavigation.adjacentThreadId(from: "p1", direction: -1, orderedThreadIds: ordered) == "a3", "Prev wraps from first to last")
    check(ThreadSidebarNavigation.adjacentThreadId(from: nil, direction: 1, orderedThreadIds: ordered) == "p1", "Next with nil picks first")
    check(ThreadSidebarNavigation.adjacentThreadId(from: nil, direction: -1, orderedThreadIds: ordered) == "a3", "Prev with nil picks last")
}

// 4. Verify ReasoningEffortCycler.
do {
    check(ReasoningEffortCycler.nextChoiceIndex(currentIndex: 0, count: 4) == 1, "0 -> 1")
    check(ReasoningEffortCycler.nextChoiceIndex(currentIndex: 3, count: 4) == 0, "Wrap 3 -> 0")
    check(ReasoningEffortCycler.nextChoiceIndex(currentIndex: nil, count: 3) == 0, "nil -> 0")
    check(ReasoningEffortCycler.nextChoiceIndex(currentIndex: 0, count: 1) == nil, "Single option cannot cycle")
}

// 5. Verify WindowTitleFormatter.
do {
    let full = WindowTitleFormatter.format(
        threadTitle: "Fix Diff Split",
        projectTitle: "zxcz-code",
        branch: "feat/diff-split"
    )
    check(full.title == "Fix Diff Split", "Thread title used")
    check(full.subtitle == "zxcz-code › feat/diff-split", "Project and branch subtitle")

    let grid = WindowTitleFormatter.format(
        threadTitle: "Ignored",
        projectTitle: "zxcz-code",
        branch: "main",
        isGridMonitor: true
    )
    check(grid.title == "Grid Monitor" && grid.subtitle == "zxcz Code", "Grid monitor title")

    let empty = WindowTitleFormatter.format(threadTitle: nil, projectTitle: nil, branch: nil)
    check(empty.title == "zxcz Code" && empty.subtitle == "", "Fallback app title")
}

print("MenuCommands tests passed.")
