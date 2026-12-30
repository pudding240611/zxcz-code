// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { diffPolicyWidening, type PolicySnapshot } from "./PolicyWideningDiff.ts";
import { createFileRemoteDiagSink } from "./RemoteDiagnostics.ts";
import { scrubGatewayCredentialsLinear } from "./RemotePolicy.ts";

describe("PolicyWideningDiff", () => {
  const baseline: PolicySnapshot = {
    access: "read-only",
    runtimeMode: "approval-required",
    writablePaths: ["src/"],
    allowedWriteTools: ["edit_project_files"],
    allowDestructiveTools: false,
    allowedDelegateProjects: ["proj-a"],
    allowCrossProjectDelegation: false,
    allowLinkedEnvironmentDelegation: false,
    maxDelegationDepth: 1,
    allowedEgressHosts: ["api.github.com"],
    allowedEgressPorts: [443],
    allowUnrestrictedNetwork: false,
    allowedCredentialScopes: ["orchestration:read"],
    allowedSecretNames: ["CI_READ_TOKEN"],
  };

  it("produces zero warnings for identical or strictly tightened policies", () => {
    expect(diffPolicyWidening(baseline, baseline)).toEqual({
      widened: false,
      categories: [],
      risks: [],
    });

    const tightened: PolicySnapshot = {
      access: "read-only",
      runtimeMode: "approval-required",
      writablePaths: [],
      allowedWriteTools: [],
      allowDestructiveTools: false,
      allowedDelegateProjects: [],
      allowCrossProjectDelegation: false,
      allowLinkedEnvironmentDelegation: false,
      maxDelegationDepth: 0,
      allowedEgressHosts: [],
      allowedEgressPorts: [],
      allowUnrestrictedNetwork: false,
      allowedCredentialScopes: [],
      allowedSecretNames: [],
    };
    expect(diffPolicyWidening(baseline, tightened)).toEqual({
      widened: false,
      categories: [],
      risks: [],
    });

    // Write -> read-only, full-access -> approval-required, wildcard host -> subdomain, and parent path -> child path produce zero warnings.
    expect(
      diffPolicyWidening(
        {
          access: "write",
          runtimeMode: "full-access",
          writablePaths: ["src/"],
          allowedEgressHosts: ["*.example.com"],
          maxDelegationDepth: 3,
        },
        {
          access: "read-only",
          runtimeMode: "approval-required",
          writablePaths: ["./src/app/"],
          allowedEgressHosts: ["sub.example.com"],
          maxDelegationDepth: 1,
        },
      ),
    ).toEqual({ widened: false, categories: [], risks: [] });
  });

  it("flags removing global egress host or port allowlists as network_or_credential_widened", () => {
    const res = diffPolicyWidening(
      { allowedEgressHosts: ["api.github.com"], allowedEgressPorts: [8443] },
      { allowedEgressHosts: undefined, allowedEgressPorts: undefined },
    );
    expect(res.widened).toBe(true);
    expect(res.categories).toEqual(["network_or_credential_widened"]);
    expect(res.risks.map((r) => r.field)).toEqual(["allowedEgressHosts", "allowedEgressPorts"]);
  });

  it("detects write_scope_widened risks", () => {
    const res = diffPolicyWidening(baseline, {
      ...baseline,
      access: "write",
      runtimeMode: "full-access",
      writablePaths: ["src/", "/"],
      allowedWriteTools: ["edit_project_files", "run_shell"],
      allowDestructiveTools: true,
    });
    expect(res.widened).toBe(true);
    expect(res.categories).toEqual(["write_scope_widened"]);
    expect(res.risks.map((r) => r.field)).toEqual([
      "access",
      "runtimeMode",
      "writablePaths",
      "allowedWriteTools",
      "allowDestructiveTools",
    ]);
    expect(res.risks.find((r) => r.field === "runtimeMode")?.severity).toBe("critical");
    expect(res.risks.find((r) => r.field === "writablePaths")?.severity).toBe("critical");
  });

  it("detects delegation_target_widened risks", () => {
    const res = diffPolicyWidening(baseline, {
      ...baseline,
      allowedDelegateProjects: ["proj-a", "proj-b"],
      allowCrossProjectDelegation: true,
      allowLinkedEnvironmentDelegation: true,
      maxDelegationDepth: 3,
    });
    expect(res.widened).toBe(true);
    expect(res.categories).toEqual(["delegation_target_widened"]);
    expect(res.risks.map((r) => r.field)).toEqual([
      "allowedDelegateProjects",
      "allowCrossProjectDelegation",
      "allowLinkedEnvironmentDelegation",
      "maxDelegationDepth",
    ]);
    expect(res.risks.find((r) => r.field === "allowedDelegateProjects")?.added).toEqual(["proj-b"]);
  });

  it("detects network_or_credential_widened risks including wildcard escalation", () => {
    const res = diffPolicyWidening(baseline, {
      ...baseline,
      allowedEgressHosts: ["api.github.com", "*.evil.example"],
      allowedEgressPorts: [443, 8443],
      allowUnrestrictedNetwork: true,
      allowedCredentialScopes: ["orchestration:read", "orchestration:operate"],
      allowedSecretNames: ["CI_READ_TOKEN", "PROD_DEPLOY_KEY"],
    });
    expect(res.widened).toBe(true);
    expect(res.categories).toEqual(["network_or_credential_widened"]);
    expect(res.risks.map((r) => r.field)).toEqual([
      "allowedEgressHosts",
      "allowedEgressPorts",
      "allowUnrestrictedNetwork",
      "allowedCredentialScopes",
      "allowedSecretNames",
    ]);
    expect(res.risks.find((r) => r.field === "allowedEgressHosts")?.severity).toBe("critical");
    expect(res.risks.find((r) => r.field === "allowUnrestrictedNetwork")?.severity).toBe(
      "critical",
    );
  });

  it("treats undefined egress allowlist as unrestricted, tightening to a concrete list as zero warnings, and detects extraRoots/deny-removal/allowPrivateNetworks", () => {
    // Tightening: unrestricted (undefined) -> concrete host allowlist + default port [443] produces zero warnings.
    const tightened = diffPolicyWidening(
      { access: "read-only" },
      {
        access: "read-only",
        allowedEgressHosts: ["api.github.com"],
        allowedEgressPorts: [443],
      },
    );
    expect(tightened.widened).toBe(false);
    expect(tightened.risks).toEqual([]);

    // Default egress port (undefined => [443]) -> [443, 8443] reports port widening; reverse is tightening.
    const widenedFromDefaultPort = diffPolicyWidening(
      { access: "read-only" },
      { access: "read-only", allowedEgressPorts: [443, 8443] },
    );
    expect(widenedFromDefaultPort.widened).toBe(true);
    expect(widenedFromDefaultPort.risks.map((r) => r.field)).toEqual(["allowedEgressPorts"]);
    const narrowedToDefaultPort = diffPolicyWidening(
      { access: "read-only", allowedEgressPorts: [443, 8443] },
      { access: "read-only", allowedEgressPorts: undefined },
    );
    expect(narrowedToDefaultPort.widened).toBe(false);

    // Widening: concrete allowlist -> undefined (unrestricted) + extraRoots + deny removal + private networks.
    const widened = diffPolicyWidening(
      {
        access: "write",
        workspaceCwd: "/repo",
        workspaceExtraRoots: ["/repo/sub"],
        deniedPaths: ["/repo/.env"],
        deniedTools: ["run_shell"],
        allowedEgressHosts: ["api.github.com"],
        allowPrivateNetworks: false,
      },
      {
        access: "write",
        workspaceCwd: "/repo",
        workspaceExtraRoots: ["/repo/sub", "/etc"],
        deniedPaths: [],
        deniedTools: [],
        allowedEgressHosts: undefined,
        allowPrivateNetworks: true,
      },
    );
    expect(widened.widened).toBe(true);
    expect(widened.risks.map((r) => r.field)).toEqual([
      "workspaceExtraRoots",
      "deniedPaths",
      "deniedTools",
      "allowedEgressHosts",
      "allowPrivateNetworks",
    ]);
    expect(widened.risks.find((r) => r.field === "allowedEgressHosts")?.severity).toBe("critical");
    expect(widened.risks.find((r) => r.field === "allowPrivateNetworks")?.severity).toBe(
      "critical",
    );
  });

  it("reports all three categories when a policy widens across every boundary simultaneously", () => {
    const res = diffPolicyWidening(baseline, {
      ...baseline,
      access: "write",
      allowedDelegateProjects: ["proj-a", "proj-c"],
      allowedEgressHosts: ["api.github.com", "registry.npmjs.org"],
    });
    expect(res.widened).toBe(true);
    expect(res.categories).toEqual([
      "write_scope_widened",
      "delegation_target_widened",
      "network_or_credential_widened",
    ]);
    expect(res.risks).toHaveLength(3);
  });

  it("persists policy_widening_diff / policy_widened through RemoteDiagnostics and scrubs unpadded 2-layer Base64 in gateway", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-policy-diag-"));
    const logPath = NodePath.join(tmpDir, "remote-diag.jsonl");
    const sink = createFileRemoteDiagSink({ filePath: logPath });
    try {
      sink.emit({
        event: "remote.tool_call",
        phase: "policy_widening_diff",
        runnerId: "seattle",
        projectId: "proj-1",
        toolName: "tools/list",
        durationMs: 0,
        outcome: "ok",
        errorKind: "policy_widened",
      });
      await sink.flush();
      const raw = await NodeFSP.readFile(logPath, "utf8");
      const record = JSON.parse(raw.trim()) as Record<string, unknown>;
      expect(record.phase).toBe("policy_widening_diff");
      expect(record.errorKind).toBe("policy_widened");
    } finally {
      sink.close();
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }

    // Gateway fast prefilter does not bypass unpadded 2-layer Base64URL secrets.
    const ghp = `ghp_${"1234567890abcdefABCDEF1234567890abcd"}`;
    const nestedUnpadded = Buffer.from(
      Buffer.from(ghp, "utf8").toString("base64url"),
      "utf8",
    ).toString("base64url");
    expect(scrubGatewayCredentialsLinear(`output ${nestedUnpadded}`)).toBe(
      "output [redacted-secret]",
    );
  });
});
