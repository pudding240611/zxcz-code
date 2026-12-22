# Workflows

Workflows (Labs) are durable TypeScript scripts that chain agents, code steps, schedules, webhooks, issue/PR triggers, and human approvals into multi-stage runs that survive server restarts. Each completed step is checkpointed so restarts resume where they left off.

Use a **scheduled task** for a single prompt on a timer or webhook; use a **workflow** for multi-stage pipelines (e.g., triage → fix → approval → release).

## Enable workflows

Turn on **Settings → Labs → Workflows** on the server that will run them (or set `"workflowsEnabled": true` in `userdata/settings.json` under the zxcz Code home on headless servers). Existing runs pause while disabled and resume when re-enabled.

## Create a workflow

Place `.ts` files in the `workflows` folder of the server’s zxcz Code home. Fresh installs default to `~/.zxcz` (existing `~/.t3` installs stay in place); if the server starts with `ZXCZ_HOME` or `--base-dir`, use that home. Set `ZXCZ_WORKFLOWS` on the server to override the default with another directory or one definition file. The server watches the path and reloads valid edits.

For the `ZXCZ_*` workflow and proposal variables in this guide, the corresponding `T3CODE_*` alias is used when the new value is unset or blank.

- **With an agent (recommended)**: Copy the [`t3-workflows` skill](https://github.com/pudding240611/zxcz-code/blob/main/skills/t3-workflows/SKILL.md) into your agent's skills folder (e.g. `~/.claude/skills/` or `~/.agents/skills/`) and describe what you want.
- **Directly**: Edit files in the workflows folder or use **Definitions** on the Workflows page (**Open workflows** in the command palette; saving/deleting in the app requires terminal access).

Example (`release.ts` in the workflows folder):

```ts
const { workflow, step, ask, stop, title } = T3;

export default workflow(
  "release",
  { version: 1, payload: Schema.Struct({ name: Schema.String }) },
  Effect.fn(function* (payload) {
    yield* title(`Release ${payload.name}`);
    const notes = yield* step("notes", { returns: Schema.String }, Effect.succeed("3 fixes"));
    const answer = yield* ask("ship", {
      title: `Ship ${payload.name}? ${notes}`,
      choices: ["Ship", "Hold"],
    });
    if (Option.isNone(answer) || answer.value.choice !== "Ship") return yield* stop("held back");
    return { shipped: payload.name };
  }),
);
```

- `T3`, `Effect`, `Schema`, and `Option` are globals—no imports needed.
- Filenames may use letters, digits, `-`, `_`, and `.`. Dot-files and subfolders are ignored (put shared helpers in a subfolder; restart the server after editing imported helpers).
- **Versioning**: Keep older workflow versions defined while they have unfinished runs; bump `version` to deploy new steps alongside active runs.

## Run multi-agent development on one machine

Copy [`personal-development.ts`](../../apps/server/examples/workflows/personal-development.ts) from the source repository into the server's workflows directory after enabling Workflows. Register a regular project folder and configure at least two Provider instances in **Settings → Providers**. Avoid the **No project** folder because zxcz Code gives each of its threads a separate workspace. Use the configured instance IDs and model IDs in the run input.

Keep each version registered while its runs or cleanup are unfinished so it can finish or release its workspace lease after a restart. The example includes versions 3, 4, and 5. New CLI runs use version 5.

Save this JSON as `development.json` and edit the project path, requirement, model choices, and verification recipe.

```json
{
  "project": "/home/user/app",
  "requirement": "Add validation for empty project names and cover it with a test",
  "mode": "develop",
  "lead": { "instanceId": "codex", "model": "your-codex-model" },
  "reviewers": [{ "instanceId": "antigravity", "model": "your-gemini-model" }],
  "verification": "git-diff-check"
}
```

```sh
zxcz workflow start personal-development --input "$(cat development.json)" --key project-name-validation
```

- `review` mode returns a plan after parallel reviews. `develop` requires the registered absolute project path without symlink aliases. It implements the plan, runs `verification` in the project directory, and asks a separate instance to audit the resulting files and test output. After a failed check or a request for changes, it makes one revision and runs both checks again. After cancellation, the workspace stays reserved until cleanup can confirm the implementation agent has settled.
- Set `implementer` or `auditor` to choose a different instance and model. By default, the lead implements and an available reviewer audits. An optional `leadFallback` takes over planning after a confirmed usage limit and must be a different instance from the lead and all reviewers. An optional `implementerFallback` takes over a quota-limited implementation only after you approve the handoff. Use a separate auditor when your reviewer is also a backup implementer.
- For `lead`, `implementer`, or `auditor`, pass a non-empty array to choose from an ordered list just before that role starts. For example, `"lead": [{"instanceId":"codex","model":"your-model","when":"surplus","options":[{"id":"reasoningEffort","value":"high"}]},{"instanceId":"codex","model":"your-model"},{"instanceId":"claude","model":"your-claude-model"}]` tries high reasoning effort when there is surplus quota, then the normal configurations in order. For a lead that shares a weekly pool, put the expensive model behind `"when":"paced"` and follow it with a cheaper model at lower effort. For execution, list the high-effort options for your preferred pools with `"when":"surplus"`, followed by ordinary fallbacks. Single model objects use the specified model directly. Inspect the selected candidate and its reason with `zxcz workflow show <run> --json`.
- The definition provides `git-diff-check` for unstaged whitespace errors, `workflow-tests` for zxcz Code's workflow tests, and `server-typecheck` for its server typecheck. Select a recipe ID in `verification`. The `workflow-tests` and `server-typecheck` recipes execute checkout code and require `"implementationMode": "full-access"` and plan approval. Development verification runs on a POSIX server with a five-minute deadline. Each check records its recipe, attempt, Git HEAD, and a fingerprint of the local changes. The audit must still match that revision for development to complete. The step result gives the full log path outside the project and the last lines on failure.
- The workflow writes to the registered directory and leaves the changes there for review. It reserves the workspace against other runs of this workflow until completion or cancellation. Avoid editing the same files from other threads during a run.
- Follow the run and answer approvals in **Workflows**. With `git-diff-check`, set `requirePlanApproval` to `false` if starting the run already approves implementation. Provider command and file permissions still apply. `implementationMode` defaults to `approval-required` and can be set to `auto` or `auto-accept-edits` where the implementation provider supports it. Review, planning, and audit prefer native Plan mode with `reviewMode` (Supervised by default). Providers without advertised native Plan support receive the read-only brief in their default interaction mode with Supervised permissions.

## Collect and review optimization proposals

Optimization proposals are suggestions for a registered project. Submit one yourself or collect them from a bot. The proposal keeps its sources together so you can review the evidence before starting work.

Open **Optimization proposals** in Project Settings for the checkout that owns the proposal, or open **Dispatch console** (**Open dispatch console** in the command palette) to review proposals, active iterations, upstream radar scans, and memory hygiene in one place. Review the description, evidence, and sources, then accept or dismiss the proposal. Reopen a dismissed proposal to return it to **New**. If an autonomous iteration ends as **Reverted** or **Needs attention**, retry it from the proposal view or with `zxcz proposals triage <proposal-id> --project <project-id> --revision <n> --disposition accepted --retry`.

Hand off an accepted proposal to a model from any enabled coding agent, or to a workflow on the checkout's environment if you have terminal access. To use `personal-development`, register the workflow as [described above](#run-multi-agent-development-on-one-machine) and choose lead and reviewer models from different provider instances. The workflow starts in review mode. You can open the resulting thread or run from the proposal's handoff history.

### Scan upstream git remotes

For local projects, **Upstream radar** inspects configured upstream git remotes, scores candidate fixes, and ingests them as deduplicated optimization proposals while tracking the last scanned commit per remote.

```sh
zxcz radar sources --project your-project-id
zxcz radar scan --project your-project-id --fetch --dry-run
zxcz radar scan --project your-project-id --fetch
```

### Collect from OpenSWE Muse Bot

Install the [OpenSWE `muse-bot`](https://github.com/OpenSWE/muse-bot) CLI on the environment's server and sign in there. Set these variables for the server process as needed.

- `ZXCZ_MUSE_BOT_BINARY` points to the executable if it is outside the server's PATH.
- `MUSE_COOKIES` points to the CLI's saved cookie file if you use a custom location.
- `MUSE_VM_ID` selects the Muse VM to collect from.
- `MUSE_NO_AUTO_LOGIN=1` keeps unattended pulls from opening a login prompt. The collector already sets this for its subprocesses.

Choose which sources to pull in Project Settings, or run this on the server with your registered project ID.

```sh
zxcz proposals pull-muse --project your-project-id --sources ideas,goals,feed --json
```

If the result sets `authRequired`, sign in to the Muse CLI on the server and retry. To collect hourly, enable Workflows, copy [`collect-proposals.ts`](../../apps/server/examples/workflows/collect-proposals.ts) into the server's workflows directory, and set `defaultProjectId` to your registered project ID.

### Send proposals from other bots

[`yincongcyincong/MuseBot`](https://github.com/yincongcyincong/MuseBot), Feishu, Telegram or Discord bridges, and custom scripts can send a title and description. Supply a stable external ID to deduplicate retries. You can attach evidence when submitting over RPC or MCP.

- For an external RPC client, grant `proposals:submit` and enroll its session for the intended projects. Set `ZXCZ_PROPOSAL_SOURCE_PROJECTS` on the server to a JSON map of session IDs to project ID arrays, such as `{"bot-session-id":["your-project-id"]}`. Call `optimizationProposals.submit` with the destination `projectId`.
- For an [approved MCP client](./outside-agents.md), enroll its session in the same map and call `submit_optimization_proposal` with the destination `projectId`. An agent already running inside a project can submit to that project.
- For a script running on the server host, use the local CLI.

```sh
zxcz proposals submit --project your-project-id --title "Reuse build outputs" \
  --body "Cache the build artifacts used by these checks." --external-id bridge-message-123 --json
```

## CLI commands

```sh
zxcz workflow start <name> --input '<json>' --key <key>
zxcz workflow list [--status paused] [--tag <tag>] [--subject <url or id>]
zxcz workflow show <run> [--json]
zxcz workflow resume <run>
zxcz workflow cancel <run> [--reason '<why>']
zxcz workflow questions [--kind <kind>]
zxcz workflow signal '{"choice":"yes"}' --run <run> --wait <name>
zxcz workflow signal '<json>' --workflow <name> --channel <channel>
zxcz workflow withdraw --run <run> --wait <name> [--reason '<why>']
zxcz workflow hooks
zxcz workflow store list
zxcz workflow store set <key> '<json>'
```

- `--key` deduplicates starts across retries and version bumps.
- `signal` answers an open question or wakes a channel wait (signals sent before a channel wait are buffered for 7 days by default).
- `withdraw` cancels an open question so `ask` returns `None`.
- `store` reads/writes shared state persisted between runs.

## Choose an agent by available quota

In the workflow body, use `T3.quota.choose` before an `agent` step. Each call takes a unique step name, and the workflow reuses the recorded decision on replay.

```ts
const build = Effect.fn(function* () {
  const decision = yield* T3.quota.choose("select-builder", candidates, { project });
  if (decision.outcome === "unavailable") {
    return yield* T3.stop(
      decision.earliestRecoveryAt
        ? `${decision.reason} Earliest known recovery ${decision.earliestRecoveryAt}.`
        : decision.reason,
    );
  }
  yield* T3.agent("build", { project, model: decision.candidate, brief });
});
```

Each candidate takes the same fields as an agent's `model` and an optional `when`. Pass the destination `project` to skip disabled instances and unavailable models before checking quota. The default `"any"` allows instances with unknown quota. Use `"paced"` for candidates that need a fresh reading with no known pace or short-window pressure. Use `"surplus"` for higher-cost candidates that need a fresh reading with short-window headroom and at least one weekly or monthly window. In every applicable long window, the percentage of the budget used must be below the percentage of time elapsed. Eligible reset cards add to the long-window budget of the account that holds them. Redeem cards manually. Exhausted candidates are skipped, and ordinary candidates under quota pressure are considered after the other choices.

For custom routing, call `T3.quota.read({ instanceIds?, refresh? })` inside a `step` or `onEnd`, and use `T3.quota.Snapshot` as the step's return schema if you want to keep the readings. It reads enabled instances on this server and refreshes by default. Native limits appear under `windows`, and gateway limits are grouped anonymously under `pool.readings`. Provider instances that share a matched CLIProxyAPI gateway route use the same upstream quota pool. Instances without readings have `status: "unknown"`. `T3.quota.select(candidates, snapshot, now)` is pure and takes an epoch timestamp in milliseconds. Both `choose` and `select` accept `sessionThresholdPercent` (90), `aheadMarginPercent` (15), and `maxAgeMs` (15 minutes). Set `refresh: false` on `read` or `choose` to use cached readings, or pair it with `refreshStaleSources: true` to refresh only stale or unread linked usage-limit sources.

Use `strategy: "codex-pace"` to rank Codex candidates by available headroom and time to renewal. Set `workload: "heavy"` for a step that needs fresh readings from both the five-hour and weekly windows. Reset cards can affect the ranking, and redemption remains manual.

A workflow can opt in to `T3.quota.waitForAvailability` after an exhausted selection or a confirmed usage-limit failure. A parked run shows **Waiting for quota**, survives a server restart, and checks the current quota when it wakes. Use **Resume now** or `zxcz workflow resume <run>` to check early. Cancel ends the run and removes the scheduled wake.

## Questions, tags, and subjects

- **Question kinds & tags**: Declare `asks: { kindKey: "Label" }` in workflow options and pass `kind` to `ask(...)` to filter open questions under **Needs you** (and `zxcz workflow questions --kind <kind>`). Use `tags([...])` to label runs for filtering.
- **Rich choices & links**: Pass `links: [{ label, url }]` and choice objects `{ value, description, requireReason }` to require an explanation before answering. Answers record `answeredAt` and `answeredBy`.
- **Subjects**: Call `subject(issueOrPrOrThreadOrUrl)` (or pass `{ subject }` to `start(...)`) to display and link the target item in run lists, issue/PR views, and `zxcz workflow list --subject <url>`.

## Concurrency limits

- **Whole-workflow cap**: Set `concurrency: 4` in workflow options.
- **Step pools**: Wrap a section in `within("builders", { limit: 4 }, ...)` (`limit: 1` acts as a lock). Waiting runs show as **Queued** in FIFO order; resumed runs re-acquire their pools first.
- Avoid nesting `within` on the same pool name (or a workflow's own concurrency pool), and avoid holding a lock across `invoke` if the child needs the same pool. Step names starting with `@pool:` are reserved.

## Triggers

- **Schedules**: `every` runs on an interval; `daily` runs at a local time of day (skipped if missed by >10 minutes while offline).
- **Webhooks**: Run `zxcz workflow hooks` to get each hook's secret path (prepend your server URL). Deduplicates retries by delivery header (e.g. `X-GitHub-Delivery`), rejects bodies >1 MiB, and rate-limits to 60 runs/min (`429`). Blocked if managed policy disables webhooks.
- **Issues & PRs**: Triggers automatically on new issues or PRs via **Settings → Source control & issues** (polled ~every minute; only items opened after the workflow first loads).

## Follow runs, agent threads, and failures

Open **Open workflows** from the command palette (web/desktop) to filter **Needs you**, **Running**, or **All**, inspect agent threads, answer questions, resume, or cancel runs.

- **Agent steps**: Each `agent` step runs in a regular thread (hidden from sidebar lists) that you can open live from the run. Supports custom `workspace`, `runtimeMode`, `interactionMode`, `title`, typed `returns`, and [linked environments](./remote-access.md#link-another-environment).
- **Retries & pausing**: Failed code steps auto-retry after 5, 20, and 80 minutes (or immediately on **Resume**). Failed or timed-out agent steps pause for manual resume (offline-start failures auto-retry). Cancelling stops active agent turns and child runs permanently.
- **Skipped runs**: Up to 500 skipped top-level runs are kept per workflow (configurable via **Settings → Labs → Skipped runs kept** or `"workflowSkippedRunsKept"` in `settings.json`).
- **Always-on requirement**: Runs only advance while the server that started them is online.

## Iterate on accepted proposals

Install [`autonomous-iteration.ts`](../../apps/server/examples/workflows/autonomous-iteration.ts)
in the server's workflows directory. Set `ZXCZ_WORKFLOW_PROJECTS` on the server to enroll
the project's ID for this version, for example `{"autonomous-iteration@1":["my-project-id"]}`.

Run it with the enrolled `projectId`, separate `planner`, `writer`, and `auditor` candidate lists
(each containing `instanceId` and `model`), and an optional verification `recipe` (defaults to `git-diff-check`). To hand off from proposal settings, add the candidate lists to `defaultModelsByProject` in the installed workflow.
To target a particular accepted revision, pass `proposal` with its `id` and `revision`. Otherwise
the workflow selects one accepted revision by priority. It parks when quota has a known reset,
works in a separate local worktree on Linux or macOS, and keeps a passing, independently approved change as one
local commit for you to review. Use a single Git checkout and Plan-capable providers for planning and audit.
With project memory writes enabled, recurring failure lessons create a proposal for triage
after three distinct UTC reporting days.
