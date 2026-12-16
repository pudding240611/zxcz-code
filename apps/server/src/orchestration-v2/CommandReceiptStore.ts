import { CommandId, NonNegativeInt, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";

export class CommandReceiptStoreWriteError extends Schema.TaggedError<CommandReceiptStoreWriteError>()(
  "CommandReceiptStoreWriteError",
  {
    commandId: CommandId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to write orchestration V2 command receipt ${this.commandId}.`;
  }
}

export class CommandReceiptStoreReadError extends Schema.TaggedError<CommandReceiptStoreReadError>()(
  "CommandReceiptStoreReadError",
  {
    commandId: CommandId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read orchestration V2 command receipt ${this.commandId}.`;
  }
}

export const CommandReceiptStoreV2Error = Schema.Union([
  CommandReceiptStoreWriteError,
  CommandReceiptStoreReadError,
]);
export type CommandReceiptStoreV2Error = typeof CommandReceiptStoreV2Error.Type;

export const CommandReceiptV2Status = Schema.Literals(["accepted", "rejected"]);
export type CommandReceiptV2Status = typeof CommandReceiptV2Status.Type;

export const IDLE_REMOTE_STOP_PENDING_PREFIX = "__zxcz_idle_remote_stop_pending__:";
export const IDLE_FINALIZED_TARGET_PREFIX = "__zxcz_idle_target__:";
export const ORCHESTRATOR_REMOTE_STOP_PENDING_PREFIX = "__zxcz_remote_stop_pending__:";

const encodeRunIdTargetToken = (targetRunId: RunId | null | undefined): string =>
  targetRunId === null || targetRunId === undefined ? "0" : `1=${encodeURIComponent(targetRunId)}`;

const decodePendingRemoteStopTarget = (error: string | null, prefix: string): string | null => {
  if (error === null || !error.startsWith(prefix)) return null;
  const raw = error.slice(prefix.length);
  if (raw === "0" || raw === "none" || raw.length === 0) return null;
  if (raw.startsWith("1=")) {
    try {
      const decoded = decodeURIComponent(raw.slice(2));
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  }
  return raw;
};

export const encodeIdlePendingRemoteStopTarget = (targetRunId: RunId | null | undefined): string =>
  `${IDLE_REMOTE_STOP_PENDING_PREFIX}${encodeRunIdTargetToken(targetRunId)}`;

export const isIdlePendingRemoteStopError = (error: string | null): boolean =>
  error !== null &&
  (error === "__zxcz_idle_remote_stop_pending__" ||
    error.startsWith(IDLE_REMOTE_STOP_PENDING_PREFIX));

export const parseIdlePendingRemoteStopTarget = (error: string | null): string | null =>
  decodePendingRemoteStopTarget(error, IDLE_REMOTE_STOP_PENDING_PREFIX);

export const encodeIdleFinalizedTarget = (
  targetRunId: RunId | null | undefined,
  error: string | null,
): string | null =>
  targetRunId === undefined
    ? error
    : `${IDLE_FINALIZED_TARGET_PREFIX}${encodeRunIdTargetToken(targetRunId)}:${error ?? ""}`;

export const parseIdleFinalizedTarget = (
  encoded: string | null,
): {
  readonly hasTarget: boolean;
  readonly targetRunId: RunId | null;
  readonly error: string | null;
} => {
  if (encoded === null || !encoded.startsWith(IDLE_FINALIZED_TARGET_PREFIX)) {
    return { hasTarget: false, targetRunId: null, error: encoded };
  }
  const rest = encoded.slice(IDLE_FINALIZED_TARGET_PREFIX.length);
  const sepIndex = rest.indexOf(":");
  if (sepIndex === -1) {
    return { hasTarget: false, targetRunId: null, error: encoded };
  }
  const rawToken = rest.slice(0, sepIndex);
  const rawError = rest.slice(sepIndex + 1);
  let targetRunId: RunId | null;
  if (rawToken === "0") {
    targetRunId = null;
  } else if (rawToken.startsWith("1=")) {
    try {
      const decoded = decodeURIComponent(rawToken.slice(2));
      targetRunId = decoded.length > 0 ? RunId.make(decoded) : null;
    } catch {
      return { hasTarget: false, targetRunId: null, error: encoded };
    }
  } else {
    try {
      const decodedTarget = decodeURIComponent(rawToken);
      targetRunId =
        decodedTarget.length > 0 && decodedTarget !== "none" ? RunId.make(decodedTarget) : null;
    } catch {
      return { hasTarget: false, targetRunId: null, error: encoded };
    }
  }
  return {
    hasTarget: true,
    targetRunId,
    error: rawError.length > 0 ? rawError : null,
  };
};

export const isOrchestratorPendingRemoteStopError = (error: string | null): boolean =>
  error !== null && error.startsWith(ORCHESTRATOR_REMOTE_STOP_PENDING_PREFIX);

export const parseOrchestratorPendingRemoteStopTarget = (error: string | null): string | null =>
  decodePendingRemoteStopTarget(error, ORCHESTRATOR_REMOTE_STOP_PENDING_PREFIX);

export const normalizePendingStopReceiptError = (error: string | null): string | null => {
  if (isIdlePendingRemoteStopError(error) || isOrchestratorPendingRemoteStopError(error)) {
    return "Remote runner did not confirm that running jobs stopped.";
  }
  const finalized = parseIdleFinalizedTarget(error);
  return finalized.hasTarget ? finalized.error : error;
};

export const CommandReceiptV2 = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  commandType: Schema.String,
  acceptedAt: Schema.DateTimeUtc,
  resultSequence: NonNegativeInt,
  status: CommandReceiptV2Status,
  error: Schema.NullOr(Schema.String),
});
export type CommandReceiptV2 = typeof CommandReceiptV2.Type;

export const ProjectCommandReceiptV2 = Schema.Struct({
  commandId: CommandId,
  projectId: ProjectId,
  commandType: Schema.String,
  acceptedAt: Schema.DateTimeUtc,
  resultSequence: NonNegativeInt,
  status: CommandReceiptV2Status,
  error: Schema.NullOr(Schema.String),
});
export type ProjectCommandReceiptV2 = typeof ProjectCommandReceiptV2.Type;

type AnyCommandReceiptV2 = CommandReceiptV2 | ProjectCommandReceiptV2;

export interface CommandReceiptStoreV2Shape {
  readonly insertIfAbsent: (
    receipt: AnyCommandReceiptV2,
  ) => Effect.Effect<boolean, CommandReceiptStoreV2Error>;
  readonly upsert: (
    receipt: AnyCommandReceiptV2,
  ) => Effect.Effect<void, CommandReceiptStoreV2Error>;
  /** None for project command ids. */
  readonly getByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<Option.Option<CommandReceiptV2>, CommandReceiptStoreV2Error>;
  /** None for thread command ids. */
  readonly getProjectByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<Option.Option<ProjectCommandReceiptV2>, CommandReceiptStoreV2Error>;
}

export class CommandReceiptStoreV2 extends Context.Service<
  CommandReceiptStoreV2,
  CommandReceiptStoreV2Shape
>()("t3/orchestration-v2/CommandReceiptStore/CommandReceiptStoreV2") {}

const decodeReceipt = Schema.decodeUnknownEffect(
  CommandReceiptV2.mapFields((fields) => ({
    ...fields,
    acceptedAt: Schema.DateTimeUtcFromString,
  })),
);
const decodeProjectReceipt = Schema.decodeUnknownEffect(
  ProjectCommandReceiptV2.mapFields((fields) => ({
    ...fields,
    acceptedAt: Schema.DateTimeUtcFromString,
  })),
);

function fromApplicationReceipt(receipt: OrchestrationCommandReceipts.OrchestrationCommandReceipt) {
  return decodeReceipt({
    commandId: receipt.commandId,
    threadId: receipt.aggregateId,
    commandType: receipt.commandType,
    acceptedAt: receipt.acceptedAt,
    resultSequence: receipt.resultSequence,
    status: receipt.status,
    error: receipt.error,
  });
}

function toApplicationReceipt(
  receipt: AnyCommandReceiptV2,
): OrchestrationCommandReceipts.OrchestrationCommandReceipt {
  return {
    commandId: receipt.commandId,
    ...("projectId" in receipt
      ? { aggregateKind: "project" as const, aggregateId: receipt.projectId }
      : { aggregateKind: "thread" as const, aggregateId: receipt.threadId }),
    commandType: receipt.commandType,
    acceptedAt: DateTime.formatIso(receipt.acceptedAt),
    resultSequence: receipt.resultSequence,
    status: receipt.status,
    error: receipt.error,
  };
}

const layerBase: Layer.Layer<
  CommandReceiptStoreV2,
  never,
  OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository
> = Layer.effect(
  CommandReceiptStoreV2,
  Effect.gen(function* () {
    const receipts = yield* OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository;

    return CommandReceiptStoreV2.of({
      insertIfAbsent: (receipt) =>
        receipts.insertIfAbsent(toApplicationReceipt(receipt)).pipe(
          Effect.mapError(
            (cause) =>
              new CommandReceiptStoreWriteError({
                commandId: receipt.commandId,
                cause,
              }),
          ),
        ),
      upsert: (receipt) =>
        receipts.upsert(toApplicationReceipt(receipt)).pipe(
          Effect.mapError(
            (cause) =>
              new CommandReceiptStoreWriteError({
                commandId: receipt.commandId,
                cause,
              }),
          ),
        ),
      getByCommandId: (commandId) =>
        receipts.getByCommandId({ commandId }).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeedNone,
              onSome: (receipt) =>
                receipt.aggregateKind !== "thread"
                  ? Effect.succeedNone
                  : fromApplicationReceipt(receipt).pipe(Effect.asSome),
            }),
          ),
          Effect.mapError(
            (cause) =>
              new CommandReceiptStoreReadError({
                commandId,
                cause,
              }),
          ),
        ),
      getProjectByCommandId: (commandId) =>
        receipts.getByCommandId({ commandId }).pipe(
          Effect.flatMap((receipt) =>
            Option.isNone(receipt) || receipt.value.aggregateKind !== "project"
              ? Effect.succeedNone
              : decodeProjectReceipt({
                  commandId: receipt.value.commandId,
                  projectId: receipt.value.aggregateId,
                  commandType: receipt.value.commandType,
                  acceptedAt: receipt.value.acceptedAt,
                  resultSequence: receipt.value.resultSequence,
                  status: receipt.value.status,
                  error: receipt.value.error,
                }).pipe(Effect.asSome),
          ),
          Effect.mapError((cause) => new CommandReceiptStoreReadError({ commandId, cause })),
        ),
    } satisfies CommandReceiptStoreV2Shape);
  }),
);

export const layer = layerBase.pipe(Layer.provide(OrchestrationCommandReceipts.layer));

export const layerFromApplicationReceipts = layerBase;
