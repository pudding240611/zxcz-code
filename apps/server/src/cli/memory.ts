import {
  clientRpcRequiredScopes,
  EnvironmentHttpApi,
  MemoryArchiveInput,
  MemoryConfidence,
  MemoryConsolidateInput,
  MemoryGetInput,
  MemoryGetPolicyInput,
  MemoryKind,
  MemoryListInput,
  MemoryRecallMode,
  MemoryRestoreInput,
  MemorySaveInput,
  MemorySearchInput,
  MemorySetPolicyInput,
  MemoryStatus,
  MemoryUpdateInput,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
  WsRpcGroup,
  type MemoryDetail,
  type MemoryListResult,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadUsageError,
} from "./thread.ts";

const makeClient = RpcClient.make(WsRpcGroup);

const withMemory = Effect.fn("cli.memory.withMemory")(function* <A, E>(
  flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
  method: string,
  call: (client: Effect.Success<typeof makeClient>) => Effect.Effect<A, E>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: flags.json,
    prepareDirectories: false,
  });
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  const { origin } = runtimeState.value;
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  const descriptor = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin }).pipe(
    Effect.flatMap((client) => client.metadata.descriptor()),
    Effect.provide(FetchHttpClient.layer),
    Effect.timeout("10 seconds"),
    Effect.mapError((cause) => new ThreadServerUnreachableError({ origin, cause })),
  );
  if (!descriptor.capabilities.crossProjectMemory) {
    return yield* new ThreadUsageError({
      detail: "The running server does not support cross-project memory.",
    });
  }

  return yield* Effect.gen(function* () {
    const server = yield* RunningServer.serverClient(
      origin,
      clientRpcRequiredScopes(method, undefined),
      "memory-cli",
    );
    const ticket = yield* server.auth.webSocketTicket({ headers: {} });
    const url = new URL("/ws", origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
    url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
    const protocol = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
      Layer.provide(
        Socket.layerWebSocket(url.href).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
      ),
      Layer.provide(RpcSerialization.layerJson),
    );
    return yield* Effect.flatMap(makeClient, call).pipe(Effect.provide(protocol));
  }).pipe(
    Effect.timeout("50 seconds"),
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

const decode = <A>(schema: Schema.Decoder<A>, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      () => new ThreadUsageError({ detail: "Invalid memory command arguments. See --help." }),
    ),
  );

const maxInputBytes = 21_600;
const readContent = Effect.fn("cli.memory.readContent")(function* (from: string) {
  const bytes =
    from === "-"
      ? (yield* Stdio.Stdio).stdin
      : (yield* FileSystem.FileSystem).stream(from, { bytesToRead: maxInputBytes + 1 });
  const limitError = new ThreadUsageError({
    detail: "Memory content exceeds the input size limit.",
  });
  const chunks: Uint8Array[] = [];
  const size = yield* bytes.pipe(
    Stream.runFoldEffect(
      () => 0,
      (total, chunk) => {
        if (total + chunk.length > maxInputBytes) return Effect.fail(limitError);
        chunks.push(chunk);
        return Effect.succeed(total + chunk.length);
      },
    ),
    Effect.catchTags({
      PlatformError: () =>
        Effect.fail(new ThreadUsageError({ detail: "Could not read memory content." })),
    }),
  );
  const input = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    input.set(chunk, offset);
    offset += chunk.length;
  }
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(input),
    catch: () => new ThreadUsageError({ detail: "Memory content must be valid UTF-8." }),
  });
});

const optionFields = (options: Record<string, Option.Option<unknown>>) =>
  Object.fromEntries(
    Object.entries(options).flatMap(([key, value]) =>
      Option.isSome(value) ? [[key, value.value]] : [],
    ),
  );

const common = { ...projectLocationFlags, json: jsonFlag };
const project = Flag.String("project").pipe(
  Flag.withDescription("Registered project ID."),
  Flag.optional,
);
const scopeFlags = { global: Flag.Boolean("global").pipe(Flag.withDefault(false)), project };
const scope = Effect.fn("cli.memory.scope")(function* (
  flags: { global: boolean; project: Option.Option<string> },
  explicit = false,
) {
  if (
    (flags.global && Option.isSome(flags.project)) ||
    (explicit && !flags.global && Option.isNone(flags.project))
  ) {
    return yield* new ThreadUsageError({ detail: "Choose one of --global or --project <id>." });
  }
  return Option.isSome(flags.project)
    ? ({ scope: "project", projectId: flags.project.value } as const)
    : ({ scope: "global" } as const);
});
const policyScope = (projectId: Option.Option<string>) =>
  Option.isSome(projectId)
    ? ({ scope: "project", projectId: projectId.value } as const)
    : ({ scope: "environment" } as const);
const kind = Flag.Literals("kind", MemoryKind.literals);
const file = Flag.String("file").pipe(
  Flag.withDescription("Read note content from a UTF-8 file. Use - for stdin."),
  Flag.optional,
);
const topics = Flag.String("topic").pipe(Flag.atMost(8));
const pinned = Flag.Literals("pinned", ["true", "false"]).pipe(Flag.optional);
const confidence = Flag.Literals("confidence", MemoryConfidence.literals).pipe(Flag.optional);
const id = Argument.String("memory-id");
const expectedRevision = Flag.Int("if-revision").pipe(Flag.withDescription("Current revision."));
const filterFlags = {
  ...common,
  ...scopeFlags,
  kind: kind.pipe(Flag.optional),
  status: Flag.Literals("status", MemoryStatus.literals).pipe(Flag.optional),
  topic: Flag.String("topic").pipe(Flag.optional),
  limit: Flag.Int("limit").pipe(Flag.optional),
  cursor: Flag.String("cursor").pipe(Flag.optional),
};

const terminalText = (text: string) =>
  text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) =>
    char === "\n" || char === "\t" ? char : "",
  );
const printList = Effect.fn("cli.memory.printList")(function* (
  result: MemoryListResult,
  json: boolean,
) {
  if (json) return yield* printJson(result);
  for (const row of result.memories) {
    yield* Console.log(
      row.id,
      row.status,
      row.revision,
      terminalText(row.title).replace(/\s+/gu, " "),
    );
  }
  if (result.nextCursor !== null) yield* Console.log("Next cursor", result.nextCursor);
});

const printMutation = (result: MemoryDetail, json: boolean) =>
  json ? printJson(result) : Console.log(result.id, result.status, result.revision);

const list = Command.make("list", filterFlags).pipe(
  Command.withDescription("List memories in a scope. Defaults to global."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { kind, status, topic, limit, cursor } = flags;
      const input = yield* decode(MemoryListInput, {
        ...(yield* scope(flags)),
        ...optionFields({ kind, status, topic, limit, cursor }),
      });
      const result = yield* withMemory(flags, WS_METHODS.memoryList, (client) =>
        client[WS_METHODS.memoryList](input),
      );
      yield* printList(result, flags.json);
    }).pipe(reportThreadErrors),
  ),
);

const search = Command.make("search", { ...filterFlags, query: Argument.String("query") }).pipe(
  Command.withDescription("Search memories in a scope. Defaults to global."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { kind, status, topic, limit, cursor } = flags;
      const input = yield* decode(MemorySearchInput, {
        ...(yield* scope(flags)),
        query: flags.query,
        ...optionFields({ kind, status, topic, limit, cursor }),
      });
      const result = yield* withMemory(flags, WS_METHODS.memorySearch, (client) =>
        client[WS_METHODS.memorySearch](input),
      );
      yield* printList(result, flags.json);
      if (result.approximate && !flags.json)
        yield* Console.log("Refine your query for more precise results.");
    }).pipe(reportThreadErrors),
  ),
);

const get = Command.make("get", { ...common, id }).pipe(
  Command.withDescription("Read a memory by ID."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decode(MemoryGetInput, { id: flags.id });
      const result = yield* withMemory(flags, WS_METHODS.memoryGet, (client) =>
        client[WS_METHODS.memoryGet](input),
      );
      if (flags.json) return yield* printJson(result);
      yield* Console.log(
        terminalText(result.title),
        `(${result.status}, revision ${result.revision})`,
      );
      yield* Console.log(terminalText(result.content));
    }).pipe(reportThreadErrors),
  ),
);

const save = Command.make("save", {
  ...common,
  ...scopeFlags,
  kind,
  file,
  topics,
  pinned,
  confidence,
  title: Flag.String("title"),
  supersedes: Flag.String("supersedes").pipe(Flag.optional),
  expectedRevision: expectedRevision.pipe(Flag.optional),
}).pipe(
  Command.withDescription("Save a memory. Reads stdin when --file is omitted."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const target = yield* scope(flags, true);
      if (Option.isSome(flags.supersedes) !== Option.isSome(flags.expectedRevision)) {
        return yield* new ThreadUsageError({
          detail: "Use --supersedes and --if-revision together.",
        });
      }
      const input = yield* decode(MemorySaveInput, {
        ...target,
        kind: flags.kind,
        title: flags.title,
        content: yield* readContent(Option.getOrElse(flags.file, () => "-")),
        topics: flags.topics,
        ...optionFields({
          pinned: Option.map(flags.pinned, (value) => value === "true"),
          confidence: flags.confidence,
        }),
        ...(Option.isSome(flags.supersedes) && Option.isSome(flags.expectedRevision)
          ? {
              supersedes: {
                id: flags.supersedes.value,
                expectedRevision: flags.expectedRevision.value,
              },
            }
          : {}),
      });
      const result = yield* withMemory(flags, WS_METHODS.memorySave, (client) =>
        client[WS_METHODS.memorySave](input),
      );
      yield* flags.json
        ? printJson(result)
        : Console.log(result.memory.id, result.outcome, result.memory.revision);
    }).pipe(reportThreadErrors),
  ),
);

const update = Command.make("update", {
  ...common,
  id,
  expectedRevision,
  file,
  topics,
  pinned,
  confidence,
  title: Flag.String("title").pipe(Flag.optional),
  kind: kind.pipe(Flag.optional),
  clearTopics: Flag.Boolean("clear-topics").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Edit an active memory. Use --file - to replace its content from stdin."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.clearTopics && flags.topics.length > 0) {
        return yield* new ThreadUsageError({ detail: "Use either --clear-topics or --topic." });
      }
      const patch = {
        ...optionFields({
          title: flags.title,
          kind: flags.kind,
          confidence: flags.confidence,
          pinned: Option.map(flags.pinned, (value) => value === "true"),
        }),
        ...(flags.clearTopics || flags.topics.length > 0 ? { topics: flags.topics } : {}),
        ...(Option.isSome(flags.file) ? { content: yield* readContent(flags.file.value) } : {}),
      };
      if (Object.keys(patch).length === 0) {
        return yield* new ThreadUsageError({ detail: "Specify a field to update." });
      }
      const input = yield* decode(MemoryUpdateInput, {
        id: flags.id,
        expectedRevision: flags.expectedRevision,
        patch,
      });
      const result = yield* withMemory(flags, WS_METHODS.memoryUpdate, (client) =>
        client[WS_METHODS.memoryUpdate](input),
      );
      yield* printMutation(result, flags.json);
    }).pipe(reportThreadErrors),
  ),
);

const changeStatus = (name: "archive" | "restore") => {
  const method = name === "archive" ? WS_METHODS.memoryArchive : WS_METHODS.memoryRestore;
  const schema = name === "archive" ? MemoryArchiveInput : MemoryRestoreInput;
  return Command.make(name, { ...common, id, expectedRevision }).pipe(
    Command.withDescription(
      name === "archive" ? "Archive a memory." : "Restore an archived memory.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const input = yield* decode(schema, {
          id: flags.id,
          expectedRevision: flags.expectedRevision,
        });
        const result = yield* withMemory(flags, method, (client) => client[method](input));
        yield* printMutation(result, flags.json);
      }).pipe(reportThreadErrors),
    ),
  );
};

const policyGet = Command.make("get", { ...common, project }).pipe(
  Command.withDescription("Read environment policy or policy for a registered project."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decode(MemoryGetPolicyInput, policyScope(flags.project));
      yield* printJson(
        yield* withMemory(flags, WS_METHODS.memoryGetPolicy, (client) =>
          client[WS_METHODS.memoryGetPolicy](input),
        ),
      );
    }).pipe(reportThreadErrors),
  ),
);

const booleanChoice = (name: string) => Flag.Literals(name, ["true", "false"]).pipe(Flag.optional);
const policySet = Command.make("set", {
  ...common,
  project,
  expectedRevision,
  agentsEnabled: booleanChoice("agents-enabled"),
  strictProjectIsolation: booleanChoice("strict-project-isolation"),
  allowAgentWrites: booleanChoice("allow-agent-writes"),
  recallMode: Flag.Literals("recall-mode", MemoryRecallMode.literals).pipe(Flag.optional),
}).pipe(
  Command.withDescription("Change environment policy or policy for a registered project."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const envFields = {
        agentsEnabled: Option.map(flags.agentsEnabled, (value) => value === "true"),
        strictProjectIsolation: Option.map(
          flags.strictProjectIsolation,
          (value) => value === "true",
        ),
      };
      const projectFields = {
        recallMode: flags.recallMode,
        allowAgentWrites: Option.map(flags.allowAgentWrites, (value) => value === "true"),
      };
      const target = policyScope(flags.project);
      const patch = optionFields(target.scope === "project" ? projectFields : envFields);
      if (
        Object.keys(patch).length === 0 ||
        Object.values(target.scope === "project" ? envFields : projectFields).some(
          (value) => value._tag === "Some",
        )
      ) {
        return yield* new ThreadUsageError({ detail: "Set policy fields for the selected scope." });
      }
      const input = yield* decode(MemorySetPolicyInput, {
        ...target,
        expectedRevision: flags.expectedRevision,
        patch,
      });
      yield* printJson(
        yield* withMemory(flags, WS_METHODS.memorySetPolicy, (client) =>
          client[WS_METHODS.memorySetPolicy](input),
        ),
      );
    }).pipe(reportThreadErrors),
  ),
);

const policy = Command.make("policy").pipe(Command.withSubcommands([policyGet, policySet]));

const consolidate = Command.make("consolidate", {
  ...common,
  ...scopeFlags,
  kind: kind.pipe(Flag.optional),
  dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Cluster and consolidate overlapping unpinned memories."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const target = yield* scope(flags, true);
      const input = yield* decode(MemoryConsolidateInput, {
        ...target,
        ...(Option.isSome(flags.kind) ? { kind: flags.kind.value } : {}),
        ...(flags.dryRun ? { dryRun: true } : {}),
      });
      const result = yield* withMemory(flags, WS_METHODS.memoryConsolidate, (client) =>
        client[WS_METHODS.memoryConsolidate](input),
      );
      if (flags.json) return yield* printJson(result);
      yield* Console.log(
        `${result.dryRun ? "dry-run" : "consolidated"}: ${result.clusters.length} clusters, ${result.archivedCount} archived, ${result.createdCount} created`,
      );
      if (!result.dryRun) {
        for (const cluster of result.clusters) {
          yield* Console.log(
            `${cluster.sourceIds.join(",")} -> ${cluster.consolidatedId ?? "none"}`,
          );
        }
      }
    }).pipe(reportThreadErrors),
  ),
);

export const memoryCommand = Command.make("memory").pipe(
  Command.withDescription("Manage the running environment's memory."),
  Command.withSubcommands([
    list,
    search,
    get,
    save,
    update,
    changeStatus("archive"),
    changeStatus("restore"),
    consolidate,
    policy,
  ]),
);
