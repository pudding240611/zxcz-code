import {
  OptimizationProposalPullMuseInput,
  type OptimizationProposalMuseSource,
  type OptimizationProposalPullMuseResult,
  type OptimizationProposalSubmitInput,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { zxczConfigWithDefault } from "@t3tools/shared/zxczEnv";

import * as ProcessRunner from "../processRunner.ts";
import * as OptimizationProposals from "./OptimizationProposals.ts";

export class MuseBotProposalSource extends Context.Service<
  MuseBotProposalSource,
  {
    readonly pull: (
      input: OptimizationProposalPullMuseInput,
    ) => Effect.Effect<
      OptimizationProposalPullMuseResult,
      OptimizationProposals.OptimizationProposalError
    >;
  }
>()("t3/proposals/MuseBotProposalSource") {}

const id = Schema.Union([Schema.String.check(Schema.isMaxLength(200)), Schema.Int]);
const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const item = { id, title: Schema.String };
const decodeIdeas = Schema.decodeUnknownOption(Schema.Struct({ ...item, section: optionalText }));
const decodeGoals = Schema.decodeUnknownOption(
  Schema.Struct({ ...item, subtitle: optionalText, status: optionalText }),
);
const decodeFeed = Schema.decodeUnknownOption(
  Schema.Struct({ ...item, date: optionalText, edition: optionalText }),
);
const decodeHistory = Schema.decodeUnknownOption(
  Schema.Struct({
    message_id: Schema.optionalKey(Schema.NullOr(id)),
    seq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    role: Schema.String,
    text: Schema.String,
  }),
);
const decodePull = Schema.decodeEffect(OptimizationProposalPullMuseInput);
const decodeRows = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const optionalLabel = (value: string | null | undefined) =>
  value?.trim().slice(0, 200).toWellFormed() || undefined;

type Observation = Pick<OptimizationProposalSubmitInput, "externalId" | "title" | "body"> & {
  readonly label?: string;
  readonly status?: string;
  readonly sequence?: number;
};

const fromItem = (
  prefix: string,
  row: { readonly id: string | number; readonly title: string },
  body: string,
  metadata: Pick<Observation, "label" | "status">,
): Observation | undefined => {
  const title = optionalLabel(row.title);
  const externalId = String(row.id).trim();
  if (title === undefined || externalId.length === 0) return undefined;
  return {
    title,
    body: body.trim().slice(0, 6_000).toWellFormed(),
    externalId: `${prefix}:${externalId}`,
    ...metadata,
  };
};

const idea = (value: unknown): Observation | undefined => {
  const row = decodeIdeas(value);
  if (row._tag === "None") return;
  const label = optionalLabel(row.value.section);
  return fromItem("idea", row.value, "", label === undefined ? {} : { label });
};

const goal = (value: unknown): Observation | undefined => {
  const row = decodeGoals(value);
  if (row._tag === "None") return;
  const status = optionalLabel(row.value.status);
  return fromItem(
    "goal",
    row.value,
    row.value.subtitle ?? "",
    status === undefined ? {} : { status },
  );
};

const feed = (value: unknown): Observation | undefined => {
  const row = decodeFeed(value);
  if (row._tag === "None") return;
  const label = optionalLabel([row.value.date, row.value.edition].filter(Boolean).join(" · "));
  return fromItem("feed", row.value, "", label === undefined ? {} : { label });
};

const history = (threadId: string, value: unknown): Observation | undefined => {
  const row = decodeHistory(value);
  if (row._tag === "None" || !["assistant", "agent"].includes(row.value.role)) return;
  const { message_id, seq, text } = row.value;
  const messageId = message_id ?? seq;
  if (messageId === undefined || String(messageId).trim() === "") return;
  const title = text.trim().split("\n", 1)[0];
  if (title === undefined) return;
  const result = fromItem(`history:${threadId}`, { id: messageId, title }, text, {});
  return result === undefined || seq === undefined ? result : { ...result, sequence: seq };
};

type SourceResult = NonNullable<OptimizationProposalPullMuseResult["sources"]["ideas"]>;
const sourceError = (error: NonNullable<SourceResult["error"]>): SourceResult => ({
  inserted: 0,
  duplicate: 0,
  skipped: 0,
  failed: 1,
  error,
});

const commandFor = (
  source: OptimizationProposalMuseSource,
  limit: number,
  threadId: string | undefined,
) => {
  switch (source) {
    case "ideas":
    case "goals":
      return [source];
    case "feed":
      return [source, "--limit", String(limit)];
    case "history":
      return threadId === undefined
        ? undefined
        : [source, "--thread", threadId, "--limit", String(limit)];
  }
};

const make = Effect.gen(function* () {
  const collector = yield* OptimizationProposals.OptimizationProposals;
  const processes = yield* ProcessRunner.ProcessRunner;
  const binary = yield* zxczConfigWithDefault("MUSE_BOT_BINARY", Config.String, "muse-bot");

  const pullSource = Effect.fn("MuseBotProposalSource.pullSource")(function* (
    input: OptimizationProposalPullMuseInput,
    source: OptimizationProposalMuseSource,
  ) {
    const { threadId, projectId } = input;
    const limit = input.limit ?? 20;
    const command = commandFor(source, limit, threadId);
    if (command === undefined) return sourceError("thread_required");
    const output = yield* Effect.result(
      processes.run({
        command: input.binaryPath ?? binary,
        args: ["--no-auto-login", ...command],
        env: {
          MUSE_NO_AUTO_LOGIN: "1",
          ...(input.cookiesPath === undefined ? {} : { MUSE_COOKIES: input.cookiesPath }),
          ...(input.vmId === undefined ? {} : { MUSE_VM_ID: input.vmId }),
        },
        timeout: "20 seconds",
        maxOutputBytes: 1_048_576,
        outputMode: "truncate",
      }),
    );
    if (output._tag === "Failure") return sourceError("unavailable");
    if (output.success.code === 3) return sourceError("auth_required");
    if (output.success.code !== 0) return sourceError("unavailable");
    if (output.success.stdoutTruncated || output.success.stdoutInvalidUtf8) {
      return sourceError("invalid_output");
    }

    const decoded = decodeRows(output.success.stdout);
    if (decoded._tag === "None") return sourceError("invalid_output");
    const rows = decoded.value.slice(0, limit);
    const cursor =
      source === "history" && threadId !== undefined
        ? yield* Effect.result(collector.historyCursor(projectId, threadId))
        : undefined;
    if (cursor?._tag === "Failure") return sourceError("storage_error");

    const oldestSequence = rows.reduce<number | undefined>((min, row) => {
      const decoded = source === "history" ? decodeHistory(row) : undefined;
      const seq = decoded?._tag === "Some" ? decoded.value.seq : undefined;
      return seq === undefined ? min : Math.min(min ?? seq, seq);
    }, undefined);
    const historyGap =
      cursor?.success != null && oldestSequence !== undefined && cursor.success < oldestSequence;

    let inserted = 0;
    let duplicate = 0;
    let skipped = 0;
    let failed = 0;
    for (const row of rows) {
      const entry =
        source === "ideas"
          ? idea(row)
          : source === "goals"
            ? goal(row)
            : source === "feed"
              ? feed(row)
              : threadId === undefined
                ? undefined
                : history(threadId, row);
      if (entry === undefined) {
        skipped++;
        continue;
      }
      const { label, status, sequence, ...proposal } = entry;
      const submitted = yield* Effect.result(
        collector.submit(
          { ...proposal, projectId },
          {
            kind: "muse-bot",
            identity: "muse-bot",
            ...(label === undefined ? {} : { label }),
            ...(status === undefined ? {} : { status }),
            ...(threadId === undefined || sequence === undefined
              ? {}
              : { history: { thread: threadId, sequence } }),
          },
        ),
      );
      if (submitted._tag === "Failure") failed++;
      else if (submitted.success.outcome === "created") inserted++;
      else duplicate++;
    }

    return {
      inserted,
      duplicate,
      skipped,
      failed,
      ...(failed === 0 ? {} : { error: "storage_error" as const }),
      ...(historyGap ? { historyGap } : {}),
    };
  });

  const pull = Effect.fn("MuseBotProposalSource.pull")(function* (
    input: OptimizationProposalPullMuseInput,
  ) {
    const checked = yield* decodePull(input).pipe(
      Effect.mapError(
        (cause) =>
          new OptimizationProposals.OptimizationProposalError({ reason: "invalid_input", cause }),
      ),
    );
    yield* collector.checkProject(checked.projectId);
    const results = yield* Effect.forEach(
      new Set(checked.sources),
      (source) =>
        pullSource(checked, source).pipe(Effect.map((result) => [source, result] as const)),
      { concurrency: 4 },
    );
    return {
      sources: Object.fromEntries(results),
      authRequired: results.some(([, result]) => result.error === "auth_required"),
    };
  });

  return MuseBotProposalSource.of({ pull });
});

export const layer = Layer.effect(MuseBotProposalSource, make);
