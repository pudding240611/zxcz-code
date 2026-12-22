import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(orchestration_v2_effect_outbox)
  `;
  if (!columns.some((column) => column.name === "lease_expires_at")) {
    yield* sql`ALTER TABLE orchestration_v2_effect_outbox ADD COLUMN lease_expires_at TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_running_lease_expires_idx
    ON orchestration_v2_effect_outbox(lease_expires_at)
    WHERE status = 'running' AND lease_expires_at IS NOT NULL
  `;
});
