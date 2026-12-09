import {
  isManagedDriverAllowed,
  OptimizationProposalRpcError,
  WS_METHODS,
  type EnvironmentId,
  type ManagedPolicySummary,
  type OptimizationProposalDetail,
  type OptimizationProposalDisposition,
  type OptimizationProposalGetInput,
  type OptimizationProposalHandoff,
  type OptimizationProposalHandoffInput,
  type OptimizationProposalIterationOutcome,
  type OptimizationProposalMuseSource,
  type OptimizationProposalPullMuseResult,
  type OptimizationProposalSourceKind,
  type OptimizationProposalSubmitInput,
  type OptimizationProposalTriageInput,
  type ProjectId,
  type ScopedProjectRef,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { projectKey } from "./entities.ts";
import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

type ProjectTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly projectId: ProjectId };
};

export const proposalListLimit = 50;
export const proposalHistoryPageSize = 100;
export const proposalPriorities = [0, 1, 2, 3] as const;

export function createOptimizationProposalEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const projectRevision = Atom.family((_key: string) => Atom.make(0));
  const key = ({ environmentId, input: { projectId } }: ProjectTarget) =>
    projectKey({ environmentId, projectId });
  const refreshTrigger = (target: ProjectTarget) => projectRevision(key(target));
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:optimization-proposals:list",
    tag: WS_METHODS.optimizationProposalsList,
    refreshTrigger,
  });
  const detail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:optimization-proposals:detail",
    tag: WS_METHODS.optimizationProposalsGet,
    idleTtlMs: 0,
    refreshTrigger,
  });
  const options = {
    scheduler: createAtomCommandScheduler(),
    concurrency: { mode: "serial" as const, key },
    onSettled: (target: ProjectTarget, registry: AtomRegistry.AtomRegistry) =>
      Effect.sync(() => registry.update(refreshTrigger(target), (revision) => revision + 1)),
  };
  return {
    list: (
      { environmentId, projectId }: ScopedProjectRef,
      disposition?: OptimizationProposalDisposition,
    ) =>
      list({
        environmentId,
        input: {
          projectId,
          limit: proposalListLimit,
          ...(disposition === undefined ? {} : { disposition }),
        },
      }),
    detail: (environmentId: EnvironmentId, input: OptimizationProposalGetInput) =>
      detail({ environmentId, input }),
    submit: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:optimization-proposals:submit",
      tag: WS_METHODS.optimizationProposalsSubmit,
    }),
    triage: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:optimization-proposals:triage",
      tag: WS_METHODS.optimizationProposalsTriage,
    }),
    handoff: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:optimization-proposals:handoff",
      tag: WS_METHODS.optimizationProposalsHandoff,
    }),
    pullMuse: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:optimization-proposals:pull-muse",
      tag: WS_METHODS.optimizationProposalsPullMuse,
    }),
  };
}

export const proposalFilters = {
  all: msg("All", { $context: "filter for proposals in any disposition" }),
  new: msg("New", { $context: "unreviewed proposal status" }),
  accepted: msg("Accepted", { $context: "proposal status" }),
  dismissed: msg("Dismissed", { $context: "proposal status" }),
} as const;
export type ProposalFilter = keyof typeof proposalFilters;

export const proposalSourceLabels = {
  "muse-bot": msg("Muse Bot"),
  cli: msg("CLI"),
  mcp: msg("MCP"),
  rpc: msg("RPC"),
  workflow: msg("Workflow"),
} satisfies Record<OptimizationProposalSourceKind, string>;

export const proposalMuseSourceLabels = {
  ideas: msg("Ideas", { $context: "Muse Bot proposal source" }),
  goals: msg("Goals", { $context: "Muse Bot proposal source" }),
  feed: msg("Feed", { $context: "Muse Bot proposal source" }),
} satisfies Partial<Record<OptimizationProposalMuseSource, string>>;

export const proposalEvidenceLabels = {
  url: msg("URL"),
  file: msg("File", { $context: "proposal evidence type" }),
  thread: msg("Thread", { $context: "proposal evidence type" }),
  note: msg("Note", { $context: "proposal evidence type" }),
} satisfies Record<OptimizationProposalDetail["evidence"][number]["kind"], string>;

export const proposalHandoffLabels = {
  agent: msg("Agent thread"),
  workflow: msg("Workflow"),
} satisfies Record<OptimizationProposalHandoff["destination"], string>;

export const proposalHandoffStatusLabels = {
  pending: msg("Pending", { $context: "proposal handoff status" }),
  dispatched: msg("Dispatched", { $context: "proposal handoff status" }),
  failed: msg("Failed", { $context: "proposal handoff status" }),
} satisfies Record<OptimizationProposalHandoff["status"], string>;

export const proposalIterationOutcomeLabels = {
  claimed: msg("Iteration running", { $context: "proposal iteration status" }),
  kept: msg("Kept", { $context: "proposal iteration status" }),
  reverted: msg("Reverted", { $context: "proposal iteration status" }),
  needs_attention: msg("Needs attention", { $context: "proposal iteration status" }),
} satisfies Record<OptimizationProposalIterationOutcome, string>;

type MuseSourceResult = NonNullable<OptimizationProposalPullMuseResult["sources"]["ideas"]>;
export const proposalMuseErrorLabels = {
  auth_required: msg("Sign-in required"),
  unavailable: msg("Source unavailable"),
  invalid_output: msg("Invalid source output"),
  thread_required: msg("A Muse thread is required."),
  storage_error: msg("Could not save proposals."),
} satisfies Record<NonNullable<MuseSourceResult["error"]>, string>;

const isProposalError = Schema.is(OptimizationProposalRpcError);
const proposalErrors = {
  revision_conflict: msg("This proposal changed. Review the latest revision and try again."),
  destination_unavailable: msg(
    "Could not start the selected destination. Check its configuration and try again.",
  ),
  invalid_disposition: msg("Accept the proposal before handing it off."),
  invalid_input: msg("Check the proposal title, description, and evidence."),
  muse_auth_required: msg("Sign in to Muse on the server, then try again."),
  source_not_enrolled: msg("This source is not enrolled for this project."),
  not_found: msg("This proposal is no longer available."),
  project_not_found: msg("This project is no longer available."),
  muse_unavailable: msg("Muse Bot is unavailable."),
  storage_error: msg("Could not read or save the proposal."),
} satisfies Record<OptimizationProposalRpcError["reason"], string>;

export function proposalFailureMessage(failure: unknown): string {
  return isProposalError(failure) ? proposalErrors[failure.reason] : msg("The request failed.");
}

export function proposalSubmission(
  projectId: ProjectId,
  draft: { title: string; body: string; evidence: string; priority?: number },
): OptimizationProposalSubmitInput | null {
  const title = draft.title.trim();
  const body = draft.body.trim();
  const reference = draft.evidence.trim();
  if (!title || !body || title.length > 200 || body.length > 6_000 || reference.length > 320) {
    return null;
  }
  return {
    projectId,
    title,
    body,
    ...(draft.priority === undefined ? {} : { priority: draft.priority }),
    ...(reference === ""
      ? {}
      : {
          evidence: [{ kind: proposalHttpUrl(reference) ? "url" : "note", reference }],
        }),
  };
}

export function proposalTriageInput(
  detail: Pick<OptimizationProposalDetail, "id" | "projectId" | "revision">,
  disposition: OptimizationProposalDisposition,
  priority?: number,
  retryIteration?: boolean,
): OptimizationProposalTriageInput {
  return {
    projectId: detail.projectId,
    proposalId: detail.id,
    expectedRevision: detail.revision,
    disposition,
    ...(priority === undefined ? {} : { priority }),
    ...(retryIteration ? { retryIteration: true } : {}),
  };
}

export function proposalHttpUrl(reference: string): string | null {
  try {
    const url = new URL(reference);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

type HandoffDestination = OptimizationProposalHandoffInput["destination"];
type HandoffModel = Extract<HandoffDestination, { kind: "agent" }>["modelSelection"];

export function proposalHandoffModels(
  providers: readonly ServerProvider[],
  settings: ServerSettings | undefined,
  projectId: ProjectId,
  managedPolicy?: ManagedPolicySummary,
) {
  return providers.flatMap((provider) => {
    const enabled = settings
      ? resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
      : provider.enabled;
    if (
      !enabled ||
      !provider.installed ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable" ||
      !isManagedDriverAllowed(managedPolicy, provider.driver)
    ) {
      return [];
    }
    const providerName = resolveProviderInstanceDisplayName(provider);
    const hidden = new Set(settings?.providerModelPreferences?.[provider.instanceId]?.hiddenModels);
    return provider.models.flatMap((model) => {
      if (
        (!model.isCustom && hidden.has(model.slug)) ||
        provider.subProviders?.some(
          (sub) => sub.name === model.subProvider && sub.unavailableReason,
        )
      ) {
        return [];
      }
      return [
        {
          value: JSON.stringify([provider.instanceId, model.slug]),
          label: `${providerName} · ${model.name}`,
          model: { instanceId: provider.instanceId, model: model.slug },
          supportsPlanMode:
            provider.supportsPlanInteractionMode ??
            (provider.driver === "opencode" ? true : provider.showInteractionModeToggle === true),
        },
      ];
    });
  });
}

export function proposalWorkflowDestination(
  workflow: string,
  lead?: HandoffModel,
  reviewer?: HandoffModel,
): HandoffDestination | null {
  if (workflow === "") return null;
  if (workflow !== "personal-development") return { kind: "workflow", workflow };
  if (lead === undefined || reviewer === undefined || lead.instanceId === reviewer.instanceId) {
    return null;
  }
  return { kind: "workflow", workflow, inputOverrides: { lead, reviewers: [reviewer] } };
}

export const proposalWorkflowPermissionInput = { destination: { kind: "workflow" } };

export const proposalCopy = {
  section: msg("Optimization proposals"),
  filter: msg("Filter proposals"),
  refresh: msg("Refresh proposals"),
  loading: msg("Loading proposals…"),
  denied: msg("This connection cannot view proposals."),
  empty: msg("No proposals match this filter."),
  capped: msg("Showing the {count} most recently updated proposals."),
  loadingDetail: msg("Loading proposal…"),
  submit: msg("Submit proposal"),
  title: msg("Proposal title"),
  body: msg("Proposal description"),
  priorityLabel: msg("Priority"),
  priority: msg("Priority {priority}"),
  evidenceInput: msg("Evidence reference (optional)"),
  evidence: msg("Evidence"),
  provenance: msg("Provenance"),
  handoffs: msg("Handoff history"),
  reopen: msg("Reopen", { $context: "return a dismissed proposal to new" }),
  accept: msg("Accept", { $context: "accept an optimization proposal" }),
  dismiss: msg("Dismiss", { $context: "dismiss an optimization proposal" }),
  retryIteration: msg("Retry iteration"),
  latestIteration: msg("Iteration"),
  handoff: msg("Hand off proposal"),
  destination: msg("Handoff destination"),
  chooseModel: msg("Choose a model"),
  lead: msg("Lead model"),
  reviewer: msg("Reviewer model"),
  chooseWorkflow: msg("Choose a workflow"),
  loadingWorkflows: msg("Loading workflows…"),
  noWorkflows: msg("No workflows are available on this environment."),
  noModels: msg("No enabled models are available for this project."),
  distinctReviewer: msg("Choose a reviewer from a different provider instance."),
  threadLink: msg("Open agent thread"),
  workflowLink: msg("Open workflow run"),
  pullMuse: msg("Pull from Muse Bot"),
  museSources: msg("Muse Bot sources"),
  museAuth: msg("Sign in to Muse Bot on the server before pulling again."),
  museSummary: msg(
    "{inserted} inserted · {duplicate} duplicates · {skipped} skipped · {failed} failed",
  ),
  revision: msg("Revision {revision}"),
  provenanceCount: msg(
    "{count, plural, one {{count} source record} other {{count} source records}}",
  ),
  previous: msg("Previous page"),
  next: msg("Next page"),
  close: msg("Close proposal"),
  submitted: msg("Proposal submitted."),
  duplicate: msg("This proposal was already collected."),
  handedOff: msg("Proposal handed off."),
  chooseCheckout: msg("Proposal checkout"),
} as const;
