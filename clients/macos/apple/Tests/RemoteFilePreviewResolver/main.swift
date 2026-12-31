import Foundation

private let remoteRoot = "/home/dev/.zxcz-remote/binding-umbrella-1"
private let remoteSubRepoRoot = "/home/dev/.zxcz-remote/binding-umbrella-1/frontend"

// 1. Placeholder detection & root extraction
precondition(RemoteFilePreviewResolver.isRemoteWorkspacePlaceholderPath(remoteRoot))
precondition(RemoteFilePreviewResolver.extractRemotePlaceholderRoot(remoteSubRepoRoot) == remoteRoot)
precondition(!RemoteFilePreviewResolver.isRemoteWorkspacePlaceholderPath("/Users/dev/code/zxcz-code"))
precondition(!RemoteFilePreviewResolver.isRemoteWorkspacePlaceholderPath("/home/dev/.zxcz-remote"))
precondition(!RemoteFilePreviewResolver.isRemoteWorkspacePlaceholderPath("/home/dev/.zxcz-remote/.."))

// 2. Relative markdown file links inside a remote workspace route to in-app preview
do {
    let t1 = RemoteFilePreviewResolver.resolve(href: "frontend/src/App.tsx#L42", workspaceRoot: remoteRoot)
    precondition(t1 == RemoteFilePreviewTarget(relativePath: "frontend/src/App.tsx", line: 42))

    let t2 = RemoteFilePreviewResolver.resolve(href: "./src/main.rs:18:4", workspaceRoot: remoteRoot)
    precondition(t2 == RemoteFilePreviewTarget(relativePath: "src/main.rs", line: 18))

    let t3 = RemoteFilePreviewResolver.resolve(href: "README.md", workspaceRoot: remoteRoot)
    precondition(t3 == RemoteFilePreviewTarget(relativePath: "README.md", line: nil))
}

// 3. Editor-scheme links (vscode://, cursor://, zed://) targeting .zxcz-remote route to preview
do {
    let vscode = RemoteFilePreviewResolver.resolve(
        href: "vscode://file\(remoteRoot)/frontend/src/App.tsx:21",
        workspaceRoot: remoteRoot
    )
    precondition(vscode == RemoteFilePreviewTarget(relativePath: "frontend/src/App.tsx", line: 21))

    let cursor = RemoteFilePreviewResolver.resolve(
        href: "cursor://file\(remoteRoot)/docs/guide.md#L7-L12",
        workspaceRoot: remoteRoot
    )
    precondition(cursor == RemoteFilePreviewTarget(relativePath: "docs/guide.md", line: 7))

    let fileUri = RemoteFilePreviewResolver.resolve(
        href: "file://\(remoteRoot)/pkg/mod.ts#L9",
        workspaceRoot: remoteRoot
    )
    precondition(fileUri == RemoteFilePreviewTarget(relativePath: "pkg/mod.ts", line: 9))
}

// 4. Normal web links and native workspace links are untouched
do {
    precondition(RemoteFilePreviewResolver.resolve(href: "https://github.com/pudding240611/zxcz-code", workspaceRoot: remoteRoot) == nil)
    precondition(!RemoteFilePreviewResolver.shouldBlockHostOpen(href: "https://example.com/.zxcz-remote/foo", workspaceRoot: remoteRoot))
    precondition(RemoteFilePreviewResolver.resolve(href: "frontend/src/App.tsx#L42", workspaceRoot: "/Users/dev/code/app") == nil)
    precondition(RemoteFilePreviewResolver.resolve(href: "#section", workspaceRoot: remoteRoot) == nil)
}

// 5. Security boundaries: traversal, cross-workspace escape, remote file:// authority, NUL/control chars
do {
    precondition(RemoteFilePreviewResolver.resolve(href: "../etc/passwd", workspaceRoot: remoteRoot) == nil)
    precondition(RemoteFilePreviewResolver.resolve(href: "frontend/../../etc/passwd", workspaceRoot: remoteRoot) == nil)
    precondition(RemoteFilePreviewResolver.resolve(href: "file://evil.example\(remoteRoot)/a.txt", workspaceRoot: remoteRoot) == nil)
    precondition(RemoteFilePreviewResolver.shouldBlockHostOpen(href: "file://evil.example\(remoteRoot)/a.txt", workspaceRoot: remoteRoot))
    precondition(RemoteFilePreviewResolver.resolve(href: "vscode://file/home/dev/.zxcz-remote/other-binding/secret.txt", workspaceRoot: remoteRoot) == nil)
    precondition(RemoteFilePreviewResolver.shouldBlockHostOpen(href: "vscode://file/home/dev/.zxcz-remote/other-binding/secret.txt", workspaceRoot: remoteRoot))
    precondition(RemoteFilePreviewResolver.resolve(href: "src/foo\0.ts", workspaceRoot: remoteRoot) == nil)
}

// 6. Workspace file preview UTF-8 truncation & exact visible line boundary checks
do {
    // Untruncated text keeps all lines visible.
    let full = WorkspaceFilePreviewTruncation.truncateUTF8("a\nb\nc", maxBytes: 100)
    precondition(!full.truncated)
    precondition(full.visibleSourceLineCount == 3)
    precondition(!full.isLineBeyondPreview(3))

    // Byte cap landing immediately after `\n`: lines 1..2 are visible, line 3 is completely omitted -> beyond preview.
    let newlineBoundary = WorkspaceFilePreviewTruncation.truncateUTF8("abc\ndef\nghi", maxBytes: 8)
    precondition(newlineBoundary.truncated)
    precondition(newlineBoundary.previewText == "abc\ndef\n" + WorkspaceFilePreviewTruncation.truncationFooter)
    precondition(newlineBoundary.visibleSourceLineCount == 2, "expected 2 visible lines when capped after newline, got \(newlineBoundary.visibleSourceLineCount)")
    precondition(!newlineBoundary.isLineBeyondPreview(2))
    precondition(newlineBoundary.isLineBeyondPreview(3), "first omitted line after trailing newline must be beyond preview")

    // Byte cap landing mid-line on line 3: line 3 prefix is visible, line 4 is beyond preview.
    let midLine = WorkspaceFilePreviewTruncation.truncateUTF8("abc\ndef\nghi\njkl", maxBytes: 9)
    precondition(midLine.truncated)
    precondition(midLine.visibleSourceLineCount == 3, "expected 3 visible lines when capped mid-line 3, got \(midLine.visibleSourceLineCount)")
    precondition(!midLine.isLineBeyondPreview(3))
    precondition(midLine.isLineBeyondPreview(4))

    // Multi-byte UTF-8 boundary before first character completes backs up to empty body -> line 1 is beyond preview.
    let multiByte = WorkspaceFilePreviewTruncation.truncateUTF8("🚀\nsecond", maxBytes: 2)
    precondition(multiByte.truncated)
    precondition(multiByte.visibleSourceLineCount == 0)
    precondition(multiByte.isLineBeyondPreview(1))

    // Server pre-truncated short preview (< maxBytes) preserves truncated flag and exact visible line count.
    let serverShortNewline = WorkspaceFilePreviewTruncation.truncateUTF8("line1\nline2\n", maxBytes: 120_000, serverTruncated: true)
    precondition(serverShortNewline.truncated)
    precondition(serverShortNewline.previewText == "line1\nline2\n" + WorkspaceFilePreviewTruncation.truncationFooter)
    precondition(serverShortNewline.visibleSourceLineCount == 2, "expected 2 visible lines for server-truncated trailing-newline body, got \(serverShortNewline.visibleSourceLineCount)")
    precondition(!serverShortNewline.isLineBeyondPreview(2))
    precondition(serverShortNewline.isLineBeyondPreview(3), "first server-omitted line must report beyond preview")

    let serverShortMidLine = WorkspaceFilePreviewTruncation.truncateUTF8("line1\nline2", maxBytes: 120_000, serverTruncated: true)
    precondition(serverShortMidLine.truncated)
    precondition(serverShortMidLine.visibleSourceLineCount == 2)
    precondition(!serverShortMidLine.isLineBeyondPreview(2))
    precondition(serverShortMidLine.isLineBeyondPreview(3))

    let serverShortEmpty = WorkspaceFilePreviewTruncation.truncateUTF8("", maxBytes: 120_000, serverTruncated: true)
    precondition(serverShortEmpty.truncated)
    precondition(serverShortEmpty.visibleSourceLineCount == 0)
    precondition(serverShortEmpty.isLineBeyondPreview(1))
}

print("RemoteFilePreviewResolver tests passed.")
