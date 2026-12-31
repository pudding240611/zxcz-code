import Foundation

struct RemoteFilePreviewTarget: Equatable, Sendable {
    let relativePath: String
    let line: Int?
}

/// Resolves Markdown and editor-scheme links targeting remote `.zxcz-remote` workspaces
/// to safe, workspace-relative preview targets so clicks open the in-app read-only
/// file viewer instead of launching host Finder/editor apps against placeholder paths.
enum RemoteFilePreviewResolver {
    private static let remoteMarker = ".zxcz-remote"
    private static let supportedEditorSchemes: Set<String> = [
        "vscode",
        "vscode-insiders",
        "cursor",
        "windsurf",
        "zed",
    ]
    private static let nonFileSchemes: Set<String> = [
        "http",
        "https",
        "mailto",
        "tel",
        "data",
        "javascript",
        "about",
    ]

    static func isRemoteWorkspacePlaceholderPath(_ rawPath: String?) -> Bool {
        extractRemotePlaceholderRoot(rawPath) != nil
    }

    static func extractRemotePlaceholderRoot(_ rawPath: String?) -> String? {
        guard let rawPath else { return nil }
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !containsUnsafeControl(trimmed) else { return nil }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        let segments = normalized.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard let markerIndex = segments.firstIndex(of: remoteMarker),
              markerIndex + 1 < segments.count else {
            return nil
        }
        let bindingId = segments[markerIndex + 1]
        guard !bindingId.isEmpty, bindingId != ".", bindingId != ".." else { return nil }
        let prefix = segments[0...(markerIndex + 1)].joined(separator: "/")
        return normalized.hasPrefix("/") ? "/\(prefix)" : prefix
    }

    /// Returns a safe workspace-relative target when `href` should be routed to the in-app
    /// read-only file preview for a remote workspace, or `nil` if the link is a normal web
    /// link or does not target a remote workspace.
    static func resolve(href rawHref: String, workspaceRoot: String?) -> RemoteFilePreviewTarget? {
        let href = rawHref.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !href.isEmpty, !href.hasPrefix("#"), !containsUnsafeControl(href) else {
            return nil
        }

        let activePlaceholderRoot = extractRemotePlaceholderRoot(workspaceRoot)

        if let scheme = extractScheme(href) {
            if nonFileSchemes.contains(scheme) {
                return nil
            }
            if scheme == "file" {
                guard let extracted = parseFileUriPath(href) else { return nil }
                return resolveAbsoluteCandidate(
                    extracted.path,
                    line: extracted.line,
                    activePlaceholderRoot: activePlaceholderRoot
                )
            }
            if supportedEditorSchemes.contains(scheme) {
                guard let extracted = parseEditorUriPath(href, scheme: scheme) else { return nil }
                return resolveAbsoluteCandidate(
                    extracted.path,
                    line: extracted.line,
                    activePlaceholderRoot: activePlaceholderRoot
                )
            }
            return nil
        }

        // Plain path (absolute or relative): only intercept when the link itself or active
        // workspace is a `.zxcz-remote` placeholder workspace.
        let (pathPart, line) = splitPathAndLine(href)
        let decodedPath = pathPart.removingPercentEncoding ?? pathPart
        guard !containsUnsafeControl(decodedPath) else { return nil }

        if decodedPath.hasPrefix("/") {
            return resolveAbsoluteCandidate(
                decodedPath,
                line: line,
                activePlaceholderRoot: activePlaceholderRoot
            )
        }

        guard let activePlaceholderRoot else { return nil }
        guard let normalizedRelative = normalizeSafeRelativePath(decodedPath) else { return nil }
        // Confirm the active root itself is clean.
        guard extractRemotePlaceholderRoot(activePlaceholderRoot) != nil else { return nil }
        return RemoteFilePreviewTarget(relativePath: normalizedRelative, line: line)
    }

    /// Returns true if a link targets a `.zxcz-remote` path with an unsafe/malformed URI
    /// that must be blocked from falling through to `NSWorkspace.shared.open`.
    static func shouldBlockHostOpen(href rawHref: String, workspaceRoot: String?) -> Bool {
        let href = rawHref.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !href.isEmpty else { return false }
        if resolve(href: href, workspaceRoot: workspaceRoot) != nil {
            return true
        }
        let lower = href.lowercased()
        guard lower.contains(remoteMarker) else { return false }
        if let scheme = extractScheme(href), nonFileSchemes.contains(scheme) {
            return false
        }
        return true
    }

    private static func resolveAbsoluteCandidate(
        _ rawPath: String,
        line: Int?,
        activePlaceholderRoot: String?
    ) -> RemoteFilePreviewTarget? {
        let normalized = rawPath.replacingOccurrences(of: "\\", with: "/")
        guard let candidateRoot = extractRemotePlaceholderRoot(normalized) else {
            return nil
        }
        if let activePlaceholderRoot, candidateRoot != activePlaceholderRoot {
            return nil
        }
        let prefixWithSlash = candidateRoot.hasSuffix("/") ? candidateRoot : "\(candidateRoot)/"
        guard normalized.hasPrefix(prefixWithSlash) else { return nil }
        let tail = String(normalized.dropFirst(prefixWithSlash.count))
        guard let safeRelative = normalizeSafeRelativePath(tail) else { return nil }
        return RemoteFilePreviewTarget(relativePath: safeRelative, line: line)
    }

    private static func parseFileUriPath(_ href: String) -> (path: String, line: Int?)? {
        let (withoutLocation, line) = splitPathAndLine(href)
        guard let afterScheme = stripCaseInsensitivePrefix(withoutLocation, prefix: "file://") else {
            return nil
        }
        // Reject non-empty authority (e.g. `file://evil.example/...`) except `localhost`.
        let pathPart: String
        if afterScheme.hasPrefix("/") {
            pathPart = afterScheme
        } else if let slashIdx = afterScheme.firstIndex(of: "/") {
            let host = String(afterScheme[..<slashIdx]).lowercased()
            guard host == "localhost" else { return nil }
            pathPart = String(afterScheme[slashIdx...])
        } else {
            return nil
        }
        let decoded = pathPart.removingPercentEncoding ?? pathPart
        guard !containsUnsafeControl(decoded) else { return nil }
        return (decoded, line)
    }

    private static func parseEditorUriPath(_ href: String, scheme: String) -> (path: String, line: Int?)? {
        let (withoutLocation, line) = splitPathAndLine(href)
        guard let afterScheme = stripCaseInsensitivePrefix(withoutLocation, prefix: "\(scheme)://") else {
            return nil
        }
        guard let afterHost = stripCaseInsensitivePrefix(afterScheme, prefix: "file") else {
            return nil
        }
        guard afterHost.hasPrefix("/") else { return nil }
        let decoded = afterHost.removingPercentEncoding ?? afterHost
        guard !containsUnsafeControl(decoded) else { return nil }
        return (decoded, line)
    }

    private static func splitPathAndLine(_ raw: String) -> (String, Int?) {
        var base = raw
        var parsedLine: Int?

        if let hashIdx = base.firstIndex(of: "#") {
            let fragment = String(base[base.index(after: hashIdx)...])
            base = String(base[..<hashIdx])
            parsedLine = parseLineFragment(fragment)
        }
        if let queryIdx = base.firstIndex(of: "?") {
            base = String(base[..<queryIdx])
        }
        if parsedLine == nil {
            // Trailing `:line` or `:line:column` (e.g. `src/App.tsx:42` or `src/App.tsx:42:5`).
            let stripped = stripTrailingLineColumn(base)
            base = stripped.path
            parsedLine = stripped.line
        }
        return (base, parsedLine)
    }

    private static func parseLineFragment(_ fragment: String) -> Int? {
        let trimmed = fragment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let upper = trimmed.uppercased()
        let digitsSource: Substring
        if upper.hasPrefix("L") {
            digitsSource = trimmed.dropFirst()
        } else {
            digitsSource = trimmed[...]
        }
        let leadingDigits = digitsSource.prefix(while: { $0.isNumber })
        guard !leadingDigits.isEmpty, let value = Int(leadingDigits), value > 0 else { return nil }
        return value
    }

    private static func stripTrailingLineColumn(_ path: String) -> (path: String, line: Int?) {
        let parts = path.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 2 else { return (path, nil) }
        if parts.count >= 3,
           let col = Int(parts[parts.count - 1]), col > 0,
           let line = Int(parts[parts.count - 2]), line > 0 {
            let prefix = parts[0..<(parts.count - 2)].joined(separator: ":")
            if !prefix.isEmpty && !prefix.hasSuffix("://") {
                return (prefix, line)
            }
        }
        if let line = Int(parts[parts.count - 1]), line > 0 {
            let prefix = parts[0..<(parts.count - 1)].joined(separator: ":")
            if !prefix.isEmpty && !prefix.hasSuffix("://") {
                return (prefix, line)
            }
        }
        return (path, nil)
    }

    private static func normalizeSafeRelativePath(_ raw: String) -> String? {
        let replaced = raw.replacingOccurrences(of: "\\", with: "/")
        guard !replaced.isEmpty, !replaced.hasPrefix("/"), !containsUnsafeControl(replaced) else {
            return nil
        }
        var output: [String] = []
        for segment in replaced.split(separator: "/", omittingEmptySubsequences: false) {
            let s = String(segment)
            if s.isEmpty || s == "." { continue }
            if s == ".." { return nil }
            output.append(s)
        }
        guard !output.isEmpty else { return nil }
        return output.joined(separator: "/")
    }

    private static func extractScheme(_ href: String) -> String? {
        guard let range = href.range(of: ":") else { return nil }
        let prefix = String(href[..<range.lowerBound])
        guard !prefix.isEmpty,
              let first = prefix.unicodeScalars.first,
              CharacterSet.letters.contains(first),
              prefix.unicodeScalars.allSatisfy({
                  CharacterSet.alphanumerics.contains($0) || $0 == "+" || $0 == "-" || $0 == "."
              }) else {
            return nil
        }
        // Distinguish `src/App.tsx:42` (contains `/`) from real schemes (`vscode://`, `file://`, `https://`).
        let afterColon = href[range.upperBound...]
        if afterColon.hasPrefix("//") || nonFileSchemes.contains(prefix.lowercased()) {
            return prefix.lowercased()
        }
        return nil
    }

    private static func stripCaseInsensitivePrefix(_ value: String, prefix: String) -> String? {
        guard value.count >= prefix.count else { return nil }
        let idx = value.index(value.startIndex, offsetBy: prefix.count)
        guard value[..<idx].lowercased() == prefix.lowercased() else { return nil }
        return String(value[idx...])
    }

    private static func containsUnsafeControl(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.value <= 0x1F || $0.value == 0x7F }
    }
}

struct WorkspaceFilePreviewSlice: Equatable, Sendable {
    let previewText: String
    let truncated: Bool
    /// Highest 1-based source line number that actually has content in the preview body
    /// before the truncation footer is appended. When a byte cap lands immediately after `\n`,
    /// the following line was completely omitted and is NOT counted here.
    let visibleSourceLineCount: Int

    func isLineBeyondPreview(_ line: Int) -> Bool {
        truncated && line > visibleSourceLineCount
    }
}

enum WorkspaceFilePreviewTruncation {
    static let truncationFooter = "\n\n… (truncated preview)"

    static func truncateUTF8(_ text: String, maxBytes: Int, serverTruncated: Bool = false) -> WorkspaceFilePreviewSlice {
        let utf8 = text.utf8
        let clientTruncated = utf8.count > maxBytes
        if !clientTruncated && !serverTruncated {
            let lineCount = max(1, countNewlines(in: text) + 1)
            return WorkspaceFilePreviewSlice(
                previewText: text,
                truncated: false,
                visibleSourceLineCount: lineCount
            )
        }
        let body: String
        if clientTruncated {
            var end = utf8.index(utf8.startIndex, offsetBy: max(0, maxBytes))
            while end > utf8.startIndex && (utf8[end] & 0xC0) == 0x80 {
                end = utf8.index(before: end)
            }
            body = String(decoding: utf8[..<end], as: UTF8.self)
        } else {
            body = text
        }
        let newlines = countNewlines(in: body)
        let visibleLines: Int
        if body.isEmpty {
            visibleLines = 0
        } else if body.utf8.last == 0x0A {
            visibleLines = newlines
        } else {
            visibleLines = newlines + 1
        }
        return WorkspaceFilePreviewSlice(
            previewText: body + truncationFooter,
            truncated: true,
            visibleSourceLineCount: visibleLines
        )
    }

    private static func countNewlines(in text: String) -> Int {
        var count = 0
        for byte in text.utf8 where byte == 0x0A {
            count += 1
        }
        return count
    }
}
