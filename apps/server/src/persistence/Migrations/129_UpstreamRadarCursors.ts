import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE upstream_radar_cursors (
      project_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      remote_url TEXT NOT NULL,
      branch_ref TEXT NOT NULL,
      last_scanned_sha TEXT NOT NULL,
      scanned_at TEXT NOT NULL,
      PRIMARY KEY (project_id, source_key),
      FOREIGN KEY (project_id) REFERENCES projection_projects (project_id) ON DELETE CASCADE
    )
  `;
});
