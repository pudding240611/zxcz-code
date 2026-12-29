import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type ModelOrchestrationRoleBinding,
  type ModelOrchestrationSettingsPatch,
  type ModelOrchestrationTaskRole,
  type ModelSelection,
  type QuotaRoutingAccountState,
  type QuotaRoutingSkipReason,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react";
import { RefreshCwIcon, XIcon } from "lucide-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

interface RoleDescriptor {
  readonly role: ModelOrchestrationTaskRole;
  readonly title: string;
  readonly description: string;
}

const MAX_FALLBACK_MODELS = 3;

const ORCHESTRATION_ROLES: ReadonlyArray<RoleDescriptor> = [
  {
    role: "design",
    title: msg("Design specialist"),
    description: msg("Used for delegated architecture, design, and planning tasks."),
  },
  {
    role: "implementation",
    title: msg("Implementation specialist"),
    description: msg("Used for delegated coding and multi-file implementation tasks."),
  },
  {
    role: "review",
    title: msg("Review specialist"),
    description: msg(
      "Used for delegated code audits and review checks. Never falls back to general or primary models.",
    ),
  },
  {
    role: "research",
    title: msg("Research specialist"),
    description: msg("Used for delegated exploration and information gathering."),
  },
  {
    role: "test",
    title: msg("Testing specialist"),
    description: msg("Used for delegated test authoring and verification tasks."),
  },
  {
    role: "general",
    title: msg("General fallback specialist"),
    description: msg("Fallback model for delegated tasks whose role has no dedicated binding."),
  },
];

function formatCooldownDuration(remainingMs: number): string {
  if (remainingMs <= 0) return "0s";
  const totalSeconds = Math.ceil(remainingMs / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function QuotaRoutingObservabilityCard({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  if (!canReadDiagnostics) return null;
  return <QuotaRoutingObservabilityCardBody environmentId={environmentId} />;
}

function QuotaRoutingObservabilityCardBody({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const nowMs = Date.parse(useNowMinute());
  const queryAtom = serverEnvironment.quotaRoutingStatus({ environmentId, input: {} });
  const result = useAtomValue(queryAtom);
  const refresh = useAtomRefresh(queryAtom);

  const snapshot = AsyncResult.getOrElse(result, () => null);
  const failed = result._tag === "Failure";
  const stateLabel = (state: QuotaRoutingAccountState) => {
    switch (state) {
      case "ready":
        return gt("Ready");
      case "cooling_down":
        return gt("Cooling down");
      case "unavailable":
        return gt("Unavailable");
      case "disabled":
        return gt("Disabled");
    }
  };
  const stateTone = (state: QuotaRoutingAccountState) => {
    switch (state) {
      case "ready":
        return "text-success";
      case "cooling_down":
        return "text-warning";
      case "unavailable":
      case "disabled":
        return "text-muted-foreground";
    }
  };
  const skipReasonLabel = (reason: QuotaRoutingSkipReason) => {
    switch (reason) {
      case "burst_pause":
        return gt("Burst pause");
      case "soft_threshold_handoff":
        return gt("Soft threshold handoff");
      case "quota_exhausted":
        return gt("Quota exhausted");
      case "concurrency_capped":
        return gt("Concurrency capped");
      case "circuit_open":
        return gt("Circuit open");
      case "review_isolated":
        return gt("Review isolated");
    }
  };
  const skipReasonTone = (reason: QuotaRoutingSkipReason) => {
    switch (reason) {
      case "quota_exhausted":
      case "circuit_open":
        return "bg-destructive/10 text-destructive";
      case "burst_pause":
      case "soft_threshold_handoff":
      case "concurrency_capped":
        return "bg-warning/15 text-warning";
      case "review_isolated":
        return "bg-muted text-muted-foreground";
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-border/70 bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-medium">{gt("Account routing status")}</div>
          <div className="text-xs text-muted-foreground">
            {failed
              ? gt("Unavailable")
              : snapshot
                ? gt(
                    "{count, plural, one {{count} recent assignment in the last 5 minutes.} other {{count} recent assignments in the last 5 minutes.}}",
                    { count: snapshot.totalRecentAssignments },
                  )
                : gt("Sanitized cooldown and recent load distribution across provider accounts.")}
          </div>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={result.waiting}
          onClick={() => refresh()}
        >
          <RefreshCwIcon className="size-3" />
          {gt("Refresh")}
        </Button>
      </div>
      {snapshot && snapshot.accounts.length > 0 ? (
        <div className="mt-2.5 divide-y divide-border/50">
          {snapshot.accounts.map((account) => {
            const liveCooldowns = account.activeCooldowns.map((cd) => ({
              scope: cd.scope,
              remainingMs: Math.max(
                0,
                Math.min(
                  cd.remainingMs,
                  Number.isFinite(nowMs) ? Date.parse(cd.until) - nowMs : cd.remainingMs,
                ),
              ),
            }));
            const skipReasons = account.skipReasons ?? [];
            const fiveHour = account.fiveHourWindow ?? null;
            return (
              <div
                key={account.slotId}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">
                    {account.accountLabel}
                  </span>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                    {account.driverKind}
                  </span>
                  <span className={stateTone(account.state)}>{stateLabel(account.state)}</span>
                  {skipReasons.map((reason) => (
                    <span
                      key={reason}
                      className={`rounded px-1.5 py-0.5 text-2xs font-medium ${skipReasonTone(reason)}`}
                    >
                      {skipReasonLabel(reason)}
                    </span>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  {account.activeConcurrency !== undefined &&
                  account.maxConcurrency !== undefined ? (
                    <span className="font-mono tabular-nums">
                      {gt("{active}/{max} active", {
                        active: account.activeConcurrency,
                        max: account.maxConcurrency,
                      })}
                    </span>
                  ) : null}
                  {fiveHour !== null ? (
                    <span
                      className={`font-mono tabular-nums ${
                        fiveHour.remainingPercent <= 10 ? "text-warning" : ""
                      }`}
                    >
                      {gt("5h: {percent}%", { percent: fiveHour.remainingPercent })}
                    </span>
                  ) : null}
                  {liveCooldowns.length > 0 ? (
                    <span className="font-mono text-warning">
                      {liveCooldowns
                        .map((cd) => `${cd.scope}: ${formatCooldownDuration(cd.remainingMs)}`)
                        .join(" · ")}
                    </span>
                  ) : null}
                  <span className="tabular-nums">
                    {account.recentAssignments > 0
                      ? `${account.recentAssignments} (${account.recentAssignmentSharePct}%)`
                      : "0"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function ModelOrchestrationSettingsSection() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { target, connectedEnvironments } = useSettingsScope();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const singleEnvironmentScope = connectedEnvironments.length <= 1;
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);
  const mixedOrchestration = useScopedSettingsMixed(["modelOrchestration"]);
  const orchestration = settings.modelOrchestration;
  const anyEnabled = connectedEnvironments.some(
    (environment) => environment.serverConfig?.settings.modelOrchestration.enabled === true,
  );
  const enabledMixed =
    connectedEnvironments.length > 1 &&
    new Set(
      connectedEnvironments.map(
        (environment) => environment.serverConfig?.settings.modelOrchestration.enabled,
      ),
    ).size > 1;
  const autoAdaptMixed =
    connectedEnvironments.length > 1 &&
    new Set(
      connectedEnvironments.map(
        (environment) => environment.serverConfig?.settings.modelOrchestration.autoAdaptEffort,
      ),
    ).size > 1;

  const anchorFallback =
    settings.defaultModelSelection ??
    resolveProjectDefaultProviderModelSelection(providers, settings, target?.projectId ?? null);

  const updateOrchestration = (patch: ModelOrchestrationSettingsPatch) =>
    updateSettings({
      modelOrchestration: patch,
    });

  const primaryAnchor = orchestration.primaryOrchestrator ?? anchorFallback;
  const primaryEntry = primaryAnchor
    ? entries.find((entry) => entry.instanceId === primaryAnchor.instanceId)
    : undefined;
  const primaryModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    primaryAnchor?.instanceId,
    primaryAnchor?.model,
  );

  const sameModel = (a: ModelSelection, b: ModelSelection) =>
    a.instanceId === b.instanceId && a.model === b.model;

  const setPrimaryOrchestrator = (next: ModelSelection | null, toastTitle: string) => {
    const reason = next ? modelDisabledReason(next.instanceId, next.model) : null;
    if (reason) {
      toastManager.add({ type: "error", title: toastTitle, description: reason });
      return;
    }
    if (next === null) {
      updateOrchestration({ primaryOrchestrator: null, primaryOrchestratorFallbacks: [] });
      return;
    }
    const existingFallbacks = orchestration.primaryOrchestratorFallbacks ?? [];
    const nextFallbacks = existingFallbacks.filter((entry) => !sameModel(entry, next));
    updateOrchestration(
      nextFallbacks.length === existingFallbacks.length
        ? { primaryOrchestrator: next }
        : { primaryOrchestrator: next, primaryOrchestratorFallbacks: nextFallbacks },
    );
  };

  const primaryFallbacks = orchestration.primaryOrchestratorFallbacks ?? [];
  const updatePrimaryFallbacks = (nextFallbacks: ReadonlyArray<ModelSelection>) => {
    updateOrchestration({ primaryOrchestratorFallbacks: [...nextFallbacks] });
  };

  const validateFallbackModel = (candidate: ModelSelection): boolean => {
    const reason = modelDisabledReason(candidate.instanceId, candidate.model);
    if (!reason) return true;
    toastManager.add({
      type: "error",
      title: gt("Fallback model not saved"),
      description: reason,
    });
    return false;
  };

  const addPrimaryFallback = (instanceId: ModelSelection["instanceId"], model: string) => {
    const primary = orchestration.primaryOrchestrator;
    if (!primary || primaryFallbacks.length >= MAX_FALLBACK_MODELS) return;
    const nextSelection = pickModelSelection(null, instanceId, model);
    if (!validateFallbackModel(nextSelection)) return;
    if (
      sameModel(primary, nextSelection) ||
      primaryFallbacks.some((entry) => sameModel(entry, nextSelection))
    ) {
      return;
    }
    updatePrimaryFallbacks([...primaryFallbacks, nextSelection]);
  };

  const replacePrimaryFallback = (index: number, next: ModelSelection) => {
    const primary = orchestration.primaryOrchestrator;
    if (!primary || !validateFallbackModel(next)) return;
    if (
      sameModel(primary, next) ||
      primaryFallbacks.some((entry, idx) => idx !== index && sameModel(entry, next))
    ) {
      return;
    }
    updatePrimaryFallbacks(primaryFallbacks.map((entry, idx) => (idx === index ? next : entry)));
  };

  const removePrimaryFallback = (index: number) => {
    updatePrimaryFallbacks(primaryFallbacks.filter((_, idx) => idx !== index));
  };

  const setRolePrimary = (role: ModelOrchestrationTaskRole, next: ModelSelection | null) => {
    if (next !== null) {
      const reason = modelDisabledReason(next.instanceId, next.model);
      if (reason) {
        toastManager.add({
          type: "error",
          title: gt("Specialist model not saved"),
          description: reason,
        });
        return;
      }
    }
    if (next === null) {
      updateOrchestration({ roleBindingPatches: { [role]: null } });
      return;
    }
    const existing = orchestration.roleBindings[role];
    const nextFallbacks = (existing?.fallbacks ?? []).filter((entry) => !sameModel(entry, next));
    const binding: ModelOrchestrationRoleBinding =
      nextFallbacks.length > 0 ? { primary: next, fallbacks: nextFallbacks } : { primary: next };
    updateOrchestration({ roleBindingPatches: { [role]: binding } });
  };

  const updateRoleFallbacks = (
    role: ModelOrchestrationTaskRole,
    primary: ModelSelection,
    nextFallbacks: ReadonlyArray<ModelSelection>,
  ) => {
    const binding: ModelOrchestrationRoleBinding =
      nextFallbacks.length > 0 ? { primary, fallbacks: [...nextFallbacks] } : { primary };
    updateOrchestration({ roleBindingPatches: { [role]: binding } });
  };

  const addRoleFallback = (
    role: ModelOrchestrationTaskRole,
    primary: ModelSelection,
    fallbacks: ReadonlyArray<ModelSelection>,
    instanceId: ModelSelection["instanceId"],
    model: string,
  ) => {
    if (fallbacks.length >= MAX_FALLBACK_MODELS) return;
    const nextSelection = pickModelSelection(null, instanceId, model);
    if (!validateFallbackModel(nextSelection)) return;
    if (
      sameModel(primary, nextSelection) ||
      fallbacks.some((entry) => sameModel(entry, nextSelection))
    ) {
      return;
    }
    updateRoleFallbacks(role, primary, [...fallbacks, nextSelection]);
  };

  const replaceRoleFallback = (
    role: ModelOrchestrationTaskRole,
    primary: ModelSelection,
    fallbacks: ReadonlyArray<ModelSelection>,
    index: number,
    next: ModelSelection,
  ) => {
    if (!validateFallbackModel(next)) return;
    if (
      sameModel(primary, next) ||
      fallbacks.some((entry, idx) => idx !== index && sameModel(entry, next))
    ) {
      return;
    }
    updateRoleFallbacks(
      role,
      primary,
      fallbacks.map((entry, idx) => (idx === index ? next : entry)),
    );
  };

  const removeRoleFallback = (
    role: ModelOrchestrationTaskRole,
    primary: ModelSelection,
    fallbacks: ReadonlyArray<ModelSelection>,
    index: number,
  ) => {
    updateRoleFallbacks(
      role,
      primary,
      fallbacks.filter((_, idx) => idx !== index),
    );
  };

  const auditReviewers = orchestration.auditReviewers ?? [];
  const updateAuditReviewers = (nextReviewers: ReadonlyArray<ModelSelection>) => {
    updateOrchestration({ auditReviewers: [...nextReviewers] });
  };

  const validateAuditReviewer = (candidate: ModelSelection): boolean => {
    const reason = modelDisabledReason(candidate.instanceId, candidate.model);
    if (!reason) return true;
    toastManager.add({
      type: "error",
      title: gt("Audit reviewer not saved"),
      description: reason,
    });
    return false;
  };

  const addAuditReviewer = (instanceId: ModelSelection["instanceId"], model: string) => {
    const nextSelection = pickModelSelection(null, instanceId, model);
    if (!validateAuditReviewer(nextSelection)) return;
    if (
      auditReviewers.some(
        (existing) =>
          existing.instanceId === nextSelection.instanceId &&
          existing.model === nextSelection.model,
      )
    ) {
      return;
    }
    updateAuditReviewers([...auditReviewers, nextSelection]);
  };

  const replaceAuditReviewer = (index: number, next: ModelSelection) => {
    if (!validateAuditReviewer(next)) return;
    const duplicate = auditReviewers.some(
      (entry, idx) =>
        idx !== index && entry.instanceId === next.instanceId && entry.model === next.model,
    );
    if (duplicate) return;
    const nextList = auditReviewers.map((entry, idx) => (idx === index ? next : entry));
    updateAuditReviewers(nextList);
  };

  const removeAuditReviewer = (index: number) => {
    updateAuditReviewers(auditReviewers.filter((_, idx) => idx !== index));
  };

  return (
    <SettingsSection id="model-orchestration" title={gt("Model orchestration")}>
      <SettingsRow
        serverScoped
        settingKeys={["modelOrchestration"]}
        mixed={enabledMixed}
        {...setting("model-orchestration-enabled")}
        description={gt(
          "Route delegated MCP sub-tasks to specialist models by role, and use the primary orchestrator for new root threads.",
        )}
        control={
          <ScopedSwitch
            settingKeys={["modelOrchestration"]}
            mixed={enabledMixed}
            checked={enabledMixed ? false : orchestration.enabled}
            onCheckedChange={(checked) => updateOrchestration({ enabled: Boolean(checked) })}
            aria-label={gt("Role-based multi-model orchestration")}
          />
        }
      />

      <SettingsRow
        serverScoped
        settingKeys={["modelOrchestration"]}
        mixed={autoAdaptMixed}
        {...setting("model-orchestration-auto-adapt-effort")}
        description={gt(
          "Adapt Codex and Antigravity reasoning effort from 5-hour and weekly quota headroom and observed turn burn without overriding explicit effort choices.",
        )}
        control={
          <ScopedSwitch
            settingKeys={["modelOrchestration"]}
            mixed={autoAdaptMixed}
            checked={autoAdaptMixed ? false : orchestration.autoAdaptEffort}
            onCheckedChange={(checked) =>
              updateOrchestration({ autoAdaptEffort: Boolean(checked) })
            }
            aria-label={gt("Self-learning quota and effort pacing")}
          />
        }
      />

      {!singleEnvironmentScope && anyEnabled ? (
        <SettingsRow
          serverScoped
          settingKeys={["modelOrchestration"]}
          mixed={mixedOrchestration}
          id="model-orchestration-multi-environment"
          title={gt("Specialist model bindings")}
          description={gt(
            "Select a single environment to configure its primary orchestrator and role-based specialist models.",
          )}
        />
      ) : null}

      {singleEnvironmentScope && orchestration.enabled && !mixedOrchestration ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["modelOrchestration"]}
            id="model-orchestration-primary"
            title={gt("Primary orchestrator model")}
            description={gt(
              "Model used when starting top-level threads while multi-model orchestration is enabled.",
            )}
            resetAction={
              orchestration.primaryOrchestrator !== null ? (
                <SettingResetButton
                  ariaLabel={gt("Reset primary orchestrator model to default")}
                  onClick={() =>
                    setPrimaryOrchestrator(null, gt("Primary orchestrator model not reset"))
                  }
                />
              ) : null
            }
            control={
              primaryAnchor ? (
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                  <ProviderModelPicker
                    environmentId={representative?.environmentId ?? null}
                    activeInstanceId={primaryAnchor.instanceId}
                    model={primaryAnchor.model}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={primaryModelOptions}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt("Primary orchestrator model")}
                    {...(orchestration.primaryOrchestrator === null
                      ? { triggerLabel: gt("Default") }
                      : {})}
                    getModelDisabledReason={modelDisabledReason}
                    onInstanceModelChange={(instanceId, model) =>
                      setPrimaryOrchestrator(
                        pickModelSelection(orchestration.primaryOrchestrator, instanceId, model),
                        gt("Primary orchestrator model not saved"),
                      )
                    }
                  />
                  {orchestration.primaryOrchestrator !== null && primaryEntry ? (
                    <TraitsPicker
                      provider={primaryEntry.driverKind}
                      models={primaryEntry.models}
                      model={primaryAnchor.model}
                      modelOptions={primaryAnchor.options ?? []}
                      allowPromptInjectedEffort={false}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onModelOptionsChange={(options) =>
                        setPrimaryOrchestrator(
                          createModelSelection(
                            primaryAnchor.instanceId,
                            primaryAnchor.model,
                            options,
                          ),
                          gt("Primary orchestrator model not saved"),
                        )
                      }
                    />
                  ) : null}
                </div>
              ) : (
                <span className="text-sm text-muted-foreground">{gt("No models available")}</span>
              )
            }
          />

          {orchestration.primaryOrchestrator !== null && primaryAnchor ? (
            <SettingsRow
              serverScoped
              settingKeys={["modelOrchestration"]}
              id="model-orchestration-primary-fallbacks"
              title={gt("Fallback models")}
              description={gt(
                "Tried in order when the primary model is unavailable or out of quota.",
              )}
              resetAction={
                primaryFallbacks.length > 0 ? (
                  <SettingResetButton
                    ariaLabel={gt("Reset fallback models")}
                    onClick={() => updatePrimaryFallbacks([])}
                  />
                ) : null
              }
              control={
                <div className="flex min-w-0 flex-col items-end gap-2">
                  {primaryFallbacks.map((fallback, index) => {
                    const fallbackEntry = entries.find(
                      (entry) => entry.instanceId === fallback.instanceId,
                    );
                    const fallbackModelOptions = getCustomModelOptionsByInstance(
                      settings,
                      providers,
                      fallback.instanceId,
                      fallback.model,
                    );
                    return (
                      <div
                        key={`${fallback.instanceId}:${fallback.model}`}
                        className="flex min-w-0 flex-wrap items-center justify-end gap-1.5"
                      >
                        <ProviderModelPicker
                          environmentId={representative?.environmentId ?? null}
                          activeInstanceId={fallback.instanceId}
                          model={fallback.model}
                          lockedProvider={null}
                          instanceEntries={entries}
                          modelOptionsByInstance={fallbackModelOptions}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          triggerAriaLabel={gt("Primary fallback model {index}", {
                            index: index + 1,
                          })}
                          getModelDisabledReason={modelDisabledReason}
                          onInstanceModelChange={(instanceId, model) =>
                            replacePrimaryFallback(
                              index,
                              pickModelSelection(fallback, instanceId, model),
                            )
                          }
                        />
                        {fallbackEntry ? (
                          <TraitsPicker
                            provider={fallbackEntry.driverKind}
                            models={fallbackEntry.models}
                            model={fallback.model}
                            modelOptions={fallback.options ?? []}
                            allowPromptInjectedEffort={false}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            onModelOptionsChange={(options) =>
                              replacePrimaryFallback(
                                index,
                                createModelSelection(fallback.instanceId, fallback.model, options),
                              )
                            }
                          />
                        ) : null}
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt("Remove primary fallback model")}
                          onClick={() => removePrimaryFallback(index)}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </div>
                    );
                  })}
                  {primaryFallbacks.length < MAX_FALLBACK_MODELS ? (
                    <ProviderModelPicker
                      environmentId={representative?.environmentId ?? null}
                      activeInstanceId={primaryAnchor.instanceId}
                      model={primaryAnchor.model}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={primaryModelOptions}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      triggerAriaLabel={gt("Add primary fallback model")}
                      triggerLabel={gt("Add fallback")}
                      getModelDisabledReason={modelDisabledReason}
                      onInstanceModelChange={addPrimaryFallback}
                    />
                  ) : null}
                </div>
              }
            />
          ) : null}

          {ORCHESTRATION_ROLES.map((descriptor) => {
            const bound = orchestration.roleBindings[descriptor.role]?.primary ?? null;
            const roleFallbacks = orchestration.roleBindings[descriptor.role]?.fallbacks ?? [];
            const roleAnchor = bound ?? primaryAnchor;
            const roleEntry = roleAnchor
              ? entries.find((entry) => entry.instanceId === roleAnchor.instanceId)
              : undefined;
            const roleModelOptions = getCustomModelOptionsByInstance(
              settings,
              providers,
              roleAnchor?.instanceId,
              roleAnchor?.model,
            );
            const titleText = m(descriptor.title);
            return (
              <SettingsRow
                key={descriptor.role}
                serverScoped
                settingKeys={["modelOrchestration"]}
                id={`model-orchestration-role-${descriptor.role}`}
                title={titleText}
                description={m(descriptor.description)}
                resetAction={
                  bound !== null ? (
                    <SettingResetButton
                      ariaLabel={gt("Reset {role} to inherit", { role: titleText })}
                      onClick={() => setRolePrimary(descriptor.role, null)}
                    />
                  ) : null
                }
                control={
                  roleAnchor ? (
                    <div className="flex min-w-0 flex-col items-end gap-2">
                      <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                        <ProviderModelPicker
                          environmentId={representative?.environmentId ?? null}
                          activeInstanceId={roleAnchor.instanceId}
                          model={roleAnchor.model}
                          lockedProvider={null}
                          instanceEntries={entries}
                          modelOptionsByInstance={roleModelOptions}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          triggerAriaLabel={titleText}
                          {...(bound === null
                            ? {
                                triggerLabel: gt("Inherit", {
                                  $context: "use the inherited value",
                                }),
                              }
                            : {})}
                          getModelDisabledReason={modelDisabledReason}
                          onInstanceModelChange={(instanceId, model) =>
                            setRolePrimary(
                              descriptor.role,
                              pickModelSelection(bound, instanceId, model),
                            )
                          }
                        />
                        {bound !== null && roleEntry ? (
                          <TraitsPicker
                            provider={roleEntry.driverKind}
                            models={roleEntry.models}
                            model={roleAnchor.model}
                            modelOptions={roleAnchor.options ?? []}
                            allowPromptInjectedEffort={false}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            onModelOptionsChange={(options) =>
                              setRolePrimary(
                                descriptor.role,
                                createModelSelection(
                                  roleAnchor.instanceId,
                                  roleAnchor.model,
                                  options,
                                ),
                              )
                            }
                          />
                        ) : null}
                      </div>
                      {bound !== null ? (
                        <div className="flex min-w-0 flex-col items-end gap-1.5">
                          {roleFallbacks.map((fallback, index) => {
                            const fallbackEntry = entries.find(
                              (entry) => entry.instanceId === fallback.instanceId,
                            );
                            const fallbackModelOptions = getCustomModelOptionsByInstance(
                              settings,
                              providers,
                              fallback.instanceId,
                              fallback.model,
                            );
                            return (
                              <div
                                key={`${fallback.instanceId}:${fallback.model}`}
                                className="flex min-w-0 flex-wrap items-center justify-end gap-1.5"
                              >
                                <span className="text-xs text-muted-foreground">
                                  {gt("Fallback {index}", { index: index + 1 })}
                                </span>
                                <ProviderModelPicker
                                  environmentId={representative?.environmentId ?? null}
                                  activeInstanceId={fallback.instanceId}
                                  model={fallback.model}
                                  lockedProvider={null}
                                  instanceEntries={entries}
                                  modelOptionsByInstance={fallbackModelOptions}
                                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                                  triggerAriaLabel={gt("Fallback model {index} for {role}", {
                                    index: index + 1,
                                    role: descriptor.role,
                                  })}
                                  getModelDisabledReason={modelDisabledReason}
                                  onInstanceModelChange={(instanceId, model) =>
                                    replaceRoleFallback(
                                      descriptor.role,
                                      bound,
                                      roleFallbacks,
                                      index,
                                      pickModelSelection(fallback, instanceId, model),
                                    )
                                  }
                                />
                                {fallbackEntry ? (
                                  <TraitsPicker
                                    provider={fallbackEntry.driverKind}
                                    models={fallbackEntry.models}
                                    model={fallback.model}
                                    modelOptions={fallback.options ?? []}
                                    allowPromptInjectedEffort={false}
                                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                                    onModelOptionsChange={(options) =>
                                      replaceRoleFallback(
                                        descriptor.role,
                                        bound,
                                        roleFallbacks,
                                        index,
                                        createModelSelection(
                                          fallback.instanceId,
                                          fallback.model,
                                          options,
                                        ),
                                      )
                                    }
                                  />
                                ) : null}
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={gt("Remove fallback model for {role}", {
                                    role: descriptor.role,
                                  })}
                                  onClick={() =>
                                    removeRoleFallback(descriptor.role, bound, roleFallbacks, index)
                                  }
                                >
                                  <XIcon className="size-3.5" />
                                </Button>
                              </div>
                            );
                          })}
                          {roleFallbacks.length < MAX_FALLBACK_MODELS ? (
                            <ProviderModelPicker
                              environmentId={representative?.environmentId ?? null}
                              activeInstanceId={bound.instanceId}
                              model={bound.model}
                              lockedProvider={null}
                              instanceEntries={entries}
                              modelOptionsByInstance={roleModelOptions}
                              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                              triggerAriaLabel={gt("Add fallback model for {role}", {
                                role: descriptor.role,
                              })}
                              triggerLabel={gt("Add fallback")}
                              getModelDisabledReason={modelDisabledReason}
                              onInstanceModelChange={(instanceId, model) =>
                                addRoleFallback(
                                  descriptor.role,
                                  bound,
                                  roleFallbacks,
                                  instanceId,
                                  model,
                                )
                              }
                            />
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <span className="text-sm text-muted-foreground">
                      {gt("No models available")}
                    </span>
                  )
                }
              />
            );
          })}
        </>
      ) : null}

      {singleEnvironmentScope && !mixedOrchestration ? (
        <SettingsRow
          serverScoped
          settingKeys={["modelOrchestration"]}
          {...setting("model-orchestration-audit-reviewers")}
          description={gt(
            "Models launched in parallel by /audit and the diff audit button. Leave empty to auto-discover other ready providers.",
          )}
          resetAction={
            auditReviewers.length > 0 ? (
              <SettingResetButton
                ariaLabel={gt("Reset cross-model audit reviewers to automatic")}
                onClick={() => updateAuditReviewers([])}
              />
            ) : null
          }
          control={
            auditReviewers.length > 0 || primaryAnchor ? (
              <div className="flex min-w-0 flex-col items-end gap-2">
                {auditReviewers.map((reviewer, index) => {
                  const reviewerEntry = entries.find(
                    (entry) => entry.instanceId === reviewer.instanceId,
                  );
                  const reviewerModelOptions = getCustomModelOptionsByInstance(
                    settings,
                    providers,
                    reviewer.instanceId,
                    reviewer.model,
                  );
                  return (
                    <div
                      key={`${reviewer.instanceId}:${reviewer.model}`}
                      className="flex min-w-0 flex-wrap items-center justify-end gap-1.5"
                    >
                      <ProviderModelPicker
                        environmentId={representative?.environmentId ?? null}
                        activeInstanceId={reviewer.instanceId}
                        model={reviewer.model}
                        lockedProvider={null}
                        instanceEntries={entries}
                        modelOptionsByInstance={reviewerModelOptions}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        triggerAriaLabel={gt("Cross-model audit reviewer {index}", {
                          index: index + 1,
                        })}
                        getModelDisabledReason={modelDisabledReason}
                        onInstanceModelChange={(instanceId, model) =>
                          replaceAuditReviewer(
                            index,
                            pickModelSelection(reviewer, instanceId, model),
                          )
                        }
                      />
                      {reviewerEntry ? (
                        <TraitsPicker
                          provider={reviewerEntry.driverKind}
                          models={reviewerEntry.models}
                          model={reviewer.model}
                          modelOptions={reviewer.options ?? []}
                          allowPromptInjectedEffort={false}
                          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                          onModelOptionsChange={(options) =>
                            replaceAuditReviewer(
                              index,
                              createModelSelection(reviewer.instanceId, reviewer.model, options),
                            )
                          }
                        />
                      ) : null}
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt("Remove audit reviewer")}
                        onClick={() => removeAuditReviewer(index)}
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    </div>
                  );
                })}
                {primaryAnchor && auditReviewers.length < 4 ? (
                  <ProviderModelPicker
                    environmentId={representative?.environmentId ?? null}
                    activeInstanceId={primaryAnchor.instanceId}
                    model={primaryAnchor.model}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={primaryModelOptions}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt("Add cross-model audit reviewer")}
                    triggerLabel={
                      auditReviewers.length === 0 ? gt("Auto · Add reviewer") : gt("Add reviewer")
                    }
                    getModelDisabledReason={modelDisabledReason}
                    onInstanceModelChange={addAuditReviewer}
                  />
                ) : null}
              </div>
            ) : (
              <span className="text-sm text-muted-foreground">{gt("No models available")}</span>
            )
          }
        />
      ) : null}
      {singleEnvironmentScope && representative ? (
        <QuotaRoutingObservabilityCard environmentId={representative.environmentId} />
      ) : null}
    </SettingsSection>
  );
}
