import type { ProviderInstanceId, UsageLimitSourceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const MAX_STARTUP_CLOCK_SKEW_CLAMP_MS = 2 * 3_600_000;

export type QuotaHealthFailureKind = "quota" | "auth" | "circuit";
export type QuotaCircuitState = "closed" | "open" | "half_open";

export interface QuotaAccountHealthRecord {
  readonly entityKey: string;
  readonly scope: string;
  readonly instanceId: ProviderInstanceId;
  readonly accountKey: string;
  readonly accountKind: "single" | "pool";
  readonly authProfileId?: string | undefined;
  readonly tokenFingerprint?: string | undefined;
  readonly failedModels?: ReadonlyArray<string> | undefined;
  readonly clearedWorkspaces?: ReadonlyArray<string> | undefined;
  readonly clearedInstanceIds?: ReadonlyArray<ProviderInstanceId> | undefined;
  readonly sourceId?: UsageLimitSourceId | undefined;
  readonly sourceEndpoint?: string | undefined;
  readonly failedAtMs: number;
  readonly cooldownUntilMs: number;
  readonly resetAt?: string | null | undefined;
  readonly consecutiveFailures: number;
  readonly failureKind: QuotaHealthFailureKind;
  readonly circuitState: QuotaCircuitState;
  readonly circuitFailureCount: number;
  readonly circuitWindowStartedAtMs?: number | undefined;
  readonly circuitOpenedAtMs?: number | undefined;
  readonly circuitHalfOpenUntilMs?: number | undefined;
  readonly updatedAtMs: number;
}

interface QuotaAccountHealthRow {
  readonly entity_key: string;
  readonly scope: string;
  readonly instance_id: string;
  readonly account_key: string;
  readonly account_kind: string;
  readonly auth_profile_id: string | null;
  readonly token_fingerprint: string | null;
  readonly failed_models_json: string | null;
  readonly cleared_workspaces_json: string | null;
  readonly cleared_instance_ids_json: string | null;
  readonly source_id: string | null;
  readonly source_endpoint: string | null;
  readonly failed_at_ms: number;
  readonly cooldown_until_ms: number;
  readonly reset_at: string | null;
  readonly consecutive_failures: number;
  readonly failure_kind: string;
  readonly circuit_state: string;
  readonly circuit_failure_count: number;
  readonly circuit_window_started_at_ms: number | null;
  readonly circuit_opened_at_ms: number | null;
  readonly circuit_half_open_until_ms: number | null;
  readonly updated_at_ms: number;
}

function parseStringArray(json: string | null): ReadonlyArray<string> | undefined {
  if (!json) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return undefined;
    const filtered = parsed.filter((value): value is string => typeof value === "string");
    return filtered.length > 0 ? filtered : undefined;
  } catch {
    return undefined;
  }
}

function serializeStringArray(values: ReadonlyArray<string> | undefined): string | null {
  return values && values.length > 0 ? JSON.stringify([...values]) : null;
}

function parseFailureKind(value: string): QuotaHealthFailureKind {
  return value === "auth" || value === "circuit" ? value : "quota";
}

function parseCircuitState(value: string): QuotaCircuitState {
  return value === "open" || value === "half_open" ? value : "closed";
}

/**
 * Clamp persisted timestamps on startup to protect against backward clock jumps or stale leases
 * (up to MAX_STARTUP_CLOCK_SKEW_CLAMP_MS = 2h).
 */
export function clampPersistedHealthOnLoad(
  record: QuotaAccountHealthRecord,
  nowMs: number,
  maxSkewMs = MAX_STARTUP_CLOCK_SKEW_CLAMP_MS,
): QuotaAccountHealthRecord {
  const maxDeadlineMs = nowMs + maxSkewMs;
  const failedAtMs = Math.min(record.failedAtMs, nowMs);
  const updatedAtMs = Math.min(record.updatedAtMs, nowMs);
  const clockJumpedBackward = record.updatedAtMs > nowMs;
  const rawCooldownUntil = clockJumpedBackward
    ? nowMs + Math.max(0, record.cooldownUntilMs - record.updatedAtMs)
    : record.cooldownUntilMs;
  const cooldownUntilMs = Math.min(rawCooldownUntil, maxDeadlineMs);
  const circuitWindowStartedAtMs =
    record.circuitWindowStartedAtMs === undefined
      ? undefined
      : Math.min(record.circuitWindowStartedAtMs, nowMs);
  const circuitOpenedAtMs =
    record.circuitOpenedAtMs === undefined ? undefined : Math.min(record.circuitOpenedAtMs, nowMs);
  const circuitHalfOpenUntilMs =
    record.circuitHalfOpenUntilMs === undefined
      ? undefined
      : Math.min(
          clockJumpedBackward
            ? nowMs + Math.max(0, record.circuitHalfOpenUntilMs - record.updatedAtMs)
            : record.circuitHalfOpenUntilMs,
          maxDeadlineMs,
        );
  return {
    ...record,
    failedAtMs,
    cooldownUntilMs,
    updatedAtMs,
    ...(circuitWindowStartedAtMs === undefined ? {} : { circuitWindowStartedAtMs }),
    ...(circuitOpenedAtMs === undefined ? {} : { circuitOpenedAtMs }),
    ...(circuitHalfOpenUntilMs === undefined ? {} : { circuitHalfOpenUntilMs }),
  };
}

function rowToRecord(row: QuotaAccountHealthRow): QuotaAccountHealthRecord {
  const failedModels = parseStringArray(row.failed_models_json);
  const clearedWorkspaces = parseStringArray(row.cleared_workspaces_json);
  const clearedInstanceIds = parseStringArray(row.cleared_instance_ids_json) as
    | ReadonlyArray<ProviderInstanceId>
    | undefined;
  return {
    entityKey: row.entity_key,
    scope: row.scope,
    instanceId: row.instance_id as ProviderInstanceId,
    accountKey: row.account_key,
    accountKind: row.account_kind === "pool" ? "pool" : "single",
    ...(row.auth_profile_id ? { authProfileId: row.auth_profile_id } : {}),
    ...(row.token_fingerprint ? { tokenFingerprint: row.token_fingerprint } : {}),
    ...(failedModels ? { failedModels } : {}),
    ...(clearedWorkspaces ? { clearedWorkspaces } : {}),
    ...(clearedInstanceIds ? { clearedInstanceIds } : {}),
    ...(row.source_id ? { sourceId: row.source_id as UsageLimitSourceId } : {}),
    ...(row.source_endpoint ? { sourceEndpoint: row.source_endpoint } : {}),
    failedAtMs: row.failed_at_ms,
    cooldownUntilMs: row.cooldown_until_ms,
    resetAt: row.reset_at,
    consecutiveFailures: row.consecutive_failures,
    failureKind: parseFailureKind(row.failure_kind),
    circuitState: parseCircuitState(row.circuit_state),
    circuitFailureCount: row.circuit_failure_count,
    ...(row.circuit_window_started_at_ms !== null
      ? { circuitWindowStartedAtMs: row.circuit_window_started_at_ms }
      : {}),
    ...(row.circuit_opened_at_ms !== null ? { circuitOpenedAtMs: row.circuit_opened_at_ms } : {}),
    ...(row.circuit_half_open_until_ms !== null
      ? { circuitHalfOpenUntilMs: row.circuit_half_open_until_ms }
      : {}),
    updatedAtMs: row.updated_at_ms,
  };
}

export interface QuotaAccountHealthStore {
  readonly loadAll: (nowMs: number) => Effect.Effect<ReadonlyArray<QuotaAccountHealthRecord>>;
  readonly upsert: (record: QuotaAccountHealthRecord) => Effect.Effect<void>;
  readonly deleteKey: (entityKey: string, scope: string) => Effect.Effect<void>;
  readonly replaceAll: (records: ReadonlyArray<QuotaAccountHealthRecord>) => Effect.Effect<void>;
}

export function makeQuotaAccountHealthStore(sql: SqlClient.SqlClient): QuotaAccountHealthStore {
  const loadAll = Effect.fn("QuotaAccountHealthStore.loadAll")(function* (nowMs: number) {
    const rows = yield* sql<QuotaAccountHealthRow>`
      SELECT
        entity_key,
        scope,
        instance_id,
        account_key,
        account_kind,
        auth_profile_id,
        token_fingerprint,
        failed_models_json,
        cleared_workspaces_json,
        cleared_instance_ids_json,
        source_id,
        source_endpoint,
        failed_at_ms,
        cooldown_until_ms,
        reset_at,
        consecutive_failures,
        failure_kind,
        circuit_state,
        circuit_failure_count,
        circuit_window_started_at_ms,
        circuit_opened_at_ms,
        circuit_half_open_until_ms,
        updated_at_ms
      FROM quota_account_health
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<QuotaAccountHealthRow>));
    return rows.map((row) => clampPersistedHealthOnLoad(rowToRecord(row), nowMs));
  });

  const upsertRow = (record: QuotaAccountHealthRecord) => sql`
    INSERT INTO quota_account_health (
      entity_key,
      scope,
      instance_id,
      account_key,
      account_kind,
      auth_profile_id,
      token_fingerprint,
      failed_models_json,
      cleared_workspaces_json,
      cleared_instance_ids_json,
      source_id,
      source_endpoint,
      failed_at_ms,
      cooldown_until_ms,
      reset_at,
      consecutive_failures,
      failure_kind,
      circuit_state,
      circuit_failure_count,
      circuit_window_started_at_ms,
      circuit_opened_at_ms,
      circuit_half_open_until_ms,
      updated_at_ms
    ) VALUES (
      ${record.entityKey},
      ${record.scope},
      ${record.instanceId},
      ${record.accountKey},
      ${record.accountKind},
      ${record.authProfileId ?? null},
      ${record.tokenFingerprint ?? null},
      ${serializeStringArray(record.failedModels)},
      ${serializeStringArray(record.clearedWorkspaces)},
      ${serializeStringArray(record.clearedInstanceIds)},
      ${record.sourceId ?? null},
      ${record.sourceEndpoint ?? null},
      ${Math.trunc(record.failedAtMs)},
      ${Math.trunc(record.cooldownUntilMs)},
      ${record.resetAt ?? null},
      ${Math.trunc(record.consecutiveFailures)},
      ${record.failureKind},
      ${record.circuitState},
      ${Math.trunc(record.circuitFailureCount)},
      ${record.circuitWindowStartedAtMs === undefined ? null : Math.trunc(record.circuitWindowStartedAtMs)},
      ${record.circuitOpenedAtMs === undefined ? null : Math.trunc(record.circuitOpenedAtMs)},
      ${record.circuitHalfOpenUntilMs === undefined ? null : Math.trunc(record.circuitHalfOpenUntilMs)},
      ${Math.trunc(record.updatedAtMs)}
    )
    ON CONFLICT (entity_key, scope) DO UPDATE SET
      instance_id = excluded.instance_id,
      account_key = excluded.account_key,
      account_kind = excluded.account_kind,
      auth_profile_id = excluded.auth_profile_id,
      token_fingerprint = excluded.token_fingerprint,
      failed_models_json = excluded.failed_models_json,
      cleared_workspaces_json = excluded.cleared_workspaces_json,
      cleared_instance_ids_json = excluded.cleared_instance_ids_json,
      source_id = excluded.source_id,
      source_endpoint = excluded.source_endpoint,
      failed_at_ms = excluded.failed_at_ms,
      cooldown_until_ms = excluded.cooldown_until_ms,
      reset_at = excluded.reset_at,
      consecutive_failures = excluded.consecutive_failures,
      failure_kind = excluded.failure_kind,
      circuit_state = excluded.circuit_state,
      circuit_failure_count = excluded.circuit_failure_count,
      circuit_window_started_at_ms = excluded.circuit_window_started_at_ms,
      circuit_opened_at_ms = excluded.circuit_opened_at_ms,
      circuit_half_open_until_ms = excluded.circuit_half_open_until_ms,
      updated_at_ms = excluded.updated_at_ms
  `;

  const upsert = Effect.fn("QuotaAccountHealthStore.upsert")(function* (
    record: QuotaAccountHealthRecord,
  ) {
    yield* upsertRow(record).pipe(Effect.ignore);
  });

  const deleteKey = Effect.fn("QuotaAccountHealthStore.deleteKey")(function* (
    entityKey: string,
    scope: string,
  ) {
    yield* sql`
      DELETE FROM quota_account_health
      WHERE entity_key = ${entityKey} AND scope = ${scope}
    `.pipe(Effect.ignore);
  });

  const replaceAll = Effect.fn("QuotaAccountHealthStore.replaceAll")(function* (
    records: ReadonlyArray<QuotaAccountHealthRecord>,
  ) {
    // Let SQL errors inside the transaction abort and roll back so a partial snapshot is never committed.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM quota_account_health`;
          for (const record of records) {
            yield* upsertRow(record);
          }
        }),
      )
      .pipe(Effect.ignore);
  });

  return { loadAll, upsert, deleteKey, replaceAll };
}
