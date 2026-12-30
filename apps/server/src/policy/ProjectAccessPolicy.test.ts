import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentProfileId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";

import {
  collectDisallowedProjectIdsForDriver,
  combineProjectAccessVerdicts,
  evaluateProjectProviderAccess,
  isProviderDriverHardDisallowed,
} from "./ProjectAccessPolicy.ts";
import { CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";

const restrictedProject = ProjectId.make("project:restricted");
const allowedProject = ProjectId.make("project:allowed");
const claudePrimary = ProviderInstanceId.make("claudeAgent");
const claudeSecondary = ProviderInstanceId.make("claudeAgent-work");
const codexPrimary = ProviderInstanceId.make("codex");

const settingsWithRestrictedProject: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [claudeSecondary]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      label: "Claude Secondary",
    },
  },
  projectSettingsOverrides: {
    [restrictedProject]: {
      disallowedProviders: [ProviderDriverKind.make("claudeAgent")],
      profileId: EnvironmentProfileId.make("work"),
    },
    [allowedProject]: {
      profileId: EnvironmentProfileId.make("personal"),
    },
  } as unknown as ServerSettings["projectSettingsOverrides"],
};

describe("ProjectAccessPolicy", () => {
  it("combines verdicts using deny > ask > allow lattice", () => {
    expect(
      combineProjectAccessVerdicts([
        { decision: "allow" },
        { decision: "ask" },
        { decision: "deny", reason: "provider_driver_disallowed" },
      ]),
    ).toMatchObject({ decision: "deny", reason: "provider_driver_disallowed" });

    expect(combineProjectAccessVerdicts([{ decision: "allow" }, { decision: "ask" }])).toEqual({
      decision: "ask",
    });
  });

  it("blocks all instances of a disallowed driver including secondary instances", () => {
    const primaryVerdict = evaluateProjectProviderAccess({
      settings: settingsWithRestrictedProject,
      projectId: restrictedProject,
      providerInstanceId: claudePrimary,
    });
    const secondaryVerdict = evaluateProjectProviderAccess({
      settings: settingsWithRestrictedProject,
      projectId: restrictedProject,
      providerInstanceId: claudeSecondary,
    });
    const codexVerdict = evaluateProjectProviderAccess({
      settings: settingsWithRestrictedProject,
      projectId: restrictedProject,
      providerInstanceId: codexPrimary,
    });

    expect(primaryVerdict.decision).toBe("deny");
    expect(primaryVerdict.reason).toBe("provider_driver_disallowed");
    expect(secondaryVerdict.decision).toBe("deny");
    expect(secondaryVerdict.reason).toBe("provider_driver_disallowed");
    expect(codexVerdict.decision).toBe("allow");
  });

  it("enforces driver-level hard bans even when skipInstanceEnablementCheck is true (resume/retry/queued)", () => {
    const verdict = evaluateProjectProviderAccess({
      settings: settingsWithRestrictedProject,
      projectId: restrictedProject,
      providerInstanceId: claudePrimary,
      skipInstanceEnablementCheck: true,
    });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toBe("provider_driver_disallowed");
  });

  it("enforces remote binding disallowedProviders even when settings overrides are empty", () => {
    const bindings = {
      [restrictedProject]: {
        disallowedProviders: ["claudeAgent"],
      },
    };
    expect(
      isProviderDriverHardDisallowed({
        settings: DEFAULT_SERVER_SETTINGS,
        bindings,
        projectId: restrictedProject,
        providerInstanceId: claudePrimary,
      }),
    ).toBe(true);
    expect(
      collectDisallowedProjectIdsForDriver(
        DEFAULT_SERVER_SETTINGS,
        bindings,
        ProviderDriverKind.make("claudeAgent"),
      ).has(restrictedProject),
    ).toBe(true);
  });

  it("denies cross-profile access when callerProfileId mismatches target project profile", () => {
    const verdict = evaluateProjectProviderAccess({
      settings: settingsWithRestrictedProject,
      projectId: restrictedProject,
      providerInstanceId: codexPrimary,
      callerProfileId: EnvironmentProfileId.make("personal"),
    });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toBe("profile_mismatch");
  });

  it("does not auto-approve environment_read or environment_links for Claude", () => {
    expect(CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS).not.toContain("mcp__workspace__environment_read");
    expect(CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS).not.toContain(
      "mcp__workspace__environment_links",
    );
  });
});
