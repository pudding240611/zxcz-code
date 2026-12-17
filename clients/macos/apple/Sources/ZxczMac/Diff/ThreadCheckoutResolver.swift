import Foundation

struct ThreadCheckoutTarget: Equatable, Sendable {
    let path: String
    let isWorktree: Bool
}

enum ThreadCheckoutResolver {
    /// Resolves the checkout directory for a thread, prioritizing the thread's linked worktree
    /// over the project root. Returns `nil` when the intended checkout is unavailable so Git,
    /// terminal, and file-search actions stay disabled rather than mutating the wrong checkout.
    static func resolve(
        hasThreadMetadata: Bool,
        detailWorktreePath: String?,
        sidebarWorktreePath: String?,
        projectWorkspaceRoot: String?
    ) -> ThreadCheckoutTarget? {
        if let worktree = normalizedPath(detailWorktreePath) {
            return ThreadCheckoutTarget(path: worktree, isWorktree: true)
        }
        if let worktree = normalizedPath(sidebarWorktreePath) {
            return ThreadCheckoutTarget(path: worktree, isWorktree: true)
        }
        guard hasThreadMetadata, let root = normalizedPath(projectWorkspaceRoot) else {
            return nil
        }
        return ThreadCheckoutTarget(path: root, isWorktree: false)
    }

    static func normalizedPath(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
