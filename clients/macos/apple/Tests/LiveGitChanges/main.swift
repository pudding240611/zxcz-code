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

@MainActor private func checkSubRepoDiscoverySelectionAndFallback() async {
    let controller = LiveGitChangesController<String, String>(workspaceRoot: "/remote/workspace")
    controller.liveDiff = "stale-root-diff"
    controller.gitRefs = ["stale-branch"]
    var changedCount = 0

    let t1 = controller.refreshSubRepos(
        fetch: { root in
            precondition(root == "/remote/workspace")
            return VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: "frontend", branch: "main", clean: false, dirtyCount: 2),
                    VcsSubRepoSummary(path: "services/api", branch: "dev", clean: true, dirtyCount: 0),
                ],
                truncated: true
            )
        },
        onEffectiveRootChanged: { changedCount += 1 }
    )!
    await t1.value
    precondition(!controller.isRootRepo)
    precondition(controller.isViewingSubRepo)
    precondition(controller.selectedSubRepoPath == "frontend")
    precondition(controller.workspaceRoot == "/remote/workspace/frontend")
    precondition(controller.subReposTruncated)
    precondition(controller.liveDiff == nil && controller.gitRefs.isEmpty)
    precondition(changedCount == 1)

    // Switch sub-repo clears stale diff and updates effective workspaceRoot.
    controller.liveDiff = "frontend-diff"
    precondition(controller.selectSubRepo("services/api"))
    precondition(controller.workspaceRoot == "/remote/workspace/services/api")
    precondition(controller.liveDiff == nil)

    // Selected sub-repo disappears -> falls back to remaining first sub-repo.
    let t2 = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: "frontend", branch: "main", clean: true, dirtyCount: 0),
                ],
                truncated: false
            )
        },
        onEffectiveRootChanged: { changedCount += 1 }
    )!
    await t2.value
    precondition(controller.selectedSubRepoPath == "frontend")
    precondition(controller.workspaceRoot == "/remote/workspace/frontend")
    precondition(!controller.subReposTruncated)
    precondition(changedCount == 2)

    // Root becomes a repo -> resets back to root workspace cleanly.
    var summaryChangedCount = 0
    // Same selected sub-repo changes branch or dirty count -> fires onSubRepoSummaryChanged.
    let tBranch = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: "frontend", branch: "feat/sync", clean: false, dirtyCount: 3),
                ],
                truncated: false
            )
        },
        onEffectiveRootChanged: { changedCount += 1 },
        onSubRepoSummaryChanged: { summaryChangedCount += 1 }
    )!
    await tBranch.value
    precondition(controller.selectedSubRepoBranch == "feat/sync")
    precondition(controller.selectedSubRepoSummary?.dirtyCount == 3)
    precondition(!controller.isRefreshingSubRepos)
    precondition(changedCount == 2)
    precondition(summaryChangedCount == 1)

    // Unchanged sub-repo summary does not re-fire onSubRepoSummaryChanged.
    let tSame = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: "frontend", branch: "feat/sync", clean: false, dirtyCount: 3),
                ],
                truncated: false
            )
        },
        onEffectiveRootChanged: { changedCount += 1 },
        onSubRepoSummaryChanged: { summaryChangedCount += 1 }
    )!
    await tSame.value
    precondition(summaryChangedCount == 1)

    // Transient nil fetch clears isRefreshingSubRepos while preserving existing sub-repo state.
    let tNil = controller.refreshSubRepos(fetch: { _ in nil })!
    await tNil.value
    precondition(!controller.isRefreshingSubRepos)
    precondition(controller.selectedSubRepoBranch == "feat/sync")

    let t3 = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(isRootRepo: true, subRepos: [], truncated: false)
        },
        onEffectiveRootChanged: { changedCount += 1 }
    )!
    await t3.value
    precondition(controller.isRootRepo)
    precondition(!controller.isViewingSubRepo)
    precondition(controller.selectedSubRepoPath == nil)
    precondition(controller.workspaceRoot == "/remote/workspace")
    precondition(changedCount == 3)

    // Stale sub-repo discovery after setRootWorkspace is discarded.
    let staleGate = UncancellableGate()
    let staleTask = controller.refreshSubRepos { _ in
        await staleGate.wait()
        return VcsSubRepoDiscovery(
            isRootRepo: false,
            subRepos: [VcsSubRepoSummary(path: "ghost", branch: "main", clean: true, dirtyCount: 0)],
            truncated: false
        )
    }!
    await staleGate.waitUntilStarted()
    controller.setRootWorkspace("/remote/other")
    staleGate.finish()
    await staleTask.value
    precondition(controller.workspaceRoot == "/remote/other")
    precondition(controller.subRepos.isEmpty)
    precondition(controller.selectedSubRepoPath == nil)
}

@MainActor private func checkSubRepoPathSanitizationAndDeduplication() async {
    typealias Controller = LiveGitChangesController<String, String>
    let rejected = [
        "", "   ", ".", "..", "../escape", "a/../b", "./sub", "a/./b", "/abs", "/services/api",
        "C:foo", "C:/abs", "foo:bar", "sub\\win", "sub\u{0000}evil", "sub\u{001F}evil",
        "sub\u{007F}evil", "sub\nevil", "sub\tevil", "a//b", ".git", ".GIT", "apps/.git", ".git/hooks",
        "a/b/c/d/e/f/g/h/i", String(repeating: "a", count: 257), String(repeating: "\u{4E2D}", count: 86),
        "../\u{0301}escape", "/\u{0301}abs",
    ]
    for path in rejected {
        precondition(Controller.normalizeSafeSubRepoPath(path) == nil, "expected rejection for \(path)")
        precondition(Controller.joinSubRepoPath(root: "/remote/workspace", subRepo: path) == nil)
    }
    precondition(Controller.normalizeSafeSubRepoPath("%2e%2e") == "%2e%2e")
    precondition(Controller.normalizeSafeSubRepoPath("\u{0085}repo") == "\u{0085}repo")
    precondition(Controller.normalizeSafeSubRepoPath("\u{0009}  services/api/ \u{FEFF}") == "services/api")
    precondition(Controller.normalizeSafeSubRepoPath("a/b/c/d/e/f/g/h") == "a/b/c/d/e/f/g/h")
    precondition(Controller.normalizeSafeSubRepoPath(String(repeating: "a", count: 256)) != nil)
    precondition(Controller.normalizeSafeSubRepoPath(String(repeating: "\u{4E2D}", count: 85) + "a") != nil)
    precondition(Controller.normalizeSafeSubRepoPath("services/api/") == "services/api")
    precondition(Controller.normalizeSafeSubRepoPath("  packages/web/app/  ") == "packages/web/app")
    precondition(Controller.normalizeSafeSubRepoPath("..api") == "..api")
    precondition(
        Controller.joinSubRepoPath(root: "/remote/workspace/", subRepo: "services/api/")
            == "/remote/workspace/services/api"
    )

    let controller = Controller(workspaceRoot: "/remote/workspace/")
    let tSanitize = controller.refreshSubRepos { _ in
        VcsSubRepoDiscovery(
            isRootRepo: false,
            subRepos: [
                VcsSubRepoSummary(path: "../escape", branch: "evil", clean: true, dirtyCount: 0),
                VcsSubRepoSummary(path: "C:foo", branch: "evil", clean: true, dirtyCount: 0),
                VcsSubRepoSummary(path: "apps/.git", branch: "evil", clean: true, dirtyCount: 0),
                VcsSubRepoSummary(path: "services/api/", branch: "main", clean: false, dirtyCount: 2),
                VcsSubRepoSummary(path: "services/api", branch: "dup", clean: true, dirtyCount: 0),
                VcsSubRepoSummary(path: "frontend", branch: "dev", clean: true, dirtyCount: 0),
            ],
            truncated: false
        )
    }!
    await tSanitize.value
    precondition(controller.subRepos.map(\.path) == ["services/api", "frontend"])
    precondition(controller.selectedSubRepoPath == "services/api")
    precondition(controller.selectedSubRepoBranch == "main")
    precondition(controller.selectedSubRepoSummary?.dirtyCount == 2)
    precondition(controller.workspaceRoot == "/remote/workspace/services/api")
    precondition(!controller.selectSubRepo("../escape"))
    precondition(!controller.selectSubRepo("services/api/"))
    precondition(controller.selectSubRepo("frontend/"))
    precondition(controller.selectedSubRepoPath == "frontend")
    precondition(controller.workspaceRoot == "/remote/workspace/frontend")

    let tAllInvalid = controller.refreshSubRepos { _ in
        VcsSubRepoDiscovery(
            isRootRepo: false,
            subRepos: [
                VcsSubRepoSummary(path: "../escape", branch: "evil", clean: true, dirtyCount: 0),
                VcsSubRepoSummary(path: ".git", branch: "evil", clean: true, dirtyCount: 0),
            ],
            truncated: false
        )
    }!
    await tAllInvalid.value
    precondition(controller.subRepos.isEmpty)
    precondition(controller.selectedSubRepoPath == nil)
    precondition(controller.workspaceRoot == "/remote/workspace/")

    // Distinct UTF-8 spellings (NFC vs NFD) must not collapse under Swift canonical String equality.
    let nfc = "caf\u{00E9}"
    let nfd = "cafe\u{0301}"
    var unicodeRootChanges = 0
    let tUnicode = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: nfc, branch: "nfc", clean: true, dirtyCount: 0),
                    VcsSubRepoSummary(path: nfd, branch: "nfd", clean: false, dirtyCount: 1),
                ],
                truncated: false
            )
        },
        onEffectiveRootChanged: { unicodeRootChanges += 1 }
    )!
    await tUnicode.value
    precondition(controller.subRepos.count == 2)
    precondition(controller.subRepos[0].id != controller.subRepos[1].id)
    precondition(controller.isSubRepoSelected(nfc) && !controller.isSubRepoSelected(nfd))
    precondition(controller.selectedSubRepoBranch == "nfc")
    precondition(controller.selectSubRepo(nfd))
    precondition(controller.isSubRepoSelected(nfd) && !controller.isSubRepoSelected(nfc))
    precondition(controller.selectedSubRepoBranch == "nfd")
    precondition(Controller.pathsEqualExactUTF8(controller.workspaceRoot, "/remote/workspace/\(nfd)"))
    precondition(!controller.selectSubRepo(nfd))

    let tUnicodeFallback = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: nfc, branch: "nfc", clean: true, dirtyCount: 0),
                ],
                truncated: false
            )
        },
        onEffectiveRootChanged: { unicodeRootChanges += 1 }
    )!
    await tUnicodeFallback.value
    precondition(controller.isSubRepoSelected(nfc))
    precondition(Controller.pathsEqualExactUTF8(controller.workspaceRoot, "/remote/workspace/\(nfc)"))
    precondition(unicodeRootChanges == 2)
}

@MainActor private func checkSubRepoHistoryCapabilityTransitions() async {
    let controller = LiveGitChangesController<String, String>(workspaceRoot: "/remote/workspace")
    precondition(!controller.subRepoHistorySupported && !controller.isSubRepoHistoryLimited)

    // Legacy runner (historySupported omitted / false) marks sub-repo history as limited.
    let tLegacy = controller.refreshSubRepos { _ in
        VcsSubRepoDiscovery(
            isRootRepo: false,
            subRepos: [
                VcsSubRepoSummary(path: "frontend", branch: "main", clean: false, dirtyCount: 1),
            ],
            truncated: false
        )
    }!
    await tLegacy.value
    precondition(controller.isViewingSubRepo)
    precondition(!controller.subRepoHistorySupported)
    precondition(controller.isSubRepoHistoryLimited)

    // Capable runner advertises historySupported = true -> unlocks sub-repo branch diff and fires summary change.
    var summaryChanges = 0
    let tCapable = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: "frontend", branch: "main", clean: false, dirtyCount: 1),
                ],
                truncated: false,
                historySupported: true
            )
        },
        onSubRepoSummaryChanged: { summaryChanges += 1 }
    )!
    await tCapable.value
    precondition(controller.subRepoHistorySupported)
    precondition(!controller.isSubRepoHistoryLimited)
    precondition(summaryChanges == 1)

    // Downgrade back to historySupported = false re-limits history and notifies view to fall back.
    let tDowngrade = controller.refreshSubRepos(
        fetch: { _ in
            VcsSubRepoDiscovery(
                isRootRepo: false,
                subRepos: [
                    VcsSubRepoSummary(path: "frontend", branch: "main", clean: false, dirtyCount: 1),
                ],
                truncated: false,
                historySupported: false
            )
        },
        onSubRepoSummaryChanged: { summaryChanges += 1 }
    )!
    await tDowngrade.value
    precondition(!controller.subRepoHistorySupported)
    precondition(controller.isSubRepoHistoryLimited)
    precondition(summaryChanges == 2)

    // Re-enable then reset workspace root -> historySupported resets cleanly to false.
    let tReenable = controller.refreshSubRepos { _ in
        VcsSubRepoDiscovery(
            isRootRepo: false,
            subRepos: [
                VcsSubRepoSummary(path: "frontend", branch: "main", clean: false, dirtyCount: 1),
            ],
            truncated: false,
            historySupported: true
        )
    }!
    await tReenable.value
    precondition(controller.subRepoHistorySupported)

    controller.setRootWorkspace("/remote/other-workspace")
    precondition(!controller.subRepoHistorySupported)
    precondition(!controller.isSubRepoHistoryLimited)
}

@MainActor private func checkRemoteRefsCapabilityAndBaseRefSelection() async {
    let controller = LiveGitChangesController<String, String>(workspaceRoot: "/home/dev/.zxcz-remote/umbrella")

    // 1. Legacy remote runner (`remoteRefsSupported: false`) disables ref listing and clears selectedBaseRef.
    let tLegacy = controller.refreshSubRepos { _ in
        VcsSubRepoDiscovery(
            isRootRepo: false,
            subRepos: [
                VcsSubRepoSummary(path: "frontend", branch: "main", clean: false, dirtyCount: 1),
                VcsSubRepoSummary(path: "backend", branch: "dev", clean: true, dirtyCount: 0),
            ],
            truncated: false,
            historySupported: true,
            remoteRefsSupported: false
        )
    }!
    await tLegacy.value
    precondition(!controller.remoteRefsSupported)
    precondition(!controller.canListRefsForCurrentTarget)
    precondition(controller.selectedBaseRef == nil)

    // 2. Newer remote runner (`remoteRefsSupported: true`) enables ref listing on sub-repo and forwards baseRef.
    let tSupported = controller.refreshSubRepos { _ in
        VcsSubRepoDiscovery(
            isRootRepo: false,
            subRepos: [
                VcsSubRepoSummary(path: "frontend", branch: "main", clean: false, dirtyCount: 1),
                VcsSubRepoSummary(path: "backend", branch: "dev", clean: true, dirtyCount: 0),
            ],
            truncated: false,
            historySupported: true,
            remoteRefsSupported: true
        )
    }!
    await tSupported.value
    precondition(controller.remoteRefsSupported)
    precondition(controller.canListRefsForCurrentTarget)

    precondition(controller.selectBaseRef("release/1.0"))
    precondition(!controller.selectBaseRef("  release/1.0 "))
    precondition(controller.selectedBaseRef == "release/1.0")

    var capturedBaseRefs: [(String, String, String?)] = []
    let tBranchDiff = controller.refreshLiveDiff(sourceKind: "branch-range") { cwd, kind, baseRef in
        capturedBaseRefs.append((cwd, kind, baseRef))
        return "branch-diff"
    }!
    await tBranchDiff.value
    precondition(capturedBaseRefs.count == 1)
    precondition(capturedBaseRefs[0].0 == "/home/dev/.zxcz-remote/umbrella/frontend")
    precondition(capturedBaseRefs[0].1 == "branch-range")
    precondition(capturedBaseRefs[0].2 == "release/1.0")

    // Working-tree diff must NOT forward selectedBaseRef.
    let tWorkingDiff = controller.refreshLiveDiff(sourceKind: "working-tree") { cwd, kind, baseRef in
        capturedBaseRefs.append((cwd, kind, baseRef))
        return "wt-diff"
    }!
    await tWorkingDiff.value
    precondition(capturedBaseRefs[1].2 == nil)

    // Switching sub-repo resets selectedBaseRef cleanly.
    precondition(controller.selectSubRepo("backend"))
    precondition(controller.selectedBaseRef == nil)
}

await checkStaleDiffAndRefsAcrossSameVisitCheckoutChange()
await checkStaleSwitchBranchRefsCannotOverwriteNewCheckout()
await checkStaleErrorAndModeSwitchDoNotOverwriteNewerResult()
await checkSubRepoDiscoverySelectionAndFallback()
await checkSubRepoPathSanitizationAndDeduplication()
await checkSubRepoHistoryCapabilityTransitions()
await checkRemoteRefsCapabilityAndBaseRefSelection()
print("Live Git changes generation isolation tests passed.")
