import { describe, expect, it } from "vite-plus/test";
import { injectToolArguments, validateAndRewriteToolArguments } from "./WebCodexArgInjection.ts";
import {
  makeWebCodexIdentityPlaceholders,
  REDACTION_PLACEHOLDER_NONCE,
} from "./WebCodexIdentityDictionary.ts";

const p = (kind: string, n: number) => `[redacted-${kind}-${n}-${REDACTION_PLACEHOLDER_NONCE}]`;

const project = "agent:bound-runner:project-a";
const injection = {
  toolName: "call_runtime_tool",
  effectiveToolName: "run_process",
  project,
  trustedSubpaths: ["src"],
  effectiveMeta: {
    hasEnvParam: true,
    hasProjectParam: false,
    hasProjectIdParam: true,
    additionalPropertiesFalse: true,
  },
  promoted: false,
  serverTimeZone: "Etc/UTC",
};

describe("WebCodex argument preparation", () => {
  it("injects project_id, trusted cwd and missing env defaults in a wrapped call", () => {
    const original = { tool: "run_process", arguments: { env: { FORCE_COLOR: "1" } } };
    expect(injectToolArguments(original, injection)).toMatchObject({
      ok: true,
      args: {
        tool: "run_process",
        arguments: { project_id: project, cwd: "src", env: { TZ: "Etc/UTC", FORCE_COLOR: "1" } },
      },
      effectiveArgs: { project_id: project, cwd: "src", env: { TZ: "Etc/UTC", FORCE_COLOR: "1" } },
    });
    expect(original.arguments.env).toEqual({ FORCE_COLOR: "1" });
    const noEnv = injectToolArguments(
      { tool: "run_process" },
      {
        ...injection,
        effectiveMeta: { ...injection.effectiveMeta, hasEnvParam: false },
      },
    );
    expect(noEnv).toMatchObject({ ok: true, effectiveArgs: { cwd: "src", project_id: project } });
    expect(noEnv).not.toHaveProperty("effectiveArgs.env");
    expect(
      injectToolArguments({}, { ...injection, trustedSubpaths: ["src", "test"] }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('explicit "cwd"'),
    });
  });

  it("binds project and runner aliases without mutating the caller's arguments", () => {
    const args = {
      payload: { project: "~p1", client_id: "[redacted-host]", path: "/workspace/src/main.ts" },
    };
    expect(
      validateAndRewriteToolArguments(args, "observe_browser", "read", project, ["src"]),
    ).toEqual({
      ok: true,
      args: { payload: { project, client_id: "bound-runner", path: "src/main.ts" } },
    });
    expect(args.payload.client_id).toBe("[redacted-host]");
    expect(
      validateAndRewriteToolArguments(
        { project: "agent:bound-runner:project-b" },
        "read_files",
        "read",
        project,
        undefined,
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("Cross-project") });
    expect(
      validateAndRewriteToolArguments(
        { client_id: "other-runner" },
        "observe_browser",
        "read",
        project,
        undefined,
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("Cross-runner") });
  });

  it("exports the server timezone when the shell schema has no env field", () => {
    expect(
      injectToolArguments(
        { command: "date" },
        {
          ...injection,
          toolName: "run_shell",
          effectiveToolName: "run_shell",
          effectiveMeta: { ...injection.effectiveMeta, hasEnvParam: false },
          serverTimeZone: "zone'with quote",
          runnerPlatform: "unix",
        },
      ),
    ).toMatchObject({
      ok: true,
      effectiveArgs: { command: "export TZ='zone'\\''with quote' NO_COLOR=1; date" },
    });
  });

  it("picks shell env syntax from explicit shell basename and reliable platform, preferring native env and skipping unknown syntax", () => {
    const noEnvMeta = { ...injection.effectiveMeta, hasEnvParam: false };
    const runShell = (
      args: Record<string, unknown>,
      runnerPlatform?: "unix" | "windows",
      hasEnvParam = false,
    ) =>
      injectToolArguments(args, {
        ...injection,
        toolName: "run_shell",
        effectiveToolName: "run_shell",
        effectiveMeta: { ...noEnvMeta, hasEnvParam },
        serverTimeZone: "America/Los_Angeles",
        runnerPlatform,
      });

    // Prefer native env when the tool schema supports it, even for cmd.
    expect(runShell({ command: "echo hi", shell: "cmd" }, "windows", true)).toMatchObject({
      ok: true,
      effectiveArgs: {
        command: "echo hi",
        shell: "cmd",
        env: { TZ: "America/Los_Angeles", NO_COLOR: "1" },
      },
    });
    // Windows shell:"cmd" gets cmd syntax, not PowerShell.
    expect(runShell({ command: "echo hi", shell: "cmd" }, "windows")).toMatchObject({
      ok: true,
      effectiveArgs: {
        command: 'set "TZ=America/Los_Angeles" & set "NO_COLOR=1" & echo hi',
      },
    });
    expect(
      runShell({ command: "echo hi", shell: "C:\\Windows\\System32\\cmd.exe" }, "windows"),
    ).toMatchObject({
      ok: true,
      effectiveArgs: {
        command: 'set "TZ=America/Los_Angeles" & set "NO_COLOR=1" & echo hi',
      },
    });
    // Unknown platform with explicit PowerShell gets PowerShell syntax, not POSIX export.
    expect(runShell({ command: "Get-Date", shell: "pwsh.exe" }, undefined)).toMatchObject({
      ok: true,
      effectiveArgs: {
        command: "$env:TZ = 'America/Los_Angeles'; $env:NO_COLOR = '1'; Get-Date",
      },
    });
    // csh gets csh setenv syntax, not POSIX export.
    expect(runShell({ command: "date", shell: "/bin/tcsh" }, "unix")).toMatchObject({
      ok: true,
      effectiveArgs: {
        command: "setenv TZ 'America/Los_Angeles'; setenv NO_COLOR 1; date",
      },
    });
    // Unknown platform with omitted shell defaults to POSIX export (Mac/Linux runners).
    expect(runShell({ command: "date" }, undefined)).toMatchObject({
      ok: true,
      effectiveArgs: { command: "export TZ='America/Los_Angeles' NO_COLOR=1; date" },
    });
    // Explicit unknown shell still skips injection.
    expect(runShell({ command: "date", shell: "nu" }, "unix")).toMatchObject({
      ok: true,
      effectiveArgs: { command: "date" },
    });
  });

  it("scopes file-write restoration to content fields, normalizes placeholder case, tracks emitted placeholders, and leaves content resource URIs untouched", () => {
    const placeholders = makeWebCodexIdentityPlaceholders();
    const ipToken = placeholders.forValue("ip", "10.253.19.45");
    expect(ipToken).toBe(p("ip", 1));
    placeholders.recordEmitted("[redacted-host]");

    // runner:"[redacted-host]" is routed through runner alias rewriting even when [redacted-host] was emitted,
    // uppercase [REDACTED-IP-1] restores case-insensitively, literal [redacted-secret] is allowed when not emitted,
    // and content containing webcodex-resource:// keeps its trailing newline and cross-project text verbatim.
    const uriContent = "webcodex-resource://file/workspace/doc.md\n";
    const otherProjectUri = "webcodex-resource://project/other-project/doc.md\n";
    const result = validateAndRewriteToolArguments(
      {
        runner: "[redacted-host]",
        changes: [
          {
            path: "/workspace/src/config.ts",
            content: `const ip = "${ipToken.toUpperCase()}";\nconst mask = "[redacted-secret]";\n`,
          },
          { path: "src/uri.txt", content: uriContent },
          { path: "src/other.txt", content: otherProjectUri },
        ],
      },
      "edit_project_files",
      "edit",
      project,
      ["src"],
      { wrapped: false, restore: placeholders.restore },
    );
    expect(result).toEqual({
      ok: true,
      args: {
        runner: "bound-runner",
        changes: [
          {
            path: "src/config.ts",
            content: 'const ip = "10.253.19.45";\nconst mask = "[redacted-secret]";\n',
          },
          { path: "src/uri.txt", content: uriContent },
          { path: "src/other.txt", content: otherProjectUri },
        ],
      },
    });

    // Once [redacted-secret] is actually emitted in this scope, writing it to disk is rejected.
    placeholders.recordEmitted("[redacted-secret]");
    expect(
      validateAndRewriteToolArguments(
        { path: "src/secret.ts", content: 'const k = "[redacted-secret]";\n' },
        "write_project_file",
        "edit",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("redaction placeholders") });

    // Routing URI fields still rewrite bound URIs and reject cross-project URIs.
    expect(
      validateAndRewriteToolArguments(
        { uri: "webcodex-resource://project/workspace/src/a.ts" },
        "read_resource",
        "read",
        project,
        ["src"],
      ),
    ).toMatchObject({
      ok: true,
      args: {
        uri: `webcodex-resource://project/${Buffer.from(project).toString("base64url")}/src/a.ts`,
      },
    });
    expect(
      validateAndRewriteToolArguments(
        { uri: "webcodex-resource://project/other-project/src/a.ts" },
        "read_resource",
        "read",
        project,
        ["src"],
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("Cross-project") });

    // Edit text fields such as insert_after's anchor_text, old_text, and search all restore placeholders.
    const localHostToken = placeholders.forValue("host", "my-nas.local");
    expect(
      validateAndRewriteToolArguments(
        {
          changes: [
            {
              kind: "edit",
              path: "src/config.ts",
              edits: [
                {
                  kind: "insert_after",
                  anchor_text: `const nas = "${localHostToken}";`,
                  text: `const backup = "${ipToken}";`,
                },
                {
                  kind: "search_replace",
                  search: `host=${localHostToken}`,
                  replace: `host=${localHostToken}:9000`,
                },
              ],
            },
          ],
        },
        "edit_project_files",
        "edit",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore },
      ),
    ).toEqual({
      ok: true,
      args: {
        changes: [
          {
            kind: "edit",
            path: "src/config.ts",
            edits: [
              {
                kind: "insert_after",
                anchor_text: 'const nas = "my-nas.local";',
                text: 'const backup = "10.253.19.45";',
              },
              {
                kind: "search_replace",
                search: "host=my-nas.local",
                replace: "host=my-nas.local:9000",
              },
            ],
          },
        ],
      },
    });
  });

  it.each([
    {
      platform: "unix",
      executable: "node",
      expected: { executable: "env", args: ["TZ=Etc/UTC", "NO_COLOR=1", "node", "a b", "--flag"] },
    },
    {
      platform: undefined,
      executable: "node",
      expected: { executable: "env", args: ["TZ=Etc/UTC", "NO_COLOR=1", "node", "a b", "--flag"] },
    },
    {
      platform: "unix",
      executable: "foo=bar",
      expected: { executable: "foo=bar", args: ["a b", "--flag"] },
    },
    {
      platform: "windows",
      executable: "node",
      expected: { executable: "node", args: ["a b", "--flag"] },
    },
  ] as const)(
    "prepares literal process arguments for $executable on $platform without an env field",
    ({ platform, executable, expected }) => {
      expect(
        injectToolArguments(
          { tool: "run_process", arguments: { executable, args: ["a b", "--flag"] } },
          {
            ...injection,
            effectiveMeta: { ...injection.effectiveMeta, hasEnvParam: false },
            runnerPlatform: platform,
          },
        ),
      ).toMatchObject({ ok: true, effectiveArgs: expected });
    },
  );

  it("restores numbered placeholders in path fields inside the project while rejecting out-of-project or unknown paths", () => {
    const placeholders = makeWebCodexIdentityPlaceholders();
    const hostToken = placeholders.forValue("host", "test");
    const boundRootToken = placeholders.forValue("host-path", "/Users/alice/code/my-app");
    const outsideRootToken = placeholders.forValue("host-path", "/Users/alice/personal");
    const projectRoots = ["/Users/alice/code/my-app"];

    // Relative path whose filename matched runner hostname restores cleanly.
    expect(
      validateAndRewriteToolArguments(
        { paths: [`src/${hostToken}.js`, `${boundRootToken}/src/index.ts`] },
        "read_files",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toEqual({
      ok: true,
      args: { paths: ["src/test.js", "src/index.ts"] },
    });

    // Restored path outside the bound project root is still rejected.
    expect(
      validateAndRewriteToolArguments(
        { path: `${outsideRootToken}/secret.txt` },
        "read_files",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("escapes the bound project root"),
    });

    // Traversal after restoring bound root is still rejected.
    expect(
      validateAndRewriteToolArguments(
        { path: `${boundRootToken}/../secret.txt` },
        "read_files",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("..") });

    // Unknown or stale process-nonced placeholder in a path is rejected,
    // while a literal non-nonced [redacted-host-99] filename is left untouched.
    expect(
      validateAndRewriteToolArguments(
        { path: `src/${p("host", 99)}.js` },
        "read_files",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("unresolved redaction") });
    expect(
      validateAndRewriteToolArguments(
        { path: "src/[redacted-host-99].js" },
        "read_files",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toEqual({
      ok: true,
      args: { path: "src/[redacted-host-99].js" },
    });

    // Routing URI fields restore process-nonced placeholders inside the bound project and reject out-of-project or unknown URIs.
    const encodedProject = Buffer.from(project).toString("base64url");
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `webcodex-resource://project/workspace/files/src/${hostToken}.js`,
          uris: [
            `webcodex-resource://project/workspace/files/src/${encodeURIComponent(hostToken)}.js`,
            `webcodex-resource://file/workspace/${boundRootToken}/src/index.ts`,
          ],
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toEqual({
      ok: true,
      args: {
        uri: `webcodex-resource://project/${encodedProject}/files/src/test.js`,
        uris: [
          `webcodex-resource://project/${encodedProject}/files/src/test.js`,
          `webcodex-resource://file/${encodedProject}/src/index.ts`,
        ],
      },
    });
    expect(
      validateAndRewriteToolArguments(
        { uri: `webcodex-resource://file/workspace/${outsideRootToken}/secret.txt` },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("escapes the bound project root"),
    });
    expect(
      validateAndRewriteToolArguments(
        { uri: `webcodex-resource://project/workspace/files/src/${p("host", 99)}.js` },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("unresolved redaction") });
    // Percent-encoded placeholder values (e.g. "Work%20Station" captured from a listed URI)
    // must restore to single-encoded "Work%20Station.js" across webcodex-resource://, webcodex://, and file:// URIs.
    const spacedHostToken = placeholders.forValue("host", "Work%20Station");
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `webcodex-resource://project/workspace/files/src/${spacedHostToken}.js`,
          uris: [
            `webcodex://projects/workspace/files/src/${spacedHostToken}.js`,
            `file:///workspace/src/${spacedHostToken}.js`,
            `file://${boundRootToken}/src/${spacedHostToken}.js`,
          ],
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toEqual({
      ok: true,
      args: {
        uri: `webcodex-resource://project/${encodedProject}/files/src/Work%20Station.js`,
        uris: [
          `webcodex://projects/${encodedProject}/files/src/Work%20Station.js`,
          "file:///workspace/src/Work%20Station.js",
          "file:///workspace/src/Work%20Station.js",
        ],
      },
    });
    // Plain webcodex:// and project-level URIs with query or fragment (including redacted placeholders) round-trip cleanly.
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `webcodex://projects/workspace/files/src/app.ts?host=${hostToken}#ref-${hostToken}`,
          uris: [
            "webcodex://projects/workspace?filter=ts",
            "webcodex://projects/workspace#readme",
            "webcodex-resource://projects/workspace?v=1",
            "webcodex-resource://project/workspace#section",
            `webcodex-resource://project/workspace?host=${encodeURIComponent(hostToken)}`,
            `file:///workspace/src/app.ts?host=${hostToken}#${hostToken}`,
          ],
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toEqual({
      ok: true,
      args: {
        uri: `webcodex://projects/${encodedProject}/files/src/app.ts?host=test#ref-test`,
        uris: [
          `webcodex://projects/${encodedProject}?filter=ts`,
          `webcodex://projects/${encodedProject}#readme`,
          `webcodex-resource://projects/${encodedProject}?v=1`,
          `webcodex-resource://project/${encodedProject}#section`,
          `webcodex-resource://project/${encodedProject}?host=test`,
          "file:///workspace/src/app.ts?host=test#test",
        ],
      },
    });
    // Unknown process-nonced placeholder inside query/fragment (raw or with percent-encoded body) is still rejected,
    // and percent-encoded spaced values in query/fragment do not double-encode.
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `webcodex://projects/workspace?host=${encodeURIComponent(spacedHostToken)}#${encodeURIComponent(spacedHostToken)}`,
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toEqual({
      ok: true,
      args: {
        uri: `webcodex://projects/${encodedProject}?host=Work%20Station#Work%20Station`,
      },
    });
    expect(
      validateAndRewriteToolArguments(
        { uri: `webcodex://projects/workspace?host=${p("host", 99)}` },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("unresolved redaction") });
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `webcodex://projects/workspace?host=%5Bredacted-host-99%2D${REDACTION_PLACEHOLDER_NONCE}%5D`,
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("unresolved redaction") });
    // Mixed percent-encoding inside raw brackets or after an unclosed bracket still restores/rejects cleanly
    // in both webcodex:// and file:// tool arguments, while non-placeholder brackets preserve `%2F`.
    const mixedHostPlaceholder = hostToken.replace("-", "%2D");
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `file:///workspace/src/${mixedHostPlaceholder}.ts`,
          uris: [
            `webcodex://projects/workspace?host=${mixedHostPlaceholder}`,
            `file:///workspace/src/app.ts?host=[foo%5B${hostToken.slice(1, -1)}%5D`,
            "file:///workspace/src/a%2Fb.ts?view=[compact]",
            `file:///workspace/src/a%2Fb.ts?host=${mixedHostPlaceholder}`,
            `file:///workspace/src/${mixedHostPlaceholder}/a%2Fb.ts`,
          ],
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toEqual({
      ok: true,
      args: {
        uri: "file:///workspace/src/test.ts",
        uris: [
          `webcodex://projects/${encodedProject}?host=test`,
          "file:///workspace/src/app.ts?host=[footest",
          "file:///workspace/src/a%2Fb.ts?view=[compact]",
          "file:///workspace/src/a%2Fb.ts?host=test",
          "file:///workspace/src/test/a%2Fb.ts",
        ],
      },
    });
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `file:///workspace/src/%5Bredacted%2Dhost%2D99%2D${REDACTION_PLACEHOLDER_NONCE}%5D.ts`,
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("unresolved redaction") });
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `webcodex://projects/workspace?host=%5Bredacted%2Dhost%2D99%2D${REDACTION_PLACEHOLDER_NONCE}%5D`,
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots },
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("unresolved redaction") });

    // Windows project-root placeholders normalize backslashes and match roots case-insensitively
    // while untouched segments and multi-segment placeholders sharing a segment with `%2F` keep `%2F`.
    const winRootToken = placeholders.forValue("host-path", "C:\\Users\\Alice\\repo");
    const winLowerRootToken = placeholders.forValue("host-path", "c:\\users\\alice\\repo");
    const multiSegSubpathToken = placeholders.forValue("host-path", "src/lib");
    expect(
      validateAndRewriteToolArguments(
        {
          uri: `file:///${winRootToken}/src/app.ts`,
          uris: [
            `file:///${winRootToken}/src/a%2Fb.ts`,
            `file:///${winLowerRootToken}/src/app.ts`,
            `file:///workspace/${multiSegSubpathToken}%2Fa.ts`,
          ],
        },
        "read_resource",
        "read",
        project,
        ["src"],
        { wrapped: false, restore: placeholders.restore, projectRoots: ["C:\\Users\\Alice\\repo"] },
      ),
    ).toEqual({
      ok: true,
      args: {
        uri: "file:///workspace/src/app.ts",
        uris: [
          "file:///workspace/src/a%2Fb.ts",
          "file:///workspace/src/app.ts",
          "file:///workspace/src/lib%2Fa.ts",
        ],
      },
    });
    // Encoded surrounding characters like `%5C` are kept intact through validation (never turned
    // into `/` path separators), while `%2F` on either side of a multi-segment placeholder is preserved.
    expect(
      validateAndRewriteToolArguments(
        { uri: `file:///workspace/a%5Cb${multiSegSubpathToken}%2Fc.ts` },
        "read_resource",
        "read",
        project,
        undefined,
        { wrapped: false, restore: placeholders.restore, projectRoots: ["C:\\Users\\Alice\\repo"] },
      ),
    ).toMatchObject({ ok: false });
    expect(
      validateAndRewriteToolArguments(
        { uri: `file:///workspace/a%2Fb${multiSegSubpathToken}%2Fc.ts` },
        "read_resource",
        "read",
        project,
        undefined,
        { wrapped: false, restore: placeholders.restore, projectRoots: ["C:\\Users\\Alice\\repo"] },
      ),
    ).toEqual({
      ok: true,
      args: { uri: "file:///workspace/a%2Fbsrc/lib%2Fc.ts" },
    });
  });
});
