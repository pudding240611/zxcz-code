import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS model_quota_effort_observations_driver_recent
      ON model_quota_effort_observations (instance_id, driver, observed_at DESC)
  `;
});
