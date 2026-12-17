// Only the fields read by the production helper; no AppKit, FFI library, or repository required.
enum FfiDiffLineKind { case added, removed, context }
struct FfiDiffLine: Equatable {
    let kind: FfiDiffLineKind
    let oldLine, newLine: UInt32?
    let text: String
}
struct FfiDiffHunk: Equatable { let oldStart, newStart: UInt32; var lines: [FfiDiffLine] = [] }
struct FfiDiffRepository: Equatable { let id, name, relativePath: String }
struct FfiDiffFile: Equatable {
    let path: String
    let isBinary: Bool
    var hunks: [FfiDiffHunk]
    var repository: FfiDiffRepository? = nil
}

let start = FfiDiffHunk(oldStart: 0, newStart: 1)
let middle = FfiDiffHunk(oldStart: 15, newStart: 19)
let end = FfiDiffHunk(oldStart: 35, newStart: 0)
let alpha = FfiDiffFile(path: "alpha.swift", isBinary: false, hunks: [start, middle, end])
let west = FfiDiffRepository(id: "/private/example/west", name: "West", relativePath: "West")
let east = FfiDiffRepository(id: "/private/example/east", name: "East", relativePath: "../East")
let beta = FfiDiffFile(path: alpha.path, isBinary: false, hunks: [start, middle], repository: west)
let gamma = FfiDiffFile(path: alpha.path, isBinary: false, hunks: [start, middle, end], repository: east)
let files = DiffFileList([alpha, beta, gamma])
precondition(Set(files.files.map(\.diffID)).count == 3)
precondition(files.selected(beta.diffID) == beta && files.selected(gamma.diffID) == gamma)
precondition(files.selected(nil) == alpha && DiffFileList([beta, alpha]).selected(gamma.diffID) == beta)
precondition(files.repositoryLabel(for: alpha) == "Thread folder")
precondition(files.repositoryLabel(for: beta) == "Repository: West")
precondition(files.repositoryLabel(for: gamma) == "Repository: East (../East)")
precondition(DiffFileList([gamma]).repositoryLabel(for: gamma) == nil)

// Even identical or unusable display metadata must not expose a server path or label both rows alike.
var hiddenWest = beta, hiddenEast = gamma
hiddenWest.repository = .init(id: west.id, name: "/private/local/example", relativePath: "/private/example")
hiddenEast.repository = .init(id: east.id, name: #"C:\Private\Example"#, relativePath: #"C:/Private/Example"#)
let privateFiles = DiffFileList([hiddenWest, hiddenEast])
precondition(privateFiles.repositoryLabel(for: hiddenWest) == "Repository 2")
precondition(privateFiles.repositoryLabel(for: hiddenEast) == "Repository 1")
precondition(hiddenWest.diffID == beta.diffID) // renaming or redacting a label does not change identity.

// Use the decoded NFC/NFD and trailing-space spellings from the Git patch fixture.
// Identical hunks force selection and focus to depend on byte-exact file identity.
let nfc = "caf\u{e9}", nfd = "cafe\u{301}"
func unicodeFile(_ path: String, _ repositoryID: String) -> FfiDiffFile {
    FfiDiffFile(path: path, isBinary: false, hunks: [start, middle],
                repository: .init(id: repositoryID, name: "Cafe", relativePath: ""))
}
let repoA = unicodeFile("note ", nfc), repoB = unicodeFile("note ", nfd)
let pathA = unicodeFile(nfc, nfc), pathB = unicodeFile(nfd, nfc)
let plain = unicodeFile("note", nfc)
let unicode = DiffFileList([repoA, repoB, pathA, pathB, plain])
precondition(Set(unicode.files.map(\.diffID)).count == 5, "native identity collapsed byte-distinct Linux paths")
for expected in unicode.files {
    guard let selected = unicode.selected(expected.diffID), let repository = selected.repository else {
        preconditionFailure("expected a selected file and repository")
    }
    precondition(selected.path.utf8.elementsEqual(expected.path.utf8))
    precondition(repository.id.utf8.elementsEqual(expected.repository!.id.utf8))
    precondition(selected.hunks == expected.hunks)
}
for (other, current) in [(repoA, repoB), (pathA, pathB), (plain, repoA)] {
    let wrong = DiffHunkLocation(file: other, index: 1)
    let right = DiffHunkLocation(file: current, index: 1)
    precondition(DiffHunkNavigation(file: current, selection: wrong).current?.index == 0)
    var review = DiffHunkReview(file: current)
    precondition(!review.show(wrong, revision: review.revision))
    precondition(review.show(right, revision: review.revision))
    precondition(!review.takeFocus(for: wrong, revision: review.revision))
    precondition(review.takeFocus(for: right, revision: review.revision))
}
precondition(unicode.repositoryLabel(for: repoA) == "Repository 2: Cafe" && unicode.repositoryLabel(for: repoB) == "Repository 1: Cafe")
precondition(unicode.repositoryLabel(for: pathA) == nil && unicode.repositoryLabel(for: pathB) == nil)

let first = DiffHunkNavigation(file: alpha, selection: nil)
precondition(first.current?.index == 0 && first.previous == nil && first.next?.index == 1)
let second = DiffHunkNavigation(file: alpha, selection: first.next)
let header = "@@ -15,4 +19,4 @@ func draw()"
precondition(second.current?.heading(total: 3, header: header) ==
             "Change 2 of 3, old start line 15, new start line 19, \(header)")
precondition(second.previous == first.current && second.next?.index == 2)
let last = DiffHunkNavigation(file: alpha, selection: second.next)
precondition(last.previous == second.current && last.next == nil)
precondition(first.current?.heading(total: 3, header: "") == "Change 1 of 3, new start line 1")
precondition(last.current?.heading(total: 3, header: "") == "Change 3 of 3, old start line 35")

var review = DiffHunkReview(file: alpha)
let initialRevision = review.revision
let destination = second.current!
precondition(review.show(destination, revision: initialRevision))
precondition(!review.takeFocus(for: first.current!, revision: initialRevision)) // still the mounted heading
precondition(review.pendingFocus == destination)
precondition(review.takeFocus(for: destination, revision: initialRevision)) // the offscreen heading has now mounted
precondition(!review.takeFocus(for: destination, revision: initialRevision))
precondition(review.show(destination, revision: initialRevision))
precondition(review.show(last.current!, revision: initialRevision))
precondition(!review.takeFocus(for: destination, revision: initialRevision))
precondition(review.pendingFocus == last.current)
var refreshed = alpha
refreshed.hunks[1].lines = [.init(kind: .added, oldLine: nil, newLine: 19, text: "updated")]
review.accept(refreshed)
precondition(review.pendingFocus == nil && review.navigation.current?.index == 0)
precondition(!review.show(destination, revision: initialRevision)) // stale button, identical path and offsets
precondition(review.pendingFocus == nil && review.navigation.current?.index == 0)
precondition(review.show(destination, revision: review.revision))
precondition(!review.takeFocus(for: destination, revision: initialRevision))
precondition(review.takeFocus(for: destination, revision: review.revision))
precondition(review.show(destination, revision: review.revision))
review.accept(beta)
precondition(!review.takeFocus(for: destination, revision: review.revision))
let westTarget = DiffHunkLocation(file: beta, index: 1)
var eastReview = DiffHunkReview(file: gamma)
precondition(!eastReview.show(westTarget, revision: eastReview.revision)) // new detail, same revision/offsets
precondition(eastReview.show(DiffHunkLocation(file: gamma, index: 1), revision: eastReview.revision))
precondition(!eastReview.takeFocus(for: westTarget, revision: eastReview.revision))

// The second file deliberately shares the first two hunk positions with the first.
let switched = DiffHunkNavigation(file: beta, selection: second.current)
precondition(switched.current?.fileID == beta.diffID && switched.current?.index == 0)
precondition(switched.previous == nil && switched.next?.index == 1)
let reordered = FfiDiffFile(path: alpha.path, isBinary: false, hunks: [start, end, middle])
precondition(DiffHunkNavigation(file: reordered, selection: second.current).current?.index == 0)
let shortened = FfiDiffFile(path: alpha.path, isBinary: false, hunks: [start])
let reset = DiffHunkNavigation(file: shortened, selection: last.current)
precondition(reset.current?.index == 0 && reset.previous == nil && reset.next == nil)
for file in [FfiDiffFile(path: "empty", isBinary: false, hunks: []),
             FfiDiffFile(path: "image", isBinary: true, hunks: [middle])] {
    let navigation = DiffHunkNavigation(file: file, selection: second.current)
    precondition(navigation.current == nil && navigation.previous == nil && navigation.next == nil)
}

func spoken(_ kind: FfiDiffLineKind, _ old: UInt32?, _ new: UInt32?, _ text: String) -> String {
    FfiDiffLine(kind: kind, oldLine: old, newLine: new, text: text).spokenDescription
}
precondition(spoken(.added, nil, 19, "  let value = 2") == "Added, new line 19:   let value = 2")
precondition(spoken(.removed, 15, nil, "let value = 1") == "Deleted, old line 15: let value = 1")
precondition(spoken(.context, 16, 20, "return value") == "Unchanged, old line 16, new line 20: return value")
precondition(spoken(.context, 4, 4, "") == "Unchanged, line 4: blank line")
precondition(spoken(.context, nil, 5, "  ") == "Unchanged, new line 5: blank line")
precondition(spoken(.removed, nil, nil, "\t") == "Deleted: blank line")
print("Diff hunk navigation and spoken line checks passed")
