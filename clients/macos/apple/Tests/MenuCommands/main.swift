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

// 6. Verify MenuShortcutResolver (#278: server keybinding overlay, last-wins precedence, and conflict safety).
do {
    let defaults = MenuShortcutResolver.resolve(serverRules: [])
    check(MenuShortcutResolver.duplicateGroups(in: defaults).isEmpty, "Defaults must have zero duplicates")
    let defaultMap = Dictionary(uniqueKeysWithValues: defaults.map { ($0.id, $0) })
    check(defaultMap["view.toggleTerminal"]?.displayShortcut == "⌘J", "Default toggle terminal is ⌘J")
    check(defaultMap["view.toggleTerminal"]?.isServerOverride == false, "Default is not marked as override")

    // Server override remaps terminal.toggle -> ⌘⇧T, ignores non-menu-context terminalFocus rule,
    // and rejects bare single-character keys without modifiers.
    let customRules: [ServerKeybindingRuleInput] = [
        .init(command: "terminal.toggle", key: "j", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, modKey: true, matchesMenuContext: true),
        .init(command: "terminal.toggle", key: "t", metaKey: false, ctrlKey: false, shiftKey: true, altKey: false, modKey: true, matchesMenuContext: true),
        .init(command: "diff.toggle", key: "d", metaKey: false, ctrlKey: false, shiftKey: true, altKey: false, modKey: true, matchesMenuContext: false),
        .init(command: "sidebar.toggle", key: "x", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, modKey: false, matchesMenuContext: true),
    ]
    let resolved = MenuShortcutResolver.resolve(serverRules: customRules)
    check(MenuShortcutResolver.duplicateGroups(in: resolved).isEmpty, "Resolved bindings must never duplicate shortcuts")
    let byId = Dictionary(uniqueKeysWithValues: resolved.map { ($0.id, $0) })
    check(byId["view.toggleTerminal"]?.displayShortcut == "⇧⌘T", "Last matching server rule should win for terminal.toggle")
    check(byId["view.toggleTerminal"]?.isServerOverride == true, "Remapped terminal.toggle must be marked as server override")
    // window.openThreadWindow's default ⌘⇧T was claimed by terminal.toggle -> unassigned cleanly instead of colliding.
    check(byId["window.openThreadWindow"]?.activeKey == nil, "Conflicting default must be unassigned")
    check(byId["window.openThreadWindow"]?.isConflictUnassigned == true, "Conflict flag must be set")
    // diff.toggle's non-menu-context rule was ignored -> stays default ⌘D.
    check(byId["view.inspectDiff"]?.displayShortcut == "⌘D", "Non-menu-context rule must not override menu shortcut")
    // sidebar.toggle's bare 'x' without modifiers was rejected -> stays default ⌘B.
    check(byId["view.toggleSidebar"]?.displayShortcut == "⌘B", "Bare single-letter key must be rejected")

    // Swapping two server-mapped shortcuts (terminal.toggle <-> commandPalette.toggle) succeeds without conflict.
    let swapped = MenuShortcutResolver.resolveById(serverRules: [
        .init(command: "terminal.toggle", key: "k", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, modKey: true, matchesMenuContext: true),
        .init(command: "commandPalette.toggle", key: "j", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, modKey: true, matchesMenuContext: true),
    ])
    check(swapped["view.toggleTerminal"]?.displayShortcut == "⌘K", "Swapped terminal.toggle -> ⌘K")
    check(swapped["view.commandPalette"]?.displayShortcut == "⌘J", "Swapped commandPalette.toggle -> ⌘J")
    check(MenuShortcutResolver.duplicateGroups(in: Array(swapped.values)).isEmpty, "Swapped shortcuts must have zero duplicates")
}

// 7. Verify AttentionTriageQueue urgency ranking, FIFO tie-break, cycling, and return-stack snap-back.
do {
    let candidates: [AttentionTriageQueue.Candidate] = [
        .init(threadId: "t-idle", hasDanger: false, hasPendingRequest: false, updatedAt: "2026-12-29T01:00:00Z"),
        .init(threadId: "t-new-approval", hasDanger: false, hasPendingRequest: true, updatedAt: "2026-12-29T03:00:00Z"),
        .init(threadId: "t-old-approval", hasDanger: false, hasPendingRequest: true, updatedAt: "2026-12-29T02:00:00Z"),
        .init(threadId: "t-danger", hasDanger: true, hasPendingRequest: false, updatedAt: "2026-12-29T04:00:00Z"),
    ]
    let ranked = AttentionTriageQueue.rankedThreadIds(from: candidates)
    check(ranked == ["t-danger", "t-old-approval", "t-new-approval"], "Danger first, then oldest waiting FIFO: got \(ranked)")

    var returnId: String?
    let firstJump = AttentionTriageQueue.nextTarget(currentThreadId: "t-idle", rankedIds: ranked, direction: 1, returnThreadId: &returnId)
    check(firstJump == "t-danger" && returnId == "t-idle", "First jump targets most urgent thread and remembers origin")
    let secondJump = AttentionTriageQueue.nextTarget(currentThreadId: "t-danger", rankedIds: ranked, direction: 1, returnThreadId: &returnId)
    check(secondJump == "t-old-approval" && returnId == "t-idle", "Second jump cycles to oldest approval preserving return stack")
    let snapBack = AttentionTriageQueue.nextTarget(currentThreadId: "t-old-approval", rankedIds: [], direction: 1, returnThreadId: &returnId)
    check(snapBack == "t-idle" && returnId == nil, "When all attention cleared, next cycle snaps back to original thread")
}

print("MenuCommands tests passed.")
