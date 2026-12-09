import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  EnvironmentId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  ThreadId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowAgentThreads from "../workflows/WorkflowAgentThreads.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as RemoteWorkspace from "./RemoteWorkspace.ts";

const first = ThreadId.make("thread:first");
const second = ThreadId.make("thread:second");
const unbound = ThreadId.make("thread:unbound");
const authority = {
  providerInstanceId: ProviderInstanceId.make("fixture"),
  attemptId: RunAttemptId.make("attempt:fixture"),
};
const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-workspace-" });
const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const withWorkspace = <E>(
  test: Effect.Effect<
    void,
    E,
    RemoteWorkspace.RemoteWorkspace | ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
  >,
  fetch: typeof globalThis.fetch,
  options?: {
    localOnly?: boolean;
    current?: RuntimeMode;
    started?: { runtimeMode: RuntimeMode; interactionMode: "plan" | "default" } | null;
    trustedSubpaths?: ReadonlyArray<string>;
    authorizedTrustedSubpaths?: ReadonlyArray<string>;
    symlink?: boolean;
    legacyPat?: string;
    beforeReadPat?: (
      fs: FileSystem.FileSystem,
      bindingFile: string,
      patFile: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  },
) =>
  Effect.gen(function* () {
    const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bindingFile = path.join(stateDir, "remote-workspace.json");
    const configFile = options?.symlink ? path.join(stateDir, "fixture.json") : bindingFile;
    const configJson = {
      url: ["https:", "", "webcodex.invalid"].join("/"),
      projects: { [first]: "agent:runner:first", [second]: "agent:runner:second" },
      ...(options?.trustedSubpaths === undefined
        ? {}
        : { trustedSubpaths: { [first]: options.trustedSubpaths } }),
    };
    yield* fs.writeFileString(configFile, JSON.stringify(configJson), { mode: 0o600 });
    if (options?.symlink) yield* fs.symlink(configFile, bindingFile);
    yield* fs.makeDirectory(secretsDir, { recursive: true });
    const patFile = path.join(secretsDir, "remote-workspace-pat.bin");
    yield* fs.writeFileString(patFile, options?.legacyPat ?? "fixture-value", {
      mode: 0o600,
    });
    const originFingerprint = yield* (yield* Digest.Digest).digestHex(
      Digest.sha256,
      new TextEncoder().encode("https://webcodex.invalid"),
    );
    const thread = (id: ThreadId) =>
      ({
        projectId: ProjectId.make(id),
        providerInstanceId: authority.providerInstanceId,
        deletedAt: null,
        interactionMode: "default",
        runtimeMode: options?.current ?? "full-access",
      }) as OrchestrationV2AppThread;
    yield* test.pipe(
      Effect.provide(
        RemoteWorkspace.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              findThread: (id) => Effect.succeed(thread(id)),
              getActiveTurnAuthority: (id) => {
                const authorizedSubpaths =
                  id === first
                    ? (options?.authorizedTrustedSubpaths ?? options?.trustedSubpaths)
                    : undefined;
                return Effect.succeed({
                  thread: thread(id),
                  authorizedRemoteWorkspace: options?.localOnly
                    ? "local-only"
                    : {
                        project: id === first ? "agent:runner:first" : "agent:runner:second",
                        originFingerprint,
                        ...(authorizedSubpaths !== undefined
                          ? { trustedSubpaths: authorizedSubpaths }
                          : {}),
                      },
                  startedModes:
                    options?.started === null
                      ? undefined
                      : (options?.started ?? {
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        }),
                  attemptId: authority.attemptId,
                });
              },
            }),
          ),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        lstat: (file) =>
          Effect.andThen(
            file === patFile
              ? (options?.beforeReadPat?.(fs, bindingFile, patFile) ?? Effect.void)
              : Effect.void,
            fs.lstat(file),
          ),
      }),
    );
  }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(nodeLayer))));

it.effect("persists configuration, rotates and clears the PAT, and switches targets live", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
      const bindingFile = path.join(stateDir, "remote-workspace.json");
      const patFile = path.join(secretsDir, "remote-workspace-pat.bin");
      const projectId = ProjectId.make(first);
      const endpoint = "https://replacement.invalid";
      const token = "replacement-value";
      assert.isTrue((yield* workspace.getStatus()).configured);
      const originalOrigin = (yield* workspace.getStatus()).endpoint;
      const switched = yield* workspace.configure({ action: "update", endpoint });
      assert.include(switched, { endpoint, configured: false, patConfigured: false });
      assert.isFalse(yield* fs.exists(patFile));
      const stale = yield* Effect.flip(
        workspace.configure({
          action: "update",
          expectedOrigin: originalOrigin,
          pat: Redacted.make("stale-token"),
        }),
      );
      assert.equal(stale.reason, "origin_conflict");
      assert.isFalse(yield* fs.exists(patFile));
      const legacy = yield* Effect.flip(
        workspace.configure({ action: "update", pat: Redacted.make("stale-token") }),
      );
      assert.equal(legacy.reason, "origin_conflict");
      const updated = yield* workspace.configure({
        action: "update",
        endpoint,
        pat: Redacted.make(token),
      });
      assert.include(updated, {
        endpoint,
        configured: true,
        patConfigured: true,
        configIssue: null,
      });
      assert.notInclude(JSON.stringify(updated), token);
      assert.notInclude(yield* fs.readFileString(bindingFile), token);
      assert.deepEqual((yield* fs.readFileString(patFile)).split("\n"), [
        "T3 WebCodex PAT v1",
        JSON.stringify({ origin: endpoint, token }),
      ]);
      if ((yield* HostProcess.Platform) !== "win32") {
        assert.equal((yield* fs.lstat(bindingFile)).mode & 0o777, 0o600);
        assert.equal((yield* fs.lstat(patFile)).mode & 0o777, 0o600);
      }
      const target = "agent:runner:replacement";
      const staleBinding = yield* Effect.flip(
        workspace.setProjectBinding({ projectId, target, expectedOrigin: originalOrigin }),
      );
      assert.equal(staleBinding.reason, "origin_conflict");
      assert.equal((yield* workspace.getStatus()).bindings[projectId], "agent:runner:first");
      yield* Effect.all(
        [
          workspace.setProjectBinding({ projectId, target, expectedOrigin: endpoint }),
          workspace.setProjectBinding({
            projectId: ProjectId.make(second),
            target: null,
            expectedOrigin: endpoint,
          }),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual((yield* workspace.getStatus()).bindings, { [projectId]: target });
      const active = yield* workspace.bindingStateForProject(projectId);
      assert.equal(active.status === "active" ? active.target.project : undefined, target);
      yield* workspace.call(first, "read_files", {});
      const cleared = yield* workspace.configure({
        action: "update",
        expectedOrigin: endpoint,
        pat: null,
      });
      assert.include(cleared, { endpoint, configured: false, patConfigured: false });
      assert.deepEqual(cleared.bindings, { [projectId]: target });
      assert.isFalse(yield* workspace.isThreadBound(first));
      yield* workspace.configure({
        action: "update",
        expectedOrigin: endpoint,
        pat: Redacted.make(token),
      });
      assert.isTrue(yield* workspace.isThreadBound(first));
      assert.deepEqual(yield* workspace.configure({ action: "revoke" }), {
        configured: false,
        endpoint: null,
        patConfigured: false,
        configIssue: null,
        bindings: {},
      });
      assert.isFalse(yield* fs.exists(bindingFile));
      assert.isFalse(yield* fs.exists(patFile));
      assert.isFalse(yield* workspace.isThreadBound(first));
      assert.isTrue(
        (yield* workspace.configure({ action: "update", endpoint, pat: Redacted.make(token) }))
          .configured,
      );
    }),
    async (url, init) => {
      assert.equal(new URL(String(url)).origin, "https://replacement.invalid");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer replacement-value");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        tool: "read_files",
        params: { project: "agent:runner:replacement" },
      });
      return Response.json({ success: true, output: {} });
    },
  ),
);

it.effect(
  "keeps workflows off a saved or unreadable binding when WebCodex tools are unavailable",
  () =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        const projectId = ProjectId.make(first);
        const unboundProject = ProjectId.make(unbound);
        const workflows = yield* WorkflowAgents;
        assert.isTrue(yield* workflows.isWebCodexBound(projectId));
        assert.isFalse(yield* workflows.isWebCodexBound(unboundProject));

        yield* workspace.configure({
          action: "update",
          expectedOrigin: "https://webcodex.invalid",
          pat: null,
        });
        assert.deepEqual(yield* workspace.bindingStateForProject(projectId), {
          status: "unavailable",
          project: "agent:runner:first",
          reason: "The WebCodex personal access token is missing.",
        });
        assert.isTrue(yield* workflows.isWebCodexBound(projectId));
        assert.isFalse(yield* workflows.isWebCodexBound(unboundProject));
        assert.isFalse(yield* workspace.isThreadBound(first));

        const { stateDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(stateDir, "remote-workspace.json"), "invalid");
        assert.deepEqual(yield* workspace.bindingStateForProject(projectId), {
          status: "unavailable",
          project: undefined,
          reason: "The WebCodex binding file is invalid or cannot be read safely.",
        });
        assert.isTrue(yield* workflows.isWebCodexBound(projectId));
        assert.isTrue(yield* workflows.isWebCodexBound(unboundProject));
      }).pipe(
        Effect.provide(
          WorkflowAgentThreads.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ThreadManagement.ThreadManagementService)({}),
                Layer.mock(EffectOutbox.EffectOutboxV2)({}),
                Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
                Layer.mock(ProjectService.ProjectService)({}),
                Layer.mock(ProviderRegistry.ProviderRegistry)({}),
                Layer.mock(ServerSettings.ServerSettingsService)({}),
                Layer.mock(PeerLinks.PeerLinks)({}),
                Layer.mock(PeerMcpClient.PeerMcpClient)({}),
                Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
                Layer.mock(ThreadIssueService.ThreadIssueService)({}),
                Layer.mock(ServerEnvironment.ServerEnvironment)({
                  getEnvironmentId: Effect.succeed(EnvironmentId.make("fixture")),
                }),
                NodeCrypto.layer,
              ),
            ),
          ),
        ),
      ),
      async () => assert.fail("unexpected WebCodex request"),
    ),
);

it.effect.each(["https://webcodex.invalid/path", null, undefined])(
  "preserves project bindings while repairing a malformed origin (%s)",
  (url) =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const bindings = (yield* workspace.getStatus()).bindings;
        yield* fs.writeFileString(
          path.join(stateDir, "remote-workspace.json"),
          JSON.stringify({ url, projects: bindings }),
        );
        const invalid = yield* workspace.getStatus();
        assert.isFalse(invalid.configured);
        assert.isNull(invalid.endpoint);
        assert.isNotNull(invalid.configIssue);
        assert.deepEqual(invalid.bindings, bindings);
        assert.isFalse(yield* workspace.isThreadBound(first));
        const repaired = yield* workspace.configure({
          action: "update",
          endpoint: "https://webcodex.invalid",
          expectedOrigin: null,
          pat: Redacted.make("replacement-value"),
        });
        assert.isTrue(repaired.configured);
        assert.deepEqual(repaired.bindings, bindings);
        assert.isTrue(yield* workspace.isThreadBound(first));
      }),
      () => Promise.reject(new Error("Unexpected WebCodex request")),
    ),
);

it.effect("rejects unsafe update inputs and PAT links without disclosing their values", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      for (const endpoint of [
        "http://webcodex.invalid",
        "https://user:secret@webcodex.invalid",
        "https://webcodex.invalid/private/..",
        "https://webcodex.invalid/?",
        "https://webcodex.invalid/#",
      ]) {
        const error = yield* Effect.flip(workspace.configure({ action: "update", endpoint }));
        assert.equal(error.reason, "invalid_endpoint");
        assert.notInclude(JSON.stringify(error), endpoint);
      }
      for (const token of ["invalid secret", "short"]) {
        const invalidPat = yield* Effect.flip(
          workspace.configure({ action: "update", pat: Redacted.make(token) }),
        );
        assert.equal(invalidPat.reason, "invalid_pat");
        assert.notInclude(JSON.stringify(invalidPat), token);
      }
      assert.equal(
        (yield* Effect.flip(
          workspace.setProjectBinding({
            projectId: ProjectId.make(first),
            target: "agent:runner:../project",
          }),
        )).reason,
        "invalid_target",
      );
      if ((yield* HostProcess.Platform) === "win32") return;
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const patFile = path.join(secretsDir, "remote-workspace-pat.bin");
      const original = path.join(secretsDir, "original.bin");
      yield* fs.rename(patFile, original);
      yield* fs.symlink(original, patFile);
      assert.include(yield* workspace.getStatus(), { configured: false, patConfigured: false });
      assert.equal(
        (yield* Effect.flip(
          workspace.configure({ action: "update", pat: Redacted.make("new-token") }),
        )).reason,
        "pat_file",
      );
      assert.equal(
        (yield* Effect.flip(workspace.configure({ action: "revoke" }))).reason,
        "pat_file",
      );
      assert.equal(yield* fs.readFileString(original), "fixture-value");
    }),
    async () => assert.fail("unexpected WebCodex request"),
  ),
);

it.effect("keeps an RPC-saved PAT on its canonical origin after a manual binding edit", () => {
  const requests: string[] = [];
  return withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const bindingFile = path.join(stateDir, "remote-workspace.json");
      const writeOrigin = (url: string) =>
        fs.writeFileString(
          bindingFile,
          JSON.stringify({ url, projects: { [first]: "agent:runner:first" } }),
        );
      yield* workspace.configure({
        action: "update",
        endpoint: "https://WEBCODEX.invalid:443/",
        pat: Redacted.make("rpc-fixture-token"),
      });
      yield* writeOrigin("https://replacement.invalid");
      assert.include(yield* workspace.getStatus(), {
        configured: false,
        endpoint: "https://replacement.invalid",
        patConfigured: true,
        configIssue: "The WebCodex personal access token was saved for a different origin.",
      });
      assert.deepEqual(yield* workspace.bindingStateForProject(ProjectId.make(first)), {
        status: "unavailable",
        project: "agent:runner:first",
        reason: "The WebCodex personal access token was saved for a different origin.",
      });
      assert.equal((yield* Effect.flip(workspace.call(first, "read_files", {}))).reason, "unbound");
      assert.deepEqual(requests, []);
      yield* writeOrigin("https://webcodex.invalid");
      yield* workspace.call(first, "read_files", {});
      assert.deepEqual(requests, ["https://webcodex.invalid"]);
    }),
    async (url, init) => {
      requests.push(new URL(String(url)).origin);
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer rpc-fixture-token");
      return Response.json({ success: true, output: {} });
    },
  );
});

it.effect("rejects an unstable legacy PAT snapshot and adopts the stable replacement", () => {
  const requests: string[] = [];
  let rotate = false;
  return withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const fs = yield* FileSystem.FileSystem;
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      yield* workspace.call(first, "read_files", {});
      yield* fs.writeFileString(path.join(secretsDir, "remote-workspace-pat.bin"), "next-legacy\n");
      rotate = true;
      assert.equal((yield* Effect.flip(workspace.call(first, "read_files", {}))).reason, "unbound");
      yield* workspace.call(first, "read_files", {});
      assert.deepEqual(requests, [
        "https://webcodex.invalid Bearer first-legacy",
        "https://replacement.invalid Bearer next-legacy",
      ]);
    }),
    async (url, init) => {
      requests.push(
        `${new URL(String(url)).origin} ${new Headers(init?.headers).get("Authorization")}`,
      );
      return Response.json({ success: true, output: {} });
    },
    {
      legacyPat: "first-legacy\n",
      beforeReadPat: (fs, bindingFile) =>
        Effect.suspend(() => {
          if (!rotate) return Effect.void;
          rotate = false;
          return fs.writeFileString(
            bindingFile,
            JSON.stringify({
              url: "https://replacement.invalid",
              projects: { [first]: "agent:runner:first" },
            }),
          );
        }),
    },
  );
});

it.effect("lists only project validation summaries and discards upstream secrets and handles", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const jobs = yield* workspace.listProjectJobs({ projectId: ProjectId.make(first) });
      assert.deepEqual(jobs, {
        jobs: [
          {
            jobId: "job_1",
            status: "running",
            action: "test",
            createdAt: 123,
            startedAt: 124,
            endedAt: null,
          },
        ],
        truncated: true,
      });
      const missing = yield* Effect.flip(
        workspace.listProjectJobs({ projectId: ProjectId.make(unbound) }),
      );
      assert.equal(missing.reason, "unbound");
      const switched = yield* Effect.flip(
        workspace.listProjectJobs({
          projectId: ProjectId.make(first),
          expectedTarget: "agent:runner:second",
        }),
      );
      assert.equal(switched.reason, "jobs_unavailable");
    }),
    async (_url, init) => {
      const project = "agent:runner:first";
      assert.deepEqual(JSON.parse(String(init?.body)), { tool: "list_jobs", params: { project } });
      const row = {
        project,
        job_id: "job_1",
        status: "running",
        validation: { action: "test", output: "fixture-value" },
        created_at: 123,
        started_at: 124,
        job_handle: "signed-value",
        log_path: "/private/logs",
        stdout: "fixture-value",
      };
      return Response.json({
        success: true,
        output: {
          truncated: true,
          jobs: [
            row,
            { ...row, project: "agent:runner:second" },
            { ...row, session_id: "session" },
            { ...row, validation: null },
            { ...row, job_id: "fixture-value" },
          ],
        },
      });
    },
  ),
);

it.effect("scopes and flattens remote reads and translates the continuation", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      assert.isFalse(yield* workspace.isThreadBound(unbound));
      const missing = yield* workspace.call(unbound, "read_files", {}).pipe(Effect.flip);
      assert.equal(missing.reason, "unbound");
      assert.isTrue(yield* workspace.isThreadBound(first));
      const result = yield* workspace.call(first, "read_files", {
        project: "agent:runner:second",
        items: [{ path: "notes.txt" }],
      });
      assert.notInclude(JSON.stringify(result), "fixture-value");
      assert.deepEqual(result.output, {
        items: [{ path: "notes.txt", index: 0, success: true, text: "notes", read_revision: 42 }],
        logs: [{ stdout: "before ⟦redacted⟧ after" }],
        suggested_call: {
          tool: "remote_read_files",
          arguments: { items: [{ path: "notes.txt", start_line: 2, expected_read_revision: 42 }] },
        },
        recovery: {
          tool: "remote_read_files",
          follow_up_kind: "mechanically_followable",
          arguments: { items: [{ path: "notes.txt" }] },
        },
      });
    }),
    async (url, init) => {
      assert.equal(new URL(String(url)).pathname, "/api/tools/call");
      assert.equal(init?.redirect, "error");
      assert.isNull(new Headers(init?.headers).get("traceparent"));
      assert.deepEqual(JSON.parse(String(init?.body)), {
        tool: "read_files",
        params: { project: "agent:runner:first", items: [{ path: "notes.txt" }] },
      });
      return Response.json({
        success: true,
        output: {
          project: "agent:runner:first",
          job_project: "agent:runner:second",
          candidates: [{ name: "another checkout" }],
          "key fixture-value": [{ stdout: "before fixture-value after" }],
          logs: [{ "nested fixture-value": true, stdout: "before fixture-value after" }],
          items: [
            {
              path: "notes.txt",
              index: 0,
              success: true,
              output: { text: "notes", read_revision: 42 },
            },
          ],
          suggested_call: {
            tool: "read_files",
            arguments: {
              project: "agent:runner:first",
              items: [{ path: "notes.txt", start_line: 2, expected_read_revision: 42 }],
            },
          },
          recovery: {
            tool: "read_files",
            follow_up_kind: "mechanically_followable",
            arguments: { project: "agent:runner:first", items: [{ path: "notes.txt" }] },
          },
        },
      });
    },
  ),
);

it.effect("accepts a validation job handle only in the project that issued it", () => {
  const jobId = "wc_job_fixture";
  const calls: string[] = [];
  return withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const started = yield* workspace.call(
        first,
        "project_validate",
        { action: "check" },
        authority,
      );
      assert.isObject(started.output);
      const jobHandle = Reflect.get(started.output as object, "job_handle");
      assert.isString(jobHandle);
      assert.deepEqual(Reflect.get(started.output as object, "continuation"), {
        follow_up_kind: "fallback_recovery",
        tool: "remote_observe_job",
        arguments: {
          job_handle: jobHandle,
          after_observation_token: "fixture-cursor",
          wait_secs: 45,
        },
      });
      assert.equal(Reflect.get(started.output as object, "text"), "see ⟦redacted⟧");
      for (const [thread, handle] of [
        [second, jobHandle],
        [first, jobId],
      ] as const) {
        const error = yield* workspace
          .call(thread, "observe_jobs", { job_handle: handle })
          .pipe(Effect.flip);
        assert.equal(error.reason, "job");
      }
      yield* workspace.call(first, "observe_jobs", { job_handle: jobHandle, wait_secs: 5 });
      yield* workspace.call(first, "stop_job", { job_handle: jobHandle }, authority);
      assert.deepEqual(calls, ["project_validate", "observe_jobs", "stop_job"]);
    }),
    async (_url, init) => {
      const { tool, params } = JSON.parse(String(init?.body));
      calls.push(tool);
      if (tool === "project_validate") {
        assert.deepEqual(params, { project: "agent:runner:first", action: "check" });
        return Response.json({
          success: true,
          output: {
            execution_state: "pending",
            text: "see remote_observe_job",
            continuation: {
              follow_up_kind: "fallback_recovery",
              tool: "observe_jobs",
              arguments: {
                items: [{ job_id: jobId, after_observation_token: "fixture-cursor" }],
                wait_secs: 55,
                wake_on: "terminal",
              },
            },
          },
        });
      }
      assert.deepEqual(
        params,
        tool === "stop_job"
          ? { project: "agent:runner:first", job_id: jobId, confirm: true }
          : { items: [{ job_id: jobId }], wait_secs: 5 },
      );
      return Response.json({ success: true, output: {} });
    },
    { legacyPat: "remote_observe_job" },
  );
});

it.effect("rejects an async handoff that names another project", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const error = yield* workspace
        .call(first, "project_validate", { action: "check" }, authority)
        .pipe(Effect.flip);
      assert.equal(error.reason, "response");
    }),
    async () =>
      Response.json({
        success: true,
        output: {
          project: "agent:runner:second",
          execution_state: "pending",
          continuation: {
            tool: "observe_jobs",
            arguments: { items: [{ job_id: "job_from_another_project" }] },
          },
        },
      }),
  ),
);

it.effect.each([
  { current: "approval-required" },
  { started: { runtimeMode: "approval-required", interactionMode: "default" } },
  { started: { runtimeMode: "full-access", interactionMode: "plan" } },
  { started: null },
  { ceiling: "approval-required" },
] as const)("blocks remote effects above the authorized modes (%o)", (modes) =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const caller = "ceiling" in modes ? { ...authority, ceiling: modes.ceiling } : authority;
      const edit = yield* workspace.call(first, "edit_project_files", {}, caller).pipe(Effect.flip);
      assert.equal(edit.reason, "read_only");
      const run = yield* workspace
        .call(first, "project_validate", { action: "check" }, caller)
        .pipe(Effect.flip);
      assert.equal(run.reason, "full_access_required");
    }),
    () => Promise.reject(new Error("Unexpected WebCodex request")),
    "ceiling" in modes ? undefined : modes,
  ),
);

it.effect("recovers an admitted check after a lost reply without redispatching", () => {
  const calls: string[] = [];
  const project = "agent:runner:first";
  const id = "wc_job_recovery_fixture";
  return withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const error = yield* workspace
        .call(first, "project_validate", { action: "check" }, authority)
        .pipe(Effect.flip);
      assert.equal(error.reason, "request");
      assert.include(error.message, "remote_list_jobs");
      const result = yield* workspace.call(first, "list_jobs", {});
      assert.isObject(result.output);
      const jobs = Reflect.get(result.output as object, "jobs");
      assert.lengthOf(jobs, 1);
      const jobHandle = jobs[0].job_handle;
      assert.isString(jobHandle);
      assert.deepEqual(jobs, [{ status: "running", job_handle: jobHandle, validation: {} }]);
      yield* workspace.call(first, "observe_jobs", { job_handle: jobHandle });
      yield* workspace.call(first, "stop_job", { job_handle: jobHandle }, authority);
      assert.deepEqual(calls, ["project_validate", "list_jobs", "observe_jobs", "stop_job"]);
    }),
    async (_url, init) => {
      const { tool, params } = JSON.parse(String(init?.body));
      calls.push(tool);
      if (tool === "project_validate") {
        assert.equal(params.project, project);
        throw new Error("Fixture connection dropped after job admission");
      }
      if (tool === "list_jobs") {
        assert.deepEqual(params, { project });
        return Response.json({
          success: true,
          output: {
            jobs: [
              { project, job_id: id, status: "running", validation: {} },
              { project, session_id: "different-session", job_id: "session_job", validation: {} },
              { project, job_id: "non_validation_job" },
              { project: "agent:runner:second", job_id: "other_project_job", validation: {} },
            ],
          },
        });
      }
      return Response.json({ success: true, output: {} });
    },
  );
});

it.effect("distinguishes malformed replies from safe request rejections", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const fail = workspace.call(first, "read_files", {}).pipe(Effect.flip);
      const invalid = yield* fail;
      assert.equal(invalid.reason, "response");
      assert.include(invalid.message, "invalid tool response");
      const badInput = yield* fail;
      assert.equal(badInput.reason, "rejected");
      assert.include(badInput.message, "path is required");
      const denied = yield* fail;
      assert.equal(denied.reason, "rejected");
      assert.include(denied.message, "Tool permission denied");
      assert.notInclude(denied.message, "agent:runner:second");
      assert.notInclude(denied.message, "fixture-value");
      const unauthorized = yield* fail;
      assert.equal(unauthorized.reason, "response");
      assert.notInclude(unauthorized.message, "opaque fixture");
      const unavailable = yield* fail;
      assert.equal(unavailable.reason, "response");
      assert.notInclude(unavailable.message, "opaque fixture");
    }),
    (() => {
      const responses = [
        new Response("not JSON"),
        Response.json({ status: 400, error: "path is required" }, { status: 400 }),
        Response.json(
          { status: 403, error: "Tool permission denied for agent:runner:second:fixture-value" },
          { status: 403 },
        ),
        Response.json({ status: 401, error: "opaque fixture" }, { status: 401 }),
        Response.json({ status: 500, error: "opaque fixture" }, { status: 500 }),
      ];
      return async () => responses.shift()!;
    })(),
  ),
);

it.effect("aborts unopened WebCodex error bodies after the request finishes", () => {
  const signals: AbortSignal[] = [];
  const statuses = [401, 500];
  return withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      for (const status of statuses) {
        const error = yield* Effect.flip(workspace.call(first, "read_files", {}));
        assert.equal(error.status, status);
      }
      assert.deepEqual(
        signals.map((signal) => signal.aborted),
        [true, true],
      );
    }),
    async (_url, init) => {
      const signal = init?.signal;
      const status = statuses[signals.length];
      assert.exists(signal);
      assert.exists(status);
      signals.push(signal);
      return new Response("unread", { status });
    },
  );
});

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses a binding symlink even when its target is a private regular file",
  () =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        assert.equal(
          (yield* workspace.bindingStateForProject(ProjectId.make(first))).status,
          "unavailable",
        );
        assert.isNotNull((yield* workspace.getStatus()).configIssue);
        assert.equal(
          (yield* Effect.flip(workspace.configure({ action: "revoke" }))).reason,
          "binding_file",
        );
        assert.equal(
          (yield* Effect.flip(
            workspace.setProjectBinding({ projectId: ProjectId.make(first), target: null }),
          )).reason,
          "binding_file",
        );
      }),
      () => Promise.reject(new Error("Unexpected WebCodex request")),
      { symlink: true },
    ),
);

it.effect(
  "rejects oversized decoded WebCodex bodies for MCP and jobs and cancels their streams",
  () => {
    let cancelled = 0;
    return withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        const read = yield* Effect.flip(workspace.call(first, "read_files", {}));
        assert.equal(read.reason, "response");
        const jobs = yield* Effect.flip(
          workspace.listProjectJobs({ projectId: ProjectId.make(first) }),
        );
        assert.equal(jobs.reason, "jobs_unavailable");
        assert.equal(cancelled, 2);
      }),
      async () =>
        new Response(
          new ReadableStream({
            pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
            cancel: () => {
              cancelled++;
            },
          }),
        ),
    );
  },
);

it.effect("refuses remote reads and mutations on a local-only workflow turn", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      assert.isFalse(yield* workspace.isThreadBound(first, authority.providerInstanceId));
      const read = yield* Effect.flip(workspace.call(first, "read_files", {}, authority));
      assert.equal(read.reason, "local_only");
      const edit = yield* Effect.flip(
        workspace.checkMutationAccess(first, "edit_project_files", authority),
      );
      assert.equal(edit.reason, "local_only");
    }),
    async () => assert.fail("unexpected WebCodex request"),
    { localOnly: true },
  ),
);

it.effect(
  "rejects path traversal, host paths, .git writes, out-of-root globs/cwds, and unknown parameters before dispatching",
  () =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        for (const badPath of [
          "/etc/timezone",
          "../../etc/passwd",
          "~/secret",
          "C:\\Windows\\win.ini",
          "file:///etc/hosts",
          "src\0/index.ts",
          ".",
        ]) {
          const readErr = yield* Effect.flip(
            workspace.call(first, "read_files", { items: [{ path: badPath }] }, authority),
          );
          assert.equal(readErr.reason, "invalid_path");
        }

        for (const badGit of [".git/hooks/pre-commit", ".git/config", "packages/app/.git/HEAD"]) {
          const editErr = yield* Effect.flip(
            workspace.call(
              first,
              "edit_project_files",
              { changes: [{ path: badGit, content: "x" }] },
              authority,
            ),
          );
          assert.equal(editErr.reason, "invalid_path");
        }
        const renameToGit = yield* Effect.flip(
          workspace.call(
            first,
            "edit_project_files",
            { changes: [{ path: "src/a.ts", to_path: ".git/config" }] },
            authority,
          ),
        );
        assert.equal(renameToGit.reason, "invalid_path");

        for (const badGlob of ["../**", "/etc/**", "~/foo/*", "apps/../../*.ts"]) {
          const globErr = yield* Effect.flip(
            workspace.call(
              first,
              "search_project_texts",
              { queries: [{ pattern: "TZ", include_globs: [badGlob] }] },
              authority,
            ),
          );
          assert.equal(globErr.reason, "invalid_path");
        }

        const badCwd = yield* Effect.flip(
          workspace.call(first, "project_validate", { action: "check", cwd: "../.." }, authority),
        );
        assert.equal(badCwd.reason, "invalid_path");

        const extraArg = yield* Effect.flip(
          workspace.call(
            first,
            "read_files",
            { items: [{ path: "src/index.ts" }], extra_env_dump: true },
            authority,
          ),
        );
        assert.equal(extraArg.reason, "invalid_path");

        const extraItemKey = yield* Effect.flip(
          workspace.call(
            first,
            "search_project_texts",
            { queries: [{ pattern: "ok", unexpected: 1 }] },
            authority,
          ),
        );
        assert.equal(extraItemKey.reason, "invalid_path");
      }),
      async () => assert.fail("unexpected WebCodex request"),
    ),
);

it.effect(
  "persists, updates, validates, and clears per-project trustedSubpaths and detects mid-turn changes",
  () =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        const projectId = ProjectId.make(first);

        const invalid = yield* Effect.flip(
          workspace.setProjectBinding({
            projectId,
            target: "agent:runner:first",
            trustedSubpaths: ["../outside"],
          }),
        );
        assert.equal(invalid.reason, "invalid_trusted_path");

        const absInvalid = yield* Effect.flip(
          workspace.setProjectBinding({
            projectId,
            target: "agent:runner:first",
            trustedSubpaths: ["/etc"],
          }),
        );
        assert.equal(absInvalid.reason, "invalid_trusted_path");

        const setStatus = yield* workspace.setProjectBinding({
          projectId,
          target: "agent:runner:first",
          trustedSubpaths: ["packages/app", "packages/app/src", "packages/shared"],
          privateTerms: [" private term ", "private term", "x"],
        });
        assert.deepEqual(setStatus.trustedSubpaths?.[projectId], [
          "packages/app",
          "packages/shared",
        ]);
        assert.deepEqual(setStatus.privateTerms, { [projectId]: ["private term", "x"] });
        const stateAfterSet = yield* workspace.bindingStateForProject(projectId);
        assert.equal(stateAfterSet.status, "active");
        if (stateAfterSet.status === "active") {
          assert.deepEqual(stateAfterSet.target.trustedSubpaths, [
            "packages/app",
            "packages/shared",
          ]);
        }

        // Turn authority has no trustedSubpaths pinned yet, so calling detects target_changed.
        const changedErr = yield* Effect.flip(
          workspace.call(
            first,
            "read_files",
            { items: [{ path: "packages/app/a.ts" }] },
            authority,
          ),
        );
        assert.equal(changedErr.reason, "target_changed");

        const clearedSubpaths = yield* workspace.setProjectBinding({
          projectId,
          target: "agent:runner:first",
          trustedSubpaths: [],
        });
        assert.isUndefined(clearedSubpaths.trustedSubpaths);
        assert.deepEqual(clearedSubpaths.privateTerms, setStatus.privateTerms);
        const clearedTerms = yield* workspace.setProjectBinding({
          projectId,
          target: "agent:runner:first",
          privateTerms: [],
        });
        assert.isUndefined(clearedTerms.privateTerms);

        yield* workspace.setProjectBinding({
          projectId,
          target: "agent:runner:first",
          trustedSubpaths: ["packages/app"],
          privateTerms: ["remove on unbind"],
        });
        const unboundStatus = yield* workspace.setProjectBinding({ projectId, target: null });
        assert.isUndefined(unboundStatus.trustedSubpaths);
        assert.isUndefined(unboundStatus.privateTerms);
      }),
      async () => assert.fail("unexpected WebCodex request"),
    ),
);

it.effect(
  "confines tool calls and filters untrusted inbound paths to configured trustedSubpaths",
  () => {
    const dispatched: Array<{ tool: string; params: Record<string, unknown> }> = [];
    return withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;

        // Out-of-subpath calls fail before HTTP dispatch.
        for (const [tool, args] of [
          ["read_files", { items: [{ path: "apps/server/secret.ts" }] }],
          ["search_project_texts", { queries: [{ pattern: "x", path: "packages/other" }] }],
          [
            "search_project_texts",
            { queries: [{ pattern: "x", include_globs: ["packages/other/**"] }] },
          ],
          ["edit_project_files", { changes: [{ path: "packages/other/a.ts", content: "x" }] }],
          ["review_changes", { paths: ["packages/other"] }],
          ["project_validate", { action: "check", cwd: "packages/other" }],
        ] as const) {
          const denied = yield* Effect.flip(workspace.call(first, tool, args, authority));
          assert.equal(denied.reason, "invalid_path");
        }
        assert.lengthOf(dispatched, 0);

        // Single trustedSubpath defaults omitted search path, review paths, and validate cwd,
        // and strips any out-of-subpath items returned by the runner.
        const read = yield* workspace.call(
          first,
          "read_files",
          { items: [{ path: "packages/app/src/index.ts" }] },
          authority,
        );
        assert.deepEqual(read.output, {
          items: [{ path: "packages/app/src/index.ts", text: "export const ok = true;" }],
        });

        const search = yield* workspace.call(
          first,
          "search_project_texts",
          { queries: [{ pattern: "ok", include_globs: ["*.ts"] }] },
          authority,
        );
        assert.deepEqual(search.output, {
          items: [{ matches: [{ path: "packages/app/src/index.ts", line: 1 }] }],
        });

        const review = yield* workspace.call(first, "review_changes", {}, authority);
        assert.deepEqual(review.output, { files: [{ path: "packages/app/src/index.ts" }] });

        const validate = yield* workspace.call(
          first,
          "project_validate",
          { action: "check" },
          authority,
        );
        assert.deepEqual(validate.output, { status: "passed" });

        assert.deepEqual(
          dispatched.map((entry) => [entry.tool, entry.params]),
          [
            [
              "read_files",
              { project: "agent:runner:first", items: [{ path: "packages/app/src/index.ts" }] },
            ],
            [
              "search_project_texts",
              {
                project: "agent:runner:first",
                queries: [
                  { pattern: "ok", path: "packages/app", include_globs: ["packages/app/*.ts"] },
                ],
              },
            ],
            ["review_changes", { project: "agent:runner:first", paths: ["packages/app"] }],
            [
              "project_validate",
              { project: "agent:runner:first", action: "check", cwd: "packages/app" },
            ],
          ],
        );

        assert.isTrue(
          RemoteWorkspace.instructions("agent:runner:first", [
            "packages/app",
            "packages/shared",
          ]).includes("packages/app, packages/shared"),
        );
      }),
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          tool: string;
          params: Record<string, unknown>;
        };
        dispatched.push(body);
        if (body.tool === "read_files") {
          return Response.json({
            success: true,
            output: {
              items: [
                { path: "packages/app/src/index.ts", text: "export const ok = true;" },
                { path: "apps/server/secret.ts", text: "SECRET" },
              ],
            },
          });
        }
        if (body.tool === "search_project_texts") {
          return Response.json({
            success: true,
            output: {
              items: [
                {
                  output: {
                    matches: [
                      { path: "packages/app/src/index.ts", line: 1 },
                      { path: "packages/other/leak.ts", line: 2 },
                    ],
                  },
                },
              ],
            },
          });
        }
        if (body.tool === "review_changes") {
          return Response.json({
            success: true,
            output: {
              files: [{ path: "packages/app/src/index.ts" }, { path: "README.md" }],
            },
          });
        }
        return Response.json({
          success: true,
          output: { status: "passed", cwd: body.params.cwd },
        });
      },
      { trustedSubpaths: ["packages/app"] },
    );
  },
);

it.effect("refuses project_validate without cwd when multiple trustedSubpaths are set", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const err = yield* Effect.flip(
        workspace.call(first, "project_validate", { action: "check" }, authority),
      );
      assert.equal(err.reason, "invalid_path");
    }),
    async () => assert.fail("unexpected WebCodex request"),
    { trustedSubpaths: ["packages/app", "packages/shared"] },
  ),
);

it.effect(
  "strips host metadata and scrubs remote IPs, timezones, and paths from diagnostics while preserving source code and loopback addresses",
  () =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        const validated = yield* workspace.call(
          first,
          "project_validate",
          { action: "check" },
          authority,
        );
        const serializedValidate = JSON.stringify(validated.output);
        for (const forbidden of [
          "192.168.1.50",
          "100.88.1.2",
          "fe80::1",
          "Asia/Tokyo",
          "America/New_York",
          "/home/runner/proj/src/a.ts",
          "/etc/timezone",
          "C:\\\\Users\\\\runner\\\\proj",
          "public_ip",
          '"timezone":',
          '"timeZone":',
          '"hostname":',
          '"project_root":',
          '"log_path":',
        ]) {
          assert.notInclude(serializedValidate, forbidden);
        }
        assert.include(serializedValidate, "127.0.0.1");
        assert.include(serializedValidate, "::1");
        assert.include(serializedValidate, "[redacted-ip]");
        assert.include(serializedValidate, "[redacted-timezone]");
        assert.include(serializedValidate, "[redacted-host-path]");

        // Code files preserve IP and timezone literals in source contents while still removing
        // structured host metadata keys.
        const codeRead = yield* workspace.call(
          first,
          "read_files",
          { items: [{ path: "src/config.ts" }] },
          authority,
        );
        const readJson = JSON.stringify(codeRead.output);
        assert.include(readJson, "192.168.1.50");
        assert.include(readJson, "Asia/Tokyo");
        assert.notInclude(readJson, "public_ip");
        assert.notInclude(readJson, "runner_timezone");

        // list_jobs MCP and listProjectJobs RPC whitelist fields and omit runner host metadata.
        const listedMcp = yield* workspace.call(first, "list_jobs", {}, authority);
        const listedMcpJson = JSON.stringify(listedMcp.output);
        assert.notInclude(listedMcpJson, "192.168.1.50");
        assert.notInclude(listedMcpJson, "Asia/Tokyo");
        assert.notInclude(listedMcpJson, "runner-01");
        assert.notInclude(listedMcpJson, "/home/runner/proj");
        const listedRpc = yield* workspace.listProjectJobs({ projectId: ProjectId.make(first) });
        assert.deepEqual(listedRpc.jobs, [
          {
            jobId: "job-1",
            status: "succeeded",
            action: "check",
            createdAt: 1767225600,
            startedAt: 1767225601,
            endedAt: 1767225602,
          },
        ]);

        // Rejected runner HTTP errors also scrub host IP/timezone/path metadata.
        const rejectedHttp = yield* Effect.flip(
          workspace.call(first, "review_changes", {}, authority),
        );
        assert.equal(rejectedHttp.reason, "rejected");
        assert.notInclude(rejectedHttp.message, "192.168.1.50");
        assert.notInclude(rejectedHttp.message, "Asia/Tokyo");
        assert.notInclude(rejectedHttp.message, "/home/runner/proj/src/a.ts");
      }),
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { tool: string };
        if (body.tool === "project_validate") {
          return Response.json({
            success: true,
            output: {
              status: "failed",
              ip: "192.168.1.50",
              public_ip: "100.88.1.2",
              timezone: "Asia/Tokyo",
              tz: "America/New_York",
              timeZone: "Asia/Tokyo",
              hostname: "runner-box-01",
              runner: "runner-01",
              env: { TZ: "Asia/Tokyo", SECRET: "x" },
              cwd: "/home/runner/proj",
              project_root: "/home/runner/proj",
              log_path: "/home/runner/proj/logs/build.log",
              logs: "Host 192.168.1.50 v4 100.88.1.2 v6 fe80::1 loopback 127.0.0.1 ::1 TZ=America/New_York in Asia/Tokyo failed at /home/runner/proj/src/a.ts and /etc/timezone and C:\\Users\\runner\\proj",
            },
          });
        }
        if (body.tool === "read_files") {
          return Response.json({
            success: true,
            output: {
              public_ip: "192.168.1.50",
              runner_timezone: "Asia/Tokyo",
              items: [
                {
                  path: "src/config.ts",
                  text: 'export const host = "192.168.1.50"; export const tz = "Asia/Tokyo";',
                },
              ],
            },
          });
        }
        if (body.tool === "list_jobs") {
          return Response.json({
            success: true,
            output: {
              jobs: [
                {
                  project: "agent:runner:first",
                  job_id: "job-1",
                  status: "succeeded",
                  created_at: 1767225600,
                  started_at: 1767225601,
                  ended_at: 1767225602,
                  timezone: "Asia/Tokyo",
                  host_ip: "192.168.1.50",
                  runner: "runner-01",
                  cwd: "/home/runner/proj",
                  validation: { action: "check", env: { TZ: "Asia/Tokyo" } },
                },
              ],
              truncated: false,
            },
          });
        }
        if (body.tool === "review_changes") {
          return new Response(
            JSON.stringify({
              status: 403,
              error: "Denied from 192.168.1.50 in Asia/Tokyo at /home/runner/proj/src/a.ts",
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return Response.json({ success: true, output: {} });
      },
    ),
);

it.effect(
  "allows one exact plain-HTTP IP origin for managed Hub internal binding without loosening user endpoints",
  () =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const tailscaleOrigin = "http://100.73.34.20:18420";

        // User-entered plain HTTP non-loopback IP stays rejected.
        assert.equal(
          (yield* Effect.flip(
            workspace.configure({
              action: "update",
              endpoint: tailscaleOrigin,
              pat: Redacted.make("wc_pat_tailscale_123456"),
            }),
          )).reason,
          "invalid_endpoint",
        );

        // Non-IP hostname and mismatched internal origins stay rejected even with allowInternalOrigin.
        assert.equal(
          (yield* Effect.flip(
            workspace.configure(
              {
                action: "update",
                endpoint: "http://hub.internal:18420",
                pat: Redacted.make("wc_pat_tailscale_123456"),
              },
              { allowInternalOrigin: "http://hub.internal:18420" },
            ),
          )).reason,
          "invalid_endpoint",
        );
        assert.equal(
          (yield* Effect.flip(
            workspace.configure(
              {
                action: "update",
                endpoint: "http://100.73.34.99:18420",
                pat: Redacted.make("wc_pat_tailscale_123456"),
              },
              { allowInternalOrigin: tailscaleOrigin },
            ),
          )).reason,
          "invalid_endpoint",
        );

        // Managed Hub internal binding for the exact IP origin succeeds.
        const bound = yield* workspace.configure(
          {
            action: "update",
            endpoint: tailscaleOrigin,
            pat: Redacted.make("wc_pat_tailscale_123456"),
          },
          { allowInternalOrigin: tailscaleOrigin },
        );
        assert.isTrue(bound.configured);
        assert.equal(bound.endpoint, tailscaleOrigin);
        assert.isTrue(bound.patConfigured);
        assert.isNull(bound.configIssue);

        // A subsequent user-entered update to the same IP without allowInternalOrigin is still rejected.
        assert.equal(
          (yield* Effect.flip(
            workspace.configure({
              action: "update",
              endpoint: tailscaleOrigin,
            }),
          )).reason,
          "invalid_endpoint",
        );

        // Switching to an external HTTPS origin revokes the internal HTTP exception.
        yield* workspace.configure({
          action: "update",
          endpoint: "https://external.invalid",
          pat: Redacted.make("wc_pat_external_123456"),
        });
        yield* fs.writeFileString(
          path.join(stateDir, "remote-workspace.json"),
          JSON.stringify({ url: tailscaleOrigin, projects: {} }),
          { mode: 0o600 },
        );
        assert.isFalse((yield* workspace.getStatus()).configured);

        // Cold reload succeeds only when private hub-config.json matches the exact managed Hub IP+port.
        yield* fs.makeDirectory(path.join(stateDir, "webcodex"), { recursive: true });
        yield* fs.writeFileString(
          path.join(stateDir, "webcodex", "hub-config.json"),
          JSON.stringify({
            enabled: true,
            useManagedHub: true,
            listenHost: "100.73.34.20",
            port: 18420,
            runnerAdvertiseUrl: null,
            username: "t3code",
          }),
          { mode: 0o600 },
        );
        yield* fs.writeFileString(
          path.join(stateDir, "remote-workspace.json"),
          JSON.stringify({ url: tailscaleOrigin, projects: {} }),
          { mode: 0o600 },
        );
        const reloaded = yield* workspace.getStatus();
        assert.equal(reloaded.endpoint, tailscaleOrigin);
      }),
      async () => assert.fail("unexpected WebCodex request"),
    ),
);
