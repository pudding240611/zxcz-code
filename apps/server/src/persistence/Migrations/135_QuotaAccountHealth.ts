import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE quota_account_health (
      entity_key TEXT NOT NULL,
      scope TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      account_key TEXT NOT NULL,
      account_kind TEXT NOT NULL,
      auth_profile_id TEXT,
      token_fingerprint TEXT,
      failed_models_json TEXT,
      cleared_workspaces_json TEXT,
      cleared_instance_ids_json TEXT,
      source_id TEXT,
      source_endpoint TEXT,
      failed_at_ms INTEGER NOT NULL,
      cooldown_until_ms INTEGER NOT NULL,
      reset_at TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      failure_kind TEXT NOT NULL DEFAULT 'quota',
      circuit_state TEXT NOT NULL DEFAULT 'closed',
      circuit_failure_count INTEGER NOT NULL DEFAULT 0,
      circuit_window_started_at_ms INTEGER,
      circuit_opened_at_ms INTEGER,
      circuit_half_open_until_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (entity_key, scope)
    ) STRICT
  `;
  yield* sql`
    CREATE INDEX idx_quota_account_health_instance
      ON quota_account_health (instance_id, scope)
  `;
  yield* sql`
    CREATE INDEX idx_quota_account_health_cooldown
      ON quota_account_health (cooldown_until_ms)
  `;
  yield* sql`
    CREATE INDEX idx_quota_account_health_account_key
      ON quota_account_health (account_key, scope)
  `;
});
