#!/bin/sh
# Installs the zxcz Code CLI from a GitHub Release archive. Needs only sh, awk, tar,
# sha256sum or shasum, and curl or wget; no Node, npm, or compiler.
#
#   curl -fsSL https://raw.githubusercontent.com/pudding240611/zxcz-code/HEAD/scripts/install.sh | sh
#
# Environment (legacy T3CODE_* names are also accepted as fallbacks):
#   ZXCZ_CHANNEL           release train to follow: stable, nightly, or preview
#                          (default: stable; preview is a maintainers' test train)
#   ZXCZ_VERSION           exact version to install (overrides ZXCZ_CHANNEL)
#   ZXCZ_HOME              zxcz home directory (default: ~/.zxcz, or ~/.t3 if present)
#   ZXCZ_INSTALL_BIN_DIR   where the `zxcz` command goes (default: ~/.local/bin)
#   ZXCZ_RELEASE_BASE_URL  mirror for releases/download (default: GitHub)
#
# The archive is unpacked into $ZXCZ_HOME/runtime/versions/<version>, the
# same layout `t3 service install` uses, so the service reuses this download
# instead of fetching the release again.
set -eu

has_value() {
  case "$1" in
    *[![:space:]]*) return 0 ;;
    *) return 1 ;;
  esac
}

repo="pudding240611/zxcz-code"
base_url="${ZXCZ_RELEASE_BASE_URL:-}"
has_value "$base_url" || base_url="${T3CODE_RELEASE_BASE_URL:-}"
has_value "$base_url" || base_url="https://github.com/${repo}/releases/download"
t3_home="${ZXCZ_HOME:-}"
has_value "$t3_home" || t3_home="${T3CODE_HOME:-}"
if ! has_value "$t3_home"; then
  if [ -e "$HOME/.zxcz" ]; then
    t3_home="$HOME/.zxcz"
  elif [ -e "$HOME/.t3" ]; then
    t3_home="$HOME/.t3"
  else
    t3_home="$HOME/.zxcz"
  fi
fi
case "$t3_home" in
  /*) ;;
  *)
    # Preserve cwd's trailing newlines; trim only pwd's newline and the sentinel.
    t3_cwd="$(pwd -P && printf .)"
    t3_home="${t3_cwd%??}/$t3_home"
    ;;
esac
bin_dir="${ZXCZ_INSTALL_BIN_DIR:-}"
has_value "$bin_dir" || bin_dir="${T3CODE_INSTALL_BIN_DIR:-}"
has_value "$bin_dir" || bin_dir="$HOME/.local/bin"
# Trailing slashes would put `//` in the paths the t3 command guard compares.
while [ "${t3_home%/}" != "$t3_home" ] && [ "$t3_home" != / ]; do t3_home="${t3_home%/}"; done
while [ "${bin_dir%/}" != "$bin_dir" ] && [ "$bin_dir" != / ]; do bin_dir="${bin_dir%/}"; done
# Absolute, so the PATH hint never adds a folder that changes with the working directory.
case "$bin_dir" in /*) ;; *) bin_dir="$PWD/$bin_dir" ;; esac

fail() {
  printf '\nt3 install: %s\n' "$1" >&2
  exit 1
}

# ANSI stays on stderr, so `curl ... | sh` still gets progress.
interactive=false
if [ -t 2 ] && [ "${TERM:-}" != dumb ]; then interactive=true; fi
reset= bold= muted= accent= green=
if "$interactive" && [ -z "${NO_COLOR:-}" ]; then
  reset="$(printf '\033[0m')"; bold="$(printf '\033[1m')"
  muted="$(printf '\033[2m')"; accent="$(printf '\033[94m')"; green="$(printf '\033[32m')"
fi
step() {
  if "$interactive"; then printf '\r\033[2K  %s%s%s' "$muted" "$1" "$reset" >&2
  else printf '  %s\n' "$1" >&2; fi
}
if "$interactive"; then
  printf '\n  %szxcz Code%s  %sCLI installer%s\n\n' "$bold" "$reset" "$muted" "$reset" >&2
fi
step "Finding your release..."

# Sleeps 1, 2, then 4 s before retrying a 408, 429, 5xx, or network error. Not curl
# --retry: older curl waits out any Retry-After, however long.
backoff() {
  case "$1" in 408 | 429) ;; 4??) return 1 ;; esac
  [ "$2" -lt 4 ] && sleep "$((1 << ($2 - 1)))"
}

# Exit 44 on a 404 so callers can tell "no such asset" from a network failure.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    attempt=1
    while :; do
      code=0; status="$(curl -sSL -H "Accept: ${3:-*/*}" -w '%{http_code}' "$1" -o "$2")" || code=$?
      case "$code:$status" in 0:2??) break ;; esac
      backoff "$status" "$attempt" || break
      attempt=$((attempt + 1))
    done
    [ "$code" -eq 0 ] || return 1
    case "$status" in
      2??) return 0 ;;
      404) return 44 ;;
      *) printf 'GET %s returned HTTP %s\n' "$1" "$status" >&2; return 1 ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget -q --server-response --header="Accept: ${3:-*/*}" "$1" -O "$2" 2>"$2.headers" && rm -f "$2.headers" && return 0
    if grep -q ' 404 ' "$2.headers" 2>/dev/null; then rm -f "$2.headers"; return 44; fi
    cat "$2.headers" >&2; rm -f "$2.headers"; return 1
  else
    fail "curl or wget is required"
  fi
}

mb() {
  tenths=$((($1 * 10 + 524288) / 1048576))
  printf '%s.%s' "$((tenths / 10))" "$((tenths % 10))"
}
download_start() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -w '%{http_code}' -D "$2.headers" "$1" -o "$2" >"$2.status" 2>"$2.errors" &
  else
    wget -q --server-response "$1" -O "$2" 2>"$2.headers" &
  fi
  download_pid=$!
}
# Reaps the finished download, then restarts it if curl hit a transient error.
download_retry() {
  result=0; wait "$download_pid" || result=$?
  download_pid=
  [ "$result" -ne 0 ] && [ -f "$2.status" ] && backoff "$(cat "$2.status")" "$attempt" || return 1
  attempt=$((attempt + 1))
  download_start "$1" "$2"
}
# Poll the file written by the downloader; no progress-output parsing or extra request.
download() {
  if ! "$interactive"; then fetch "$1" "$2"; return; fi
  attempt=1
  download_start "$1" "$2"
  previous=-1
  cr="$(printf '\r')"
  while kill -0 "$download_pid" 2>/dev/null || download_retry "$1" "$2"; do
    bytes=0; total=0
    if [ -f "$2" ]; then bytes="$(wc -c < "$2")"; fi
    if [ -f "$2.headers" ]; then
      while read -r key value; do
        case "$key" in
          HTTP/*) total=0 ;;
          [Cc]ontent-[Ll]ength:) total="${value%"$cr"}" ;;
        esac
      done < "$2.headers"
    fi
    case "$total" in ''|*[!0-9]*) total=0 ;; esac
    if [ "$bytes" -ne "$previous" ]; then
      if [ "$total" -gt 0 ]; then
        percent=$((bytes * 100 / total)); [ "$percent" -le 100 ] || percent=100
        filled=$((percent * 32 / 100)); bar=; rest=; n=0
        while [ "$n" -lt 32 ]; do
          if [ "$n" -lt "$filled" ]; then bar="${bar}■"; else rest="${rest}·"; fi
          n=$((n + 1))
        done
        printf '\r\033[2K  %s%s%s%s%s %3d%%  %s%s / %s MB%s' "$accent" "$bar" "$reset$muted" "$rest" "$reset" "$percent" "$muted" "$(mb "$bytes")" "$(mb "$total")" "$reset" >&2
      else
        printf '\r\033[2K  %sDownloading%s  %s MB' "$muted" "$reset" "$(mb "$bytes")" >&2
      fi
      previous="$bytes"
    fi
    sleep 0.1
  done
  if [ "$result" -ne 0 ]; then
    printf '\n' >&2
    if [ -f "$2.errors" ]; then cat "$2.errors" >&2; else cat "$2.headers" >&2; fi
    return "$result"
  fi
  size="$(mb "$(wc -c < "$2")")"
  printf '\r\033[2K  %s■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■%s 100%%  %s%s / %s MB%s\n' "$accent" "$reset" "$muted" "$size" "$size" "$reset" >&2
  rm -f "$2.headers" "$2.errors" "$2.status"
}

case "$(uname -s)" in
  Darwin) platform="darwin" ;;
  Linux) platform="linux" ;;
  *) fail "unsupported operating system $(uname -s); use a supported platform" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *) fail "unsupported architecture $(uname -m)" ;;
esac
if [ "${platform}-${arch}" = darwin-x64 ]; then
  fail "there is no t3 CLI for Intel Macs. Build from source: https://github.com/${repo}/blob/main/docs/user/install.md#intel-macs"
fi
command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum < "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 < "$1" | cut -d' ' -f1; }
else
  fail "sha256sum or shasum is required"
fi

select_release() {
  LC_ALL=C awk -v channel="$channel" -v platform="$platform-$arch" '
    function next_token(    chunk) {
      do {
        while (offset > length(line)) {
          if ((getline line) <= 0) return token = ""
          offset = 1
        }
        chunk = substr(line, offset, 4096)
        # Read further if a token is incomplete or a number may end in a partial exponent.
        if ((!match(chunk, token_pattern) || RLENGTH + 2 >= length(chunk)) && offset + length(chunk) <= length(line)) {
          chunk = substr(line, offset)
          match(chunk, token_pattern)
        }
        if (RLENGTH <= 0) exit 2
        token = substr(chunk, 1, RLENGTH)
        offset += RLENGTH
      } while (token ~ /^[[:space:]]/)
      return token
    }
    function json_string(quoted,    raw, decoded, hex, code, digits) {
      if (quoted !~ /^"/) return ""
      raw = substr(quoted, 2, length(quoted) - 2)
      digits = "0123456789abcdef"
      while (match(raw, /\\(u00[0-9A-Fa-f][0-9A-Fa-f]|.)/)) {
        # Only printable ASCII can occur in the keys, versions and asset names we compare.
        if (RLENGTH != 6) return ""
        hex = tolower(substr(raw, RSTART + 4, 2))
        code = 16 * (index(digits, substr(hex, 1, 1)) - 1) + index(digits, substr(hex, 2, 1)) - 1
        if (code < 32 || code > 126) return ""
        decoded = decoded substr(raw, 1, RSTART - 1) sprintf("%c", code)
        raw = substr(raw, RSTART + RLENGTH)
      }
      return decoded raw
    }
    function compare_identifier(left, right,    left_numeric, right_numeric) {
      left_numeric = left ~ /^[0-9]+$/
      right_numeric = right ~ /^[0-9]+$/
      if (left_numeric && right_numeric) {
        sub(/^0+/, "", left)
        sub(/^0+/, "", right)
        if (length(left) != length(right)) return length(left) - length(right)
      } else if (left_numeric != right_numeric) {
        return right_numeric - left_numeric
      }
      return ("s" left > "s" right) - ("s" left < "s" right)
    }
    function version_parts(version, parts) {
      sub(/-/, ".", version)
      gsub(/\.\.+/, ".", version)
      sub(/\.$/, "", version)
      return split(version, parts, /\./)
    }
    function compare_version(left, right,    l, r, n, m, i, comparison) {
      n = version_parts(left, l)
      m = version_parts(right, r)
      for (i = 1; i <= n && i <= m; i++) {
        comparison = compare_identifier(l[i], r[i])
        if (comparison != 0) return comparison
      }
      if (n == 3 || m == 3) return m - n
      return n - m
    }
    function consider_release(    version, prerelease, parts, count, track, archive) {
      releases++
      if (draft || tag !~ /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/) return
      version = substr(tag, 2)
      track = ""
      prerelease = version
      if (version ~ /^[0-9]+\.[0-9]+\.[0-9]+(-fork\.[0-9]+)?$/) {
        track = "stable"
      } else if (sub(/^[^-]+-/, "", prerelease)) {
        count = split(prerelease, parts, /\./)
        if (count == 3 && parts[1] ~ /^(nightly|preview)$/ &&
            parts[2] ~ /^[0-9]+$/ && length(parts[2]) == 8 && parts[3] ~ /^[0-9]+$/) track = parts[1]
      }
      archive = "zxcz-" version "-" platform ".tar.gz"
      legacy_archive = "t3-" version "-" platform ".tar.gz"
      if (track != channel || (has_assets && ((!(archive in assets) && !(legacy_archive in assets)) || !("SHA256SUMS" in assets)))) return
      if (newest == "" || compare_version(version, newest) > 0) newest = version
    }
    # Walk only the release fields and direct asset names. Other values can contain arbitrary JSON.
    function read_value(scope,    object, closing, child, asset) {
      if (scope == "release") {
        tag = ""; draft = has_assets = 0
        for (asset in assets) delete assets[asset]
      }
      if (scope == "release.tag_name") tag = json_string(token)
      if (scope == "release.draft") draft = token == "true"
      if (scope == "release.assets") has_assets = token == "["
      if (scope == "asset.name" && token ~ /^"/) assets[json_string(token)] = 1
      if (token == "{" || token == "[") {
        object = token == "{"
        closing = object ? "}" : "]"
        while (next_token() != closing) {
          child = ""
          if (object) {
            if (token !~ /^"/) exit 2
            if (scope == "release" || scope == "asset") child = scope "." json_string(token)
            if (next_token() != ":") exit 2
            next_token()
          } else if (scope == "index") child = "release"
          else if (scope == "release.assets") child = "asset"
          read_value(child)
          if (token == closing) break
          if (token != ",") exit 2
        }
      } else if (token !~ /^("|-?[0-9]|true$|false$|null$)/) exit 2
      next_token()
      if (scope == "release") consider_release()
    }
    BEGIN {
      token_pattern = "^([[:space:]]+|\"(\\\\.|[^\"\\\\])*\"|[][{}:,]|true|false|null|-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?)"
      offset = 1
      next_token()
      if (token != "[" && token != "{") exit 2
      read_value(token == "[" ? "index" : "release")
      if (token != "") exit 2
      if (newest != "") print newest
      # Only a full page can have a continuation.
      else if (releases >= 100) print "-"
    }
  ' "$1"
}

channel="${ZXCZ_CHANNEL:-}"
has_value "$channel" || channel="${T3CODE_CHANNEL:-}"
has_value "$channel" || channel="stable"
version="${ZXCZ_VERSION:-}"
has_value "$version" || version="${T3CODE_VERSION:-}"
has_value "$version" || version=""
explicit_version="$version"
if [ -z "$version" ]; then
  case "$channel" in
    stable | nightly | preview) ;;
    *) fail "ZXCZ_CHANNEL (or T3CODE_CHANNEL) must be stable, nightly, or preview" ;;
  esac
  tmp_index="$(mktemp)"
  trap 'rm -f "$tmp_index"' EXIT
  page=1
  while [ "$page" -le 10 ]; do
    fetch "https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}" "$tmp_index" application/vnd.github+json
    selection="$(select_release "$tmp_index")" || fail "could not read the GitHub release index"
    if [ "$selection" != "-" ]; then
      version="$selection"
      break
    fi
    page=$((page + 1))
  done
  rm -f "$tmp_index"
  trap - EXIT
  [ -n "$version" ] || fail "could not find a ${channel} release; set ZXCZ_VERSION (or T3CODE_VERSION)"
fi
case "$version" in
  *-preview.*)
    if [ "$channel" = preview ] || [ -n "$explicit_version" ]; then
      printf '%s\n' \
        "t3 ${version} is a preview build." \
        "  Preview builds are cut by maintainers from unreleased branches to exercise the release" \
        "  pipeline. They can be broken, receive no fixes, and are never offered as updates." \
        "  Set ZXCZ_CHANNEL=stable (the default) for a supported build." >&2
    fi
    ;;
esac

stem="zxcz-${version}-${platform}-${arch}"
archive="${stem}.tar.gz"
legacy_archive="t3-${version}-${platform}-${arch}.tar.gz"
versions_dir="${t3_home}/runtime/versions"
target_dir="${versions_dir}/${version}"

if [ -f "${target_dir}/.install-complete" ] && [ "$(cat "${target_dir}/.install-complete")" = "$version" ] && { [ -x "${target_dir}/zxcz" ] || [ -x "${target_dir}/t3" ]; }; then
  step "Version ${version} is already downloaded."
else
  mkdir -p "$versions_dir"
  staging="$(mktemp -d "${versions_dir}/.staging-XXXXXX")"
  download_pid=
  trap '[ -z "$download_pid" ] || { kill "$download_pid" 2>/dev/null || true; wait "$download_pid" 2>/dev/null || true; }; rm -rf "$staging"' EXIT
  trap 'printf "\n" >&2; exit 130' INT
  trap 'printf "\n" >&2; exit 143' TERM

  if "$interactive"; then printf '\r\033[2K' >&2; fi
  printf '  %sInstalling%s zxcz Code %s%s%s\n\n' "$muted" "$reset" "$bold" "$version" "$reset" >&2
  step "Downloading..."
  fetch_status=0
  fetch "${base_url}/v${version}/SHA256SUMS" "${staging}/SHA256SUMS" || fetch_status=$?
  if [ "$fetch_status" -eq 44 ]; then
    fail "zxcz ${version} has no release archive for ${platform}-${arch}; choose an available build from https://github.com/${repo}/releases"
  elif [ "$fetch_status" -ne 0 ]; then
    fail "could not download the release checksums"
  fi
  expected="$(grep " \*\{0,1\}${archive}\$" "${staging}/SHA256SUMS" | cut -d' ' -f1 || true)"
  if [ -z "$expected" ]; then
    expected="$(grep " \*\{0,1\}${legacy_archive}\$" "${staging}/SHA256SUMS" | cut -d' ' -f1 || true)"
    if [ -n "$expected" ]; then archive="$legacy_archive"; fi
  fi
  [ -n "$expected" ] || fail "zxcz ${version} has no release archive for ${platform}-${arch}"
  download "${base_url}/v${version}/${archive}" "${staging}/${archive}" || fail "could not download ${archive}"

  step "Verifying the download..."
  actual="$(checksum "${staging}/${archive}")"
  [ "$actual" = "$expected" ] || fail "checksum mismatch for ${archive}"

  step "Extracting zxcz Code..."
  tar -xzf "${staging}/${archive}" -C "$staging" --strip-components=1
  rm -f "${staging}/${archive}" "${staging}/SHA256SUMS"
  staged_bin="${staging}/zxcz"
  if [ ! -x "$staged_bin" ] && [ -x "${staging}/t3" ]; then staged_bin="${staging}/t3"; fi
  "$staged_bin" --version >/dev/null || fail "the downloaded executable does not run"
  printf '%s\n' "$version" > "${staging}/.install-complete"

  rm -rf "$target_dir"
  mv "$staging" "$target_dir"
  # When a concurrent install published first, mv moved this copy inside it; keep only theirs.
  rm -rf "${target_dir}/${staging##*/}"
  trap - EXIT
fi

target_bin="${target_dir}/zxcz"
if [ ! -x "$target_bin" ] && [ -x "${target_dir}/t3" ]; then target_bin="${target_dir}/t3"; fi

step "Setting up the zxcz command..."
mkdir -p "$bin_dir"
# Exec by absolute path: through a symlink, argv0 is the link, and the Cursor SDK looks for its
# helpers beside it. t3 update and t3 install write the same script.
nl='
'
launcher_head="#!/bin/sh${nl}exec '"
launcher_tail="' \"\$@\"${nl}"
# The x keeps a trailing newline in the path through command substitution.
launcher_script() {
  quoted="$(printf '%sx' "$1" | sed "s/'/'\\\\''/g")"
  printf '%s%s%s' "$launcher_head" "${quoted%x}" "$launcher_tail"
}
# The executable an unedited launcher script at $1 runs; a user's own wrapper prints nothing.
script_t3() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(wc -c < "$1")" -le 4096 ] || return 0
  contents="$(cat "$1"; printf x)"
  contents="${contents%x}"
  case "$contents" in "$launcher_head"*"$launcher_tail") ;; *) return 0 ;; esac
  quoted="${contents#"$launcher_head"}"
  unquoted="$(printf '%sx' "${quoted%"$launcher_tail"}" | sed "s/'\\\\''/'/g")"
  unquoted="${unquoted%x}"
  [ -n "$unquoted" ] && [ "$(launcher_script "$unquoted"; printf x)" = "${contents}x" ] && printf '%s' "$unquoted"
  return 0
}
# Replace only this home's own t3 launchers: into its versions, or the desktop app's launcher.
# Anything else (a user's script, a copied binary) belongs to someone else.
# Exactly <versions>/<version>/(zxcz|t3) ($1 under $2), never another program inside a version.
version_t3() {
  case "$1" in "$2"/*) ;; *) return 1 ;; esac
  case "${1#"$2"/}" in */*/*) return 1 ;; */zxcz | */t3) return 0 ;; *) return 1 ;; esac
}
slot_empty=true
if [ -e "${bin_dir}/zxcz" ] || [ -L "${bin_dir}/zxcz" ]; then
  slot_empty=false
  owned=false
  real_versions_dir="$(CDPATH='' cd -P -- "$versions_dir" && pwd)"
  if [ -L "${bin_dir}/zxcz" ]; then
    existing="$(readlink "${bin_dir}/zxcz" 2>/dev/null || true)"
    case "$existing" in /*) ;; *) existing="${bin_dir}/${existing}" ;; esac
  else
    existing="$(script_t3 "${bin_dir}/zxcz")"
  fi
  if [ -n "$existing" ]; then
    # Through a symlinked home the path names the alias; resolve its folder to compare.
    existing_dir="$(CDPATH='' cd -P -- "$(dirname -- "$existing")" 2>/dev/null && pwd || true)"
    # The text alone counts only without . or .. segments (a pruned version leaves a dangling path).
    case "$existing" in
      */./* | */../* | */. | */..) ;;
      *)
        if version_t3 "$existing" "$versions_dir" || version_t3 "$existing" "$real_versions_dir" ||
          [ "$existing" = "${t3_home}/bin/zxcz" ] || [ "$existing" = "${t3_home}/bin/t3" ]; then owned=true; fi
        ;;
    esac
    if [ -n "$existing_dir" ] && version_t3 "${existing_dir}/${existing##*/}" "$real_versions_dir"; then
      owned=true
    fi
  fi
  "$owned" || fail "another zxcz is already at ${bin_dir}/zxcz. Remove it and run this again, or run ${target_bin} directly."
fi
launcher_tmp="$(mktemp "${bin_dir}/.zxcz.XXXXXX")"
trap 'rm -f "$launcher_tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
launcher_script "$target_bin" > "$launcher_tmp"
chmod 755 "$launcher_tmp"
# An empty spot is hard-linked without -f, so a file that appears after the check above is kept.
if "$slot_empty"; then
  ln "$launcher_tmp" "${bin_dir}/zxcz" || fail "could not write ${bin_dir}/zxcz; something else was created there."
else
  # Known race, accepted: a file written here after the ownership check above is overwritten.
  # mv replaces a legacy symlink rather than writing through it.
  mv -f "$launcher_tmp" "${bin_dir}/zxcz"
fi
rm -f "$launcher_tmp"
trap - EXIT
# Pruning keeps what this launcher points at; a background service cannot see bin_dir otherwise.
launcher="$(CDPATH='' cd -P -- "$bin_dir" && pwd)/zxcz"
launchers="${t3_home}/runtime/launchers"
grep -qxF "$launcher" "$launchers" 2>/dev/null || printf '%s\n' "$launcher" >> "$launchers"
if "$interactive"; then printf '\r\033[2K' >&2; fi
printf '  %sInstalled zxcz Code %s%s\n\n' "$green" "$version" "$reset" >&2
# The folder a shell reads its startup file from: $1 when set and safe to paste, else $2 when
# unset. A set but unsafe folder prints nothing, since the default would never be read.
read_from() {
  case "$1" in
    "") printf '%s' "$2" ;;
    /*) case "$1" in *[!A-Za-z0-9_./-]*) ;; *) printf '%s' "$1" ;; esac ;;
  esac
}
# A command to paste for zsh, Linux bash, or fish, like `t3 install` prints. macOS bash reads only
# one of several startup files, so no single file is safe to change there.
path_command=
path_rest="$bin_dir"
path_prefix=
case "$bin_dir" in "$HOME"/*) path_rest="${bin_dir#"$HOME"}" path_prefix='$HOME' ;; esac
case "$path_rest" in *[!A-Za-z0-9_./-]*) path_rest= ;; esac
if [ -n "$path_rest" ]; then
  # Last on PATH, so it never shadows another t3.
  path_line="export PATH=\"\$PATH:${path_prefix}${path_rest}\""
  shell_name="${SHELL:-}"
  case "${shell_name##*/}" in
    zsh)
      # zsh reads .zshrc from ZDOTDIR when it is set; ~/.zshrc would never be read then.
      zsh_dir="$(read_from "${ZDOTDIR:-}" '~')"
      [ -z "$zsh_dir" ] || path_command="printf '\\n%s\\n' '${path_line}' >> ${zsh_dir}/.zshrc" ;;
    bash) [ "$platform" = darwin ] || path_command="printf '\\n%s\\n' '${path_line}' >> ~/.bashrc" ;;
    fish)
      # --path changes $PATH itself; fish_user_paths would go ahead of the system folders.
      config_dir="$(read_from "${XDG_CONFIG_HOME:-}" '~/.config')"
      fish_dir="${config_dir}/fish"
      [ -z "$config_dir" ] || path_command="mkdir -p ${fish_dir} && printf '\\n%s\\n' 'fish_add_path --append --path ${path_prefix}${path_rest}' >> ${fish_dir}/config.fish" ;;
  esac
fi
# A t3 earlier on PATH runs instead; the PATH command adds this folder last.
# A PATH entry with a trailing slash gives `dir//t3`.
first_t3="$(command -v zxcz 2>/dev/null | tr -s / || true)"
case "$first_t3" in "" | "${bin_dir}/zxcz") first_t3= ;; esac
if [ -n "$first_t3" ]; then
  printf '  Another zxcz at %s runs first, so run %s%s/zxcz%s to use this one.\n\n' "$first_t3" "$bold" "$bin_dir" "$reset"
else
  case ":${PATH}:" in
    *":${bin_dir}:"* | *":${bin_dir}/:"*) printf '  Run %szxcz%s to use zxcz Code here, or %szxcz up%s to use it from your other devices.\n\n' "$bold" "$reset" "$bold" "$reset" ;;
    *)
      if [ -n "$path_command" ]; then
        printf '  %s is not on your PATH yet. Add it with:\n\n    %s\n\n  Then open a new terminal and run %szxcz%s.\n\n' "$bin_dir" "$path_command" "$bold" "$reset"
      else
        printf '  Add %s to your PATH, then run %szxcz%s.\n\n' "$bin_dir" "$bold" "$reset"
      fi
      ;;
  esac
fi
