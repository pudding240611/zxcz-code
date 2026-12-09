import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE cross_project_memory_consolidations (
      consolidated_memory_id TEXT NOT NULL REFERENCES cross_project_memories (memory_id) ON DELETE CASCADE,
      source_memory_id TEXT NOT NULL REFERENCES cross_project_memories (memory_id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (consolidated_memory_id, source_memory_id)
    )
  `;
  yield* sql`
    CREATE INDEX cross_project_memory_consolidations_source_idx
      ON cross_project_memory_consolidations (source_memory_id)
  `;
});
