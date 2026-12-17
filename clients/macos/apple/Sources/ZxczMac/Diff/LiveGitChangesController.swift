import Foundation
import Observation

/// Generation-guarded controller for live Git diff, refs, branch switching, and pull state.
/// Prevents delayed responses from an earlier checkout or source mode from overwriting a newer checkout's state.
@Observable
@MainActor
final class LiveGitChangesController<DiffValue, RefValue> {
    private(set) var workspaceRoot: String?
    var liveDiff: DiffValue?
    var isLoadingLive: Bool = false
    var liveError: String?
    var gitRefs: [RefValue] = []
    var isGitBusy: Bool = false
    var gitStatusNote: String?

    private var checkoutGeneration: UInt64 = 0
    private var diffGeneration: UInt64 = 0
    private var refsGeneration: UInt64 = 0
    private var actionGeneration: UInt64 = 0

    private var diffTask: Task<Void, Never>?
    private var refsTask: Task<Void, Never>?
    private var actionTask: Task<Void, Never>?

    init(workspaceRoot: String? = nil) {
        self.workspaceRoot = workspaceRoot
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
