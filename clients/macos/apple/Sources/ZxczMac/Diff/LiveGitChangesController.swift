import Foundation
import Observation

struct VcsSubRepoSummary: Identifiable, Hashable, Sendable {
    let path: String
    let branch: String?
    let clean: Bool
    let dirtyCount: Int

    var id: [UInt8] { Array(path.utf8) }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.path.utf8.elementsEqual(rhs.path.utf8)
            && lhs.branch == rhs.branch
            && lhs.clean == rhs.clean
            && lhs.dirtyCount == rhs.dirtyCount
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(Array(path.utf8))
        hasher.combine(branch)
        hasher.combine(clean)
        hasher.combine(dirtyCount)
    }
}

struct VcsSubRepoDiscovery: Equatable, Sendable {
    let isRootRepo: Bool
    let subRepos: [VcsSubRepoSummary]
    let truncated: Bool
    let historySupported: Bool
    let remoteRefsSupported: Bool

    init(
        isRootRepo: Bool,
        subRepos: [VcsSubRepoSummary],
        truncated: Bool,
        historySupported: Bool = false,
        remoteRefsSupported: Bool = true
    ) {
        self.isRootRepo = isRootRepo
        self.subRepos = subRepos
        self.truncated = truncated
        self.historySupported = historySupported
        self.remoteRefsSupported = remoteRefsSupported
    }
}

private let maxSubRepoPathBytes = 256
private let maxSubRepoDepth = 8

private func isJsTrimWhitespace(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x0009...0x000D, 0x0020, 0x00A0, 0x1680,
         0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
        return true
    default:
        return false
    }
}

private func trimJsWhitespace(_ value: String) -> String {
    var trimmed = value
    while let first = trimmed.unicodeScalars.first, isJsTrimWhitespace(first) {
        trimmed.unicodeScalars.removeFirst()
    }
    while let last = trimmed.unicodeScalars.last, isJsTrimWhitespace(last) {
        trimmed.unicodeScalars.removeLast()
    }
    return trimmed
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
    private(set) var subRepoHistorySupported: Bool = false
    private(set) var remoteRefsSupported: Bool = true
    private(set) var selectedBaseRef: String?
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

    var isSubRepoHistoryLimited: Bool {
        isViewingSubRepo && !subRepoHistorySupported
    }

    var canListRefsForCurrentTarget: Bool {
        guard remoteRefsSupported else { return false }
        return !isViewingSubRepo || subRepoHistorySupported
    }

    var selectedSubRepoSummary: VcsSubRepoSummary? {
        guard !isRootRepo, let selectedSubRepoPath else { return nil }
        return subRepos.first(where: { Self.pathsEqualExactUTF8($0.path, selectedSubRepoPath) })
    }

    func isSubRepoSelected(_ path: String) -> Bool {
        Self.pathsEqualExactUTF8(selectedSubRepoPath, path)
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

    static func normalizeSafeSubRepoPath(_ rawPath: String) -> String? {
        let slash: Unicode.Scalar = "/"
        var trimmed = trimJsWhitespace(rawPath)
        while trimmed.unicodeScalars.last == slash { trimmed.unicodeScalars.removeLast() }
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= maxSubRepoPathBytes,
              trimmed.unicodeScalars.first != slash else { return nil }
        if trimmed.unicodeScalars.contains(where: {
            $0.value <= 0x1F || $0.value == 0x7F || $0.value == 0x5C || $0.value == 0x3A
        }) { return nil }
        let segments = trimmed.unicodeScalars.split(separator: slash, omittingEmptySubsequences: false)
        guard !segments.isEmpty, segments.count <= maxSubRepoDepth,
              segments.allSatisfy({ seg in
                  let s = String(String.UnicodeScalarView(seg))
                  return !s.isEmpty && s != "." && s != ".." && s.lowercased() != ".git"
              }) else { return nil }
        return trimmed
    }

    static func pathsEqualExactUTF8(_ lhs: String?, _ rhs: String?) -> Bool {
        switch (lhs, rhs) {
        case (nil, nil):
            return true
        case let (a?, b?):
            return a.utf8.elementsEqual(b.utf8)
        default:
            return false
        }
    }

    static func sanitizeSubRepos(_ rawSubRepos: [VcsSubRepoSummary]) -> [VcsSubRepoSummary] {
        var seen = Set<[UInt8]>()
        return rawSubRepos.compactMap { repo in
            guard let path = normalizeSafeSubRepoPath(repo.path),
                  seen.insert(Array(path.utf8)).inserted else {
                return nil
            }
            return VcsSubRepoSummary(path: path, branch: repo.branch, clean: repo.clean, dirtyCount: repo.dirtyCount)
        }
    }

    static func joinSubRepoPath(root: String, subRepo: String) -> String? {
        guard let normalizedSub = normalizeSafeSubRepoPath(subRepo) else { return nil }
        let slash: Unicode.Scalar = "/"
        var trimmedRoot = root
        while trimmedRoot.unicodeScalars.last == slash { trimmedRoot.unicodeScalars.removeLast() }
        return "\(trimmedRoot)/\(normalizedSub)"
    }

    func setRootWorkspace(_ nextRoot: String?) {
        guard !Self.pathsEqualExactUTF8(nextRoot, rootWorkspacePath) else { return }
        rootGeneration &+= 1
        subReposGeneration &+= 1
        subReposTask?.cancel()
        subReposTask = nil
        rootWorkspacePath = nextRoot
        isRootRepo = true
        subRepos = []
        subReposTruncated = false
        subRepoHistorySupported = false
        remoteRefsSupported = true
        selectedBaseRef = nil
        selectedSubRepoPath = nil
        isRefreshingSubRepos = false
        setWorkspaceRoot(nextRoot)
    }

    @discardableResult
    func selectSubRepo(_ path: String?) -> Bool {
        guard !isRootRepo, let root = rootWorkspacePath else { return false }
        guard let rawPath = path,
              let normalizedPath = Self.normalizeSafeSubRepoPath(rawPath),
              subRepos.contains(where: { Self.pathsEqualExactUTF8($0.path, normalizedPath) }),
              let joinedRoot = Self.joinSubRepoPath(root: root, subRepo: normalizedPath) else {
            return false
        }
        guard !Self.pathsEqualExactUTF8(selectedSubRepoPath, normalizedPath) else { return false }
        selectedSubRepoPath = normalizedPath
        selectedBaseRef = nil
        setWorkspaceRoot(joinedRoot)
        return true
    }

    @discardableResult
    func selectBaseRef(_ rawRef: String?) -> Bool {
        let normalized = rawRef.map(trimJsWhitespace).flatMap { $0.isEmpty ? nil : $0 }
        guard !Self.pathsEqualExactUTF8(selectedBaseRef, normalized) else { return false }
        selectedBaseRef = normalized
        return true
    }

    @discardableResult
    func refreshSubRepos(
        fetch: @escaping @MainActor (String) async -> VcsSubRepoDiscovery?,
        onEffectiveRootChanged: (@MainActor () -> Void)? = nil,
        onSubRepoSummaryChanged: (@MainActor () -> Void)? = nil,
        onUnchanged: (@MainActor () -> Void)? = nil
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
                  Self.pathsEqualExactUTF8(self.rootWorkspacePath, root) else { return }
            self.isRefreshingSubRepos = false
            guard let discovery else { return }

            let previousEffective = self.workspaceRoot
            let previousSubRepo = self.selectedSubRepoPath
            let previousSummary = self.selectedSubRepoSummary
            let previousHistorySupported = self.subRepoHistorySupported
            let previousRemoteRefsSupported = self.remoteRefsSupported
            let sanitizedSubRepos = discovery.isRootRepo ? [] : Self.sanitizeSubRepos(discovery.subRepos)
            self.isRootRepo = discovery.isRootRepo
            self.subRepos = sanitizedSubRepos
            self.subReposTruncated = discovery.isRootRepo ? false : discovery.truncated
            self.subRepoHistorySupported =
                discovery.isRootRepo || sanitizedSubRepos.isEmpty ? false : discovery.historySupported
            self.remoteRefsSupported = discovery.remoteRefsSupported
            if !discovery.remoteRefsSupported {
                self.selectedBaseRef = nil
                self.gitRefs = []
            }

            if discovery.isRootRepo || sanitizedSubRepos.isEmpty {
                self.selectedSubRepoPath = nil
                self.setWorkspaceRoot(root)
            } else {
                let nextSelected: String
                if let current = previousSubRepo,
                   sanitizedSubRepos.contains(where: { Self.pathsEqualExactUTF8($0.path, current) }) {
                    nextSelected = current
                } else {
                    nextSelected = sanitizedSubRepos[0].path
                }
                if let joinedRoot = Self.joinSubRepoPath(root: root, subRepo: nextSelected) {
                    self.selectedSubRepoPath = nextSelected
                    self.setWorkspaceRoot(joinedRoot)
                } else {
                    self.selectedSubRepoPath = nil
                    self.setWorkspaceRoot(root)
                }
            }

            if !Self.pathsEqualExactUTF8(self.workspaceRoot, previousEffective) {
                onEffectiveRootChanged?()
            } else if (!self.isRootRepo && (self.selectedSubRepoSummary != previousSummary
                          || self.subRepoHistorySupported != previousHistorySupported))
                      || self.remoteRefsSupported != previousRemoteRefsSupported {
                onSubRepoSummaryChanged?()
            } else {
                onUnchanged?()
            }
        }
        subReposTask = task
        return task
    }

    func setWorkspaceRoot(_ nextRoot: String?) {
        guard !Self.pathsEqualExactUTF8(nextRoot, workspaceRoot) else { return }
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
        selectedBaseRef = nil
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
        refreshLiveDiff(sourceKind: sourceKind) { cwd, kind, _ in
            try await fetch(cwd, kind)
        }
    }

    @discardableResult
    func refreshLiveDiff(
        sourceKind: String,
        fetch: @escaping @MainActor (String, String, String?) async throws -> DiffValue
    ) -> Task<Void, Never>? {
        guard let cwd = workspaceRoot else {
            cancelLiveDiff()
            return nil
        }
        diffTask?.cancel()
        let expectedCheckout = checkoutGeneration
        diffGeneration &+= 1
        let expectedDiff = diffGeneration
        let requestedBaseRef = sourceKind == "branch-range" ? selectedBaseRef : nil
        isLoadingLive = true
        liveError = nil

        let task = Task { [weak self] in
            do {
                let fetched = try await fetch(cwd, sourceKind, requestedBaseRef)
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.diffGeneration == expectedDiff,
                      Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
                self.liveDiff = fetched
                self.liveError = nil
                self.isLoadingLive = false
            } catch {
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.diffGeneration == expectedDiff,
                      Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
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
                  Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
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
        guard Self.pathsEqualExactUTF8(workspaceRoot, cwd) else { return nil }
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
                      Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
                self.refsGeneration &+= 1
                let expectedRefs = self.refsGeneration
                let fetchedRefs = await fetchRefs(cwd)
                guard self.checkoutGeneration == expectedCheckout,
                      self.refsGeneration == expectedRefs,
                      self.actionGeneration == expectedAction,
                      Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
                self.gitRefs = fetchedRefs
                self.gitStatusNote = "Switched to \(refName)"
                self.isGitBusy = false
                onSwitched()
            } catch {
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.actionGeneration == expectedAction,
                      Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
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
        guard Self.pathsEqualExactUTF8(workspaceRoot, cwd) else { return nil }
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
                      Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
                self.gitStatusNote = "Pulled"
                self.isGitBusy = false
                onPulled()
            } catch {
                guard let self,
                      self.checkoutGeneration == expectedCheckout,
                      self.actionGeneration == expectedAction,
                      Self.pathsEqualExactUTF8(self.workspaceRoot, cwd) else { return }
                self.gitStatusNote = "Pull failed"
                self.isGitBusy = false
            }
        }
        actionTask = task
        return task
    }
}
