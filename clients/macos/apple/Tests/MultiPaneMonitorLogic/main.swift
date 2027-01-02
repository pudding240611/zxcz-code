import Foundation

private func makeThread(
    id: String,
    projectId: String = "p1",
    title: String? = nil,
    branch: String? = "main",
    live: Bool = false,
    pending: Bool = false,
    unread: Bool = false,
    family: Bool = false,
    updatedAt: String = "2026-12-26T00:00:00Z",
    archived: Bool = false
) -> MultiPaneThreadDescriptor {
    MultiPaneThreadDescriptor(
        id: id,
        projectId: projectId,
        title: title ?? "Thread \(id)",
        branch: branch,
        isLiveRun: live,
        hasPendingRequest: pending,
        isUnread: unread,
        hasFamilyRelation: family,
        updatedAt: updatedAt,
        archived: archived
    )
}

// 1. Viewport card height fitting (eliminates dead bottom space on full screens, respects floor on small windows)
do {
    let fitted2x2 = MultiPaneLayoutPreset.grid2x2.cardHeight(viewportHeight: 900, spacing: 12, padding: 12)
    precondition(fitted2x2 == 432, "Expected 2x2 to split 900pt viewport cleanly into 432pt rows, got \(fitted2x2)")

    let small2x2 = MultiPaneLayoutPreset.grid2x2.cardHeight(viewportHeight: 400, spacing: 12, padding: 12)
    precondition(small2x2 == MultiPaneLayoutPreset.grid2x2.minCardHeight, "Expected small viewport to clamp to minCardHeight")

    let fitted2Col = MultiPaneLayoutPreset.twoCol.cardHeight(viewportHeight: 820, spacing: 12, padding: 12)
    precondition(fitted2Col == 796, "Expected 2-Col to fill full viewport height, got \(fitted2Col)")
}

// 2. Sorting priority, filtering, slot resolution, and family/adjacent pinning
do {
    let tIdle = makeThread(id: "idle", updatedAt: "2026-12-26T03:00:00Z")
    let tUnread = makeThread(id: "unread", unread: true, updatedAt: "2026-12-26T01:00:00Z")
    let tLive = makeThread(id: "live", projectId: "p2", branch: "feat/grid", live: true, family: true, updatedAt: "2026-12-26T01:00:00Z")
    let tPending = makeThread(id: "pending", pending: true, updatedAt: "2026-12-26T00:30:00Z")
    let tArchived = makeThread(id: "archived", pending: true, archived: true)

    let sorted = MultiPaneSlotPlanner.sortCandidates([tIdle, tUnread, tLive, tPending, tArchived])
    precondition(sorted.map(\.id) == ["pending", "live", "unread", "idle"], "Expected priority order pending > live > unread > idle")

    let runningOnly = MultiPaneSlotPlanner.filterCandidates(sorted, mode: .running, projectId: nil, query: "")
    precondition(runningOnly.map(\.id) == ["live"])

    let familyOnly = MultiPaneSlotPlanner.filterCandidates(sorted, mode: .families, projectId: nil, query: "")
    precondition(familyOnly.map(\.id) == ["live"])

    let branchQuery = MultiPaneSlotPlanner.filterCandidates(sorted, mode: .all, projectId: "p2", query: "feat/grid")
    precondition(branchQuery.map(\.id) == ["live"])

    let byId = Dictionary(uniqueKeysWithValues: sorted.map { ($0.id, $0) })
    let slots = MultiPaneSlotPlanner.resolveSlots(
        slotCount: 4,
        pinnedSlotIds: [1: "idle"],
        allById: byId,
        filteredPool: sorted
    )
    precondition(slots == ["pending", "idle", "live", "unread"], "Pinned slot 1 should hold 'idle' without duplicating it")

    let familyPins = MultiPaneSlotPlanner.assignFamilyToSlots(
        rootId: "live",
        familyIds: ["child-1", "live", "child-2", "child-3"],
        slotCount: 4
    )
    precondition(familyPins == [0: "live", 1: "child-1", 2: "child-2", 3: "child-3"])

    let adjacent = MultiPaneSlotPlanner.pinRelatedAdjacent(
        relatedId: "child-9",
        fromSlot: 0,
        slotCount: 4,
        currentPins: [0: "live"]
    )
    precondition(adjacent[0] == "live" && adjacent[1] == "child-9", "Child should pin to adjacent slot without replacing parent")
}

// 3. Transcript condensing & latest assistant summary extraction
do {
    let rows = [
        MultiPaneRowInput(id: "r1", itemType: "user_message", title: nil, text: "Check failing tests", detail: nil, status: nil, streaming: false),
        MultiPaneRowInput(id: "r2", itemType: "command_execution", title: "cargo test", text: "running...", detail: nil, status: "completed", streaming: false),
        MultiPaneRowInput(id: "r3", itemType: "file_change", title: "Edit lib.rs", text: "+12 -3", detail: nil, status: "completed", streaming: false),
        MultiPaneRowInput(id: "r4", itemType: "command_execution", title: "swift build", text: "building", detail: nil, status: "running", streaming: true),
        MultiPaneRowInput(id: "r5", itemType: "assistant_message", title: nil, text: "Fixed the root cause and verified.", detail: nil, status: "completed", streaming: false),
    ]
    let condensed = MultiPaneTranscriptCondenser.condense(rows, maxEntries: 10)
    precondition(condensed.count == 4, "Two completed activity rows should collapse into one while keeping live step separate, got \(condensed.count)")
    precondition(condensed[0].kind == .userMessage)
    precondition(condensed[1].kind == .activity && condensed[1].groupedCount == 2)
    precondition(condensed[2].kind == .activity && condensed[2].streaming && condensed[2].groupedCount == 1)
    precondition(condensed[3].kind == .assistantMessage)

    let summary = MultiPaneTranscriptCondenser.latestAssistantSummary(from: rows)
    precondition(summary == "Fixed the root cause and verified.")
}

// 4. Cross-thread relay and watch directive builders
do {
    let relay = MultiPaneCrossThreadComposer.buildRelayMessage(
        sourceThreadId: "thread-a",
        sourceTitle: "Runner Protocol Fix",
        sourceBranch: "feat/proto",
        excerpt: "Line 1\nLine 2",
        customNote: "Apply the matching client update."
    )
    precondition(relay.contains("Runner Protocol Fix"))
    precondition(relay.contains("`thread-a`"))
    precondition(relay.contains("(branch: `feat/proto`)"))
    precondition(relay.contains("> Line 1\n> Line 2"))
    precondition(relay.contains("Apply the matching client update."))

    let watch = MultiPaneCrossThreadComposer.buildWatchInstruction(
        sourceThreadId: "thread-a",
        sourceTitle: "Runner Protocol Fix",
        followUpGoal: "run integration tests."
    )
    precondition(watch.contains("`thread_watch`"))
    precondition(watch.contains("`thread-a`"))
    precondition(watch.contains("run integration tests."))
}

// 5. Spatial arrow-key grid navigation
do {
    precondition(MultiPaneSpatialNavigator.nextSlot(from: nil, direction: .right, columns: 2, slotCount: 4) == 0)
    precondition(MultiPaneSpatialNavigator.nextSlot(from: 0, direction: .right, columns: 2, slotCount: 4) == 1)
    precondition(MultiPaneSpatialNavigator.nextSlot(from: 0, direction: .down, columns: 2, slotCount: 4) == 2)
    precondition(MultiPaneSpatialNavigator.nextSlot(from: 3, direction: .up, columns: 2, slotCount: 4) == 1)
    precondition(MultiPaneSpatialNavigator.nextSlot(from: 3, direction: .left, columns: 2, slotCount: 4) == 2)
    precondition(MultiPaneSpatialNavigator.nextSlot(from: 0, direction: .left, columns: 2, slotCount: 4) == 0)
}

// 6. Concurrent same-checkout file-edit conflict detector
do {
    let now: TimeInterval = 1_000
    let activities = [
        ThreadFileEditActivity(threadId: "t1", workspaceRoot: "/repo/app/", filePath: "./Sources/Core.swift", timestamp: 950),
        ThreadFileEditActivity(threadId: "t2", workspaceRoot: "/repo/app", filePath: "Sources/Core.swift", timestamp: 980),
        // Different checkout (worktree) should NOT conflict
        ThreadFileEditActivity(threadId: "t3", workspaceRoot: "/repo/app-wt", filePath: "Sources/Core.swift", timestamp: 990),
        // Old edit outside 5-minute window should NOT conflict
        ThreadFileEditActivity(threadId: "t4", workspaceRoot: "/repo/app", filePath: "Sources/Old.swift", timestamp: 200),
        ThreadFileEditActivity(threadId: "t1", workspaceRoot: "/repo/app", filePath: "Sources/Old.swift", timestamp: 990),
    ]
    let conflicts = ConcurrentFileConflictDetector.detect(activities: activities, windowSeconds: 300, now: now)
    precondition(conflicts.count == 1, "Expected exactly 1 conflict, got \(conflicts.count)")
    precondition(conflicts[0].filePath == "Sources/Core.swift")
    precondition(conflicts[0].threadIds == ["t1", "t2"])
    precondition(ConcurrentFileConflictDetector.extractFilePath(from: "Edited Sources/App.swift (+10 -2)") == "Sources/App.swift")
}

// 7. Immutable WorkbenchSplitTree ratio clamping & equal-split reset
do {
    let tree: WorkbenchSplitTree<String> = .split(direction: .horizontal, ratio: 0.56, first: .leaf("primary"), second: .leaf("secondary"))
    let clamped = tree.updatingRootRatio(0.95)
    precondition(clamped.rootRatio == WorkbenchSplitTree<String>.maxRatio)
    let equal = clamped.equalized()
    precondition(equal.rootRatio == 0.5)
    let leftW = WorkbenchSplitTree<String>.resolvedPrimaryWidth(totalWidth: 1001, ratio: 0.5, dividerWidth: 1, minPrimary: 360, minSecondary: 320)
    precondition(leftW == 500)
}

print("MultiPaneMonitorLogic tests passed.")
