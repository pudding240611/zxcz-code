#!/usr/bin/env bash
set -euo pipefail

# Install or update Provider CLIs into the persistent /state/.local prefix inside
# the isolated server container.
# Usage:
#   docker compose exec -T server bash -s -- --all < install-provider-clis.sh
#   docker compose exec -T server bash -s -- --claude --codex < install-provider-clis.sh

usage() {
  cat <<'EOF'
Usage: install-provider-clis.sh [--all | --claude | --codex | --agy]...

Installs selected Provider CLIs into /state/.local/bin inside the isolated
server container without requiring root privileges. Defaults to --all when no
flags are passed.
EOF
}

install_claude=0
install_codex=0
install_agy=0

if [ "$#" -eq 0 ]; then
  install_claude=1
  install_codex=1
  install_agy=1
else
  for arg in "$@"; do
    case "$arg" in
      --all)
        install_claude=1
        install_codex=1
        install_agy=1
        ;;
      --claude) install_claude=1 ;;
      --codex) install_codex=1 ;;
      --agy) install_agy=1 ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "Unknown option: $arg" >&2
        usage >&2
        exit 2
        ;;
    esac
  done
fi

mkdir -p /state/.local/bin
export NPM_CONFIG_PREFIX=/state/.local
export PATH="/state/.local/bin:${PATH}"

npm_packages=()
if [ "$install_claude" -eq 1 ]; then
  npm_packages+=("@anthropic-ai/claude-code")
fi
if [ "$install_codex" -eq 1 ]; then
  npm_packages+=("@openai/codex")
fi

if [ "${#npm_packages[@]}" -gt 0 ]; then
  echo "Installing npm provider CLIs: ${npm_packages[*]}"
  npm install --global "${npm_packages[@]}"
fi

if [ "$install_agy" -eq 1 ]; then
  case "$(uname -m)" in
    x86_64)
      agy_platform="linux_amd64"
      agy_arch="x64"
      ;;
    aarch64|arm64)
      agy_platform="linux_arm64"
      agy_arch="arm64"
      ;;
    *)
      echo "Unsupported architecture for agy: $(uname -m)" >&2
      exit 1
      ;;
  esac

  manifest_url="https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${agy_platform}.json"
  tmp_dir="$(mktemp -d)"
  staged_target=""
  trap 'rm -rf "$tmp_dir" ${staged_target:+"$staged_target"}' EXIT

  echo "Fetching Antigravity manifest (${agy_platform})..."
  if ! manifest_json="$(curl -q -fsS --max-redirs 0 "$manifest_url")"; then
    echo "Failed to fetch ${manifest_url}. Under egress allowlist, allow both antigravity-cli-auto-updater-974169037036.us-central1.run.app and storage.googleapis.com, or copy the verified binary from the host." >&2
    exit 1
  fi

  # Validate manifest fields against the exact official release path and SHA-512 format
  # (mirrors apps/server/src/provider/antigravityCliRelease.ts).
  read -r agy_ver agy_url agy_sha < <(
    printf '%s' "$manifest_json" | AGY_ARCH="$agy_arch" node -e '
      const fs = require("node:fs");
      const arch = process.env.AGY_ARCH;
      const data = JSON.parse(fs.readFileSync(0, "utf8"));
      if (
        typeof data.version !== "string" || !/^\d+\.\d+\.\d+$/.test(data.version) ||
        typeof data.url !== "string" ||
        typeof data.sha512 !== "string" || !/^[a-fA-F0-9]{128}$/.test(data.sha512)
      ) {
        process.stderr.write("Invalid Antigravity manifest fields.\n");
        process.exit(1);
      }
      const folder = arch === "arm64" ? "linux-arm" : "linux-x64";
      const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${data.version}-`;
      const rest = data.url.startsWith(prefix) ? data.url.slice(prefix.length) : "";
      if (!/^\d+\//.test(rest) || rest.replace(/^\d+\//, "") !== `${folder}/cli_linux_${arch}.tar.gz`) {
        process.stderr.write(`Unexpected Antigravity release URL: ${data.url}\n`);
        process.exit(1);
      }
      process.stdout.write(`${data.version} ${data.url} ${data.sha512.toLowerCase()}\n`);
    '
  )

  echo "Downloading agy ${agy_ver}..."
  curl -q -fsS --max-redirs 0 "$agy_url" -o "${tmp_dir}/agy.tar.gz"
  printf '%s  %s\n' "$agy_sha" "${tmp_dir}/agy.tar.gz" | sha512sum -c -

  # Verify the archive contains a single safe regular `antigravity` executable without
  # path traversal, absolute paths, symlinks, or conflicting directory entries before extracting.
  agy_member="$(
    tar -tvzf "${tmp_dir}/agy.tar.gz" | node -e '
      const fs = require("node:fs");
      const lines = fs.readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);
      const regularFiles = [];
      for (const line of lines) {
        const type = line[0];
        if (type !== "-" && type !== "d") {
          process.stderr.write(`Disallowed archive entry type: ${line}\n`);
          process.exit(1);
        }
        const parts = line.trim().split(/\s+/);
        const name = parts.slice(5).join(" ");
        if (!name || name.startsWith("/") || name.split("/").includes("..")) {
          process.stderr.write(`Unsafe archive entry: ${name}\n`);
          process.exit(1);
        }
        const normalized = name.replace(/^\.\//, "").replace(/\/+$/, "");
        if (type === "d" && (normalized === "antigravity" || normalized.endsWith("/antigravity"))) {
          process.stderr.write(`Unexpected directory named antigravity: ${name}\n`);
          process.exit(1);
        }
        if (type === "-") {
          regularFiles.push({ name, normalized });
        }
      }
      if (regularFiles.length !== 1) {
        process.stderr.write(`Expected exactly one regular archive member, found ${regularFiles.length}.\n`);
        process.exit(1);
      }
      const only = regularFiles[0];
      if (only.normalized !== "antigravity" && !only.normalized.endsWith("/antigravity")) {
        process.stderr.write(`Unexpected executable member name: ${only.name}\n`);
        process.exit(1);
      }
      process.stdout.write(only.name);
    '
  )"

  mkdir -p "${tmp_dir}/extract"
  tar -xzf "${tmp_dir}/agy.tar.gz" -C "${tmp_dir}/extract" --no-recursion -- "$agy_member"
  agy_bin="${tmp_dir}/extract/${agy_member}"
  test -f "$agy_bin" && test ! -L "$agy_bin"
  chmod 0755 "$agy_bin"
  # Stage on /state, validate the staged executable, then atomically rename into place so a
  # full disk or interrupted copy never leaves /state/.local/bin/agy missing.
  staged_target="/state/.local/bin/.agy.tmp.$$"
  install -m 0755 "$agy_bin" "$staged_target"
  staged_agy_version="$("$staged_target" --version)"
  [ -n "$staged_agy_version" ]
  mv -f "$staged_target" /state/.local/bin/agy
  staged_target=""
  ln -sf /state/.local/bin/agy /state/.local/bin/antigravity
fi

echo "Installed versions:"
if [ "$install_claude" -eq 1 ]; then
  claude_version="$(claude --version)"
  printf '  claude: %s\n' "$(printf '%s\n' "$claude_version" | head -n 1)"
fi
if [ "$install_codex" -eq 1 ]; then
  codex_version="$(codex --version)"
  printf '  codex:  %s\n' "$(printf '%s\n' "$codex_version" | head -n 1)"
fi
if [ "$install_agy" -eq 1 ]; then
  agy_version="$(agy --version)"
  printf '  agy:    %s\n' "$(printf '%s\n' "$agy_version" | head -n 1)"
fi
