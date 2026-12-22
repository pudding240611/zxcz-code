// @effect-diagnostics nodeBuiltinImport:off - Drives the real shell installer against a local GitHub fixture.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** The launcher install.sh, `t3 install`, and `t3 update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));

async function installFromIndex(root: string, server: NodeHttp.Server, channel: string) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const origin = `http://127.0.0.1:${address.port}`;
  const windows = HostProcess.Platform.defaultValue() === "win32";
  const script = windows ? "install.ps1" : "install.sh";
  const source = await NodeFSP.readFile(NodePath.join(import.meta.dirname, script), "utf8");
  const installer = NodePath.join(root, script);
  await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
  const [command, args] = windows
    ? ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]]
    : ["sh", [installer]];
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      env: {
        ...process.env,
        T3CODE_VERSION: "",
        T3CODE_CHANNEL: channel,
        T3CODE_HOME: NodePath.join(root, "home"),
        T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
        T3CODE_RELEASE_BASE_URL: origin,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer home", () => {
  it("installs a relative home from a directory ending in a newline", async () => {
    const temporaryRoot = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-home-")),
    );
    const root = NodePath.join(temporaryRoot, "cwd\n");
    const homeName = "-custom home\\home\n";
    const home = NodePath.join(root, homeName);
    const version = "1.2.3";
    const target = NodePath.join(home, "runtime/versions", version);
    const launcher = NodePath.join(root, "bin/zxcz");
    try {
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await NodeFSP.writeFile(NodePath.join(target, "zxcz"), "#!/bin/sh\necho 'zxcz v1.2.3'\n", {
        mode: 0o755,
      });
      const install = () =>
        NodeChildProcess.spawnSync("sh", [NodePath.resolve(import.meta.dirname, "install.sh")], {
          cwd: root,
          env: {
            ...process.env,
            HOME: root,
            T3CODE_HOME: homeName,
            T3CODE_VERSION: version,
            T3CODE_INSTALL_BIN_DIR: NodePath.dirname(launcher),
            T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:1",
          },
          encoding: "utf8",
        });
      // The second run replaces the launcher the first wrote, newlines in its path and all.
      const first = install();
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const { status, stdout, stderr } = install();
      expect(status, stdout + stderr).toBe(0);
      expect(stderr).toContain(`Installed zxcz Code ${version}`);
      expect(await NodeFSP.readFile(launcher, "utf8")).toBe(
        launcherScript(NodePath.join(target, "zxcz")),
      );
      expect(
        NodeChildProcess.execFileSync(launcher, ["--version"], {
          cwd: NodeOS.tmpdir(),
          encoding: "utf8",
        }).trim(),
      ).toBe("zxcz v1.2.3");
    } finally {
      await NodeFSP.rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { label: "fresh home defaults to ~/.zxcz", create: [], expectedDir: ".zxcz" },
    { label: "legacy-only home stays on ~/.t3", create: [".t3"], expectedDir: ".t3" },
    { label: "both homes prefer ~/.zxcz", create: [".t3", ".zxcz"], expectedDir: ".zxcz" },
  ])("default home resolution ($label)", async ({ create, expectedDir }) => {
    const root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-planb-")),
    );
    const version = "1.2.3";
    let server: NodeHttp.Server | undefined;
    try {
      for (const dir of create) {
        await NodeFSP.mkdir(NodePath.join(root, dir), { recursive: true });
      }
      const binDir = NodePath.join(root, "bin");
      const target = NodePath.join(root, expectedDir, "runtime/versions", version);
      let releaseBaseUrl = "http://127.0.0.1:1";
      if (create.length === 0) {
        const stem = `zxcz-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const pkgDir = NodePath.join(root, "pkg");
        await NodeFSP.mkdir(NodePath.join(pkgDir, stem), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(pkgDir, stem, "zxcz"), "#!/bin/sh\necho ok\n", {
          mode: 0o755,
        });
        const archivePath = NodePath.join(pkgDir, archiveName);
        NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", pkgDir, stem]);
        const archive = await NodeFSP.readFile(archivePath);
        const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
        server = NodeHttp.createServer((req, res) =>
          res.end(req.url?.endsWith("/SHA256SUMS") ? `${digest}  ${archiveName}\n` : archive),
        );
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected TCP listener");
        releaseBaseUrl = `http://127.0.0.1:${address.port}`;
      } else {
        await NodeFSP.mkdir(target, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
        await NodeFSP.writeFile(NodePath.join(target, "zxcz"), "#!/bin/sh\necho ok\n", {
          mode: 0o755,
        });
      }
      const { status, output } = await new Promise<{ status: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn(
            "sh",
            [NodePath.resolve(import.meta.dirname, "install.sh")],
            {
              cwd: root,
              env: {
                ...process.env,
                HOME: root,
                ZXCZ_HOME: "",
                T3CODE_HOME: "",
                ZXCZ_VERSION: version,
                T3CODE_VERSION: "",
                ZXCZ_INSTALL_BIN_DIR: binDir,
                ZXCZ_RELEASE_BASE_URL: releaseBaseUrl,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let out = "";
          child.stdout.on("data", (c: Buffer) => (out += c.toString()));
          child.stderr.on("data", (c: Buffer) => (out += c.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ status: code, output: out }));
        },
      );
      expect(status, output).toBe(0);
      if (expectedDir === ".t3") {
        await expect(NodeFSP.access(NodePath.join(root, ".zxcz"))).rejects.toThrow();
      }
      expect(await NodeFSP.readFile(NodePath.join(binDir, "zxcz"), "utf8")).toBe(
        launcherScript(NodePath.join(target, "zxcz")),
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

// regression: #22490
describe.skipIf(!["linux", "win32"].includes(HostProcess.Platform.defaultValue()))(
  "installer channel lookup",
  () => {
    it.each([
      // regression: #32897
      ["stable", "1.2.3-fork.6", 1, "1.2.2"],
      ["stable", "1.2.3", 0, "1.2.3-fork.10"],
      ["stable", "0.1.14-fork.9", 0, "0.1.15-preview.1"],
      ["preview", "1.2.4-preview.20261019.50", 0, "1.2.4-preview.20261019.9"],
    ])(
      "finds %s %s behind nightlies and %i HTTP 504s",
      async (channel, version, failures, otherVersion) => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-index-"));
        const target = NodePath.join(root, "home/runtime/versions", version);
        const server = NodeHttp.createServer((request, response) => {
          if (failures-- > 0) return response.writeHead(504).end();
          const url = new URL(request.url ?? "/", "http://fixture");
          const body =
            url.pathname === "/repos/pudding240611/zxcz-code/releases"
              ? {
                  "1": nightlies,
                  "2": [
                    { tag_name: `v${otherVersion}` },
                    { tag_name: `v${version}`, prerelease: true },
                  ],
                }[url.searchParams.get("page") ?? ""]
              : undefined;
          if (body === undefined) response.statusCode = 404;
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify(body ?? [], null, 2));
        });
        try {
          // An existing completed install isolates release resolution from archive downloads.
          await NodeFSP.mkdir(target, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
          await NodeFSP.writeFile(
            NodePath.join(
              target,
              HostProcess.Platform.defaultValue() === "win32" ? "zxcz.exe" : "zxcz",
            ),
            "#!/bin/sh\necho 'zxcz'\n",
            { mode: 0o755 },
          );
          const { code, output } = await installFromIndex(root, server, channel);
          expect(code, output).toBe(0);
          expect(output).toContain(`Installed zxcz Code ${version}`);
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);

it.skipIf(!["linux", "win32"].includes(HostProcess.Platform.defaultValue()))(
  "selects the highest version on the page with a host archive and checksums",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-platform-"));
    const platform = HostProcess.Platform.defaultValue();
    const arch = HostProcess.Architecture.defaultValue();
    const archiveStem = (version: string) => `zxcz-${version}-${platform}-${arch}`;
    const archiveName = (version: string) =>
      `${archiveStem(version)}.${platform === "win32" ? "zip" : "tar.gz"}`;
    const assets = (...names: string[]) => names.map((name) => ({ name }));
    const version = "0.1.14-fork.8";
    const darwinArchive = "zxcz-0.1.14-fork.9-darwin-arm64.tar.gz";
    const index = [
      { tag_name: "v0.1.14-fork.7", assets: assets(archiveName("0.1.14-fork.7"), "SHA256SUMS") },
      {
        tag_name: "v0.1.14-fork.10",
        assets: [{ name: archiveName("0.1.14-fork.10"), uploader: { name: "SHA256SUMS" } }],
        body: 'Example JSON: {"assets":[{"name":"SHA256SUMS"}]}\n' + "Release notes.\n".repeat(300),
      },
      {
        tag_name: "v0.1.14-fork.11",
        draft: true,
        assets: assets(archiveName("0.1.14-fork.11"), "SHA256SUMS"),
      },
      { tag_name: "v0.1.14", assets: [] },
      {
        assets: assets("SHA256SUMS", archiveName(version)),
        tag_name: `v${version}`,
        prerelease: true,
      },
      { tag_name: "v0.1.13-fork.99", assets: assets(archiveName("0.1.13-fork.99"), "SHA256SUMS") },
      {
        tag_name: "v0.1.14-fork.9",
        assets: assets(darwinArchive, "SHA256SUMS"),
      },
    ];
    const requests: string[] = [];
    const releaseIndex = "/repos/pudding240611/zxcz-code/releases?per_page=100&page=1";
    const checksumPath = `/v${version}/SHA256SUMS`;
    const archivePath = `/v${version}/${archiveName(version)}`;
    let archive: Buffer | undefined;
    let digest: string | undefined;
    const server = NodeHttp.createServer((request, response) => {
      requests.push(request.url ?? "");
      if (request.url === releaseIndex) {
        return response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(index));
      }
      if (request.url === checksumPath && digest)
        return response.end(`${digest}  ${archiveName(version)}\n`);
      if (request.url === "/v0.1.14-fork.9/SHA256SUMS")
        return response.end(`${"0".repeat(64)}  ${darwinArchive}\n`);
      if (request.url === archivePath && archive) return response.end(archive);
      response.writeHead(404).end();
    });
    try {
      const marker = NodePath.join(root, "home/runtime/versions", version, ".install-complete");
      if (platform === "win32") {
        await NodeFSP.mkdir(NodePath.dirname(marker), { recursive: true });
        await NodeFSP.writeFile(marker, version);
        await NodeFSP.writeFile(NodePath.join(NodePath.dirname(marker), "zxcz.exe"), "");
      } else {
        const stem = archiveStem(version);
        await NodeFSP.mkdir(NodePath.join(root, stem));
        await NodeFSP.writeFile(
          NodePath.join(root, stem, "zxcz"),
          `#!/bin/sh\necho 'zxcz v${version}'\n`,
          {
            mode: 0o755,
          },
        );
        const file = NodePath.join(root, archiveName(version));
        NodeChildProcess.execFileSync("tar", ["-czf", file, "-C", root, stem]);
        archive = await NodeFSP.readFile(file);
        digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
      }

      const { code, output } = await installFromIndex(root, server, "stable");
      expect(code, output).toBe(0);
      expect(output).toContain(`Installed zxcz Code ${version}`);
      expect((await NodeFSP.readFile(marker, "utf8")).trim()).toBe(version);
      if (platform === "win32") {
        expect(requests).toEqual([releaseIndex]);
      } else {
        expect(requests).toEqual([releaseIndex, checksumPath, archivePath]);
        expect(
          NodeChildProcess.execFileSync(NodePath.join(root, "bin/zxcz"), ["--version"], {
            encoding: "utf8",
          }).trim(),
        ).toBe(`zxcz v${version}`);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

// regression: #35834
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "installer archive download",
  () => {
    it("names the archive when it returns 404", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-archive-"));
      const arch = HostProcess.Architecture.defaultValue() === "arm64" ? "arm64" : "x64";
      const archive = `t3-1.2.3-linux-${arch}.tar.gz`;
      const server = NodeHttp.createServer((request, response) => {
        if (request.url === "/v1.2.3/SHA256SUMS")
          return response.end(`${"0".repeat(64)}  ${archive}\n`);
        response.writeHead(404).end();
      });
      try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const { code, output } = await new Promise<{ code: number | null; output: string }>(
          (resolve, reject) => {
            const child = NodeChildProcess.spawn(
              "sh",
              [NodePath.resolve(import.meta.dirname, "install.sh")],
              {
                env: {
                  ...process.env,
                  T3CODE_CHANNEL: "",
                  T3CODE_VERSION: "1.2.3",
                  T3CODE_HOME: NodePath.join(root, "home"),
                  T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                  T3CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          },
        );
        expect(code, output).not.toBe(0);
        expect(output).toMatch(new RegExp(`t3 install: .*${archive.replaceAll(".", "\\.")}`));
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

/** Runs an installer for a version that is already unpacked, so only the t3 command step runs. */
async function installOver(input: {
  readonly script: "install.sh" | "install.ps1";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = NodePath.join(input.home, "runtime", "versions", "1.2.3");
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), "1.2.3\n");
  await NodeFSP.writeFile(
    NodePath.join(target, input.script === "install.ps1" ? "zxcz.exe" : "zxcz"),
    "#!/bin/sh\necho 'zxcz v1.2.3'\n",
    { mode: 0o755 },
  );
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const [command, args] =
    input.script === "install.sh"
      ? ["sh", [installer]]
      : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      T3CODE_CHANNEL: "",
      T3CODE_VERSION: "1.2.3",
      T3CODE_HOME: input.home,
      T3CODE_INSTALL_BIN_DIR: input.binDir,
      T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(!["linux", "win32"].includes(HostProcess.Platform.defaultValue()))(
  "installer path overrides",
  () => {
    it.each([
      ["falls back from blank canonical paths", false],
      ["preserves nonblank canonical paths", true],
    ] as const)("%s", async (_, preferCanonical) => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-overrides-"));
      try {
        const windows = HostProcess.Platform.defaultValue() === "win32";
        const blank = " \t ";
        const suffix = !windows && preferCanonical ? " " : "";
        const home = NodePath.join(root, "selected-home" + suffix);
        const binDir = NodePath.join(root, "selected-bin" + suffix);
        // On Linux the old installer treated the blank value as a relative path. Block it
        // locally so the regression fails without attempting a download.
        if (!windows) await NodeFSP.writeFile(NodePath.join(root, blank), "");
        const result = await installOver({
          script: windows ? "install.ps1" : "install.sh",
          home,
          binDir,
          cwd: root,
          env: {
            HOME: root,
            ZXCZ_HOME: preferCanonical ? home : blank,
            ZXCZ_INSTALL_BIN_DIR: preferCanonical ? binDir : blank,
            T3CODE_HOME: preferCanonical ? NodePath.join(root, "unused-home") : home,
            T3CODE_INSTALL_BIN_DIR: preferCanonical ? NodePath.join(root, "unused-bin") : binDir,
          },
        });
        expect(result.code, result.output).toBe(0);
        const launcher = await NodeFSP.readFile(
          NodePath.join(binDir, windows ? "zxcz.cmd" : "zxcz"),
          "utf8",
        );
        expect(launcher).toContain(NodePath.join(result.target, windows ? "zxcz.exe" : "zxcz"));
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    it.each([
      ["uses legacy T3CODE_VERSION", { ZXCZ_VERSION: "", T3CODE_VERSION: "1.2.3" }],
      ["prefers ZXCZ_VERSION", { ZXCZ_VERSION: "1.2.3", T3CODE_VERSION: "9.9.9" }],
      ["falls back from blank ZXCZ_VERSION", { ZXCZ_VERSION: " \t ", T3CODE_VERSION: "1.2.3" }],
    ] as const)("%s", async (_, versionEnv) => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-version-env-"));
      try {
        const windows = HostProcess.Platform.defaultValue() === "win32";
        const [home, binDir] = [NodePath.join(root, "home"), NodePath.join(root, "bin")];
        const result = await installOver({
          script: windows ? "install.ps1" : "install.sh",
          home,
          binDir,
          env: {
            ZXCZ_HOME: home,
            ZXCZ_INSTALL_BIN_DIR: binDir,
            ZXCZ_CHANNEL: " \t ",
            T3CODE_CHANNEL: "stable",
            ZXCZ_RELEASE_BASE_URL: " \t ",
            ...versionEnv,
          },
        });
        expect(result.code, result.output).toBe(0);
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("install.sh t3 command", () => {
  it("replaces only this home's own launchers and prints a PATH command", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-link-"));
    try {
      const home = NodePath.join(root, "home");
      const binDir = NodePath.join(root, "bin");
      const link = NodePath.join(binDir, "zxcz");
      await NodeFSP.mkdir(binDir, { recursive: true });

      await NodeFSP.writeFile(link, "#!/bin/sh\necho mine\n");
      const foreign = await installOver({ script: "install.sh", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain(`another zxcz is already at ${link}`);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
      // Not even from inside the versions folder, where `.` would resolve into it.
      const fromVersions = await installOver({
        script: "install.sh",
        home,
        binDir,
        cwd: foreign.target,
      });
      expect(fromVersions.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

      // A link that only looks like it points into versions (join() would normalize the ..).
      await NodeFSP.rm(link);
      await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(home, "other/t3"), "#!/bin/sh\n");
      await NodeFSP.symlink(`${home}/runtime/versions/../../other/t3`, link);
      const climbing = await installOver({ script: "install.sh", home, binDir });
      expect(climbing.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/t3`);

      // Only `<version>/t3` counts, not another program inside a version.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), link);
      const sibling = await installOver({ script: "install.sh", home, binDir });
      expect(sibling.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(
        NodePath.join(home, "runtime/versions/1.0.0/helper"),
      );

      // An upgrade over an older version's link, written through a symlinked T3 home.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/t3"), link);
      await NodeFSP.symlink(home, NodePath.join(root, "alias"));
      const upgrade = await installOver({
        script: "install.sh",
        home: NodePath.join(root, "alias"),
        binDir,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/zxcz")),
      );
      expect(upgrade.output).toContain(
        `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
      );

      // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
      const noShell = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, SHELL: undefined, PATH: "/usr/bin:/bin" },
      });
      expect(noShell.code, noShell.output).toBe(0);
      expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

      // Its folder on PATH with a trailing slash is still this t3, not another one.
      const slashed = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, PATH: `${binDir}/:/usr/bin:/bin` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("Run zxcz to use zxcz Code here");

      // A relative folder is made absolute, so the PATH command never follows the working directory.
      const relative = await installOver({
        script: "install.sh",
        home,
        binDir: "bin",
        cwd: root,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(relative.code, relative.output).toBe(0);
      expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

      // A launcher script someone edited is theirs now.
      const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/t3"))}# mine\n`;
      await NodeFSP.writeFile(link, edited);
      const overEdited = await installOver({ script: "install.sh", home, binDir });
      expect(overEdited.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "bin/t3"), link);
      const overDesktop = await installOver({
        script: "install.sh",
        home: `${home}//`,
        binDir: `${binDir}/`,
      });
      expect(overDesktop.code, overDesktop.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(home, "runtime/versions/1.2.3/zxcz")),
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")("install.ps1 t3 command", () => {
  it("replaces only its own t3.cmd, also in non-ASCII and bracketed paths", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-ps1-"));
    try {
      // Windows PowerShell 5.1 reads files as ANSI by default and expands wildcards in paths.
      const home = NodePath.join(root, "José", ".t3");
      const binDir = NodePath.join(root, "bin[t3]");
      const shim = NodePath.join(binDir, "zxcz.cmd");
      await NodeFSP.mkdir(binDir, { recursive: true });

      const desktopShim = '@echo off\r\n"C:\\Program Files\\zxcz Code\\zxcz Code.exe" "x" %*\r\n';
      await NodeFSP.writeFile(shim, desktopShim);
      const foreign = await installOver({ script: "install.ps1", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain("another zxcz is already at");
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(desktopShim);

      // A hand-edited wrapper may set its own environment; replacing it would drop that.
      const edited = `@echo off\r\nset "T3CODE_HOME=D:\\other"\r\n"${NodePath.join(home, "runtime", "versions", "1.0.0", "t3.exe")}" %*`;
      await NodeFSP.writeFile(shim, edited, "utf8");
      const wrapper = await installOver({ script: "install.ps1", home, binDir });
      expect(wrapper.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(edited);

      const climbing = `@echo off\r\n"${NodePath.join(home, "runtime", "versions")}\\..\\other\\t3.exe" %*`;
      await NodeFSP.writeFile(shim, climbing, "utf8");
      const outside = await installOver({ script: "install.ps1", home, binDir });
      expect(outside.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(climbing);

      const older = NodePath.join(home, "runtime", "versions", "1.0.0", "t3.exe");
      await NodeFSP.writeFile(shim, `@echo off\r\n"${older}" %*`, "utf8");
      const upgrade = await installOver({ script: "install.ps1", home, binDir });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toContain(
        NodePath.join(upgrade.target, "zxcz.exe"),
      );

      const again = await installOver({ script: "install.ps1", home, binDir });
      expect(again.code, again.output).toBe(0);

      // Another zxcz first on PATH still runs, so the installer names this one in full.
      const otherBin = NodePath.join(root, "other");
      await NodeFSP.mkdir(otherBin);
      await NodeFSP.writeFile(NodePath.join(otherBin, "zxcz.cmd"), "@echo off\r\n");
      // Windows spells it Path; a second PATH key would be ambiguous.
      const pathKey =
        Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
      const shadowed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${otherBin};${process.env[pathKey] ?? ""}` },
      });
      expect(shadowed.code, shadowed.output).toBe(0);
      expect(shadowed.output).toContain(
        `Another zxcz at ${NodePath.join(otherBin, "zxcz.cmd")} runs first`,
      );

      // Its own folder on PATH with a trailing separator is already on PATH.
      const slashed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("to use zxcz Code here");
      // The same when the install folder itself is given with a trailing separator.
      const bothSlashed = await installOver({
        script: "install.ps1",
        home,
        binDir: `${binDir}\\`,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(bothSlashed.code, bothSlashed.output).toBe(0);
      expect(bothSlashed.output).toContain("to use zxcz Code here");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer checksum", () => {
  it.each(
    ["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum })),
    ),
  )(
    "verifies home $homeName with valid checksum $validChecksum",
    async ({ homeName, validChecksum }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-checksum-"));
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `t3-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "t3"),
            "#!/bin/sh\necho 't3 v1.2.3'\n",
            { mode: 0o755 },
          );
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    T3CODE_VERSION: version,
                    T3CODE_HOME: home,
                    T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    T3CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/zxcz"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("t3 v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed zxcz Code");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});

// regression: #38234
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("concurrent installers", () => {
  it("publishes one runtime without nesting the other install's staging directory", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-concurrent-"));
    const version = "1.2.3";
    const stem = `t3-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
    const archiveName = `${stem}.tar.gz`;
    const target = NodePath.join(root, "home/runtime/versions", version);
    const waiting = new Map<string, NodeHttp.ServerResponse>();
    const server = NodeHttp.createServer();
    try {
      const tools = NodePath.join(root, "tools");
      await NodeFSP.mkdir(tools);
      await NodeFSP.mkdir(NodePath.join(root, stem));
      await NodeFSP.writeFile(NodePath.join(root, stem, "t3"), "#!/bin/sh\necho 't3 v1.2.3'\n", {
        mode: 0o755,
      });
      const archivePath = NodePath.join(root, archiveName);
      NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
      const archive = await NodeFSP.readFile(archivePath);
      const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
      server.on("request", (request, response) => {
        if (request.url?.startsWith("/ready/")) {
          waiting.set(request.url.slice(7), response);
          if (waiting.size === 2) waiting.get("first")!.end("go");
        } else if (request.url === "/published") {
          waiting.get("second")!.end("go");
          response.end("ok");
        } else {
          response.end(
            request.url?.endsWith("/SHA256SUMS") ? `${digest}  ${archiveName}\n` : archive,
          );
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const realMv = NodeChildProcess.execFileSync("sh", ["-c", "command -v mv"], {
        encoding: "utf8",
      }).trim();
      // Hold publication until both installers have removed the destination, then let them rename in order.
      const wrapper = NodePath.join(tools, "mv.mjs");
      await NodeFSP.writeFile(
        wrapper,
        `
import { execFileSync } from 'node:child_process';
await fetch(process.env.T3_TEST_ORIGIN + '/ready/' + process.env.T3_TEST_INSTALLER);
execFileSync(${JSON.stringify(realMv)}, process.argv.slice(2));
if (process.env.T3_TEST_INSTALLER === 'first') await fetch(process.env.T3_TEST_ORIGIN + '/published');
`,
      );
      await NodeFSP.writeFile(
        NodePath.join(tools, "mv"),
        `#!/bin/sh\nexec '${process.execPath}' '${wrapper}' "$@"\n`,
        { mode: 0o755 },
      );
      const install = (id: string) =>
        new Promise<{ code: number | null; output: string }>((resolve, reject) => {
          const child = NodeChildProcess.spawn(
            "sh",
            [NodePath.join(import.meta.dirname, "install.sh")],
            {
              env: {
                ...process.env,
                PATH: `${tools}:${process.env.PATH}`,
                T3CODE_VERSION: version,
                T3CODE_HOME: NodePath.join(root, "home"),
                T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin", id),
                T3CODE_RELEASE_BASE_URL: origin,
                T3_TEST_ORIGIN: origin,
                T3_TEST_INSTALLER: id,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        });
      const results = await Promise.all([install("first"), install("second")]);
      for (const result of results) expect(result.code, result.output).toBe(0);
      expect(
        (await NodeFSP.readdir(target)).filter((name) => name.startsWith(".staging-")),
        "concurrent installs must not leave a nested runtime",
      ).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
