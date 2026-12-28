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

print("RemoteFilePreviewResolver tests passed.")
