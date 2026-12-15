#!/usr/bin/env bash
# Requires Bash and the same container-engine CLI used to launch the stack.
# Quoted exec programs and Go templates expand in the container or engine, not this shell.
# shellcheck disable=SC2016
set -uo pipefail

usage() {
  printf 'Usage: %s [--egress] /absolute/approved/checkout\n' "${0##*/}" >&2
  printf '       %s --check-project /absolute/approved/checkout\n' "${0##*/}" >&2
  exit 2
}

checked_project() {
  local candidate=$1 project home
  [[ $candidate == /* && $candidate != *'|'* && $candidate != *$'\n'* ]] || return 1
  project=$(cd -P -- "$candidate" && pwd -P) || return 1
  home=$(cd -P -- "$HOME" && pwd -P) || return 1
  [[ $project != / && $home/ != "$project/"* ]] || return 1
  case $project/ in
    /etc/* | /proc/* | /sys/* | /dev/* | /run/* | */.ssh/* | */.aws/* | */.t3/* | */.zxcz/*) return 1 ;;
  esac
  printf '%s\n' "$project"
}

if [[ ${1:-} == --check-project ]]; then
  [[ $# == 2 ]] || usage
  checked_project "$2" || { printf 'Refusing unsafe project mount.\n' >&2; exit 1; }
  exit 0
fi

egress=0
if [[ ${1:-} == --egress ]]; then
  egress=1
  shift
fi
[[ $# == 1 ]] || usage
project=$(checked_project "$1") || { printf 'Refusing unsafe project mount.\n' >&2; exit 1; }

engine=${ENGINE:-docker}
case $engine in
  docker | podman) ;;
  *) usage ;;
esac
[[ $egress == 0 || $engine == docker ]] || { printf 'The egress verifier requires Docker.\n' >&2; exit 2; }

cd -- "$(dirname -- "${BASH_SOURCE[0]}")" || exit 1
export PROJECT_DIR=$project
compose=("$engine" compose)
if [[ $egress == 1 ]]; then
  compose+=(-f compose.egress.yml --profile egress)
else
  compose+=(-f compose.yml)
fi
server=$("${compose[@]}" ps -q server) || exit 1
[[ -n $server && $server != *$'\n'* ]] || { printf 'Expected exactly one running server.\n' >&2; exit 1; }

pass=0
fail=0
check() {
  local label=$1
  shift
  if "$@"; then
    printf 'PASS  %s\n' "$label"
    ((pass += 1))
  else
    printf 'FAIL  %s\n' "$label" >&2
    ((fail += 1))
  fi
}

identity() {
  "$engine" exec "$server" sh -ec '
    test "$(id -u)" -ne 0
    test "$(id -un)" = dev
    test "$(awk "/^Uid:/ {print \$2}" /proc/1/status)" = "$(id -u)"
    grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/1/status
    grep -Eq "^CapEff:[[:space:]]+0+$" /proc/1/status
  '
}

hostname_and_clock() {
  local host configured
  host=$(hostname | LC_ALL=C tr '[:upper:]' '[:lower:]') || return 1
  configured=$("$engine" inspect --format '{{.Config.Hostname}}' "$server") || return 1
  [[ -n $host && $configured =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
  [[ $configured != "${host%%.*}" ]] || return 1
  "$engine" exec "$server" sh -ec '
    test "$(hostname)" = "$1" && test "$TZ" = UTC && test "$(date +%Z)" = UTC
  ' sh "$configured"
}

sensitive_paths() {
  "$engine" exec "$server" sh -ec '
    for path in "$HOME/.ssh" "$HOME/.aws" /etc/t3code /opt/zxcz/t3 /var/run/docker.sock /run/docker.sock /run/podman/podman.sock; do
      test ! -e "$path" && test ! -L "$path" || exit 1
    done
    test -x /opt/zxcz/zxcz
    test -r /etc/zxcz/policy.json
    test -z "${SSH_AUTH_SOCK:-}"
  '
}

mounts() {
  local all type source dest name disk stack count_project=0 count_state=0
  stack=$("$engine" inspect --format '{{with index .Config.Labels "com.docker.compose.project"}}{{.}}{{else}}{{index .Config.Labels "io.podman.compose.project"}}{{end}}' "$server") || return 1
  [[ $stack =~ ^[a-z0-9][a-z0-9_-]*$ ]] || return 1
  all=$("$engine" inspect --format '{{range .Mounts}}{{.Type}}|{{.Source}}|{{.Destination}}|{{.Name}}{{println}}{{end}}' "$server") || return 1
  while IFS='|' read -r type source dest name; do
    case "$type:$dest" in
      bind:/workspace/project)
        # VM engines may report a translated prefix for the same host path.
        case $source in
          "$project" | "/host_mnt$project" | "/run/desktop/mnt/host$project") ;;
          *) return 1 ;;
        esac
        ((count_project += 1))
        ;;
      volume:/state)
        [[ $name == "${stack}_state" ]] || return 1
        disk=$("$engine" volume inspect --format '{{.Driver}}|{{len .Options}}|{{with index .Labels "com.docker.compose.project"}}{{.}}{{else}}{{index .Labels "io.podman.compose.project"}}{{end}}' "$name") || return 1
        [[ $disk == "local|0|$stack" ]] || return 1
        ((count_state += 1))
        ;;
      tmpfs:/tmp) ;;
      *) return 1 ;;
    esac
  done <<<"$all"
  [[ $count_project == 1 && $count_state == 1 ]] || return 1
  "$engine" exec "$server" sh -ec 'test "$HOME" = /state && test "$ZXCZ_HOME" = /state && test -z "${T3_HOME:-}" && test -z "${T3CODE_HOME:-}" && test -w /state'
}

network_guard() {
  local network details proxy addr
  network=$("$engine" inspect --format '{{range $name, $net := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$server") || return 1
  [[ -n $network && $network != *$'\n'* ]] || return 1
  details=$("$engine" network inspect --format '{{.Internal}}|{{.EnableIPv6}}|{{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}' "$network") || return 1
  [[ $details == 'true|false|isolated' ]] || return 1
  [[ $("$engine" inspect --format '{{json .HostConfig.Dns}}' "$server") == '["127.0.0.1"]' ]] || return 1

  proxy=$("${compose[@]}" ps -q egress) || return 1
  [[ -n $proxy && $proxy != *$'\n'* ]] || return 1
  addr=$("$engine" exec "$proxy" sh -ec 'getent ahostsv4 registry.npmjs.org | awk "NR == 1 {print \$1}"') || return 1
  [[ $addr =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1

  "$engine" exec "$server" sh -ec '
    # Positive control: the registry must be available through the proxy.
    curl -qfsS --max-time 10 --noproxy "" --proxy http://egress:3128 -o /dev/null \
      https://registry.npmjs.org/-/ping
    code=$(curl -qsS --max-time 5 --noproxy "" --proxy http://egress:3128 -o /dev/null \
      -w "%{http_connect}" https://not-allowed.invalid/ 2>/dev/null || :)
    test "$code" = 403
    if getent ahostsv4 registry.npmjs.org >/dev/null 2>&1; then exit 1; fi
    # Use a resolved public address: a DNS error must not count as a blocked direct socket.
    node -e '\''
      const socket = require("node:net").connect({ host: process.argv[1], port: 443 });
      socket.setTimeout(4000);
      socket.once("connect", () => { socket.destroy(); process.exitCode = 1; });
      socket.once("timeout", () => socket.destroy());
      socket.once("error", (error) => {
        if (!["ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "EACCES", "EPERM"].includes(error.code)) {
          process.exitCode = 1;
        }
      });
    '\'' "$1"
  ' sh "$addr"
}

check 'non-root dev; no effective capabilities or privilege escalation' identity
check 'generic hostname and UTC' hostname_and_clock
check 'no host credential paths, SSH agent or engine socket' sensitive_paths
check 'only the approved project and separate local state volume' mounts
if [[ $egress == 1 ]]; then
  check 'internal-only network; allowed proxy, denied domain, no direct DNS or TCP' network_guard
else
  printf 'SKIP  network guard (default mode allows ordinary outbound traffic)\n'
fi
printf '\n%d passed; %d failed\n' "$pass" "$fail"
((fail == 0))
