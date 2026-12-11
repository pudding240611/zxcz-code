import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE cross_project_memories
      ADD COLUMN profile TEXT NOT NULL DEFAULT 'personal'
  `;
  yield* sql`DROP INDEX IF EXISTS cross_project_memory_global_fingerprint`;
  yield* sql`DROP INDEX IF EXISTS cross_project_memory_project_fingerprint`;
  yield* sql`
    CREATE UNIQUE INDEX cross_project_memory_global_fingerprint
      ON cross_project_memories (profile, fingerprint) WHERE scope = 'global' AND status = 'active'
  `;
  yield* sql`
    CREATE UNIQUE INDEX cross_project_memory_project_fingerprint
      ON cross_project_memories (profile, project_id, fingerprint) WHERE scope = 'project' AND status = 'active'
  `;
  yield* sql`
    CREATE INDEX cross_project_memory_profile_lookup
      ON cross_project_memories (profile, status, scope, project_id)
  `;
  yield* sql`
    ALTER TABLE cross_project_memory_private_threads
      ADD COLUMN profile TEXT NOT NULL DEFAULT 'personal'
  `;
});
