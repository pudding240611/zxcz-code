import Foundation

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
        projectId: (Project) -> String,
        isProjectArchived: (Project) -> Bool,
        threadProjectId: (Thread) -> String,
        isThreadArchived: (Thread) -> Bool,
        isThreadSettled: (Thread) -> Bool,
        threadTitle: (Thread) -> String,
        threadBranch: (Thread) -> String?
    ) -> Bool {
        let key = Key(
            snapshotVersion: snapshotVersion,
            normalizedQuery: Self.normalizeQuery(searchQuery),
            showSettledThreads: showSettledThreads
        )
        if cachedKey == key {
            return false
        }

        let query = key.normalizedQuery
        var threadsByProject: [String: [Thread]] = [:]
        threadsByProject.reserveCapacity(projects.count)
        for thread in threads {
            if isThreadArchived(thread) { continue }
            if !showSettledThreads && isThreadSettled(thread) { continue }
            if !query.isEmpty {
                let titleMatches = threadTitle(thread).lowercased().contains(query)
                let branchMatches = !titleMatches && (threadBranch(thread)?.lowercased().contains(query) ?? false)
                if !titleMatches && !branchMatches { continue }
            }
            threadsByProject[threadProjectId(thread), default: []].append(thread)
        }

        var nextSections: [SidebarProjectSection<Project, Thread>] = []
        nextSections.reserveCapacity(projects.count)
        for project in projects where !isProjectArchived(project) {
            let pid = projectId(project)
            let projectThreads = threadsByProject[pid] ?? []
            if !projectThreads.isEmpty || query.isEmpty {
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
