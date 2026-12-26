import Foundation
import Observation

struct VcsSubRepoSummary: Identifiable, Hashable, Sendable {
    let path: String
    let branch: String?
    let clean: Bool
    let dirtyCount: Int

    var id: String { path }
}

struct VcsSubRepoDiscovery: Equatable, Sendable {
    let isRootRepo: Bool
    let subRepos: [VcsSubRepoSummary]
    let truncated: Bool
}

/// Generation-guarded controller for live Git diff, refs, branch switching, pull, and multi-repo sub-repository discovery.
/// Prevents delayed responses from an earlier checkout or source mode from overwriting a newer checkout's state.
@Observable
@MainActor
final class LiveGitChangesController<DiffValue, RefValue> {
    private(set) var rootWorkspacePath: String?
    private(set) var workspaceRoot: String?
    private(set) var isRootRepo: Bool = true
    private(set) var subRepos: [VcsSubRepoSummary] = []
    private(set) var subReposTruncated: Bool = false
    private(set) var selectedSubRepoPath: String?
    private(set) var isRefreshingSubRepos: Bool = false
    var liveDiff: DiffValue?
    var isLoadingLive: Bool = false
    var liveError: String?
    var gitRefs: [RefValue] = []
    var isGitBusy: Bool = false
    var gitStatusNote: String?

    var isViewingSubRepo: Bool {
        !isRootRepo && selectedSubRepoPath != nil
    }

    var selectedSubRepoSummary: VcsSubRepoSummary? {
        guard !isRootRepo, let selectedSubRepoPath else { return nil }
        return subRepos.first(where: { $0.path == selectedSubRepoPath })
    }

    var selectedSubRepoBranch: String? {
        selectedSubRepoSummary?.branch
    }

    private var rootGeneration: UInt64 = 0
    private var subReposGeneration: UInt64 = 0
    private var checkoutGeneration: UInt64 = 0
    private var diffGeneration: UInt64 = 0
    private var refsGeneration: UInt64 = 0
    private var actionGeneration: UInt64 = 0

    private var subReposTask: Task<Void, Never>?
    private var diffTask: Task<Void, Never>?
    private var refsTask: Task<Void, Never>?
    private var actionTask: Task<Void, Never>?

    init(workspaceRoot: String? = nil) {
        self.rootWorkspacePath = workspaceRoot
        self.workspaceRoot = workspaceRoot
    }

    static func joinSubRepoPath(root: String, subRepo: String) -> String {
        let trimmedRoot = root.hasSuffix("/") ? String(root.dropLast()) : root
        let trimmedSub = subRepo.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return "\(trimmedRoot)/\(trimmedSub)"
    }

    func setRootWorkspace(_ nextRoot: String?) {
        guard nextRoot != rootWorkspacePath else { return }
        rootGeneration &+= 1
        subReposGeneration &+= 1
        subReposTask?.cancel()
        subReposTask = nil
        rootWorkspacePath = nextRoot
        isRootRepo = true
        subRepos = []
        subReposTruncated = false
        selectedSubRepoPath = nil
        isRefreshingSubRepos = false
        setWorkspaceRoot(nextRoot)
    }

    @discardableResult
    func selectSubRepo(_ path: String?) -> Bool {
        guard !isRootRepo, let root = rootWorkspacePath else { return false }
        guard let path, subRepos.contains(where: { $0.path == path }) else {
            return false
        }
        guard selectedSubRepoPath != path else { return false }
        selectedSubRepoPath = path
        setWorkspaceRoot(Self.joinSubRepoPath(root: root, subRepo: path))
        return true
    }

    @discardableResult
    func refreshSubRepos(
        fetch: @escaping @MainActor (String) async -> VcsSubRepoDiscovery?,
        onEffectiveRootChanged: (@MainActor () -> Void)? = nil,
        onSubRepoSummaryChanged: (@MainActor () -> Void)? = nil
    ) -> Task<Void, Never>? {
        guard let root = rootWorkspacePath else {
            subReposTask?.cancel()
            subReposTask = nil
            isRefreshingSubRepos = false
            return nil
        }
        subReposTask?.cancel()
        let expectedRootGen = rootGeneration
        subReposGeneration &+= 1
        let expectedSubGen = subReposGeneration
        isRefreshingSubRepos = true

        let task = Task { [weak self] in
            let discovery = await fetch(root)
            guard let self,
                  self.rootGeneration == expectedRootGen,
                  self.subReposGeneration == expectedSubGen,
                  self.rootWorkspacePath == root else { return }
            self.isRefreshingSubRepos = false
            guard let discovery else { return }

            let previousEffective = self.workspaceRoot
            let previousSubRepo = self.selectedSubRepoPath
            let previousSummary = self.selectedSubRepoSummary
            self.isRootRepo = discovery.isRootRepo
            self.subRepos = discovery.isRootRepo ? [] : discovery.subRepos
            self.subReposTruncated = discovery.isRootRepo ? false : discovery.truncated

            if discovery.isRootRepo || discovery.subRepos.isEmpty {
                self.selectedSubRepoPath = nil
                self.setWorkspaceRoot(root)
            } else {
                let nextSelected: String
                if let current = previousSubRepo,
                   discovery.subRepos.contains(where: { $0.path == current }) {
                    nextSelected = current
                } else {
                    nextSelected = discovery.subRepos[0].path
                }
                self.selectedSubRepoPath = nextSelected
                self.setWorkspaceRoot(Self.joinSubRepoPath(root: root, subRepo: nextSelected))
            }

            if self.workspaceRoot != previousEffective {
                onEffectiveRootChanged?()
            } else if !self.isRootRepo, self.selectedSubRepoSummary != previousSummary {
                onSubRepoSummaryChanged?()
            }
        }
        subReposTask = task
        return task
    }

    func setWorkspaceRoot(_ nextRoot: String?) {
        guard nextRoot != workspaceRoot else { return }
        invalidate()
        workspaceRoot = nextRoot
    }

    func invalidate() {
        checkoutGeneration &+= 1
        diffGeneration &+= 1
        refsGeneration &+= 1
        actionGeneration &+= 1
        diffTask?.cancel()
        diffTask = nil
        refsTask?.cancel()
        refsTask = nil
        actionTask?.cancel()
        actionTask = nil
        liveDiff = nil
        isLoadingLive = false
        liveError = nil
        gitRefs = []
        isGitBusy = false
        gitStatusNote = nil
    }

    func invalidateAll() {
        subReposGeneration &+= 1
        subReposTask?.cancel()
        subReposTask = nil
        isRefreshingSubRepos = false
        invalidate()
    }

    func cancelLiveDiff() {
        diffGeneration &+= 1
        diffTask?.cancel()
        diffTask = nil
        isLoadingLive = false
    }

    @discardableResult
    func refreshLiveDiff(
        sourceKind: String,
        fetch: @escaping @MainActor (String, String) async throws -> DiffValue
    ) -> Task<Void, Never>? {
        guard let cwd = workspaceRoot else {
            cancelLiveDiff()
            return nil
        }
        diffTask?.cancel()
        let expectedCheckout = checkoutGeneration
        diffGeneration &+= 1
        let expectedDiff = diffGeneration
        isLoadingLive = true
        liveError = nil

        let task = Task { [weak self] in
            do {
                let fetched = try await fetch(cwd, sourceKind)
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.diffGeneration == expectedDiff,
                      self.workspaceRoot == cwd else { return }
                self.liveDiff = fetched
                self.liveError = nil
                self.isLoadingLive = false
            } catch {
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.diffGeneration == expectedDiff,
                      self.workspaceRoot == cwd else { return }
                self.liveDiff = nil
                self.liveError = "Live git diff unavailable: \(error.localizedDescription)"
                self.isLoadingLive = false
            }
        }
        diffTask = task
        return task
    }

    @discardableResult
    func loadRefs(
        force: Bool = false,
        fetch: @escaping @MainActor (String) async -> [RefValue]
    ) -> Task<Void, Never>? {
        guard let cwd = workspaceRoot, force || gitRefs.isEmpty else { return nil }
        refsTask?.cancel()
        let expectedCheckout = checkoutGeneration
        refsGeneration &+= 1
        let expectedRefs = refsGeneration

        let task = Task { [weak self] in
            let fetched = await fetch(cwd)
            guard let self,
                  self.checkoutGeneration == expectedCheckout,
                  self.refsGeneration == expectedRefs,
                  self.workspaceRoot == cwd else { return }
            self.gitRefs = fetched
        }
        refsTask = task
        return task
    }

    @discardableResult
    func switchBranch(
        cwd: String,
        refName: String,
        switchRef: @escaping @MainActor (String, String) async throws -> Void,
        fetchRefs: @escaping @MainActor (String) async -> [RefValue],
        onSwitched: @escaping @MainActor () -> Void
    ) -> Task<Void, Never>? {
        guard workspaceRoot == cwd else { return nil }
        actionTask?.cancel()
        let expectedCheckout = checkoutGeneration
        actionGeneration &+= 1
        let expectedAction = actionGeneration
        isGitBusy = true
        gitStatusNote = "Switching…"

        let task = Task { [weak self] in
            do {
                try await switchRef(cwd, refName)
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.actionGeneration == expectedAction,
                      self.workspaceRoot == cwd else { return }
                self.refsGeneration &+= 1
                let expectedRefs = self.refsGeneration
                let fetchedRefs = await fetchRefs(cwd)
                guard self.checkoutGeneration == expectedCheckout,
                      self.refsGeneration == expectedRefs,
                      self.actionGeneration == expectedAction,
                      self.workspaceRoot == cwd else { return }
                self.gitRefs = fetchedRefs
                self.gitStatusNote = "Switched to \(refName)"
                self.isGitBusy = false
                onSwitched()
            } catch {
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.actionGeneration == expectedAction,
                      self.workspaceRoot == cwd else { return }
                self.gitStatusNote = "Switch failed"
                self.isGitBusy = false
            }
        }
        actionTask = task
        return task
    }

    @discardableResult
    func pullBranch(
        cwd: String,
        pull: @escaping @MainActor (String) async throws -> Void,
        onPulled: @escaping @MainActor () -> Void
    ) -> Task<Void, Never>? {
        guard workspaceRoot == cwd else { return nil }
        actionTask?.cancel()
        let expectedCheckout = checkoutGeneration
        actionGeneration &+= 1
        let expectedAction = actionGeneration
        isGitBusy = true
        gitStatusNote = "Pulling…"

        let task = Task { [weak self] in
            do {
                try await pull(cwd)
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.actionGeneration == expectedAction,
                      self.workspaceRoot == cwd else { return }
                self.gitStatusNote = "Pulled"
                self.isGitBusy = false
                onPulled()
            } catch {
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.actionGeneration == expectedAction,
                      self.workspaceRoot == cwd else { return }
                self.gitStatusNote = "Pull failed"
                self.isGitBusy = false
            }
        }
        actionTask = task
        return task
    }
}
