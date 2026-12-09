struct DiffHunkLocation: Hashable {
    let filePath: String
    let index: Int
    let oldStart: UInt32
    let newStart: UInt32

    init(file: FfiDiffFile, index: Int) {
        filePath = file.path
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
