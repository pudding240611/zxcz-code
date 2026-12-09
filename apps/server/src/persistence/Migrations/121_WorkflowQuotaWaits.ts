import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_waits ADD COLUMN quota_json TEXT`;
  yield* sql`ALTER TABLE workflow_waits ADD COLUMN quota_deadline TEXT`;
  yield* sql`
    CREATE INDEX workflow_open_quota_waits ON workflow_waits (run_id, deadline, name)
    WHERE quota_json IS NOT NULL AND signalled_at IS NULL
  `;
});
