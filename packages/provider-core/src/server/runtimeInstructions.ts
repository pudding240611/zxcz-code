import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { AgentResourceBudgetSummary } from "@t3tools/shared/resourceBudget";

import type {
  ProviderAdapterV2ProfileConfig,
  ProviderAdapterV2RuntimePolicy,
} from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `feedback` only when the user asks you to send workspace feedback.",
  auto: "`feedback` reports are wanted and cheap. Send one, then continue, when a workspace tool fails or gives a wrong result, the user corrects how you use workspace tools, or a workspace capability you looked for is missing. Once per problem; also when the user asks. Only about workspace tooling, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, not gh or cafe, to read, list, open, edit, review, reply on, close, or merge PRs, and ci_logs and ci_rerun for their checks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  readonly workspaceMcpAvailable?: boolean;
  readonly resourceBudget?: AgentResourceBudgetSummary | undefined;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?:
    | Pick<
        ProviderAdapterV2RuntimePolicy,
        | "cwd"
        | "workspace"
        | "workspaceInstructions"
        | "workspaceInstructionsWithoutMcp"
        | "resourceBudget"
        | "profileConfig"
      >
    | undefined;
}): string {
  void runtime.harness;
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const modelLine =
    model && model !== "auto" && model !== "default"
      ? `Active model: ${modelLabel}${effortInfo}. `
      : "";
  const runtimeInfo = `<runtime_info>${modelLine}You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42).</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const { runtimePolicy } = runtime;
  const workspace =
    runtimePolicy === undefined
      ? ""
      : buildWorkspaceInstructions(runtimePolicy, runtime.workspaceMcpAvailable);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  const resourceBudget = buildResourceBudgetInstructions(
    runtime.resourceBudget ?? runtimePolicy?.resourceBudget,
  );
  const personalInstructions = buildPersonalInstructionsBlock(runtimePolicy?.profileConfig);
  const profileSkills = buildProfileSkillsBlock(runtimePolicy?.profileConfig);
  return [linked + feedback, workspace, resourceBudget, personalInstructions, profileSkills]
    .filter(Boolean)
    .join("\n\n");
}

const formatMemoryLimit = (bytes: number | "infinity" | undefined): string => {
  if (bytes === undefined) return "unknown";
  if (bytes === "infinity") return bytes;
  if (bytes < 1024 ** 2) return `${bytes} B`;
  if (bytes < 1024 ** 3) return `${Number((bytes / 1024 ** 2).toFixed(2))} MiB`;
  return `${Number((bytes / 1024 ** 3).toFixed(2))} GiB`;
};

export function buildResourceBudgetInstructions(
  budget: AgentResourceBudgetSummary | undefined,
): string {
  if (budget === undefined) return "";
  const { effectiveCpuCores, memoryMaxBytes, memorySwapMaxBytes, cpuQuotaPercent } = budget;
  const cpuQuota =
    typeof cpuQuotaPercent === "number" ? `${cpuQuotaPercent}%` : (cpuQuotaPercent ?? "unknown");
  return `<resource_budget>
Effective CPU: ${Number(effectiveCpuCores.toPrecision(4))} cores. MemoryMax=${formatMemoryLimit(memoryMaxBytes)}, MemorySwapMax=${formatMemoryLimit(memorySwapMaxBytes)}, CPUQuota=${cpuQuota}.
Run heavy builds, typechecks, linters and tests serially (tsrs, tsc, vitest, vp lint, knip, i18n:check). Cap workers (--maxWorkers 1 or --concurrency-limit 1).
</resource_budget>`;
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and each block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const PROFILE_PERSONAL_INSTRUCTIONS_MAX_BYTES = 3_900;
const PROFILE_SKILLS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

const truncateUtf8ToBytes = (value: string, maxBytes: number): string => {
  if (maxBytes <= 0) return "";
  let used = 0;
  let result = "";
  for (const ch of value) {
    const chBytes = byteLength(ch);
    if (used + chBytes > maxBytes) break;
    used += chBytes;
    result += ch;
  }
  return result.trimEnd();
};

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

const escapeClosingTag = (value: string, tag: string): string =>
  value.replaceAll(new RegExp(`</${tag}\\s*>`, "giu"), `‹/${tag}›`);

export function buildPersonalInstructionsBlock(
  profileConfig: ProviderAdapterV2ProfileConfig | undefined,
): string {
  const raw = profileConfig?.personalInstructions?.trim();
  if (!raw) return "";
  const safeBody = escapeClosingTag(raw, "personal_instructions");
  const head = [
    "<personal_instructions>",
    "These are the user's personal global preferences for this environment profile. Follow them unless they conflict with repository rules or explicit instructions in the current request.",
  ];
  const tail = ["</personal_instructions>"];
  const full = [...head, safeBody, ...tail].join("\n");
  if (byteLength(full) <= PROFILE_PERSONAL_INSTRUCTIONS_MAX_BYTES) {
    return full;
  }
  const notice = "[truncated]";
  const overhead = byteLength([...head, "", notice, ...tail].join("\n"));
  const trimmed = truncateUtf8ToBytes(safeBody, PROFILE_PERSONAL_INSTRUCTIONS_MAX_BYTES - overhead);
  return [...head, trimmed, notice, ...tail].join("\n");
}

export function buildProfileSkillsBlock(
  profileConfig: ProviderAdapterV2ProfileConfig | undefined,
): string {
  if (!profileConfig || profileConfig.skills.length === 0) return "";
  const head = [
    "<profile_skills>",
    "Approved global skills for this environment profile. Read the referenced SKILL.md file before applying a skill when relevant:",
  ];
  const tail = ["</profile_skills>"];
  const entries = profileConfig.skills.map((skill) => {
    const summary = toSingleLine(skill.description || skill.title)
      .replaceAll("<", "‹")
      .replaceAll(">", "›");
    return `- ${folderLabel(skill.slug)} (${folderPath(skill.skillPath)}): ${summary}`;
  });
  // Reserve room for the line that counts skills left out so the block stays below Codex's 4,000-byte cap.
  let budget = PROFILE_SKILLS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<
    ProviderAdapterV2RuntimePolicy,
    "cwd" | "workspace" | "workspaceInstructions" | "workspaceInstructionsWithoutMcp"
  >,
  workspaceMcpAvailable = true,
): string {
  if (!workspaceMcpAvailable && runtimePolicy.workspaceInstructionsWithoutMcp !== undefined) {
    return runtimePolicy.workspaceInstructionsWithoutMcp;
  }
  if (runtimePolicy.workspaceInstructions !== undefined) return runtimePolicy.workspaceInstructions;
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
