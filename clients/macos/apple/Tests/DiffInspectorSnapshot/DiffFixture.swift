import Observation

enum FfiDiffLineKind { case added, removed, context }
struct FfiDiffLine: Equatable {
    let kind: FfiDiffLineKind
    let oldLine, newLine: UInt32?
    let text: String
}
struct FfiDiffHunk: Equatable {
    let header: String
    let oldStart, newStart: UInt32
    let lines: [FfiDiffLine]
}
struct FfiDiffRepository: Equatable { let id, name, relativePath: String }
struct FfiDiffFile: Equatable {
    let path: String
    let additions, deletions: UInt32
    let isBinary: Bool
    let hunks: [FfiDiffHunk]
    let repository: FfiDiffRepository?
}
struct FixtureDiff {
    let files: [FfiDiffFile]
    let totalAdditions, totalDeletions: UInt32
    let truncated: Bool
}

// Deliberately no server, repository, keychain or connection methods.
@Observable @MainActor final class ClientStore {
    let isLoadingDiff = false
    private(set) var activeDiff: FixtureDiff?
    private(set) var refreshes = 0

    func refreshActiveDiff() {
        refreshes += 1
        if refreshes > 1 { activeDiff = Self.data(first: "Fresh Morning", tracked: true) }
    }

    init() { activeDiff = Self.data(first: "Sunrise Meadow") }

    private static func data(first: String, tracked: Bool = false) -> FixtureDiff {
        func block(_ marker: String, _ old: UInt32, _ new: UInt32) -> FfiDiffHunk {
            var lines = [
                FfiDiffLine(kind: .removed, oldLine: old, newLine: nil, text: "\(marker) before"),
                FfiDiffLine(kind: .added, oldLine: nil, newLine: new, text: "\(marker) after"),
            ]
            for i: UInt32 in 1..<48 {
                lines.append(FfiDiffLine(kind: .context, oldLine: old + i, newLine: new + i,
                                         text: i == 1 ? "Keep this context" : "Fixture context \(i)"))
            }
            return FfiDiffHunk(header: "@@ -\(old),48 +\(new),48 @@ \(marker)",
                               oldStart: old, newStart: new, lines: lines)
        }
        var files = [
            FfiDiffFile(path: "alpha.swift", additions: 3, deletions: 3, isBinary: false, hunks: [
                block(first, 1, 1), block("Cobalt Harbor", 80, 82), block("Cedar Trail", 160, 162),
            ], repository: nil),
            FfiDiffFile(path: "beta.swift", additions: 2, deletions: 2, isBinary: false,
                        hunks: [block("Amber Hill", 1, 1), block("Silver Lake", 70, 70)], repository: nil),
        ]
        if tracked {
            for (name, marker) in [("West", "Copper Valley"), ("East", "Indigo Lake")] {
                files.append(FfiDiffFile(path: "alpha.swift", additions: 1, deletions: 1, isBinary: false,
                                         hunks: [block(marker, 1, 1)],
                                         repository: .init(id: "/private/fixture/\(name)", name: name, relativePath: name)))
            }
        }
        return FixtureDiff(files: files, totalAdditions: tracked ? 7 : 5, totalDeletions: tracked ? 7 : 5, truncated: true)
    }
}
