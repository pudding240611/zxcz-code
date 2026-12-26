import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // SQLite matches the partial predicates against the corresponding ProjectionStore queries.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_thread_watches_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.threadWatches') > 0
        ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pull_requests_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.pullRequests') > 0
        ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_wake_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.limitRecovery.autoResume') = 1
        ELSE 0 END
  `;
});
