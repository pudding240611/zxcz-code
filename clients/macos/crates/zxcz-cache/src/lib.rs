use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use zxcz_wire::{ShellSnapshot, ThreadProjection};
use thiserror::Error;

const SCHEMA_VERSION: i64 = 3;
const DEFAULT_MAX_CACHED_THREADS: usize = 64;
const THREAD_LRU_TOUCH_THROTTLE_MS: i64 = 15_000;

#[derive(Debug, Error)]
pub enum CacheError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("the saved server profile changed while pairing; pair again")]
    ProfileChanged,
    #[error("the prepared server profile has no credential slot")]
    MissingCredentialSlot,
    #[error("draft revision exhausted")]
    DraftRevisionExhausted,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Non-secret connection metadata stored in SQLite.
/// Access tokens, DPoP private keys, and CF Access secrets stay in Keychain / secure store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerProfile {
    pub environment_id: String,
    pub label: String,
    pub url: String,
    pub cf_access_origin: Option<String>,
    pub token_type: String,
    pub updated_at_ms: i64,
    /// Non-secret selector; pre-binding profiles have none.
    #[serde(default)]
    pub credential_slot: Option<String>,
}

impl ServerProfile {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            environment_id: row.get(0)?,
            label: row.get(1)?,
            url: row.get(2)?,
            cf_access_origin: row.get(3)?,
            token_type: row.get(4)?,
            updated_at_ms: row.get(5)?,
            credential_slot: row.get(6)?,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CachedShellEntry {
    pub snapshot: ShellSnapshot,
    pub server_version: String,
    pub database_migration: Option<u32>,
    pub saved_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CachedThreadEntry {
    pub thread_id: String,
    pub snapshot_sequence: u64,
    pub projection: ThreadProjection,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
    pub latest_local_turn_ordinal: Option<i64>,
    pub saved_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadScrollAnchor {
    pub anchor_item_id: Option<String>,
    pub pinned_to_bottom: bool,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadDraft {
    pub thread_id: String,
    pub text: String,
    pub updated_at_ms: i64,
}

pub struct DraftRevision {
    written_at: i64,
    peer_version: i64,
}

pub struct CacheStore {
    conn: Connection,
    last_draft_write: i64,
    max_cached_threads: usize,
}

impl CacheStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, CacheError> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, CacheError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    pub fn with_max_cached_threads(mut self, max: usize) -> Self {
        self.max_cached_threads = max.max(1);
        self
    }

    fn init(mut conn: Connection) -> Result<Self, CacheError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -16384;
             PRAGMA mmap_size = 67108864;
             PRAGMA journal_size_limit = 33554432;",
        )?;

        let current_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if current_version < SCHEMA_VERSION {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            // Another process may have finished upgrading before we acquired the write lock.
            let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
            if version == 0 {
                tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS server_profiles (
                    environment_id TEXT PRIMARY KEY,
                    label TEXT NOT NULL,
                    url TEXT NOT NULL,
                    cf_access_origin TEXT,
                    token_type TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS shell_snapshots (
                    environment_id TEXT PRIMARY KEY,
                    snapshot_sequence INTEGER NOT NULL,
                    server_version TEXT NOT NULL,
                    database_migration INTEGER,
                    saved_at_ms INTEGER NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS thread_snapshots (
                    environment_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    snapshot_sequence INTEGER NOT NULL,
                    has_more_history INTEGER NOT NULL DEFAULT 0,
                    history_cursor TEXT,
                    latest_local_turn_ordinal INTEGER,
                    saved_at_ms INTEGER NOT NULL,
                    last_accessed_ms INTEGER NOT NULL,
                    payload_json TEXT NOT NULL,
                    PRIMARY KEY (environment_id, thread_id)
                );
                CREATE INDEX IF NOT EXISTS idx_thread_snapshots_lru
                    ON thread_snapshots (environment_id, last_accessed_ms ASC);
                CREATE TABLE IF NOT EXISTS thread_drafts (
                    environment_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    text TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (environment_id, thread_id)
                );",
                )?;
            }
            if version < 2 {
                tx.execute_batch(
                    "ALTER TABLE server_profiles ADD COLUMN credential_slot TEXT;
                     PRAGMA user_version = 2;",
                )?;
            }
            if version < 3 {
                tx.execute_batch(
                    "CREATE TABLE IF NOT EXISTS thread_scroll_anchors (
                        environment_id TEXT NOT NULL,
                        thread_id TEXT NOT NULL,
                        anchor_item_id TEXT,
                        pinned_to_bottom INTEGER NOT NULL DEFAULT 1,
                        updated_at_ms INTEGER NOT NULL,
                        PRIMARY KEY (environment_id, thread_id)
                    );
                    PRAGMA user_version = 3;",
                )?;
            }
            tx.commit()?;
        }

        Ok(Self {
            conn,
            last_draft_write: 0,
            max_cached_threads: DEFAULT_MAX_CACHED_THREADS,
        })
    }

    /// The Keychain slot is staged before this CAS, never by mutating the previous slot.
    pub fn commit_profile(
        &mut self, expected: Option<&ServerProfile>, profile: &ServerProfile,
    ) -> Result<(), CacheError> {
        let slot = profile.credential_slot.as_deref().ok_or(CacheError::MissingCredentialSlot)?;
        // Pair selection must survive a restart; routine snapshot writes can keep using NORMAL.
        self.conn.pragma_update(None, "synchronous", "FULL")?;
        let result = (|| {
            let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current = tx.query_row(
                "SELECT environment_id, label, url, cf_access_origin, token_type, updated_at_ms, credential_slot
                 FROM server_profiles WHERE environment_id = ?1",
                [&profile.environment_id], ServerProfile::read,
            ).optional()?;
            if current.as_ref() != expected {
                return Err(CacheError::ProfileChanged);
            }
            tx.execute(
                "INSERT INTO server_profiles (environment_id, label, url, cf_access_origin, token_type, updated_at_ms, credential_slot)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(environment_id) DO UPDATE SET
                   label = excluded.label, url = excluded.url, cf_access_origin = excluded.cf_access_origin,
                   token_type = excluded.token_type, updated_at_ms = excluded.updated_at_ms,
                   credential_slot = excluded.credential_slot",
                params![profile.environment_id, profile.label, profile.url, profile.cf_access_origin,
                        profile.token_type, profile.updated_at_ms, slot],
            )?;
            tx.commit()?;
            Ok(())
        })();
        // After a durable commit, a pragma-reset failure must not be reported as a failed pairing.
        let _ = self.conn.pragma_update(None, "synchronous", "NORMAL");
        result
    }

    pub fn list_profiles(&self) -> Result<Vec<ServerProfile>, CacheError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT environment_id, label, url, cf_access_origin, token_type, updated_at_ms, credential_slot
             FROM server_profiles ORDER BY updated_at_ms DESC",
        )?;
        let rows = stmt.query_map([], ServerProfile::read)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn delete_profile(&mut self, environment_id: &str) -> Result<(), CacheError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM server_profiles WHERE environment_id = ?1",
            params![environment_id],
        )?;
        tx.execute(
            "DELETE FROM shell_snapshots WHERE environment_id = ?1",
            params![environment_id],
        )?;
        tx.execute(
            "DELETE FROM thread_snapshots WHERE environment_id = ?1",
            params![environment_id],
        )?;
        tx.execute(
            "DELETE FROM thread_drafts WHERE environment_id = ?1",
            params![environment_id],
        )?;
        tx.execute(
            "DELETE FROM thread_scroll_anchors WHERE environment_id = ?1",
            params![environment_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Saves a shell snapshot and its exact sequence cursor in a single atomic transaction.
    pub fn save_shell(
        &mut self,
        environment_id: &str,
        snapshot: &ShellSnapshot,
        server_version: &str,
        database_migration: Option<u32>,
    ) -> Result<(), CacheError> {
        let payload_json = serde_json::to_string(snapshot)?;
        self.save_shell_json(
            environment_id,
            snapshot.snapshot_sequence,
            server_version,
            database_migration,
            &payload_json,
        )
    }

    /// Saves a pre-serialized shell snapshot so JSON encoding can run without holding the cache mutex.
    pub fn save_shell_json(
        &mut self,
        environment_id: &str,
        snapshot_sequence: u64,
        server_version: &str,
        database_migration: Option<u32>,
        payload_json: &str,
    ) -> Result<(), CacheError> {
        let now = now_millis();
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO shell_snapshots
                    (environment_id, snapshot_sequence, server_version, database_migration, saved_at_ms, payload_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(environment_id) DO UPDATE SET
                   snapshot_sequence = excluded.snapshot_sequence,
                   server_version = excluded.server_version,
                   database_migration = excluded.database_migration,
                   saved_at_ms = excluded.saved_at_ms,
                   payload_json = excluded.payload_json",
            )?;
            stmt.execute(params![
                environment_id,
                snapshot_sequence as i64,
                server_version,
                database_migration.map(i64::from),
                now,
                payload_json,
            ])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn load_shell(&self, environment_id: &str) -> Result<Option<CachedShellEntry>, CacheError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT server_version, database_migration, saved_at_ms, payload_json
             FROM shell_snapshots WHERE environment_id = ?1",
        )?;
        let row: Option<(String, Option<i64>, i64, String)> = stmt
            .query_row(params![environment_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .optional()?;
        let Some((server_version, database_migration, saved_at_ms, payload_json)) = row else {
            return Ok(None);
        };
        let snapshot: ShellSnapshot = serde_json::from_str(&payload_json)?;
        Ok(Some(CachedShellEntry {
            snapshot,
            server_version,
            database_migration: database_migration.and_then(|v| u32::try_from(v).ok()),
            saved_at_ms,
        }))
    }

    /// Saves a thread projection and its sequence cursor atomically, enforcing LRU cap.
    #[allow(clippy::too_many_arguments)]
    pub fn save_thread(
        &mut self,
        environment_id: &str,
        thread_id: &str,
        snapshot_sequence: u64,
        projection: &ThreadProjection,
        has_more_history: bool,
        history_cursor: Option<&str>,
        latest_local_turn_ordinal: Option<i64>,
    ) -> Result<(), CacheError> {
        let payload_json = serde_json::to_string(projection)?;
        self.save_thread_json(
            environment_id,
            thread_id,
            snapshot_sequence,
            &payload_json,
            has_more_history,
            history_cursor,
            latest_local_turn_ordinal,
        )
    }

    /// Saves a pre-serialized thread projection so JSON encoding can run without holding the cache mutex.
    #[allow(clippy::too_many_arguments)]
    pub fn save_thread_json(
        &mut self,
        environment_id: &str,
        thread_id: &str,
        snapshot_sequence: u64,
        payload_json: &str,
        has_more_history: bool,
        history_cursor: Option<&str>,
        latest_local_turn_ordinal: Option<i64>,
    ) -> Result<(), CacheError> {
        let now = now_millis();
        let max_keep = self.max_cached_threads as i64;
        let tx = self.conn.transaction()?;
        {
            let mut upsert = tx.prepare_cached(
                "INSERT INTO thread_snapshots
                    (environment_id, thread_id, snapshot_sequence, has_more_history, history_cursor, latest_local_turn_ordinal, saved_at_ms, last_accessed_ms, payload_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(environment_id, thread_id) DO UPDATE SET
                   snapshot_sequence = excluded.snapshot_sequence,
                   has_more_history = excluded.has_more_history,
                   history_cursor = excluded.history_cursor,
                   latest_local_turn_ordinal = excluded.latest_local_turn_ordinal,
                   saved_at_ms = excluded.saved_at_ms,
                   last_accessed_ms = excluded.last_accessed_ms,
                   payload_json = excluded.payload_json",
            )?;
            upsert.execute(params![
                environment_id,
                thread_id,
                snapshot_sequence as i64,
                i64::from(has_more_history),
                history_cursor,
                latest_local_turn_ordinal,
                now,
                now,
                payload_json,
            ])?;
        }
        let count: i64 = {
            let mut count_stmt = tx.prepare_cached(
                "SELECT COUNT(*) FROM thread_snapshots WHERE environment_id = ?1",
            )?;
            count_stmt.query_row(params![environment_id], |r| r.get(0))?
        };
        if count > max_keep {
            let mut prune = tx.prepare_cached(
                "DELETE FROM thread_snapshots
                 WHERE environment_id = ?1
                   AND thread_id NOT IN (
                     SELECT thread_id FROM thread_snapshots
                     WHERE environment_id = ?1
                     ORDER BY last_accessed_ms DESC, rowid DESC
                     LIMIT ?2
                   )",
            )?;
            prune.execute(params![environment_id, max_keep])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn load_thread(
        &mut self,
        environment_id: &str,
        thread_id: &str,
    ) -> Result<Option<CachedThreadEntry>, CacheError> {
        let row: Option<(i64, i64, Option<String>, Option<i64>, i64, i64, String)> = {
            let mut stmt = self.conn.prepare_cached(
                "SELECT snapshot_sequence, has_more_history, history_cursor, latest_local_turn_ordinal, saved_at_ms, last_accessed_ms, payload_json
                 FROM thread_snapshots
                 WHERE environment_id = ?1 AND thread_id = ?2",
            )?;
            stmt.query_row(params![environment_id, thread_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            })
            .optional()?
        };
        let Some((
            seq,
            has_more,
            history_cursor,
            latest_local_turn_ordinal,
            saved_at_ms,
            last_accessed_ms,
            payload_json,
        )) = row
        else {
            return Ok(None);
        };
        let now = now_millis();
        if now.saturating_sub(last_accessed_ms) >= THREAD_LRU_TOUCH_THROTTLE_MS
            && let Ok(mut update) = self.conn.prepare_cached(
                "UPDATE thread_snapshots SET last_accessed_ms = ?1
                 WHERE environment_id = ?2 AND thread_id = ?3",
            )
        {
            let _ = update.execute(params![now, environment_id, thread_id]);
        }
        let projection: ThreadProjection = serde_json::from_str(&payload_json)?;
        Ok(Some(CachedThreadEntry {
            thread_id: thread_id.to_string(),
            snapshot_sequence: seq.max(0) as u64,
            projection,
            has_more_history: has_more != 0,
            history_cursor,
            latest_local_turn_ordinal,
            saved_at_ms,
        }))
    }

    pub fn save_draft(
        &mut self,
        environment_id: &str,
        thread_id: &str,
        text: &str,
    ) -> Result<(), CacheError> {
        if text.is_empty() {
            let mut stmt = self.conn.prepare_cached(
                "DELETE FROM thread_drafts WHERE environment_id = ?1 AND thread_id = ?2",
            )?;
            stmt.execute(params![environment_id, thread_id])?;
            return Ok(());
        }
        let next = self.last_draft_write.checked_add(1).ok_or(CacheError::DraftRevisionExhausted)?;
        let written_at = now_millis().max(next);
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO thread_drafts (environment_id, thread_id, text, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(environment_id, thread_id) DO UPDATE SET
               text = excluded.text,
               updated_at_ms = excluded.updated_at_ms
             WHERE thread_drafts.text != excluded.text",
        )?;
        let changed = stmt.execute(params![environment_id, thread_id, text, written_at])?;
        if changed != 0 {
            self.last_draft_write = written_at;
        }
        Ok(())
    }

    /// The per-connection clock distinguishes edits, including a delete/recreate ABA.
    /// SQLite's data_version changes when another connection commits to this cache.
    pub fn draft_revision(
        &mut self,
        env: &str,
        thread: &str,
        text: &str,
    ) -> Result<Option<DraftRevision>, CacheError> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let written_at = tx.query_row(
            "SELECT updated_at_ms FROM thread_drafts WHERE environment_id=? AND thread_id=? AND text=?",
            params![env, thread, text],
            |row| row.get::<_, i64>(0),
        ).optional()?;
        let peer_version = tx.pragma_query_value(None, "data_version", |row| row.get(0))?;
        tx.commit()?;
        Ok(written_at.map(|written_at| {
            self.last_draft_write = self.last_draft_write.max(written_at);
            DraftRevision { written_at, peer_version }
        }))
    }

    pub fn clear_sent_draft(
        &mut self,
        env: &str,
        thread: &str,
        text: &str,
        revision: DraftRevision,
    ) -> Result<bool, CacheError> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let peer_version: i64 = tx.pragma_query_value(None, "data_version", |row| row.get(0))?;
        let cleared = peer_version == revision.peer_version && tx.execute(
            "DELETE FROM thread_drafts WHERE environment_id=? AND thread_id=? AND text=? AND updated_at_ms=?",
            params![env, thread, text, revision.written_at],
        )? == 1;
        tx.commit()?;
        Ok(cleared)
    }

    pub fn load_draft(
        &self,
        environment_id: &str,
        thread_id: &str,
    ) -> Result<Option<ThreadDraft>, CacheError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT text, updated_at_ms FROM thread_drafts
             WHERE environment_id = ?1 AND thread_id = ?2",
        )?;
        let row: Option<(String, i64)> = stmt
            .query_row(params![environment_id, thread_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        Ok(row.map(|(text, updated_at_ms)| ThreadDraft {
            thread_id: thread_id.to_string(),
            text,
            updated_at_ms,
        }))
    }

    pub fn save_scroll_anchor(
        &mut self,
        environment_id: &str,
        thread_id: &str,
        anchor_item_id: Option<&str>,
        pinned_to_bottom: bool,
    ) -> Result<(), CacheError> {
        let now = now_millis();
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO thread_scroll_anchors (environment_id, thread_id, anchor_item_id, pinned_to_bottom, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(environment_id, thread_id) DO UPDATE SET
               anchor_item_id = excluded.anchor_item_id,
               pinned_to_bottom = excluded.pinned_to_bottom,
               updated_at_ms = excluded.updated_at_ms",
        )?;
        stmt.execute(params![
            environment_id,
            thread_id,
            anchor_item_id,
            if pinned_to_bottom { 1_i64 } else { 0_i64 },
            now,
        ])?;
        Ok(())
    }

    pub fn load_scroll_anchor(
        &self,
        environment_id: &str,
        thread_id: &str,
    ) -> Result<Option<ThreadScrollAnchor>, CacheError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT anchor_item_id, pinned_to_bottom, updated_at_ms
             FROM thread_scroll_anchors
             WHERE environment_id = ?1 AND thread_id = ?2",
        )?;
        let row: Option<(Option<String>, i64, i64)> = stmt
            .query_row(params![environment_id, thread_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        Ok(row.map(|(anchor_item_id, pinned, updated_at_ms)| ThreadScrollAnchor {
            anchor_item_id,
            pinned_to_bottom: pinned != 0,
            updated_at_ms,
        }))
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_projection(thread_id: &str) -> ThreadProjection {
        ThreadProjection {
            thread: json!({"id": thread_id, "title": format!("T-{thread_id}")}),
            runs: Vec::new(),
            attempts: Vec::new(),
            nodes: Vec::new(),
            subagents: Vec::new(),
            provider_sessions: Vec::new(),
            provider_threads: Vec::new(),
            provider_turns: Vec::new(),
            runtime_requests: Vec::new(),
            messages: Vec::new(),
            plans: Vec::new(),
            turn_items: Vec::new(),
            checkpoint_scopes: Vec::new(),
            checkpoints: Vec::new(),
            context_handoffs: Vec::new(),
            context_transfers: Vec::new(),
            visible_turn_items: Vec::new(),
            updated_at: "2026-12-09T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn shell_snapshot_and_profile_roundtrip() {
        let mut cache = CacheStore::open_in_memory().unwrap();
        let profile = ServerProfile {
            environment_id: "env-1".to_string(),
            label: "Prod".to_string(),
            url: "https://code.example.com".to_string(),
            cf_access_origin: Some("https://code.example.com".to_string()),
            token_type: "DPoP".to_string(),
            updated_at_ms: 1_700_000_000_000,
            credential_slot: Some("sample-slot".into()),
        };
        cache.commit_profile(None, &profile).unwrap();
        assert_eq!(cache.list_profiles().unwrap(), vec![profile]);

        let snap = ShellSnapshot {
            schema_version: 1,
            snapshot_sequence: 42,
            projects: Vec::new(),
            threads: Vec::new(),
            archived_threads: Vec::new(),
            older_settled: None,
        };
        cache.save_shell("env-1", &snap, "0.1.14", Some(129)).unwrap();
        let loaded = cache.load_shell("env-1").unwrap().unwrap();
        assert_eq!(loaded.snapshot.snapshot_sequence, 42);
        assert_eq!(loaded.server_version, "0.1.14");
        assert_eq!(loaded.database_migration, Some(129));
    }

    #[test]
    fn v1_upgrade_preserves_unbound_profiles_drafts_and_rolls_back_failed_repair() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("legacy.sqlite");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE server_profiles (
                environment_id TEXT PRIMARY KEY, label TEXT NOT NULL, url TEXT NOT NULL,
                cf_access_origin TEXT, token_type TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
             );
             CREATE TABLE thread_drafts (
                environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, text TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL, PRIMARY KEY (environment_id, thread_id)
             );
             INSERT INTO server_profiles VALUES ('legacy','label','https://old.invalid',NULL,'Bearer',42);
             INSERT INTO thread_drafts VALUES ('legacy','t','unsent',9);
             PRAGMA user_version = 1;",
        ).unwrap();
        drop(conn);
        let mut cache = CacheStore::open(&path).unwrap();
        let old = cache.list_profiles().unwrap().remove(0);
        assert_eq!((&*old.url, old.credential_slot.as_deref(), old.updated_at_ms), ("https://old.invalid", None, 42));
        assert_eq!(cache.load_draft("legacy", "t").unwrap().unwrap().text, "unsent");
        cache.conn.execute_batch(
            "CREATE TRIGGER deny_changes BEFORE UPDATE ON server_profiles BEGIN SELECT RAISE(ABORT, 'test only'); END;",
        ).unwrap();
        let mut replacement = old.clone();
        replacement.url = "https://new.invalid".into();
        replacement.credential_slot = Some("unselected-slot".into());
        assert!(matches!(cache.commit_profile(Some(&old), &replacement), Err(CacheError::Sqlite(_))));
        drop(cache);
        let mut reopened = CacheStore::open(&path).unwrap();
        assert_eq!(reopened.list_profiles().unwrap(), [old.clone()]);
        assert_eq!(reopened.load_draft("legacy", "t").unwrap().unwrap().text, "unsent");
        reopened.conn.execute_batch("DROP TRIGGER deny_changes;").unwrap();
        reopened.commit_profile(Some(&old), &replacement).unwrap();
        drop(reopened);
        let reopened = CacheStore::open(&path).unwrap();
        assert_eq!(reopened.list_profiles().unwrap(), [replacement]);
        assert_eq!(reopened.load_draft("legacy", "t").unwrap().unwrap().text, "unsent");
    }

    #[test]
    fn thread_cache_evicts_lru_and_drafts_clear_on_empty() {
        let mut cache = CacheStore::open_in_memory()
            .unwrap()
            .with_max_cached_threads(2);
        cache
            .save_thread("env-1", "t1", 10, &sample_projection("t1"), false, None, None)
            .unwrap();
        cache
            .save_thread(
                "env-1",
                "t2",
                20,
                &sample_projection("t2"),
                true,
                Some("cur-2"),
                Some(99),
            )
            .unwrap();
        cache
            .save_thread("env-1", "t3", 30, &sample_projection("t3"), false, None, None)
            .unwrap();

        assert!(cache.load_thread("env-1", "t1").unwrap().is_none());
        let t2 = cache.load_thread("env-1", "t2").unwrap().unwrap();
        assert_eq!(t2.snapshot_sequence, 20);
        assert!(t2.has_more_history);
        assert_eq!(t2.history_cursor.as_deref(), Some("cur-2"));
        assert_eq!(t2.latest_local_turn_ordinal, Some(99));
        assert_eq!(
            cache.load_thread("env-1", "t3").unwrap().unwrap().snapshot_sequence,
            30
        );

        cache.save_draft("env-1", "t2", "unfinished msg").unwrap();
        assert_eq!(
            cache.load_draft("env-1", "t2").unwrap().unwrap().text,
            "unfinished msg"
        );
        cache.save_draft("env-1", "t2", "").unwrap();
        assert!(cache.load_draft("env-1", "t2").unwrap().is_none());

        cache
            .save_scroll_anchor("env-1", "t2", Some("item-42"), false)
            .unwrap();
        let anchor = cache.load_scroll_anchor("env-1", "t2").unwrap().unwrap();
        assert_eq!(anchor.anchor_item_id.as_deref(), Some("item-42"));
        assert!(!anchor.pinned_to_bottom);

        cache.save_scroll_anchor("env-1", "t2", None, true).unwrap();
        let pinned = cache.load_scroll_anchor("env-1", "t2").unwrap().unwrap();
        assert!(pinned.anchor_item_id.is_none());
        assert!(pinned.pinned_to_bottom);

        cache.delete_profile("env-1").unwrap();
        assert!(cache.load_scroll_anchor("env-1", "t2").unwrap().is_none());
    }
}
