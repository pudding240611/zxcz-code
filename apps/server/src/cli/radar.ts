import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ORCHESTRATION_PROTOCOL_VERSION,
  UpstreamRadarListSourcesInput,
  UpstreamRadarScanInput,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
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
  ThreadUsageError,
} from "./thread.ts";

const makeClient = RpcClient.make(WsRpcGroup);

const withRadar = Effect.fn("cli.radar.withRadar")(function* <A, E>(
  flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  call: (client: Effect.Success<typeof makeClient>) => Effect.Effect<A, E>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  const { origin } = runtimeState.value;
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;

  return yield* Effect.gen(function* () {
    const server = yield* RunningServer.serverClient(origin, scopes, "radar-cli");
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
      () => new ThreadUsageError({ detail: "Invalid radar command arguments. See --help." }),
    ),
  );

const common = {
  ...projectLocationFlags,
  projectId: Flag.String("project").pipe(Flag.withDescription("Registered project ID.")),
  json: jsonFlag,
};

const sources = Command.make("sources", common).pipe(
  Command.withDescription("List discovered upstream git remotes and scan cursors."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decode(UpstreamRadarListSourcesInput, { projectId: flags.projectId });
      const result = yield* withRadar(
        flags,
        [AuthFilesystemReadScope, AuthOrchestrationReadScope],
        (client) => client[WS_METHODS.upstreamRadarListSources](input),
      );
      if (flags.json) return yield* printJson(result);
      if (result.sources.length === 0) {
        yield* Console.log("No upstream remotes found.");
        return;
      }
      for (const source of result.sources) {
        const cursor = source.lastScannedSha ? source.lastScannedSha.slice(0, 12) : "never scanned";
        yield* Console.log(
          `${source.sourceKey}\t${source.branchRef}\t${cursor}\t${source.remoteUrl}`,
        );
      }
    }).pipe(reportThreadErrors),
  ),
);

const scan = Command.make("scan", {
  ...common,
  sourceKey: Flag.String("source").pipe(
    Flag.withDescription("Optional remote key to scan."),
    Flag.optional,
  ),
  fetch: Flag.Boolean("fetch").pipe(
    Flag.withDescription("Fetch remotes before scanning."),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Preview candidates without submitting proposals or updating cursors."),
    Flag.withDefault(false),
  ),
  maxCommits: Flag.Int("max-commits").pipe(
    Flag.withDescription("Maximum commits per remote (1 to 100)."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Scan upstream git remotes and ingest scored optimization proposals."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decode(UpstreamRadarScanInput, {
        projectId: flags.projectId,
        ...(Option.isSome(flags.sourceKey) ? { sourceKey: flags.sourceKey.value } : {}),
        ...(flags.fetch ? { fetch: true } : {}),
        ...(flags.dryRun ? { dryRun: true } : {}),
        ...(Option.isSome(flags.maxCommits) ? { maxCommits: flags.maxCommits.value } : {}),
      });
      const result = yield* withRadar(
        flags,
        [AuthFilesystemReadScope, AuthOrchestrationOperateScope],
        (client) => client[WS_METHODS.upstreamRadarScan](input),
      );
      if (flags.json) return yield* printJson(result);
      yield* Console.log(
        `${result.dryRun ? "Dry run" : "Scanned"} ${result.scannedSources.length} source(s): ${result.candidates.length} candidate(s), ${result.createdCount} created, ${result.duplicateCount} duplicate.${result.truncated ? " More commits remain; run scan again." : ""}`,
      );
      if (result.failedSources && result.failedSources.length > 0) {
        yield* Console.log(`Failed sources: ${result.failedSources.join(", ")}`);
      }
      for (const candidate of result.candidates) {
        yield* Console.log(
          `${candidate.sha.slice(0, 10)}\t${candidate.category}\t${candidate.score}\t${candidate.outcome ?? "candidate"}\t${candidate.subject}`,
        );
      }
    }).pipe(reportThreadErrors),
  ),
);

export const radarCommand = Command.make("radar").pipe(
  Command.withDescription("Scan upstream git remotes for optimization proposal candidates."),
  Command.withSubcommands([sources, scan]),
);
