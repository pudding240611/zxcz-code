import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_stall_episodes (
      episode_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      stall_reason TEXT NOT NULL,
      stage_reached TEXT NOT NULL,
      remote_stop_confirmed INTEGER,
      loop_circuit_tripped INTEGER NOT NULL DEFAULT 0,
      detail TEXT,
      detected_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    ) STRICT
  `;
  yield* sql`
    CREATE UNIQUE INDEX orchestration_v2_stall_episodes_run_idx
      ON orchestration_v2_stall_episodes (run_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_stall_episodes_thread_detected_idx
      ON orchestration_v2_stall_episodes (thread_id, detected_at_ms)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_stall_episodes_unresolved_idx
      ON orchestration_v2_stall_episodes (thread_id, detected_at_ms)
      WHERE resolved_at IS NULL
  `;
});
