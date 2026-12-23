import Foundation

enum ProjectCloneHelpers {
    private static let githubShorthandPattern = #"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$"#
    private static let incompleteOwnerPattern = #"^[A-Za-z0-9._-]+/?$"#
    private static let scpLikePattern = #"^[^/\\:@]+@[^/\\:]+:.+"#

    static func githubIncompleteOwnerMessage(_ rawInput: String) -> String? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.range(of: incompleteOwnerPattern, options: .regularExpression) != nil {
            return "Enter the full owner/repository name."
        }
        return nil
    }

    /// Normalizes a pasted GitHub shorthand (`owner/repo`) or browser URL
    /// (`https://github.com/owner/repo/tree/main`) into a cloneable URL while leaving
    /// explicit SSH/HTTPS/local Git URLs intact.
    static func normalizePastedCloneUrl(_ rawInput: String) -> String {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        if trimmed.range(of: githubShorthandPattern, options: .regularExpression) != nil {
            let repo = trimmed.hasSuffix(".git") ? String(trimmed.dropLast(4)) : trimmed
            return "https://github.com/\(repo).git"
        }

        if let parsed = URL(string: trimmed),
           let scheme = parsed.scheme?.lowercased(),
           (scheme == "https" || scheme == "http"),
           let host = parsed.host?.lowercased() {
            let segments = parsed.pathComponents.filter { $0 != "/" && !$0.isEmpty }
            if host == "github.com", segments.count >= 2 {
                let owner = segments[0]
                let repo = stripGitSuffix(segments[1])
                if !owner.isEmpty, !repo.isEmpty {
                    return "https://github.com/\(owner)/\(repo).git"
                }
            } else if host == "bitbucket.org", segments.count >= 2 {
                let workspace = segments[0]
                let repo = stripGitSuffix(segments[1])
                if !workspace.isEmpty, !repo.isEmpty {
                    return "https://bitbucket.org/\(workspace)/\(repo).git"
                }
            }
        }

        return trimmed
    }

    static func cloneDirectoryName(_ repositoryOrRemoteUrl: String) -> String {
        let trimmed = repositoryOrRemoteUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        let isScpLike = trimmed.range(of: scpLikePattern, options: .regularExpression) != nil
        let isLocalPath = !trimmed.contains("://") && !isScpLike && (trimmed.hasPrefix("/") || trimmed.hasPrefix("~/") || trimmed.hasPrefix("./") || trimmed.hasPrefix("../"))

        let withoutQuery: String
        if isLocalPath {
            withoutQuery = trimmed
        } else if isScpLike {
            withoutQuery = trimmed.split(separator: "?", maxSplits: 1).first.map(String.init) ?? trimmed
        } else {
            withoutQuery = trimmed.components(separatedBy: CharacterSet(charactersIn: "?#")).first ?? trimmed
        }

        let schemeRange = withoutQuery.range(of: "://")
        let hasHost = schemeRange != nil || isScpLike
        let pathPart = schemeRange.map { String(withoutQuery[$0.upperBound...]) } ?? withoutQuery
        let segments = pathPart
            .components(separatedBy: CharacterSet(charactersIn: "/\\:"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        if hasHost && segments.count < 2 {
            return ""
        }
        guard let last = segments.last else { return "" }
        if hasHost && segments.count == 2 && last.allSatisfy(\.isNumber) {
            return ""
        }
        return stripGitSuffix(last)
    }

    /// Computes `<repo>` (default) or `<host>/<owner>/<repo>` (when `ghqCloneLayout` is enabled).
    static func cloneDirectoryPath(
        remoteUrl: String,
        ghqCloneLayout: Bool,
        repository: String? = nil
    ) -> String {
        if ghqCloneLayout, let ghqPath = ghqRepositoryPath(remoteUrl: remoteUrl) {
            return ghqPath
        }
        let target = (repository?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap {
            $0.isEmpty ? nil : $0
        } ?? remoteUrl
        return cloneDirectoryName(target)
    }

    static func cloneDestinationPath(baseDirectory: String, directoryPath: String) -> String {
        let base = baseDirectory.trimmingCharacters(in: .whitespacesAndNewlines)
        let dir = directoryPath.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if base.isEmpty { return dir }
        if dir.isEmpty { return base }
        if base == "/" { return "/\(dir)" }
        let cleanBase = base.hasSuffix("/") ? String(base.dropLast()) : base
        return "\(cleanBase)/\(dir)"
    }

    static func inferProjectTitle(fromPath path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty else { return "" }
        let last = trimmed.split(separator: "/").last.map(String.init) ?? trimmed
        return stripGitSuffix(last)
    }

    static func defaultCloneBaseDirectory(configuredBase: String, projectRoots: [String]) -> String {
        let trimmedBase = configuredBase.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedBase.isEmpty {
            let anchored = trimmedBase == "~"
                || trimmedBase.hasPrefix("/")
                || trimmedBase.hasPrefix("~/")
                || trimmedBase.hasPrefix("./")
                || trimmedBase.hasPrefix("../")
            let normalized = anchored ? trimmedBase : "~/\(trimmedBase)"
            return normalized.hasSuffix("/") ? normalized : normalized + "/"
        }
        for root in projectRoots {
            let trimmed = root.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !trimmed.contains("/.zxcz-remote/") else { continue }
            let parent = (trimmed as NSString).deletingLastPathComponent
            if !parent.isEmpty && parent != "/" {
                return parent.hasSuffix("/") ? parent : parent + "/"
            }
        }
        return "~/"
    }

    private static func stripGitSuffix(_ segment: String) -> String {
        segment.hasSuffix(".git") ? String(segment.dropLast(4)) : segment
    }

    private static func ghqRepositoryPath(remoteUrl: String) -> String? {
        let trimmed = remoteUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let host: String
        let rawPath: String
        if let parsed = URL(string: trimmed),
           let scheme = parsed.scheme?.lowercased(),
           ["https", "http", "ssh", "git"].contains(scheme),
           let parsedHost = parsed.host,
           !parsedHost.isEmpty {
            host = parsedHost.lowercased()
            rawPath = parsed.path
        } else if trimmed.range(of: scpLikePattern, options: .regularExpression) != nil,
                  let atIdx = trimmed.firstIndex(of: "@"),
                  let colonIdx = trimmed[atIdx...].firstIndex(of: ":") {
            host = String(trimmed[trimmed.index(after: atIdx)..<colonIdx]).lowercased()
            rawPath = String(trimmed[trimmed.index(after: colonIdx)...])
        } else {
            return nil
        }

        let parts = rawPath
            .split(separator: "/")
            .map(String.init)
            .filter { !$0.isEmpty }
        guard parts.count >= 2 else { return nil }
        guard !parts.contains("..") && !parts.contains(".") else { return nil }

        var cleaned = parts
        cleaned[cleaned.count - 1] = stripGitSuffix(cleaned[cleaned.count - 1])
        guard cleaned.allSatisfy({ !$0.isEmpty }) else { return nil }
        return ([host] + cleaned).joined(separator: "/")
    }
}
