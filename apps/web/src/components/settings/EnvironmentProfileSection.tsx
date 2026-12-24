import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  AuthAccessReadScope,
  DEFAULT_ENVIRONMENT_PROFILE_SETTINGS,
  EnvironmentProfileId,
  isValidNonSecretMcpUrl,
  MAX_ROAMING_PERSONAL_INSTRUCTIONS_BYTES,
  parsePersonalInstructions,
  RoamingEntrySlug,
  RoamingEnvVarName,
  type EnvironmentId,
  type EnvironmentProfileId as EnvironmentProfileIdType,
  type ProfileRoamingPushResult,
  type RoamingMcpTemplate,
  type RoamingSkill,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SettingsSection } from "./settingsLayout";

const commandOptions = { reportFailure: false, reportDefect: false } as const;
const isProfileId = Schema.is(EnvironmentProfileId);
const isEntrySlug = Schema.is(RoamingEntrySlug);
const isEnvVarName = Schema.is(RoamingEnvVarName);

const parseEnvVarList = (raw: string): ReadonlyArray<string> | null => {
  const tokens = raw
    .split(/[\s,]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  const unique = [...new Set(tokens)];
  if (unique.length > 8) return null;
  if (!unique.every((token) => isEnvVarName(token))) return null;
  return unique;
};

const mcpTemplateSnippet = (template: RoamingMcpTemplate): string =>
  JSON.stringify(
    {
      mcpServers: {
        [template.slug]: {
          type: template.transport,
          url: template.url,
        },
      },
    },
    null,
    2,
  );

function ProfileRoamingPanel({
  environmentId,
  activeProfile,
  offersLinks,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeProfile: EnvironmentProfileIdType;
  readonly offersLinks: boolean;
}) {
  const gt = useGT();
  const canSaveRoaming = useAtomValue(
    peerLinkEnvironment.saveProfileRoaming.permissionAtom(environmentId),
  );
  const canClearRoaming = useAtomValue(
    peerLinkEnvironment.clearProfileRoaming.permissionAtom(environmentId),
  );
  const canPushRoaming = useAtomValue(
    peerLinkEnvironment.pushProfileRoaming.permissionAtom(environmentId),
  );

  const saveRoaming = useAtomCommand(peerLinkEnvironment.saveProfileRoaming, commandOptions);
  const clearRoaming = useAtomCommand(peerLinkEnvironment.clearProfileRoaming, commandOptions);
  const pushRoaming = useAtomCommand(peerLinkEnvironment.pushProfileRoaming, commandOptions);

  const roamingQuery = useEnvironmentQuery(
    peerLinkEnvironment.profileRoamingState({
      environmentId,
      input: { profile: activeProfile },
    }),
  );
  const linksQuery = useEnvironmentQuery(
    offersLinks ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );

  const [expandedSkillSlug, setExpandedSkillSlug] = useState<string | null>(null);
  const [mountNowMs] = useState(() => Date.now());
  const [instructionsDraft, setInstructionsDraft] = useState<{
    readonly key: string;
    readonly value: string;
  } | null>(null);
  const [skillSlug, setSkillSlug] = useState("");
  const [skillTitle, setSkillTitle] = useState("");
  const [skillDescription, setSkillDescription] = useState("");
  const [skillContent, setSkillContent] = useState("");

  const [mcpSlug, setMcpSlug] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpDescription, setMcpDescription] = useState("");
  const [mcpEnvVars, setMcpEnvVars] = useState("");

  const [roamingBusy, setRoamingBusy] = useState(false);
  const [pushingTargetId, setPushingTargetId] = useState<EnvironmentId | null>(null);
  const [pendingOverwrite, setPendingOverwrite] = useState<{
    readonly environmentId: EnvironmentId;
    readonly targetRevision: number;
  } | null>(null);
  const [roamingMessage, setRoamingMessage] = useState<{
    readonly tone: "success" | "error";
    readonly text: string;
  } | null>(null);

  const bundle = roamingQuery.data?.bundle ?? null;
  const bundleMatchesActive = bundle !== null && bundle.profile === activeProfile;
  const bundleKey = bundleMatchesActive ? `${bundle.profile}:${bundle.revision}` : "";
  const savedInstructions = bundleMatchesActive ? bundle.personalInstructions : "";
  const currentInstructions =
    instructionsDraft !== null && instructionsDraft.key === bundleKey
      ? instructionsDraft.value
      : savedInstructions;
  const instructionsBytes = new TextEncoder().encode(currentInstructions).byteLength;
  const parsedInstructions = parsePersonalInstructions(currentInstructions, mountNowMs);
  const instructionsDirty = bundleMatchesActive && currentInstructions !== savedInstructions;
  const instructionsValid =
    bundleMatchesActive &&
    !currentInstructions.includes("\0") &&
    instructionsBytes <= MAX_ROAMING_PERSONAL_INSTRUCTIONS_BYTES;
  const skills = bundleMatchesActive ? bundle.skills : [];
  const mcpTemplates = bundleMatchesActive ? bundle.mcpTemplates : [];
  const peerLinks = linksQuery.data?.links ?? [];

  const persistBundle = async (
    nextSkills: ReadonlyArray<RoamingSkill>,
    nextMcpTemplates: ReadonlyArray<RoamingMcpTemplate>,
    successText: string,
    nextPersonalInstructions: string = savedInstructions,
  ): Promise<boolean> => {
    if (!canSaveRoaming || roamingBusy || !bundleMatchesActive) return false;
    setRoamingBusy(true);
    setRoamingMessage(null);
    const result = await saveRoaming({
      environmentId,
      input: {
        profile: bundle.profile,
        expectedRevision: bundle.revision,
        personalInstructions: nextPersonalInstructions,
        skills: [...nextSkills],
        mcpTemplates: [...nextMcpTemplates],
      },
    });
    setRoamingBusy(false);
    if (result._tag === "Failure") {
      roamingQuery.refresh();
      setRoamingMessage({
        tone: "error",
        text: gt("Could not save roaming bundle for this profile. Reload and try again."),
      });
      return false;
    }
    setRoamingMessage({ tone: "success", text: successText });
    return true;
  };

  const handleSavePersonalInstructions = async () => {
    if (!instructionsValid || !instructionsDirty || !bundleMatchesActive) return;
    const ok = await persistBundle(
      skills,
      mcpTemplates,
      gt('Saved personal AGENTS.md instructions to profile "{profile}".', {
        profile: bundle.profile,
      }),
      currentInstructions,
    );
    if (ok) {
      setInstructionsDraft(null);
    }
  };

  const formatPushFailure = (outcome: ProfileRoamingPushResult, peerLabel: string): string => {
    switch (outcome.reason) {
      case "profile_mismatch":
        return gt("{label} is on a different environment profile.", { label: peerLabel });
      case "stale_revision":
        return gt("Revision changed on this machine or {label}. Reload and try again.", {
          label: peerLabel,
        });
      case "target_has_local_edits":
        return outcome.targetRevision !== undefined
          ? gt("{label} has local edits at rev {revision}. Confirm to replace them.", {
              label: peerLabel,
              revision: String(outcome.targetRevision),
            })
          : gt("{label} has local edits. Confirm to replace them.", { label: peerLabel });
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

  const copyText = async (text: string, confirmation: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setRoamingMessage({ tone: "success", text: confirmation });
    } catch {
      setRoamingMessage({ tone: "error", text: gt("Could not copy to clipboard.") });
    }
  };

  const handleAddSkill = async () => {
    const slug = skillSlug.trim().toLowerCase();
    const title = skillTitle.trim();
    const description = skillDescription.trim();
    const content = skillContent.trim();
    if (!isEntrySlug(slug) || title.length === 0 || content.length === 0 || !bundleMatchesActive) {
      return;
    }
    const nextSkills = [
      ...skills.filter((item) => item.slug !== slug),
      { slug, title, description, content },
    ];
    const ok = await persistBundle(
      nextSkills,
      mcpTemplates,
      gt('Saved approved skill "{slug}" to profile "{profile}".', {
        slug,
        profile: bundle.profile,
      }),
    );
    if (ok) {
      setSkillSlug("");
      setSkillTitle("");
      setSkillDescription("");
      setSkillContent("");
    }
  };

  const handleRemoveSkill = async (slug: string) => {
    await persistBundle(
      skills.filter((item) => item.slug !== slug),
      mcpTemplates,
      gt('Removed skill "{slug}".', { slug }),
    );
  };

  const handleAddMcpTemplate = async () => {
    const slug = mcpSlug.trim().toLowerCase();
    const name = mcpName.trim();
    const url = mcpUrl.trim();
    const description = mcpDescription.trim();
    const envVars = parseEnvVarList(mcpEnvVars);
    if (
      !isEntrySlug(slug) ||
      name.length === 0 ||
      !isValidNonSecretMcpUrl(url) ||
      envVars === null ||
      !bundleMatchesActive
    ) {
      return;
    }
    const nextTemplates: ReadonlyArray<RoamingMcpTemplate> = [
      ...mcpTemplates.filter((item) => item.slug !== slug),
      {
        slug,
        name,
        description,
        transport: "http",
        url,
        requiredEnvVars: [...envVars],
      },
    ];
    const ok = await persistBundle(
      skills,
      nextTemplates,
      gt('Saved MCP template "{slug}" to profile "{profile}".', {
        slug,
        profile: bundle.profile,
      }),
    );
    if (ok) {
      setMcpSlug("");
      setMcpName("");
      setMcpUrl("");
      setMcpDescription("");
      setMcpEnvVars("");
    }
  };

  const handleRemoveMcpTemplate = async (slug: string) => {
    await persistBundle(
      skills,
      mcpTemplates.filter((item) => item.slug !== slug),
      gt('Removed MCP template "{slug}".', { slug }),
    );
  };

  const handleClearBundle = async () => {
    if (!canClearRoaming || roamingBusy || !bundleMatchesActive) return;
    setRoamingBusy(true);
    setRoamingMessage(null);
    const result = await clearRoaming({
      environmentId,
      input: { profile: bundle.profile, expectedRevision: bundle.revision },
    });
    setRoamingBusy(false);
    if (result._tag === "Failure") {
      roamingQuery.refresh();
      setRoamingMessage({
        tone: "error",
        text: gt("Could not clear roaming bundle for this profile. Reload and try again."),
      });
      return;
    }
    setExpandedSkillSlug(null);
    setRoamingMessage({
      tone: "success",
      text: gt('Cleared roaming bundle for profile "{profile}".', { profile: bundle.profile }),
    });
  };

  const handlePushToPeer = async (
    targetEnvironmentId: EnvironmentId,
    peerLabel: string,
    overwriteTargetRevision?: number,
  ) => {
    if (!canPushRoaming || pushingTargetId !== null || !bundleMatchesActive) return;
    setPushingTargetId(targetEnvironmentId);
    setRoamingMessage(null);
    const result = await pushRoaming({
      environmentId,
      input: {
        profile: bundle.profile,
        expectedRevision: bundle.revision,
        environmentId: targetEnvironmentId,
        ...(overwriteTargetRevision === undefined
          ? {}
          : { expectedTargetRevision: overwriteTargetRevision, forceOverwrite: true }),
      },
    });
    setPushingTargetId(null);
    if (result._tag === "Failure") {
      setPendingOverwrite(null);
      roamingQuery.refresh();
      setRoamingMessage({
        tone: "error",
        text: gt("Could not push roaming bundle to {label}.", { label: peerLabel }),
      });
      return;
    }
    const outcome = result.value;
    if (!outcome.ok) {
      if (outcome.reason === "target_has_local_edits" && outcome.targetRevision !== undefined) {
        setPendingOverwrite({
          environmentId: targetEnvironmentId,
          targetRevision: outcome.targetRevision,
        });
      } else {
        setPendingOverwrite(null);
      }
      if (outcome.reason === "stale_revision" || outcome.reason === "profile_mismatch") {
        roamingQuery.refresh();
      }
      setRoamingMessage({ tone: "error", text: formatPushFailure(outcome, peerLabel) });
      return;
    }
    setPendingOverwrite(null);
    setRoamingMessage({
      tone: "success",
      text: gt('Pushed profile "{profile}" (rev {revision}) to {label}.', {
        profile: outcome.profile,
        revision: String(outcome.revision),
        label: peerLabel,
      }),
    });
  };

  const skillFormValid =
    bundleMatchesActive &&
    isEntrySlug(skillSlug.trim().toLowerCase()) &&
    skillTitle.trim().length > 0 &&
    skillContent.trim().length > 0;
  const mcpEnvValid = parseEnvVarList(mcpEnvVars) !== null;
  const mcpUrlTrimmed = mcpUrl.trim();
  const mcpUrlValid = mcpUrlTrimmed.length > 0 && isValidNonSecretMcpUrl(mcpUrlTrimmed);
  const mcpFormValid =
    bundleMatchesActive &&
    isEntrySlug(mcpSlug.trim().toLowerCase()) &&
    mcpName.trim().length > 0 &&
    mcpUrlValid &&
    mcpEnvValid;

  return (
    <div className="grid gap-4 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="grid gap-1">
          <span className="text-sm font-medium">
            <T>Global profile config</T>
          </span>
          <p className="text-xs text-muted-foreground">
            {gt(
              "Configure personal AGENTS.md preferences, approved Markdown skills, and non-secret HTTP MCP templates once per profile. Automatically applied to local Codex, Claude, and Antigravity sessions (A+ remote workspaces stay isolated).",
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {bundleMatchesActive ? (
            <Badge variant="outline">
              {gt("Rev {revision}", { revision: String(bundle.revision) })}
            </Badge>
          ) : null}
          {bundleMatchesActive && bundle.source ? (
            <Badge variant="secondary">
              {gt("Synced from {label}", { label: bundle.source.label })}
            </Badge>
          ) : null}
          {canClearRoaming &&
          bundleMatchesActive &&
          (savedInstructions.trim().length > 0 || skills.length > 0 || mcpTemplates.length > 0) ? (
            <Button
              size="xs"
              variant="outline"
              disabled={roamingBusy}
              onClick={() => void handleClearBundle()}
            >
              <T>Clear bundle</T>
            </Button>
          ) : null}
        </div>
      </div>

      {roamingQuery.error ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2">
          <p role="alert" className="text-xs text-destructive">
            {gt("Could not load roaming bundle for this profile.")}
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={roamingQuery.isPending}
            onClick={() => roamingQuery.refresh()}
          >
            <T>Try again</T>
          </Button>
        </div>
      ) : null}

      {roamingMessage ? (
        <p
          role={roamingMessage.tone === "error" ? "alert" : "status"}
          className={
            roamingMessage.tone === "error"
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          {roamingMessage.text}
        </p>
      ) : null}

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Personal AGENTS.md (always applied locally)</T>
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {parsedInstructions.expiredCount > 0 ? (
              <Badge variant="secondary">
                {gt("{count} expired skipped", {
                  count: String(parsedInstructions.expiredCount),
                })}
              </Badge>
            ) : null}
            <span className="text-xs text-muted-foreground">
              {gt("{bytes} / {max} B", {
                bytes: String(instructionsBytes),
                max: String(MAX_ROAMING_PERSONAL_INSTRUCTIONS_BYTES),
              })}
            </span>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {gt(
            "Keep personal working preferences here (never credentials). Prefix temporary lines with [until:YYYY-MM-DD] to auto-expire them after that UTC date.",
          )}
        </p>
        <Textarea
          aria-label={gt("Personal AGENTS.md instructions")}
          rows={5}
          value={currentInstructions}
          disabled={!canSaveRoaming || roamingBusy || !bundleMatchesActive}
          placeholder={gt(
            "- Prefer concise replies.\n- [until:2026-12-31] Use Codex fast mode when delegating reviews.",
          )}
          onChange={(event) => setInstructionsDraft({ key: bundleKey, value: event.target.value })}
        />
        {canSaveRoaming ? (
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={!instructionsValid || !instructionsDirty || roamingBusy}
              onClick={() => void handleSavePersonalInstructions()}
            >
              <T>Save instructions</T>
            </Button>
            {instructionsDirty ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={roamingBusy}
                onClick={() => setInstructionsDraft(null)}
              >
                <T>Reset</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="grid gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {gt("Approved skills ({count})", { count: String(skills.length) })}
        </span>
        {skills.length > 0 ? (
          <div className="grid gap-1.5">
            {skills.map((skill) => {
              const expanded = expandedSkillSlug === skill.slug;
              return (
                <div
                  key={skill.slug}
                  className="grid gap-2 rounded-md border border-border px-3 py-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="grid min-w-0 gap-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium">{skill.title}</span>
                        <Badge variant="outline">{skill.slug}</Badge>
                      </div>
                      {skill.description ? (
                        <span className="text-xs text-muted-foreground">{skill.description}</span>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setExpandedSkillSlug(expanded ? null : skill.slug)}
                      >
                        {expanded ? <T>Hide</T> : <T>Inspect</T>}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          void copyText(
                            skill.content,
                            gt('Copied skill "{slug}" instructions.', { slug: skill.slug }),
                          )
                        }
                      >
                        <T>Copy</T>
                      </Button>
                      {canSaveRoaming ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={roamingBusy}
                          onClick={() => void handleRemoveSkill(skill.slug)}
                        >
                          <T>Remove</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {expanded ? (
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 font-mono text-xs text-foreground">
                      {skill.content}
                    </pre>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {canSaveRoaming ? (
          <form
            className="grid gap-2 rounded-md border border-border p-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!skillFormValid) return;
              void handleAddSkill();
            }}
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                size="sm"
                value={skillSlug}
                disabled={roamingBusy || !bundleMatchesActive}
                onChange={(event) => setSkillSlug(event.target.value)}
                placeholder={gt("Skill slug (e.g. release-check)")}
                aria-label={gt("Skill slug")}
              />
              <Input
                size="sm"
                value={skillTitle}
                disabled={roamingBusy || !bundleMatchesActive}
                onChange={(event) => setSkillTitle(event.target.value)}
                placeholder={gt("Skill title")}
                aria-label={gt("Skill title")}
              />
            </div>
            <Input
              size="sm"
              value={skillDescription}
              disabled={roamingBusy || !bundleMatchesActive}
              onChange={(event) => setSkillDescription(event.target.value)}
              placeholder={gt("Short description (optional)")}
              aria-label={gt("Skill description")}
            />
            <Textarea
              rows={3}
              size="sm"
              value={skillContent}
              disabled={roamingBusy || !bundleMatchesActive}
              onChange={(event) => setSkillContent(event.target.value)}
              placeholder={gt("Approved Markdown instructions…")}
              aria-label={gt("Skill Markdown content")}
            />
            <div className="flex justify-end">
              <Button
                size="xs"
                variant="outline"
                type="submit"
                disabled={roamingBusy || !skillFormValid}
              >
                <T>Save skill</T>
              </Button>
            </div>
          </form>
        ) : null}
      </div>

      <div className="grid gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {gt("MCP endpoint templates ({count})", { count: String(mcpTemplates.length) })}
        </span>
        {mcpTemplates.length > 0 ? (
          <div className="grid gap-1.5">
            {mcpTemplates.map((template) => (
              <div
                key={template.slug}
                className="flex items-start justify-between gap-2 rounded-md border border-border px-3 py-2"
              >
                <div className="grid min-w-0 gap-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium">{template.name}</span>
                    <Badge variant="outline">{template.slug}</Badge>
                  </div>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {template.url}
                  </span>
                  {template.description ? (
                    <span className="text-xs text-muted-foreground">{template.description}</span>
                  ) : null}
                  {template.requiredEnvVars.length > 0 ? (
                    <span className="text-xs text-muted-foreground">
                      {gt("Local env vars: {vars}", {
                        vars: template.requiredEnvVars.join(", "),
                      })}
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      void copyText(
                        mcpTemplateSnippet(template),
                        gt('Copied MCP config snippet for "{slug}".', {
                          slug: template.slug,
                        }),
                      )
                    }
                  >
                    <T>Copy config</T>
                  </Button>
                  {canSaveRoaming ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={roamingBusy}
                      onClick={() => void handleRemoveMcpTemplate(template.slug)}
                    >
                      <T>Remove</T>
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {canSaveRoaming ? (
          <form
            className="grid gap-2 rounded-md border border-border p-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!mcpFormValid) return;
              void handleAddMcpTemplate();
            }}
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                size="sm"
                value={mcpSlug}
                disabled={roamingBusy || !bundleMatchesActive}
                onChange={(event) => setMcpSlug(event.target.value)}
                placeholder={gt("Template slug (e.g. docs-mcp)")}
                aria-label={gt("MCP template slug")}
              />
              <Input
                size="sm"
                value={mcpName}
                disabled={roamingBusy || !bundleMatchesActive}
                onChange={(event) => setMcpName(event.target.value)}
                placeholder={gt("Template name")}
                aria-label={gt("MCP template name")}
              />
            </div>
            <Input
              size="sm"
              value={mcpUrl}
              disabled={roamingBusy || !bundleMatchesActive}
              onChange={(event) => setMcpUrl(event.target.value)}
              placeholder={gt("https://mcp.example.com/sse (avoid embedded secrets)")}
              aria-label={gt("MCP template URL")}
            />
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                size="sm"
                value={mcpDescription}
                disabled={roamingBusy || !bundleMatchesActive}
                onChange={(event) => setMcpDescription(event.target.value)}
                placeholder={gt("Short description (optional)")}
                aria-label={gt("MCP template description")}
              />
              <Input
                size="sm"
                value={mcpEnvVars}
                disabled={roamingBusy || !bundleMatchesActive}
                onChange={(event) => setMcpEnvVars(event.target.value)}
                placeholder={gt("Required env var names (e.g. DOCS_TOKEN)")}
                aria-label={gt("Required environment variable names")}
              />
            </div>
            {mcpUrlTrimmed.length > 0 && !mcpUrlValid ? (
              <p className="text-xs text-destructive">
                {gt(
                  "Use an https:// or loopback http:// endpoint URL without credentials, query strings, or fragments.",
                )}
              </p>
            ) : null}
            {!mcpEnvValid ? (
              <p className="text-xs text-destructive">
                {gt("Environment variable names must be UPPER_SNAKE_CASE (up to 8).")}
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button
                size="xs"
                variant="outline"
                type="submit"
                disabled={roamingBusy || !mcpFormValid}
              >
                <T>Save MCP template</T>
              </Button>
            </div>
          </form>
        ) : null}
      </div>

      {offersLinks && peerLinks.length > 0 ? (
        <div className="grid gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Push active profile to linked environment</T>
          </span>
          <div className="grid gap-1.5">
            {peerLinks.map((peer) => {
              const eligible =
                bundleMatchesActive && peer.access === "full-access" && canPushRoaming;
              return (
                <div
                  key={peer.environmentId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium">{peer.label}</span>
                    <Badge variant="outline">{peer.access}</Badge>
                    {peer.access !== "full-access" ? (
                      <span className="text-xs text-muted-foreground">
                        <T>Requires full-access link</T>
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {pendingOverwrite?.environmentId === peer.environmentId ? (
                      <>
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={!eligible || pushingTargetId !== null}
                          onClick={() =>
                            void handlePushToPeer(
                              peer.environmentId,
                              peer.label,
                              pendingOverwrite.targetRevision,
                            )
                          }
                        >
                          {pushingTargetId === peer.environmentId ? (
                            <T>Pushing…</T>
                          ) : (
                            <T>Replace remote edits</T>
                          )}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={pushingTargetId !== null}
                          onClick={() => {
                            setPendingOverwrite(null);
                            setRoamingMessage(null);
                          }}
                        >
                          <T>Cancel</T>
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!eligible || pushingTargetId !== null}
                        onClick={() => void handlePushToPeer(peer.environmentId, peer.label)}
                      >
                        {pushingTargetId === peer.environmentId ? (
                          <T>Pushing…</T>
                        ) : (
                          <T>Push bundle</T>
                        )}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function EnvironmentProfileSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const current = config?.settings?.environmentProfile ?? DEFAULT_ENVIRONMENT_PROFILE_SETTINGS;
  const supportsRoaming = config?.environment.capabilities.profileRoaming === true;
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const offersLinks = canReadAccess && offersLinkedEnvironments(config);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, commandOptions);

  const [customProfile, setCustomProfile] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saveProfile = async (profile: EnvironmentProfileIdType) => {
    if (!canUpdateSettings || busy) return;
    setBusy(true);
    setError(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { environmentProfile: { profile } } },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(gt("Could not update environment profile."));
      return;
    }
    setCustomProfile("");
  };

  const trimmedCustom = customProfile.trim().toLowerCase();
  const customValid = trimmedCustom.length > 0 && isProfileId(trimmedCustom);

  return (
    <SettingsSection id="environment-profile" title={gt("Environment profile")}>
      <div className="grid gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          {gt(
            "Memory storage, search, and private recall stay isolated to the active profile. Switching profiles hides memories from other profiles without deleting them.",
          )}
        </p>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">
            <T>Active profile</T>
          </span>
          <Badge variant="outline">{current.profile}</Badge>
          {(
            [
              { value: "personal", label: gt("Personal") },
              { value: "work", label: gt("Work") },
            ] as const
          ).map((choice) => (
            <Button
              key={choice.value}
              size="sm"
              variant={current.profile === choice.value ? "default" : "outline"}
              disabled={!canUpdateSettings || busy || current.profile === choice.value}
              onClick={() => void saveProfile(choice.value)}
            >
              {choice.label}
            </Button>
          ))}
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!customValid) return;
            void saveProfile(trimmedCustom);
          }}
        >
          <Input
            size="sm"
            className="max-w-xs"
            value={customProfile}
            disabled={!canUpdateSettings || busy}
            onChange={(event) => setCustomProfile(event.target.value)}
            placeholder={gt("Custom profile slug (e.g. client-a)")}
            aria-label={gt("Custom profile slug")}
          />
          <Button
            size="sm"
            variant="outline"
            type="submit"
            disabled={!canUpdateSettings || busy || !customValid}
          >
            <T>Switch profile</T>
          </Button>
        </form>

        {supportsRoaming ? (
          <ProfileRoamingPanel
            key={`${environmentId}:${current.profile}`}
            environmentId={environmentId}
            activeProfile={current.profile}
            offersLinks={offersLinks}
          />
        ) : null}
      </div>
    </SettingsSection>
  );
}
