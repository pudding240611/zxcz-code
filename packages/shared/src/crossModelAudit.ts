import type { ModelSelection } from "@t3tools/contracts";

export interface ParsedAuditCommand {
  readonly focus: string;
}

const AUDIT_COMMAND_PATTERN = /^\/audit(?:\s+([\s\S]*))?$/i;

/** Parses a standalone `/audit` or `/audit <focus>` composer command. */
export function parseAuditCommand(text: string): ParsedAuditCommand | null {
  const trimmed = text.trim();
  const match = AUDIT_COMMAND_PATTERN.exec(trimmed);
  if (!match) return null;
  return { focus: (match[1] ?? "").trim() };
}

function sameModelSelection(a: ModelSelection, b: ModelSelection): boolean {
  return a.model === b.model && a.instanceId === b.instanceId;
}

function formatReviewerTarget(selection: ModelSelection): string {
  const options =
    selection.options && selection.options.length > 0
      ? ` (${selection.options.map((option) => `${option.id}=${String(option.value)}`).join(", ")})`
      : "";
  return `\`${selection.instanceId}\` / \`${selection.model}\`${options}`;
}

export function buildCrossModelAuditPrompt(input: {
  readonly scopeDescription?: string | undefined;
  readonly focus?: string | undefined;
  readonly currentModel?: ModelSelection | null | undefined;
  readonly configuredReviewers?: ReadonlyArray<ModelSelection> | undefined;
}): string {
  const configured = (input.configuredReviewers ?? []).filter(
    (candidate) => input.currentModel == null || !sameModelSelection(candidate, input.currentModel),
  );
  const scope = input.scopeDescription?.trim() || "the current repository changes (`git diff`)";
  const focusLine =
    input.focus && input.focus.trim().length > 0
      ? `\nAdditional audit focus: ${input.focus.trim()}`
      : "";

  const reviewerDirective =
    configured.length > 0
      ? `Launch parallel read-only \`delegate_task\` reviews (\`role: "review"\`, \`mode: "async"\`) using these configured cross-model reviewers:\n${configured.map((reviewer) => `- ${formatReviewerTarget(reviewer)}`).join("\n")}`
      : `Call \`orchestrator_capabilities\` to inspect available providers/models, then launch 2 parallel read-only \`delegate_task\` reviews (\`role: "review"\`, \`mode: "async"\`) using distinct ready reviewer models from different providers/families than your own model.`;

  return [
    `Run a **cross-model code audit** on ${scope}.${focusLine}`,
    "",
    "Protocol:",
    "1. Do not modify files before the audit completes.",
    `2. ${reviewerDirective}`,
    "3. Instruct every reviewer to stay strictly read-only, inspect the diff and surrounding code independently, and report ONLY **P0** (crash/data loss), **P1** (security/auth/correctness), and **P2** (edge-case/protocol bugs) with exact `file:line` citations and concrete repro/exploit paths (no style nits).",
    "4. End your turn while delegated reviews run (do not poll); when all reviewers finish, verify each finding against the source to filter false positives, and present a deduplicated summary highlighting consensus findings (flagged by multiple models) vs single-model findings with minimal fix recommendations. Wait for confirmation before editing.",
  ].join("\n");
}
