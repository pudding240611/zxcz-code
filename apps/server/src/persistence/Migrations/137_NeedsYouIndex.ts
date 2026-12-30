import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runtime_requests_pending_idx
      ON orchestration_v2_projection_runtime_requests (thread_id, created_at)
      WHERE status = 'pending'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_snoozed_until_idx
      ON orchestration_v2_projection_threads (updated_at, thread_id)
      WHERE deleted_at IS NULL AND archived_at IS NULL
        AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.snoozedUntil') IS NOT NULL
          ELSE 0 END
  `;
});
