import Foundation

@inline(__always)
func check(_ cond: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
    if !cond() {
        fputs("FAIL \(file):\(line): \(message)\n", stderr)
        exit(1)
    }
}

// 1. Shorthand & browser URL normalization
check(
    ProjectCloneHelpers.normalizePastedCloneUrl("pudding240611/zxcz-code")
        == "https://github.com/pudding240611/zxcz-code.git",
    "GitHub shorthand should normalize to HTTPS .git URL"
)
check(
    ProjectCloneHelpers.normalizePastedCloneUrl("https://github.com/pudding240611/zxcz-code/tree/main")
        == "https://github.com/pudding240611/zxcz-code.git",
    "GitHub browser tree URL should normalize to repo .git URL"
)
check(
    ProjectCloneHelpers.normalizePastedCloneUrl("git@github.com:owner/repo.git")
        == "git@github.com:owner/repo.git",
    "SSH SCP-like URL should stay intact"
)
check(
    ProjectCloneHelpers.normalizePastedCloneUrl("https://gitlab.com/group/sub/project.git")
        == "https://gitlab.com/group/sub/project.git",
    "GitLab HTTPS URL should stay intact"
)

// 2. Incomplete GitHub owner validation
check(
    ProjectCloneHelpers.githubIncompleteOwnerMessage("octocat") != nil,
    "Single-segment owner should be flagged incomplete"
)
check(
    ProjectCloneHelpers.githubIncompleteOwnerMessage("octocat/") != nil,
    "Trailing-slash owner should be flagged incomplete"
)
check(
    ProjectCloneHelpers.githubIncompleteOwnerMessage("octocat/hello-world") == nil,
    "Full owner/repo should pass validation"
)

// 3. Clone directory path & ghq layout
check(
    ProjectCloneHelpers.cloneDirectoryPath(remoteUrl: "git@github.com:owner/repo.git", ghqCloneLayout: false)
        == "repo",
    "Default clone layout should use leaf repo name"
)
check(
    ProjectCloneHelpers.cloneDirectoryPath(remoteUrl: "git@github.com:owner/repo.git", ghqCloneLayout: true)
        == "github.com/owner/repo",
    "ghq clone layout should include host/owner/repo for SSH URL"
)
check(
    ProjectCloneHelpers.cloneDirectoryPath(remoteUrl: "https://github.com/owner/repo.git", ghqCloneLayout: true)
        == "github.com/owner/repo",
    "ghq clone layout should include host/owner/repo for HTTPS URL"
)
check(
    ProjectCloneHelpers.cloneDirectoryPath(remoteUrl: "https://github.com/owner/../../repo", ghqCloneLayout: true)
        == "repo",
    "Path traversal in URL should fall back safely to leaf name"
)

// 4. Destination path & default base directory inference (skips .zxcz-remote placeholders)
check(
    ProjectCloneHelpers.cloneDestinationPath(baseDirectory: "/home/dev/code/", directoryPath: "zxcz-code")
        == "/home/dev/code/zxcz-code",
    "Destination join should avoid duplicate slashes"
)
check(
    ProjectCloneHelpers.inferProjectTitle(fromPath: "/home/dev/code/zxcz-code.git/")
        == "zxcz-code",
    "Title inference should strip trailing slash and .git"
)
check(
    ProjectCloneHelpers.defaultCloneBaseDirectory(
        configuredBase: "",
        projectRoots: ["/home/dev/.zxcz-remote/48cff2a9-7a89-4eae-946d-8f1942420633", "/home/dev/code/zxcz-code"]
    ) == "/home/dev/code/",
    "Default base directory should skip .zxcz-remote placeholder paths"
)
check(
    ProjectCloneHelpers.defaultCloneBaseDirectory(
        configuredBase: "code",
        projectRoots: ["/home/dev/.zxcz-remote/proj-1"]
    ) == "~/code/",
    "Configured relative addProjectBaseDirectory should anchor under home"
)

print("ProjectCloneHelpers tests passed.")
