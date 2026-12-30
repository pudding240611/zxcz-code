import { useAtomValue } from "@effect/atom-react";
import {
  isInvalidMemoryCursor,
  isMemoryRevisionConflict,
  memoryConfidence,
  memoryCopy,
  memoryFailureMessage,
  memoryFilter,
  memoryKinds,
  memoryRecallModes,
  memoryTopics,
} from "@t3tools/client-runtime/state/memory";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  MemoryConfidence,
  MemoryKind,
  MemoryRecallMode,
  MemoryStatus,
  type EnvironmentId,
  type MemoryConsolidateResult,
  type MemoryDetail,
  type MemoryGetPolicyInput,
  type MemoryId,
  type MemoryTarget,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { Menu } from "../../../components/ui/Menu";
import { memoryEnvironment } from "../../../state/memory";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

const commandOptions = { reportFailure: false, reportDefect: false } as const;

function useMemoryWrite() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const inFlight = useRef(false);
  async function run<A, E>(write: () => Promise<AtomCommandResult<A, E>>) {
    if (inFlight.current) return null;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const result = await write();
    inFlight.current = false;
    setBusy(false);
    if (result._tag === "Success") return result.value;
    setError(squashAtomCommandFailure(result));
    return null;
  }
  return { busy, error, run };
}

function Failure({ error }: { error: unknown }) {
  const m = useMessages();
  return error === null ? null : (
    <Text accessibilityRole="alert" className="text-danger-foreground">
      {m(memoryFailureMessage(error))}
    </Text>
  );
}

function MemoryMenu<Value extends string>(props: {
  label: string;
  value: Value | null;
  choices: readonly { value: Value; label: string }[];
  disabled?: boolean;
  onChange: (value: Value) => void;
}) {
  const selected = props.choices.find(({ value }) => value === props.value);
  return (
    <Menu
      title={props.label}
      accessibilityLabel={props.label}
      shouldOpenOnLongPress={false}
      actions={props.choices.map((choice) => ({
        id: choice.value,
        title: choice.label,
        state: choice.value === props.value ? "on" : "off",
        attributes: props.disabled ? { disabled: true } : {},
      }))}
      onPressAction={({ nativeEvent }) => {
        const choice = props.choices.find(({ value }) => value === nativeEvent.event);
        if (choice && !props.disabled) props.onChange(choice.value);
      }}
    >
      <View className="min-h-11 justify-center rounded-xl bg-secondary px-3 py-2">
        <Text className="font-zxcz-medium text-secondary-foreground">
          {selected?.label ?? props.label}
        </Text>
      </View>
    </Menu>
  );
}

function MemoryPolicyEditor({
  environmentId,
  target,
}: {
  environmentId: EnvironmentId;
  target: MemoryGetPolicyInput;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(memoryEnvironment.policy(environmentId, target));
  const canWrite = useAtomValue(memoryEnvironment.setPolicy.permissionAtom(environmentId));
  const setPolicy = useAtomCommand(memoryEnvironment.setPolicy, commandOptions);
  const write = useMemoryWrite();
  const data = query.data;
  const disabled = !canWrite || write.busy || query.isPending || query.failure !== null;
  const project = data?.project;
  return (
    <View className="gap-2 px-4 py-3">
      <Failure error={query.failure ?? write.error} />
      {data === null ? (
        <Button
          label={gt("Refresh")}
          tone="text"
          disabled={query.isPending}
          onPress={query.refresh}
        />
      ) : target.scope === "environment" ? (
        <>
          <ListToggleRow
            label={m(memoryCopy.agentsEnabled)}
            value={data.environment.agentsEnabled}
            disabled={disabled}
            onValueChange={(agentsEnabled) =>
              void write.run(() =>
                setPolicy({
                  environmentId,
                  input: {
                    ...target,
                    expectedRevision: data.environment.revision,
                    patch: { agentsEnabled },
                  },
                }),
              )
            }
          />
          <ListToggleRow
            label={m(memoryCopy.strictIsolation)}
            value={data.environment.strictProjectIsolation}
            disabled={disabled}
            onValueChange={(strictProjectIsolation) =>
              void write.run(() =>
                setPolicy({
                  environmentId,
                  input: {
                    ...target,
                    expectedRevision: data.environment.revision,
                    patch: { strictProjectIsolation },
                  },
                }),
              )
            }
          />
        </>
      ) : project ? (
        <>
          <Text>{m(memoryCopy.recallMode)}</Text>
          <MemoryMenu
            label={m(memoryCopy.recallMode)}
            value={project.recallMode}
            choices={MemoryRecallMode.literals.map((value) => ({
              value,
              label: m(memoryRecallModes[value]),
            }))}
            disabled={disabled}
            onChange={(recallMode) =>
              void write.run(() =>
                setPolicy({
                  environmentId,
                  input: { ...target, expectedRevision: project.revision, patch: { recallMode } },
                }),
              )
            }
          />
          <Text className="text-foreground-muted">
            {m(memoryCopy.effective, { mode: m(memoryRecallModes[data.effectiveRecallMode]) })}
          </Text>
          <ListToggleRow
            label={m(memoryCopy.agentWrites)}
            value={project.allowAgentWrites}
            disabled={disabled}
            onValueChange={(allowAgentWrites) =>
              void write.run(() =>
                setPolicy({
                  environmentId,
                  input: {
                    ...target,
                    expectedRevision: project.revision,
                    patch: { allowAgentWrites },
                  },
                }),
              )
            }
          />
        </>
      ) : null}
    </View>
  );
}

const emptyDraft = {
  title: "",
  content: "",
  kind: "lesson" as MemoryKind,
  topics: "",
  confidence: "medium" as MemoryConfidence,
  pinned: false,
};

function MemoryEditor({
  environmentId,
  target,
  scopeLabel,
  id,
  onClose,
}: {
  environmentId: EnvironmentId;
  target: MemoryTarget;
  scopeLabel: string;
  id: MemoryId | null;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    id === null ? null : memoryEnvironment.detail(environmentId, { id }),
  );
  const canWrite = useAtomValue(memoryEnvironment.update.permissionAtom(environmentId));
  const save = useAtomCommand(memoryEnvironment.save, commandOptions);
  const update = useAtomCommand(memoryEnvironment.update, commandOptions);
  const archive = useAtomCommand(memoryEnvironment.archive, commandOptions);
  const restore = useAtomCommand(memoryEnvironment.restore, commandOptions);
  const write = useMemoryWrite();
  const [editing, setEditing] = useState<{ revision: number; fields: typeof emptyDraft } | null>(
    null,
  );
  const detail = query.data;
  const current = detail ? { ...detail, topics: detail.topics.join(", ") } : emptyDraft;
  const revision = detail?.revision ?? 0;
  const draft = editing?.fields ?? current;
  const editable = canWrite && (id === null || detail?.status === "active");
  const disabled = write.busy || query.isPending || query.failure !== null;
  const canSave =
    editable &&
    !!draft.title.trim() &&
    !!draft.content.trim() &&
    memoryTopics(draft.topics).length <= 8 &&
    !disabled &&
    (editing === null || editing.revision === revision);
  async function mutate(command: () => Promise<AtomCommandResult<MemoryDetail, unknown>>) {
    const result = await write.run(command);
    if (result !== null) setEditing(null);
  }
  async function saveDraft() {
    const fields = { ...draft, topics: memoryTopics(draft.topics) };
    const patch = {
      title: fields.title,
      content: fields.content,
      kind: fields.kind,
      topics: fields.topics,
      confidence: fields.confidence,
      pinned: fields.pinned,
    };
    if (id === null) {
      const saved = await write.run(() => save({ environmentId, input: { ...target, ...patch } }));
      if (saved !== null) onClose();
    } else {
      await mutate(() =>
        update({
          environmentId,
          input: { id, expectedRevision: editing?.revision ?? revision, patch },
        }),
      );
    }
  }
  function change(fields: Partial<typeof emptyDraft>) {
    setEditing({ revision: editing?.revision ?? revision, fields: { ...draft, ...fields } });
  }
  return (
    <View className="gap-3 px-4 py-3">
      <Button label={gt("Back")} tone="text" onPress={onClose} />
      <Text className="text-foreground-muted">{scopeLabel}</Text>
      <Failure error={query.failure ?? write.error} />
      {editing !== null &&
      (isMemoryRevisionConflict(write.error) || editing.revision !== revision) ? (
        <Button
          label={gt("Use latest version")}
          disabled={query.isPending}
          onPress={() => setEditing(null)}
        />
      ) : null}
      {editable ? (
        <>
          <Text>{m(memoryCopy.noteTitle)}</Text>
          <AppTextInput
            accessibilityLabel={m(memoryCopy.noteTitle)}
            className="rounded-xl bg-subtle p-3 text-foreground"
            value={draft.title}
            maxLength={720}
            onChangeText={(title) => change({ title })}
          />
          <Text>{m(memoryCopy.content)}</Text>
          <AppTextInput
            accessibilityLabel={m(memoryCopy.content)}
            className="min-h-24 rounded-xl bg-subtle p-3 text-foreground"
            multiline
            value={draft.content}
            maxLength={7200}
            onChangeText={(content) => change({ content })}
          />
          <Text>{m(memoryCopy.topics)}</Text>
          <AppTextInput
            accessibilityLabel={m(memoryCopy.topics)}
            className="rounded-xl bg-subtle p-3 text-foreground"
            value={draft.topics}
            maxLength={768}
            onChangeText={(topics) => change({ topics })}
          />
          <MemoryMenu
            label={m(memoryCopy.kind)}
            value={draft.kind}
            choices={MemoryKind.literals.map((value) => ({ value, label: m(memoryKinds[value]) }))}
            onChange={(kind) => change({ kind })}
          />
          <MemoryMenu
            label={m(memoryCopy.confidence)}
            value={draft.confidence}
            choices={MemoryConfidence.literals.map((value) => ({
              value,
              label: m(memoryConfidence[value]),
            }))}
            onChange={(confidence) => change({ confidence })}
          />
          <ListToggleRow
            label={m(memoryCopy.pinned)}
            value={draft.pinned}
            onValueChange={(pinned) => change({ pinned })}
          />
        </>
      ) : detail ? (
        <>
          <Text selectable className="font-zxcz-medium">
            {detail.title}
          </Text>
          <Text selectable>{detail.content}</Text>
          <Text className="text-foreground-muted">
            {[
              m(memoryKinds[detail.kind]),
              m(memoryConfidence[detail.confidence]),
              ...detail.topics,
            ].join(" · ")}
          </Text>
        </>
      ) : query.isPending ? (
        <Text>{gt("Loading…")}</Text>
      ) : null}
      {detail?.consolidatedFromIds?.length ? (
        <Text className="text-foreground-muted">
          {gt("Consolidated from: {ids}", { ids: detail.consolidatedFromIds.join(", ") })}
        </Text>
      ) : null}
      {detail?.consolidatedIntoId ? (
        <Text className="text-foreground-muted">
          {gt("Consolidated into: {id}", { id: detail.consolidatedIntoId })}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        {detail && canWrite ? (
          <Button
            label={detail.status === "active" ? gt("Archive") : gt("Restore")}
            disabled={disabled}
            onPress={() =>
              void mutate(() =>
                (detail.status === "active" ? archive : restore)({
                  environmentId,
                  input: { id: detail.id, expectedRevision: detail.revision },
                }),
              )
            }
          />
        ) : null}
        {editable ? (
          <Button
            label={gt("Save")}
            tone="primary"
            disabled={!canSave}
            onPress={() => void saveDraft()}
          />
        ) : null}
      </View>
    </View>
  );
}

function MemoryBank({
  environmentId,
  target,
  scopeLabel,
}: {
  environmentId: EnvironmentId;
  target: MemoryTarget;
  scopeLabel: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const [status, setStatus] = useState<MemoryStatus>("active");
  const [kind, setKind] = useState<MemoryKind | "all">("all");
  const [searchText, setSearchText] = useState("");
  const [topicText, setTopicText] = useState("");
  const [filters, setFilters] = useState({ query: "", topic: "" });
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const [selected, setSelected] = useState<MemoryId | "new" | null>(null);
  const [preview, setPreview] = useState<{
    readonly key: string;
    readonly result: MemoryConsolidateResult;
  } | null>(null);
  const previewScopeKey = `${environmentId}:${target.scope}:${target.scope === "project" ? target.projectId : ""}:${kind}`;
  const previewRequest = useRef(0);
  const activePreview = preview?.key === previewScopeKey ? preview.result : null;
  const canWrite = useAtomValue(memoryEnvironment.save.permissionAtom(environmentId));
  const canConsolidate = useAtomValue(memoryEnvironment.consolidate.permissionAtom(environmentId));
  const consolidate = useAtomCommand(memoryEnvironment.consolidate, commandOptions);
  const consolidateWrite = useMemoryWrite();
  const cursor = cursors.at(-1);
  const filter = memoryFilter(
    {
      ...target,
      status,
      limit: 20,
      ...(kind === "all" ? {} : { kind }),
      ...(filters.topic ? { topic: filters.topic } : {}),
      ...(cursor ? { cursor } : {}),
    },
    filters.query,
  );
  const list = useEnvironmentQuery(
    filter.list === null ? null : memoryEnvironment.list(environmentId, filter.list),
  );
  const search = useEnvironmentQuery(
    filter.search === null ? null : memoryEnvironment.search(environmentId, filter.search),
  );
  const query = filter.search === null ? list : search;
  if (cursor !== undefined && isInvalidMemoryCursor(query.failure)) setCursors([]);
  const nextCursor = query.data?.nextCursor;
  const refresh = () => {
    if (cursor !== undefined) setCursors([]);
    else query.refresh();
  };
  if (selected !== null) {
    return (
      <MemoryEditor
        key={selected}
        environmentId={environmentId}
        target={target}
        scopeLabel={scopeLabel}
        id={selected === "new" ? null : selected}
        onClose={() => setSelected(null)}
      />
    );
  }
  return (
    <>
      <View className="gap-2 px-4 py-3">
        <AppTextInput
          accessibilityLabel={m(memoryCopy.search)}
          placeholder={m(memoryCopy.search)}
          className="rounded-xl bg-subtle p-3 text-foreground"
          value={searchText}
          maxLength={320}
          onChangeText={setSearchText}
        />
        <AppTextInput
          accessibilityLabel={m(memoryCopy.topic)}
          placeholder={m(memoryCopy.topic)}
          className="rounded-xl bg-subtle p-3 text-foreground"
          value={topicText}
          maxLength={96}
          onChangeText={setTopicText}
        />
        <Button
          label={gt("Search")}
          tone="text"
          onPress={() => {
            setCursors([]);
            setFilters({ query: searchText, topic: topicText.trim() });
          }}
        />
        <MemoryMenu
          label={m(memoryCopy.status)}
          value={status}
          choices={MemoryStatus.literals.map((value) => ({ value, label: m(memoryCopy[value]) }))}
          onChange={(value) => {
            setStatus(value);
            setCursors([]);
          }}
        />
        <MemoryMenu
          label={m(memoryCopy.kind)}
          value={kind}
          choices={[
            { value: "all", label: m(memoryCopy.allKinds) },
            ...MemoryKind.literals.map((value) => ({ value, label: m(memoryKinds[value]) })),
          ]}
          onChange={(value) => {
            setKind(value);
            setCursors([]);
            previewRequest.current += 1;
            setPreview(null);
          }}
        />
        <View className="flex-row flex-wrap gap-2">
          <Button label={gt("Refresh")} tone="text" disabled={query.isPending} onPress={refresh} />
          {canWrite ? (
            <Button label={m(memoryCopy.add)} tone="primary" onPress={() => setSelected("new")} />
          ) : null}
          {canConsolidate ? (
            <Button
              label={m(memoryCopy.consolidatePreview)}
              disabled={consolidateWrite.busy}
              onPress={() => {
                const requestId = ++previewRequest.current;
                const requestKey = previewScopeKey;
                void consolidateWrite
                  .run(() =>
                    consolidate({
                      environmentId,
                      input: {
                        ...target,
                        ...(kind === "all" ? {} : { kind }),
                        dryRun: true,
                      },
                    }),
                  )
                  .then((next) => {
                    if (next !== null && previewRequest.current === requestId) {
                      setPreview({ key: requestKey, result: next });
                    }
                  });
              }}
            />
          ) : null}
        </View>
        <Failure error={query.failure ?? consolidateWrite.error} />
        {activePreview ? (
          <View className="gap-2 rounded-xl border border-border-subtle p-3">
            {activePreview.clusters.length === 0 ? (
              <Text className="text-foreground-muted">{m(memoryCopy.consolidateEmpty)}</Text>
            ) : (
              <>
                <Text className="font-zxcz-medium">
                  {m(memoryCopy.consolidateSummary, {
                    clusters: activePreview.clusters.length,
                    archived: activePreview.archivedCount,
                    created: activePreview.createdCount,
                  })}
                </Text>
                {activePreview.clusters.map((cluster) => (
                  <Text key={cluster.sourceIds.join(",")} className="text-foreground-muted">
                    {m(memoryKinds[cluster.kind])}: {cluster.mergedTitle} (
                    {cluster.sourceIds.length})
                  </Text>
                ))}
                {canConsolidate ? (
                  <Button
                    label={m(memoryCopy.consolidateApply)}
                    tone="primary"
                    disabled={consolidateWrite.busy}
                    onPress={() => {
                      const expectedSources = activePreview.clusters.flatMap(
                        (cluster) => cluster.sourceRevisions,
                      );
                      void consolidateWrite
                        .run(() =>
                          consolidate({
                            environmentId,
                            input: {
                              ...target,
                              ...(kind === "all" ? {} : { kind }),
                              dryRun: false,
                              expectedSources,
                            },
                          }),
                        )
                        .then((applied) => {
                          if (applied !== null) {
                            previewRequest.current += 1;
                            setPreview(null);
                            refresh();
                          }
                        });
                    }}
                  />
                ) : null}
              </>
            )}
          </View>
        ) : null}
        {query.isPending && query.data === null ? <Text>{gt("Loading…")}</Text> : null}
        {search.data?.approximate ? (
          <Text className="text-foreground-muted">{m(memoryCopy.refine)}</Text>
        ) : null}
        {query.data?.memories.length === 0 ? (
          <Text className="text-foreground-muted">{m(memoryCopy.empty)}</Text>
        ) : null}
      </View>
      {query.data?.memories.map((memory) => (
        <ListActionRow
          key={memory.id}
          label={memory.title}
          description={[
            scopeLabel,
            m(memoryKinds[memory.kind]),
            ...(memory.pinned ? [m(memoryCopy.pinned)] : []),
            memory.excerpt,
          ].join(" · ")}
          onPress={() => setSelected(memory.id)}
        />
      ))}
      {cursors.length > 0 || nextCursor ? (
        <View className="flex-row flex-wrap gap-2 px-4 py-3">
          <Button
            label={gt("Previous page")}
            disabled={cursors.length === 0 || query.isPending}
            onPress={() => setCursors(cursors.slice(0, -1))}
          />
          <Button
            label={gt("Next page")}
            disabled={!nextCursor || query.isPending}
            onPress={() => {
              if (nextCursor) setCursors([...cursors, nextCursor]);
            }}
          />
        </View>
      ) : null}
    </>
  );
}

export function EnvironmentMemorySection({
  environmentId,
  label,
  projects,
}: {
  environmentId: EnvironmentId;
  label: string;
  projects: readonly EnvironmentProject[];
}) {
  const m = useMessages();
  const canRead = useAtomValue(memoryEnvironment.canRead(environmentId));
  return (
    <SettingsSection title={label}>
      {canRead ? (
        <EnvironmentMemory environmentId={environmentId} projects={projects} />
      ) : (
        <Text className="px-4 py-3 text-foreground-muted">{m(memoryCopy.unavailable)}</Text>
      )}
    </SettingsSection>
  );
}

function EnvironmentMemory({
  environmentId,
  projects,
}: {
  environmentId: EnvironmentId;
  projects: readonly EnvironmentProject[];
}) {
  const m = useMessages();
  const [selection, setSelection] = useState<string | null>(null);
  const selected = projects.find((project) => `project:${project.id}` === selection);
  const target =
    selection === "global"
      ? { scope: "global" as const }
      : selected
        ? { scope: "project" as const, projectId: selected.id }
        : null;
  return (
    <>
      <MemoryPolicyEditor environmentId={environmentId} target={{ scope: "environment" }} />
      <View className="px-4 pt-2">
        <MemoryMenu
          label={m(memoryCopy.chooseScope)}
          value={selection}
          choices={[
            { value: "global", label: m(memoryCopy.global) },
            ...projects.map((project) => ({
              value: `project:${project.id}`,
              label: `${m(memoryCopy.projectScope)} · ${project.title}`,
            })),
          ]}
          onChange={setSelection}
        />
      </View>
      {target ? (
        <MemoryBank
          key={selection}
          environmentId={environmentId}
          target={target}
          scopeLabel={
            selected ? `${m(memoryCopy.projectScope)} · ${selected.title}` : m(memoryCopy.global)
          }
        />
      ) : null}
    </>
  );
}

export function MemorySection({
  member,
  environmentLabel,
}: {
  member: EnvironmentProject;
  environmentLabel: string;
}) {
  const m = useMessages();
  const canRead = useAtomValue(memoryEnvironment.canRead(member.environmentId));
  const [expanded, setExpanded] = useState(false);
  const target = { scope: "project" as const, projectId: member.id };
  if (!canRead) return null;
  return (
    <SettingsSection>
      <ListActionRow
        label={m(memoryCopy.project)}
        description={environmentLabel}
        icon={expanded ? "chevron.down" : "chevron.right"}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <>
          <MemoryPolicyEditor environmentId={member.environmentId} target={target} />
          <MemoryBank
            environmentId={member.environmentId}
            target={target}
            scopeLabel={`${m(memoryCopy.projectScope)} · ${member.workspaceRoot}`}
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
