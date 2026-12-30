import Foundation

func check(_ condition: Bool, _ message: String) {
    if !condition {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

// 1. Per-turn diff scope resolution.
do {
    let turns: [UInt64] = [1, 2, 4, 7]
    let latest = DiffScopeChoice.latestTurn.turnRange(availableTurns: turns)
    check(latest?.from == 4 && latest?.to == 7, "Latest turn should diff from previous checkpoint (4 -> 7)")

    let firstTurn = DiffScopeChoice.turn(1).turnRange(availableTurns: turns)
    check(firstTurn?.from == 0 && firstTurn?.to == 1, "First turn should diff from 0 -> 1")

    let midTurn = DiffScopeChoice.turn(4).turnRange(availableTurns: turns)
    check(midTurn?.from == 2 && midTurn?.to == 4, "Turn 4 should diff from previous available checkpoint (2 -> 4)")

    check(DiffScopeChoice.allTurns.turnRange(availableTurns: turns) == nil, "All turns uses getFullThreadDiff")
    check(DiffScopeChoice.workingTree.turnRange(availableTurns: turns) == nil, "Working tree uses live git diff")
    check(DiffScopeChoice.latestTurn.turnRange(availableTurns: []) == nil, "Empty turns returns nil")
}

// 2. Side-by-side split pairing + whitespace-only muting.
do {
    let lines: [DiffLineInput] = [
        .init(kind: .context, oldLine: 1, newLine: 1, text: "func greet() {"),
        .init(kind: .removed, oldLine: 2, newLine: nil, text: "  let x = 1"),
        .init(kind: .removed, oldLine: 3, newLine: nil, text: "  oldLine()"),
        .init(kind: .added, oldLine: nil, newLine: 2, text: "    let x = 1"),
        .init(kind: .added, oldLine: nil, newLine: 3, text: "  newLine()"),
        .init(kind: .added, oldLine: nil, newLine: 4, text: "  extraLine()"),
        .init(kind: .context, oldLine: 4, newLine: 5, text: "}"),
    ]

    let normal = DiffSplitPairer.pair(lines, hideWhitespace: false)
    check(normal.count == 5, "Expected 5 split rows, got \(normal.count)")
    check(normal[0].left.kind == .context && normal[0].right.kind == .context, "Row 0 context")
    check(normal[1].left.kind == .removed && normal[1].right.kind == .added, "Row 1 paired edit")
    check(normal[2].left.kind == .removed && normal[2].right.kind == .added, "Row 2 paired edit")
    check(normal[3].left.kind == .empty && normal[3].right.kind == .added, "Row 3 right-only addition")
    check(normal[4].left.kind == .context && normal[4].right.kind == .context, "Row 4 closing context")

    let hideWS = DiffSplitPairer.pair(lines, hideWhitespace: true)
    check(hideWS[1].left.kind == .whitespaceMuted && hideWS[1].right.kind == .whitespaceMuted, "Whitespace-only edit muted")
    check(hideWS[2].left.kind == .removed && hideWS[2].right.kind == .added, "Real edit preserved")

    let mutedUnified = DiffSplitPairer.whitespaceMutedUnifiedIndices(lines)
    check(mutedUnified == Set([1, 3]), "Unified muted indices should match whitespace-only pair")
}

// 3. Compressed hierarchical file tree builder & flatten collapse.
do {
    let inputs: [DiffFileTreeInput<String>] = [
        .init(id: "f1", path: "Sources/ZxczMac/Diff/DiffInspectorView.swift", repository: nil, additions: 12, deletions: 4),
        .init(id: "f2", path: "Sources/ZxczMac/Diff/DiffPresentationLogic.swift", repository: nil, additions: 80, deletions: 0),
        .init(id: "f3", path: "README.md", repository: nil, additions: 2, deletions: 1),
    ]
    let tree = DiffFileTreeBuilder.build(inputs)
    check(tree.count == 2, "Expected 1 compressed folder + 1 root file, got \(tree.count)")
    check(tree[0].isFolder && tree[0].name == "Sources/ZxczMac/Diff", "Single-child chain compressed: \(tree[0].name)")
    check(!tree[1].isFolder && tree[1].name == "README.md", "Root file sorted after folders")

    let expanded = DiffFileTreeBuilder.flatten(tree, collapsedFolderIds: [])
    check(expanded.count == 4, "Expanded tree has 1 folder + 2 nested files + 1 root file")
    let expandedFileIDs = DiffFileTreeBuilder.visibleFileIDs(in: expanded)
    check(expandedFileIDs == ["f1", "f2", "f3"], "Visible file order should follow flattened tree order: \(expandedFileIDs)")
    check(
        DiffFileListNavigation.adjacentFileID(in: expandedFileIDs, selectedID: "f1", movingUp: false) == "f2",
        "Tree mode down arrow advances to next visible file"
    )

    let collapsed = DiffFileTreeBuilder.flatten(tree, collapsedFolderIds: [tree[0].id])
    check(collapsed.count == 2, "Collapsed folder hides its 2 nested files")
    let collapsedFileIDs = DiffFileTreeBuilder.visibleFileIDs(in: collapsed)
    check(collapsedFileIDs == ["f3"], "Collapsed folder files must be skipped by tree arrow navigation: \(collapsedFileIDs)")
    check(
        DiffFileListNavigation.adjacentFileID(in: collapsedFileIDs, selectedID: "f1", movingUp: false) == "f3",
        "Moving down when previously selected file is hidden inside a collapsed folder lands on first visible file"
    )
}

// 4. Flat diff file list keyboard navigation boundaries.
do {
    let empty: [String] = []
    check(DiffFileListNavigation.adjacentFileID(in: empty, selectedID: nil, movingUp: false) == nil, "Empty list returns nil")
    check(DiffFileListNavigation.adjacentFileID(in: empty, selectedID: "a", movingUp: true) == nil, "Empty list with stale selection returns nil")

    let ids = ["a", "b", "c"]
    check(DiffFileListNavigation.adjacentFileID(in: ids, selectedID: nil, movingUp: false) == "a", "Down with no selection picks first")
    check(DiffFileListNavigation.adjacentFileID(in: ids, selectedID: nil, movingUp: true) == "c", "Up with no selection picks last")
    check(DiffFileListNavigation.adjacentFileID(in: ids, selectedID: "missing", movingUp: false) == "a", "Down with missing selection picks first")
    check(DiffFileListNavigation.adjacentFileID(in: ids, selectedID: "a", movingUp: false) == "b", "Down moves from a to b")
    check(DiffFileListNavigation.adjacentFileID(in: ids, selectedID: "b", movingUp: true) == "a", "Up moves from b to a")
    check(DiffFileListNavigation.adjacentFileID(in: ids, selectedID: "a", movingUp: true) == "a", "Up clamps at first item")
    check(DiffFileListNavigation.adjacentFileID(in: ids, selectedID: "c", movingUp: false) == "c", "Down clamps at last item")
}

print("DiffPresentation tests passed.")
