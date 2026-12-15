// @effect-diagnostics nodeBuiltinImport:off - Drives the real shell verifier with a fake engine.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const verifier = NodePath.resolve(
  import.meta.dirname,
  "../deploy/isolated-environment/verify-isolation.sh",
);

const docker = `#!/bin/sh
case "$1" in
  compose) echo test-server ;;
  inspect)
    case "$3" in
      *Config.Hostname*) printf '%s\\n' "$CONFIG_HOSTNAME" ;;
      *Config.Labels*) echo fixture ;;
      *Mounts*) printf 'bind|%s|/workspace/project|\\nvolume||/state|fixture_state\\n' "$PROJECT_DIR" ;;
      *) exit 2 ;;
    esac ;;
  volume) echo 'local|0|fixture' ;;
  exec)
    shift 2
    case "$3" in
      *hostname*) IN_CONTAINER=1 exec "$@" ;;
      *) exit 0 ;;
    esac ;;
  *) exit 2 ;;
esac
`;

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "isolated environment verifier",
  () => {
    it.each([
      { config: "devbox", actual: "devbox", host: "engine", zone: "UTC", passes: true },
      { config: "devbox-a", actual: "devbox-a", host: "engine", zone: "UTC", passes: true },
      { config: "devbox-a", actual: "devbox", host: "engine", zone: "UTC", passes: false },
      {
        config: "devbox-a",
        actual: "devbox-a",
        host: "DEVBOX-A.local",
        zone: "UTC",
        passes: false,
      },
      { config: "", actual: "", host: "engine", zone: "UTC", passes: false },
      {
        config: "not-a-label.local",
        actual: "not-a-label.local",
        host: "engine",
        zone: "UTC",
        passes: false,
      },
      { config: "devbox", actual: "devbox", host: "engine", zone: "Etc/GMT+2", passes: false },
    ])(
      "checks configured $config, running $actual, host $host and time zone $zone",
      async ({ config, actual, host, zone, passes }) => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-isolation-test-"));
        try {
          const project = NodePath.join(root, "project");
          const home = NodePath.join(root, "home");
          await Promise.all([NodeFSP.mkdir(project), NodeFSP.mkdir(home)]);
          await NodeFSP.writeFile(NodePath.join(root, "docker"), docker, { mode: 0o755 });
          await NodeFSP.writeFile(
            NodePath.join(root, "hostname"),
            `#!/bin/sh
if [ "${"$"}{IN_CONTAINER:-0}" = 1 ]; then
  printf '%s\\n' "$CONTAINER_HOSTNAME"
else
  printf '%s\\n' "$HOST_HOSTNAME"
fi
`,
            { mode: 0o755 },
          );
          const result = NodeChildProcess.spawnSync("bash", [verifier, project], {
            env: {
              PATH: `${root}:/usr/bin:/bin`,
              HOME: home,
              CONFIG_HOSTNAME: config,
              CONTAINER_HOSTNAME: actual,
              HOST_HOSTNAME: host,
              TZ: zone,
            },
            encoding: "utf8",
          });
          expect(result.error).toBeUndefined();
          expect(result.status, result.stdout + result.stderr).toBe(passes ? 0 : 1);
          expect(passes ? result.stdout : result.stderr).toContain(
            `${passes ? "PASS" : "FAIL"}  generic hostname and UTC`,
          );
        } finally {
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
