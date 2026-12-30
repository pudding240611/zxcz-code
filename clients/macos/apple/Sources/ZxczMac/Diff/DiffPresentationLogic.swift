import Foundation

enum DiffViewStyle: String, CaseIterable, Identifiable, Sendable {
    case unified
    case split

    var id: Self { self }

    var label: String {
        switch self {
        case .unified: return "Unified"
        case .split: return "Split"
        }
    }
}

enum DiffScopeChoice: Hashable, Sendable {
    case workingTree
    case branchRange
    case latestTurn
    case allTurns
    case turn(UInt64)

    var isLiveGit: Bool {
        switch self {
        case .workingTree, .branchRange: return true
        case .latestTurn, .allTurns, .turn: return false
        }
    }

    var liveSourceKind: String? {
        switch self {
        case .workingTree: return "working-tree"
        case .branchRange: return "branch-range"
        case .latestTurn, .allTurns, .turn: return nil
        }
    }

    var shortLabel: String {
        switch self {
        case .workingTree: return "Uncommitted"
        case .branchRange: return "Branch"
        case .latestTurn: return "Latest Turn"
        case .allTurns: return "All Turns"
        case .turn(let n): return "Turn \(n)"
        }
    }

    /// Resolves `(fromTurnCount, toTurnCount)` for `orchestration.getTurnDiff`.
    /// Returns `nil` when full-thread diff (`getFullThreadDiff`) or live git diff should be used.
    func turnRange(availableTurns: [UInt64]) -> (from: UInt64, to: UInt64)? {
        let sorted = Array(Set(availableTurns.filter { $0 > 0 })).sorted()
        guard !sorted.isEmpty else { return nil }
        switch self {
        case .workingTree, .branchRange, .allTurns:
            return nil
        case .latestTurn:
            let to = sorted.last!
            let prev = sorted.count >= 2 ? sorted[sorted.count - 2] : 0
            return (from: prev, to: to)
        case .turn(let target):
            guard let idx = sorted.firstIndex(of: target) else {
                return target > 0 ? (from: target - 1, to: target) : nil
            }
            let prev = idx > 0 ? sorted[idx - 1] : 0
            return (from: prev, to: target)
        }
    }
}

enum DiffSplitCellKind: Equatable, Sendable {
    case context
    case removed
    case added
    case empty
    case whitespaceMuted
}

struct DiffSplitCell: Equatable, Sendable {
    let lineNumber: UInt32?
    let text: String
    let kind: DiffSplitCellKind
    let sourceIndex: Int?
}

struct DiffSplitRow: Equatable, Sendable, Identifiable {
    let id: Int
    let left: DiffSplitCell
    let right: DiffSplitCell
}

struct DiffLineInput: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case context
        case removed
        case added
    }
    let kind: Kind
    let oldLine: UInt32?
    let newLine: UInt32?
    let text: String
}

enum DiffSplitPairer {
    /// Normalizes whitespace for local "Hide Whitespace" comparison on live git diffs.
    static func normalizedWhitespace(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    /// Pairs unified hunk lines into side-by-side split rows.
    /// Consecutive removed+added runs are aligned 1-to-1; when `hideWhitespace` is true,
    /// paired lines differing only by whitespace are downgraded to `.whitespaceMuted`.
    static func pair(_ lines: [DiffLineInput], hideWhitespace: Bool) -> [DiffSplitRow] {
        var rows: [DiffSplitRow] = []
        rows.reserveCapacity(lines.count)
        var i = 0
        var nextId = 0

        while i < lines.count {
            let line = lines[i]
            if line.kind == .context {
                rows.append(
                    DiffSplitRow(
                        id: nextId,
                        left: DiffSplitCell(lineNumber: line.oldLine, text: line.text, kind: .context, sourceIndex: i),
                        right: DiffSplitCell(lineNumber: line.newLine, text: line.text, kind: .context, sourceIndex: i)
                    )
                )
                nextId += 1
                i += 1
                continue
            }

            var removed: [(Int, DiffLineInput)] = []
            while i < lines.count && lines[i].kind == .removed {
                removed.append((i, lines[i]))
                i += 1
            }
            var added: [(Int, DiffLineInput)] = []
            while i < lines.count && lines[i].kind == .added {
                added.append((i, lines[i]))
                i += 1
            }

            let pairCount = max(removed.count, added.count)
            for k in 0..<pairCount {
                let rem = k < removed.count ? removed[k] : nil
                let add = k < added.count ? added[k] : nil
                let isWhitespaceOnly: Bool = {
                    guard hideWhitespace, let rem, let add else { return false }
                    return normalizedWhitespace(rem.1.text) == normalizedWhitespace(add.1.text)
                }()

                let leftCell: DiffSplitCell
                if let rem {
                    leftCell = DiffSplitCell(
                        lineNumber: rem.1.oldLine,
                        text: rem.1.text,
                        kind: isWhitespaceOnly ? .whitespaceMuted : .removed,
                        sourceIndex: rem.0
                    )
                } else {
                    leftCell = DiffSplitCell(lineNumber: nil, text: "", kind: .empty, sourceIndex: nil)
                }

                let rightCell: DiffSplitCell
                if let add {
                    rightCell = DiffSplitCell(
                        lineNumber: add.1.newLine,
                        text: add.1.text,
                        kind: isWhitespaceOnly ? .whitespaceMuted : .added,
                        sourceIndex: add.0
                    )
                } else {
                    rightCell = DiffSplitCell(lineNumber: nil, text: "", kind: .empty, sourceIndex: nil)
                }

                rows.append(DiffSplitRow(id: nextId, left: leftCell, right: rightCell))
                nextId += 1
            }
        }

        return rows
    }

    /// Computes indices of unified lines that belong to whitespace-only paired edits when `hideWhitespace` is enabled.
    static func whitespaceMutedUnifiedIndices(_ lines: [DiffLineInput]) -> Set<Int> {
        let paired = pair(lines, hideWhitespace: true)
        var muted: Set<Int> = []
        for row in paired {
            if row.left.kind == .whitespaceMuted, let idx = row.left.sourceIndex {
                muted.insert(idx)
            }
            if row.right.kind == .whitespaceMuted, let idx = row.right.sourceIndex {
                muted.insert(idx)
            }
        }
        return muted
    }
}

struct DiffFileTreeInput<ID: Hashable>: Equatable where ID: Equatable {
    let id: ID
    let path: String
    let repository: String?
    let additions: UInt32
    let deletions: UInt32
}

struct DiffFileTreeNode<ID: Hashable>: Identifiable {
    enum Kind {
        case folder(children: [DiffFileTreeNode<ID>])
        case file(fileId: ID, fullPath: String, repository: String?, additions: UInt32, deletions: UInt32)
    }

    let id: String
    let name: String
    let depth: Int
    let kind: Kind

    var isFolder: Bool {
        if case .folder = kind { return true }
        return false
    }
}

struct DiffFlatTreeRow<ID: Hashable>: Identifiable {
    enum Kind {
        case folder(folderId: String, fileCount: Int, isCollapsed: Bool)
        case file(fileId: ID, fullPath: String, repository: String?, additions: UInt32, deletions: UInt32)
    }
    let id: String
    let name: String
    let depth: Int
    let kind: Kind
}

enum DiffFileTreeBuilder {
    private final class MutableFolder<ID: Hashable> {
        let name: String
        let pathKey: String
        var folders: [String: MutableFolder<ID>] = [:]
        var folderOrder: [String] = []
        var files: [(id: ID, name: String, fullPath: String, repository: String?, additions: UInt32, deletions: UInt32)] = []

        init(name: String, pathKey: String) {
            self.name = name
            self.pathKey = pathKey
        }
    }

    /// Builds a compressed directory tree (collapsing single-child folder chains like `Sources/ZxczMac/Diff`).
    static func build<ID: Hashable>(_ inputs: [DiffFileTreeInput<ID>]) -> [DiffFileTreeNode<ID>] {
        let root = MutableFolder<ID>(name: "", pathKey: "")
        for item in inputs {
            let cleanPath = item.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            var segments = cleanPath.split(separator: "/").map(String.init)
            if let repo = item.repository, !repo.isEmpty {
                segments.insert(repo, at: 0)
            }
            if segments.isEmpty {
                segments = [item.path]
            }
            let fileName = segments.removeLast()
            var cursor = root
            for dir in segments {
                let nextKey = cursor.pathKey.isEmpty ? dir : "\(cursor.pathKey)/\(dir)"
                if let existing = cursor.folders[dir] {
                    cursor = existing
                } else {
                    let created = MutableFolder<ID>(name: dir, pathKey: nextKey)
                    cursor.folders[dir] = created
                    cursor.folderOrder.append(dir)
                    cursor = created
                }
            }
            cursor.files.append((item.id, fileName, item.path, item.repository, item.additions, item.deletions))
        }

        return materialize(folder: root, depth: 0)
    }

    private static func materialize<ID: Hashable>(folder: MutableFolder<ID>, depth: Int) -> [DiffFileTreeNode<ID>] {
        var nodes: [DiffFileTreeNode<ID>] = []

        let sortedDirs = folder.folderOrder.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
        for dirName in sortedDirs {
            guard var child = folder.folders[dirName] else { continue }
            var compressedName = child.name
            while child.files.isEmpty && child.folderOrder.count == 1,
                  let onlyName = child.folderOrder.first,
                  let next = child.folders[onlyName] {
                compressedName += "/\(next.name)"
                child = next
            }
            let children = materialize(folder: child, depth: depth + 1)
            nodes.append(
                DiffFileTreeNode(
                    id: "dir:\(child.pathKey)",
                    name: compressedName,
                    depth: depth,
                    kind: .folder(children: children)
                )
            )
        }

        let sortedFiles = folder.files.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        for (idx, file) in sortedFiles.enumerated() {
            nodes.append(
                DiffFileTreeNode(
                    id: "file:\(folder.pathKey)/\(file.name)#\(idx)",
                    name: file.name,
                    depth: depth,
                    kind: .file(
                        fileId: file.id,
                        fullPath: file.fullPath,
                        repository: file.repository,
                        additions: file.additions,
                        deletions: file.deletions
                    )
                )
            )
        }
        return nodes
    }

    static func flatten<ID: Hashable>(
        _ nodes: [DiffFileTreeNode<ID>],
        collapsedFolderIds: Set<String>
    ) -> [DiffFlatTreeRow<ID>] {
        var rows: [DiffFlatTreeRow<ID>] = []
        func walk(_ list: [DiffFileTreeNode<ID>]) {
            for node in list {
                switch node.kind {
                case .folder(let children):
                    let collapsed = collapsedFolderIds.contains(node.id)
                    rows.append(
                        DiffFlatTreeRow(
                            id: node.id,
                            name: node.name,
                            depth: node.depth,
                            kind: .folder(folderId: node.id, fileCount: countFiles(children), isCollapsed: collapsed)
                        )
                    )
                    if !collapsed {
                        walk(children)
                    }
                case .file(let fileId, let fullPath, let repo, let additions, let deletions):
                    rows.append(
                        DiffFlatTreeRow(
                            id: node.id,
                            name: node.name,
                            depth: node.depth,
                            kind: .file(
                                fileId: fileId,
                                fullPath: fullPath,
                                repository: repo,
                                additions: additions,
                                deletions: deletions
                            )
                        )
                    )
                }
            }
        }
        walk(nodes)
        return rows
    }

    private static func countFiles<ID: Hashable>(_ nodes: [DiffFileTreeNode<ID>]) -> Int {
        var total = 0
        for node in nodes {
            switch node.kind {
            case .folder(let children): total += countFiles(children)
            case .file: total += 1
            }
        }
        return total
    }

    /// Extracts ordered file IDs visible in the flattened tree (skipping files inside collapsed folders)
    /// so Up/Down arrow navigation works identically in tree and flat sidebar modes.
    static func visibleFileIDs<ID: Hashable>(in rows: [DiffFlatTreeRow<ID>]) -> [ID] {
        rows.compactMap { row in
            if case .file(let fileId, _, _, _, _) = row.kind {
                return fileId
            }
            return nil
        }
    }
}

enum DiffFileListNavigation {
    /// Returns the adjacent file ID when moving up or down in a flat diff file list,
    /// clamping at the first and last entries and selecting first/last when nothing is selected.
    static func adjacentFileID<ID: Equatable>(
        in fileIDs: [ID],
        selectedID: ID?,
        movingUp: Bool
    ) -> ID? {
        guard !fileIDs.isEmpty else { return nil }
        guard let selectedID, let idx = fileIDs.firstIndex(of: selectedID) else {
            return movingUp ? fileIDs.last : fileIDs.first
        }
        let nextIndex = movingUp ? max(0, idx - 1) : min(fileIDs.count - 1, idx + 1)
        return fileIDs[nextIndex]
    }
}
