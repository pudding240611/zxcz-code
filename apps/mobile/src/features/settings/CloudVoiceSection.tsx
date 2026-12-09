import { T, useGT, useMessages } from "gt-react-native";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import { setCloudSpeechKey } from "@t3tools/client-runtime/voice-input";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechProvider,
  CloudSpeechApiKey,
  CloudSpeechModelId,
  CustomCloudSpeechEndpointUrl,
  CustomCloudSpeechModel,
  isSecretReference,
  type CloudSpeechModel,
  type SecretProviderId,
  type SettingsSecretValue,
  type VoiceTranscriptionDestination,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { type ReactNode, useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { Sheet } from "../../components/ui/Sheet";
import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import {
  chooseVoiceDestination,
  pendingCloudVoiceChoice,
  cloudVoiceConnectionAtom,
  cloudVoiceKeysAtom,
  cloudVoiceModelsAtom,
  runSpeech,
} from "../voice-input/voiceDestination";

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
type Props = { environment: EnvironmentPresentation; active: CloudDestination | null };
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const isCustomEndpointUrl = Schema.is(CustomCloudSpeechEndpointUrl);
const isCustomModel = Schema.is(CustomCloudSpeechModel);
const MODEL_ROWS = 6;

const CUSTOM_STT_PRESETS = [
  {
    id: "groq",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Proper-noun provider preset name.
    label: "Groq Whisper Turbo",
    endpointUrl: "https://api.groq.com/openai/v1/audio/transcriptions",
    model: "whisper-large-v3-turbo",
  },
  {
    id: "siliconflow",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Proper-noun provider preset name.
    label: "SiliconFlow SenseVoice",
    endpointUrl: "https://api.siliconflow.cn/v1/audio/transcriptions",
    model: "FunAudioLLM/SenseVoiceSmall",
  },
] as const;

/** The cloud method row for one environment; opens the provider sheet. */
export function CloudVoiceChoice({
  environment,
  active,
  open,
  onOpenChange,
}: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const gt = useGT();
  const usable = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  const customModelLabel = environment.serverConfig?.settings.customCloudSpeech?.model;
  return (
    <>
      <ListChoiceRow
        label={gt("Cloud provider")}
        description={
          active
            ? `${CLOUD_SPEECH_LABELS[active.provider]}${
                active.provider === "openrouter"
                  ? ` · ${active.model}`
                  : active.provider === "custom" && customModelLabel
                    ? ` · ${customModelLabel}`
                    : ""
              }`
            : usable
              ? gt("Use your own API key")
              : gt("Not connected")
        }
        selected={active !== null}
        disabled={!usable}
        separated
        onPress={() => onOpenChange(true)}
      />
      {open && (
        <CloudChoices
          environment={environment}
          active={active}
          onClose={() => onOpenChange(false)}
        />
      )}
    </>
  );
}

function ModelPicker({
  models,
  value,
  current,
  disabled,
  onChange,
}: {
  models: ReadonlyArray<CloudSpeechModel>;
  value: string;
  /** The grant's model, flagged when the catalog no longer lists it. */
  current: string | undefined;
  disabled: boolean;
  onChange: (model: CloudSpeechModelId) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const needle = query.trim().toLowerCase();
  const selected = models.find((model) => model.id === value);
  const matches = models.filter((model) =>
    `${model.name} ${model.id}`.toLowerCase().includes(needle),
  );
  const shown = showAll ? matches : matches.slice(0, MODEL_ROWS);
  const delisted = current !== undefined && !models.some((model) => model.id === current);
  return (
    <ListSection
      title={gt("Model")}
      footer={
        delisted
          ? gt(
              "{provider} no longer lists {model}. Dictation stays off until you choose another model.",
              { provider: "OpenRouter", model: current },
            )
          : undefined
      }
    >
      <View className="px-4 py-3">
        <TextInput
          accessibilityLabel={gt("Search {provider} models", { provider: "OpenRouter" })}
          placeholder={gt("Search transcription models")}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          value={query}
          onChangeText={setQuery}
          className="rounded-lg bg-background px-3 py-2 text-foreground"
        />
      </View>
      {selected && !shown.some((model) => model.id === selected.id) ? (
        <ListChoiceRow
          label={selected.name}
          description={selected.id}
          selected
          separated
          disabled={disabled}
          onPress={() => {}}
        />
      ) : null}
      {shown.map((model) => (
        <ListChoiceRow
          key={model.id}
          label={model.name}
          description={model.id}
          selected={model.id === value}
          separated
          disabled={disabled}
          onPress={() => onChange(model.id)}
        />
      ))}
      {matches.length === 0 ? (
        <Separated>
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>No transcription model matches.</T>
          </Text>
        </Separated>
      ) : matches.length > shown.length ? (
        <Separated>
          <ListActionRow
            label={gt(
              "{count, plural, one {Show all {count} models} other {Show all {count} models}}",
              { count: matches.length },
            )}
            onPress={() => setShowAll(true)}
          />
        </Separated>
      ) : null}
    </ListSection>
  );
}

/** A hairline above a row that has no `separated` prop of its own. */
function Separated({ children }: { children: ReactNode }) {
  return <View className="border-t border-border-subtle">{children}</View>;
}

function CloudChoices({ environment, active, onClose }: Props & { onClose: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const id = environment.environmentId;
  const connection = useAtomValue(cloudVoiceConnectionAtom(id));
  const keys = useAtomValue(cloudVoiceKeysAtom(id));
  const reload = useAtomRefresh(cloudVoiceKeysAtom(id));
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canUseReferences = useEnvironmentScope(id, AuthProvidersManageScope);
  const canManageCustom = canManage && canUseReferences;
  const [editing, setEditing] = useState<{
    provider: CloudSpeechProvider;
    enable: boolean;
  } | null>(null);
  const catalogAtom = cloudVoiceModelsAtom(editing?.provider === "openrouter" ? id : null);
  const models = useAtomValue(catalogAtom);
  const reloadModels = useAtomRefresh(catalogAtom);
  const [draft, setDraft] = useState("");
  const [model, setModel] = useState("");
  const [customEndpointUrl, setCustomEndpointUrl] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const sources =
    canUseReferences &&
    hasFeatureFlag(environment.serverConfig, "secretProviders") &&
    environment.serverConfig?.secretReferences
      ? configuredSecretSources(environment.serverConfig.settings.secretProviders, messages)
      : [];
  const source = sources.find((candidate) => candidate.id === sourceId);
  const credential =
    sourceId !== null
      ? source && secretRequestReference(source, draft)
      : isApiKey(draft.trim())
        ? draft.trim()
        : undefined;
  const [saving, setSaving] = useState(false);
  const activeModel = active?.provider === "openrouter" ? active.model : undefined;
  const enable = (commit: () => void) => {
    try {
      commit();
    } catch {
      Dialog.alert(
        gt("Could not enable cloud dictation"),
        gt("Check device storage and choose the provider again."),
      );
    }
  };
  const edit = (provider: CloudSpeechProvider, enable: boolean) => {
    const stored = environment.serverConfig?.settings.cloudSpeechCredentials?.[provider];
    const ref =
      isSecretReference(stored) && sources.some((candidate) => candidate.id === stored.provider)
        ? stored
        : null;
    const savedCustom =
      (AsyncResult.isSuccess(keys) ? keys.value?.customConfig : undefined) ??
      environment.serverConfig?.settings.customCloudSpeech ??
      null;
    setSourceId(ref?.provider ?? null);
    setDraft(ref?.reference ?? "");
    setModel(provider === "openrouter" ? (activeModel ?? "") : "");
    setCustomEndpointUrl(provider === "custom" ? (savedCustom?.endpointUrl ?? "") : "");
    setCustomModel(provider === "custom" ? (savedCustom?.model ?? "") : "");
    setEditing({ provider, enable });
  };
  const reset = () => {
    setDraft("");
    setModel("");
    setCustomEndpointUrl("");
    setCustomModel("");
    setEditing(null);
  };
  const changeKey = async (
    provider: CloudSpeechProvider,
    value: SettingsSecretValue | null | undefined,
    chosen?: CloudSpeechModelId,
    customPayload?: { readonly endpointUrl: string; readonly model: string },
  ) => {
    if (!connection || !(provider === "custom" ? canManageCustom : canManage) || saving) return;
    const customEndpoint = customPayload?.endpointUrl;
    const commit =
      value !== null &&
      (editing?.enable ||
        (chosen !== undefined && chosen !== activeModel) ||
        (provider === "custom" && customEndpoint !== undefined))
        ? pendingCloudVoiceChoice(id, provider, chosen, customEndpoint)
        : null;
    setSaving(true);
    try {
      await runSpeech(setCloudSpeechKey(connection, provider, value, customPayload));
    } catch {
      setSaving(false);
      Dialog.alert(
        gt("Could not update the API key"),
        gt("Check the environment connection and your settings permissions."),
      );
      return;
    }
    setSaving(false);
    if (commit) enable(commit);
    reload();
    onClose();
  };
  const catalog = AsyncResult.isSuccess(models) ? (models.value?.models ?? null) : null;
  const content = (() => {
    if (!AsyncResult.isSuccess(keys) || !keys.value || !connection)
      return (
        <ListSection>
          <ListActionRow
            label={
              !connection
                ? gt("Environment not connected")
                : keys._tag === "Failure"
                  ? gt("Could not load keys · Retry")
                  : gt("Checking API keys…")
            }
            disabled={!connection || keys._tag !== "Failure"}
            onPress={reload}
          />
        </ListSection>
      );
    const saved = keys.value;
    if (!editing)
      return (
        <ListSection
          footer={gt("Audio is sent through {environment} using its API key.", {
            environment: environment.label,
          })}
        >
          {CloudSpeechProvider.literals.map((provider, index) => {
            const label = CLOUD_SPEECH_LABELS[provider];
            const routed = provider === "openrouter";
            const custom = provider === "custom";
            const key = saved[provider];
            const savedCustom =
              saved.customConfig ?? environment.serverConfig?.settings.customCloudSpeech ?? null;
            const customConfigured = Boolean(key && savedCustom);
            const isActive = active?.provider === provider;
            return (
              <ListChoiceRow
                key={provider}
                label={label}
                leading={
                  custom ? (
                    <SymbolView
                      name="server.rack"
                      size={20}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                      weight="regular"
                    />
                  ) : (
                    <ProviderIcon
                      provider={
                        provider === "openai" ? "codex" : provider === "xai" ? "grok" : provider
                      }
                      size={20}
                    />
                  )
                }
                selected={isActive}
                separated={index > 0}
                disabled={
                  key === undefined ||
                  (!(custom ? customConfigured : key) && !(custom ? canManageCustom : canManage)) ||
                  saving
                }
                description={
                  key === undefined
                    ? gt("Update the environment to use this provider")
                    : isActive && routed
                      ? canManage
                        ? gt("{model} · Tap to change model or key", { model: activeModel })
                        : gt("{model} · Tap to change model", { model: activeModel })
                      : custom && savedCustom
                        ? isActive && canManageCustom
                          ? gt("{model} · Tap to change endpoint or key", {
                              model: savedCustom.model,
                            })
                          : key
                            ? gt("{model} · API key saved", { model: savedCustom.model })
                            : canManageCustom
                              ? gt("Add an API key to use this provider")
                              : gt("Ask an environment administrator to add an API key")
                        : isActive && key && canManage
                          ? gt("Tap to manage key")
                          : key
                            ? routed
                              ? gt("API key saved · choose a model to use it")
                              : custom
                                ? gt("Add an endpoint URL and model to use it")
                                : gt("API key saved")
                            : (custom ? canManageCustom : canManage)
                              ? custom
                                ? gt("Configure endpoint URL, model, and API key")
                                : gt("Add an API key to use this provider")
                              : gt("Ask an environment administrator to add an API key")
                }
                onPress={() => {
                  if (routed) return edit(provider, !isActive);
                  if (custom) {
                    if (!customConfigured) return edit(provider, true);
                    const consentedEndpoint =
                      active?.provider === "custom" ? active.endpointUrl : undefined;
                    if (isActive && consentedEndpoint === savedCustom?.endpointUrl) {
                      if (canManageCustom) edit(provider, false);
                      return;
                    }
                    Dialog.confirm({
                      title: gt("Use {provider} for dictation?", { provider: label }),
                      message: gt("{disclosure} Select This device to stop sharing.", {
                        disclosure: cloudSpeechDisclosure(provider, environment.label, messages),
                      }),
                      confirmText: gt("Use {provider}", { provider: label }),
                      onConfirm: () =>
                        enable(
                          pendingCloudVoiceChoice(
                            id,
                            provider,
                            undefined,
                            savedCustom!.endpointUrl,
                          ),
                        ),
                    });
                    return;
                  }
                  if (!key) return edit(provider, true);
                  if (isActive) {
                    if (canManage) edit(provider, false);
                    return;
                  }
                  Dialog.confirm({
                    title: gt("Use {provider} for dictation?", { provider: label }),
                    message: gt("{disclosure} Select This device to stop sharing.", {
                      disclosure: cloudSpeechDisclosure(provider, environment.label, messages),
                    }),
                    confirmText: gt("Use {provider}", { provider: label }),
                    onConfirm: () => enable(pendingCloudVoiceChoice(id, provider)),
                  });
                }}
              />
            );
          })}
        </ListSection>
      );

    const provider = editing.provider;
    const label = CLOUD_SPEECH_LABELS[provider];
    const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
    const routed = provider === "openrouter";
    const custom = provider === "custom";
    const disclosure = cloudSpeechDisclosure(provider, environment.label, messages);
    const key = saved[provider];
    const savedCustom =
      saved.customConfig ?? environment.serverConfig?.settings.customCloudSpeech ?? null;
    const isActive = active?.provider === provider;
    const modelChosen = isModelId(model) && (catalog?.some((entry) => entry.id === model) ?? false);
    const modelChanged = model !== (activeModel ?? "");
    const original = environment.serverConfig?.settings.cloudSpeechCredentials?.[provider];
    const keyChanged =
      credential !== undefined &&
      !(
        isSecretReference(credential) &&
        isSecretReference(original) &&
        original.provider === credential.provider &&
        original.reference === credential.reference
      );
    const trimmedCustomEndpoint = customEndpointUrl.trim();
    const trimmedCustomModel = customModel.trim();
    const customValid =
      isCustomEndpointUrl(trimmedCustomEndpoint) && isCustomModel(trimmedCustomModel);
    const endpointChanged = trimmedCustomEndpoint !== (savedCustom?.endpointUrl ?? "");
    const customChanged = endpointChanged || trimmedCustomModel !== (savedCustom?.model ?? "");
    const customGrantMatches =
      active?.provider === "custom" && active.endpointUrl === trimmedCustomEndpoint;
    const customKeyReady = endpointChanged
      ? credential !== undefined
      : draft.trim()
        ? credential !== undefined
        : Boolean(key);
    const customReady =
      canManageCustom &&
      customValid &&
      customKeyReady &&
      (!isActive || !customGrantMatches || customChanged || keyChanged);
    const routedReady =
      modelChosen &&
      (draft.trim() ? credential !== undefined : Boolean(key)) &&
      (!isActive || modelChanged || keyChanged);
    const saveRouted = () => {
      if (!routedReady || !isModelId(model)) return;
      const grantChanges = !isActive || modelChanged;
      if (credential !== undefined && keyChanged)
        return void changeKey(provider, credential, model);
      // Model-only changes never write to the environment.
      if (grantChanges) enable(() => chooseVoiceDestination(id, provider, model));
      onClose();
    };
    const saveCustom = () => {
      if (!customReady) return;
      const nextConfig = {
        endpointUrl: trimmedCustomEndpoint,
        model: trimmedCustomModel,
      };
      if (customChanged || keyChanged) {
        return void changeKey(provider, keyChanged ? credential : undefined, undefined, nextConfig);
      }
      if (!isActive || !customGrantMatches)
        enable(() => chooseVoiceDestination(id, provider, undefined, trimmedCustomEndpoint));
      onClose();
    };
    const submit = () => {
      if (routed) saveRouted();
      else if (custom) saveCustom();
      else if (credential) void changeKey(provider, credential);
    };
    const keyFooter =
      draft && !credential
        ? (source?.invalidReferenceMessage ?? gt("Enter a valid API key."))
        : routed || custom
          ? key && !credential
            ? gt("Uses the API key saved on this environment.")
            : gt("Anyone with dictation access to {environment} can bill this key.", {
                environment: environment.label,
              })
          : editing.enable
            ? gt("Anyone with dictation access to {environment} can bill this key.", {
                environment: environment.label,
              })
            : gt(
                "Updates the {company} key on {environment}. Your dictation destination stays the same.",
                { company, environment: environment.label },
              );
    return (
      <>
        <Text className="px-2 text-sm text-foreground-muted">{disclosure}</Text>
        {custom && canManageCustom ? (
          <ListSection
            title={gt("Endpoint & Model")}
            footer={gt("OpenAI-compatible transcription URL or /v1 base URL.")}
          >
            <View className="gap-3 px-4 py-3">
              <View className="flex-row flex-wrap gap-2">
                {CUSTOM_STT_PRESETS.map((preset) => (
                  <Chip
                    key={preset.id}
                    label={preset.label}
                    size="small"
                    selected={
                      trimmedCustomEndpoint === preset.endpointUrl &&
                      trimmedCustomModel === preset.model
                    }
                    disabled={saving}
                    onPress={() => {
                      setCustomEndpointUrl(preset.endpointUrl);
                      setCustomModel(preset.model);
                    }}
                  />
                ))}
              </View>
              <TextInput
                accessibilityLabel={gt("Endpoint URL")}
                placeholder="https://api.groq.com/openai/v1/audio/transcriptions"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                keyboardType="url"
                editable={!saving}
                value={customEndpointUrl}
                onChangeText={setCustomEndpointUrl}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
              <TextInput
                accessibilityLabel={gt("Model")}
                placeholder="whisper-large-v3-turbo"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                editable={!saving}
                value={customModel}
                onChangeText={setCustomModel}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
            </View>
          </ListSection>
        ) : null}
        {routed ? (
          catalog ? (
            <ModelPicker
              models={catalog}
              value={model}
              current={activeModel}
              disabled={saving}
              onChange={setModel}
            />
          ) : (
            <ListSection title={gt("Model")}>
              <ListActionRow
                label={
                  AsyncResult.isFailure(models)
                    ? gt("Could not load models · Retry")
                    : gt("Loading transcription models…")
                }
                disabled={!AsyncResult.isFailure(models)}
                onPress={reloadModels}
              />
            </ListSection>
          )
        ) : null}
        {canManage ? (
          <ListSection title={gt("API key")} footer={keyFooter}>
            <View className="gap-3 px-4 py-3">
              {sources.length > 0 && (
                <View className="flex-row flex-wrap gap-2">
                  <Chip
                    label={gt("Value", { $context: "enter the secret value directly" })}
                    size="small"
                    selected={sourceId === null}
                    disabled={saving}
                    onPress={() => {
                      setDraft("");
                      setSourceId(null);
                    }}
                  />
                  {sources.map((candidate) => (
                    <Chip
                      key={candidate.id}
                      label={candidate.label}
                      size="small"
                      selected={sourceId === candidate.id}
                      disabled={saving}
                      onPress={() => {
                        setDraft("");
                        setSourceId(candidate.id);
                      }}
                    />
                  ))}
                </View>
              )}
              <TextInput
                key={sourceId ?? "literal"}
                accessibilityLabel={
                  sourceId
                    ? gt("{provider} API key reference", { provider: label })
                    : gt("{provider} API key", { provider: label })
                }
                placeholder={
                  source?.referencePlaceholder ??
                  (key ? gt("Saved key · enter a new one to replace") : gt("API key"))
                }
                secureTextEntry={sourceId === null}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                importantForAutofill="no"
                maxLength={4096}
                editable={!saving}
                returnKeyType="done"
                onSubmitEditing={submit}
                value={draft}
                onChangeText={setDraft}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
            </View>
          </ListSection>
        ) : null}
        {canManage || routed ? (
          <ListSection>
            {routed && !key && !canManage ? (
              <ListActionRow
                label={gt("Ask an administrator to add an {provider} key", {
                  provider: "OpenRouter",
                })}
                disabled
                onPress={() => {}}
              />
            ) : (
              <ListActionRow
                label={
                  routed || custom
                    ? isActive
                      ? gt("Save")
                      : gt("Save and enable")
                    : editing.enable
                      ? gt("Save and enable")
                      : gt("Save key")
                }
                loading={saving}
                disabled={routed ? !routedReady : custom ? !customReady : !credential}
                onPress={submit}
              />
            )}
            {key && canManage ? (
              <Separated>
                <ListActionRow
                  tone="danger"
                  label={gt("Remove key from environment")}
                  disabled={saving}
                  onPress={() =>
                    Dialog.confirm({
                      title: gt("Remove the {provider} key from {environment}?", {
                        provider: label,
                        environment: environment.label,
                      }),
                      message: gt("Everyone using it for dictation will lose access."),
                      confirmText: gt("Remove key"),
                      destructive: true,
                      onConfirm: () => void changeKey(provider, null),
                    })
                  }
                />
              </Separated>
            ) : null}
          </ListSection>
        ) : null}
        <ListSection>
          <ListActionRow label={gt("Back to providers")} disabled={saving} onPress={reset} />
        </ListSection>
      </>
    );
  })();
  return (
    <Sheet
      title={editing ? CLOUD_SPEECH_LABELS[editing.provider] : gt("Cloud providers")}
      onClose={onClose}
      dismissDisabled={saving}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        {content}
      </ScrollView>
    </Sheet>
  );
}
