import * as NodeUtil from "node:util";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProposalsSubmitScope,
  AuthTerminalOperateScope,
  OptimizationProposalDisposition,
  OptimizationProposalGetInput,
  OptimizationProposalListInput,
  OptimizationProposalMuseSource,
  OptimizationProposalPullMuseInput,
  OptimizationProposalSubmitInput,
  OptimizationProposalTriageInput,
  ORCHESTRATION_PROTOCOL_VERSION,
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
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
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

const withProposals = Effect.fn("cli.proposals.withProposals")(function* <A, E>(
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
    const server = yield* RunningServer.serverClient(origin, scopes, "proposals-cli");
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
      () => new ThreadUsageError({ detail: "Invalid proposal command arguments. See --help." }),
    ),
  );

const common = {
  ...projectLocationFlags,
  projectId: Flag.String("project").pipe(Flag.withDescription("Registered project ID.")),
  json: jsonFlag,
};
const proposalId = Argument.String("proposal-id");
const priorityFlag = Flag.Int("priority").pipe(
  Flag.withDescription("Proposal priority from 0 (normal) to 3 (highest)."),
  Flag.optional,
);
const disposition = (name: string) => Flag.Literals(name, OptimizationProposalDisposition.literals);

const submit = Command.make("submit", {
  ...common,
  title: Flag.String("title"),
  priority: priorityFlag,
  body: Flag.String("body"),
  externalId: Flag.String("external-id").pipe(Flag.optional),
  sourceUrl: Flag.String("source-url").pipe(Flag.optional),
}).pipe(
  Command.withDescription("Submit an optimization proposal."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { projectId, title, body, externalId, sourceUrl, priority } = flags;
      const input = yield* decode(OptimizationProposalSubmitInput, {
        projectId,
        title,
        body,
        ...(Option.isSome(priority) ? { priority: priority.value } : {}),
        ...Option.match(externalId, {
          onNone: () => ({}),
          onSome: (externalId) => ({ externalId }),
        }),
        ...Option.match(sourceUrl, { onNone: () => ({}), onSome: (sourceUrl) => ({ sourceUrl }) }),
      });
      const result = yield* withProposals(
        flags,
        [AuthProposalsSubmitScope, AuthOrchestrationOperateScope],
        (client) => client[WS_METHODS.optimizationProposalsSubmit](input),
      );
      yield* flags.json ? printJson(result) : Console.log(result.proposal.id, result.outcome);
    }).pipe(reportThreadErrors),
  ),
);

const list = Command.make("list", {
  ...common,
  disposition: disposition("disposition").pipe(Flag.optional),
  limit: Flag.Int("limit").pipe(Flag.optional),
}).pipe(
  Command.withDescription("List proposal summaries for a project."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decode(OptimizationProposalListInput, {
        projectId: flags.projectId,
        ...(Option.isSome(flags.disposition) ? { disposition: flags.disposition.value } : {}),
        ...(Option.isSome(flags.limit) ? { limit: flags.limit.value } : {}),
      });
      const result = yield* withProposals(flags, [AuthOrchestrationReadScope], (client) =>
        client[WS_METHODS.optimizationProposalsList](input),
      );
      if (flags.json) return yield* printJson(result);
      for (const row of result.proposals)
        yield* Console.log(
          row.id,
          row.disposition,
          row.revision,
          `priority ${row.priority ?? 0}`,
          ...(row.latestIteration ? [`iteration:${row.latestIteration.outcome}`] : []),
          NodeUtil.stripVTControlCharacters(row.title),
        );
    }).pipe(reportThreadErrors),
  ),
);

const get = Command.make("get", {
  ...common,
  proposalId,
  provenanceOffset: Flag.Int("provenance-offset").pipe(
    Flag.withDescription("Skip this many provenance entries."),
    Flag.optional,
  ),
  handoffOffset: Flag.Int("handoff-offset").pipe(
    Flag.withDescription("Skip this many handoff entries."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Read a proposal with its evidence, provenance, and handoffs."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decode(OptimizationProposalGetInput, {
        projectId: flags.projectId,
        proposalId: flags.proposalId,
        ...(Option.isSome(flags.provenanceOffset)
          ? { provenanceOffset: flags.provenanceOffset.value }
          : {}),
        ...(Option.isSome(flags.handoffOffset) ? { handoffOffset: flags.handoffOffset.value } : {}),
      });
      const result = yield* withProposals(flags, [AuthOrchestrationReadScope], (client) =>
        client[WS_METHODS.optimizationProposalsGet](input),
      );
      if (flags.json) return yield* printJson(result);
      yield* Console.log(
        NodeUtil.stripVTControlCharacters(result.title),
        `(${result.disposition}, revision ${result.revision}, priority ${result.priority ?? 0})`,
      );
      yield* Console.log(NodeUtil.stripVTControlCharacters(result.body));
      yield* printJson({
        evidence: result.evidence,
        provenance: result.provenance,
        handoffs: result.handoffs,
        ...(result.latestIteration ? { latestIteration: result.latestIteration } : {}),
      });
    }).pipe(reportThreadErrors),
  ),
);

const triage = Command.make("triage", {
  ...common,
  proposalId,
  expectedRevision: Flag.Int("revision").pipe(Flag.withDescription("Current proposal revision.")),
  priority: priorityFlag,
  retry: Flag.Boolean("retry").pipe(
    Flag.withDescription("Bump revision on an accepted proposal to allow another iteration."),
    Flag.withDefault(false),
  ),
  disposition: disposition("disposition").pipe(
    Flag.withDescription("Use new to reopen a proposal."),
  ),
}).pipe(
  Command.withDescription("Accept, dismiss, reopen, or set the priority of a proposal."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { priority, retry, ...fields } = flags;
      const input = yield* decode(OptimizationProposalTriageInput, {
        ...fields,
        ...(Option.isSome(priority) ? { priority: priority.value } : {}),
        ...(retry ? { retryIteration: true } : {}),
      });
      const result = yield* withProposals(flags, [AuthOrchestrationOperateScope], (client) =>
        client[WS_METHODS.optimizationProposalsTriage](input),
      );
      yield* flags.json
        ? printJson(result)
        : Console.log(result.id, result.disposition, result.revision);
    }).pipe(reportThreadErrors),
  ),
);

const pullMuse = Command.make("pull-muse", {
  ...common,
  sources: Flag.String("sources").pipe(
    Flag.withDescription(
      `Comma-separated Muse sources: ${OptimizationProposalMuseSource.literals.join(", ")}.`,
    ),
    Flag.withDefault("ideas,goals,feed"),
  ),
  limit: Flag.Int("limit").pipe(Flag.optional),
  threadId: Flag.String("thread").pipe(Flag.optional),
  binaryPath: Flag.String("binary-path").pipe(Flag.optional),
  cookiesPath: Flag.String("cookies-path").pipe(Flag.optional),
  vmId: Flag.String("vm-id").pipe(Flag.optional),
}).pipe(
  Command.withDescription("Collect from the installed Muse CLI without opening a login prompt."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decode(OptimizationProposalPullMuseInput, {
        projectId: flags.projectId,
        sources: flags.sources.split(",").map((source) => source.trim()),
        ...Object.fromEntries(
          Object.entries({
            limit: flags.limit,
            threadId: flags.threadId,
            binaryPath: flags.binaryPath,
            cookiesPath: flags.cookiesPath,
            vmId: flags.vmId,
          }).flatMap(([key, value]) => (value._tag === "Some" ? [[key, value.value]] : [])),
        ),
      });
      const result = yield* withProposals(flags, [AuthTerminalOperateScope], (client) =>
        client[WS_METHODS.optimizationProposalsPullMuse](input),
      );
      if (flags.json) return yield* printJson(result);
      for (const [source, counts] of Object.entries(result.sources)) {
        yield* Console.log(
          `${source}: ${counts.inserted} inserted, ${counts.duplicate} duplicate, ${counts.skipped} skipped, ${counts.failed} failed`,
          counts.error ?? "",
          counts.historyGap ? "history gap" : "",
        );
      }
      if (result.authRequired) yield* Console.log("Sign in to the Muse CLI before retrying.");
    }).pipe(reportThreadErrors),
  ),
);

export const proposalsCommand = Command.make("proposals").pipe(
  Command.withDescription("Collect and triage project optimization proposals."),
  Command.withSubcommands([submit, list, get, triage, pullMuse]),
);
