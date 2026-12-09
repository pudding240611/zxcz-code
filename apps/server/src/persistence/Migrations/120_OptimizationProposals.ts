import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE optimization_proposals (
      project_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (disposition IN ('new', 'accepted', 'dismissed')),
      revision INTEGER NOT NULL CHECK (revision > 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, proposal_id),
      FOREIGN KEY (project_id) REFERENCES projection_projects (project_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX optimization_proposals_fingerprint
      ON optimization_proposals (project_id, fingerprint)
  `;
  yield* sql`
    CREATE INDEX optimization_proposals_disposition
      ON optimization_proposals (project_id, disposition, updated_at DESC, proposal_id)
  `;
  yield* sql`
    CREATE INDEX optimization_proposals_updated
      ON optimization_proposals (project_id, updated_at DESC, proposal_id)
  `;
  yield* sql`
    CREATE TABLE optimization_proposal_provenance (
      project_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      external_id TEXT NOT NULL,
      source_url TEXT,
      source_status TEXT,
      source_label TEXT,
      first_observed_at TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      history_thread TEXT,
      history_sequence INTEGER,
      PRIMARY KEY (project_id, source_id, external_id),
      FOREIGN KEY (project_id, proposal_id)
        REFERENCES optimization_proposals (project_id, proposal_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX optimization_proposal_provenance_proposal
      ON optimization_proposal_provenance (project_id, proposal_id, first_observed_at)
  `;
  yield* sql`
    CREATE INDEX optimization_proposal_provenance_history
      ON optimization_proposal_provenance (project_id, history_thread, history_sequence DESC)
      WHERE history_sequence IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE optimization_proposal_handoffs (
      project_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      destination TEXT NOT NULL CHECK (destination IN ('workflow', 'agent')),
      dispatch_key TEXT NOT NULL,
      target_reference TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'dispatched', 'failed')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, dispatch_key),
      FOREIGN KEY (project_id, proposal_id)
        REFERENCES optimization_proposals (project_id, proposal_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX optimization_proposal_handoffs_proposal
      ON optimization_proposal_handoffs (project_id, proposal_id, created_at DESC)
  `;
});
