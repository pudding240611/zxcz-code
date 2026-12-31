/**
 * Deterministic policy widening classifier across write, delegation, and
 * network/credential boundaries; tightening produces zero warnings.
 */

type PolicyWideningCategory =
  | "write_scope_widened"
  | "delegation_target_widened"
  | "network_or_credential_widened";

type PolicyWideningSeverity = "medium" | "high" | "critical";

interface PolicyWideningRisk {
  readonly category: PolicyWideningCategory;
  readonly field: string;
  readonly severity: PolicyWideningSeverity;
  readonly added: ReadonlyArray<string>;
  readonly summary: string;
}

interface PolicyWideningDiffResult {
  readonly widened: boolean;
  readonly categories: ReadonlyArray<PolicyWideningCategory>;
  readonly risks: ReadonlyArray<PolicyWideningRisk>;
}

export interface PolicySnapshot {
  readonly access?: "read-only" | "write" | undefined;
  readonly runtimeMode?:
    | "approval-required"
    | "auto-accept-edits"
    | "auto"
    | "full-access"
    | undefined;
  readonly workspaceCwd?: string | undefined;
  readonly workspaceExtraRoots?: ReadonlyArray<string> | undefined;
  readonly writablePaths?: ReadonlyArray<string> | undefined;
  readonly deniedPaths?: ReadonlyArray<string> | undefined;
  readonly allowedWriteTools?: ReadonlyArray<string> | undefined;
  readonly deniedTools?: ReadonlyArray<string> | undefined;
  readonly allowDestructiveTools?: boolean | undefined;
  readonly allowedDelegateProjects?: ReadonlyArray<string> | undefined;
  readonly allowCrossProjectDelegation?: boolean | undefined;
  readonly allowLinkedEnvironmentDelegation?: boolean | undefined;
  readonly maxDelegationDepth?: number | undefined;
  /** Undefined means unrestricted host egress (matching RemoteEgressProxy semantics). */
  readonly allowedEgressHosts?: ReadonlyArray<string> | undefined;
  /** Undefined means default egress port policy (matching RemoteEgressProxy semantics). */
  readonly allowedEgressPorts?: ReadonlyArray<number> | undefined;
  readonly allowPrivateNetworks?: boolean | undefined;
  readonly allowUnrestrictedNetwork?: boolean | undefined;
  readonly allowedCredentialScopes?: ReadonlyArray<string> | undefined;
  readonly allowedSecretNames?: ReadonlyArray<string> | undefined;
}

const ACCESS_RANK: Readonly<Record<"read-only" | "write", number>> = {
  "read-only": 0,
  write: 1,
};

const RUNTIME_MODE_RANK: Readonly<
  Record<"approval-required" | "auto-accept-edits" | "auto" | "full-access", number>
> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

function normalizeSet(values: ReadonlyArray<string | number> | undefined): Set<string> {
  const set = new Set<string>();
  if (!values) return set;
  for (const item of values) {
    const text = String(item).trim();
    if (text.length > 0) set.add(text);
  }
  return set;
}

function addedItems(
  before: ReadonlyArray<string | number> | undefined,
  after: ReadonlyArray<string | number> | undefined,
  allowWildcardSuperset = true,
): Array<string> {
  const prev = normalizeSet(before);
  const next = normalizeSet(after);
  if (allowWildcardSuperset && prev.has("*")) return [];
  const added: Array<string> = [];
  for (const item of next) {
    if (!prev.has(item)) added.push(item);
  }
  return added.sort();
}

function normalizePolicyPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed === "" || trimmed === "*") return trimmed;
  const collapsed = trimmed.replace(/\/+/g, "/").replace(/^\.\//, "");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

function pathCoveredBy(candidate: string, allowed: ReadonlySet<string>): boolean {
  if (allowed.has("*") || allowed.has("/") || allowed.has(candidate)) return true;
  for (const parent of allowed) {
    if (parent.length > 0 && candidate.startsWith(`${parent}/`)) {
      return true;
    }
  }
  return false;
}

function normalizeHostPattern(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function hostCoveredBy(candidate: string, allowed: ReadonlySet<string>): boolean {
  if (allowed.has(candidate)) return true;
  // Note: bare `*` is ignored by RemoteEgressProxy, so it never covers arbitrary hosts.
  for (const pattern of allowed) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // `.example.com`
      if (candidate.endsWith(suffix) && candidate.length > suffix.length) {
        return true;
      }
    }
  }
  return false;
}

function sanitizeDepth(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor(value));
}

export function diffPolicyWidening(
  before: PolicySnapshot,
  after: PolicySnapshot,
): PolicyWideningDiffResult {
  const risks: Array<PolicyWideningRisk> = [];

  // 1. Write scope widenings
  const beforeAccess = before.access ?? "read-only";
  const afterAccess = after.access ?? "read-only";
  if (ACCESS_RANK[afterAccess] > ACCESS_RANK[beforeAccess]) {
    risks.push({
      category: "write_scope_widened",
      field: "access",
      severity: "high",
      added: [afterAccess],
      summary: `Workspace access widened from ${beforeAccess} to ${afterAccess}.`,
    });
  }

  const beforeMode = before.runtimeMode ?? "approval-required";
  const afterMode = after.runtimeMode ?? "approval-required";
  if (RUNTIME_MODE_RANK[afterMode] > RUNTIME_MODE_RANK[beforeMode]) {
    risks.push({
      category: "write_scope_widened",
      field: "runtimeMode",
      severity: afterMode === "full-access" ? "critical" : "high",
      added: [afterMode],
      summary: `Runtime mode widened from ${beforeMode} to ${afterMode}.`,
    });
  }

  const prevRoots = new Set(
    [before.workspaceCwd, ...(before.workspaceExtraRoots ?? [])]
      .filter((p): p is string => typeof p === "string")
      .map(normalizePolicyPath)
      .filter((p) => p.length > 0),
  );
  const nextRoots = new Set(
    [after.workspaceCwd, ...(after.workspaceExtraRoots ?? [])]
      .filter((p): p is string => typeof p === "string")
      .map(normalizePolicyPath)
      .filter((p) => p.length > 0),
  );
  if (prevRoots.size > 0 || (after.workspaceExtraRoots?.length ?? 0) > 0) {
    const addedRoots = Array.from(nextRoots)
      .filter((candidate) => !pathCoveredBy(candidate, prevRoots))
      .sort();
    if (addedRoots.length > 0) {
      risks.push({
        category: "write_scope_widened",
        field: "workspaceExtraRoots",
        severity: addedRoots.includes("*") || addedRoots.includes("/") ? "critical" : "high",
        added: addedRoots,
        summary: `Workspace roots widened with: ${addedRoots.join(", ")}.`,
      });
    }
  }

  const prevDeniedPaths = new Set(
    (before.deniedPaths ?? []).map(normalizePolicyPath).filter((p) => p.length > 0),
  );
  const nextDeniedPaths = new Set(
    (after.deniedPaths ?? []).map(normalizePolicyPath).filter((p) => p.length > 0),
  );
  const removedDeniedPaths = Array.from(prevDeniedPaths)
    .filter((denied) => !pathCoveredBy(denied, nextDeniedPaths))
    .sort();
  if (removedDeniedPaths.length > 0) {
    risks.push({
      category: "write_scope_widened",
      field: "deniedPaths",
      severity: "high",
      added: removedDeniedPaths,
      summary: `Explicit path deny rules removed: ${removedDeniedPaths.join(", ")}.`,
    });
  }

  const prevDeniedTools = normalizeSet(before.deniedTools);
  const nextDeniedTools = normalizeSet(after.deniedTools);
  const removedDeniedTools = Array.from(prevDeniedTools)
    .filter((tool) => !nextDeniedTools.has(tool))
    .sort();
  if (removedDeniedTools.length > 0) {
    risks.push({
      category: "write_scope_widened",
      field: "deniedTools",
      severity: "high",
      added: removedDeniedTools,
      summary: `Explicit tool deny rules removed: ${removedDeniedTools.join(", ")}.`,
    });
  }

  const prevPaths = new Set(
    (before.writablePaths ?? []).map(normalizePolicyPath).filter((p) => p.length > 0),
  );
  const nextPaths = new Set(
    (after.writablePaths ?? []).map(normalizePolicyPath).filter((p) => p.length > 0),
  );
  const addedPaths = Array.from(nextPaths)
    .filter((candidate) => !pathCoveredBy(candidate, prevPaths))
    .sort();
  if (addedPaths.length > 0) {
    risks.push({
      category: "write_scope_widened",
      field: "writablePaths",
      severity: addedPaths.includes("*") || addedPaths.includes("/") ? "critical" : "high",
      added: addedPaths,
      summary: `Writable paths widened with: ${addedPaths.join(", ")}.`,
    });
  }

  const addedWriteTools = addedItems(before.allowedWriteTools, after.allowedWriteTools);
  if (addedWriteTools.length > 0) {
    risks.push({
      category: "write_scope_widened",
      field: "allowedWriteTools",
      severity: addedWriteTools.includes("*") ? "critical" : "medium",
      added: addedWriteTools,
      summary: `Allowed write tools widened with: ${addedWriteTools.join(", ")}.`,
    });
  }

  if (before.allowDestructiveTools !== true && after.allowDestructiveTools === true) {
    risks.push({
      category: "write_scope_widened",
      field: "allowDestructiveTools",
      severity: "critical",
      added: ["true"],
      summary: "Destructive tools enabled.",
    });
  }

  // 2. Delegation target widenings
  const addedDelegateProjects = addedItems(
    before.allowedDelegateProjects,
    after.allowedDelegateProjects,
  );
  if (addedDelegateProjects.length > 0) {
    risks.push({
      category: "delegation_target_widened",
      field: "allowedDelegateProjects",
      severity: addedDelegateProjects.includes("*") ? "critical" : "high",
      added: addedDelegateProjects,
      summary: `Delegation target projects widened with: ${addedDelegateProjects.join(", ")}.`,
    });
  }

  if (before.allowCrossProjectDelegation !== true && after.allowCrossProjectDelegation === true) {
    risks.push({
      category: "delegation_target_widened",
      field: "allowCrossProjectDelegation",
      severity: "high",
      added: ["true"],
      summary: "Cross-project delegation enabled.",
    });
  }

  if (
    before.allowLinkedEnvironmentDelegation !== true &&
    after.allowLinkedEnvironmentDelegation === true
  ) {
    risks.push({
      category: "delegation_target_widened",
      field: "allowLinkedEnvironmentDelegation",
      severity: "high",
      added: ["true"],
      summary: "Linked-environment delegation enabled.",
    });
  }

  const beforeDepth = sanitizeDepth(before.maxDelegationDepth);
  const afterDepth = sanitizeDepth(after.maxDelegationDepth);
  if (afterDepth > beforeDepth) {
    risks.push({
      category: "delegation_target_widened",
      field: "maxDelegationDepth",
      severity: afterDepth === Number.POSITIVE_INFINITY ? "critical" : "medium",
      added: [String(afterDepth)],
      summary: `Maximum delegation depth widened from ${beforeDepth} to ${afterDepth}.`,
    });
  }

  // 3. Network or credential scope widenings
  // In RemoteEgressProxy, `allowedEgressHosts === undefined` means unrestricted hosts;
  // setting a concrete allowlist from `undefined` is a tightening (zero warnings).
  if (before.allowedEgressHosts !== undefined && after.allowedEgressHosts === undefined) {
    risks.push({
      category: "network_or_credential_widened",
      field: "allowedEgressHosts",
      severity: "critical",
      added: ["<unrestricted>"],
      summary: "Global egress host allowlist was removed.",
    });
  } else if (before.allowedEgressHosts !== undefined && after.allowedEgressHosts !== undefined) {
    // Ignore bare `*` to stay consistent with RemoteEgressProxy's host allowlist matcher.
    const prevHosts = new Set(
      before.allowedEgressHosts.map(normalizeHostPattern).filter((h) => h.length > 0 && h !== "*"),
    );
    const nextHosts = new Set(
      after.allowedEgressHosts.map(normalizeHostPattern).filter((h) => h.length > 0 && h !== "*"),
    );
    const addedHosts = Array.from(nextHosts)
      .filter((candidate) => !hostCoveredBy(candidate, prevHosts))
      .sort();
    if (addedHosts.length > 0) {
      const hasWildcard = addedHosts.some((host) => host === "*" || host.startsWith("*."));
      risks.push({
        category: "network_or_credential_widened",
        field: "allowedEgressHosts",
        severity: hasWildcard ? "critical" : "high",
        added: addedHosts,
        summary: `Allowed egress hosts widened with: ${addedHosts.join(", ")}.`,
      });
    }
  }

  // In RemoteEgressProxy, unspecified egress ports default to `[443]`.
  const effectiveBeforePorts = before.allowedEgressPorts ?? [443];
  const effectiveAfterPorts = after.allowedEgressPorts ?? [443];
  const addedPorts = addedItems(effectiveBeforePorts, effectiveAfterPorts, false);
  if (addedPorts.length > 0) {
    risks.push({
      category: "network_or_credential_widened",
      field: "allowedEgressPorts",
      severity: "medium",
      added: addedPorts,
      summary: `Allowed egress ports widened with: ${addedPorts.join(", ")}.`,
    });
  }

  if (before.allowPrivateNetworks !== true && after.allowPrivateNetworks === true) {
    risks.push({
      category: "network_or_credential_widened",
      field: "allowPrivateNetworks",
      severity: "critical",
      added: ["true"],
      summary: "Private network egress enabled.",
    });
  }

  if (before.allowUnrestrictedNetwork !== true && after.allowUnrestrictedNetwork === true) {
    risks.push({
      category: "network_or_credential_widened",
      field: "allowUnrestrictedNetwork",
      severity: "critical",
      added: ["true"],
      summary: "Unrestricted outbound network access enabled.",
    });
  }

  const addedScopes = addedItems(before.allowedCredentialScopes, after.allowedCredentialScopes);
  if (addedScopes.length > 0) {
    risks.push({
      category: "network_or_credential_widened",
      field: "allowedCredentialScopes",
      severity: addedScopes.includes("*") ? "critical" : "high",
      added: addedScopes,
      summary: `Allowed credential scopes widened with: ${addedScopes.join(", ")}.`,
    });
  }

  const addedSecrets = addedItems(before.allowedSecretNames, after.allowedSecretNames);
  if (addedSecrets.length > 0) {
    risks.push({
      category: "network_or_credential_widened",
      field: "allowedSecretNames",
      severity: addedSecrets.includes("*") ? "critical" : "high",
      added: addedSecrets,
      summary: `Allowed secret names widened with: ${addedSecrets.join(", ")}.`,
    });
  }

  const categories = Array.from(new Set(risks.map((risk) => risk.category)));
  return {
    widened: risks.length > 0,
    categories,
    risks,
  };
}
