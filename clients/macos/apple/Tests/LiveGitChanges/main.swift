import Foundation

/// A gate backed by CheckedContinuation so Task cancellation does not unblock it early,
/// matching detached blocking FFI RPCs that return after a checkout switch completes.
private final class UncancellableGate: @unchecked Sendable {
    private let lock = NSLock()
    private var started = false
    private var released = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func waitUntilStarted() async {
        await withCheckedContinuation { cont in
            let resumeNow: Bool = lock.withLock {
                if started { return true }
                startWaiters.append(cont)
                return false
            }
            if resumeNow { cont.resume() }
        }
    }

    func wait() async {
        let toWake: [CheckedContinuation<Void, Never>] = lock.withLock {
            started = true
            let w = startWaiters
            startWaiters.removeAll()
            return w
        }
        for w in toWake { w.resume() }

        await withCheckedContinuation { cont in
            let resumeNow: Bool = lock.withLock {
                if released { return true }
                releaseWaiters.append(cont)
                return false
            }
            if resumeNow { cont.resume() }
        }
    }

    func finish() {
        let toWake: [CheckedContinuation<Void, Never>] = lock.withLock {
            released = true
            let w = releaseWaiters
            releaseWaiters.removeAll()
            return w
        }
        for w in toWake { w.resume() }
    }
}

@MainActor private func checkStaleDiffAndRefsAcrossSameVisitCheckoutChange() async {
    let controller = LiveGitChangesController<String, String>(workspaceRoot: "/repo/main")
    let diffGateA = UncancellableGate()
    let refsGateA = UncancellableGate()
    var diffAResumed = false
    var refsAResumed = false

    // Start A's live diff and refs requests; hold both in flight.
    let diffTaskA = controller.refreshLiveDiff(sourceKind: "working-tree") { cwd, kind in
        precondition(cwd == "/repo/main" && kind == "working-tree")
        await diffGateA.wait()
        diffAResumed = true
        return "diff-from-A"
    }!
    let refsTaskA = controller.loadRefs(force: true) { cwd in
        precondition(cwd == "/repo/main")
        await refsGateA.wait()
        refsAResumed = true
        return ["main", "stale-A"]
    }!

    await diffGateA.waitUntilStarted()
    await refsGateA.waitUntilStarted()
    precondition(controller.isLoadingLive)

    // Switch checkout path from A to B within the same visit/controller instance.
    controller.setWorkspaceRoot("/repo/.worktrees/feat-b")
    precondition(controller.workspaceRoot == "/repo/.worktrees/feat-b")
    precondition(controller.liveDiff == nil && !controller.isLoadingLive && controller.gitRefs.isEmpty)

    // Complete B's diff and refs while A is still in flight.
    let diffTaskB = controller.refreshLiveDiff(sourceKind: "working-tree") { cwd, _ in
        precondition(cwd == "/repo/.worktrees/feat-b")
        return "diff-from-B"
    }!
    let refsTaskB = controller.loadRefs(force: true) { cwd in
        precondition(cwd == "/repo/.worktrees/feat-b")
        return ["feat/b"]
    }!
    await diffTaskB.value
    await refsTaskB.value
    precondition(!diffAResumed && !refsAResumed, "A must still be in flight after B completes")
    precondition(controller.liveDiff == "diff-from-B")
    precondition(controller.gitRefs == ["feat/b"])
    precondition(!controller.isLoadingLive && controller.liveError == nil)

    // Now complete A's delayed responses; B's state must remain intact.
    diffGateA.finish()
    refsGateA.finish()
    await diffTaskA.value
    await refsTaskA.value
    precondition(diffAResumed && refsAResumed)
    precondition(controller.liveDiff == "diff-from-B", "stale diff A overwrote B: \(String(describing: controller.liveDiff))")
    precondition(controller.gitRefs == ["feat/b"], "stale refs A overwrote B: \(controller.gitRefs)")
    precondition(!controller.isLoadingLive && controller.liveError == nil)
}

@MainActor private func checkStaleSwitchBranchRefsCannotOverwriteNewCheckout() async {
    let controller = LiveGitChangesController<String, String>(workspaceRoot: "/repo/main")
    let switchRefsGateA = UncancellableGate()
    var switchRefsAResumed = false
    var refreshedAfterSwitchA = false

    // Start a branch switch on A where switchRef finishes quickly but the follow-up fetchRefs hangs.
    let switchTaskA = controller.switchBranch(
        cwd: "/repo/main",
        refName: "old-branch",
        switchRef: { _, _ in },
        fetchRefs: { cwd in
            precondition(cwd == "/repo/main")
            await switchRefsGateA.wait()
            switchRefsAResumed = true
            return ["old-branch"]
        },
        onSwitched: {
            refreshedAfterSwitchA = true
        }
    )!

    await switchRefsGateA.waitUntilStarted()
    precondition(controller.isGitBusy)

    // Switch checkout to B while A's post-switch fetchRefs is still awaiting.
    controller.setWorkspaceRoot("/repo/.worktrees/feat-b")
    precondition(!controller.isGitBusy && controller.gitStatusNote == nil && controller.gitRefs.isEmpty)

    let refsTaskB = controller.loadRefs(force: true) { _ in ["feat/b"] }!
    await refsTaskB.value
    precondition(!switchRefsAResumed)
    precondition(controller.gitRefs == ["feat/b"])

    // Release A's delayed fetchRefs (DiffInspectorView line 404 path).
    switchRefsGateA.finish()
    await switchTaskA.value
    precondition(switchRefsAResumed)
    precondition(controller.gitRefs == ["feat/b"], "stale switchBranch refs overwrote B: \(controller.gitRefs)")
    precondition(controller.gitStatusNote == nil)
    precondition(!controller.isGitBusy)
    precondition(!refreshedAfterSwitchA)
}

@MainActor private func checkStaleErrorAndModeSwitchDoNotOverwriteNewerResult() async {
    let controller = LiveGitChangesController<String, String>(workspaceRoot: "/repo/.worktrees/feat-b")
    let slowWorkingTree = UncancellableGate()
    var firstResumed = false

    let first = controller.refreshLiveDiff(sourceKind: "working-tree") { _, _ in
        await slowWorkingTree.wait()
        firstResumed = true
        throw NSError(domain: "git-test", code: 1, userInfo: [NSLocalizedDescriptionKey: "stale error"])
    }!
    await slowWorkingTree.waitUntilStarted()

    let second = controller.refreshLiveDiff(sourceKind: "branch-range") { _, kind in
        precondition(kind == "branch-range")
        return "branch-diff"
    }!
    await second.value
    precondition(!firstResumed)
    precondition(controller.liveDiff == "branch-diff" && controller.liveError == nil && !controller.isLoadingLive)

    slowWorkingTree.finish()
    await first.value
    precondition(firstResumed)
    precondition(controller.liveDiff == "branch-diff")
    precondition(controller.liveError == nil)
    precondition(!controller.isLoadingLive)
}

await checkStaleDiffAndRefsAcrossSameVisitCheckoutChange()
await checkStaleSwitchBranchRefsCannotOverwriteNewCheckout()
await checkStaleErrorAndModeSwitchDoNotOverwriteNewerResult()
print("Live Git changes generation isolation tests passed.")
