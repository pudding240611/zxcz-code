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
import {
  DEFAULT_ENVIRONMENT_PROFILE,
  MemoryConfidence,
  MemoryKind,
  MemoryRecallMode,
  MemoryStatus,
  type EnvironmentId,
  type MemoryConsolidateResult,
  type MemoryDetail,
  type MemoryGetPolicyInput,
  type MemoryId,
  type MemorySetPolicyInput,
  type MemoryTarget,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { memoryEnvironment } from "../../state/memory";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { EnvironmentProfileSection } from "./EnvironmentProfileSection";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

const commandOptions = { reportFailure: false, reportDefect: false } as const;
type Choice<Value extends string> = { value: Value; label: string };

function MemorySelect<Value extends string>(props: {
  label: string;
  value: Value | null;
  choices: readonly Choice<Value>[];
  disabled?: boolean;
  onChange: (value: Value) => void;
}) {
  return (
    <Select
      value={props.value}
      items={props.choices}
      disabled={props.disabled}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="sm" aria-label={props.label}>
        <SelectValue placeholder={props.label} />
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {props.choices.map(({ value, label }) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function useMemoryWrite() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const inFlight = useRef(false);
  async function run<A, E>(execute: () => Promise<AtomCommandResult<A, E>>) {
    if (inFlight.current) return null;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    const result = await execute();
    inFlight.current = false;
    setBusy(false);
    if (result._tag === "Success") return result.value;
    setFailure(squashAtomCommandFailure(result));
    return null;
  }
  return { busy, failure, run };
}

function Failure({ error }: { error: unknown }) {
  const m = useMessages();
  return error === null ? null : (
    <p role="alert" className="text-sm text-destructive">
      {m(memoryFailureMessage(error))}
    </p>
  );
}

function MemoryPolicyEditor({
  environmentId,
  target,
}: {
  environmentId: EnvironmentId;
  target: MemoryGetPolicyInput;
}) {
  const m = useMessages();
  const query = useEnvironmentQuery(memoryEnvironment.policy(environmentId, target), m);
  const canWrite = useAtomValue(memoryEnvironment.setPolicy.permissionAtom(environmentId));
  const setPolicy = useAtomCommand(memoryEnvironment.setPolicy, commandOptions);
  const write = useMemoryWrite();
  const [pending, setPending] = useState<MemorySetPolicyInput | null>(null);
  const data = query.data;

  async function update(input: MemorySetPolicyInput) {
    setPending(input);
    await write.run(() => setPolicy({ environmentId, input }));
    setPending(null);
  }
  const disabled = !canWrite || write.busy || query.isPending || query.failure !== null;
  const project = data?.project;
  return (
    <div className="grid gap-3 border-b p-4">
      <Failure error={query.failure ?? write.failure} />
      {data === null ? (
        <Button size="sm" variant="outline" onClick={query.refresh} disabled={query.isPending}>
          <T>Refresh</T>
        </Button>
      ) : target.scope === "environment" ? (
        <>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={
                (pending?.scope === "environment" ? pending.patch.agentsEnabled : undefined) ??
                data.environment.agentsEnabled
              }
              disabled={disabled}
              onCheckedChange={(agentsEnabled) =>
                void update({
                  ...target,
                  expectedRevision: data.environment.revision,
                  patch: { agentsEnabled },
                })
              }
            />
            {m(memoryCopy.agentsEnabled)}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={
                (pending?.scope === "environment"
                  ? pending.patch.strictProjectIsolation
                  : undefined) ?? data.environment.strictProjectIsolation
              }
              disabled={disabled}
              onCheckedChange={(strictProjectIsolation) =>
                void update({
                  ...target,
                  expectedRevision: data.environment.revision,
                  patch: { strictProjectIsolation },
                })
              }
            />
            {m(memoryCopy.strictIsolation)}
          </label>
        </>
      ) : project ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">{m(memoryCopy.recallMode)}</span>
            <MemorySelect
              label={m(memoryCopy.recallMode)}
              value={
                (pending?.scope === "project" ? pending.patch.recallMode : undefined) ??
                project.recallMode
              }
              choices={MemoryRecallMode.literals.map((value) => ({
                value,
                label: m(memoryRecallModes[value]),
              }))}
              disabled={disabled}
              onChange={(recallMode) =>
                void update({
                  ...target,
                  expectedRevision: project.revision,
                  patch: { recallMode },
                })
              }
            />
            <span className="text-sm text-muted-foreground">
              {m(memoryCopy.effective, { mode: m(memoryRecallModes[data.effectiveRecallMode]) })}
            </span>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={
                (pending?.scope === "project" ? pending.patch.allowAgentWrites : undefined) ??
                project.allowAgentWrites
              }
              disabled={disabled}
              onCheckedChange={(allowAgentWrites) =>
                void update({
                  ...target,
                  expectedRevision: project.revision,
                  patch: { allowAgentWrites },
                })
              }
            />
            {m(memoryCopy.agentWrites)}
          </label>
        </>
      ) : null}
    </div>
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
    m,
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
  const canSave =
    editable &&
    !!draft.title.trim() &&
    !!draft.content.trim() &&
    memoryTopics(draft.topics).length <= 8 &&
    !write.busy &&
    !query.isPending &&
    query.failure === null;

  async function mutate(command: () => Promise<AtomCommandResult<MemoryDetail, unknown>>) {
    const result = await write.run(command);
    if (result !== null) setEditing(null);
  }
  async function saveDraft() {
    const fields = {
      title: draft.title,
      content: draft.content,
      kind: draft.kind,
      topics: memoryTopics(draft.topics),
      confidence: draft.confidence,
      pinned: draft.pinned,
    };
    if (id === null) {
      const saved = await write.run(() => save({ environmentId, input: { ...target, ...fields } }));
      if (saved !== null) onClose();
    } else if (detail) {
      await mutate(() =>
        update({
          environmentId,
          input: { id, expectedRevision: editing?.revision ?? revision, patch: fields },
        }),
      );
    }
  }
  function change(fields: Partial<typeof emptyDraft>) {
    setEditing({ revision: editing?.revision ?? revision, fields: { ...draft, ...fields } });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {m(id === null ? memoryCopy.add : editable ? memoryCopy.edit : memoryCopy.title)}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <p className="break-all text-sm text-muted-foreground">{scopeLabel}</p>
            <Failure error={query.failure ?? write.failure} />
            {editing !== null &&
            (isMemoryRevisionConflict(write.failure) || editing.revision !== revision) ? (
              <Button
                size="sm"
                variant="outline"
                disabled={query.isPending}
                onClick={() => setEditing(null)}
              >
                <T>Use latest version</T>
              </Button>
            ) : null}
            {editable ? (
              <>
                <label className="grid gap-1 text-sm">
                  {m(memoryCopy.noteTitle)}
                  <Input
                    value={draft.title}
                    maxLength={720}
                    onChange={(event) => change({ title: event.target.value })}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  {m(memoryCopy.content)}
                  <Textarea
                    value={draft.content}
                    maxLength={7200}
                    onChange={(event) => change({ content: event.target.value })}
                    rows={5}
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  {m(memoryCopy.topics)}
                  <Input
                    value={draft.topics}
                    maxLength={768}
                    onChange={(event) => change({ topics: event.target.value })}
                  />
                </label>
                <div className="flex flex-wrap items-center gap-3">
                  <MemorySelect
                    label={m(memoryCopy.kind)}
                    value={draft.kind}
                    choices={MemoryKind.literals.map((value) => ({
                      value,
                      label: m(memoryKinds[value]),
                    }))}
                    onChange={(kind) => change({ kind })}
                  />
                  <MemorySelect
                    label={m(memoryCopy.confidence)}
                    value={draft.confidence}
                    choices={MemoryConfidence.literals.map((value) => ({
                      value,
                      label: m(memoryConfidence[value]),
                    }))}
                    onChange={(confidence) => change({ confidence })}
                  />
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={draft.pinned}
                      onCheckedChange={(pinned) => change({ pinned })}
                    />
                    {m(memoryCopy.pinned)}
                  </label>
                </div>
              </>
            ) : detail ? (
              <>
                <p className="break-words font-medium">{detail.title}</p>
                <p className="whitespace-pre-wrap break-words text-sm">{detail.content}</p>
                <p className="break-words text-sm text-muted-foreground">
                  {[
                    m(memoryKinds[detail.kind]),
                    m(memoryConfidence[detail.confidence]),
                    ...detail.topics,
                  ].join(" · ")}
                </p>
              </>
            ) : query.isPending ? (
              <p role="status">
                <T>Loading…</T>
              </p>
            ) : null}
            {detail?.consolidatedFromIds?.length ? (
              <p className="break-all text-xs text-muted-foreground">
                {gt("Consolidated from: {ids}", { ids: detail.consolidatedFromIds.join(", ") })}
              </p>
            ) : null}
            {detail?.consolidatedIntoId ? (
              <p className="break-all text-xs text-muted-foreground">
                {gt("Consolidated into: {id}", { id: detail.consolidatedIntoId })}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              {detail && canWrite ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={write.busy || query.isPending || query.failure !== null}
                  onClick={() =>
                    void mutate(() =>
                      (detail.status === "active" ? archive : restore)({
                        environmentId,
                        input: { id: detail.id, expectedRevision: detail.revision },
                      }),
                    )
                  }
                >
                  {detail.status === "active" ? <T>Archive</T> : <T>Restore</T>}
                </Button>
              ) : null}
              {editable ? (
                <Button
                  size="sm"
                  disabled={!canSave || (editing !== null && editing.revision !== revision)}
                  onClick={() => void saveDraft()}
                >
                  <T>Save</T>
                </Button>
              ) : null}
            </div>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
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
  const m = useMessages();
  const gt = useGT();
  const [status, setStatus] = useState<MemoryStatus>("active");
  const [kind, setKind] = useState<MemoryKind | "all">("all");
  const [text, setText] = useState("");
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
  const composing = useRef(false);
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
    m,
  );
  const search = useEnvironmentQuery(
    filter.search === null ? null : memoryEnvironment.search(environmentId, filter.search),
    m,
  );
  const query = filter.search === null ? list : search;
  if (cursor !== undefined && isInvalidMemoryCursor(query.failure)) setCursors([]);
  const nextCursor = query.data?.nextCursor;
  const refresh = () => {
    if (cursor !== undefined) setCursors([]);
    else query.refresh();
  };
  return (
    <div className="grid gap-3 p-4">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (composing.current) return;
          setCursors([]);
          setFilters({ query: text, topic: topicText.trim() });
        }}
      >
        <label className="grid gap-1 text-sm">
          {m(memoryCopy.search)}
          <Input
            type="search"
            maxLength={320}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
          />
        </label>
        <label className="grid gap-1 text-sm">
          {m(memoryCopy.topic)}
          <Input
            maxLength={96}
            value={topicText}
            onChange={(event) => setTopicText(event.target.value)}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
          />
        </label>
        <Button type="submit" size="sm" variant="outline">
          <T>Search</T>
        </Button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        <MemorySelect
          label={m(memoryCopy.status)}
          value={status}
          choices={MemoryStatus.literals.map((value) => ({ value, label: m(memoryCopy[value]) }))}
          onChange={(value) => {
            setStatus(value);
            setCursors([]);
          }}
        />
        <MemorySelect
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
        <Button variant="ghost" size="sm" disabled={query.isPending} onClick={refresh}>
          <T>Refresh</T>
        </Button>
        {canWrite ? (
          <Button size="sm" onClick={() => setSelected("new")}>
            {m(memoryCopy.add)}
          </Button>
        ) : null}
        {canConsolidate ? (
          <Button
            size="sm"
            variant="outline"
            disabled={consolidateWrite.busy}
            onClick={async () => {
              const requestId = ++previewRequest.current;
              const requestKey = previewScopeKey;
              const next = await consolidateWrite.run(() =>
                consolidate({
                  environmentId,
                  input: {
                    ...target,
                    ...(kind === "all" ? {} : { kind }),
                    dryRun: true,
                  },
                }),
              );
              if (next !== null && previewRequest.current === requestId) {
                setPreview({ key: requestKey, result: next });
              }
            }}
          >
            {m(memoryCopy.consolidatePreview)}
          </Button>
        ) : null}
      </div>
      <Failure error={query.failure ?? consolidateWrite.failure} />
      {activePreview ? (
        <div className="grid gap-2 rounded-md border p-3 text-sm">
          {activePreview.clusters.length === 0 ? (
            <p className="text-muted-foreground">{m(memoryCopy.consolidateEmpty)}</p>
          ) : (
            <>
              <p className="font-medium">
                {m(memoryCopy.consolidateSummary, {
                  clusters: activePreview.clusters.length,
                  archived: activePreview.archivedCount,
                  created: activePreview.createdCount,
                })}
              </p>
              <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                {activePreview.clusters.map((cluster) => (
                  <li key={cluster.sourceIds.join(",")}>
                    {m(memoryKinds[cluster.kind])}: {cluster.mergedTitle} (
                    {cluster.sourceIds.length})
                  </li>
                ))}
              </ul>
              {canConsolidate ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={consolidateWrite.busy}
                    onClick={async () => {
                      const expectedSources = activePreview.clusters.flatMap(
                        (cluster) => cluster.sourceRevisions,
                      );
                      const applied = await consolidateWrite.run(() =>
                        consolidate({
                          environmentId,
                          input: {
                            ...target,
                            ...(kind === "all" ? {} : { kind }),
                            dryRun: false,
                            expectedSources,
                          },
                        }),
                      );
                      if (applied !== null) {
                        previewRequest.current += 1;
                        setPreview(null);
                        refresh();
                      }
                    }}
                  >
                    {m(memoryCopy.consolidateApply)}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {query.isPending && query.data === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : null}
      {search.data?.approximate ? (
        <p className="text-sm text-muted-foreground">{m(memoryCopy.refine)}</p>
      ) : null}
      {query.data?.memories.length === 0 ? (
        <p className="text-sm text-muted-foreground">{m(memoryCopy.empty)}</p>
      ) : null}
      {query.data?.memories.length ? (
        <ul className="divide-y rounded-md border">
          {query.data.memories.map((memory) => (
            <li key={memory.id} className="grid gap-1 p-3">
              <div className="flex items-start justify-between gap-2">
                <p className="min-w-0 break-words text-sm font-medium">{memory.title}</p>
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={gt("Open memory {title}", { title: memory.title })}
                  onClick={() => setSelected(memory.id)}
                >
                  <T>Open</T>
                </Button>
              </div>
              <p className="break-words text-xs text-muted-foreground">
                {[
                  scopeLabel,
                  m(memoryKinds[memory.kind]),
                  ...(memory.pinned ? [m(memoryCopy.pinned)] : []),
                ].join(" · ")}
              </p>
              <p className="line-clamp-2 whitespace-pre-wrap break-words text-sm">
                {memory.excerpt}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
      {cursors.length > 0 || nextCursor ? (
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={cursors.length === 0 || query.isPending}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            <T>Previous page</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!nextCursor || query.isPending}
            onClick={() => {
              if (nextCursor) setCursors([...cursors, nextCursor]);
            }}
          >
            <T>Next page</T>
          </Button>
        </div>
      ) : null}
      {selected !== null ? (
        <MemoryEditor
          key={selected}
          environmentId={environmentId}
          target={target}
          scopeLabel={scopeLabel}
          id={selected === "new" ? null : selected}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </div>
  );
}

function EnvironmentMemory({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const m = useMessages();
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const [selection, setSelection] = useState<string | null>(null);
  const selectedProject = projects.find((project) => `project:${project.id}` === selection);
  const target =
    selection === "global"
      ? { scope: "global" as const }
      : selectedProject
        ? { scope: "project" as const, projectId: selectedProject.id }
        : null;
  return (
    <SettingsSection id="environment-memory" title={m(memoryCopy.environment)}>
      <p className="px-4 pt-3 text-sm text-muted-foreground">{label}</p>
      <MemoryPolicyEditor environmentId={environmentId} target={{ scope: "environment" }} />
      <div className="px-4 pt-3">
        <MemorySelect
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
      </div>
      {target ? (
        <MemoryBank
          key={selection}
          environmentId={environmentId}
          target={target}
          scopeLabel={
            selectedProject
              ? `${m(memoryCopy.projectScope)} · ${selectedProject.title}`
              : m(memoryCopy.global)
          }
        />
      ) : null}
    </SettingsSection>
  );
}

export function EnvironmentMemorySettings() {
  const gt = useGT();
  const m = useMessages();
  const { scope, environment } = useSettingsScope();
  const environmentId = scope.kind === "environment" ? scope.environmentId : null;
  const canRead = useAtomValue(memoryEnvironment.canRead(environmentId));
  const supportsEnvironmentProfile =
    environment?.serverConfig?.environment.capabilities.environmentProfile === true ||
    environment?.serverConfig?.environment.capabilities.profileRoaming === true;
  const activeProfile =
    environment?.serverConfig?.settings?.environmentProfile?.profile ?? DEFAULT_ENVIRONMENT_PROFILE;
  if (environmentId === null)
    return (
      <SettingsScopeNotice target="environment">
        {gt("Choose the environment whose memory you want to manage.")}
      </SettingsScopeNotice>
    );
  return (
    <SettingsPageContainer>
      {supportsEnvironmentProfile ? (
        <EnvironmentProfileSection key={`profile:${environmentId}`} environmentId={environmentId} />
      ) : null}
      {canRead ? (
        <EnvironmentMemory
          key={`${environmentId}:${activeProfile}`}
          environmentId={environmentId}
          label={environment?.label ?? environmentId}
        />
      ) : (
        <p className="text-sm text-muted-foreground">{m(memoryCopy.unavailable)}</p>
      )}
    </SettingsPageContainer>
  );
}

export function ProjectMemorySettings({
  members,
}: {
  members: readonly SidebarProjectGroupMember[];
}) {
  const m = useMessages();
  const [selectedCheckout, setSelectedCheckout] = useState<string>();
  const checkouts = members.filter((member) => !member.isScratch);
  const project =
    checkouts.find((checkout) => checkout.physicalProjectKey === selectedCheckout) ?? checkouts[0];
  const canRead = useAtomValue(memoryEnvironment.canRead(project?.environmentId ?? null));
  const environmentConfig = useAtomValue(
    project
      ? serverEnvironment.configValueAtom(project.environmentId)
      : serverEnvironment.configValueAtom(null),
  );
  const activeProfile =
    environmentConfig?.settings?.environmentProfile?.profile ?? DEFAULT_ENVIRONMENT_PROFILE;
  if (!project) return null;
  const { environmentId, id: projectId } = project;
  const target = { scope: "project" as const, projectId };
  return (
    <SettingsSection id="project-memory" title={m(memoryCopy.project)}>
      {checkouts.length > 1 ? (
        <div className="p-4">
          <MemorySelect
            label={m(memoryCopy.chooseScope)}
            value={project.physicalProjectKey}
            choices={checkouts.map((checkout) => ({
              value: checkout.physicalProjectKey,
              label: `${checkout.environmentLabel ?? checkout.environmentId} · ${checkout.workspaceRoot}`,
            }))}
            onChange={setSelectedCheckout}
          />
        </div>
      ) : null}
      {canRead ? (
        <div key={`${project.physicalProjectKey}:${activeProfile}`}>
          <p className="px-4 pt-3 text-sm text-muted-foreground">
            {project.environmentLabel ?? environmentId}
          </p>
          <MemoryPolicyEditor environmentId={environmentId} target={target} />
          <MemoryBank
            environmentId={environmentId}
            target={target}
            scopeLabel={`${m(memoryCopy.projectScope)} · ${project.workspaceRoot}`}
          />
        </div>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">{m(memoryCopy.unavailable)}</p>
      )}
    </SettingsSection>
  );
}
