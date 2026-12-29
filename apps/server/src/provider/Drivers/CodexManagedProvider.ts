import {
  ProviderDriverKind,
  ProviderSetupError,
  TextGenerationError,
  type CodexSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { chatGptModels } from "../CodexChatGptModels.ts";
import { makeCodexManagedRuntime } from "../CodexManagedRuntime.ts";
import { ProviderDriverError } from "../Errors.ts";
import { createCodexAdapterV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  checkCodexProviderStatus,
  makePendingCodexProvider,
  probeCodexSkillsForCwd,
} from "../CodexProvider.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { resolveProviderCommandPath } from "@t3tools/provider-core/server/maintenanceResolver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  type ProviderDriverCreateInput,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { codexContinuationIdentity } from "./CodexHomeLayout.ts";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { isProviderAuthExpiredError } from "../providerAuthExpiry.ts";
import { HttpClient } from "effect/http";
const DRIVER = ProviderDriverKind.make("codex");

export const makeManagedCodexProvider = Effect.fn("makeManagedCodexProvider")(function* (
  input: ProviderDriverCreateInput<CodexSettings>,
) {
  const { instanceId, enabled, displayName, accentColor, config } = input;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const mergedEnvironment = yield* mergeProviderInstanceEnvironment("codex", input.environment);
  const runtime = yield* makeCodexManagedRuntime({
    instanceId,
    enabled,
    config,
    environment: mergedEnvironment,
  });
  const continuationIdentity = codexContinuationIdentity(runtime.homeLayout);
  const stamp = withInstanceIdentity({
    instanceId,
    driverKind: DRIVER,
    displayName,
    accentColor,
    continuationGroupKey: continuationIdentity.continuationKey,
  });
  const setup = { canAuthenticate: true, canInstall: true };
  const runtimePaths = {
    homePath: runtime.homeLayout.sharedHomePath,
    shadowHomePath: runtime.homeLayout.mode === "authOverlay" ? runtime.homePath : null,
  };
  const pending = makePendingCodexProvider({ ...config, enabled, customModels: [] }).pipe(
    Effect.map((draft) =>
      stamp({
        ...draft,
        models: [],
        setup,
        runtimePaths,
      }),
    ),
  );
  const expiredProfileKeyRef = yield* Ref.make<string | null>(null);
  type PendingCheckCommit =
    | { readonly kind: "disabled" }
    | { readonly kind: "uninstalled" }
    | {
        readonly kind: "unauthenticated";
        readonly expectedProfileKey: string | null;
      }
    | {
        readonly kind: "profile_result";
        readonly expectedProfileKey: string;
        readonly nextExpiredProfileKey: string | null;
      };
  const pendingCheckCommitRef = yield* Ref.make<PendingCheckCommit>({ kind: "disabled" });
  const check = Effect.gen(function* () {
    yield* Ref.set(pendingCheckCommitRef, { kind: "disabled" });
    const base = yield* pending;
    if (!enabled) return base;
    const executable = yield* runtime.installation.resolve().pipe(Effect.option);
    if (Option.isNone(executable)) {
      yield* Ref.set(pendingCheckCommitRef, { kind: "uninstalled" });
      return {
        ...base,
        installed: false,
        models: [],
        message: "Set up Codex to get started.",
        auth: { status: "unauthenticated" as const },
      };
    }
    const saved = yield* runtime.auth.read.pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(saved) && !saved.value.scopes.includes("chatgpt.tokens.use.direct")) {
      const savedKey = yield* runtime.auth.profileKey(saved.value);
      yield* Ref.set(pendingCheckCommitRef, {
        kind: "unauthenticated",
        expectedProfileKey: savedKey,
      });
      return {
        ...base,
        installed: true,
        version: executable.value.version,
        models: [],
        message:
          "Signed in with ChatGPT, but token sharing is disabled. Sign in again and enable token sharing, or use another provider.",
        auth: {
          status: "unauthenticated" as const,
          label: "ChatGPT",
          ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
        },
      };
    }
    if (Option.isNone(saved)) {
      yield* Ref.set(pendingCheckCommitRef, {
        kind: "unauthenticated",
        expectedProfileKey: null,
      });
      return {
        ...base,
        installed: true,
        version: executable.value.version,
        models: [],
        message: "Sign in with ChatGPT to use Codex.",
        auth: { status: "unauthenticated" as const },
      };
    }
    const usageLimits = {
      checkedAt: base.checkedAt,
      windows: [],
      unavailable: {
        reason: "unsupported" as const,
        message:
          "ChatGPT tracks subscription usage across connected apps. Open Usage settings with the account you connected to Codex.",
      },
      externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
    };
    const managedAuth = {
      subscriptionSharing: true,
      profileId: saved.value.clientId,
      status: "authenticated" as const,
      type: "chatgpt",
      label: "ChatGPT",
      ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
    };
    let requestProfileKey = yield* runtime.auth.profileKey(saved.value);
    return yield* runtime.auth.controller.withAccess!(
      Effect.gen(function* () {
        const effective = yield* runtime.resolve;
        requestProfileKey = effective.revision;
        const draft = yield* checkCodexProviderStatus(
          effective.config,
          undefined,
          effective.environment,
          managedAuth,
        );
        const credentials = yield* runtime.auth.access;
        // Another server can replace the saved profile while the native probe runs.
        // Never send that account's token with the launch profile's catalog labels.
        if (
          (yield* runtime.auth.profileKey(credentials)) !== effective.revision ||
          (yield* runtime.auth.profileKey(saved.value)) !== effective.revision
        )
          return yield* new ProviderSetupError({
            instanceId,
            operation: "models",
            detail: "The ChatGPT connection changed while checking Codex. Retry.",
          });
        const models = yield* chatGptModels(credentials.accessToken, draft.models).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
        );
        const authExpired = draft.auth.status === "unauthenticated";
        yield* Ref.set(pendingCheckCommitRef, {
          kind: "profile_result",
          expectedProfileKey: requestProfileKey,
          nextExpiredProfileKey: authExpired ? requestProfileKey : null,
        });
        return { ...draft, models };
      }),
    ).pipe(
      Effect.map((draft) => {
        const authExpired = draft.auth.status === "unauthenticated";
        return stamp({
          ...draft,
          auth: authExpired ? { ...managedAuth, status: "unauthenticated" as const } : managedAuth,
          version: draft.version ?? executable.value.version,
          ...(authExpired ? {} : { usageLimits }),
          models: draft.models.map((model) => ({
            ...model,
            ...(model.capabilities
              ? {
                  capabilities: {
                    ...model.capabilities,
                    optionDescriptors: (model.capabilities.optionDescriptors ?? []).filter(
                      (option) => option.id !== "serviceTier",
                    ),
                  },
                }
              : {}),
          })),
          setup,
          runtimePaths,
          ...(draft.slashCommands
            ? {
                slashCommands: draft.slashCommands.filter((command) => command.name !== "feedback"),
              }
            : {}),
        });
      }),
      Effect.catch((error) => {
        const directAuthExpired = isProviderAuthExpiredError(error);
        return runtime.auth.read.pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.flatMap((current) =>
            Effect.gen(function* () {
              const currentKey = Option.isSome(current)
                ? yield* runtime.auth.profileKey(current.value)
                : null;
              const sameProfile = currentKey !== null && currentKey === requestProfileKey;
              const rememberedExpiredKey = yield* Ref.get(expiredProfileKeyRef);
              const nextExpiredProfileKey =
                directAuthExpired && sameProfile
                  ? requestProfileKey
                  : currentKey === null ||
                      (rememberedExpiredKey !== null && rememberedExpiredKey !== currentKey)
                    ? null
                    : rememberedExpiredKey;
              const authExpired =
                (directAuthExpired && sameProfile) ||
                (currentKey !== null && nextExpiredProfileKey === currentKey);
              const hasDirectSharing =
                Option.isSome(current) &&
                current.value.scopes.includes("chatgpt.tokens.use.direct");
              yield* Ref.set(
                pendingCheckCommitRef,
                currentKey !== null && hasDirectSharing
                  ? {
                      kind: "profile_result",
                      expectedProfileKey: currentKey,
                      nextExpiredProfileKey,
                    }
                  : {
                      kind: "unauthenticated",
                      expectedProfileKey: currentKey,
                    },
              );
              return {
                ...base,
                installed: true,
                version: executable.value.version,
                models: [],
                ...(authExpired ? { status: "error" as const } : {}),
                auth: {
                  status:
                    !authExpired && hasDirectSharing
                      ? ("authenticated" as const)
                      : ("unauthenticated" as const),
                  label: "ChatGPT",
                  ...(hasDirectSharing
                    ? { subscriptionSharing: true, profileId: current.value.clientId }
                    : {}),
                  ...(Option.isSome(current) && current.value.email?.trim()
                    ? { email: current.value.email.trim() }
                    : {}),
                },
                ...(!authExpired && hasDirectSharing ? { usageLimits } : {}),
                message: authExpired
                  ? "Codex authentication expired or was revoked. Re-authenticate to refresh credentials."
                  : "Could not check Codex right now. Retry, or reconnect in provider settings.",
              };
            }),
          ),
        );
      }),
      Effect.scoped,
    );
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const commitCheckedSnapshot = Effect.fn("CodexManagedProvider.commitCheckedSnapshot")(function* <
    A,
    E,
  >(_probed: unknown, commit: Effect.Effect<A, E>) {
    const pendingCommit = yield* Ref.getAndSet(pendingCheckCommitRef, {
      kind: "disabled",
    });
    if (pendingCommit.kind === "disabled") {
      return { _tag: "committed" as const, value: yield* commit };
    }
    return yield* runtime.auth.controller.withAccess!(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (pendingCommit.kind === "uninstalled") {
            return { _tag: "committed" as const, value: yield* commit };
          }
          const latestSaved = yield* runtime.auth.read.pipe(
            Effect.orElseSucceed(() => Option.none()),
          );
          const latestHasDirectSharing =
            Option.isSome(latestSaved) &&
            latestSaved.value.scopes.includes("chatgpt.tokens.use.direct");
          const latestKey = Option.isSome(latestSaved)
            ? yield* runtime.auth.profileKey(latestSaved.value)
            : null;
          if (pendingCommit.kind === "unauthenticated") {
            if (latestHasDirectSharing || latestKey !== pendingCommit.expectedProfileKey) {
              return { _tag: "retry" as const };
            }
            yield* Ref.set(expiredProfileKeyRef, null);
            return { _tag: "committed" as const, value: yield* commit };
          }
          if (!latestHasDirectSharing || latestKey !== pendingCommit.expectedProfileKey) {
            return { _tag: "retry" as const };
          }
          yield* Ref.set(expiredProfileKeyRef, pendingCommit.nextExpiredProfileKey);
          return { _tag: "committed" as const, value: yield* commit };
        }),
      ),
    ).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => ({ _tag: "discarded" as const })),
    );
  });
  const snapshot = yield* makeManagedServerProvider({
    resolveMaintenance: () =>
      runtime.installation.state.pipe(
        Effect.flatMap((state) => {
          if (state.source !== "local" || !state.executablePath) {
            return Effect.succeed({ provider: DRIVER, packageName: null, update: null });
          }
          const executablePath = state.executablePath;
          return resolveProviderCommandPath({
            binaryPath: executablePath,
            packageName: "@openai/codex",
            env: mergedEnvironment,
            provider: DRIVER,
            miseTool: "codex",
          }).pipe(
            Effect.map((commandPath) => ({
              provider: DRIVER,
              packageName: null,
              update: null,
              ...(commandPath !== undefined ? { installPath: executablePath, commandPath } : {}),
            })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
        }),
      ),
    getSettings: host.settings.get,
    streamSettings: host.settings.changes,
    haveSettingsChanged: () => false,
    initialSnapshot: () => pending,
    checkProvider: check,
    // Verify saved credentials and commit/publish the snapshot inside the same auth-access boundary
    // so a concurrent logout or account switch cannot interleave between check and publication.
    commitCheckedSnapshot,
    ...(input.quotaAllowed === undefined ? {} : { quotaAllowed: input.quotaAllowed }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId,
          detail: "Could not prepare managed Codex.",
          cause,
        }),
    ),
  );
  yield* runtime.auth.controller.subscribe("managed-codex-snapshot").pipe(
    Stream.filter((state) => ["idle", "succeeded", "failed", "cancelled"].includes(state.phase)),
    // Sign-out interrupts in-flight probes; keep listening for its subsequent idle refresh.
    Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
    Effect.forkScoped,
  );
  const resolveRuntime = runtime.auth.controller.withAccess!(runtime.resolve);
  // Launch settings bind the refresh command to the signed-in profile. The registry
  // already wraps openSession in withAccess, so resolve without re-entering it.
  const models = snapshot.getSnapshot.pipe(Effect.map((value) => value.models));
  const orchestrationAdapter = yield* createCodexAdapterV2(input, {
    onUsageLimits: (update) => snapshot.applyUsageLimits(update),
    ...(input.quotaAllowed === undefined ? {} : { quotaAllowed: input.quotaAllowed }),
    models,
    resolveRuntime: runtime.resolve,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId,
          detail: "Failed to build Codex orchestration adapter.",
          cause,
        }),
    ),
  );
  const nativeGeneration = yield* makeCodexTextGeneration(
    config,
    undefined,
    models,
    resolveRuntime,
  );
  const protect = <A>(operation: string, effect: Effect.Effect<A, TextGenerationError>) =>
    runtime.auth.controller.withAccess!(effect).pipe(
      Effect.scoped,
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "detail" in cause ? cause.detail : "Codex text generation failed.",
          }),
      ),
    );
  const textGeneration: ProviderInstance["textGeneration"] = {
    generateCommitMessage: (value) =>
      protect("generateCommitMessage", nativeGeneration.generateCommitMessage(value)),
    generatePrContent: (value) =>
      protect("generatePrContent", nativeGeneration.generatePrContent(value)),
    generateBranchName: (value) =>
      protect("generateBranchName", nativeGeneration.generateBranchName(value)),
    generateThreadTitle: (value) =>
      protect("generateThreadTitle", nativeGeneration.generateThreadTitle(value)),
    generateReviewGuide: (value) =>
      protect("generateReviewGuide", nativeGeneration.generateReviewGuide(value)),
    generateTranscriptionPostProcessing: (value) =>
      protect(
        "generateTranscriptionPostProcessing",
        nativeGeneration.generateTranscriptionPostProcessing(value),
      ),
  };
  return {
    instanceId,
    driverKind: DRIVER,
    continuationIdentity,
    displayName,
    accentColor,
    enabled,
    snapshot,
    orchestrationAdapter,
    textGeneration,
    auth: runtime.auth.controller,
    snapshotForCwd: (cwd: string) =>
      enabled
        ? resolveRuntime.pipe(
            Effect.matchEffect({
              // Signed-out snapshots have an empty inventory; a signed-in runtime failure must fail the scan.
              onFailure: (cause) =>
                snapshot.getSnapshot.pipe(
                  Effect.filterOrFail(
                    (machine) => machine.auth.status === "unauthenticated",
                    () => cause,
                  ),
                ),
              onSuccess: (effective) =>
                probeCodexSkillsForCwd({
                  binaryPath: effective.config.binaryPath,
                  homePath: effective.config.homePath,
                  launchArgs: effective.config.launchArgs,
                  cwd,
                  environment: effective.environment,
                }).pipe(
                  Effect.flatMap((skills) =>
                    snapshot.getSnapshot.pipe(Effect.map((draft) => ({ ...draft, skills }))),
                  ),
                ),
            }),
            Effect.scoped,
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            // Fail instead of returning machine inventory, which the registry would publish as workspace inventory.
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          )
        : snapshot.getSnapshot,
  } satisfies ProviderInstance;
});
