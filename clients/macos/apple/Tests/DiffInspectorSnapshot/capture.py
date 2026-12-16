"""Run on a GitHub-hosted macos-15 arm64 runner, from the candidate checkout:
  python3 clients/macos/apple/Tests/DiffInspectorSnapshot/capture.py before /path/to/verified/base
  python3 clients/macos/apple/Tests/DiffInspectorSnapshot/capture.py after /path/to/verified/head
Upload only the verified PNGs and timestamped GIF under RUNNER_TEMP/diff-evidence.
No live repository, screen capture, real VoiceOver or personal-device testing.
"""
import hashlib
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *map(str, args)], text=True, timeout=15).strip()


def committed(root, paths):
    for path in paths:
        relative = path.relative_to(root)
        require(path.resolve(strict=True) == path, "Refusing a symlinked capture input")
        git(root, "ls-files", "--error-unmatch", "--", relative)
        git(root, "diff", "--exit-code", "HEAD", "--", relative)


def main():
    require(len(sys.argv) == 3 and sys.argv[1] in ("before", "after"), __doc__)
    phase, source = sys.argv[1], Path(sys.argv[2]).resolve()
    require(sys.platform == "darwin" and platform.machine() == "arm64" and os.getenv("GITHUB_ACTIONS") == "true"
            and os.getenv("RUNNER_ENVIRONMENT") == "github-hosted", "Requires an ephemeral, GitHub-hosted Apple Silicon Mac.")
    require(os.getenv("RUNNER_TEMP"), "RUNNER_TEMP is required")
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    folder = Path(__file__).resolve().parent
    harness = Path(git(folder, "rev-parse", "--show-toplevel"))
    for root in [source, harness]:
        require(root == Path(git(root, "rev-parse", "--show-toplevel")), "Expected a repository root")
        require(git(root, "remote", "get-url", "origin").removesuffix(".git") ==
                "https://github.com/pudding240611/zxcz-code", "Expected the native fork")
        require(not temp.is_relative_to(root), "Refusing to save evidence inside a checkout")
    diff = source / "clients/macos/apple/Sources/ZxczMac/Diff"
    inputs = [diff / "DiffInspectorView.swift"]
    navigation = diff / "DiffHunkNavigation.swift"
    if phase == "after":
        inputs.append(navigation)
    else:
        require(not navigation.exists(), "Expected a baseline without hunk navigation")
    hosts = [folder.parent / "ComponentSnapshot/ComponentSnapshot.swift", folder / "DiffFixture.swift",
             folder / "DiffSnapshot.swift"]
    committed(source, inputs)
    committed(harness, [Path(__file__).resolve(), *hosts])
    sha = git(source, "rev-parse", "HEAD")
    print(f"Fixture {git(harness, 'rev-parse', 'HEAD')}; production {sha}; {phase}", flush=True)
    output = temp / "diff-evidence"
    names = [f"{phase}-{sha[:12]}.png"]
    if phase == "after":
        names.append(f"navigation-{sha[:12]}.gif")
    require(not output.is_symlink() and not any(os.path.lexists(output / n) for n in names),
            "Refusing to reuse prior evidence")
    with tempfile.TemporaryDirectory(dir=temp, prefix="zxcz-diff-") as private:
        work = Path(private)
        paths = [work / n for n in names]
        subprocess.run(["xcrun", "--sdk", "macosx", "swiftc", "-swift-version", "5", "-parse-as-library",
                        "-target", "arm64-apple-macos15.0", "-module-cache-path", work / "modules",
                        *inputs, *hosts, "-o", work / "fixture"], check=True, timeout=140)
        subprocess.run([work / "fixture", phase, *paths], check=True, timeout=75,
                       env={"HOME": private, "TMPDIR": private, "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"})
        for path in paths:
            require(path.is_file() and not path.is_symlink() and path.stat().st_size > 0,
                    "Native evidence missing; nothing published")
        output.mkdir(exist_ok=True)
        for path in paths:
            os.link(path, output / path.name)
            print(f"{output / path.name}: SHA-256 {hashlib.sha256(path.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    main()
