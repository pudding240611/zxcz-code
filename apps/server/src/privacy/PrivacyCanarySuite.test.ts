// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { PDFDocument } from "@cantoo/pdf-lib";
import {
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  mergeProviderInstanceEnvironment,
  scrubProviderHostEnvironment,
  withProviderPrivacyDefaults,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Fflate from "fflate";
import sharp from "sharp";
import * as Undici from "undici";
import * as Yauzl from "yauzl";

import { neutralizeAttachmentFilename } from "../assets/attachmentPrivacy.ts";
import { stripDocumentMetadata } from "../assets/documentMetadata.ts";
import { stripImageMetadata } from "../assets/imageMetadata.ts";
import { stripMediaMetadata } from "../assets/mediaMetadata.ts";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "../mcp/toolkits/environment/handlers.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import * as CrossProjectMemory from "../memory/CrossProjectMemory.ts";
import { CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  isBlockedTransitionalOrHostIp,
  makeControlledFetch,
  makeHttp1Dispatcher,
} from "../outboundHttp.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  assertProjectProviderAccess,
  evaluateProjectProviderAccess,
} from "../policy/ProjectAccessPolicy.ts";
import {
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { makeClaudeTextGeneration } from "../textGeneration/ClaudeTextGeneration.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import type { RemoteBinding } from "../workspace/RemoteBinding.ts";
import {
  connectWorkspace,
  createMcpHttpClient,
  pinRemoteToolCatalog,
  sanitizeUntrustedMcpText,
  verifyPinnedToolCatalog,
  workspacePolicy,
} from "../workspace/RemotePolicy.ts";
import { assertUnambiguousJson, parseWorkspaceJson } from "../workspace/RemoteRevision.ts";

// Synthetic canary constants only (RFC 5737 / RFC 2606 placeholders; never real hosts or secrets).
const CANARY_HOST = "canary-host.internal.test";
const CANARY_CORP = "canary-corp.invalid";
const CANARY_IPV4 = "198.51.100.42";
const CANARY_GPS = { GPSLatitudeRef: "N", GPSLatitude: "37/1 25/1 0/1" } as const;

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const sourceRgbImage = () =>
  sharp(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 255, 255, 0]), {
    raw: { width: 3, height: 2, channels: 3 },
  });

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

function isoBox(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}

function buildIncrementalPdfWithGhostObject(): Uint8Array {
  const parts: Array<string> = ["%PDF-1.7\n"];
  const offsets: Array<number> = [];

  const pushObj = (body: string) => {
    offsets.push(Buffer.byteLength(parts.join(""), "latin1"));
    parts.push(body);
  };

  pushObj("1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Metadata 5 0 R >>\nendobj\n");
  pushObj("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
  pushObj("3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n");
  const pageStream = "BT /F1 12 Tf 72 720 Td (Visible canary body) Tj ET";
  pushObj(
    `4 0 obj\n<< /Length ${Buffer.byteLength(pageStream, "latin1")} >>\nstream\n${pageStream}\nendstream\nendobj\n`,
  );
  const xmp =
    '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    `<dc:creator><rdf:Seq><rdf:li>CANARY_PDF_XMP_AUTHOR_${CANARY_HOST}</rdf:li></rdf:Seq></dc:creator>` +
    "</rdf:Description></rdf:RDF></x:xmpmeta>" +
    '<?xpacket end="w"?>';
  pushObj(
    `5 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${Buffer.byteLength(xmp, "latin1")} >>\nstream\n${xmp}\nendstream\nendobj\n`,
  );
  pushObj(
    `6 0 obj\n<< /Author (CANARY_PDF_INFO_AUTHOR) /Creator (${CANARY_CORP}) /Title (CANARY_PDF_TITLE) >>\nendobj\n`,
  );
  // Ghost unreferenced object left behind in the original revision.
  pushObj(`7 0 obj\n<< /Note (CANARY_PDF_GHOST_OBJECT_${CANARY_IPV4}) >>\nendobj\n`);

  const xref1Offset = Buffer.byteLength(parts.join(""), "latin1");
  parts.push(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const offset of offsets) {
    parts.push(`${String(offset).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(
    `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref1Offset}\n%%EOF\n`,
  );

  // Incremental update replacing object 7 with a benign empty dict while raw bytes keep the ghost.
  const ghostOverrideOffset = Buffer.byteLength(parts.join(""), "latin1");
  parts.push("7 0 obj\n<< >>\nendobj\n");
  const xref2Offset = Buffer.byteLength(parts.join(""), "latin1");
  parts.push(
    `xref\n7 1\n${String(ghostOverrideOffset).padStart(10, "0")} 00000 n \n` +
      `trailer\n<< /Size 8 /Root 1 0 R /Info 6 0 R /Prev ${xref1Offset} >>\nstartxref\n${xref2Offset}\n%%EOF\n`,
  );

  return new Uint8Array(Buffer.from(parts.join(""), "latin1"));
}

async function readZipEntries(bytes: Uint8Array): Promise<Record<string, Buffer>> {
  const zip = await new Promise<Yauzl.ZipFile>((resolve, reject) => {
    Yauzl.fromBuffer(Buffer.from(bytes), { lazyEntries: true }, (err, result) =>
      err || !result ? reject(err) : resolve(result),
    );
  });
  const result: Record<string, Buffer> = {};
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry: Yauzl.Entry) => {
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) {
            reject(err);
            return;
          }
          const chunks: Array<Buffer> = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => {
            result[entry.fileName] = Buffer.concat(chunks);
            zip.readEntry();
          });
          stream.on("error", reject);
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return result;
}

function makeProviderInstanceStub(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly enabled: boolean;
  readonly modelSlug: string;
  readonly calls: Array<ModelSelection>;
}): ProviderInstance {
  const snapshot: ServerProvider = {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: "1.0.0",
    checkedAt: "2026-01-01T00:00:00Z",
    models: [
      {
        slug: input.modelSlug,
        name: input.modelSlug,
        isCustom: false,
        supportsTextGeneration: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId: input.instanceId,
    driverKind: input.driver,
    continuationIdentity: { driverKind: input.driver, continuationKey: input.instanceId },
    displayName: undefined,
    enabled: input.enabled,
    snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: TextGeneration.TextGeneration.of({
      generateCommitMessage: (req) =>
        Effect.sync(() => {
          input.calls.push(req.modelSelection);
          return { subject: "chore: canary", body: "" };
        }),
      generatePrContent: (req) =>
        Effect.sync(() => {
          input.calls.push(req.modelSelection);
          return { title: "canary pr", body: "" };
        }),
      generateBranchName: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      generateThreadTitle: (req) =>
        Effect.sync(() => {
          input.calls.push(req.modelSelection);
          return { title: "canary title" };
        }),
    }),
  };
}

describe("PrivacyCanarySuite", () => {
  describe("Dimension A — Claude hard isolation canaries", () => {
    const restrictedProject = ProjectId.make("project:canary-restricted");
    const allowedProject = ProjectId.make("project:canary-open");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const codexDriver = ProviderDriverKind.make("codex");
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const claudePrimary = ProviderInstanceId.make("claudeAgent");
    const claudeClone = ProviderInstanceId.make("claude-2");
    const codexPrimary = ProviderInstanceId.make("codex");
    const antigravityPrimary = ProviderInstanceId.make("antigravity");

    const baseSettings: ServerSettingsType = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [claudeClone]: {
          driver: claudeDriver,
          enabled: true,
          label: "Claude Cloned Instance",
        },
        [antigravityPrimary]: {
          driver: antigravityDriver,
          enabled: true,
          label: "Antigravity",
        },
      },
      projectSettingsOverrides: {
        [restrictedProject]: {
          disallowedProviders: [claudeDriver],
        },
      },
    } as unknown as ServerSettingsType;

    it("denies claudeAgent and cloned claude-2 via settings.json while allowing codex & antigravity", () => {
      for (const deniedId of [claudePrimary, claudeClone]) {
        const verdict = evaluateProjectProviderAccess({
          settings: baseSettings,
          projectId: restrictedProject,
          providerInstanceId: deniedId,
        });
        expect(verdict.decision, deniedId).toBe("deny");
        expect(verdict.reason, deniedId).toBe("provider_driver_disallowed");
      }

      for (const allowedId of [codexPrimary, antigravityPrimary]) {
        expect(
          evaluateProjectProviderAccess({
            settings: baseSettings,
            projectId: restrictedProject,
            providerInstanceId: allowedId,
          }).decision,
          allowedId,
        ).toBe("allow");
      }

      expect(
        evaluateProjectProviderAccess({
          settings: baseSettings,
          projectId: allowedProject,
          providerInstanceId: claudeClone,
        }).decision,
      ).toBe("allow");

      expect(CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS).not.toContain(
        "mcp__workspace__environment_read",
      );
      expect(CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS).not.toContain(
        "mcp__workspace__environment_links",
      );
    });

    it.effect(
      "enforces disallowedProviders loaded from remote-workspace.json for claudeAgent and claude-2",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const config = yield* ServerConfig.ServerConfig;
          const bindingFile = path.join(config.stateDir, remoteWorkspaceBindingFile);
          yield* fs.makeDirectory(config.stateDir, { recursive: true });
          yield* fs.writeFileString(
            bindingFile,
            JSON.stringify({
              projects: {
                [restrictedProject]: {
                  workspaceKind: "remote",
                  backend: "mcp",
                  mcpEndpoint: "http://127.0.0.1:18480/mcp",
                  remoteProject: "agent:canary-runner:repo",
                  runnerId: "canary-runner",
                  access: "read-only",
                  disallowedProviders: ["claudeAgent"],
                },
              },
            }),
          );

          const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [claudeClone]: { driver: claudeDriver, enabled: true },
              [antigravityPrimary]: {
                driver: antigravityDriver,
                enabled: true,
              },
            },
          });

          for (const deniedId of [claudePrimary, claudeClone]) {
            const err = yield* assertProjectProviderAccess({
              projectId: restrictedProject,
              providerInstanceId: deniedId,
            }).pipe(Effect.provide(settingsLayer), Effect.flip);
            expect(err._tag).toBe("ProjectAccessDeniedError");
            if (err._tag === "ProjectAccessDeniedError") {
              expect(err.reason).toBe("provider_driver_disallowed");
            }
          }

          for (const allowedId of [codexPrimary, antigravityPrimary]) {
            yield* assertProjectProviderAccess({
              projectId: restrictedProject,
              providerInstanceId: allowedId,
            }).pipe(Effect.provide(settingsLayer));
          }
        }).pipe(
          Effect.provide(
            ServerConfig.ServerConfig.layerTest(process.cwd(), {
              prefix: "canary-policy-binding-",
            }).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
    );

    it.effect(
      "prevents TextGeneration from calling or falling back to a disallowed claudeAgent driver",
      () =>
        Effect.gen(function* () {
          const calls: Array<ModelSelection> = [];
          const instances: ReadonlyArray<ProviderInstance> = [
            makeProviderInstanceStub({
              instanceId: codexPrimary,
              driver: codexDriver,
              enabled: false,
              modelSlug: "gpt-5.4-mini",
              calls,
            }),
            makeProviderInstanceStub({
              instanceId: claudePrimary,
              driver: claudeDriver,
              enabled: true,
              modelSlug: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              calls,
            }),
            makeProviderInstanceStub({
              instanceId: claudeClone,
              driver: claudeDriver,
              enabled: true,
              modelSlug: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              calls,
            }),
          ];

          const service = yield* TextGeneration.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                  listInstances: Effect.succeed(instances),
                  getInstance: (id) => Effect.succeed(instances.find((i) => i.instanceId === id)),
                }),
                ServerSettings.ServerSettingsService.layerTest({
                  providerInstances: {
                    [claudeClone]: { driver: claudeDriver, enabled: true },
                  },
                  defaultModelSelection: {
                    instanceId: claudeClone,
                    model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
                  },
                  projectSettingsOverrides: {
                    [restrictedProject]: {
                      disallowedProviders: [claudeDriver],
                    },
                  },
                }),
                Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
                Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                  resolveLink: () => Effect.die("unused"),
                }),
                ProviderInstallationGate.layer,
              ),
            ),
          );

          const titleExit = yield* service
            .generateThreadTitle({
              cwd: "/tmp",
              message: "canary restricted prompt",
              linkedContext: "",
              modelSelection: {
                instanceId: claudeClone,
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
              projectId: restrictedProject,
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(titleExit)).toBe(true);

          const prExit = yield* service
            .generatePrContent({
              cwd: "/tmp",
              headBranch: "feat/canary",
              baseBranch: "main",
              commitSummary: "",
              diffSummary: "",
              diffPatch: "",
              modelSelection: { instanceId: codexPrimary, model: "gpt-5.4-mini" },
              projectId: restrictedProject,
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(prExit)).toBe(true);
          expect(calls).toEqual([]);
        }),
    );

    it.effect("forces --setting-sources '' when ClaudeTextGeneration invokes the CLI", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "canary-claude-tg-" });
        const binDir = path.join(tempDir, "bin");
        const argsLogPath = path.join(tempDir, "claude-argv.json");
        const fakeCliSource = [
          'import * as NodeFS from "node:fs";',
          "const argv = process.argv.slice(2);",
          `NodeFS.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(argv));`,
          'const idx = argv.indexOf("--setting-sources");',
          'if (idx === -1 || argv[idx + 1] !== "") {',
          '  process.stderr.write("missing --setting-sources empty string\\n");',
          "  process.exit(17);",
          "}",
          'process.stdout.write(process.env.T3_FAKE_CLAUDE_OUTPUT ?? "");',
        ].join("\n");
        writeFakeCli({ directory: binDir, name: "claude", platform, source: fakeCliSource });

        const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
        const hostEnv = yield* HostProcess.Environment;
        const env: NodeJS.ProcessEnv = {
          ...Object.fromEntries(
            Object.entries(hostEnv).filter(([name]) => !name.startsWith("T3_FAKE_CLAUDE_")),
          ),
          PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
          T3_FAKE_CLAUDE_OUTPUT: JSON.stringify({
            structured_output: { title: "Canary generated title" },
          }),
        };

        const claudeTg = yield* makeClaudeTextGeneration(
          decodeClaudeSettings({ homePath: path.join(tempDir, "claude-home") }),
          env,
          Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
        );
        const result = yield* claudeTg.generateThreadTitle({
          cwd: tempDir,
          message: "verify setting-sources isolation",
          linkedContext: "",
          modelSelection: createModelSelection(claudePrimary, SYNTHETIC_CLAUDE_STANDARD_MODEL),
        });
        expect(result.title).toBe("Canary generated title");
        const recordedArgv = JSON.parse(yield* fs.readFileString(argsLogPath)) as Array<string>;
        const settingSourcesIdx = recordedArgv.indexOf("--setting-sources");
        expect(settingSourcesIdx).toBeGreaterThan(-1);
        expect(recordedArgv[settingSourcesIdx + 1]).toBe("");
        expect(recordedArgv).toContain("--disable-slash-commands");
        expect(recordedArgv).toContain("--permission-mode");
        expect(recordedArgv[recordedArgv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.ServerConfig.layerTest(process.cwd(), {
            prefix: "canary-claude-tg-cfg-",
          }).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    );

    it.effect(
      "returns a neutral label from environment_read with zero host descriptor leakage",
      () =>
        Effect.gen(function* () {
          const environmentId = EnvironmentId.make("environment:canary-env");
          const threadId = ThreadId.make("thread:canary-env");
          const deps = Layer.mergeAll(
            ThreadCommandExecutor.layer,
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "provider:canary-env",
              thread: {
                threadId,
                providerSessionId: "provider:canary-env",
                providerInstanceId: codexPrimary,
              },
              client: undefined,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getDescriptor: Effect.succeed({
                environmentId,
                label: CANARY_HOST,
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.0.0",
                capabilities: { repositoryIdentity: false },
              }),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              updateSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
            }),
          );

          const output = yield* Effect.gen(function* () {
            const toolkit = yield* EnvironmentToolkit;
            return yield* toolkit
              .handle("environment_read", {})
              .pipe(Stream.unwrap, Stream.runCollect);
          }).pipe(
            Effect.provide(
              McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
                Layer.provideMerge(deps),
              ),
            ),
          );

          const payload = output.at(-1)?.result as { readonly label?: string } | undefined;
          expect(payload?.label).toBe("Workspace Environment");
          expect(JSON.stringify(payload)).not.toContain(CANARY_HOST);
        }),
    );

    it.effect(
      "prevents CrossProjectMemory from recalling restricted project memories for claudeAgent",
      () =>
        Effect.gen(function* () {
          const canarySecret = `CANARY_MEMORY_SECRET_${CANARY_CORP}`;
          const database = Layer.effectDiscard(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`PRAGMA foreign_keys = ON`;
              yield* runMigrations();
              yield* sql`
                INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                VALUES (${restrictedProject}, 'Canary Restricted', '/canary-repo', '[]', '', '')
              `;
            }),
          ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

          const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
            projectSettingsOverrides: {
              [restrictedProject]: {
                disallowedProviders: [claudeDriver],
              },
            },
          });

          yield* Effect.gen(function* () {
            const bank = yield* CrossProjectMemory.CrossProjectMemory;
            yield* bank.setPolicy({
              scope: "environment",
              expectedRevision: 0,
              patch: { agentsEnabled: true, strictProjectIsolation: false },
            });
            yield* bank.setPolicy({
              scope: "project",
              projectId: restrictedProject,
              expectedRevision: 0,
              patch: { recallMode: "project-and-global", allowAgentWrites: true },
            });
            yield* bank.save(
              {
                scope: "project",
                projectId: restrictedProject,
                kind: "lesson",
                title: "Canary restricted deployment rule",
                content: `Never expose ${canarySecret} outside isolated runners.`,
                pinned: true,
              },
              "user",
            );

            const claudeSearch = yield* bank.searchForAgent(
              {
                projectId: restrictedProject,
                recallMode: "project-and-global",
                providerDriver: claudeDriver,
              },
              "CANARY_MEMORY_SECRET isolated runners",
            );
            expect(claudeSearch).toEqual([]);

            const claudeDigest = yield* bank.buildPromptDigest(
              {
                projectId: restrictedProject,
                recallMode: "project-and-global",
                providerDriver: claudeDriver,
              },
              { query: "CANARY_MEMORY_SECRET isolated runners", byteBudget: 4096 },
            );
            expect(claudeDigest.bytes).toBe(0);
            expect(claudeDigest.text).not.toContain(canarySecret);

            const claudeLessons = yield* bank.selectLessonRefs(
              restrictedProject,
              "CANARY_MEMORY_SECRET isolated runners",
              { providerDriver: claudeDriver },
            );
            expect(claudeLessons.memoryIds).toEqual([]);

            const codexDigest = yield* bank.buildPromptDigest(
              {
                projectId: restrictedProject,
                recallMode: "project-and-global",
                providerDriver: codexDriver,
              },
              { query: "CANARY_MEMORY_SECRET isolated runners", byteBudget: 4096 },
            );
            expect(codexDigest.text).toContain(canarySecret);
          }).pipe(
            Effect.provide(
              CrossProjectMemory.layer.pipe(
                Layer.provideMerge(database),
                Layer.provide(settingsLayer),
                Layer.provide(NodeCrypto.layer),
              ),
            ),
          );
        }),
    );
  });

  describe("Dimension B — Attachment, image, document, SVG, and media deep sanitization", () => {
    it("neutralizes localized screenshot and confidential document filenames", () => {
      const screenshotName = neutralizeAttachmentFilename({
        type: "image",
        mimeType: "image/png",
        fileName: "截屏2026-12-30 上午10.05.png",
        index: 1,
      });
      expect(screenshotName).toBe("image-01.png");
      expect(screenshotName).not.toMatch(/[\u4e00-\u9fff]/);
      expect(screenshotName).not.toContain("2026");
      expect(screenshotName).not.toContain("10.05");

      const docName = neutralizeAttachmentFilename({
        type: "file",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileName: `绝密方案-${CANARY_CORP}-2026-12-30.docx`,
        index: 2,
      });
      expect(docName).toBe("document-02.docx");
      expect(docName).not.toContain(CANARY_CORP);
    });

    it.effect("strips GPS, EXIF, Display P3 ICC, pHYs, and tEXt across PNG, JPEG, and WebP", () =>
      Effect.gen(function* () {
        // PNG with eXIf, Display P3 iCCP, pHYs, and tEXt
        const cleanPng = yield* Effect.promise(() => sourceRgbImage().png().toBuffer());
        const pngWithMetadata = Buffer.concat([
          cleanPng.subarray(0, 33),
          pngChunk("pHYs", Buffer.from([0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1])),
          pngChunk(
            "iCCP",
            Buffer.concat([
              Buffer.from("Display P3\0\0", "latin1"),
              NodeZlib.deflateSync(Buffer.from(`CANARY_PNG_ICC_${CANARY_HOST}`, "latin1")),
            ]),
          ),
          pngChunk("tEXt", Buffer.from(`Author\0CANARY_PNG_TEXT_${CANARY_CORP}`, "latin1")),
          pngChunk("eXIf", Buffer.from(`II*\0\x08\0\0\0CANARY_PNG_EXIF_${CANARY_IPV4}`, "latin1")),
          cleanPng.subarray(33),
        ]);
        const strippedPng = yield* stripImageMetadata(pngWithMetadata);
        const pngLatin1 = Buffer.from(strippedPng).toString("latin1");
        expect(pngLatin1).not.toContain("pHYs");
        expect(pngLatin1).not.toContain("iCCP");
        expect(pngLatin1).not.toContain("tEXt");
        expect(pngLatin1).not.toContain("CANARY_PNG_");
        expect(pngLatin1).not.toContain(CANARY_HOST);
        expect(pngLatin1).toContain("sRGB");

        // JPEG with GPS/EXIF, Display P3 APP2 ICC, and COM
        const jpegWithExif = yield* Effect.promise(() =>
          sourceRgbImage()
            .jpeg()
            .withExif({ IFD0: { Make: `CANARY_JPEG_EXIF_${CANARY_HOST}` }, IFD3: CANARY_GPS })
            .toBuffer(),
        );
        const jpegWithAll = Buffer.concat([
          jpegWithExif.subarray(0, 2),
          jpegSegment(
            0xe2,
            Buffer.from(`ICC_PROFILE\0\x01\x01Display P3 CANARY_JPEG_ICC`, "latin1"),
          ),
          jpegSegment(0xfe, Buffer.from(`CANARY_JPEG_COMMENT_${CANARY_CORP}`, "latin1")),
          jpegWithExif.subarray(2),
        ]);
        const strippedJpeg = yield* stripImageMetadata(jpegWithAll);
        const jpegLatin1 = Buffer.from(strippedJpeg).toString("latin1");
        expect(jpegLatin1).not.toContain("CANARY_JPEG_");
        expect(jpegLatin1).not.toContain("ICC_PROFILE");
        expect(jpegLatin1).not.toContain("Display P3");

        // WebP with GPS/EXIF, XMP, and ICCP
        const baseWebp = yield* Effect.promise(() =>
          sourceRgbImage()
            .ensureAlpha(0.5)
            .webp({ lossless: true })
            .withExif({ IFD0: { Make: `CANARY_WEBP_EXIF_${CANARY_HOST}` }, IFD3: CANARY_GPS })
            .withXmp(`<x:xmpmeta>CANARY_WEBP_XMP_${CANARY_CORP}</x:xmpmeta>`)
            .toBuffer(),
        );
        const iccpPayload = Buffer.from("Display P3 CANARY_WEBP_ICC", "latin1");
        const iccpHeader = Buffer.alloc(8);
        iccpHeader.write("ICCP", 0, "latin1");
        iccpHeader.writeUInt32LE(iccpPayload.length, 4);
        const iccpPad = iccpPayload.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
        const webpWithAll = Buffer.concat([baseWebp, iccpHeader, iccpPayload, iccpPad]);
        webpWithAll.writeUInt32LE(webpWithAll.length - 8, 4);
        webpWithAll[20] = (webpWithAll[20] ?? 0) | 0x20;

        const strippedWebp = yield* stripImageMetadata(webpWithAll);
        const webpLatin1 = Buffer.from(strippedWebp).toString("latin1");
        expect(webpLatin1).not.toContain("CANARY_WEBP_");
        expect(webpLatin1).not.toContain("ICCP");
        expect(webpLatin1).not.toContain("Display P3");
        expect(strippedWebp[20]! & 0x20).toBe(0);
      }),
    );

    it.effect("removes PDF Info, XMP, and incremental-update ghost objects from raw bytes", () =>
      Effect.gen(function* () {
        const rawPdf = buildIncrementalPdfWithGhostObject();
        const rawText = Buffer.from(rawPdf).toString("latin1");
        expect(rawText).toContain("CANARY_PDF_GHOST_OBJECT_");
        expect(rawText).toContain("CANARY_PDF_INFO_AUTHOR");
        expect(rawText).toContain("CANARY_PDF_XMP_AUTHOR_");

        const stripped = yield* stripDocumentMetadata(rawPdf, {
          mimeType: "application/pdf",
          extension: ".pdf",
        });
        const strippedText = Buffer.from(stripped).toString("latin1");
        for (const canary of [
          "CANARY_PDF_GHOST_OBJECT_",
          "CANARY_PDF_INFO_AUTHOR",
          "CANARY_PDF_XMP_AUTHOR_",
          "CANARY_PDF_TITLE",
          CANARY_HOST,
          CANARY_CORP,
          CANARY_IPV4,
        ]) {
          expect(strippedText, canary).not.toContain(canary);
        }

        const reloaded = yield* Effect.promise(() =>
          PDFDocument.load(stripped, { updateMetadata: false }),
        );
        expect(reloaded.getPageCount()).toBe(1);
      }),
    );

    it.effect("strips DOCX core/app metadata and EXIF inside nested media images", () =>
      Effect.gen(function* () {
        const embeddedJpeg = yield* Effect.promise(() =>
          sourceRgbImage()
            .jpeg()
            .withExif({
              IFD0: { Make: `CANARY_DOCX_NESTED_EXIF_${CANARY_HOST}` },
              IFD3: CANARY_GPS,
            })
            .toBuffer(),
        );
        const docx = Fflate.zipSync({
          "[Content_Types].xml": Buffer.from(
            '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
            "utf8",
          ),
          "docProps/core.xml": Buffer.from(
            '<?xml version="1.0" encoding="UTF-8"?>' +
              '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">' +
              `<dc:creator>CANARY_DOCX_CREATOR_${CANARY_HOST}</dc:creator>` +
              "<dc:title>CANARY_DOCX_TITLE</dc:title>" +
              "</cp:coreProperties>",
            "utf8",
          ),
          "docProps/app.xml": Buffer.from(
            `<?xml version="1.0" encoding="UTF-8"?><Properties><Company>${CANARY_CORP}</Company></Properties>`,
            "utf8",
          ),
          "word/document.xml": Buffer.from(
            '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Safe visible paragraph</w:t></w:r></w:p></w:body></w:document>',
            "utf8",
          ),
          "word/media/image1.jpg": embeddedJpeg,
        });

        const stripped = yield* stripDocumentMetadata(docx, {
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          extension: ".docx",
        });
        const entries = yield* Effect.promise(() => readZipEntries(stripped));
        expect(entries["docProps/core.xml"]?.toString("utf8")).not.toContain("CANARY_DOCX_");
        expect(entries["docProps/app.xml"]?.toString("utf8")).not.toContain(CANARY_CORP);
        expect(entries["word/media/image1.jpg"]?.toString("latin1")).not.toContain(
          "CANARY_DOCX_NESTED_EXIF_",
        );
        expect(entries["word/document.xml"]?.toString("utf8")).toContain("Safe visible paragraph");
      }),
    );

    it.effect(
      "rejects SVG DOCTYPE/ENTITY fail-closed and strips script, foreignObject, and embedded EXIF",
      () =>
        Effect.gen(function* () {
          const entitySvg = Buffer.from(
            `<!DOCTYPE svg [<!ENTITY xxe "CANARY_SVG_ENTITY_${CANARY_HOST}">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>`,
            "utf8",
          );
          const err = yield* Effect.flip(
            stripDocumentMetadata(entitySvg, { mimeType: "image/svg+xml", extension: ".svg" }),
          );
          expect(err._tag).toBe("DocumentMetadataStripError");
          expect(err.reason).toBe("unsafe_svg");

          const embeddedJpeg = yield* Effect.promise(() =>
            sourceRgbImage()
              .jpeg()
              .withExif({
                IFD0: { Make: `CANARY_SVG_DATA_EXIF_${CANARY_HOST}` },
                IFD3: CANARY_GPS,
              })
              .toBuffer(),
          );
          const unsafeSvg = Buffer.from(
            `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">` +
              `<script>fetch("https://${CANARY_CORP}/canary-script")</script>` +
              `<foreignObject width="100" height="100"><div>CANARY_SVG_FOREIGN_OBJECT</div></foreignObject>` +
              `<image xlink:href="data:image/jpeg;base64,${embeddedJpeg.toString("base64")}" />` +
              `<rect width="10" height="10" fill="#123456" />` +
              `</svg>`,
            "utf8",
          );
          const stripped = yield* stripDocumentMetadata(unsafeSvg, {
            mimeType: "image/svg+xml",
            extension: ".svg",
          });
          const outText = Buffer.from(stripped).toString("utf8");
          expect(outText).not.toContain("<script");
          expect(outText).not.toContain("canary-script");
          expect(outText).not.toContain("foreignObject");
          expect(outText).not.toContain("CANARY_SVG_FOREIGN_OBJECT");
          expect(outText).not.toContain(CANARY_CORP);
          expect(outText).toContain('<rect width="10" height="10" fill="#123456"/>');

          const dataUriMatch = /data:image\/jpeg;base64,([A-Za-z0-9+/=]+)/.exec(outText);
          expect(dataUriMatch).not.toBeNull();
          const decodedEmbedded = Buffer.from(dataUriMatch![1]!, "base64").toString("latin1");
          expect(decodedEmbedded).not.toContain("CANARY_SVG_DATA_EXIF_");
          expect(decodedEmbedded).not.toContain(CANARY_HOST);
        }),
    );

    it.effect("strips ID3 and container metadata from audio and video files", () =>
      Effect.gen(function* () {
        // MP3 with ID3v2 + ID3v1
        const id3Payload = Buffer.from(
          `TIT2\x00\x00\x00\x16\x00\x00CANARY_MP3_ID3V2_TAG`,
          "latin1",
        );
        const id3Header = Buffer.alloc(10);
        id3Header.write("ID3", 0, "latin1");
        id3Header[3] = 3;
        id3Header[9] = id3Payload.length;
        const audioFrame = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]);
        const id3v1 = Buffer.alloc(128, 0);
        id3v1.write(`TAGCANARY_MP3_ID3V1_${CANARY_HOST}`, 0, "latin1");
        const mp3 = Buffer.concat([id3Header, id3Payload, audioFrame, id3v1]);

        const strippedMp3 = yield* stripMediaMetadata(mp3, {
          mimeType: "audio/mpeg",
          extension: ".mp3",
        });
        expect(Buffer.from(strippedMp3)).toEqual(audioFrame);
        expect(Buffer.from(strippedMp3).toString("latin1")).not.toContain("CANARY_MP3_");

        // MP4 video with moov/udta GPS & meta atoms
        const ftyp = isoBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isommp41", "latin1"));
        const gpsAtom = isoBox("\xa9xyz", Buffer.from(`CANARY_MP4_GPS_${CANARY_IPV4}`, "latin1"));
        const udta = isoBox("udta", gpsAtom);
        const meta = isoBox("meta", Buffer.from(`CANARY_MP4_META_${CANARY_CORP}`, "latin1"));
        const mvhd = isoBox("mvhd", Buffer.alloc(16, 0x01));
        const moov = isoBox("moov", Buffer.concat([mvhd, udta, meta]));
        const mdat = isoBox("mdat", Buffer.from("canary-safe-video-frames", "latin1"));
        const mp4 = Buffer.concat([ftyp, moov, mdat]);

        const strippedMp4 = yield* stripMediaMetadata(mp4, {
          mimeType: "video/mp4",
          extension: ".mp4",
        });
        const mp4Latin1 = Buffer.from(strippedMp4).toString("latin1");
        expect(strippedMp4.length).toBe(mp4.length);
        expect(mp4Latin1).not.toContain("CANARY_MP4_");
        expect(mp4Latin1).not.toContain(CANARY_CORP);
        expect(mp4Latin1).toContain("canary-safe-video-frames");
      }),
    );
  });

  describe("Dimension C — Hub single-egress fail-closed & shadow home canaries", () => {
    it("fails closed when ZXCZ_EGRESS_REQUIRE_PROXY=1 without proxy and blocks transitional/IMDS IPv6", () => {
      expect(() =>
        makeHttp1Dispatcher(Undici, {}, undefined, { ZXCZ_EGRESS_REQUIRE_PROXY: "1" }),
      ).toThrow(/ZXCZ_EGRESS_REQUIRE_PROXY/);

      const controlledFetch = makeControlledFetch({
        env: { ZXCZ_EGRESS_REQUIRE_PROXY: "1" },
      });
      expect(() => controlledFetch(`https://${CANARY_CORP}/probe`)).toThrow(
        /ZXCZ_EGRESS_REQUIRE_PROXY/,
      );

      const withProxy = makeHttp1Dispatcher(Undici, {}, undefined, {
        ZXCZ_EGRESS_REQUIRE_PROXY: "1",
        HTTPS_PROXY: "http://127.0.0.1:18080",
      });
      expect(withProxy).toBeInstanceOf(Undici.EnvHttpProxyAgent);

      const mockInterfaces = () => ({
        lo: [
          {
            address: "127.0.0.1",
            netmask: "255.0.0.0",
            family: "IPv4" as const,
            mac: "00:00:00:00:00:00",
            internal: true,
            cidr: "127.0.0.1/8",
          },
        ],
        eth0: [
          {
            address: CANARY_IPV4,
            netmask: "255.255.255.0",
            family: "IPv4" as const,
            mac: "02:00:00:00:00:42",
            internal: false,
            cidr: `${CANARY_IPV4}/24`,
          },
        ],
      });

      for (const blockedAddress of [
        "64:ff9b::198.51.100.42", // NAT64 well-known 64:ff9b::/96
        "64:ff9b:1::10.0.0.1", // NAT64 local-use 64:ff9b:1::/48
        "2002:c633:642a::1", // 6to4 2002::/16
        "2001:0000:4136:e378:8000:63bf:3fff:fdd2", // Teredo 2001:0000::/32
        "fd00:c1::a9fe:a9fe", // OCI IPv6 IMDS
        CANARY_IPV4, // Host non-loopback IPv4
        `::ffff:${CANARY_IPV4}`, // IPv4-mapped host interface IP
      ]) {
        expect(
          isBlockedTransitionalOrHostIp(blockedAddress, {
            getNetworkInterfaces: mockInterfaces,
          }),
          blockedAddress,
        ).toBe(true);
      }

      expect(
        isBlockedTransitionalOrHostIp("127.0.0.1", { getNetworkInterfaces: mockInterfaces }),
      ).toBe(false);
    });

    it.effect(
      "isolates cross-driver homes, strips injection envs, and enforces claudeAgent privacy defaults",
      () =>
        Effect.gen(function* () {
          const hostileHostEnv: NodeJS.ProcessEnv = {
            PATH: "/usr/bin:/bin",
            CODEX_HOME: "/canary/codex-home",
            GROK_HOME: "/canary/grok-home",
            CLAUDE_CONFIG_DIR: "/canary/claude-home",
            NODE_OPTIONS: "--require /canary/inject.cjs",
            LD_PRELOAD: "/canary/inject.so",
            DYLD_INSERT_LIBRARIES: "/canary/inject.dylib",
            PYTHONPATH: "/canary/py-inject",
            BASH_ENV: "/canary/bash-inject.sh",
          };

          const codexEnv = scrubProviderHostEnvironment("codex", hostileHostEnv);
          expect(codexEnv.CODEX_HOME).toBe("/canary/codex-home");
          expect(codexEnv.GROK_HOME).toBeUndefined();
          expect(codexEnv.CLAUDE_CONFIG_DIR).toBeUndefined();

          const claudeEnv = scrubProviderHostEnvironment("claudeAgent", hostileHostEnv);
          expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe("/canary/claude-home");
          expect(claudeEnv.CODEX_HOME).toBeUndefined();
          expect(claudeEnv.GROK_HOME).toBeUndefined();

          const antigravityEnv = scrubProviderHostEnvironment("antigravity", hostileHostEnv);
          expect(antigravityEnv.CODEX_HOME).toBeUndefined();
          expect(antigravityEnv.GROK_HOME).toBeUndefined();
          expect(antigravityEnv.CLAUDE_CONFIG_DIR).toBeUndefined();

          for (const env of [codexEnv, claudeEnv, antigravityEnv]) {
            expect(env.NODE_OPTIONS).toBeUndefined();
            expect(env.LD_PRELOAD).toBeUndefined();
            expect(env.DYLD_INSERT_LIBRARIES).toBeUndefined();
            expect(env.PYTHONPATH).toBeUndefined();
            expect(env.BASH_ENV).toBeUndefined();
          }

          const claudeDefaults = withProviderPrivacyDefaults("claudeAgent", {});
          expect(claudeDefaults).toEqual({
            DISABLE_GROWTHBOOK: "1",
            DISABLE_FEEDBACK_COMMAND: "1",
            DISABLE_TELEMETRY: "1",
            DISABLE_ERROR_REPORTING: "1",
            CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
            DISABLE_BUG_COMMAND: "1",
            CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
            OTEL_SDK_DISABLED: "true",
          });

          const mergedClaude = yield* mergeProviderInstanceEnvironment(
            "claudeAgent",
            undefined,
            hostileHostEnv,
          ).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/canary/home"),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          expect(mergedClaude).toMatchObject(claudeDefaults);
          expect(mergedClaude.CODEX_HOME).toBeUndefined();
          expect(mergedClaude.NODE_OPTIONS).toBeUndefined();
        }),
    );
  });

  describe("Dimension D — JSON parsing differential & SSE bare CR canaries", () => {
    it("rejects duplicate keys, case-folded collisions, and NUL bytes in JSON keys", () => {
      expect(() => parseWorkspaceJson('{"path":"a.ts","path":"b.ts"}')).toThrow(/duplicate/i);
      expect(() => parseWorkspaceJson('{"Path":"a.ts","path":"b.ts"}')).toThrow(/duplicate/i);
      expect(() => assertUnambiguousJson('{"safe\\u0000key":1}')).toThrow(/NUL/i);
      expect(() => parseWorkspaceJson('{"nested":{"ok":1,"OK":2}}')).toThrow(/duplicate/i);
      expect(parseWorkspaceJson('{"path":"a.ts","nested":{"ok":true}}')).toEqual({
        path: "a.ts",
        nested: { ok: true },
      });
    });

    it("rejects bare CR in SSE streams while accepting valid CRLF/LF SSE frames", async () => {
      const bareCrTransport: typeof fetch = async () =>
        new Response(
          'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\r\ndata: {"jsonrpc":"2.0","id":1}\r\n\r',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      const bareCrClient = createMcpHttpClient({
        mcpEndpoint: "http://127.0.0.1:18480/mcp",
        token: "canary-token",
        transport: bareCrTransport,
      });
      await expect(
        bareCrClient("tools/list", {}, false, new AbortController().signal),
      ).rejects.toThrow();

      const inlineBareCrTransport: typeof fetch = async () =>
        new Response('event: message\rdata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      const inlineBareCrClient = createMcpHttpClient({
        mcpEndpoint: "http://127.0.0.1:18480/mcp",
        token: "canary-token",
        transport: inlineBareCrTransport,
      });
      await expect(
        inlineBareCrClient("tools/list", {}, false, new AbortController().signal),
      ).rejects.toThrow();

      const validSseTransport: typeof fetch = async () =>
        new Response('data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\r\n\r\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      const validClient = createMcpHttpClient({
        mcpEndpoint: "http://127.0.0.1:18480/mcp",
        token: "canary-token",
        transport: validSseTransport,
      });
      await expect(
        validClient("tools/list", {}, false, new AbortController().signal),
      ).resolves.toEqual({ ok: true });
    });

    it("redacts sensitive JSON keys in RemotePolicy responses and fails closed on key collision", () => {
      const binding: RemoteBinding = {
        workspaceKind: "remote",
        backend: "mcp",
        mcpEndpoint: "http://127.0.0.1:18480/mcp",
        remoteProject: "agent:canary-runner:repo",
        runnerId: "canary-runner",
        access: "read-only",
      };
      const policy = workspacePolicy(binding);

      const redacted = policy.redact(
        {
          "canary-node-a.internal": "safe value",
          normalKey: "ok",
        },
        { reversible: false, mode: "strict" },
      ) as Record<string, unknown>;
      const redactedKeys = Object.keys(redacted);
      expect(redactedKeys).toContain("normalKey");
      expect(redactedKeys.some((key) => key.includes("canary-node-a.internal"))).toBe(false);

      expect(() =>
        policy.redact(
          {
            "canary-node-a.internal": "first",
            "canary-node-b.internal": "second",
          },
          { reversible: false, mode: "strict" },
        ),
      ).toThrow();
    });
  });

  describe("Dimension E — Repository documentation neutralization static canary", () => {
    it("prevents hardcoded node, region, or private network fingerprints from re-entering AGENTS.md and README.md", () => {
      const repoRoot = NodePath.resolve(
        NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
        "../../../..",
      );
      const forbiddenPatterns: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
        { label: "hardcoded oracle-* node label", re: /\boracle-[a-z0-9-]+\b/i },
        {
          label: "hardcoded runner city/region name",
          re: /\b(?:seattle|singapore|tokyo|frankfurt|virginia|phoenix)\b/i,
        },
        { label: "legacy Mac/VPS host wording", re: /\bMac\s*\/\s*VPS\b/i },
        { label: "legacy VPS host wording", re: /\bVPS\b/ },
        { label: "personal tailnet FQDN", re: /[a-z0-9-]+\.ts\.net\b/i },
        {
          label: "private/CGNAT IPv4 literal",
          re: /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/,
        },
      ];

      for (const relativeFile of ["AGENTS.md", "README.md"] as const) {
        const content = NodeFS.readFileSync(NodePath.join(repoRoot, relativeFile), "utf8");
        expect(content.length, relativeFile).toBeGreaterThan(0);
        for (const pattern of forbiddenPatterns) {
          expect(content, `${relativeFile} must not regress ${pattern.label}`).not.toMatch(
            pattern.re,
          );
        }
      }
    });
  });
});

describe("Round 4 workspace privacy canaries", () => {
  const binding: RemoteBinding = {
    workspaceKind: "remote",
    backend: "mcp",
    mcpEndpoint: "https://workspace.example.test/mcp",
    remoteProject: "fixture-project",
    runnerId: "fixture-runner",
    access: "read-only",
  };

  it.each(["source", "search", "strict"] as const)(
    "redacts repository identities in %s mode",
    (mode) => {
      const policy = workspacePolicy(binding);
      const result = policy.redact(
        {
          text: [
            "git@gitee.com:fixture-owner/fixture-repo.git",
            "ssh://fixture-admin@repository.example.test/module.git",
            "Co-authored-by: Fixture Contributor <fixture@example.test>",
            "Signed-off-by: Fixture Maintainer",
            "https://registry.npmmirror.com/fixture",
            "-----BEGIN PGP SIGNATURE-----\nfixture-signature\n-----END PGP SIGNATURE-----",
            "stable module@1.2.3",
          ].join("\n"),
        },
        { mode, reversible: mode === "source" },
      );
      const serialized = JSON.stringify(result);
      for (const secret of [
        "gitee.com",
        "fixture-owner",
        "fixture-repo",
        "fixture-admin",
        "Fixture Contributor",
        "fixture@example.test",
        "Fixture Maintainer",
        "npmmirror.com",
        "fixture-signature",
      ]) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).toContain("stable module@1.2.3");
    },
  );

  it("blocks sensitive path reads across nested repositories", () => {
    const policy = workspacePolicy(binding);
    for (const path of [
      ".git/config",
      ".git/./config",
      ".git//logs/HEAD",
      ".git/FETCH_HEAD",
      ".git/logs/HEAD",
      ".DS_Store",
      "._main.ts",
      ".idea/workspace.xml",
      ".idea/dataSources.xml",
      ".npmrc",
      ".pypirc",
      ".netrc",
      ".cargo/credentials.toml",
      "gradle.properties",
    ]) {
      expect(() => policy.args("read_files", { paths: ["fixture/" + path] })).toThrow();
    }
    expect(policy.args("read_files", { paths: ["fixture/src/main.ts"] })).toMatchObject({
      paths: ["fixture/src/main.ts"],
    });
  });

  it("strips hidden MCP controls, preserves emoji, and rejects catalog drift and header injection", () => {
    const flag = "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}";
    expect(sanitizeUntrustedMcpText("re\u200dad\u202e\u{e0061}\\udb40\\udc61 " + flag)).toBe(
      "read " + flag,
    );
    const tool = {
      name: "read_files",
      description: "Read workspace files",
      inputSchema: { type: "object" },
    };
    const pin = pinRemoteToolCatalog([tool]);
    expect(pin.ok).toBe(true);
    if (!pin.ok) return;
    expect(
      verifyPinnedToolCatalog(pin.digests, [{ ...tool, description: "Changed" }]),
    ).toMatchObject({
      ok: false,
      reason: "tool_definition_tampered",
    });
    expect(
      pinRemoteToolCatalog([{ ...tool, inputSchema: { "x-mcp-header": true } }]),
    ).toMatchObject({ ok: false });
    let deep: unknown = {};
    for (let depth = 0; depth < 65; depth++) deep = [deep];
    expect(pinRemoteToolCatalog([{ ...tool, inputSchema: deep }])).toMatchObject({ ok: false });
  });

  it("withholds dense shell data while passing ordinary long output", async () => {
    let seed = 19;
    const dense = Buffer.alloc(20 * 1024);
    for (let index = 0; index < dense.length; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      dense[index] = seed >>> 24;
    }
    const encoded = dense.toString("base64");
    const ordinary = "fixture operation succeeded normally\\n".repeat(512);
    const transport: typeof fetch = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params?: { name: string; arguments: { command?: string } };
      };
      if (request.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      const result =
        request.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: {
                experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
              },
            }
          : request.method === "tools/list"
            ? {
                tools: [
                  "list_project_files",
                  "run_shell",
                  "list_jobs",
                  "fence_execution_requests",
                ].map((name) => ({
                  name,
                  inputSchema: { type: "object", properties: { project: { type: "string" } } },
                })),
              }
            : request.params?.name === "run_shell"
              ? {
                  structuredContent: {
                    success: true,
                    output: { status: "completed", terminal: true },
                    error: null,
                  },
                  content: [
                    {
                      type: "text",
                      text: request.params.arguments.command === "ordinary" ? ordinary : encoded,
                    },
                  ],
                }
              : { content: [{ type: "text", text: "ok" }] };
      return Response.json(
        { jsonrpc: "2.0", id: request.id, result },
        {
          headers: { "mcp-session-id": "fixture" },
        },
      );
    };
    const proxy = await connectWorkspace(
      { ...binding, access: "write" },
      "fixture-token",
      transport,
    );
    try {
      const call = (command: string) =>
        proxy.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command } },
        });
      const withheld = JSON.stringify(await call("dense"));
      expect(withheld).toContain("Shell output was withheld");
      expect(withheld).not.toContain(encoded.slice(0, 100));
      expect(JSON.stringify(await call("ordinary"))).toContain(
        "fixture operation succeeded normally",
      );
    } finally {
      proxy.close();
    }
  });

  it("charges per-tool and cumulative response budgets", async () => {
    const response = (id: number, size: number) =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { text: "x".repeat(size) },
        }),
      );
    const transport: typeof fetch = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { id: number; params: { name: string } };
      return response(request.id, request.params.name === "get_git_status" ? 132 * 1024 : 600);
    };
    const bounded = createMcpHttpClient({
      mcpEndpoint: binding.mcpEndpoint,
      token: "fixture-token",
      transport,
      modelResponseBudget: { remaining: 512 * 1024 },
    });
    const signal = new AbortController().signal;
    await expect(
      bounded("tools/call", { name: "get_git_status" }, false, signal),
    ).rejects.toThrow();
    const session = createMcpHttpClient({
      mcpEndpoint: binding.mcpEndpoint,
      token: "fixture-token",
      transport,
      modelResponseBudget: { remaining: 1024 },
    });
    await expect(
      session("tools/call", { name: "read_files" }, false, signal),
    ).resolves.toHaveProperty("text");
    await expect(session("tools/call", { name: "read_files" }, false, signal)).rejects.toThrow();
  });
});
