import Foundation

enum SidebarThreadFilter: String, CaseIterable, Identifiable, Equatable, Sendable {
    case all
    case active
    case attention
    case unread

    var id: Self { self }

    var label: String {
        switch self {
        case .all: return "All"
        case .active: return "Active"
        case .attention: return "Attention"
        case .unread: return "Unread"
        }
    }
}

enum SidebarEnvironmentKind: Equatable, Sendable {
    case loopback
    case remote
    case none

    /// Classifies only the observable transport endpoint (exact loopback vs remote host)
    /// without assuming mDNS `.local` hosts or tunneled endpoints run on this Mac.
    static func classify(urlString: String?) -> SidebarEnvironmentKind {
        guard let urlString, !urlString.isEmpty,
              let rawHost = URL(string: urlString)?.host?.lowercased(),
              !rawHost.isEmpty else {
            return .none
        }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if host == "localhost" || host == "127.0.0.1" || host == "::1" {
            return .loopback
        }
        if host == "0.0.0.0" || host == "::" {
            return .none
        }
        return .remote
    }
}

enum SidebarLayoutMetrics {
    static let minWidth: Double = 240
    static let defaultWidth: Double = 272
    static let maxWidth: Double = 420

    static func clampWidth(_ raw: Double) -> Double {
        guard raw.isFinite else { return defaultWidth }
        return min(max(raw, minWidth), maxWidth)
    }
}

enum SidebarProjectStatusTone: Equatable, Sendable {
    case none
    case unread
    case running
    case attention
    case danger
}

struct SidebarProjectStatusSummary: Equatable, Sendable {
    let tone: SidebarProjectStatusTone
    let runningCount: Int
    let attentionCount: Int
    let unreadCount: Int

    static let empty = SidebarProjectStatusSummary(
        tone: .none,
        runningCount: 0,
        attentionCount: 0,
        unreadCount: 0
    )

    static func summarize<Thread>(
        threads: [Thread],
        isRunning: (Thread) -> Bool,
        hasPendingAttention: (Thread) -> Bool,
        hasUnconfirmedStop: (Thread) -> Bool,
        isUnread: (Thread) -> Bool
    ) -> SidebarProjectStatusSummary {
        var runningCount = 0
        var attentionCount = 0
        var unreadCount = 0
        var hasDanger = false

        for thread in threads {
            if hasUnconfirmedStop(thread) {
                hasDanger = true
                attentionCount += 1
            } else if hasPendingAttention(thread) {
                attentionCount += 1
            }
            if isRunning(thread) {
                runningCount += 1
            }
            if isUnread(thread) {
                unreadCount += 1
            }
        }

        let tone: SidebarProjectStatusTone
        if hasDanger {
            tone = .danger
        } else if attentionCount > 0 {
            tone = .attention
        } else if runningCount > 0 {
            tone = .running
        } else if unreadCount > 0 {
            tone = .unread
        } else {
            tone = .none
        }

        return SidebarProjectStatusSummary(
            tone: tone,
            runningCount: runningCount,
            attentionCount: attentionCount,
            unreadCount: unreadCount
        )
    }
}

enum SidebarProjectVisibility {
    static let defaultVisibleLimit: Int = 8
    static let filteredVisibleLimit: Int = 25
    static let pageIncrement: Int = 15

    struct Slice<Thread> {
        let visible: [Thread]
        let hiddenCount: Int
        let isExpandedBeyondDefault: Bool
    }

    /// Slices a project's thread list to a manageable default window while always surfacing
    /// selected or live/attention threads so active work is never buried behind "Show more".
    static func slice<Thread>(
        threads: [Thread],
        customLimit: Int?,
        isFiltering: Bool,
        threadId: (Thread) -> String,
        alwaysVisibleIds: Set<String> = [],
        isAlwaysSurfaced: (Thread) -> Bool = { _ in false }
    ) -> Slice<Thread> {
        let baseLimit = isFiltering ? filteredVisibleLimit : defaultVisibleLimit
        let effectiveLimit = max(baseLimit, customLimit ?? baseLimit)
        guard threads.count > effectiveLimit else {
            return Slice(
                visible: threads,
                hiddenCount: 0,
                isExpandedBeyondDefault: !isFiltering && (customLimit ?? defaultVisibleLimit) > defaultVisibleLimit && threads.count > defaultVisibleLimit
            )
        }

        var visible: [Thread] = []
        visible.reserveCapacity(effectiveLimit + 4)
        for (index, thread) in threads.enumerated() {
            if index < effectiveLimit
                || alwaysVisibleIds.contains(threadId(thread))
                || isAlwaysSurfaced(thread) {
                visible.append(thread)
            }
        }
        let hiddenCount = max(0, threads.count - visible.count)
        return Slice(
            visible: visible,
            hiddenCount: hiddenCount,
            isExpandedBeyondDefault: !isFiltering && effectiveLimit > defaultVisibleLimit
        )
    }

    static func nextLimit(currentLimit: Int?, totalCount: Int, isFiltering: Bool = false) -> Int {
        let base = isFiltering ? filteredVisibleLimit : defaultVisibleLimit
        let current = max(base, currentLimit ?? base)
        let candidate = current + pageIncrement
        if totalCount - candidate <= 5 {
            return totalCount
        }
        return min(candidate, totalCount)
    }
}

struct SidebarProjectSection<Project, Thread>: Identifiable {
    let id: String
    let project: Project
    let threads: [Thread]
}

extension SidebarProjectSection: Equatable where Project: Equatable, Thread: Equatable {}

struct SidebarGroupCache<Project, Thread> {
    struct Key: Equatable {
        let snapshotVersion: UInt64
        let normalizedQuery: String
        let showSettledThreads: Bool
        let filter: SidebarThreadFilter
    }

    private(set) var cachedKey: Key?
    private(set) var sections: [SidebarProjectSection<Project, Thread>] = []
    private(set) var rebuildCount: UInt64 = 0

    static func normalizeQuery(_ rawQuery: String) -> String {
        rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    @discardableResult
    mutating func update(
        snapshotVersion: UInt64,
        projects: [Project],
        threads: [Thread],
        searchQuery: String,
        showSettledThreads: Bool,
        filter: SidebarThreadFilter = .all,
        projectId: (Project) -> String,
        projectTitle: ((Project) -> String)? = nil,
        isProjectArchived: (Project) -> Bool,
        threadProjectId: (Thread) -> String,
        isThreadArchived: (Thread) -> Bool,
        isThreadSettled: (Thread) -> Bool,
        threadTitle: (Thread) -> String,
        threadBranch: (Thread) -> String?,
        isThreadActive: ((Thread) -> Bool)? = nil,
        isThreadAttention: ((Thread) -> Bool)? = nil,
        isThreadUnread: ((Thread) -> Bool)? = nil
    ) -> Bool {
        let key = Key(
            snapshotVersion: snapshotVersion,
            normalizedQuery: Self.normalizeQuery(searchQuery),
            showSettledThreads: showSettledThreads,
            filter: filter
        )
        if cachedKey == key {
            return false
        }

        let query = key.normalizedQuery
        var matchingProjectIds: Set<String> = []
        if !query.isEmpty, let projectTitle {
            for project in projects where !isProjectArchived(project) {
                if projectTitle(project).lowercased().contains(query) {
                    matchingProjectIds.insert(projectId(project))
                }
            }
        }

        var threadsByProject: [String: [Thread]] = [:]
        threadsByProject.reserveCapacity(projects.count)
        for thread in threads {
            if isThreadArchived(thread) { continue }
            if !showSettledThreads && isThreadSettled(thread) { continue }

            switch filter {
            case .all:
                break
            case .active:
                let active = isThreadActive?(thread) ?? false
                let attention = isThreadAttention?(thread) ?? false
                if !active && !attention { continue }
            case .attention:
                if !(isThreadAttention?(thread) ?? false) { continue }
            case .unread:
                if !(isThreadUnread?(thread) ?? false) { continue }
            }

            let pid = threadProjectId(thread)
            if !query.isEmpty && !matchingProjectIds.contains(pid) {
                let titleMatches = threadTitle(thread).lowercased().contains(query)
                let branchMatches = !titleMatches && (threadBranch(thread)?.lowercased().contains(query) ?? false)
                if !titleMatches && !branchMatches { continue }
            }
            threadsByProject[pid, default: []].append(thread)
        }

        var nextSections: [SidebarProjectSection<Project, Thread>] = []
        nextSections.reserveCapacity(projects.count)
        for project in projects where !isProjectArchived(project) {
            let pid = projectId(project)
            let projectThreads = threadsByProject[pid] ?? []
            let keepEmpty = filter == .all && (query.isEmpty || matchingProjectIds.contains(pid))
            if !projectThreads.isEmpty || keepEmpty {
                nextSections.append(SidebarProjectSection(id: pid, project: project, threads: projectThreads))
            }
        }

        cachedKey = key
        sections = nextSections
        rebuildCount &+= 1
        return true
    }

    mutating func reset() {
        cachedKey = nil
        sections = []
    }
}
