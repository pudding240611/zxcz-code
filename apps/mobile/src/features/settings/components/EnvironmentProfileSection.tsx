import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  AuthAccessReadScope,
  DEFAULT_ENVIRONMENT_PROFILE_SETTINGS,
  isValidNonSecretMcpUrl,
  RoamingEntrySlug,
  type EnvironmentId,
  type EnvironmentProfileId,
  type ProfileRoamingPushResult,
  type RoamingMcpTemplate,
  type RoamingSkill,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { peerLinkEnvironment } from "../../../state/peerLinks";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

const commandOptions = { reportFailure: false, reportDefect: false } as const;
const isEntrySlug = Schema.is(RoamingEntrySlug);

export function EnvironmentProfileSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const current = config?.settings?.environmentProfile ?? DEFAULT_ENVIRONMENT_PROFILE_SETTINGS;
  const supportsRoaming = config?.environment.capabilities.profileRoaming === true;
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const canSaveRoaming = useAtomValue(
    peerLinkEnvironment.saveProfileRoaming.permissionAtom(environmentId),
  );
  const canClearRoaming = useAtomValue(
    peerLinkEnvironment.clearProfileRoaming.permissionAtom(environmentId),
  );
  const canPushRoaming = useAtomValue(
    peerLinkEnvironment.pushProfileRoaming.permissionAtom(environmentId),
  );
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const offersLinks = canReadAccess && offersLinkedEnvironments(config);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, commandOptions);
  const saveRoaming = useAtomCommand(peerLinkEnvironment.saveProfileRoaming, commandOptions);
  const clearRoaming = useAtomCommand(peerLinkEnvironment.clearProfileRoaming, commandOptions);
  const pushRoaming = useAtomCommand(peerLinkEnvironment.pushProfileRoaming, commandOptions);

  const roamingQuery = useEnvironmentQuery(
    supportsRoaming
      ? peerLinkEnvironment.profileRoamingState({
          environmentId,
          input: { profile: current.profile },
        })
      : null,
  );
  const linksQuery = useEnvironmentQuery(
    supportsRoaming && offersLinks ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );

  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [roamingBusy, setRoamingBusy] = useState(false);
  const [pushingTargetId, setPushingTargetId] = useState<EnvironmentId | null>(null);
  const [expandedSkillSlug, setExpandedSkillSlug] = useState<string | null>(null);
  const [skillSlug, setSkillSlug] = useState("");
  const [skillTitle, setSkillTitle] = useState("");
  const [skillContent, setSkillContent] = useState("");
  const [mcpSlug, setMcpSlug] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [roamingStatus, setRoamingStatus] = useState<{
    readonly error: boolean;
    readonly text: string;
  } | null>(null);

  const bundle = roamingQuery.data?.bundle ?? null;
  const bundleMatchesActive = bundle !== null && bundle.profile === current.profile;
  const skills = bundleMatchesActive ? bundle.skills : [];
  const mcpTemplates = bundleMatchesActive ? bundle.mcpTemplates : [];
  const peerLinks = linksQuery.data?.links ?? [];

  const saveProfile = async (profile: EnvironmentProfileId) => {
    if (!canUpdate || busy || current.profile === profile) return;
    setBusy(true);
    setFailed(false);
    const result = await updateSettings({
      environmentId,
      input: { patch: { environmentProfile: { profile } } },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailed(true);
      return;
    }
    setExpandedSkillSlug(null);
    setRoamingStatus(null);
  };

  const persistBundle = async (
    nextSkills: ReadonlyArray<RoamingSkill>,
    nextMcpTemplates: ReadonlyArray<RoamingMcpTemplate>,
    successText: string,
  ): Promise<boolean> => {
    if (!canSaveRoaming || roamingBusy || !bundleMatchesActive) return false;
    setRoamingBusy(true);
    setRoamingStatus(null);
    const result = await saveRoaming({
      environmentId,
      input: {
        profile: bundle.profile,
        expectedRevision: bundle.revision,
        skills: [...nextSkills],
        mcpTemplates: [...nextMcpTemplates],
      },
    });
    setRoamingBusy(false);
    if (result._tag === "Failure") {
      roamingQuery.refresh();
      setRoamingStatus({
        error: true,
        text: gt("Could not save roaming bundle for this profile. Reload and try again."),
      });
      return false;
    }
    setRoamingStatus({ error: false, text: successText });
    return true;
  };

  const formatPushFailure = (outcome: ProfileRoamingPushResult, peerLabel: string): string => {
    switch (outcome.reason) {
      case "profile_mismatch":
        return gt("{label} is on a different environment profile.", { label: peerLabel });
      case "stale_revision":
        return gt("{label} already has this or a newer revision.", { label: peerLabel });
      case "insufficient_access":
        return gt("Pushing roaming bundles requires a full-access link to {label}.", {
          label: peerLabel,
        });
      case "incompatible":
        return gt("{label} needs an update before it can receive profile roaming bundles.", {
          label: peerLabel,
        });
      case "mode_limit_exceeded":
        return gt("Managed policy blocks roaming pushes to {label}.", { label: peerLabel });
      case "disabled":
        return gt("Linked environments must be enabled on both machines.");
      case "unreachable":
        return gt("Could not reach {label}.", { label: peerLabel });
      default:
        return (
          outcome.message ?? gt("Could not push roaming bundle to {label}.", { label: peerLabel })
        );
    }
  };

  const handleAddSkill = async () => {
    const slug = skillSlug.trim().toLowerCase();
    const title = skillTitle.trim();
    const content = skillContent.trim();
    if (!isEntrySlug(slug) || title.length === 0 || content.length === 0 || !bundleMatchesActive) {
      return;
    }
    const ok = await persistBundle(
      [...skills.filter((item) => item.slug !== slug), { slug, title, description: "", content }],
      mcpTemplates,
      gt("Saved approved skill '{slug}' to profile '{profile}'.", {
        slug,
        profile: bundle.profile,
      }),
    );
    if (ok) {
      setSkillSlug("");
      setSkillTitle("");
      setSkillContent("");
    }
  };

  const handleAddMcp = async () => {
    const slug = mcpSlug.trim().toLowerCase();
    const name = mcpName.trim();
    const url = mcpUrl.trim();
    if (
      !isEntrySlug(slug) ||
      name.length === 0 ||
      !isValidNonSecretMcpUrl(url) ||
      !bundleMatchesActive
    ) {
      return;
    }
    const ok = await persistBundle(
      skills,
      [
        ...mcpTemplates.filter((item) => item.slug !== slug),
        { slug, name, description: "", transport: "http", url, requiredEnvVars: [] },
      ],
      gt("Saved MCP template '{slug}' to profile '{profile}'.", {
        slug,
        profile: bundle.profile,
      }),
    );
    if (ok) {
      setMcpSlug("");
      setMcpName("");
      setMcpUrl("");
    }
  };

  const handleClear = async () => {
    if (!canClearRoaming || roamingBusy || !bundleMatchesActive) return;
    setRoamingBusy(true);
    setRoamingStatus(null);
    const result = await clearRoaming({
      environmentId,
      input: { profile: bundle.profile, expectedRevision: bundle.revision },
    });
    setRoamingBusy(false);
    if (result._tag === "Failure") {
      roamingQuery.refresh();
      setRoamingStatus({
        error: true,
        text: gt("Could not clear roaming bundle for this profile. Reload and try again."),
      });
      return;
    }
    setExpandedSkillSlug(null);
    setRoamingStatus({
      error: false,
      text: gt("Cleared roaming bundle for profile '{profile}'.", { profile: bundle.profile }),
    });
  };

  const handlePush = async (targetEnvironmentId: EnvironmentId, peerLabel: string) => {
    if (!canPushRoaming || pushingTargetId !== null || !bundleMatchesActive) return;
    setPushingTargetId(targetEnvironmentId);
    setRoamingStatus(null);
    const result = await pushRoaming({
      environmentId,
      input: { profile: bundle.profile, environmentId: targetEnvironmentId },
    });
    setPushingTargetId(null);
    if (result._tag === "Failure") {
      setRoamingStatus({
        error: true,
        text: gt("Could not push roaming bundle to {label}.", { label: peerLabel }),
      });
      return;
    }
    const outcome = result.value;
    if (!outcome.ok) {
      setRoamingStatus({ error: true, text: formatPushFailure(outcome, peerLabel) });
      return;
    }
    setRoamingStatus({
      error: false,
      text: gt("Pushed profile '{profile}' (rev {revision}) to {label}.", {
        profile: outcome.profile,
        revision: String(outcome.revision),
        label: peerLabel,
      }),
    });
  };

  const skillValid =
    bundleMatchesActive &&
    isEntrySlug(skillSlug.trim().toLowerCase()) &&
    skillTitle.trim().length > 0 &&
    skillContent.trim().length > 0;
  const mcpUrlTrimmed = mcpUrl.trim();
  const mcpUrlValid = mcpUrlTrimmed.length > 0 && isValidNonSecretMcpUrl(mcpUrlTrimmed);
  const mcpValid =
    bundleMatchesActive &&
    isEntrySlug(mcpSlug.trim().toLowerCase()) &&
    mcpName.trim().length > 0 &&
    mcpUrlValid;

  return (
    <SettingsSection
      title={gt("Environment profile")}
      footer={gt(
        "Memory storage, search, and private recall stay isolated to the active profile. Switching profiles hides memories from other profiles without deleting them.",
      )}
    >
      <View className="gap-3 p-4">
        <Text className="text-xs text-foreground-muted">
          {gt("Active profile: {profile}", { profile: current.profile })}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {(
            [
              { value: "personal", label: gt("Personal") },
              { value: "work", label: gt("Work") },
            ] as const
          ).map((choice) => (
            <Button
              key={choice.value}
              size="compact"
              tone={current.profile === choice.value ? "primary" : "secondary"}
              label={choice.label}
              disabled={!canUpdate || busy || current.profile === choice.value}
              onPress={() => void saveProfile(choice.value)}
            />
          ))}
        </View>
        {failed ? (
          <Text className="text-xs text-danger-foreground">
            {gt("Could not update environment profile.")}
          </Text>
        ) : null}

        {supportsRoaming && bundleMatchesActive ? (
          <View className="gap-3 border-t border-border pt-3">
            <View className="gap-1">
              <Text className="font-t3-medium text-xs text-foreground">
                {gt("Roaming bundle (rev {revision})", { revision: String(bundle.revision) })}
              </Text>
              <Text className="text-xs text-foreground-secondary">
                {gt("{skills} approved skills · {templates} MCP templates", {
                  skills: String(skills.length),
                  templates: String(mcpTemplates.length),
                })}
              </Text>
              {bundle.source ? (
                <Text className="text-xs text-foreground-muted">
                  {gt("Synced from {label}", { label: bundle.source.label })}
                </Text>
              ) : null}
            </View>

            {skills.length > 0 ? (
              <View className="gap-1.5">
                {skills.map((skill) => {
                  const expanded = expandedSkillSlug === skill.slug;
                  return (
                    <View
                      key={skill.slug}
                      className="gap-1.5 rounded-xl border border-border bg-subtle px-3 py-2"
                    >
                      <View className="flex-row items-center justify-between gap-2">
                        <View className="min-w-0 flex-1">
                          <Text className="font-t3-medium text-xs text-foreground">
                            {skill.title} ({skill.slug})
                          </Text>
                          {skill.description ? (
                            <Text className="text-xs text-foreground-muted">
                              {skill.description}
                            </Text>
                          ) : null}
                        </View>
                        <View className="flex-row items-center gap-1">
                          <Button
                            size="compact"
                            tone="text"
                            label={expanded ? gt("Hide") : gt("Inspect")}
                            onPress={() => setExpandedSkillSlug(expanded ? null : skill.slug)}
                          />
                          {canSaveRoaming ? (
                            <Button
                              size="compact"
                              tone="text"
                              label={gt("Remove")}
                              disabled={roamingBusy}
                              onPress={() =>
                                void persistBundle(
                                  skills.filter((item) => item.slug !== skill.slug),
                                  mcpTemplates,
                                  gt("Removed skill '{slug}'.", { slug: skill.slug }),
                                )
                              }
                            />
                          ) : null}
                        </View>
                      </View>
                      {expanded ? (
                        <Text className="rounded-lg bg-screen p-2 font-mono text-xs text-foreground">
                          {skill.content}
                        </Text>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}

            {canSaveRoaming ? (
              <View className="gap-2 rounded-xl border border-border bg-subtle p-3">
                <TextInput
                  editable={!roamingBusy}
                  placeholder={gt("Skill slug (e.g. release-check)")}
                  value={skillSlug}
                  onChangeText={setSkillSlug}
                  className="rounded-lg border border-border bg-screen px-2.5 py-1.5 text-xs text-foreground"
                />
                <TextInput
                  editable={!roamingBusy}
                  placeholder={gt("Skill title")}
                  value={skillTitle}
                  onChangeText={setSkillTitle}
                  className="rounded-lg border border-border bg-screen px-2.5 py-1.5 text-xs text-foreground"
                />
                <TextInput
                  multiline
                  editable={!roamingBusy}
                  placeholder={gt("Approved Markdown instructions…")}
                  value={skillContent}
                  onChangeText={setSkillContent}
                  className="max-h-28 rounded-lg border border-border bg-screen px-2.5 py-1.5 text-xs text-foreground"
                />
                <View className="self-end">
                  <Button
                    size="compact"
                    tone="secondary"
                    label={gt("Save skill")}
                    disabled={roamingBusy || !skillValid}
                    onPress={() => void handleAddSkill()}
                  />
                </View>
              </View>
            ) : null}

            {mcpTemplates.length > 0 ? (
              <View className="gap-1.5">
                {mcpTemplates.map((template) => (
                  <View
                    key={template.slug}
                    className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-subtle px-3 py-2"
                  >
                    <View className="min-w-0 flex-1 gap-0.5">
                      <Text className="font-t3-medium text-xs text-foreground">
                        {template.name} ({template.slug})
                      </Text>
                      <Text numberOfLines={1} className="font-mono text-xs text-foreground-muted">
                        {template.url}
                      </Text>
                      {template.requiredEnvVars.length > 0 ? (
                        <Text className="text-xs text-foreground-muted">
                          {gt("Local env vars: {vars}", {
                            vars: template.requiredEnvVars.join(", "),
                          })}
                        </Text>
                      ) : null}
                    </View>
                    {canSaveRoaming ? (
                      <Button
                        size="compact"
                        tone="text"
                        label={gt("Remove")}
                        disabled={roamingBusy}
                        onPress={() =>
                          void persistBundle(
                            skills,
                            mcpTemplates.filter((item) => item.slug !== template.slug),
                            gt("Removed MCP template '{slug}'.", { slug: template.slug }),
                          )
                        }
                      />
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}

            {canSaveRoaming ? (
              <View className="gap-2 rounded-xl border border-border bg-subtle p-3">
                <TextInput
                  editable={!roamingBusy}
                  placeholder={gt("Template slug (e.g. docs-mcp)")}
                  value={mcpSlug}
                  onChangeText={setMcpSlug}
                  className="rounded-lg border border-border bg-screen px-2.5 py-1.5 text-xs text-foreground"
                />
                <TextInput
                  editable={!roamingBusy}
                  placeholder={gt("Template name")}
                  value={mcpName}
                  onChangeText={setMcpName}
                  className="rounded-lg border border-border bg-screen px-2.5 py-1.5 text-xs text-foreground"
                />
                <TextInput
                  editable={!roamingBusy}
                  autoCapitalize="none"
                  placeholder={gt("https://mcp.example.com/sse (avoid embedded secrets)")}
                  value={mcpUrl}
                  onChangeText={setMcpUrl}
                  className="rounded-lg border border-border bg-screen px-2.5 py-1.5 text-xs text-foreground"
                />
                {mcpUrlTrimmed.length > 0 && !mcpUrlValid ? (
                  <Text className="text-xs text-danger-foreground">
                    {gt(
                      "Use an https:// or loopback http:// endpoint URL without credentials, query strings, or fragments.",
                    )}
                  </Text>
                ) : null}
                <View className="self-end">
                  <Button
                    size="compact"
                    tone="secondary"
                    label={gt("Save MCP template")}
                    disabled={roamingBusy || !mcpValid}
                    onPress={() => void handleAddMcp()}
                  />
                </View>
              </View>
            ) : null}

            {canClearRoaming && (skills.length > 0 || mcpTemplates.length > 0) ? (
              <View className="self-start">
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt("Clear bundle")}
                  loading={roamingBusy}
                  disabled={roamingBusy}
                  onPress={() => void handleClear()}
                />
              </View>
            ) : null}

            {offersLinks && peerLinks.length > 0 ? (
              <View className="gap-2 pt-1">
                <Text className="text-xs text-foreground-muted">
                  {gt("Push active profile to linked environment")}
                </Text>
                {peerLinks.map((peer) => {
                  const eligible = peer.access === "full-access" && canPushRoaming;
                  return (
                    <View
                      key={peer.environmentId}
                      className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-subtle px-3 py-2"
                    >
                      <View className="min-w-0 flex-1">
                        <Text className="font-t3-medium text-xs text-foreground">{peer.label}</Text>
                        <Text className="text-xs text-foreground-muted">
                          {peer.access === "full-access"
                            ? peer.access
                            : gt("Requires full-access link")}
                        </Text>
                      </View>
                      <Button
                        size="compact"
                        tone="secondary"
                        label={gt("Push bundle")}
                        loading={pushingTargetId === peer.environmentId}
                        disabled={!eligible || pushingTargetId !== null}
                        onPress={() => void handlePush(peer.environmentId, peer.label)}
                      />
                    </View>
                  );
                })}
              </View>
            ) : null}
            {roamingStatus ? (
              <Text
                className={
                  roamingStatus.error
                    ? "text-xs text-danger-foreground"
                    : "text-xs text-foreground-secondary"
                }
              >
                {roamingStatus.text}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
