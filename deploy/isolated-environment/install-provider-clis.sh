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
    x86_64) agy_platform="linux_amd64" ;;
    aarch64|arm64) agy_platform="linux_arm64" ;;
    *)
      echo "Unsupported architecture for agy: $(uname -m)" >&2
      exit 1
      ;;
  esac

  manifest_url="https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${agy_platform}.json"
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT

  echo "Fetching Antigravity manifest (${agy_platform})..."
  if ! manifest_json="$(curl -fsSL "$manifest_url")"; then
    echo "Failed to fetch ${manifest_url}. If egress allowlist is active, either temporarily allow the updater domain or copy the verified binary from the host." >&2
    exit 1
  fi

  read -r agy_ver agy_url agy_sha < <(
    printf '%s' "$manifest_json" | node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(0, "utf8"));
      if (typeof data.version !== "string" || typeof data.url !== "string" || typeof data.sha512 !== "string") {
        process.exit(1);
      }
      process.stdout.write(`${data.version} ${data.url} ${data.sha512.toLowerCase()}\n`);
    '
  )

  echo "Downloading agy ${agy_ver}..."
  curl -fsSL "$agy_url" -o "${tmp_dir}/agy.tar.gz"
  printf '%s  %s\n' "$agy_sha" "${tmp_dir}/agy.tar.gz" | sha512sum -c -
  tar -xzf "${tmp_dir}/agy.tar.gz" -C "$tmp_dir"
  agy_bin="$(find "$tmp_dir" -maxdepth 3 -type f \( -name antigravity -o -name agy \) | head -n 1)"
  if [ -z "$agy_bin" ]; then
    echo "Could not locate antigravity executable inside downloaded archive." >&2
    exit 1
  fi
  install -m 0755 "$agy_bin" /state/.local/bin/agy
  ln -sf /state/.local/bin/agy /state/.local/bin/antigravity
fi

echo "Installed versions:"
if [ "$install_claude" -eq 1 ]; then
  printf '  claude: %s\n' "$(claude --version 2>&1 | head -n 1)"
fi
if [ "$install_codex" -eq 1 ]; then
  printf '  codex:  %s\n' "$(codex --version 2>&1 | head -n 1)"
fi
if [ "$install_agy" -eq 1 ]; then
  printf '  agy:    %s\n' "$(agy --version 2>&1 | head -n 1)"
fi
