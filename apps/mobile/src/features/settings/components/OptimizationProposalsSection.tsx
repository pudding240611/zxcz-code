import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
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
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationReadScope,
  type OptimizationProposalDetail,
  type OptimizationProposalDisposition,
  type OptimizationProposalHandoffInput,
  type OptimizationProposalId,
  type OptimizationProposalPullMuseResult,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Linking, Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import { Chip } from "../../../components/ui/Chip";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { Menu } from "../../../components/ui/Menu";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { optimizationProposals } from "../../../state/optimizationProposals";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { scopedProjectKey } from "../../../lib/scopedEntities";
import { openSettings } from "../settings-navigation";
import { useOpenThreadLink } from "../../threads/useOpenThreadLink";
import { SettingsSection } from "./SettingsSection";
import { proposalHandoffTarget } from "./OptimizationProposalsSection.logic";

const commandOptions = { reportFailure: false, reportDefect: false } as const;
const filters = Object.keys(proposalFilters) as ProposalFilter[];
const sourceKeys = Object.keys(proposalMuseSourceLabels) as Array<
  keyof typeof proposalMuseSourceLabels
>;
const emptyDraft = { title: "", body: "", evidence: "" };
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const formatTime = (iso: string) => {
  const milliseconds = Date.parse(iso);
  return Number.isFinite(milliseconds) ? dateTime.format(milliseconds) : iso;
};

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

function ProposalMenu<Value extends string>(props: {
  label: string;
  value: Value | null;
  choices: readonly { value: Value; label: string }[];
  disabled?: boolean;
  onChange: (value: Value) => void;
}) {
  const selected = props.choices.find((choice) => choice.value === props.value);
  const label = selected?.label ?? props.label;
  if (props.disabled || props.choices.length === 0) {
    return (
      <View
        accessibilityRole="button"
        accessibilityState={{ disabled: true }}
        className="min-h-11 justify-center rounded-xl bg-subtle px-3 py-2"
      >
        <Text className="font-zxcz-medium text-foreground-muted">{label}</Text>
      </View>
    );
  }
  return (
    <Menu
      title={props.label}
      accessibilityLabel={props.label}
      shouldOpenOnLongPress={false}
      actions={props.choices.map((choice) => ({
        id: choice.value,
        title: choice.label,
        state: choice.value === props.value ? "on" : "off",
      }))}
      onPressAction={({ nativeEvent }) => {
        const choice = props.choices.find(({ value }) => value === nativeEvent.event);
        if (choice) props.onChange(choice.value);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.label}
        accessibilityValue={{ text: label }}
        className="min-h-11 flex-row items-center gap-2 rounded-xl bg-secondary px-3 py-2"
      >
        <Text className="min-w-0 shrink font-zxcz-medium text-secondary-foreground">{label}</Text>
        <SymbolView name="chevron.down" size={12} tintColorClassName="accent-icon-muted" />
      </Pressable>
    </Menu>
  );
}

export function OptimizationProposalsSection({
  member,
  title,
}: {
  member: EnvironmentProject;
  title?: string | undefined;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, id: projectId } = member;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState<ProposalFilter>("all");
  const [selected, setSelected] = useState<OptimizationProposalId | null>(null);
  const project = { environmentId, projectId };
  const query = useEnvironmentQuery(
    canRead && expanded
      ? optimizationProposals.list(project, filter === "all" ? undefined : filter)
      : null,
  );
  return (
    <SettingsSection title={title}>
      <ListActionRow
        label={m(proposalCopy.section)}
        description={denied ? m(proposalCopy.denied) : undefined}
        icon={expanded ? "chevron.down" : "chevron.right"}
        disabled={!canRead}
        onPress={() => {
          setExpanded(!expanded);
          setSelected(null);
        }}
      />
      {canRead && expanded ? (
        <ListActionRow
          label={m(dispatchCopy.openCommand)}
          icon="arrow.triangle.branch"
          onPress={() =>
            openSettings(navigation, "SettingsDispatch", {
              projectKey: scopedProjectKey(environmentId, projectId),
            })
          }
        />
      ) : null}
      {canRead && expanded ? (
        selected !== null ? (
          <ProposalDetail
            key={selected}
            project={project}
            proposalId={selected}
            onClose={() => setSelected(null)}
          />
        ) : (
          <>
            <View className="gap-2 px-4 py-3">
              <ProposalMenu
                label={m(proposalCopy.filter)}
                value={filter}
                choices={filters.map((value) => ({ value, label: m(proposalFilters[value]) }))}
                onChange={setFilter}
              />
              <Button
                label={m(proposalCopy.refresh)}
                tone="text"
                disabled={query.isPending}
                onPress={query.refresh}
              />
              {query.error ? (
                <Text accessibilityLiveRegion="polite" className="text-danger-foreground">
                  {query.error}
                </Text>
              ) : null}
              {query.data === null && query.error === null ? (
                <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
                  {m(proposalCopy.loading)}
                </Text>
              ) : null}
              {query.data?.proposals.length === 0 ? (
                <Text className="text-foreground-muted">{m(proposalCopy.empty)}</Text>
              ) : null}
            </View>
            <ProposalIntake project={project} onSubmitted={setSelected} />
            {query.data?.proposals.map((proposal) => (
              <ListActionRow
                key={proposal.id}
                label={proposal.title}
                description={[
                  proposal.latestSourceKind
                    ? m(proposalSourceLabels[proposal.latestSourceKind])
                    : undefined,
                  proposal.provenanceCount === undefined
                    ? undefined
                    : m(proposalCopy.provenanceCount, { count: proposal.provenanceCount }),
                  m(proposalCopy.priority, { priority: proposal.priority ?? 0 }),
                  m(proposalCopy.revision, { revision: proposal.revision }),
                  proposal.latestIteration
                    ? `${m(proposalCopy.latestIteration)}: ${m(proposalIterationOutcomeLabels[proposal.latestIteration.outcome])}`
                    : undefined,
                  formatTime(proposal.updatedAt),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                detail={m(proposalFilters[proposal.disposition])}
                onPress={() => setSelected(proposal.id)}
              />
            ))}
            {query.data?.proposals.length === proposalListLimit ? (
              <Text textRole="footnote" className="px-4 py-2 text-foreground-muted">
                {m(proposalCopy.capped, { count: proposalListLimit })}
              </Text>
            ) : null}
          </>
        )
      ) : null}
    </SettingsSection>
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
    <View className="gap-3 border-t border-border-subtle p-4">
      <View className="flex-row flex-wrap gap-2">
        {canSubmit ? (
          <Chip
            label={m(proposalCopy.submit)}
            selected={panel === "submit"}
            disabled={write.busy}
            onPress={() => setPanel(panel === "submit" ? null : "submit")}
          />
        ) : null}
        {canPull ? (
          <Chip
            label={m(proposalCopy.pullMuse)}
            selected={panel === "muse"}
            disabled={write.busy}
            onPress={() => setPanel(panel === "muse" ? null : "muse")}
          />
        ) : null}
      </View>
      {panel === "submit" && canSubmit ? (
        <View className="gap-3">
          <ProposalField
            label={m(proposalCopy.title)}
            value={draft.title}
            maxLength={200}
            disabled={write.busy}
            onChange={(title) => setDraft({ ...draft, title })}
          />
          <ProposalField
            label={m(proposalCopy.body)}
            value={draft.body}
            maxLength={6000}
            multiline
            disabled={write.busy}
            onChange={(body) => setDraft({ ...draft, body })}
          />
          <ProposalField
            label={m(proposalCopy.evidenceInput)}
            value={draft.evidence}
            maxLength={320}
            disabled={write.busy}
            onChange={(evidence) => setDraft({ ...draft, evidence })}
          />
          {canSetPriority ? (
            <ProposalMenu
              label={m(proposalCopy.priorityLabel)}
              value={String(priority)}
              choices={priorityChoices}
              disabled={write.busy}
              onChange={(value) => setPriority(Number(value))}
            />
          ) : null}
          <Button
            label={m(proposalCopy.submit)}
            tone="primary"
            loading={write.busy}
            disabled={input === null}
            onPress={() => void submitProposal()}
          />
        </View>
      ) : null}
      {panel === "muse" && canPull ? (
        <View className="gap-3">
          <Text className="font-zxcz-medium">{m(proposalCopy.museSources)}</Text>
          {sourceKeys.map((source) => (
            <ListToggleRow
              key={source}
              label={m(proposalMuseSourceLabels[source])}
              value={sources.includes(source)}
              disabled={write.busy}
              onValueChange={(checked) =>
                setSources(
                  checked ? [...sources, source] : sources.filter((entry) => entry !== source),
                )
              }
            />
          ))}
          <Button
            label={m(proposalCopy.pullMuse)}
            tone="primary"
            loading={write.busy}
            disabled={sources.length === 0}
            onPress={() => void pullProposals()}
          />
          {summary?.authRequired ? (
            <Text
              accessibilityLiveRegion="polite"
              className="rounded-lg bg-warning p-3 text-warning-foreground"
            >
              {m(proposalCopy.museAuth)}
            </Text>
          ) : null}
          {summary ? (
            <View accessibilityLiveRegion="polite" className="gap-2">
              {sourceKeys.map((source) => {
                const item = summary.sources[source];
                if (!item) return null;
                return (
                  <View key={source}>
                    <Text className="font-zxcz-medium">{m(proposalMuseSourceLabels[source])}</Text>
                    <Text className="text-foreground-muted">
                      {m(proposalCopy.museSummary, item)}
                    </Text>
                    {item.error ? (
                      <Text className="text-danger-foreground">
                        {m(proposalMuseErrorLabels[item.error])}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}
      {write.failure ? (
        <Text accessibilityLiveRegion="polite" className="text-danger-foreground">
          {m(write.failure)}
        </Text>
      ) : null}
    </View>
  );
}

function ProposalField(props: {
  label: string;
  value: string;
  maxLength: number;
  multiline?: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <View className="gap-1">
      <Text className="font-zxcz-medium">{props.label}</Text>
      <AppTextInput
        accessibilityLabel={props.label}
        value={props.value}
        maxLength={props.maxLength}
        editable={!props.disabled}
        multiline={props.multiline}
        className={props.multiline ? "min-h-24" : undefined}
        onChangeText={props.onChange}
      />
    </View>
  );
}

function ProposalDetail({
  project: { environmentId, projectId },
  proposalId,
  onClose,
}: {
  project: ScopedProjectRef;
  proposalId: OptimizationProposalId;
  onClose: () => void;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const [provenanceOffset, setProvenanceOffset] = useState(0);
  const [handoffOffset, setHandoffOffset] = useState(0);
  const query = useEnvironmentQuery(
    optimizationProposals.detail(environmentId, {
      projectId,
      proposalId,
      ...(provenanceOffset === 0 ? {} : { provenanceOffset }),
      ...(handoffOffset === 0 ? {} : { handoffOffset }),
    }),
  );
  const detail = query.data;
  return (
    <View className="gap-4 border-t border-border-subtle p-4">
      <Button tone="text" label={m(proposalCopy.close)} onPress={onClose} />
      {query.error ? (
        <View className="gap-2">
          <Text accessibilityLiveRegion="polite" className="text-danger-foreground">
            {query.error}
          </Text>
          <Button label={m(proposalCopy.refresh)} onPress={query.refresh} />
        </View>
      ) : detail === null ? (
        <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
          {m(proposalCopy.loadingDetail)}
        </Text>
      ) : (
        <>
          <View className="gap-1">
            <Text textRole="headline" className="font-zxcz-semibold">
              {detail.title}
            </Text>
            <View className="flex-row flex-wrap items-center gap-2">
              <Chip size="small" label={m(proposalFilters[detail.disposition])} />
              <Text textRole="footnote" className="text-foreground-muted">
                {m(proposalCopy.priority, { priority: detail.priority ?? 0 })}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {m(proposalCopy.revision, { revision: detail.revision })}
              </Text>
              {(() => {
                const latestIteration = detail.latestIteration;
                if (!latestIteration) return null;
                return (
                  <>
                    <Chip
                      size="small"
                      label={m(proposalIterationOutcomeLabels[latestIteration.outcome])}
                    />
                    <Button
                      tone="text"
                      label={m(proposalCopy.workflowLink)}
                      onPress={() =>
                        navigation.navigate("WorkflowRun", {
                          environmentId,
                          runId: latestIteration.runId,
                        })
                      }
                    />
                  </>
                );
              })()}
            </View>
          </View>
          <Text selectable>{detail.body}</Text>
          <ProposalActions
            detail={detail}
            environmentId={environmentId}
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
    </View>
  );
}

function ProposalHistory(props: {
  detail: OptimizationProposalDetail;
  environmentId: ScopedProjectRef["environmentId"];
  provenanceOffset: number;
  handoffOffset: number;
  setProvenanceOffset: (offset: number) => void;
  setHandoffOffset: (offset: number) => void;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const openThread = useOpenThreadLink(props.environmentId);
  const { detail } = props;
  return (
    <>
      {detail.evidence.length > 0 ? (
        <View className="gap-2">
          <Text className="font-zxcz-semibold">{m(proposalCopy.evidence)}</Text>
          {detail.evidence.map(({ kind, reference, label }) => (
            <View key={JSON.stringify([kind, reference, label])}>
              <Text className="text-foreground-muted">
                {[m(proposalEvidenceLabels[kind]), label].filter(Boolean).join(" · ")}
              </Text>
              <ProposalReference
                label={reference}
                href={kind === "url" ? proposalHttpUrl(reference) : null}
              />
            </View>
          ))}
        </View>
      ) : null}
      {detail.provenance.length > 0 || props.provenanceOffset > 0 ? (
        <View className="gap-2">
          <Text className="font-zxcz-semibold">{m(proposalCopy.provenance)}</Text>
          {detail.provenance.map((entry) => (
            <View key={JSON.stringify([entry.sourceId, entry.externalId])}>
              <Text className="text-foreground-muted">
                {[
                  m(proposalSourceLabels[entry.sourceKind]),
                  entry.sourceStatus,
                  formatTime(entry.observedAt),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <ProposalReference
                label={entry.sourceLabel ?? entry.externalId}
                href={entry.sourceUrl ? proposalHttpUrl(entry.sourceUrl) : null}
              />
            </View>
          ))}
          <ProposalPager
            offset={props.provenanceOffset}
            more={detail.hasMoreProvenance}
            onChange={props.setProvenanceOffset}
          />
        </View>
      ) : null}
      {detail.handoffs.length > 0 || props.handoffOffset > 0 ? (
        <View className="gap-2">
          <Text className="font-zxcz-semibold">{m(proposalCopy.handoffs)}</Text>
          {detail.handoffs.map((handoff) => {
            const target = proposalHandoffTarget(props.environmentId, handoff);
            return (
              <View key={handoff.dispatchKey}>
                <Text className="text-foreground-muted">
                  {[
                    m(proposalHandoffLabels[handoff.destination]),
                    m(proposalHandoffStatusLabels[handoff.status]),
                    formatTime(handoff.createdAt),
                  ].join(" · ")}
                </Text>
                {target ? (
                  <Button
                    tone="text"
                    label={m(
                      target.kind === "thread"
                        ? proposalCopy.threadLink
                        : proposalCopy.workflowLink,
                    )}
                    onPress={() => {
                      if (target.kind === "thread") openThread(target.ref);
                      else navigation.navigate("WorkflowRun", target.params);
                    }}
                  />
                ) : null}
              </View>
            );
          })}
          <ProposalPager
            offset={props.handoffOffset}
            more={detail.hasMoreHandoffs}
            onChange={props.setHandoffOffset}
          />
        </View>
      ) : null}
    </>
  );
}

function ProposalReference({ label, href }: { label: string; href: string | null }) {
  return href === null ? (
    <Text selectable>{label}</Text>
  ) : (
    <Text
      accessibilityRole="link"
      className="text-primary-text underline"
      onPress={() => {
        void Linking.openURL(href).catch(() => undefined);
      }}
    >
      {label}
    </Text>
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
    <View className="flex-row flex-wrap gap-2">
      <Button
        label={m(proposalCopy.previous)}
        size="compact"
        disabled={offset === 0}
        onPress={() => onChange(offset - proposalHistoryPageSize)}
      />
      <Button
        label={m(proposalCopy.next)}
        size="compact"
        disabled={!more}
        onPress={() => onChange(offset + proposalHistoryPageSize)}
      />
    </View>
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
    <View className="gap-3 border-t border-border-subtle pt-3">
      {canTriage ? (
        <ProposalMenu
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
      <View className="flex-row flex-wrap gap-2">
        {canTriage && detail.disposition === "new" ? (
          <Button
            label={m(proposalCopy.accept)}
            tone="primary"
            disabled={busy}
            onPress={() => void updateTriage("accepted")}
          />
        ) : null}
        {canTriage && detail.disposition !== "dismissed" ? (
          <Button
            label={m(proposalCopy.dismiss)}
            disabled={busy}
            onPress={() => void updateTriage("dismissed")}
          />
        ) : null}
        {canTriage && detail.disposition === "dismissed" ? (
          <Button
            label={m(proposalCopy.reopen)}
            tone="primary"
            disabled={busy}
            onPress={() => void updateTriage("new")}
          />
        ) : null}
        {canTriage &&
        detail.disposition === "accepted" &&
        detail.latestIteration?.proposalRevision === detail.revision &&
        (detail.latestIteration.outcome === "reverted" ||
          detail.latestIteration.outcome === "needs_attention") ? (
          <Button
            label={m(proposalCopy.retryIteration)}
            disabled={busy}
            onPress={() => void updateTriage("accepted", undefined, true)}
          />
        ) : null}
        {canAgent && detail.disposition === "accepted" ? (
          <Button
            label={m(proposalCopy.handoff)}
            disabled={busy}
            onPress={() => setShowHandoff(!showHandoff)}
          />
        ) : null}
      </View>
      {showHandoff && canAgent && detail.disposition === "accepted" ? (
        <ProposalHandoffForm
          project={{ environmentId, projectId: detail.projectId }}
          canWorkflow={canWorkflow}
          busy={busy}
          onDispatch={dispatch}
        />
      ) : null}
      {write.failure ? (
        <Text accessibilityLiveRegion="polite" className="text-danger-foreground">
          {m(write.failure)}
        </Text>
      ) : null}
      {handedOff ? (
        <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
          {m(proposalCopy.handedOff)}
        </Text>
      ) : null}
    </View>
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
  const config = useEnvironmentServerConfig(environmentId);
  const [kind, setKind] = useState<"agent" | "workflow">("agent");
  const [workflow, setWorkflow] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [reviewer, setReviewer] = useState<string | null>(null);
  const workflowAvailable = canWorkflow && config?.settings.workflowsEnabled === true;
  const workflows = useEnvironmentQuery(
    workflowAvailable && kind === "workflow"
      ? serverEnvironment.workflowsLive({ environmentId, input: {} })
      : null,
  );
  const workflowChoices =
    workflows.error === null
      ? (workflows.data?.workflows.map(({ name }) => ({ value: name, label: name })) ?? [])
      : [];
  const models = proposalHandoffModels(
    config?.providers ?? [],
    config?.settings,
    projectId,
    config?.managedPolicy,
  );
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
    <View className="gap-3 rounded-lg border border-border-subtle p-3">
      {workflowAvailable || isWorkflow ? (
        <ProposalMenu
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
          <ProposalMenu
            label={m(proposalCopy.chooseWorkflow)}
            value={selectedWorkflow}
            choices={workflowChoices}
            disabled={busy}
            onChange={setWorkflow}
          />
        ) : (
          <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
            {workflows.error ??
              (workflowAvailable && workflows.isPending
                ? m(proposalCopy.loadingWorkflows)
                : m(proposalCopy.noWorkflows))}
          </Text>
        )
      ) : null}
      {!isWorkflow || personalDevelopment ? (
        models.length === 0 ? (
          <Text className="text-foreground-muted">{m(proposalCopy.noModels)}</Text>
        ) : (
          <View className="gap-2">
            <ProposalMenu
              label={m(personalDevelopment ? proposalCopy.lead : proposalCopy.chooseModel)}
              value={selectedModel?.value ?? null}
              choices={models}
              disabled={busy}
              onChange={setModel}
            />
            {personalDevelopment ? (
              <ProposalMenu
                label={m(proposalCopy.reviewer)}
                value={selectedReviewer?.value ?? null}
                choices={reviewerModels}
                disabled={busy || selectedModel === undefined}
                onChange={setReviewer}
              />
            ) : null}
          </View>
        )
      ) : null}
      {personalDevelopment && selectedModel && reviewerModels.length === 0 ? (
        <Text className="text-foreground-muted">{m(proposalCopy.distinctReviewer)}</Text>
      ) : null}
      <Button
        label={m(proposalCopy.handoff)}
        tone="primary"
        disabled={busy || destination === null}
        onPress={() => {
          if (destination) void onDispatch(destination);
        }}
      />
    </View>
  );
}
