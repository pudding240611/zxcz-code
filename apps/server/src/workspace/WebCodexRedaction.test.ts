// @effect-diagnostics nodeBuiltinImport:off - constructs synthetic PNG/JPEG chunks for metadata stripping tests.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { it as effectIt } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import sharp from "sharp";
import { describe, expect, it } from "vite-plus/test";
import {
  compileWebCodexIdentity,
  getIdentityProbeCommand,
  IDENTITY_PROBE_ID,
  invalidateWebCodexIdentity,
  makeWebCodexIdentityPlaceholders,
  REDACTION_PLACEHOLDER_NONCE,
  refreshWebCodexIdentity,
  webCodexIdentityFromProjectRoot,
  type WebCodexIdentityCache,
} from "./WebCodexIdentityDictionary.ts";
import { redactMcpResponsePayload, redactWebCodexText } from "./WebCodexRedaction.ts";

const p = (kind: string, n: number) => `[redacted-${kind}-${n}-${REDACTION_PLACEHOLDER_NONCE}]`;

describe("WebCodex structured redaction", () => {
  it("allows runner and job status values and scrubs an unfamiliar status string", () => {
    const payload = {
      runners: [
        {
          clientId: "runner-client-x",
          status: "online",
          connected: true,
          allowed_roots: ["/mnt/runner-secrets"],
          host_context: {
            hostname: "runner-host-x",
            username: "runner-user-x",
            ip: "192.0.2.7",
            home_path: "/mnt/private-scratch",
          },
          future_field: "runner-host-x runner-user-x runner-client-x",
        },
        { client_id: "other-client-x", status: "offline on runner-host-x" },
        { client_id: "minimal-client-x" },
      ],
      jobs: [{ job_id: "wc_job_1", status: "running", outcome: "failed", terminal: true }],
      unrecognized: { client_id: "public-plugin-client" },
    };
    expect(redactMcpResponsePayload(payload, {})).toEqual({
      runners: [
        {
          clientId: "[redacted-host]",
          status: "online",
          connected: true,
          host_context: {},
          future_field: "[redacted-host] [redacted-user] [redacted-host]",
        },
        { client_id: "[redacted-host]", status: "offline on [redacted-host]" },
        { client_id: "[redacted-host]" },
      ],
      jobs: [{ job_id: "wc_job_1", status: "running", outcome: "failed", terminal: true }],
      unrecognized: { client_id: "public-plugin-client" },
    });
  });

  it("keeps otherwise untouched JSON strings and strips ANSI before identifier matching", () => {
    const value = ' { "label": "only public settings" } ';
    expect(
      redactMcpResponsePayload(
        {
          value,
          runners: [{ client_id: "runner-client-x", status: "online" }],
          message: "running on runner-\u001b[31mclient-x\u001b[0m",
        },
        {},
      ),
    ).toEqual({
      value,
      runners: [{ client_id: "[redacted-host]", status: "online" }],
      message: "running on [redacted-host]",
    });
  });
});

describe("WebCodex identity fallback", () => {
  it("keeps legacy pattern redaction while the identity probe has produced nothing", () => {
    const text = "USER=runner-person ip=192.168.40.7 uid=501(runner-person) gid=20(staff)";
    const unprobed = compileWebCodexIdentity([], ["private-term-x"]);
    expect(unprobed.probed).toBe(false);
    const legacy = redactWebCodexText(text, {});
    expect(legacy).toContain("USER=[redacted-user]");
    expect(redactWebCodexText(text, { redactIdentity: unprobed })).toBe(legacy);
    expect(redactWebCodexText("see private-term-x", { redactIdentity: unprobed })).toBe(
      `see ${p("private", 1)}`,
    );
  });

  it("does not treat a product-named service account as a private identity", () => {
    const probed = compileWebCodexIdentity([
      ["user", "webcodex"],
      ["host", "serv"],
    ]);
    expect(probed("Stop one existing WebCodex Job on serv")).toBe(
      `Stop one existing WebCodex Job on ${p("host", 1)}`,
    );
  });

  it("redacts a generic username when the bound project root identifies it", () => {
    const redactIdentity = compileWebCodexIdentity(
      [],
      [],
      undefined,
      webCodexIdentityFromProjectRoot("/home/dev/repo"),
    );
    expect(redactIdentity.probed).toBe(false);
    expect(redactWebCodexText("dev\n/home/dev/other", { redactIdentity })).toBe(
      `${p("user", 1)}\n${p("host-path", 1)}`,
    );
    expect(redactWebCodexText("dev\n/home/dev/other", { mode: "code", redactIdentity })).toBe(
      `${p("user", 1)}\n${p("host-path", 2)}/other`,
    );
  });

  it("keeps placeholders stable across probe refreshes and restores each original spelling", () => {
    const placeholders = makeWebCodexIdentityPlaceholders();
    const entries = [
      ["host", "a-host.example.test"],
      ["ip", "192.0.2.42"],
    ] as const;
    const text = "A-HOST.example.test a-host.example.test 192.0.2.42";
    const first = compileWebCodexIdentity(entries, [], placeholders);
    const redacted = first(text);
    expect(redacted).toBe(`${p("host", 1)} ${p("host", 2)} ${p("ip", 1)}`);
    const refreshed = compileWebCodexIdentity(entries.toReversed(), [], placeholders);
    expect(refreshed(text)).toBe(redacted);
    expect(placeholders.restore(redacted)).toBe(text);
    expect(makeWebCodexIdentityPlaceholders().restore(redacted)).toBeUndefined();
  });

  it("switches to exact identity matching once the probe has produced identifiers", () => {
    const probed = compileWebCodexIdentity([["user", "runner-person"]]);
    expect(probed.probed).toBe(true);
    expect(
      redactWebCodexText("whoami: runner-person; ver=1.2.3.4", { redactIdentity: probed }),
    ).toBe(`whoami: ${p("user", 1)}; ver=1.2.3.4`);
  });

  it.each(["code", "schema", "diagnostic", "strict"] as const)(
    "preserves unrelated home paths after the probe in %s mode",
    (mode) => {
      const redactIdentity = compileWebCodexIdentity([["host-path", "/home/runner-person"]]);
      expect(
        redactWebCodexText("/home/alice/project /home/runner-person/project", {
          mode,
          projectLeaf: "project",
          redactIdentity,
        }),
      ).toBe(
        mode === "code" || mode === "schema"
          ? `/home/alice/project ${p("host-path", 1)}/project`
          : `/home/alice/project ${p("host-path", 1)}`,
      );
    },
  );

  it("matches configured privateTerms and probed hosts at DNS-component boundaries while keeping strict IP/identifier boundaries", () => {
    const redactIdentity = compileWebCodexIdentity(
      [
        ["host", "mba-alice"],
        ["user", "alice"],
        ["ip", "10.253.19.45"],
      ],
      ["myfamily.com", "acme"],
    );
    expect(
      redactIdentity(
        "https://api.myfamily.com acme.io sub.acme.io mba-alice.corp.net notmyfamily.com acmecorp mba-alice2",
      ),
    ).toBe(
      `https://api.${p("private", 1)} ${p("private", 2)}.io sub.${p("private", 2)}.io ${p("host", 1)}.corp.net notmyfamily.com acmecorp mba-alice2`,
    );
    // Stricter dot boundaries remain for IPs and ordinary identifiers.
    expect(redactIdentity("1.10.253.19.45 10.253.19.45.9 obj.alice alice.ts 10.253.19.45")).toBe(
      `1.10.253.19.45 10.253.19.45.9 obj.alice alice.ts ${p("ip", 1)}`,
    );
  });

  it("masks full off-project paths in strict mode while projecting in-project paths and preserving code-mode suffixes", () => {
    const redactIdentity = compileWebCodexIdentity([
      ["host-path", "/Users/alice"],
      ["host-path", "/var/folders/ab/cdef123/T"],
    ]);
    const text =
      "/Users/alice/projects/repo-a/src/app.ts /Users/alice/personal/file.txt /var/folders/ab/cdef123/T/tmp.log";
    expect(
      redactWebCodexText(text, {
        mode: "strict",
        projectRoots: ["/Users/alice/projects/repo-a"],
        redactIdentity,
      }),
    ).toBe(`/workspace/src/app.ts ${p("host-path", 1)} ${p("host-path", 2)}`);
    expect(
      redactWebCodexText("/Users/alice/personal/file.txt", {
        mode: "code",
        projectRoots: ["/Users/alice/projects/repo-a"],
        redactIdentity,
      }),
    ).toBe(`${p("host-path", 3)}/personal/file.txt`);
  });

  it("normalizes equivalent IPv6 and IPv4-mapped IPv6 spellings without masking unrelated IPv6", () => {
    const redactIdentity = compileWebCodexIdentity([
      ["ip", "2001:db8::cafe"],
      ["ip", "10.253.19.45"],
    ]);
    const out = redactIdentity(
      "2001:0db8:0000:0000:0000:0000:0000:cafe 2001:db8:0:0:0:0:0:cafe 0:0:0:0:0:ffff:10.253.19.45 ::ffff:0afd:132d fe80::200 0000:0000:0000:0000:0000:0000:0000:0001",
    );
    expect(out).toBe(
      `${p("ip", 1)} ${p("ip", 2)} ${p("ip", 3)} ${p("ip", 4)} fe80::200 0000:0000:0000:0000:0000:0000:0000:0001`,
    );
  });

  it("covers macOS temp dirs, ComputerName, LC_ALL/LC_CTYPE, and timezone offsets in probe and strict fallbacks without mutating code mode", () => {
    const command = getIdentityProbeCommand();
    expect(command).toContain("$TMPDIR");
    expect(command).toContain("LC_ALL");
    expect(command).toContain("LC_CTYPE");
    expect(command).toContain("scutil --get ComputerName");
    expect(command).toContain("date '\\''+%z'\\''");

    const probed = compileWebCodexIdentity([
      ["host", "Alice's MacBook Pro"],
      ["host-path", "/var/folders/ab/cdef123/T"],
      ["host-path", "/private/var/folders/ab/cdef123/T"],
      ["locale", "ja_JP.UTF-8"],
      ["timezone", "+0800"],
    ]);
    const strict = redactWebCodexText(
      [
        "Host: Alice's MacBook Pro",
        "LC_ALL=ja_JP.UTF-8",
        "TMP=/private/var/folders/zz/unprobed999/T/socket",
        "Date: Fri, 04 Dec 2026 14:32:05 +0800",
        "Git: 2026-12-04 14:32:05 +0800",
        "Offset: UTC+08:00 GMT+09:00 UTC+00:00 14:32:05 +0900",
      ].join("\n"),
      { mode: "strict", serverTimeZone: "America/Los_Angeles", redactIdentity: probed },
    );
    expect(strict).not.toContain("Alice's MacBook Pro");
    expect(strict).not.toContain("ja_JP.UTF-8");
    expect(strict).not.toContain("/private/var/folders/");
    expect(strict).not.toContain("+0800");
    expect(strict).not.toContain("UTC+08:00");
    expect(strict).not.toContain("GMT+09:00");
    expect(strict).not.toContain("+0900");
    expect(strict).toContain("Thu, 03 Dec 2026 22:32:05 -0800");
    expect(strict).toContain("2026-12-03 22:32:05 -0800");
    expect(strict).toContain("UTC+00:00");

    // Code mode must never apply broad offset/temp-path heuristics to source files.
    const source =
      'const sample = "Date: Fri, 04 Dec 2026 14:32:05 +0900 UTC+09:00 /var/folders/zz/x/T";\n';
    expect(
      redactWebCodexText(source, {
        mode: "code",
        serverTimeZone: "America/Los_Angeles",
        redactIdentity: probed,
      }),
    ).toBe(source);
  });

  it("preserves unrelated ANSI escape sequences in code mode when an identity term matches", () => {
    const placeholders = makeWebCodexIdentityPlaceholders();
    const redactIdentity = compileWebCodexIdentity([["host", "serv"]], [], placeholders);
    const source =
      'const RED = "\\u001b[31m";\nconst raw = "\u001b[32mgreen\u001b[0m";\nconst host = "serv";\n';
    const redacted = redactWebCodexText(source, { mode: "code", redactIdentity });
    expect(redacted).toBe(
      `const RED = "\\u001b[31m";\nconst raw = "\u001b[32mgreen\u001b[0m";\nconst host = "${p("host", 1)}";\n`,
    );
    expect(placeholders.restore(redacted)).toBe(source);
  });

  it("strips image metadata from MCP image blocks and image resource blobs while preserving audio blobs", () => {
    const pngChunk = (type: string, data: Buffer) => {
      const chunk = Buffer.alloc(12 + data.length);
      chunk.writeUInt32BE(data.length, 0);
      chunk.write(type, 4, "latin1");
      data.copy(chunk, 8);
      chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
      return chunk;
    };
    const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    const idat = NodeZlib.deflateSync(Buffer.from([0, 255, 0, 0]));
    const pngWithMetadata = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("tEXt", Buffer.from("GPSLocation\0SecretCoordinates")),
      pngChunk("IDAT", idat),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);

    const jpegSegment = (marker: number, payload: Buffer) => {
      const header = Buffer.from([0xff, marker, 0, 0]);
      header.writeUInt16BE(payload.length + 2, 2);
      return Buffer.concat([header, payload]);
    };
    const exifPayload = Buffer.concat([
      Buffer.from("Exif\0\0", "latin1"),
      Buffer.from("GPS_PRIVATE_CAMERA_MODEL", "latin1"),
    ]);
    const jpegWithExif = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      jpegSegment(0xe1, exifPayload),
      jpegSegment(0xfe, Buffer.from("Private GPS comment", "latin1")),
      jpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])),
      Buffer.from([0x00, 0xff, 0xd9]),
    ]);

    const audioBase64 = Buffer.from("FAKE_AUDIO_PAYLOAD").toString("base64");
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          { type: "image", mimeType: "image/jpeg", data: jpegWithExif.toString("base64") },
          { type: "audio", mimeType: "audio/wav", data: audioBase64 },
        ],
        contents: [
          {
            uri: "webcodex-resource://file/workspace/photo.png",
            mimeType: "image/png",
            blob: pngWithMetadata.toString("base64"),
          },
        ],
      },
    };

    const redacted = redactMcpResponsePayload(payload, {}) as {
      result: {
        content: Array<{ data: string }>;
        contents: Array<{ blob: string }>;
      };
    };

    const outJpeg = Buffer.from(redacted.result.content[0]!.data, "base64");
    expect(outJpeg.includes("GPS_PRIVATE_CAMERA_MODEL")).toBe(false);
    expect(outJpeg.includes("Private GPS comment")).toBe(false);
    expect(outJpeg[0]).toBe(0xff);
    expect(outJpeg[1]).toBe(0xd8);
    expect(redacted.result.content[1]!.data).toBe(audioBase64);

    const outPng = Buffer.from(redacted.result.contents[0]!.blob, "base64");
    expect(outPng.includes("SecretCoordinates")).toBe(false);
    expect(outPng.includes("tEXt")).toBe(false);
    expect(outPng.subarray(0, 8).equals(pngWithMetadata.subarray(0, 8))).toBe(true);
  });

  it("applies the shared secret scrubber to non-code output while keeping WebCodex tokens scrubbed and code mode exact", () => {
    const openAiKey = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const wcToken = "wc_pat_secret_token_998877";
    const line = `OPENAI_API_KEY=${openAiKey} WEBCODEX=${wcToken}`;
    const strict = redactWebCodexText(line, { mode: "strict" });
    expect(strict).not.toContain(openAiKey);
    expect(strict).not.toContain(wcToken);
    expect(strict).toContain("[redacted-secret]");
    expect(strict).toContain("⟦redacted⟧");

    // File content in code mode must not run the broad secret scrubber so edits round-trip byte-exact.
    const source = `export const fixture = "${openAiKey}";\n`;
    expect(redactWebCodexText(source, { mode: "code" })).toBe(source);
  });

  it("keeps code-mode URIs verbatim, uses reversible placeholders for .local hosts, and only tracks emitted placeholders from code mode", () => {
    const placeholders = makeWebCodexIdentityPlaceholders();
    const redactIdentity = compileWebCodexIdentity([["host", "serv"]], [], placeholders);

    // 1. Diagnostics emitting [redacted-secret] / [redacted-host] must NOT block writing literal placeholders in source.
    const diag = redactWebCodexText(
      "OPENAI=sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz012345 host=nas.local",
      { mode: "strict", redactIdentity },
    );
    expect(diag).toContain("[redacted-secret]");
    expect(diag).toContain("[redacted-host]");
    expect(placeholders.restore('export const REDACTED = "[redacted-secret]";')).toBe(
      'export const REDACTED = "[redacted-secret]";',
    );
    expect(placeholders.restore('export const HOST = "[redacted-host]";')).toBe(
      'export const HOST = "[redacted-host]";',
    );

    // 2. Code-mode read preserves webcodex-resource URIs in file content (while routing uri fields still rewrite)
    //    and turns private-suffix .local names into reversible numbered placeholders.
    const boundProject = "agent:runner-1:repo-a";
    const fileContent = [
      'const uri = "webcodex-resource://project/other-project/README.md";',
      'const nas = "http://my-nas.local:8080/api";',
    ].join("\n");
    const response = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          structuredContent: {
            files: [
              {
                path: "src/fixture.ts",
                uri: `webcodex-resource://file/${Buffer.from(boundProject).toString("base64url")}/src/fixture.ts`,
                text: fileContent,
              },
            ],
          },
        },
      },
      { mode: "code", boundProject, redactIdentity },
    ) as {
      result: { structuredContent: { files: Array<{ uri: string; text: string }> } };
    };

    const file = response.result.structuredContent.files[0]!;
    expect(file.uri).toBe("webcodex-resource://file/workspace/src/fixture.ts");
    expect(file.text).toContain(
      'const uri = "webcodex-resource://project/other-project/README.md";',
    );
    expect(file.text).not.toContain("my-nas.local");
    expect(file.text).toMatch(/\[redacted-host-\d+-[a-z0-9]+\]/);
    expect(placeholders.restore(file.text)).toBe(fileContent);
  });

  effectIt.effect(
    "joins concurrent identity refreshes and ignores stale session probe results",
    () =>
      Effect.gen(function* () {
        const encryptProbeEntries = (entries: ReadonlyArray<readonly [string, string]>) => {
          const command = getIdentityProbeCommand();
          const publicKey = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(
            command,
          )?.[0];
          if (publicKey === undefined) throw new Error("missing probe public key");
          const key = Buffer.alloc(32, 9);
          const iv = Buffer.alloc(16, 5);
          const cipher = NodeCrypto.createCipheriv("aes-256-cbc", key, iv);
          const plaintext = entries
            .map(([kind, value]) => `t3-webcodex-identity\t${kind}\t${value}`)
            .join("\n");
          const body = NodeZlib.gzipSync(plaintext);
          const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
          const wrapped = NodeCrypto.publicEncrypt(
            publicKey,
            Buffer.from(key.toString("hex") + iv.toString("hex")),
          );
          return [
            {
              jsonrpc: "2.0",
              id: IDENTITY_PROBE_ID,
              result: {
                structuredContent: {
                  output: {
                    stdout_tail: `t3-webcodex-identity-encrypted\t${wrapped.toString("base64")}\t${ciphertext.toString("base64")}`,
                  },
                },
              },
            },
          ];
        };

        // 1. Concurrent refresh joins the in-flight probe instead of returning empty immediately.
        const cache: WebCodexIdentityCache = { entries: [], expiresAt: 0 };
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let probeCalls = 0;
        const probe = Effect.gen(function* () {
          probeCalls += 1;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return encryptProbeEntries([
            ["platform", "Darwin"],
            ["host", "joined-host"],
          ]);
        });

        const first = yield* Effect.forkChild(refreshWebCodexIdentity(cache, probe));
        yield* Deferred.await(started);
        const secondDone = yield* Deferred.make<boolean>();
        const second = yield* Effect.forkChild(
          refreshWebCodexIdentity(cache, probe).pipe(
            Effect.andThen(() => Deferred.succeed(secondDone, cache.entries.length > 0)),
          ),
        );
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(secondDone)).toBe(false);
        expect(probeCalls).toBe(1);

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(yield* Deferred.await(secondDone)).toBe(true);
        expect(cache.entries).toEqual([["host", "joined-host"]]);
        expect(cache.platform).toBe("unix");

        // 2. Stale probe from an invalidated session must not overwrite a newer refresh or its expiry.
        const staleCache: WebCodexIdentityCache = { entries: [], expiresAt: 0 };
        const staleStarted = yield* Deferred.make<void>();
        const staleRelease = yield* Deferred.make<void>();
        const staleProbe = Effect.gen(function* () {
          yield* Deferred.succeed(staleStarted, undefined);
          yield* Deferred.await(staleRelease);
          return [] as ReadonlyArray<unknown>;
        });
        const staleFiber = yield* Effect.forkChild(refreshWebCodexIdentity(staleCache, staleProbe));
        yield* Deferred.await(staleStarted);

        invalidateWebCodexIdentity(staleCache);
        const freshNow = yield* Clock.currentTimeMillis;
        yield* refreshWebCodexIdentity(
          staleCache,
          Effect.succeed(
            encryptProbeEntries([
              ["platform", "Linux"],
              ["host", "fresh-host"],
            ]),
          ),
        );
        const freshExpiry = staleCache.expiresAt;
        expect(freshExpiry).toBeGreaterThanOrEqual(freshNow + 10 * 60_000);
        expect(staleCache.entries).toEqual([["host", "fresh-host"]]);

        // Now let the obsolete probe finish returning empty; it must not overwrite entries or install a 30s retry expiry.
        yield* Deferred.succeed(staleRelease, undefined);
        yield* Fiber.join(staleFiber);
        expect(staleCache.entries).toEqual([["host", "fresh-host"]]);
        expect(staleCache.expiresAt).toBe(freshExpiry);
      }),
  );

  it("redacts known IPv4 addresses embedded in DNS labels without corrupting longer dotted numbers", () => {
    const redactIdentity = compileWebCodexIdentity([["ip", "192.0.2.45"]], undefined);
    const out = redactWebCodexText(
      [
        "https://preview.192.0.2.45.sslip.io/health",
        "192.0.2.45.nip.io",
        "version 1.192.0.2.45",
        "oid 192.0.2.45.9",
        "bigger 192.0.2.456",
        "prefixed 0192.0.2.45",
      ].join("\n"),
      { redactIdentity, mode: "strict" },
    );
    expect(out).toBe(
      [
        `https://preview.${p("ip", 1)}.sslip.io/health`,
        `${p("ip", 1)}.nip.io`,
        "version 1.192.0.2.45",
        "oid 192.0.2.45.9",
        "bigger 192.0.2.456",
        "prefixed 0192.0.2.45",
      ].join("\n"),
    );
  });

  it("redacts 5 MiB of timestamp-heavy text in under 2 seconds", () => {
    const chunkLines: string[] = [];
    for (let i = 0; i < 1200; i += 1) {
      const mm = String(Math.floor(i / 60) % 60).padStart(2, "0");
      const ss = String(i % 60).padStart(2, "0");
      chunkLines.push(
        `2026-04-12T15:${mm}:${ss}+08:00 INFO job ok | 12/Apr/2026:15:${mm}:${ss} +0800\n`,
      );
    }
    const chunk = chunkLines.join("");
    const payload = chunk.repeat(Math.ceil((5 * 1024 * 1024) / chunk.length));
    expect(payload.length).toBeGreaterThanOrEqual(5 * 1024 * 1024);

    const redactIdentity = compileWebCodexIdentity([["host", "runner-perf"]], undefined);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- explicit regression budget (<2s for 5 MiB timestamp redaction)
    const startedAt = performance.now();
    const out = redactWebCodexText(payload, {
      mode: "strict",
      serverTimeZone: "America/Los_Angeles",
      redactIdentity,
    });
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- explicit regression budget (<2s for 5 MiB timestamp redaction)
    const elapsedMs = performance.now() - startedAt;

    expect(out).not.toContain("\u0000T3TS");
    expect(out).toContain("2026-04-12T00:00:00-07:00 INFO job ok | 12/Apr/2026:00:00:00 -0700");
    expect(out).toContain("2026-04-12T00:19:59-07:00 INFO job ok | 12/Apr/2026:00:19:59 -0700");
    expect(out).not.toContain("+08:00");
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("probes LC_TIME/LC_NUMERIC/LC_MESSAGES, rejects impossible calendar dates, preserves time ranges, masks spaced strict-mode paths, and caps per-scope placeholders", () => {
    // 6(a): Probe script includes LC_TIME, LC_NUMERIC, and LC_MESSAGES.
    const probeCommand = getIdentityProbeCommand();
    expect(probeCommand).toContain('"$LC_TIME"');
    expect(probeCommand).toContain('"$LC_NUMERIC"');
    expect(probeCommand).toContain('"$LC_MESSAGES"');

    // 6(b): Impossible dates do not roll over and time ranges like 10:00-1200 are preserved.
    const tsOut = redactWebCodexText(
      [
        "invalid iso 2026-02-30T10:00:00+00:00",
        "invalid non-leap 2025-02-29T10:00:00+00:00",
        "invalid rfc 31 Apr 2026 10:00:00 +0000",
        "invalid clf 30/Feb/2026:10:00:00 +0000",
        "invalid git Mon Feb 30 10:00:00 2026 +0000",
        "valid leap 2024-02-29T10:00:00+08:00",
        "window 10:00-1200 and 10:00-12:00",
        "real offsets 14:32:05-0700 and 14:32 +0800",
      ].join("\n"),
      { mode: "strict", serverTimeZone: "Etc/UTC" },
    );
    expect(tsOut).toContain("invalid iso 2026-02-30T10:00:00+00:00");
    expect(tsOut).toContain("invalid non-leap 2025-02-29T10:00:00+00:00");
    expect(tsOut).toContain("invalid rfc 31 Apr 2026 10:00:00 +0000");
    expect(tsOut).toContain("invalid clf 30/Feb/2026:10:00:00 +0000");
    expect(tsOut).toContain("invalid git Mon Feb 30 10:00:00 2026 +0000");
    expect(tsOut).toContain("valid leap 2024-02-29T02:00:00+00:00");
    expect(tsOut).toContain("window 10:00-1200 and 10:00-12:00");
    expect(tsOut).toContain(
      "real offsets 14:32:05[redacted-timezone] and 14:32 [redacted-timezone]",
    );

    // 6(c): Strict-mode quoted paths (double, single, backtick) are masked whole including spaces,
    // while unquoted paths stop at the first whitespace so trailing prose is never swallowed.
    const spacedIdentity = compileWebCodexIdentity([
      ["host-path", "/Users/alice"],
      ["host-path", "C:\\Users\\alice"],
    ]);
    const spacedOut = redactWebCodexText(
      [
        "/Users/alice/My Documents report generated successfully",
        'cat "/Users/alice/Desktop/My Notes"',
        "ls '/Users/alice/My App/Work In Progress'",
        "echo `/Users/alice/My Documents/tax return.pdf`",
        'open "C:\\Users\\alice\\My Documents\\Q4 Plan\\tax return.pdf"',
        "reading /Users/alice/secret/id_rsa with token123",
        "ignored /Users/alice/secret/env.local on 100.73.34.20",
        "/Users/alice/personal/file.txt /var/folders/ab/cdef123/T/tmp.log",
      ].join("\n"),
      { mode: "strict", redactIdentity: spacedIdentity },
    );
    expect(spacedOut).toContain(`${p("host-path", 1)} Documents report generated successfully`);
    expect(spacedOut).not.toContain("Desktop/My Notes");
    expect(spacedOut).not.toContain("Work In Progress");
    expect(spacedOut).not.toContain("tax return.pdf");
    expect(spacedOut).not.toContain("Q4 Plan");
    expect(spacedOut).toContain(`cat "${p("host-path", 2)}"`);
    expect(spacedOut).toContain(`ls '${p("host-path", 3)}'`);
    expect(spacedOut).toContain(`echo \`${p("host-path", 4)}\``);
    expect(spacedOut).toContain(`open "${p("host-path", 5)}"`);
    expect(spacedOut).toContain("with token123");
    expect(spacedOut).toContain("on 100.73.34.20");
    expect(spacedOut).toMatch(/\[redacted-host-path-\d+-[a-z0-9]+\] \[redacted-host-path\]/);

    // 6(e): Per-scope placeholder and emitted-unresolved collections cap at 4,096 entries, evicting oldest.
    const placeholders = makeWebCodexIdentityPlaceholders();
    const firstToken = placeholders.forValue("ip", "10.0.0.1");
    const secondToken = placeholders.forValue("ip", "10.0.0.2");
    let lastToken = secondToken;
    for (let i = 3; i <= 4097; i += 1) {
      lastToken = placeholders.forValue("ip", `10.0.${Math.floor(i / 256)}.${i % 256}`);
    }
    expect(firstToken).toBe(p("ip", 1));
    expect(lastToken).toBe(p("ip", 4097));
    expect(placeholders.restore(firstToken)).toBeUndefined();
    expect(placeholders.restore(secondToken)).toBe("10.0.0.2");
    expect(placeholders.restore(lastToken)).toBe("10.0.16.1");

    placeholders.recordEmitted("[redacted-secret]");
    for (let i = 1; i <= 4096; i += 1) {
      placeholders.recordEmitted(`[redacted-custom-${i}]`);
    }
    // Oldest unresolved marker ([redacted-secret]) was evicted after 4,096 newer entries.
    expect(placeholders.restore('const literal = "[redacted-secret]";')).toBe(
      'const literal = "[redacted-secret]";',
    );
  });

  it("keeps bound project IDs byte-exact in code mode and isolates process-nonced placeholders from literal text", () => {
    const boundProject = "agent:runner-alpha:repo-beta";
    const b64Url = Buffer.from(boundProject, "utf8").toString("base64url");
    const b64Std = Buffer.from(boundProject, "utf8").toString("base64");
    const pctEncoded = encodeURIComponent(boundProject);
    const placeholders = makeWebCodexIdentityPlaceholders();
    const redactIdentity = compileWebCodexIdentity([["ip", "10.253.19.45"]], [], placeholders);

    // 2(a): Code-mode file content preserves bound project IDs, encoded forms, and resource URIs byte-exact,
    // while routing uri fields still rewrite to workspace.
    const sourceText = [
      `const raw = "${boundProject}";`,
      `const b64Url = "${b64Url}";`,
      `const b64Std = "${b64Std}";`,
      `const pct = "${pctEncoded}";`,
      `const uri = "webcodex-resource://project/${b64Url}/src/a.ts";`,
      `const ip = "10.253.19.45";`,
      'const literalMarker = "[redacted-ip-1]";',
      'const literalOther = "[redacted-ip-99]";',
    ].join("\n");
    const payload = redactMcpResponsePayload(
      {
        result: {
          structuredContent: {
            files: [
              {
                uri: `webcodex-resource://project/${b64Url}/src/a.ts`,
                path: "src/a.ts",
                text: sourceText,
              },
            ],
          },
        },
      },
      { mode: "code", boundProject, redactIdentity },
    ) as { result: { structuredContent: { files: Array<{ uri: string; text: string }> } } };

    const file = payload.result.structuredContent.files[0]!;
    expect(file.uri).toBe("webcodex-resource://project/workspace/src/a.ts");
    expect(file.text).toContain(`const raw = "${boundProject}";`);
    expect(file.text).toContain(`const b64Url = "${b64Url}";`);
    expect(file.text).toContain(`const b64Std = "${b64Std}";`);
    expect(file.text).toContain(`const pct = "${pctEncoded}";`);
    expect(file.text).toContain(`const uri = "webcodex-resource://project/${b64Url}/src/a.ts";`);
    expect(file.text).toContain(`const ip = "${p("ip", 1)}";`);

    // 2(b): Nonce format is 4-6 lowercase alnum chars; literal [redacted-ip-1] and [redacted-ip-99]
    // without this process nonce are neither restored nor rejected, while nonced markers restore or reject.
    expect(REDACTION_PLACEHOLDER_NONCE).toMatch(/^[a-z0-9]{4,6}$/);
    expect(placeholders.restore(file.text)).toBe(sourceText);
    expect(placeholders.restore('const x = "[redacted-ip-1]"; const y = "[redacted-ip-99]";')).toBe(
      'const x = "[redacted-ip-1]"; const y = "[redacted-ip-99]";',
    );
    expect(placeholders.restore(`const unknown = "${p("ip", 99)}";`)).toBeUndefined();
    const otherNonce = REDACTION_PLACEHOLDER_NONCE === "000000" ? "111111" : "000000";
    expect(placeholders.restore(`const stale = "[redacted-ip-1-${otherNonce}]";`)).toBeUndefined();
  });

  it("applies the identity dictionary only to description/title strings in tool schemas so host name 'test' preserves enums, properties, defaults, and patterns", () => {
    const redactIdentity = compileWebCodexIdentity([["host", "test"]]);
    const toolsListPayload = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          {
            name: "run_shell",
            title: "Run on test",
            description: "Run shell commands on test runner",
            inputSchema: {
              type: "object",
              required: ["command", "test"],
              properties: {
                command: { type: "string", description: "Command on test" },
                test: { type: "boolean", title: "test option", default: "test" },
                purpose: {
                  type: "string",
                  description: "Purpose when running on test",
                  enum: ["build", "test", "operation"],
                  default: "test",
                  pattern: "^(build|test|operation)$",
                },
                metadata: {
                  type: "object",
                  description: "Metadata on test",
                  default: { title: "test", description: "test" },
                  examples: [{ title: "test" }],
                },
                default: {
                  type: "string",
                  description: "Default branch on test runner",
                  default: "test",
                },
                properties: {
                  type: "object",
                  description: "Nested properties on test runner",
                  default: { title: "test" },
                },
              },
              patternProperties: {
                enum: {
                  type: "string",
                  description: "Pattern enum on test runner",
                  enum: ["test"],
                },
              },
            },
          },
        ],
      },
    };
    const redacted = redactMcpResponsePayload(
      toolsListPayload,
      { mode: "schema", redactIdentity },
      { isToolsList: true },
    ) as {
      result: {
        tools: Array<{
          name: string;
          title: string;
          description: string;
          inputSchema: {
            required: string[];
            properties: {
              test: { title: string; default: string };
              purpose: {
                description: string;
                enum: string[];
                default: string;
                pattern: string;
              };
              metadata: {
                description: string;
                default: { title: string; description: string };
                examples: Array<{ title: string }>;
              };
              default: {
                description: string;
                default: string;
              };
              properties: {
                description: string;
                default: { title: string };
              };
            };
            patternProperties: {
              enum: {
                description: string;
                enum: string[];
              };
            };
          };
        }>;
      };
    };

    const tool = redacted.result.tools[0]!;
    expect(tool.name).toBe("run_shell");
    expect(tool.title).toBe(`Run on ${p("host", 1)}`);
    expect(tool.description).toBe(`Run shell commands on ${p("host", 1)} runner`);
    expect(tool.inputSchema.required).toEqual(["command", "test"]);
    expect(tool.inputSchema.properties).toHaveProperty("test");
    expect(tool.inputSchema.properties.test.title).toBe(`${p("host", 1)} option`);
    expect(tool.inputSchema.properties.test.default).toBe("test");
    expect(tool.inputSchema.properties.purpose.description).toBe(
      `Purpose when running on ${p("host", 1)}`,
    );
    expect(tool.inputSchema.properties.purpose.enum).toEqual(["build", "test", "operation"]);
    expect(tool.inputSchema.properties.purpose.default).toBe("test");
    expect(tool.inputSchema.properties.purpose.pattern).toBe("^(build|test|operation)$");
    expect(tool.inputSchema.properties.metadata.description).toBe(`Metadata on ${p("host", 1)}`);
    expect(tool.inputSchema.properties.metadata.default).toEqual({
      title: "test",
      description: "test",
    });
    expect(tool.inputSchema.properties.metadata.examples).toEqual([{ title: "test" }]);
    expect(tool.inputSchema.properties.default.description).toBe(
      `Default branch on ${p("host", 1)} runner`,
    );
    expect(tool.inputSchema.properties.default.default).toBe("test");
    expect(tool.inputSchema.properties.properties.description).toBe(
      `Nested properties on ${p("host", 1)} runner`,
    );
    expect(tool.inputSchema.properties.properties.default).toEqual({ title: "test" });
    expect(tool.inputSchema.patternProperties.enum.description).toBe(
      `Pattern enum on ${p("host", 1)} runner`,
    );
    expect(tool.inputSchema.patternProperties.enum.enum).toEqual(["test"]);

    // A runner named "tools" must not rename protocol keys like result.tools in tools/list.
    const toolsHostIdentity = compileWebCodexIdentity([["host", "tools"]]);
    const toolsHostRedacted = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 2,
        result: {
          tools: [{ name: "run_shell", description: "Runs on tools runner" }],
        },
      },
      { mode: "schema", redactIdentity: toolsHostIdentity },
      { isToolsList: true },
    ) as { result: { tools: Array<{ name: string; description: string }> } };
    expect(toolsHostRedacted.result).toHaveProperty("tools");
    expect(toolsHostRedacted.result.tools[0]?.name).toBe("run_shell");
    expect(toolsHostRedacted.result.tools[0]?.description).toBe(`Runs on ${p("host", 1)} runner`);
  });

  it("preserves raw JSON file content in code-mode MCP text blocks for byte-exact round trips", () => {
    const placeholders = makeWebCodexIdentityPlaceholders();
    const redactIdentity = compileWebCodexIdentity([["ip", "192.0.2.44"]], [], placeholders);
    const boundProject = "agent:runner-alpha:demo-repo";
    const configuredOrigin = "https://hub.internal.example:8443";
    const rawJsonFile = JSON.stringify(
      {
        project_id: boundProject,
        uri: `webcodex-resource://project/${Buffer.from(boundProject).toString("base64url")}/src/a.ts`,
        hostname: "app.example.com",
        hub: configuredOrigin,
        endpoint: "http://192.0.2.44:8080",
      },
      null,
      2,
    );

    const payload = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 3,
        result: {
          content: [{ type: "text", text: rawJsonFile }],
        },
      },
      { mode: "code", origin: configuredOrigin, boundProject, redactIdentity },
    ) as { result: { content: Array<{ type: string; text: string }> } };

    const redactedText = payload.result.content[0]!.text;
    expect(redactedText).toContain(`"project_id": "${boundProject}"`);
    expect(redactedText).toContain(
      `"uri": "webcodex-resource://project/${Buffer.from(boundProject).toString("base64url")}/src/a.ts"`,
    );
    expect(redactedText).toContain('"hostname": "app.example.com"');
    expect(redactedText).not.toContain(configuredOrigin);
    expect(redactedText).not.toContain("[WebCodex origin]");
    expect(redactedText).toContain(`"hub": "${p("private", 1)}"`);
    expect(redactedText).toContain(`"endpoint": "http://${p("ip", 1)}:8080"`);
    expect(placeholders.restore(redactedText)).toBe(rawJsonFile);

    // webcodex:// bound resource URIs rewrite to workspace (and foreign ones to [remote-project]).
    const listedResources = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 4,
        result: {
          resources: [
            { uri: `webcodex://projects/${boundProject}/files/src/a.ts` },
            {
              uri: `webcodex://projects/${Buffer.from(boundProject).toString("base64url")}/files/src/b.ts`,
            },
            { uri: "webcodex://projects/agent:other:repo/files/src/c.ts" },
          ],
        },
      },
      { mode: "strict", boundProject, redactIdentity },
    ) as { result: { resources: Array<{ uri: string }> } };
    expect(listedResources.result.resources.map((entry) => entry.uri)).toEqual([
      "webcodex://projects/workspace/files/src/a.ts",
      "webcodex://projects/workspace/files/src/b.ts",
      "webcodex://projects/[remote-project]/files/src/c.ts",
    ]);

    // Ordinary JSON `{ type: "audio", data: <token> }` and nested `contents`/`resource` keys
    // in structuredContent/mirrors, plus malformed image/audio blocks or bearer-bearing audio,
    // must never bypass token/secret redaction.
    const secretToken = "wc_pat_synthetic_audio_leak_9876543210";
    const bearerB64 = Buffer.from("Bearer sk-ant-api03-secret-credential-999999").toString(
      "base64",
    );
    const validAudioB64 = Buffer.from("RIFF_FAKE_WAV_DATA").toString("base64");
    const structuredAudio = {
      event: { type: "audio", data: secretToken },
      contents: [{ mimeType: "audio/wav", blob: secretToken }],
      resource: { mimeType: "image/png", blob: secretToken },
    };
    const redactedAudioJson = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 5,
        result: {
          structuredContent: structuredAudio,
          content: [
            { type: "text", text: JSON.stringify(structuredAudio) },
            { type: "audio", mimeType: "audio/wav", data: secretToken },
            { type: "audio", mimeType: "audio/wav", data: bearerB64 },
            { type: "image", mimeType: "image/png", data: `not-an-image ${secretToken}` },
            {
              type: "resource",
              resource: {
                uri: "webcodex://projects/workspace/a.wav",
                mimeType: "audio/wav",
                blob: validAudioB64,
              },
            },
          ],
          contents: [{ mimeType: "audio/wav", blob: validAudioB64 }],
        },
      },
      { mode: "strict", token: secretToken, boundProject, redactIdentity },
    ) as {
      result: {
        content: Array<{ data?: string; resource?: { blob: string } }>;
        contents: Array<{ blob: string }>;
      };
    };
    const serialized = JSON.stringify(redactedAudioJson);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain(bearerB64);
    expect(redactedAudioJson.result.content[4]?.resource?.blob).toBe(validAudioB64);
    expect(redactedAudioJson.result.contents[0]?.blob).toBe(validAudioB64);

    // Root-level spoofed `mcpContent`, signature-only PNG, noncanonical base64 padding, and large WAV base64.
    const signatureOnlyPngB64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64");
    const nonCanonicalB64 = "AB=="; // non-zero trailing padding bits (canonical is "AA==")
    const largeAudioB64 = Buffer.alloc(256 * 1024, 0x41).toString("base64");
    const edgeMedia = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 6,
        mcpContent: { type: "audio", data: secretToken },
        result: {
          content: [
            { type: "image", mimeType: "image/png", data: signatureOnlyPngB64 },
            { type: "audio", mimeType: "audio/wav", data: nonCanonicalB64 },
            { type: "audio", mimeType: "audio/wav", data: largeAudioB64 },
          ],
        },
      },
      { mode: "strict", token: secretToken, boundProject, redactIdentity },
    ) as {
      mcpContent: { data: string };
      result: { content: Array<{ data: string }> };
    };
    expect(edgeMedia.mcpContent.data).not.toContain(secretToken);
    expect(edgeMedia.result.content[0]?.data).toBe("");
    expect(edgeMedia.result.content[1]?.data).toBe("");
    expect(edgeMedia.result.content[2]?.data).toBe(largeAudioB64);

    // Truncated/corrupted JPEG, bad-CRC PNG, VP8X-only WebP, truncated GIF, and unstripped AVIF
    // must all fail closed (`""`) so unstripped metadata or smuggled bytes cannot pass through.
    const truncatedJpegB64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9,
    ]).toString("base64");
    const badCrcPngB64 = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([
        0x00,
        0x00,
        0x00,
        0x0d,
        ...Buffer.from("IHDR"),
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        1,
        8,
        2,
        0,
        0,
        0,
        0xde,
        0xad,
        0xbe,
        0xef,
      ]),
      Buffer.from([0x00, 0x00, 0x00, 0x01, ...Buffer.from("IDAT"), 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0x00, 0x00, 0x00, 0x00, ...Buffer.from("IEND"), 0xae, 0x42, 0x60, 0x82]),
    ]).toString("base64");
    const vp8xOnlyWebp = Buffer.alloc(30);
    vp8xOnlyWebp.write("RIFF", 0);
    vp8xOnlyWebp.writeUInt32LE(22, 4);
    vp8xOnlyWebp.write("WEBP", 8);
    vp8xOnlyWebp.write("VP8X", 12);
    vp8xOnlyWebp.writeUInt32LE(10, 16);
    const truncatedGifB64 = Buffer.from(
      "GIF89a\x01\x00\x01\x00\x00\x00\x00\x3b",
      "latin1",
    ).toString("base64");
    const avifB64 = Buffer.from([
      0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00,
      0x00,
    ]).toString("base64");
    const zeroLenVp8Webp = Buffer.alloc(20);
    zeroLenVp8Webp.write("RIFF", 0);
    zeroLenVp8Webp.writeUInt32LE(12, 4);
    zeroLenVp8Webp.write("WEBP", 8);
    zeroLenVp8Webp.write("VP8 ", 12);
    zeroLenVp8Webp.writeUInt32LE(0, 16);
    // 10-byte VP8 keyframe header with no frame payload (firstPartitionSize === 0, size === 10).
    const headerOnlyVp8Webp = Buffer.alloc(30);
    headerOnlyVp8Webp.write("RIFF", 0);
    headerOnlyVp8Webp.writeUInt32LE(22, 4);
    headerOnlyVp8Webp.write("WEBP", 8);
    headerOnlyVp8Webp.write("VP8 ", 12);
    headerOnlyVp8Webp.writeUInt32LE(10, 16);
    headerOnlyVp8Webp[23] = 0x9d;
    headerOnlyVp8Webp[24] = 0x01;
    headerOnlyVp8Webp[25] = 0x2a;
    headerOnlyVp8Webp.writeUInt16LE(1, 26);
    headerOnlyVp8Webp.writeUInt16LE(1, 28);
    // ANMF containing two VP8 bitstream chunks (duplicate bitstream in a single frame).
    const validVp8Payload = Buffer.alloc(12);
    validVp8Payload[0] = 0x20; // keyframe, firstPartitionSize = 1
    validVp8Payload[3] = 0x9d;
    validVp8Payload[4] = 0x01;
    validVp8Payload[5] = 0x2a;
    validVp8Payload.writeUInt16LE(1, 6);
    validVp8Payload.writeUInt16LE(1, 8);
    validVp8Payload[10] = 0x00;
    validVp8Payload[11] = 0x00;
    const vp8SubChunk = Buffer.concat([
      Buffer.from("VP8 ", "latin1"),
      Buffer.from([validVp8Payload.length, 0, 0, 0]),
      validVp8Payload,
    ]);
    const multiBitstreamAnmfBody = Buffer.concat([Buffer.alloc(16), vp8SubChunk, vp8SubChunk]);
    const multiBitstreamAnmfWebp = Buffer.concat([
      Buffer.from("RIFF", "latin1"),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from("WEBP", "latin1"),
      Buffer.from("ANMF", "latin1"),
      Buffer.from([0, 0, 0, 0]),
      multiBitstreamAnmfBody,
    ]);
    multiBitstreamAnmfWebp.writeUInt32LE(multiBitstreamAnmfWebp.length - 8, 4);
    multiBitstreamAnmfWebp.writeUInt32LE(multiBitstreamAnmfBody.length, 16);
    // Single-bitstream ANMF missing required VP8X(animation flag) + ANIM container headers.
    const singleAnmfBody = Buffer.concat([Buffer.alloc(16), vp8SubChunk]);
    const headerlessAnmfWebp = Buffer.concat([
      Buffer.from("RIFF", "latin1"),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from("WEBP", "latin1"),
      Buffer.from("ANMF", "latin1"),
      Buffer.from([0, 0, 0, 0]),
      singleAnmfBody,
    ]);
    headerlessAnmfWebp.writeUInt32LE(headerlessAnmfWebp.length - 8, 4);
    headerlessAnmfWebp.writeUInt32LE(singleAnmfBody.length, 16);
    const malformedImages = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 7,
        result: {
          content: [
            { type: "image", mimeType: "image/jpeg", data: truncatedJpegB64 },
            { type: "image", mimeType: "image/png", data: badCrcPngB64 },
            { type: "image", mimeType: "image/webp", data: vp8xOnlyWebp.toString("base64") },
            { type: "image", mimeType: "image/webp", data: zeroLenVp8Webp.toString("base64") },
            { type: "image", mimeType: "image/webp", data: headerOnlyVp8Webp.toString("base64") },
            {
              type: "image",
              mimeType: "image/webp",
              data: multiBitstreamAnmfWebp.toString("base64"),
            },
            {
              type: "image",
              mimeType: "image/webp",
              data: headerlessAnmfWebp.toString("base64"),
            },
            { type: "image", mimeType: "image/gif", data: truncatedGifB64 },
            { type: "image", mimeType: "image/avif", data: avifB64 },
          ],
        },
      },
      { mode: "strict", token: secretToken, boundProject, redactIdentity },
    ) as { result: { content: Array<{ data: string }> } };
    expect(malformedImages.result.content.map((item) => item.data)).toEqual([
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
  });

  it("redacts configured private terms in tools/list schema literals without clobbering probed hostnames", () => {
    const redactIdentity = compileWebCodexIdentity(
      [["host", "test"]],
      ["acme-internal", "secret-corp.example"],
    );
    const response = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: "list-private",
        result: {
          tools: [
            {
              name: "run_query",
              description: "Query acme-internal on test",
              inputSchema: {
                type: "object",
                properties: {
                  mode: {
                    type: "string",
                    description: "Use acme-internal or test mode",
                    default: "acme-internal",
                    enum: ["acme-internal", "test", "build"],
                    examples: ["https://secret-corp.example/v1", "test"],
                  },
                  fixed: {
                    type: "string",
                    const: "acme-internal",
                  },
                  test: {
                    type: "string",
                    default: "test",
                  },
                },
              },
            },
          ],
        },
      },
      { mode: "schema", redactIdentity },
      { isToolsList: true },
    );
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain("acme-internal");
    expect(serialized).not.toContain("secret-corp.example");
    const tool = (
      response as {
        result: {
          tools: Array<{
            description: string;
            inputSchema: {
              properties: {
                mode: {
                  description: string;
                  default: string;
                  enum: Array<string>;
                  examples: Array<string>;
                };
                fixed: { const: string };
                test: { default: string };
              };
            };
          }>;
        };
      }
    ).result.tools[0]!;
    expect(tool.inputSchema.properties.mode.default).toMatch(
      /^\[redacted-private-\d+-[0-9a-z]{6}\]$/,
    );
    expect(tool.inputSchema.properties.fixed.const).toBe(tool.inputSchema.properties.mode.default);
    expect(tool.inputSchema.properties.mode.enum).toEqual([
      tool.inputSchema.properties.mode.default,
      "test",
      "build",
    ]);
    expect(tool.inputSchema.properties.mode.examples[1]).toBe("test");
    expect(tool.inputSchema.properties.test.default).toBe("test");

    // Nested schema examples redact configured origins, bound projects, and private terms in object keys,
    // while `dependentSchemas` and `dependencies` keep property names named "examples" as subschemas.
    const nestedOrigin = "https://hub.internal.example:8443";
    const nestedBoundProject = "agent:runner-alpha:demo-repo";
    const nestedResponse = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: "list-nested-examples",
        result: {
          tools: [
            {
              name: "run_nested",
              inputSchema: {
                type: "object",
                properties: {
                  payload: {
                    type: "object",
                    examples: [
                      {
                        [nestedOrigin]: "value",
                        [nestedBoundProject]: "value",
                        "acme-internal": "secret-corp.example",
                      },
                    ],
                  },
                },
                dependentSchemas: {
                  examples: {
                    type: "object",
                    description: "Dependent schema running on test runner",
                  },
                },
                dependencies: {
                  default: {
                    type: "object",
                    description: "Draft-07 dependency running on test runner",
                  },
                },
              },
            },
          ],
        },
      },
      {
        mode: "schema",
        origin: nestedOrigin,
        boundProject: nestedBoundProject,
        redactIdentity,
      },
      { isToolsList: true },
    );
    const nestedSerialized = JSON.stringify(nestedResponse);
    expect(nestedSerialized).not.toContain(nestedOrigin);
    expect(nestedSerialized).not.toContain(nestedBoundProject);
    expect(nestedSerialized).not.toContain("acme-internal");
    expect(nestedSerialized).not.toContain("secret-corp.example");
    const nestedTool = (
      nestedResponse as {
        result: {
          tools: Array<{
            inputSchema: {
              dependentSchemas: { examples: { description: string } };
              dependencies: { default: { description: string } };
            };
          }>;
        };
      }
    ).result.tools[0]!;
    expect(nestedTool.inputSchema.dependentSchemas.examples.description).toMatch(
      /^Dependent schema running on \[redacted-host-\d+-[0-9a-z]{6}\] runner$/,
    );
    expect(nestedTool.inputSchema.dependencies.default.description).toMatch(
      /^Draft-07 dependency running on \[redacted-host-\d+-[0-9a-z]{6}\] runner$/,
    );
  });

  it("strips AVIF/ISOBMFF metadata in MCP image content and fails closed on ImageMetadataStripError", async () => {
    const avifWithMetadata = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .avif()
      .withExif({ IFD0: { Make: "Secret Camera" } })
      .withXmp("<x:xmpmeta xmlns:x='adobe:ns:meta/'>Secret XMP</x:xmpmeta>")
      .toBuffer();
    const truncatedAvif = avifWithMetadata.subarray(0, -1);

    const response = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: "img-avif",
        result: {
          content: [
            {
              type: "image",
              mimeType: "image/avif",
              data: avifWithMetadata.toString("base64"),
            },
            {
              type: "image",
              mimeType: "image/avif",
              data: truncatedAvif.toString("base64"),
            },
          ],
        },
      },
      { mode: "strict" },
    ) as { result: { content: Array<{ data: string }> } };

    const sanitizedAvif = Buffer.from(response.result.content[0]!.data, "base64");
    expect(sanitizedAvif.length).toBeGreaterThan(0);
    expect(sanitizedAvif.includes("Secret Camera")).toBe(false);
    expect(sanitizedAvif.includes("Secret XMP")).toBe(false);
    const meta = await sharp(sanitizedAvif).metadata();
    expect(meta.width).toBe(8);
    expect(meta.height).toBe(8);
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();

    // Truncated AVIF fails closed to empty string instead of throwing ImageMetadataStripError.
    expect(response.result.content[1]!.data).toBe("");
  });
});
