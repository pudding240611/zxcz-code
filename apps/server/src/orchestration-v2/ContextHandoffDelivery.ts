import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ContextHandoffBudgetError } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  historyCost as measureHistoryCost,
  renderHistory,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";

// A first word with a second slash is a path, not a command.
const SLASH_COMMAND = /^\s*\/[^\s/]+(?:\s|$)/u;

/** Providers only run a native command that opens the prompt, so its turn defers inline context to the next one. */
export const isSlashCommandMessage = (message: {
  readonly role: string;
  readonly text: string;
}): boolean => message.role === "user" && SLASH_COMMAND.test(message.text);

/** The provider prompt for a turn that carries inline context ahead of the user's text. */
export const withInlineContext = (context: string, userText: string): string =>
  context === "" ? userText : `${context}\n\nUser message:\n${userText}`;

const CHECKPOINT_HEADER = "Structured Handoff Checkpoint:";

function latestStructuredCheckpoint(
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
): string | undefined {
  for (let index = handoffs.length - 1; index >= 0; index -= 1) {
    const coverage = handoffs[index]?.history?.coverage;
    if (!coverage) continue;
    const markerIndex = coverage.indexOf(CHECKPOINT_HEADER);
    if (markerIndex !== -1) {
      return coverage.slice(markerIndex).trim();
    }
  }
  return undefined;
}

function coalesceBatchFileChanges(messages: ReadonlyArray<OrchestrationV2HistoricalMessage>): {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly supersededIds: ReadonlyArray<string>;
} {
  // Key by (threadId, text) so cross-thread edits stay attributed to each source thread, and
  // never let a failed/incomplete later attempt erase an earlier completed edit.
  const laterCompletedKeys = new Set<string>();
  const laterAnyKeys = new Set<string>();
  const supersededIndices = new Set<number>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.kind !== "file_change") continue;
    const key = `${message.threadId}\0${message.text}`;
    const isCompleted = message.status === "completed";
    if (isCompleted ? laterCompletedKeys.has(key) : laterAnyKeys.has(key)) {
      supersededIndices.add(index);
    }
    laterAnyKeys.add(key);
    if (isCompleted) laterCompletedKeys.add(key);
  }
  if (supersededIndices.size === 0) return { messages, supersededIds: [] };
  const kept: Array<OrchestrationV2HistoricalMessage> = [];
  const supersededIds: Array<string> = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (supersededIndices.has(index)) {
      supersededIds.push(message.itemId);
    } else {
      kept.push(message);
    }
  }
  return { messages: kept, supersededIds };
}

const NOTHING_INLINE = {
  context: "",
  historyCost: 0,
  offered: Effect.void,
  delivered: Effect.void,
  unsent: Effect.void,
  inlineHandoffs: [],
};

/**
 * Persist around injection; ambiguous delivery requires a fresh native thread. For inline context,
 * run offered right before the prompt is sent, and unsent if it is refused before consumption.
 */
export const deliverContextHandoffs = Effect.fn("orchestrationV2.deliverContextHandoffs")(
  function* <InjectError = never, PersistError = never, BudgetError = never>(input: {
    readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly budget: number | Effect.Effect<number, BudgetError>;
    readonly deferInline?: boolean;
    readonly alreadyDeliveredItemIds: ReadonlySet<string>;
    readonly inject?: (
      history: ProviderAdapter.ProviderAdapterV2HistoricalContext,
    ) => Effect.Effect<boolean, InjectError>;
    readonly persist: (handoff: OrchestrationV2ContextHandoff) => Effect.Effect<void, PersistError>;
  }) {
    const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId ?? undefined;
    const pending = input.handoffs.filter(
      (handoff) =>
        nativeThreadId === undefined ||
        handoff.delivery?.nativeThreadId !== nativeThreadId ||
        handoff.delivery.status === "pending",
    );
    if (pending.length === 0 || (input.deferInline && input.inject === undefined))
      return NOTHING_INLINE;
    const budget = typeof input.budget === "number" ? input.budget : yield* input.budget;
    const sourceThreadIds = new Set<string>();
    const itemThreads = new Map<string, string>();
    for (const handoff of pending) {
      const history = handoff.history;
      const sourceThreadId =
        /^Provider context handoff\. Thread: (.+?)\. Covered app runs: /u.exec(
          history?.coverage ?? "",
        )?.[1] ?? handoff.threadId;
      sourceThreadIds.add(sourceThreadId);
      for (const message of history?.messages ?? []) {
        sourceThreadIds.add(message.threadId);
        itemThreads.set(message.itemId, message.threadId);
      }
      for (const id of history?.omittedItemIds ?? []) {
        const threadId = history?.omittedItemThreads?.[id] ?? itemThreads.get(id) ?? sourceThreadId;
        sourceThreadIds.add(threadId);
        itemThreads.set(id, threadId);
      }
    }
    let coverage = pending
      .map(
        (handoff) =>
          `Context handoff (${handoff.strategy === "fork_delta_summary" ? "merge_back / fork_delta_summary" : handoff.strategy}):\n${
            handoff.history?.coverage ??
            `From thread ${handoff.threadId}, runs ${handoff.coveredRunOrdinals.from}-${handoff.coveredRunOrdinals.to}. Recover history with thread_read, view=activity, afterPosition=-1; paginate with afterPosition=nextPosition, and use itemId/textOffset for long items.`
          }`,
      )
      .join("\n");
    const coverageCap = Math.min(4_000, budget / 2);
    if (measureHistoryCost([], coverage) > coverageCap) {
      const strategies = Array.from(new Set(pending.map((handoff) => handoff.strategy)));
      const sources = [...sourceThreadIds];
      const recoveryHint =
        sources.length > 1
          ? `Source threads: ${sources.slice(0, 6).join(", ")}. Recover an omitted item only when the request needs it, using that item's source threadId with thread_read({threadId:"<source threadId>",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null.`
          : `Recover an omitted item only when the request needs it, with thread_read({threadId:"${sources[0]}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null.`;
      const fallback = `Context handoff (${strategies.join(", ")}). ${pending.length} handoff records; detailed coverage references omitted. ${recoveryHint} Follow fork/handoff source references in activity. Items included below need no read.`;
      const checkpoint = latestStructuredCheckpoint(pending);
      const withCheckpoint = checkpoint ? `${fallback}\n\n${checkpoint}` : fallback;
      coverage = measureHistoryCost([], withCheckpoint) <= coverageCap ? withCheckpoint : fallback;
    }
    const seen = new Set(input.alreadyDeliveredItemIds);
    const dedupedMessages = pending
      .flatMap((handoff) => handoff.history?.messages ?? [])
      .filter((message) => {
        if (seen.has(message.itemId)) return false;
        seen.add(message.itemId);
        return true;
      });
    const coalesced =
      pending.length > 1
        ? coalesceBatchFileChanges(dedupedMessages)
        : { messages: dedupedMessages, supersededIds: [] };
    const messages = coalesced.messages;
    const oldContext = pending
      .filter((handoff) => handoff.history === undefined)
      .map((handoff) => handoff.summaryText)
      .join("\n\n");
    const fullCoverage =
      oldContext && measureHistoryCost([], `${coverage}\n${oldContext}`) + 512 <= budget
        ? `${coverage}\n${oldContext}`
        : coverage;
    const priorOmittedIds = [
      ...pending.flatMap((handoff) => handoff.history?.omittedItemIds ?? []),
      ...coalesced.supersededIds,
    ];
    const selected = selectHistory({
      messages,
      coverage: fullCoverage,
      omittedItems:
        pending.reduce((sum, handoff) => sum + (handoff.history?.omittedItems ?? 0), 0) +
        coalesced.supersededIds.length,
      omittedItemIds: priorOmittedIds,
      ...(sourceThreadIds.size > 1 ? { itemThreads } : {}),
      budget,
    });
    const historyCost = measureHistoryCost(selected.messages, selected.context);
    if (historyCost > budget) {
      if (input.deferInline) return NOTHING_INLINE;
      return yield* new ContextHandoffBudgetError();
    }
    const omittedItemIds = new Set([...coalesced.supersededIds, ...selected.omittedItemIds]);
    const persist = (status: "pending" | "injected" | "inline") =>
      Effect.forEach(
        pending,
        (handoff) =>
          input.persist({
            ...handoff,
            ...(nativeThreadId === undefined
              ? {}
              : {
                  delivery: {
                    nativeThreadId,
                    status,
                    omittedItemIds: (handoff.history?.messages ?? [])
                      .filter((message) => omittedItemIds.has(message.itemId))
                      .map((message) => message.itemId),
                    itemIds: selected.messages
                      .filter((message) =>
                        handoff.history?.messages.some(
                          (candidate) => candidate.itemId === message.itemId,
                        ),
                      )
                      .map((message) => message.itemId),
                  },
                }),
          }),
        { discard: true },
      );
    const unsent = Effect.forEach(pending, input.persist, { discard: true });
    let offered = persist("pending");
    if (input.inject !== undefined && nativeThreadId !== undefined) {
      if (
        pending.some(
          (handoff) =>
            handoff.delivery?.nativeThreadId === nativeThreadId &&
            handoff.delivery.status === "pending",
        )
      ) {
        return yield* new ContextHandoffDeliveryUncertainError();
      }
      yield* persist("pending");
      const injected = yield* input.inject({
        messages: selected.messages,
        context: selected.context,
      });
      if (injected) {
        yield* persist("injected");
        return {
          ...NOTHING_INLINE,
          historyCost,
        };
      }
      // The mark this attempt wrote also covers the inline delivery.
      offered = Effect.void;
    }
    if (input.deferInline) {
      // Compaction cannot carry inline transcripts; retain for the next turn if native injection is unsupported.
      yield* unsent;
      return NOTHING_INLINE;
    }
    return {
      context: renderHistory(selected.messages, selected.context),
      historyCost,
      offered,
      delivered: persist("inline"),
      unsent,
      inlineHandoffs: pending,
    };
  },
);

export class ContextHandoffDeliveryUncertainError extends Schema.TaggedError<ContextHandoffDeliveryUncertainError>()(
  "ContextHandoffDeliveryUncertainError",
  {},
) {
  override get message() {
    return "Historical context delivery is uncertain; replace the native thread before retrying.";
  }
}
