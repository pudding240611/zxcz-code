#!/usr/bin/env python3
"""On a GitHub-hosted macos-15 arm64 runner, invoke this script from the candidate:
  python3 clients/macos/scripts/capture-palette.py before /path/to/pre-navigation-checkout
  python3 clients/macos/scripts/capture-palette.py after /path/to/palette-candidate
Upload only the verified PNGs in $RUNNER_TEMP/palette-evidence, never commit them.
These are component snapshots of synthetic data; neither is a live application or IME test.
"""
import hashlib
import os
import platform
from pathlib import Path
import subprocess
import sys
import tempfile


def require(condition, message):
    if not condition:
        raise SystemExit(message)


require(len(sys.argv) == 3 and sys.argv[1] in {"before", "after"}, __doc__)
phase, source = sys.argv[1], Path(sys.argv[2]).resolve()
require(sys.platform == "darwin" and platform.machine() == "arm64"
        and os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
        "Use an ephemeral GitHub-hosted Apple Silicon runner, not a personal Mac.")
require(os.environ.get("RUNNER_TEMP"), "RUNNER_TEMP is required")
temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
require(not temp.is_relative_to(source), "Refusing to write images into the source checkout")


def git(*args):
    return subprocess.check_output(["git", "-C", str(source), *args], text=True, timeout=10).strip()


require(Path(git("rev-parse", "--show-toplevel")) == source, "Expected a repository root")
require(git("remote", "get-url", "origin").removesuffix(".git") ==
        "https://github.com/pudding240611/zxcz-code", "Expected the migrated repository")
sha = git("rev-parse", "HEAD")
panels = Path("clients/macos/apple/Sources/ZxczMac/Panels")
sources = [panels / "CommandPaletteView.swift"]
keyboard = [panels / "PaletteNavigation.swift", panels / "PaletteSearchField.swift"]
if phase == "after":
    sources.extend(keyboard)
else:
    require(not any((source / p).exists() for p in keyboard), "Expected the pre-navigation baseline")
for path in sources:
    git("ls-files", "--error-unmatch", "--", str(path))
    git("diff", "--exit-code", "HEAD", "--", str(path))

host = Path(__file__).resolve().parents[1] / "apple/Tests/PaletteSnapshot/PaletteSnapshot.swift"
destination = temp / "palette-evidence" / f"{phase}-{sha[:12]}.png"
require(not destination.exists(), "Output already exists; refusing to reuse stale evidence")
with tempfile.TemporaryDirectory(dir=temp, prefix="zxcz-palette-") as private:
    work = Path(private)
    binary, image = work / "fixture", work / "verified.png"
    subprocess.run(["xcrun", "--sdk", "macosx", "swiftc", "-swift-version", "5", "-parse-as-library",
                    "-target", "arm64-apple-macos15.0", "-module-cache-path", str(work / "modules"),
                    *(str(source / p) for p in sources), str(host), "-o", str(binary)],
                   check=True, timeout=120)
    try:
        subprocess.run([str(binary), phase, str(image)], check=True, timeout=30,
                       env={"HOME": private, "TMPDIR": private, "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"})
    except subprocess.TimeoutExpired:
        raise SystemExit("WindowServer/AppKit fixture timed out; no PNG published.") from None
    except subprocess.CalledProcessError as error:
        raise SystemExit(f"Native fixture exited {error.returncode}; see diagnostics above. No PNG published.") from None
    destination.parent.mkdir(exist_ok=True)
    # Both paths are in RUNNER_TEMP. Link only after validation and never overwrite another run.
    os.link(image, destination)
digest = hashlib.sha256(destination.read_bytes()).hexdigest()
print(f"Verified synthetic {phase} component snapshot for {sha}: {destination} (PNG SHA-256: {digest})")
