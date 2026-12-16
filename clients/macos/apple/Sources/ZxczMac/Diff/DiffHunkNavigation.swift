// Swift String equality normalizes Unicode, but Git paths on the host are byte-exact.
private struct DiffPathBytes: Hashable {
    let bytes: String.UTF8View

    init(_ path: String) { bytes = path.utf8 }
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.bytes.elementsEqual(rhs.bytes) }
    func hash(into hasher: inout Hasher) { for byte in bytes { hasher.combine(byte) } }
}

struct DiffFileID: Hashable {
    fileprivate let repositoryID: DiffPathBytes?
    fileprivate let path: DiffPathBytes
}

extension FfiDiffFile {
    var diffID: DiffFileID { DiffFileID(repositoryID: repository.map { DiffPathBytes($0.id) }, path: DiffPathBytes(path)) }
}

struct DiffFileList {
    let files: [FfiDiffFile]
    private let duplicatePaths: Set<DiffPathBytes>
    private let repositoryLabels: [DiffPathBytes: String]

    init(_ files: [FfiDiffFile]) {
        self.files = files
        var seen: Set<DiffPathBytes> = [], duplicates: Set<DiffPathBytes> = []
        for path in files.lazy.map({ $0.diffID.path }) where !seen.insert(path).inserted { duplicates.insert(path) }
        duplicatePaths = duplicates

        var repositories: [DiffPathBytes: FfiDiffRepository] = [:]
        for file in files where duplicates.contains(file.diffID.path) {
            if let repository = file.repository { repositories[DiffPathBytes(repository.id)] = repository }
        }
        var labels: [DiffPathBytes: String] = [:]
        for (caption, group) in Dictionary(grouping: repositories.values, by: Self.caption) {
            for (i, repo) in group.sorted(by: { $0.id.utf8.lexicographicallyPrecedes($1.id.utf8) }).enumerated() {
                let prefix = group.count == 1 ? "Repository" : "Repository \(i + 1)"
                labels[DiffPathBytes(repo.id)] = caption.isEmpty ? prefix : "\(prefix): \(caption)"
            }
        }
        repositoryLabels = labels
    }

    func selected(_ id: DiffFileID?) -> FfiDiffFile? {
        files.first(where: { $0.diffID == id }) ?? files.first
    }

    func repositoryLabel(for file: FfiDiffFile) -> String? {
        guard duplicatePaths.contains(file.diffID.path) else { return nil }
        guard let repository = file.repository else { return "Thread folder" }
        return repositoryLabels[DiffPathBytes(repository.id)]
    }

    private static func caption(_ repo: FfiDiffRepository) -> String {
        // The server's stable ID may be an absolute path. Only display a name and a relative hint.
        let name = repo.name.contains(where: { "/\\:".contains($0) }) ? "" : repo.name
        let path = repo.relativePath
        guard !path.isEmpty, path != ".", path != name, !path.hasPrefix("/"),
              !path.hasPrefix("~"), !path.contains("\\"), !path.contains(":") else { return name }
        return name.isEmpty ? path : "\(name) (\(path))"
    }
}

struct DiffHunkLocation: Hashable {
    let fileID: DiffFileID
    let index: Int
    let oldStart: UInt32
    let newStart: UInt32

    init(file: FfiDiffFile, index: Int) {
        fileID = file.diffID
        self.index = index
        oldStart = file.hunks[index].oldStart
        newStart = file.hunks[index].newStart
    }

    func heading(total: Int, header: String) -> String {
        var parts = ["Change \(index + 1) of \(total)"]
        if oldStart > 0 { parts.append("old start line \(oldStart)") }
        if newStart > 0 { parts.append("new start line \(newStart)") }
        if !header.isEmpty { parts.append(header) }
        return parts.joined(separator: ", ")
    }
}

struct DiffHunkReview {
    private(set) var file: FfiDiffFile
    private(set) var revision: UInt64 = 0
    private var selection: DiffHunkLocation?
    private(set) var pendingFocus: DiffHunkLocation?

    init(file: FfiDiffFile) { self.file = file }

    var navigation: DiffHunkNavigation {
        DiffHunkNavigation(file: file, selection: selection)
    }

    mutating func accept(_ updated: FfiDiffFile) {
        file = updated
        revision &+= 1
        selection = nil
        pendingFocus = nil
    }

    mutating func show(_ target: DiffHunkLocation, revision displayedRevision: UInt64) -> Bool {
        guard revision == displayedRevision, !file.isBinary, file.hunks.indices.contains(target.index),
              DiffHunkLocation(file: file, index: target.index) == target else { return false }
        selection = target
        pendingFocus = target
        return true
    }

    mutating func takeFocus(for heading: DiffHunkLocation, revision mountedRevision: UInt64) -> Bool {
        guard revision == mountedRevision, pendingFocus == heading else { return false }
        pendingFocus = nil
        return true
    }
}

struct DiffHunkNavigation {
    let current: DiffHunkLocation?
    let previous: DiffHunkLocation?
    let next: DiffHunkLocation?

    init(file: FfiDiffFile, selection: DiffHunkLocation?) {
        guard !file.isBinary, !file.hunks.isEmpty else {
            current = nil
            previous = nil
            next = nil
            return
        }
        let index: Int
        if let selection, file.hunks.indices.contains(selection.index),
           DiffHunkLocation(file: file, index: selection.index) == selection {
            index = selection.index
        } else {
            index = 0
        }
        current = DiffHunkLocation(file: file, index: index)
        previous = index > 0 ? DiffHunkLocation(file: file, index: index - 1) : nil
        next = index + 1 < file.hunks.count ? DiffHunkLocation(file: file, index: index + 1) : nil
    }
}

extension FfiDiffLine {
    var spokenDescription: String {
        var parts: [String]
        switch kind {
        case .added:
            parts = ["Added"]
            if let newLine { parts.append("new line \(newLine)") }
        case .removed:
            parts = ["Deleted"]
            if let oldLine { parts.append("old line \(oldLine)") }
        case .context:
            parts = ["Unchanged"]
            if let oldLine, oldLine == newLine {
                parts.append("line \(oldLine)")
            } else {
                if let oldLine { parts.append("old line \(oldLine)") }
                if let newLine { parts.append("new line \(newLine)") }
            }
        }
        return parts.joined(separator: ", ") + ": " + (text.allSatisfy(\.isWhitespace) ? "blank line" : text)
    }
}
