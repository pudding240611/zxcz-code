import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as RemoteWorkspace from "../../../workspace/RemoteWorkspace.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { RemoteWorkspaceToolkit } from "./tools.ts";

const call = Effect.fn("RemoteWorkspaceToolkit.call")(function* (
  tool: Parameters<RemoteWorkspace.RemoteWorkspace["Service"]["call"]>[1],
  args: Parameters<RemoteWorkspace.RemoteWorkspace["Service"]["call"]>[2],
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = yield* McpInvocationContext.requireThreadScope(scope, "Remote workspace tools");
  const workspace = yield* RemoteWorkspace.RemoteWorkspace;
  return yield* workspace
    .call(thread.thread.threadId, tool, args, {
      providerInstanceId: thread.thread.providerInstanceId,
      ...(thread.thread.attemptId === undefined ? {} : { attemptId: thread.thread.attemptId }),
      ...(scope.runtimeModeCeiling === undefined ? {} : { ceiling: scope.runtimeModeCeiling }),
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code:
              error.reason === "read_only" ||
              error.reason === "full_access_required" ||
              error.reason === "local_only" ||
              error.reason === "invalid_path" ||
              error.reason === "target_changed"
                ? "capability_denied"
                : "invalid_request",
            message: error.message,
          }),
      ),
    );
});

export const layer = McpToolAccess.toLayer(RemoteWorkspaceToolkit, {
  remote_read_files: McpToolAccess.readsAsCaller((args) => call("read_files", args)),
  remote_search: McpToolAccess.readsAsCaller((args) => call("search_project_texts", args)),
  remote_edit_files: McpToolAccess.actsAsCaller(
    (args) => call("edit_project_files", args),
    "edit the shared remote workspace",
  ),
  remote_review_changes: McpToolAccess.readsAsCaller(({ scope = { kind: "workspace" }, ...args }) =>
    call("review_changes", { ...args, scope }),
  ),
  remote_run: McpToolAccess.actsAsCaller(
    (args) => call("project_validate", args),
    "run checks in the shared remote workspace",
  ),
  remote_list_jobs: McpToolAccess.readsAsCaller((args) => call("list_jobs", args)),
  remote_observe_job: McpToolAccess.readsAsCaller((args) => call("observe_jobs", args)),
  remote_stop_job: McpToolAccess.actsAsCaller(
    (args) => call("stop_job", args),
    "stop checks in the shared remote workspace",
  ),
});
