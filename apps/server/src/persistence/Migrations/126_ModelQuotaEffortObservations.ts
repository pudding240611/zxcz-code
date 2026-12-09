import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE model_quota_effort_observations (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      driver TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT NOT NULL,
      task_role TEXT NOT NULL,
      tokens_used INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      session_quota_delta_pct REAL,
      weekly_quota_delta_pct REAL,
      outcome TEXT NOT NULL,
      observed_at INTEGER NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE INDEX model_quota_effort_observations_recent
      ON model_quota_effort_observations (instance_id, model, observed_at DESC)
  `;
  yield* sql`
    CREATE INDEX model_quota_effort_observations_retention
      ON model_quota_effort_observations (observed_at)
  `;
});
