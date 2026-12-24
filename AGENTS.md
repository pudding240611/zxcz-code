# zxcz Code

zxcz Code is a self-hosted workspace for coding agents maintained by zxcz. It is an unofficial fork of T3 Code. See the [project README](README.md), [MIT license](LICENSE), and [upstream trademark policy](TRADEMARK.md).

The Node WebSocket server runs provider CLIs and serves the web, Electron desktop, and React Native mobile clients. A user can open a thread on one device and continue it from another. Exercise remote connections as well as local ones. Keep WebSocket payloads, long lists, and animation costs in mind when changing the interface.

Development sessions can run inside this workspace. Give each test instance its own data directory and port so contributors can keep using their live session. Renaming upstream names to zxcz is welcome (see [Long-term fork](#north-star)), but a rename must never strand an existing install: keep reading the old name, migrate it in place, and cover the old-to-new path with a test.

## Terminology

- The maintainer of this fork is zxcz. A user operates the workspace. An agent is a coding agent running within it.
- See the [glossary](docs/internals/00_glossary.md) for environments, control hubs, environment profiles, projects, threads, turns, providers, and checkpoints.

## North star

For [A+ remote development](docs/REMOTE_WORKSPACES_A_PLUS.md), oracle-phi runs the sole TypeScript workbench (Web, native iOS and native macOS), sessions, multi-agent orchestration, CPA, model selection and accounts for Codex, Claude and agy. Peer links remain optional for delegation between independent hubs.

New features, settings, and surfaces should make "configure once, work seamlessly across isolated environments from any client" simpler or safer; otherwise they need maintainer sign-off (bug fixes and upstream syncs are exempt).

- **Stay focused and low-cognitive-load.** Prefer smart defaults and hub-managed roaming setup over per-machine knobs or feature sprawl. Every new setting, mode, or surface must justify its ongoing mental cost.
- **A+ remote workspaces.** On account-free Mac/VPS hosts run only the standalone [zxcz-runner](https://github.com/pudding240611/zxcz-runner) runner inside an isolated container or VM, with zero AI CLIs or AI accounts. Use `X-WebCodex-MCP-Surface: zxcz-v1` (with `X-WebCodex-MCP-Profile: direct`). Limit TypeScript integration to Remote Workspace Binding, MCP Policy & Redaction Adapter, Remote Git Adapter and Remote Job Bridge. Never restore the roughly 40,000 lines of deep integration removed in PR #22.
- **Isolation over redaction.** Protect host files and host fingerprints through OS/container/VM boundaries, provider shadow homes, env sanitization, provider-specific opt-outs, and least-privilege per-environment credentials—never rely on prompt instructions or output scrubbing as the isolation boundary (credential scrubbing in logs, telemetry, and feedback remains as defense in depth).
- **Enforce boundaries on both sides.** Server-side identity, scope, mode ceilings, and route authorization govern what can be called; host/container isolation governs what executing processes can touch. A capability that does not work for a target environment or peer-linked thread must fail or disable with a visible reason—never fall back silently to another host or placeholder checkout.
- **Profile-scoped roaming.** Environment profiles (e.g. `work` vs. `personal`) are a proposed concept for carrying approved skills, non-secret MCP templates, and explicitly reviewed memory across environments keyed by repository identity. Recall never crosses profiles implicitly, and running threads stay pinned to their owning environment.
- **Subtract at the product surface.** Hide or stop extending features outside the north star. Do not delete upstream code unless the maintainer has chosen to hard-fork that area; fork-only code may be deleted outright.
- **Native projects remain first-class.** Local and desktop-hosted servers still support native projects.
- **Long-term fork.** zxcz Code no longer tracks upstream wholesale and shares no Git history with it. Port only upstream security fixes and Codex, Claude and agy protocol or adapter fixes; skip upstream polish, new features and fixes to hidden providers or non-core integrations. Replacing upstream branding, names and markers with zxcz ones is in scope, subject to the rename rule above.

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.t3/userdata` is the developer's live workspace database, in use while you work. Reading or copying from it is fine. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Web, desktop (Electron shell/IPC), and mobile (React Native). Shared logic lives in `packages/client-runtime`.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages.** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked—CI owns the full suite.
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run typecheck` (`effect-tsgo tsrs --noEmit`). Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Follow [15_testing.md](docs/internals/15_testing.md) for what to test, bug-fix proof, draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible frontend changes one integrated pass in a real client: `test-t3-app` for web, `test-t3-mobile` for mobile (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Use the free `Replay (dev)` provider unless the change depends on a real provider (then pick its cheapest model, e.g. Haiku or Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro rather than rebuilding from scratch.

## Evals

`evals/` checks how real models behave with zxcz Code's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so. Exception: the maintainer's [continuous contributor](#continuous-contributor) has standing permission.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill. See [Forge mirror](docs/operations/00_development.md#forge-mirror-optional).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

### Continuous contributor

The maintainer runs one autonomous contributor (currently OpenAI Dot) that keeps opening PRs without being asked; the maintainer reviews them in batches. Only that agent uses this section.

- Work on `dot/<topic>` branches cut from the latest `main`, one problem per PR, opened as a Draft. Never stack branches or push to `main`.
- Pick work in this order: red CI on `main`, then open issues labeled [`dot`](https://github.com/pudding240611/zxcz-code/issues?q=is%3Aissue+is%3Aopen+label%3Adot) (lowest number first, comment to claim one, `Closes #N` in the PR), then a missing regression test for a bug in scope. Upstream ports (`upstream(...)` issues) follow the porting notes in the issue. Do not start features, settings, or surfaces that need a product decision.
- In scope: A+ remote workspaces, orchestration and delegation, the Codex, Claude and agy adapters, the web, iOS and macOS clients, server updates and service management, CI and test health, and zxcz renames that follow the rename rule above. Out of scope unless a `dot` issue asks for it: hidden providers (Cursor, Grok, Fx, Kiro, Muse, OpenCode, Pi, ACP Registry), non-GitHub source control, file-format previews and terminal-link patterns, and upstream ports outside the [Long-term fork](#north-star) policy.
- Keep a PR under about 800 changed lines. Larger work needs a `dot` issue with a design first, then a series of PRs.
- Do not wait for review or green CI before starting the next item. If CI fails on one of your PRs, fix it on the same branch, then continue.
- Pause when 5 of your PRs are open, and resume once the maintainer closes or merges some. An independent reviewer agent reviews each PR before the maintainer merges; address its findings on the same branch.
- Before starting, check open issues and the last 30 PRs so you do not duplicate work.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `apps/server` - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it; `apps/mobile` is React Native; `apps/marketing` is the site.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state shared by web and mobile.
- `.repos/` - vendored read-only references. Never edit or import from them (`vpr sync:repos` updates them; if sparse-checked-out, read via `git show origin/main:.repos/<path>`).

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| T3 Connect & relay                         | [06_t3-connect.md](docs/internals/06_t3-connect.md)                                                                                                                                               |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Telemetry & analytics                      | [08_product-analytics.md](docs/internals/08_product-analytics.md)                                                                                                                                 |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; `t3code/no-low-value-comments` enforces this).
- React effects are only for synchronizing with external systems. Derive in render and act in handlers; any remaining effect states its reason via `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
