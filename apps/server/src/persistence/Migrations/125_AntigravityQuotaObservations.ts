import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE antigravity_quota_observations (
      instance_id TEXT NOT NULL,
      account_generation TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      model_family TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      tokens INTEGER NOT NULL,
      calls INTEGER NOT NULL,
      complete INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      retry_at INTEGER,
      retry_source TEXT,
      PRIMARY KEY (instance_id, account_generation, attempt_id, model_family)
    ) STRICT
  `;
  yield* sql`
    CREATE INDEX antigravity_quota_observations_recent
      ON antigravity_quota_observations (instance_id, observed_at DESC, attempt_id DESC)
  `;
  yield* sql`
    CREATE INDEX antigravity_quota_observations_scope
      ON antigravity_quota_observations (instance_id, model_family, observed_at, attempt_id)
  `;
});
