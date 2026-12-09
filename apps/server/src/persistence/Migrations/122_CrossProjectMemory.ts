import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE cross_project_memories (
      memory_id TEXT NOT NULL PRIMARY KEY,
      scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
      project_id TEXT REFERENCES projection_projects (project_id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('preference', 'lesson', 'decision', 'convention', 'pattern')),
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120 AND length(CAST(title AS BLOB)) <= 360),
      content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 1200 AND length(CAST(content AS BLOB)) <= 3600),
      status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
      pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
      confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
      revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
      lineage_id TEXT NOT NULL,
      supersedes_id TEXT REFERENCES cross_project_memories (memory_id),
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('user', 'cli', 'mcp', 'workflow')),
      source_project_id TEXT,
      source_thread_id TEXT,
      source_workflow_run_id TEXT,
      author_thread_id TEXT CHECK (length(author_thread_id) BETWEEN 1 AND 200),
      workflow_observation_id TEXT CHECK (length(workflow_observation_id) BETWEEN 1 AND 200),
      owner_edited INTEGER NOT NULL DEFAULT 0 CHECK (owner_edited IN (0, 1)),
      CHECK (
        (scope = 'global' AND project_id IS NULL AND source_project_id IS NULL
          AND source_thread_id IS NULL AND source_workflow_run_id IS NULL AND author_thread_id IS NULL
          AND workflow_observation_id IS NULL AND source_kind IN ('user', 'cli'))
        OR (scope = 'project' AND project_id IS NOT NULL
          AND (source_project_id IS NULL OR source_project_id = project_id))
      )
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX cross_project_memory_active_lineage
      ON cross_project_memories (lineage_id) WHERE status = 'active'
  `;
  yield* sql`
    CREATE UNIQUE INDEX cross_project_memory_global_fingerprint
      ON cross_project_memories (fingerprint) WHERE scope = 'global' AND status = 'active'
  `;
  yield* sql`
    CREATE UNIQUE INDEX cross_project_memory_project_fingerprint
      ON cross_project_memories (project_id, fingerprint) WHERE scope = 'project' AND status = 'active'
  `;
  yield* sql`
    CREATE INDEX cross_project_memory_global_list
      ON cross_project_memories (status, pinned DESC, updated_at DESC, memory_id)
      WHERE scope = 'global'
  `;
  yield* sql`
    CREATE INDEX cross_project_memory_project_list
      ON cross_project_memories (project_id, status, pinned DESC, updated_at DESC, memory_id)
      WHERE scope = 'project'
  `;
  yield* sql`
    CREATE TABLE cross_project_memory_terms (
      memory_id TEXT NOT NULL REFERENCES cross_project_memories (memory_id) ON DELETE CASCADE,
      term TEXT NOT NULL CHECK (length(term) > 0),
      scope_key TEXT NOT NULL CHECK (scope_key = 'G' OR (substr(scope_key, 1, 2) = 'P:' AND length(scope_key) > 2)),
      status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
      in_title INTEGER NOT NULL CHECK (in_title IN (0, 1)),
      in_body INTEGER NOT NULL CHECK (in_body IN (0, 1)),
      PRIMARY KEY (memory_id, term),
      CHECK (in_title = 1 OR in_body = 1)
    )
  `;
  yield* sql`
    CREATE INDEX cross_project_memory_term_lookup
      ON cross_project_memory_terms (scope_key, status, term, memory_id)
  `;
  yield* sql`
    CREATE TABLE cross_project_memory_topics (
      memory_id TEXT NOT NULL REFERENCES cross_project_memories (memory_id) ON DELETE CASCADE,
      topic TEXT NOT NULL CHECK (length(topic) BETWEEN 1 AND 32 AND length(CAST(topic AS BLOB)) <= 96),
      PRIMARY KEY (memory_id, topic)
    )
  `;
  yield* sql`
    CREATE INDEX cross_project_memory_topic_lookup ON cross_project_memory_topics (topic, memory_id)
  `;
  yield* sql`
    CREATE TABLE cross_project_memory_environment_settings (
      singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
      agents_enabled INTEGER NOT NULL CHECK (agents_enabled IN (0, 1)),
      strict_project_isolation INTEGER NOT NULL CHECK (strict_project_isolation IN (0, 1)),
      revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0)
    )
  `;
  yield* sql`
    CREATE TABLE cross_project_memory_project_settings (
      project_id TEXT NOT NULL PRIMARY KEY REFERENCES projection_projects (project_id) ON DELETE CASCADE,
      recall_mode TEXT NOT NULL CHECK (recall_mode IN ('off', 'project-only', 'project-and-global')),
      allow_agent_writes INTEGER NOT NULL CHECK (allow_agent_writes IN (0, 1)),
      revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0)
    )
  `;
});
