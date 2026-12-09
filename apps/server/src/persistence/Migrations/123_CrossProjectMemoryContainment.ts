import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE cross_project_memory_private_threads (
      thread_id TEXT NOT NULL PRIMARY KEY,
      project_id TEXT NOT NULL,
      admitted_combined INTEGER NOT NULL DEFAULT 0 CHECK (admitted_combined IN (0, 1)),
      created_at TEXT NOT NULL,
      attachment_segment TEXT,
      UNIQUE (thread_id, project_id)
    )
  `;
  yield* sql`
    CREATE INDEX cross_project_memory_attachment_segment
      ON cross_project_memory_private_threads (attachment_segment)
  `;
  yield* sql`
    CREATE TABLE cross_project_memory_private_native_threads (
      driver TEXT NOT NULL,
      native_id TEXT NOT NULL,
      PRIMARY KEY (driver, native_id)
    )
  `;
  yield* sql`
    CREATE TABLE cross_project_memory_run_grants (
      run_id TEXT NOT NULL PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (thread_id, project_id)
        REFERENCES cross_project_memory_private_threads (thread_id, project_id)
    )
  `;
});
