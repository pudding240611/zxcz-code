import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as RemoteWorkspace from "../../../workspace/RemoteWorkspace.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const revision = count.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const batch = <S extends Schema.Top>(item: S, max = 8) =>
  Schema.NonEmptyArray(item).check(Schema.isMaxLength(max));

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  success: Schema.Struct({
    success: Schema.Boolean,
    output: Schema.Json,
    error: Schema.optionalKey(Schema.String),
  }),
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    RemoteWorkspace.RemoteWorkspace,
    ThreadManagementService.ThreadManagementService,
  ],
};

const read = Tool.make("remote_read_files", {
  ...shared,
  description:
    "Read project-relative UTF-8 files on the bound runner. Keep read_revision for guarded edits. Follow suggested_call for partial files.",
  parameters: Schema.Struct({
    items: batch(
      Schema.Struct({
        path: TrimmedNonEmptyString,
        start_line: Schema.optionalKey(count),
        limit: Schema.optionalKey(count),
        expected_read_revision: Schema.optionalKey(revision),
      }),
    ),
    with_line_numbers: Schema.optionalKey(Schema.Boolean),
    max_result_bytes: Schema.optionalKey(count),
  }),
}).annotate(Tool.Readonly, true);

const search = Tool.make("remote_search", {
  ...shared,
  description:
    "Search text in the bound project. Use literal for exact text and regex for patterns.",
  parameters: Schema.Struct({
    queries: batch(
      Schema.Struct({
        pattern: TrimmedNonEmptyString,
        pattern_mode: Schema.optionalKey(Schema.Literals(["literal", "regex"])),
        path: Schema.optionalKey(TrimmedNonEmptyString),
        limit: Schema.optionalKey(count),
        context_before: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        context_after: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        include_globs: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
        exclude_globs: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
        result_mode: Schema.optionalKey(
          Schema.Literals(["matches", "files_with_matches", "count"]),
        ),
        timeout_secs: Schema.optionalKey(count),
      }),
    ),
    max_result_bytes: Schema.optionalKey(count),
  }),
}).annotate(Tool.Readonly, true);

const guardedFile = { path: TrimmedNonEmptyString, expected_read_revision: revision };
const content = Schema.String.check(Schema.isMaxLength(524_288));
const edit = Tool.make("remote_edit_files", {
  ...shared,
  description:
    "Apply a transactional batch on the bound runner. Existing files require expected_read_revision from remote_read_files. Reread if the revision is stale. Use one change per path.",
  parameters: Schema.Struct({
    changes: batch(
      Schema.Union([
        Schema.Struct({ kind: Schema.Literal("create"), path: TrimmedNonEmptyString, content }),
        Schema.Struct({ kind: Schema.Literal("write"), ...guardedFile, content }),
        Schema.Struct({ kind: Schema.Literal("delete"), ...guardedFile }),
        Schema.Struct({
          kind: Schema.Literal("rename"),
          ...guardedFile,
          to_path: TrimmedNonEmptyString,
        }),
        Schema.Struct({
          kind: Schema.Literal("edit"),
          ...guardedFile,
          edits: batch(
            Schema.Struct({
              kind: Schema.Literal("replace_exact"),
              old_text: content.check(Schema.isMinLength(1)),
              new_text: content,
            }),
            20,
          ),
        }),
      ]),
      16,
    ),
    dry_run: Schema.optionalKey(Schema.Boolean),
  }),
}).annotate(Tool.Destructive, true);

const review = Tool.make("remote_review_changes", {
  ...shared,
  description:
    "Inspect the bound project's Git diff. Omit scope for workspace changes, including untracked files. Follow next_call to page.",
  parameters: Schema.Struct({
    scope: Schema.optionalKey(
      Schema.Union([
        Schema.Struct({ kind: Schema.Literal("workspace") }),
        Schema.Struct({
          kind: Schema.Literal("committed"),
          base_commit: TrimmedNonEmptyString,
          head_commit: TrimmedNonEmptyString,
        }),
      ]),
    ),
    paths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    max_hunks: Schema.optionalKey(count),
    max_hunk_lines: Schema.optionalKey(count),
    max_page_bytes: Schema.optionalKey(count),
    continuation: Schema.optionalKey(TrimmedNonEmptyString),
  }),
}).annotate(Tool.Readonly, true);

const run = Tool.make("remote_run", {
  ...shared,
  description:
    "Run a project check on the runner. Follow any job_handle with remote_observe_job. If the reply is lost, use remote_list_jobs before retrying. Requires Full access.",
  parameters: Schema.Struct({
    action: Schema.Literals(["check", "lint", "test", "format_check"]),
    cwd: Schema.optionalKey(TrimmedNonEmptyString),
    adapter: Schema.optionalKey(Schema.Literals(["auto", "node", "rust", "go", "python"])),
    timeout_secs: Schema.optionalKey(count),
  }),
});

const list = Tool.make("remote_list_jobs", {
  ...shared,
  description: "Recover recent runner checks and their job handles for the bound project.",
  parameters: Schema.Struct({
    limit: Schema.optionalKey(count.check(Schema.isLessThanOrEqualTo(100))),
  }),
}).annotate(Tool.Readonly, true);

const job_handle = TrimmedNonEmptyString.check(Schema.isMaxLength(172));
const observe = Tool.make("remote_observe_job", {
  ...shared,
  description:
    "Read a remote job's status and log tail using its job_handle. Pass after_observation_token from the previous result for incremental logs.",
  parameters: Schema.Struct({
    job_handle,
    wait_secs: Schema.optionalKey(count.check(Schema.isLessThanOrEqualTo(45))),
    tail_lines: Schema.optionalKey(count.check(Schema.isLessThanOrEqualTo(200))),
    after_observation_token: Schema.optionalKey(TrimmedNonEmptyString),
    page: Schema.optionalKey(Schema.Boolean),
  }),
}).annotate(Tool.Readonly, true);

const stop = Tool.make("remote_stop_job", {
  ...shared,
  description: "Cancel the bound project's remote job using its job_handle. Requires Full access.",
  parameters: Schema.Struct({ job_handle }),
}).annotate(Tool.Destructive, true);

export const RemoteWorkspaceToolkit = Toolkit.make(
  read.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  search.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  edit.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  review.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  run.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  list.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  observe.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  stop.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
