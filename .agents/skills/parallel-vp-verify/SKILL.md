---
name: parallel-vp-verify
description: Run targeted vp verification (fmt, lint, unit/browser tests, typecheck, i18n:check) via background subagents adapted to host/cgroup resource limits so slow checks never block the primary agent or trigger OOM kills. Use whenever verifying code changes in this repository.
---

# Resource-Adaptive Background `vp` Verification

Do not block the primary agent turn waiting synchronously on slow `vp test`, `vp run typecheck`, or `vp run knip:check` loops, and never oversubscribe a memory- or CPU-constrained cgroup.

## 1. Fast inline lane (~2-5s)

Run directly in the primary agent right after edits:

- `vp fmt --write <touched files>`
- `vp lint <touched ts/tsx files>`

## 2. Background subagent verification (adapt to `<resource_budget>`)

Offload slow checks to background subagent(s) via `invoke_subagent` so the primary agent can keep working and only synchronize via reactive wakeup before committing or handing back:

- **Constrained host/cgroup** (`MemoryMax <= 16 GiB`, `MemoryHigh <= 12 GiB`, or `Effective CPU <= 4`, such as Linux agent scopes):
  - Launch **1 background verifier subagent** that runs heavy checks **serially** inside that single worker:
    1. `vp test run --maxWorkers 1 <affected test files>` (include `apps/web/src/reactCompilerCoverage.test.ts` when web components changed)
    2. `vp run --filter <affected package> typecheck` (one package at a time)
    3. `vp run i18n:check` (when UI copy or translations changed)
    4. `vp run knip:check` (once before commit; automatically runs its two passes serially under tight cgroups)
  - Never spawn two concurrent heavy TypeScript compilers (`tsrs`, `knip`, `vp lint`, or multi-worker Vitest) on a constrained host.
- **Unconstrained host** (`MemoryMax > 16 GiB` and `Effective CPU >= 6`):
  - Launch up to **2 parallel background verifier subagents**:
    - Subagent A: targeted `vp test run <affected test files>`
    - Subagent B: `vp run --filter <affected package> typecheck` + `vp run i18n:check`

## 3. Guardrails

- Never run repo-wide checks (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless explicitly asked.
- On wide diffs where `vp run check:changed` would span dozens of test files, prefer targeted test files per affected package.
- Verifier subagents must never edit source files (except explicit `vp fmt --write` when asked), never launch dev servers, never touch `~/.t3/userdata`, and never kill processes by pattern.
- Each verifier returns a concise pass/fail summary with exact commands, exit codes, test counts, and verbatim errors if anything fails.
