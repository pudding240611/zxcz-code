import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE optimization_proposals ADD COLUMN
      priority INTEGER NOT NULL DEFAULT 0 CHECK (typeof(priority) = 'integer' AND priority BETWEEN 0 AND 3)
  `;
  yield* sql`
    CREATE INDEX optimization_proposals_iteration_order
      ON optimization_proposals (project_id, priority DESC, updated_at ASC, proposal_id ASC)
      WHERE disposition = 'accepted'
  `;
  yield* sql`
    CREATE TABLE optimization_proposal_iteration_receipts (
      project_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      proposal_revision INTEGER NOT NULL CHECK (proposal_revision > 0),
      workflow_name TEXT NOT NULL,
      workflow_version INTEGER NOT NULL CHECK (workflow_version > 0),
      claiming_run_id TEXT NOT NULL,
      base_revision TEXT NOT NULL,
      attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
      outcome TEXT NOT NULL CHECK (outcome IN ('claimed', 'kept', 'reverted', 'needs_attention')),
      candidate_head TEXT,
      final_head TEXT,
      verification_record_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, proposal_id, proposal_revision),
      UNIQUE (claiming_run_id),
      FOREIGN KEY (project_id) REFERENCES projection_projects (project_id) ON DELETE CASCADE,
      FOREIGN KEY (project_id, proposal_id)
        REFERENCES optimization_proposals (project_id, proposal_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE TABLE workflow_lesson_observations (
      project_id TEXT NOT NULL,
      class_key TEXT NOT NULL,
      observation_id TEXT NOT NULL,
      reporting_day TEXT NOT NULL CHECK (reporting_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      memory_id TEXT REFERENCES cross_project_memories (memory_id) ON DELETE SET NULL,
      run_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      proposal_revision INTEGER NOT NULL CHECK (proposal_revision > 0),
      outcome TEXT NOT NULL CHECK (outcome IN ('kept', 'reverted', 'needs_attention')),
      rule_summary TEXT NOT NULL,
      evidence_ref TEXT NOT NULL,
      promoted_proposal_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, class_key, observation_id),
      UNIQUE (project_id, observation_id),
      FOREIGN KEY (project_id) REFERENCES projection_projects (project_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX workflow_lesson_observations_reporting_day
      ON workflow_lesson_observations (project_id, class_key, reporting_day)
  `;
});
