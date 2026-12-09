import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { dispatchCopy } from "@t3tools/client-runtime/state/dispatch-console";
import {
  proposalCopy,
  proposalEvidenceLabels,
  proposalFailureMessage,
  proposalFilters,
  proposalHandoffLabels,
  proposalHandoffModels,
  proposalHandoffStatusLabels,
  proposalHistoryPageSize,
  proposalHttpUrl,
  proposalIterationOutcomeLabels,
  proposalListLimit,
  proposalMuseErrorLabels,
  proposalMuseSourceLabels,
  proposalPriorities,
  proposalSourceLabels,
  proposalSubmission,
  proposalTriageInput,
  proposalWorkflowDestination,
  proposalWorkflowPermissionInput,
  type ProposalFilter,
} from "@t3tools/client-runtime/state/optimization-proposals";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  type OptimizationProposalDetail,
  type OptimizationProposalDisposition,
  type OptimizationProposalHandoffInput,
  type OptimizationProposalId,
  type OptimizationProposalPullMuseResult,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { optimizationProposals } from "../../state/optimizationProposals";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { proposalHandoffLocation } from "./ProjectOptimizationProposalsSettings.logic";
import { SettingsSection } from "./settingsLayout";

const commandOptions = { reportFailure: false, reportDefect: false } as const;
const filters = Object.keys(proposalFilters) as ProposalFilter[];
const sourceKeys = Object.keys(proposalMuseSourceLabels) as Array<
  keyof typeof proposalMuseSourceLabels
>;
const emptyDraft = { title: "", body: "", evidence: "" };
const statusVariants = { new: "info", accepted: "success", dismissed: "secondary" } as const;
const iterationVariants = {
  claimed: "info",
  kept: "success",
  reverted: "warning",
  needs_attention: "error",
} as const;

function useProposalWrite() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const pending = useRef(false);
  async function run<A, E>(write: () => Promise<AtomCommandResult<A, E>>) {
    if (pending.current) return null;
    pending.current = true;
    setBusy(true);
    setFailure(null);
    const result = await write().catch(() => null);
    pending.current = false;
    setBusy(false);
    if (result?._tag === "Success") return result.value;
    setFailure(proposalFailureMessage(result === null ? null : squashAtomCommandFailure(result)));
    return null;
  }
  return { busy, failure, run };
}

function ProposalSelect<Value extends string>({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  label: string;
  value: Value | null;
  choices: readonly { value: Value; label: string }[];
  disabled?: boolean;
  onChange: (value: Value) => void;
}) {
  return (
    <Select
      value={value}
      items={choices}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue placeholder={label} />
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function ProjectOptimizationProposalsSettings({
  members,
}: {
  members: readonly SidebarProjectGroupMember[];
}) {
  const m = useMessages();
  const [checkoutKey, setCheckoutKey] = useState<string>();
  const checkouts = members.filter((member) => !member.isScratch);
  const selected =
    checkouts.find((member) => member.physicalProjectKey === checkoutKey) ?? checkouts[0];
  if (!selected) return null;
  return (
    <SettingsSection id="project-optimization-proposals" title={m(proposalCopy.section)}>
      {checkouts.length > 1 ? (
        <div className="border-b px-3 py-3 sm:px-4">
          <ProposalSelect
            label={m(proposalCopy.chooseCheckout)}
            value={selected.physicalProjectKey}
            choices={checkouts.map((checkout) => ({
              value: checkout.physicalProjectKey,
              label: [
                checkout.environmentLabel ?? checkout.environmentId,
                checkout.workspaceRoot,
              ].join(" · "),
            }))}
            onChange={setCheckoutKey}
          />
        </div>
      ) : null}
      <CheckoutProposals
        key={JSON.stringify([selected.environmentId, selected.id])}
        project={{ environmentId: selected.environmentId, projectId: selected.id }}
      />
    </SettingsSection>
  );
}

function CheckoutProposals({ project }: { project: ScopedProjectRef }) {
  const m = useMessages();
  const { environmentId } = project;
  const [filter, setFilter] = useState<ProposalFilter>("all");
  const [selected, setSelected] = useState<OptimizationProposalId | null>(null);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    canRead ? optimizationProposals.list(project, filter === "all" ? undefined : filter) : null,
    m,
  );
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <div className="space-y-3 px-3 py-4 sm:px-4">
      {denied ? (
        <p className="text-sm text-muted-foreground">{m(proposalCopy.denied)}</p>
      ) : !canRead ? (
        <p role="status" className="text-sm text-muted-foreground">
          {m(proposalCopy.loading)}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              render={
                <Link to="/dispatch" search={{ env: environmentId, project: project.projectId }} />
              }
            >
              {m(dispatchCopy.openCommand)}
            </Button>
            <ProposalSelect
              label={m(proposalCopy.filter)}
              value={filter}
              choices={filters.map((value) => ({ value, label: m(proposalFilters[value]) }))}
              onChange={setFilter}
            />
            <Button size="sm" variant="ghost" disabled={query.isPending} onClick={query.refresh}>
              {m(proposalCopy.refresh)}
            </Button>
          </div>
          {query.error ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {query.error}
            </p>
          ) : null}
          {query.data === null && query.error === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              {m(proposalCopy.loading)}
            </p>
          ) : null}
          {query.data?.proposals.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m(proposalCopy.empty)}</p>
          ) : null}
          {query.data && query.data.proposals.length > 0 ? (
            <ul className="max-h-96 divide-y overflow-y-auto rounded-lg border">
              {query.data.proposals.map((proposal) => (
                <li key={proposal.id}>
                  <button
                    type="button"
                    className="grid w-full gap-1 px-3 py-2.5 text-left hover:bg-accent focus-visible:-outline-offset-2"
                    onClick={() => setSelected(proposal.id)}
                  >
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 break-words text-sm font-medium">
                        {proposal.title}
                      </span>
                      <Badge size="sm" variant={statusVariants[proposal.disposition]}>
                        {m(proposalFilters[proposal.disposition])}
                      </Badge>
                      {proposal.latestIteration ? (
                        <Badge
                          size="sm"
                          variant={iterationVariants[proposal.latestIteration.outcome]}
                        >
                          {m(proposalIterationOutcomeLabels[proposal.latestIteration.outcome])}
                        </Badge>
                      ) : null}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      {proposal.latestSourceKind ? (
                        <span>{m(proposalSourceLabels[proposal.latestSourceKind])}</span>
                      ) : null}
                      {proposal.provenanceCount === undefined ? null : (
                        <span>
                          {m(proposalCopy.provenanceCount, { count: proposal.provenanceCount })}
                        </span>
                      )}
                      <span>{m(proposalCopy.priority, { priority: proposal.priority ?? 0 })}</span>
                      <span>{m(proposalCopy.revision, { revision: proposal.revision })}</span>
                      <time dateTime={proposal.updatedAt}>
                        {formatDateTimeTimestamp(proposal.updatedAt, timestampFormat)}
                      </time>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {query.data?.proposals.length === proposalListLimit ? (
            <p className="text-xs text-muted-foreground">
              {m(proposalCopy.capped, { count: proposalListLimit })}
            </p>
          ) : null}
          <ProposalIntake project={project} onSubmitted={setSelected} />
          {selected === null ? null : (
            <ProposalDetailDialog
              key={selected}
              project={project}
              proposalId={selected}
              onClose={() => setSelected(null)}
            />
          )}
        </>
      )}
    </div>
  );
}

function ProposalIntake({
  project: { environmentId, projectId },
  onSubmitted,
}: {
  project: ScopedProjectRef;
  onSubmitted: (proposalId: OptimizationProposalId) => void;
}) {
  const m = useMessages();
  const canSubmit = useAtomValue(optimizationProposals.submit.permissionAtom(environmentId));
  const canSetPriority = useAtomValue(optimizationProposals.triage.permissionAtom(environmentId));
  const canPull = useAtomValue(optimizationProposals.pullMuse.permissionAtom(environmentId));
  const submit = useAtomCommand(optimizationProposals.submit, commandOptions);
  const pull = useAtomCommand(optimizationProposals.pullMuse, commandOptions);
  const write = useProposalWrite();
  const [panel, setPanel] = useState<"submit" | "muse" | null>(null);
  const [draft, setDraft] = useState(emptyDraft);
  const [priority, setPriority] = useState(0);
  const [sources, setSources] = useState(sourceKeys);
  const [summary, setSummary] = useState<OptimizationProposalPullMuseResult | null>(null);
  const [submitResult, setSubmitResult] = useState<"created" | "duplicate" | "deduplicated" | null>(
    null,
  );
  const input = proposalSubmission(projectId, canSetPriority ? { ...draft, priority } : draft);
  const priorityChoices = proposalPriorities.map((priority) => ({
    value: String(priority),
    label: m(proposalCopy.priority, { priority }),
  }));

  async function submitProposal() {
    if (!canSubmit || input === null) return;
    const result = await write.run(() => submit({ environmentId, input }));
    if (result === null) return;
    setDraft(emptyDraft);
    setPriority(0);
    setPanel(null);
    setSubmitResult(result.outcome);
    onSubmitted(result.proposal.id);
  }

  async function pullProposals() {
    const [first, ...rest] = sources;
    if (!canPull || first === undefined) return;
    setSummary(null);
    const result = await write.run(() =>
      pull({ environmentId, input: { projectId, sources: [first, ...rest] } }),
    );
    if (result !== null) setSummary(result);
  }

  if (!canSubmit && !canPull) return null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {canSubmit ? (
          <Button
            size="sm"
            variant="outline"
            disabled={write.busy}
            aria-expanded={panel === "submit"}
            onClick={() => setPanel(panel === "submit" ? null : "submit")}
          >
            {m(proposalCopy.submit)}
          </Button>
        ) : null}
        {canPull ? (
          <Button
            size="sm"
            variant="outline"
            disabled={write.busy}
            aria-expanded={panel === "muse"}
            onClick={() => setPanel(panel === "muse" ? null : "muse")}
          >
            {m(proposalCopy.pullMuse)}
          </Button>
        ) : null}
      </div>
      {panel === "submit" && canSubmit ? (
        <form
          className="grid gap-3 rounded-lg border p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submitProposal();
          }}
        >
          <label className="grid gap-1 text-sm">
            {m(proposalCopy.title)}
            <Input
              size="sm"
              value={draft.title}
              maxLength={200}
              required
              disabled={write.busy}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
            />
          </label>
          <label className="grid gap-1 text-sm">
            {m(proposalCopy.body)}
            <Textarea
              size="sm"
              value={draft.body}
              maxLength={6000}
              required
              disabled={write.busy}
              onChange={(event) => setDraft({ ...draft, body: event.target.value })}
            />
          </label>
          <label className="grid gap-1 text-sm">
            {m(proposalCopy.evidenceInput)}
            <Input
              size="sm"
              value={draft.evidence}
              maxLength={320}
              disabled={write.busy}
              onChange={(event) => setDraft({ ...draft, evidence: event.target.value })}
            />
          </label>
          {canSetPriority ? (
            <ProposalSelect
              label={m(proposalCopy.priorityLabel)}
              value={String(priority)}
              choices={priorityChoices}
              disabled={write.busy}
              onChange={(value) => setPriority(Number(value))}
            />
          ) : null}
          <div>
            <Button type="submit" size="sm" disabled={write.busy || input === null}>
              {m(proposalCopy.submit)}
            </Button>
          </div>
        </form>
      ) : null}
      {panel === "muse" && canPull ? (
        <div className="grid gap-3 rounded-lg border p-3">
          <fieldset className="flex flex-wrap gap-3">
            <legend className="mb-2 text-sm font-medium">{m(proposalCopy.museSources)}</legend>
            {sourceKeys.map((source) => (
              <label key={source} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={sources.includes(source)}
                  disabled={write.busy}
                  onCheckedChange={(checked) =>
                    setSources(
                      checked ? [...sources, source] : sources.filter((entry) => entry !== source),
                    )
                  }
                />
                {m(proposalMuseSourceLabels[source])}
              </label>
            ))}
          </fieldset>
          <div>
            <Button
              size="sm"
              disabled={write.busy || sources.length === 0}
              onClick={() => void pullProposals()}
            >
              {m(proposalCopy.pullMuse)}
            </Button>
          </div>
          {summary?.authRequired ? (
            <Alert role="alert" variant="warning">
              <AlertDescription>{m(proposalCopy.museAuth)}</AlertDescription>
            </Alert>
          ) : null}
          {summary ? (
            <ul aria-live="polite" className="space-y-2 text-sm">
              {sourceKeys.map((source) => {
                const item = summary.sources[source];
                if (!item) return null;
                return (
                  <li key={source}>
                    <strong>{m(proposalMuseSourceLabels[source])}</strong>
                    <p className="text-muted-foreground">{m(proposalCopy.museSummary, item)}</p>
                    {item.error ? (
                      <p className="text-destructive-foreground">
                        {m(proposalMuseErrorLabels[item.error])}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
      {submitResult && canSubmit ? (
        <p role="status" className="text-sm text-muted-foreground">
          {m(submitResult === "created" ? proposalCopy.submitted : proposalCopy.duplicate)}
        </p>
      ) : null}
      {write.failure ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {m(write.failure)}
        </p>
      ) : null}
    </div>
  );
}

function ProposalDetailDialog({
  project: { environmentId, projectId },
  proposalId,
  onClose,
}: {
  project: ScopedProjectRef;
  proposalId: OptimizationProposalId;
  onClose: () => void;
}) {
  const m = useMessages();
  const [provenanceOffset, setProvenanceOffset] = useState(0);
  const [handoffOffset, setHandoffOffset] = useState(0);
  const query = useEnvironmentQuery(
    optimizationProposals.detail(environmentId, {
      projectId,
      proposalId,
      ...(provenanceOffset === 0 ? {} : { provenanceOffset }),
      ...(handoffOffset === 0 ? {} : { handoffOffset }),
    }),
    m,
  );
  const detail = query.data;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{detail?.title ?? m(proposalCopy.section)}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {query.error ? (
              <div className="space-y-2">
                <p role="alert" className="text-sm text-destructive-foreground">
                  {query.error}
                </p>
                <Button size="sm" variant="outline" onClick={query.refresh}>
                  {m(proposalCopy.refresh)}
                </Button>
              </div>
            ) : detail === null ? (
              <p role="status" className="text-sm text-muted-foreground">
                {m(proposalCopy.loadingDetail)}
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-3">
                  <Badge size="sm" variant={statusVariants[detail.disposition]}>
                    {m(proposalFilters[detail.disposition])}
                  </Badge>
                  {detail.latestIteration ? (
                    <>
                      <Badge size="sm" variant={iterationVariants[detail.latestIteration.outcome]}>
                        {m(proposalIterationOutcomeLabels[detail.latestIteration.outcome])}
                      </Badge>
                      <Link
                        to="/workflows"
                        search={{ env: environmentId, run: detail.latestIteration.runId }}
                        className="text-xs underline"
                      >
                        {m(proposalCopy.workflowLink)}
                      </Link>
                    </>
                  ) : null}
                  <span className="text-xs text-muted-foreground">
                    {m(proposalCopy.priority, { priority: detail.priority ?? 0 })}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {m(proposalCopy.revision, { revision: detail.revision })}
                  </span>
                </div>
                <p className="whitespace-pre-wrap wrap-anywhere text-sm">{detail.body}</p>
                <ProposalEvidence detail={detail} />
                <ProposalActions
                  environmentId={environmentId}
                  detail={detail}
                  refreshing={query.isPending}
                />
                <ProposalHistory
                  detail={detail}
                  environmentId={environmentId}
                  provenanceOffset={provenanceOffset}
                  handoffOffset={handoffOffset}
                  setProvenanceOffset={setProvenanceOffset}
                  setHandoffOffset={setHandoffOffset}
                />
              </>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function ProposalEvidence({ detail }: { detail: OptimizationProposalDetail }) {
  const m = useMessages();
  if (detail.evidence.length === 0) return null;
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-semibold">{m(proposalCopy.evidence)}</h3>
      <ul className="space-y-1 text-sm">
        {detail.evidence.map(({ kind, reference, label }) => {
          const href = kind === "url" ? proposalHttpUrl(reference) : null;
          return (
            <li key={JSON.stringify([kind, reference, label])} className="wrap-anywhere">
              <span className="text-muted-foreground">{m(proposalEvidenceLabels[kind])} · </span>
              {href === null ? (
                reference
              ) : (
                <a className="underline" href={href} target="_blank" rel="noreferrer">
                  {reference}
                </a>
              )}
              {label ? <span className="text-muted-foreground"> · {label}</span> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ProposalPager({
  offset,
  more,
  onChange,
}: {
  offset: number;
  more: boolean;
  onChange: (offset: number) => void;
}) {
  const m = useMessages();
  if (offset === 0 && !more) return null;
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        size="xs"
        variant="outline"
        disabled={offset === 0}
        onClick={() => onChange(offset - proposalHistoryPageSize)}
      >
        {m(proposalCopy.previous)}
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={!more}
        onClick={() => onChange(offset + proposalHistoryPageSize)}
      >
        {m(proposalCopy.next)}
      </Button>
    </div>
  );
}

function ProposalHistory({
  detail,
  environmentId,
  provenanceOffset,
  handoffOffset,
  setProvenanceOffset,
  setHandoffOffset,
}: {
  detail: OptimizationProposalDetail;
  environmentId: ScopedProjectRef["environmentId"];
  provenanceOffset: number;
  handoffOffset: number;
  setProvenanceOffset: (offset: number) => void;
  setHandoffOffset: (offset: number) => void;
}) {
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <>
      {detail.provenance.length > 0 || provenanceOffset > 0 ? (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{m(proposalCopy.provenance)}</h3>
          <ul className="space-y-2 text-sm">
            {detail.provenance.map((entry) => {
              const label = entry.sourceLabel ?? entry.externalId;
              const href = entry.sourceUrl ? proposalHttpUrl(entry.sourceUrl) : null;
              return (
                <li
                  key={JSON.stringify([entry.sourceId, entry.externalId])}
                  className="wrap-anywhere"
                >
                  <div>
                    <span className="text-muted-foreground">
                      {m(proposalSourceLabels[entry.sourceKind])} ·{" "}
                    </span>
                    {href === null ? (
                      label
                    ) : (
                      <a href={href} target="_blank" rel="noreferrer" className="underline">
                        {label}
                      </a>
                    )}
                    {entry.sourceStatus ? (
                      <span className="text-muted-foreground"> · {entry.sourceStatus}</span>
                    ) : null}
                  </div>
                  <time className="text-xs text-muted-foreground" dateTime={entry.observedAt}>
                    {formatDateTimeTimestamp(entry.observedAt, timestampFormat)}
                  </time>
                </li>
              );
            })}
          </ul>
          <ProposalPager
            offset={provenanceOffset}
            more={detail.hasMoreProvenance}
            onChange={setProvenanceOffset}
          />
        </section>
      ) : null}
      {detail.handoffs.length > 0 || handoffOffset > 0 ? (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{m(proposalCopy.handoffs)}</h3>
          <ul className="space-y-2 text-sm">
            {detail.handoffs.map((handoff) => {
              const location = proposalHandoffLocation(environmentId, handoff);
              return (
                <li
                  key={handoff.dispatchKey}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1"
                >
                  <span>{m(proposalHandoffLabels[handoff.destination])}</span>
                  <Badge size="sm" variant={handoff.status === "failed" ? "error" : "secondary"}>
                    {m(proposalHandoffStatusLabels[handoff.status])}
                  </Badge>
                  <time className="text-xs text-muted-foreground" dateTime={handoff.createdAt}>
                    {formatDateTimeTimestamp(handoff.createdAt, timestampFormat)}
                  </time>
                  {location ? (
                    <Link {...location} className="underline">
                      {m(
                        handoff.destination === "agent"
                          ? proposalCopy.threadLink
                          : proposalCopy.workflowLink,
                      )}
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <ProposalPager
            offset={handoffOffset}
            more={detail.hasMoreHandoffs}
            onChange={setHandoffOffset}
          />
        </section>
      ) : null}
    </>
  );
}

function ProposalActions({
  environmentId,
  detail,
  refreshing,
}: {
  environmentId: ScopedProjectRef["environmentId"];
  detail: OptimizationProposalDetail;
  refreshing: boolean;
}) {
  const m = useMessages();
  const canTriage = useAtomValue(optimizationProposals.triage.permissionAtom(environmentId));
  const canAgent = useAtomValue(optimizationProposals.handoff.permissionAtom(environmentId));
  const canWorkflow = useAtomValue(
    optimizationProposals.handoff.permissionAtom(environmentId, proposalWorkflowPermissionInput),
  );
  const triage = useAtomCommand(optimizationProposals.triage, commandOptions);
  const handoff = useAtomCommand(optimizationProposals.handoff, commandOptions);
  const write = useProposalWrite();
  const [showHandoff, setShowHandoff] = useState(false);
  const [handedOff, setHandedOff] = useState(false);
  const key = {
    projectId: detail.projectId,
    proposalId: detail.id,
    expectedRevision: detail.revision,
  };
  const busy = write.busy || refreshing;

  async function updateTriage(
    disposition: OptimizationProposalDisposition,
    priority?: number,
    retryIteration?: boolean,
  ) {
    if (!canTriage || busy) return;
    setHandedOff(false);
    await write.run(() =>
      triage({
        environmentId,
        input: proposalTriageInput(detail, disposition, priority, retryIteration),
      }),
    );
  }

  async function dispatch(destination: OptimizationProposalHandoffInput["destination"]) {
    if (
      busy ||
      detail.disposition !== "accepted" ||
      !(destination.kind === "agent" ? canAgent : canWorkflow)
    )
      return;
    setHandedOff(false);
    const result = await write.run(() =>
      handoff({ environmentId, input: { ...key, destination } }),
    );
    if (result !== null) {
      setShowHandoff(false);
      setHandedOff(true);
    }
  }

  return (
    <div className="space-y-3 border-t pt-3">
      {canTriage ? (
        <ProposalSelect
          label={m(proposalCopy.priorityLabel)}
          value={String(detail.priority ?? 0)}
          choices={proposalPriorities.map((priority) => ({
            value: String(priority),
            label: m(proposalCopy.priority, { priority }),
          }))}
          disabled={busy}
          onChange={(value) => void updateTriage(detail.disposition, Number(value))}
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canTriage && detail.disposition === "new" ? (
          <Button size="sm" disabled={busy} onClick={() => void updateTriage("accepted")}>
            {m(proposalCopy.accept)}
          </Button>
        ) : null}
        {canTriage && detail.disposition !== "dismissed" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void updateTriage("dismissed")}
          >
            {m(proposalCopy.dismiss)}
          </Button>
        ) : null}
        {canTriage && detail.disposition === "dismissed" ? (
          <Button size="sm" disabled={busy} onClick={() => void updateTriage("new")}>
            {m(proposalCopy.reopen)}
          </Button>
        ) : null}
        {canTriage &&
        detail.disposition === "accepted" &&
        detail.latestIteration?.proposalRevision === detail.revision &&
        (detail.latestIteration.outcome === "reverted" ||
          detail.latestIteration.outcome === "needs_attention") ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void updateTriage("accepted", undefined, true)}
          >
            {m(proposalCopy.retryIteration)}
          </Button>
        ) : null}
        {canAgent && detail.disposition === "accepted" ? (
          <Button
            size="sm"
            disabled={busy}
            aria-expanded={showHandoff}
            onClick={() => setShowHandoff(!showHandoff)}
          >
            {m(proposalCopy.handoff)}
          </Button>
        ) : null}
      </div>
      {showHandoff && canAgent && detail.disposition === "accepted" ? (
        <ProposalHandoffForm
          project={{ environmentId, projectId: detail.projectId }}
          canWorkflow={canWorkflow}
          busy={busy}
          onDispatch={dispatch}
        />
      ) : null}
      {write.failure ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {m(write.failure)}
        </p>
      ) : null}
      {handedOff ? (
        <p role="status" className="text-sm text-muted-foreground">
          {m(proposalCopy.handedOff)}
        </p>
      ) : null}
    </div>
  );
}

function ProposalHandoffForm({
  project: { environmentId, projectId },
  canWorkflow,
  busy,
  onDispatch,
}: {
  project: ScopedProjectRef;
  canWorkflow: boolean;
  busy: boolean;
  onDispatch: (destination: OptimizationProposalHandoffInput["destination"]) => Promise<void>;
}) {
  const m = useMessages();
  const config = useServerConfigs().get(environmentId);
  const settings = config?.settings;
  const providers = useEnvironmentProviders().get(environmentId);
  const [kind, setKind] = useState<"agent" | "workflow">("agent");
  const [workflow, setWorkflow] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [reviewer, setReviewer] = useState<string | null>(null);
  const workflowAvailable = canWorkflow && settings?.workflowsEnabled === true;
  const workflows = useEnvironmentQuery(
    workflowAvailable && kind === "workflow"
      ? serverEnvironment.workflowsLive({ environmentId, input: {} })
      : null,
    m,
  );
  const workflowChoices =
    workflows.error === null
      ? (workflows.data?.workflows.map(({ name }) => ({ value: name, label: name })) ?? [])
      : [];
  const models = proposalHandoffModels(providers ?? [], settings, projectId, config?.managedPolicy);
  const selectedModel = models.find((entry) => entry.value === model);
  const selectedWorkflow = workflowAvailable
    ? (workflowChoices.find((entry) => entry.value === workflow)?.value ?? null)
    : null;
  const reviewerModels = models.filter(
    (entry) => entry.model.instanceId !== selectedModel?.model.instanceId,
  );
  const selectedReviewer = reviewerModels.find((entry) => entry.value === reviewer);
  const isWorkflow = kind === "workflow";
  const personalDevelopment = isWorkflow && selectedWorkflow === "personal-development";
  const destination = isWorkflow
    ? proposalWorkflowDestination(
        selectedWorkflow ?? "",
        selectedModel?.model,
        selectedReviewer?.model,
      )
    : selectedModel === undefined
      ? null
      : ({ kind: "agent", modelSelection: selectedModel.model } as const);

  return (
    <div className="space-y-3 rounded-lg border p-3">
      {workflowAvailable || isWorkflow ? (
        <ProposalSelect
          label={m(proposalCopy.destination)}
          value={kind}
          choices={[
            { value: "agent", label: m(proposalHandoffLabels.agent) },
            ...(workflowAvailable
              ? [{ value: "workflow" as const, label: m(proposalHandoffLabels.workflow) }]
              : []),
          ]}
          disabled={busy}
          onChange={setKind}
        />
      ) : null}
      {isWorkflow ? (
        workflowChoices.length > 0 ? (
          <ProposalSelect
            label={m(proposalCopy.chooseWorkflow)}
            value={selectedWorkflow}
            choices={workflowChoices}
            disabled={busy}
            onChange={setWorkflow}
          />
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {workflows.error ??
              (workflowAvailable && workflows.isPending
                ? m(proposalCopy.loadingWorkflows)
                : m(proposalCopy.noWorkflows))}
          </p>
        )
      ) : null}
      {!isWorkflow || personalDevelopment ? (
        models.length === 0 ? (
          <p className="text-sm text-muted-foreground">{m(proposalCopy.noModels)}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            <ProposalSelect
              label={m(personalDevelopment ? proposalCopy.lead : proposalCopy.chooseModel)}
              value={selectedModel?.value ?? null}
              choices={models}
              disabled={busy}
              onChange={setModel}
            />
            {personalDevelopment ? (
              <ProposalSelect
                label={m(proposalCopy.reviewer)}
                value={selectedReviewer?.value ?? null}
                choices={reviewerModels}
                disabled={busy || selectedModel === undefined || reviewerModels.length === 0}
                onChange={setReviewer}
              />
            ) : null}
          </div>
        )
      ) : null}
      {personalDevelopment && selectedModel && reviewerModels.length === 0 ? (
        <p className="text-sm text-muted-foreground">{m(proposalCopy.distinctReviewer)}</p>
      ) : null}
      <Button
        size="sm"
        disabled={busy || destination === null}
        onClick={() => {
          if (destination) void onDispatch(destination);
        }}
      >
        {m(proposalCopy.handoff)}
      </Button>
    </div>
  );
}
