import Foundation

// 1. Thread detail worktree takes priority over both sidebar worktree and project root.
let fromDetail = ThreadCheckoutResolver.resolve(
    hasThreadMetadata: true,
    detailWorktreePath: "/repo/.worktrees/detail-branch",
    sidebarWorktreePath: "/repo/.worktrees/sidebar-branch",
    projectWorkspaceRoot: "/repo"
)
precondition(fromDetail == ThreadCheckoutTarget(path: "/repo/.worktrees/detail-branch", isWorktree: true))

// 2. Sidebar worktree takes priority over project root before detail has loaded.
let fromSidebar = ThreadCheckoutResolver.resolve(
    hasThreadMetadata: true,
    detailWorktreePath: nil,
    sidebarWorktreePath: "/repo/.worktrees/sidebar-branch",
    projectWorkspaceRoot: "/repo"
)
precondition(fromSidebar == ThreadCheckoutTarget(path: "/repo/.worktrees/sidebar-branch", isWorktree: true))

// 3. Non-worktree thread with known metadata resolves project root.
let fromProjectRoot = ThreadCheckoutResolver.resolve(
    hasThreadMetadata: true,
    detailWorktreePath: nil,
    sidebarWorktreePath: nil,
    projectWorkspaceRoot: "/repo"
)
precondition(fromProjectRoot == ThreadCheckoutTarget(path: "/repo", isWorktree: false))

// 4. Missing thread metadata must NOT silently fall back to a project root.
let missingMetadata = ThreadCheckoutResolver.resolve(
    hasThreadMetadata: false,
    detailWorktreePath: nil,
    sidebarWorktreePath: nil,
    projectWorkspaceRoot: "/repo"
)
precondition(missingMetadata == nil)

// 5. Empty/whitespace paths resolve as unavailable (nil).
let blankPaths = ThreadCheckoutResolver.resolve(
    hasThreadMetadata: true,
    detailWorktreePath: "   ",
    sidebarWorktreePath: "\n",
    projectWorkspaceRoot: "  "
)
precondition(blankPaths == nil)

print("Thread checkout resolver tests passed.")
