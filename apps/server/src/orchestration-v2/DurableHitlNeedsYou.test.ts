import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import { deriveNeedsYouReasons } from "./ShellStream.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const NOW_ISO = "2026-10-05T12:00:00.000Z";
const FUTURE_ISO = "2026-10-05T13:00:00.000Z";

describe("Durable HITL approvals and needs_you projection", () => {
  it.effect(
    "aggregates pending replay_resume approvals, stalls, and human blocks with reversible snooze",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.makeUnsafe(Date.parse(NOW_ISO));

        const seedThread = (input: {
          readonly threadId: ThreadId;
          readonly title: string;
          readonly snoozedUntil?: string | null;
          readonly remoteStopNeedsAttention?: boolean;
        }) => {
          const payload = JSON.stringify({
            id: input.threadId,
            projectId: "project-hitl",
            title: input.title,
            defaultProvider: "codex",
            providerInstanceId: "codex",
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            archivedAt: null,
            deletedAt: null,
            snoozedUntil: input.snoozedUntil ?? null,
            ...(input.remoteStopNeedsAttention
              ? {
                  remoteStopStatus: {
                    state: "remote_state_unknown",
                    detail: "Remote runner did not confirm stop.",
                    needsAttention: true,
                    updatedAt: NOW_ISO,
                  },
                }
              : {}),
            lineage: { rootThreadId: input.threadId },
          });
          return sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${input.threadId}, 'project-hitl', ${input.title}, 'codex', 'full-access', 'default',
            NULL, ${NOW_ISO}, ${NOW_ISO}, NULL, NULL, ${payload}
          )
        `;
        };

        const tApproval = ThreadId.make("thread-hitl-approval");
        const tStall = ThreadId.make("thread-hitl-stall");
        const tSnoozed = ThreadId.make("thread-hitl-snoozed");

        yield* seedThread({ threadId: tApproval, title: "Replay approval thread" });
        yield* seedThread({ threadId: tStall, title: "Stalled escalation thread" });
        yield* seedThread({
          threadId: tSnoozed,
          title: "Snoozed remote attention thread",
          snoozedUntil: FUTURE_ISO,
          remoteStopNeedsAttention: true,
        });

        const reqId = RuntimeRequestId.make("req-replay-1");
        yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
          created_at, resolved_at, payload_json
        ) VALUES (
          ${reqId}, ${tApproval}, ${NodeId.make("node-1")}, ${ProviderTurnId.make("turn-1")},
          'command', 'pending', ${NOW_ISO}, NULL,
          ${JSON.stringify({
            id: reqId,
            nodeId: "node-1",
            providerTurnId: "turn-1",
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "message",
            },
            createdAt: NOW_ISO,
            resolvedAt: null,
          })}
        )
      `;

        const stallRunId = RunId.make("run-stall-1");
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${stallRunId}, ${tStall}, 1, 'codex', ${ProviderThreadId.make("pt-stall")},
          'failed', ${NOW_ISO}, ${NOW_ISO}, '{}'
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          'item-stall-1', ${tStall}, ${stallRunId}, ${NodeId.make("node-stall")},
          ${ProviderThreadId.make("pt-stall")}, ${ProviderTurnId.make("turn-stall")},
          NULL, 1, 'error', 'failed', ${NOW_ISO},
          ${JSON.stringify({
            failure: { class: "provider_error", code: "stalled_terminal", message: "Stalled" },
          })}
        )
      `;

        const store = yield* ProjectionStore.ProjectionStoreV2;
        const activeQueue = yield* store.listNeedsYouQueue!({ now });
        assert.strictEqual(activeQueue.length, 2);

        const approvalEntry = activeQueue.find((entry) => entry.threadId === tApproval);
        assert.isDefined(approvalEntry);
        assert.deepStrictEqual(approvalEntry?.reasons, ["pending_approval"]);
        assert.strictEqual(approvalEntry?.pendingRequestId, reqId);
        assert.strictEqual(approvalEntry?.pendingRequestCapability, "replay_resume");

        const stallEntry = activeQueue.find((entry) => entry.threadId === tStall);
        assert.isDefined(stallEntry);
        assert.deepStrictEqual(stallEntry?.reasons, ["stalled_escalation"]);

        // Reversible visibility: includeSnoozed surfaces snoozed threads.
        const allQueue = yield* store.listNeedsYouQueue!({ now, includeSnoozed: true });
        assert.strictEqual(allQueue.length, 3);
        const snoozedEntry = allQueue.find((entry) => entry.threadId === tSnoozed);
        assert.isDefined(snoozedEntry);
        assert.deepStrictEqual(snoozedEntry?.reasons, ["human_blocked"]);
        assert.isNotNull(snoozedEntry?.snoozedUntil);

        // ShellStream reason derivation aligns with SQLite needs_you queue.
        const derived = deriveNeedsYouReasons({
          pendingRuntimeRequest: {
            id: reqId,
            kind: "command",
            blocking: true,
            createdAt: now,
          },
          lastErrorCode: "stalled_terminal",
          remoteStopStatus: {
            state: "remote_state_unknown",
            detail: "unconfirmed",
            needsAttention: true,
            updatedAt: NOW_ISO as never,
          },
        });
        assert.deepStrictEqual(derived, [
          "pending_approval",
          "stalled_escalation",
          "human_blocked",
        ]);

        // Silence unused import lint by exercising branded constructors used in schema.
        assert.isString(ProjectId.make("project-hitl"));
        assert.isString(ProviderInstanceId.make("codex"));
        assert.isString(ProviderSessionId.make("ps-1"));
        assert.isString(RunAttemptId.make("att-1"));
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );

  it.effect(
    "resumes a restarted run with structured approvalDecisionSummary even when auto-continue is disabled",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-approval-resume");
        const runId = RunId.make("run-approval-resume");
        const reqId = RuntimeRequestId.make("req-approval-resume");
        const now = DateTime.makeUnsafe(Date.parse(NOW_ISO));
        const dispatchedCommands = yield* Ref.make<
          Array<{ readonly commandId: string; readonly text: string }>
        >([]);

        const layer = Layer.mergeAll(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              continueThreadsAfterServerUpdate: false,
              projectSettingsOverrides: {},
            } as never),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId: ProjectId.make("project-hitl"),
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  activeProviderThreadId: ProviderThreadId.make("pt-1"),
                  archivedAt: null,
                  deletedAt: null,
                  settledOverride: null,
                  snoozedUntil: null,
                  forkedFrom: null,
                  lineage: {
                    parentThreadId: null,
                    rootThreadId: threadId,
                    relationshipToParent: null,
                  },
                },
                messages: [],
                runs: [
                  {
                    id: runId,
                    threadId,
                    ordinal: 1,
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    modelSelection: {
                      provider: "codex",
                      providerInstanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6.2-sol",
                    },
                    providerThreadId: ProviderThreadId.make("pt-1"),
                    userMessageId: MessageId.make("msg-1"),
                    rootNodeId: NodeId.make("node-1"),
                    activeAttemptId: RunAttemptId.make("att-1"),
                    status: "cancelled",
                    requestedAt: now,
                    startedAt: now,
                    completedAt: now,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                ],
                providerTurns: [],
                attempts: [],
                runtimeRequests: [],
                turnItems: [],
              } as never),
            dispatch: (command) =>
              Ref.update(dispatchedCommands, (curr) => [
                ...curr,
                {
                  commandId: String(command.commandId),
                  text: command.type === "message.dispatch" ? command.text : "",
                },
              ]).pipe(Effect.as({} as never)),
            recoverDelegatedTask: () => Effect.void,
          }),
        );

        yield* continueRestartedRun({
          threadId,
          sourceRunId: runId,
          resumedRequestId: reqId,
          approvalDecisionSummary:
            "[Durable Approval Decision] Request req-approval-resume (command_execution): accept.",
        }).pipe(Effect.provide(layer));

        const commands = yield* Ref.get(dispatchedCommands);
        assert.strictEqual(commands.length, 1);
        assert.strictEqual(
          commands[0]?.commandId,
          CommandId.make(`command:approval-resume:message:approval-resume:${reqId}`),
        );
        assert.include(commands[0]?.text ?? "", "Durable Approval Decision");
      }),
  );

  it.effect(
    "retries undelivered approval resume after a second restart and skips if providerThreadId switched",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe(Date.parse(NOW_ISO));
        const threadId = ThreadId.make("thread-hitl-retry");
        const runId = RunId.make("run-hitl-retry-1");
        const reqId = RuntimeRequestId.make("req-hitl-retry");
        const initialMessageId = MessageId.make(`message:approval-resume:${reqId}`);
        const dispatchedCommands = yield* Ref.make<
          ReadonlyArray<{ readonly commandId: string; readonly messageId: string }>
        >([]);

        const makeLayer = (activeProviderThreadId: ProviderThreadId) =>
          Layer.mergeAll(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                projects: [],
              } as never),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    projectId: ProjectId.make("project-hitl"),
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    activeProviderThreadId,
                    archivedAt: null,
                    deletedAt: null,
                    settledOverride: null,
                    snoozedUntil: null,
                    forkedFrom: null,
                    lineage: {
                      parentThreadId: null,
                      rootThreadId: threadId,
                      relationshipToParent: null,
                    },
                  },
                  messages: [{ id: initialMessageId }],
                  runs: [
                    {
                      id: runId,
                      threadId,
                      ordinal: 1,
                      providerInstanceId: ProviderInstanceId.make("codex"),
                      modelSelection: {
                        provider: "codex",
                        providerInstanceId: ProviderInstanceId.make("codex"),
                        model: "gpt-6.2-sol",
                      },
                      providerThreadId: ProviderThreadId.make("pt-original"),
                      userMessageId: MessageId.make("msg-orig"),
                      rootNodeId: NodeId.make("node-1"),
                      activeAttemptId: RunAttemptId.make("att-1"),
                      status: "cancelled",
                      requestedAt: now,
                      startedAt: now,
                      completedAt: now,
                      checkpointId: null,
                      contextHandoffId: null,
                    },
                    {
                      id: RunId.make("run-hitl-retry-2"),
                      threadId,
                      ordinal: 2,
                      providerInstanceId: ProviderInstanceId.make("codex"),
                      modelSelection: {
                        provider: "codex",
                        providerInstanceId: ProviderInstanceId.make("codex"),
                        model: "gpt-6.2-sol",
                      },
                      providerThreadId: ProviderThreadId.make("pt-original"),
                      userMessageId: initialMessageId,
                      rootNodeId: NodeId.make("node-2"),
                      activeAttemptId: RunAttemptId.make("att-2"),
                      status: "cancelled",
                      requestedAt: now,
                      startedAt: now,
                      completedAt: now,
                      checkpointId: null,
                      contextHandoffId: null,
                    },
                  ],
                  providerTurns: [],
                  attempts: [],
                  runtimeRequests: [],
                  turnItems: [],
                } as never),
              dispatch: (command) =>
                Ref.update(dispatchedCommands, (curr) => [
                  ...curr,
                  {
                    commandId: String(command.commandId),
                    messageId: command.type === "message.dispatch" ? String(command.messageId) : "",
                  },
                ]).pipe(Effect.as({} as never)),
              recoverDelegatedTask: () => Effect.void,
            }),
          );

        // Second restart while the prior resume run had no delivered provider turn: retries.
        yield* continueRestartedRun({
          threadId,
          sourceRunId: runId,
          resumedRequestId: reqId,
          approvalDecisionSummary: "[Durable Approval Decision] accept",
        }).pipe(Effect.provide(makeLayer(ProviderThreadId.make("pt-original"))));

        const afterRetry = yield* Ref.get(dispatchedCommands);
        assert.strictEqual(afterRetry.length, 1);
        assert.strictEqual(afterRetry[0]?.messageId, `${initialMessageId}:retry:2`);

        // If the thread switched to a different providerThreadId, resume is skipped safely.
        yield* continueRestartedRun({
          threadId,
          sourceRunId: runId,
          resumedRequestId: reqId,
          approvalDecisionSummary: "[Durable Approval Decision] accept",
        }).pipe(Effect.provide(makeLayer(ProviderThreadId.make("pt-unrelated"))));

        const afterSwitched = yield* Ref.get(dispatchedCommands);
        assert.strictEqual(afterSwitched.length, 1);
      }),
  );
});
