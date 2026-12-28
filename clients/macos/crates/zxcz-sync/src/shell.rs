use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use zxcz_wire::{ProjectShell, RemoteStopStatus, ShellSnapshot, ShellStreamItem, ThreadShell};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SyncStatus {
    Empty,
    Cached,
    Synchronizing,
    Live,
    Error(String),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HudSummary {
    pub active_run_count: u32,
    pub pending_approval_count: u32,
    pub pending_input_count: u32,
    pub unread_thread_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SidebarProjectRow {
    pub id: String,
    pub title: String,
    pub workspace_root: String,
    pub pinned: bool,
    pub archived: bool,
    pub active_thread_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellPendingRequest {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub summary: Option<String>,
    pub response_capability: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AttentionEvent {
    RequestPending {
        thread_id: String,
        thread_title: String,
        request: ShellPendingRequest,
    },
    RequestResolved {
        thread_id: String,
        request_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SidebarThreadRow {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub status: String,
    pub is_live_run: bool,
    pub is_unread: bool,
    pub pinned: bool,
    pub settled: bool,
    pub archived: bool,
    pub snoozed_until: Option<String>,
    pub pending_request_id: Option<String>,
    pub pending_request_kind: Option<String>,
    pub pending_request: Option<ShellPendingRequest>,
    pub latest_message_preview: Option<String>,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub visible_item_count: u64,
    pub updated_at: Option<String>,
    #[serde(default)]
    pub remote_stop_status: Option<RemoteStopStatus>,
    #[serde(default)]
    pub model_label: Option<String>,
    #[serde(default)]
    pub active_run_id: Option<String>,
    #[serde(default)]
    pub parent_thread_id: Option<String>,
    #[serde(default)]
    pub relationship_to_parent: Option<String>,
    #[serde(default)]
    pub is_regenerating_title: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SidebarViewModel {
    pub status: SyncStatus,
    pub snapshot_sequence: Option<u64>,
    pub generation: u64,
    pub projects: Vec<SidebarProjectRow>,
    pub threads: Vec<SidebarThreadRow>,
    pub hud: HudSummary,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellApplyOutcome {
    pub changed: bool,
    pub snapshot_required: bool,
    pub became_live: bool,
}

/// Exact Rust port of `packages/client-runtime/src/state/shellReducer.ts` + `shell.ts` sync state.
#[derive(Debug, Clone)]
pub struct ShellStore {
    snapshot: Option<ShellSnapshot>,
    status: SyncStatus,
    awaiting_completion: bool,
    generation: u64,
    attention_seeded: bool,
    tracked_requests: HashMap<String, ShellPendingRequest>,
    pending_attention_events: Vec<AttentionEvent>,
}

impl Default for ShellStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ShellStore {
    pub fn new() -> Self {
        Self {
            snapshot: None,
            status: SyncStatus::Empty,
            awaiting_completion: false,
            generation: 0,
            attention_seeded: false,
            tracked_requests: HashMap::new(),
            pending_attention_events: Vec::new(),
        }
    }

    pub fn from_cached(snapshot: ShellSnapshot) -> Self {
        let tracked_requests = collect_active_requests(&snapshot);
        Self {
            snapshot: Some(snapshot),
            status: SyncStatus::Cached,
            awaiting_completion: false,
            generation: 0,
            attention_seeded: true,
            tracked_requests,
            pending_attention_events: Vec::new(),
        }
    }

    pub fn drain_attention_events(&mut self) -> Vec<AttentionEvent> {
        std::mem::take(&mut self.pending_attention_events)
    }

    fn reconcile_attention_events(&mut self) {
        let Some(snap) = &self.snapshot else {
            return;
        };
        let next = collect_active_requests(snap);
        if !self.attention_seeded {
            self.tracked_requests = next;
            self.attention_seeded = true;
            return;
        }
        let titles: HashMap<&str, &str> = snap
            .threads
            .iter()
            .map(|t| (t.id.as_str(), t.title.as_str()))
            .collect();
        // Resolved or replaced requests
        let mut resolved: Vec<(String, String)> = Vec::new();
        for (thread_id, prev_req) in &self.tracked_requests {
            let still_same = next
                .get(thread_id)
                .is_some_and(|cur| cur.id == prev_req.id);
            if !still_same {
                resolved.push((thread_id.clone(), prev_req.id.clone()));
            }
        }
        resolved.sort();
        for (thread_id, request_id) in resolved {
            self.pending_attention_events
                .push(AttentionEvent::RequestResolved {
                    thread_id,
                    request_id,
                });
        }
        // Newly arrived pending requests
        let mut arrived: Vec<(String, ShellPendingRequest)> = Vec::new();
        for (thread_id, next_req) in &next {
            let was_same = self
                .tracked_requests
                .get(thread_id)
                .is_some_and(|prev| prev.id == next_req.id);
            if !was_same {
                arrived.push((thread_id.clone(), next_req.clone()));
            }
        }
        arrived.sort_by(|a, b| a.0.cmp(&b.0));
        for (thread_id, request) in arrived {
            let thread_title = titles
                .get(thread_id.as_str())
                .copied()
                .unwrap_or("Thread")
                .to_string();
            self.pending_attention_events
                .push(AttentionEvent::RequestPending {
                    thread_id,
                    thread_title,
                    request,
                });
        }
        self.tracked_requests = next;
    }

    pub fn snapshot(&self) -> Option<&ShellSnapshot> {
        self.snapshot.as_ref()
    }

    pub fn snapshot_sequence(&self) -> Option<u64> {
        self.snapshot.as_ref().map(|s| s.snapshot_sequence)
    }

    pub fn status(&self) -> &SyncStatus {
        &self.status
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn mark_synchronizing(&mut self) {
        self.awaiting_completion = true;
        self.status = SyncStatus::Synchronizing;
    }

    pub fn mark_disconnected(&mut self) {
        self.awaiting_completion = false;
        self.status = if self.snapshot.is_some() {
            SyncStatus::Cached
        } else {
            SyncStatus::Empty
        };
    }

    pub fn mark_error(&mut self, msg: impl Into<String>) {
        self.awaiting_completion = false;
        self.status = SyncStatus::Error(msg.into());
    }

    pub fn apply_item(&mut self, item: ShellStreamItem) -> ShellApplyOutcome {
        match item {
            ShellStreamItem::SnapshotRequired => ShellApplyOutcome {
                changed: false,
                snapshot_required: true,
                became_live: false,
            },
            ShellStreamItem::Synchronized => {
                self.awaiting_completion = false;
                if self.snapshot.is_some() {
                    let was_live = self.status == SyncStatus::Live;
                    self.status = SyncStatus::Live;
                    if self.generation == 0 {
                        self.generation = 1;
                    }
                    return ShellApplyOutcome {
                        changed: !was_live,
                        snapshot_required: false,
                        became_live: !was_live,
                    };
                }
                ShellApplyOutcome {
                    changed: false,
                    snapshot_required: false,
                    became_live: false,
                }
            }
            ShellStreamItem::Snapshot {
                snapshot,
                resolved_repository_identity_roots,
            } => {
                let authoritative = resolved_repository_identity_roots.is_none();
                let merged = merge_shell_snapshot_projects(
                    self.snapshot.as_ref(),
                    snapshot,
                    resolved_repository_identity_roots.as_deref(),
                );
                let changed = self.snapshot.as_ref() != Some(&merged);
                self.snapshot = Some(merged);
                if authoritative {
                    self.generation += 1;
                }
                self.reconcile_attention_events();
                let prev_status = self.status.clone();
                self.status = if self.awaiting_completion {
                    SyncStatus::Synchronizing
                } else {
                    SyncStatus::Live
                };
                ShellApplyOutcome {
                    changed: changed || prev_status != self.status,
                    snapshot_required: false,
                    became_live: prev_status != SyncStatus::Live && self.status == SyncStatus::Live,
                }
            }
            ShellStreamItem::ProjectUpdated { sequence, project } => {
                let Some(snap) = self.snapshot.as_mut() else {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                };
                if sequence <= snap.snapshot_sequence {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                }
                let merged = if let Some(prev) = snap.projects.iter().find(|p| p.id == project.id) {
                    retain_repository_identity(Some(prev), project)
                } else {
                    project
                };
                upsert_project(&mut snap.projects, merged);
                snap.snapshot_sequence = sequence;
                self.status = if self.awaiting_completion {
                    SyncStatus::Synchronizing
                } else {
                    SyncStatus::Live
                };
                ShellApplyOutcome {
                    changed: true,
                    snapshot_required: false,
                    became_live: false,
                }
            }
            ShellStreamItem::ProjectRemoved {
                sequence,
                project_id,
            } => {
                let Some(snap) = self.snapshot.as_mut() else {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                };
                if sequence <= snap.snapshot_sequence {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                }
                snap.projects.retain(|p| p.id != project_id);
                snap.snapshot_sequence = sequence;
                ShellApplyOutcome {
                    changed: true,
                    snapshot_required: false,
                    became_live: false,
                }
            }
            ShellStreamItem::ThreadUpdated {
                sequence,
                location,
                thread,
            } => {
                let Some(snap) = self.snapshot.as_mut() else {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                };
                if sequence <= snap.snapshot_sequence {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                }
                let tid = thread.id.clone();
                let was_archived = snap.archived_threads.iter().any(|t| t.id == tid);
                let mut content_changed = was_archived;
                if location == "active" {
                    let unchanged = snap
                        .threads
                        .iter()
                        .find(|t| t.id == tid)
                        .is_some_and(|existing| existing == &thread);
                    if !unchanged {
                        content_changed = true;
                        upsert_thread(&mut snap.threads, thread);
                    }
                } else {
                    let before_len = snap.threads.len();
                    snap.threads.retain(|t| t.id != tid);
                    content_changed |= snap.threads.len() != before_len;
                }
                // Mirror shellReducer.ts: legacy archive deltas drop from normal shell cache.
                if was_archived {
                    snap.archived_threads.retain(|t| t.id != tid);
                }
                snap.snapshot_sequence = sequence;
                self.reconcile_attention_events();
                let prev_status = self.status.clone();
                self.status = if self.awaiting_completion {
                    SyncStatus::Synchronizing
                } else {
                    SyncStatus::Live
                };
                ShellApplyOutcome {
                    changed: content_changed || prev_status != self.status,
                    snapshot_required: false,
                    became_live: false,
                }
            }
            ShellStreamItem::ThreadRemoved {
                sequence,
                thread_id,
                ..
            } => {
                let Some(snap) = self.snapshot.as_mut() else {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                };
                if sequence <= snap.snapshot_sequence {
                    return ShellApplyOutcome {
                        changed: false,
                        snapshot_required: false,
                        became_live: false,
                    };
                }
                snap.threads.retain(|t| t.id != thread_id);
                snap.archived_threads.retain(|t| t.id != thread_id);
                snap.snapshot_sequence = sequence;
                self.reconcile_attention_events();
                ShellApplyOutcome {
                    changed: true,
                    snapshot_required: false,
                    became_live: false,
                }
            }
            ShellStreamItem::Unknown { .. } => ShellApplyOutcome {
                changed: false,
                snapshot_required: false,
                became_live: false,
            },
        }
    }

    pub fn view_model(&self) -> SidebarViewModel {
        let Some(snap) = &self.snapshot else {
            return SidebarViewModel {
                status: self.status.clone(),
                snapshot_sequence: None,
                generation: self.generation,
                projects: Vec::new(),
                threads: Vec::new(),
                hud: HudSummary::default(),
            };
        };

        let mut hud = HudSummary::default();
        let mut counts_by_project: HashMap<&str, u32> = HashMap::new();
        let mut threads: Vec<SidebarThreadRow> = Vec::with_capacity(snap.threads.len());

        for t in &snap.threads {
            if t.deleted_at.is_some() {
                continue;
            }
            let is_live = t.is_live_run();
            if is_live {
                hud.active_run_count += 1;
            }
            if let Some(ref req) = t.pending_runtime_request {
                if req.kind == "user_input" {
                    hud.pending_input_count += 1;
                } else if req.kind != "auth_refresh" {
                    hud.pending_approval_count += 1;
                }
            }
            if !t.lineage.is_listed() {
                continue;
            }
            let is_unread = t.is_unread();
            if is_unread && t.archived_at.is_none() {
                hud.unread_thread_count += 1;
            }
            if t.archived_at.is_none() {
                *counts_by_project.entry(t.project_id.as_str()).or_insert(0) += 1;
            }
            let settled = t.settled_override.as_deref() == Some("settled")
                || (t.settled_override.is_none() && t.settled_at.is_some());
            threads.push(SidebarThreadRow {
                id: t.id.clone(),
                project_id: t.project_id.clone(),
                title: t.title.clone(),
                status: if t.status.is_empty() {
                    "idle".to_string()
                } else {
                    t.status.clone()
                },
                is_live_run: is_live,
                is_unread,
                pinned: t.pinned_at.is_some(),
                settled,
                archived: t.archived_at.is_some(),
                snoozed_until: t.snoozed_until.clone(),
                pending_request_id: t.pending_runtime_request.as_ref().map(|r| r.id.clone()),
                pending_request_kind: t.pending_runtime_request.as_ref().map(|r| r.kind.clone()),
                pending_request: build_shell_pending_request(t),
                latest_message_preview: t.latest_visible_message.as_ref().map(|m| {
                    let s = m.text.trim();
                    if s.chars().count() > 140 {
                        format!("{}...", s.chars().take(140).collect::<String>())
                    } else {
                        s.to_string()
                    }
                }),
                branch: t.branch.clone(),
                worktree_path: t.worktree_path.clone(),
                visible_item_count: t.visible_item_count,
                updated_at: t.updated_at.clone(),
                remote_stop_status: t.remote_stop_status.clone(),
                model_label: t
                    .model_selection
                    .as_ref()
                    .and_then(|v| v.get("model"))
                    .and_then(serde_json::Value::as_str)
                    .map(ToString::to_string),
                active_run_id: t.active_run_id.clone(),
                parent_thread_id: t.lineage.parent_thread_id.clone(),
                relationship_to_parent: t.lineage.relationship_to_parent.clone(),
                is_regenerating_title: t
                    .title_regeneration
                    .as_ref()
                    .is_some_and(|v| !v.is_null()),
            });
        }

        // Sort: pinned first, then most recently updated descending.
        threads.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        });

        let mut projects: Vec<SidebarProjectRow> = snap
            .projects
            .iter()
            .map(|p| SidebarProjectRow {
                id: p.id.clone(),
                title: p.title.clone(),
                workspace_root: p.workspace_root.clone(),
                pinned: p.pinned_at.is_some(),
                archived: p.archived_at.is_some(),
                active_thread_count: *counts_by_project.get(p.id.as_str()).unwrap_or(&0),
            })
            .collect();
        projects.sort_by_cached_key(|p| (!p.pinned, p.title.to_lowercase()));

        SidebarViewModel {
            status: self.status.clone(),
            snapshot_sequence: Some(snap.snapshot_sequence),
            generation: self.generation,
            projects,
            threads,
            hud,
        }
    }
}

fn retain_repository_identity(
    previous: Option<&ProjectShell>,
    mut next: ProjectShell,
) -> ProjectShell {
    let next_missing = next.repository_identity.is_none()
        || next
            .repository_identity
            .as_ref()
            .is_some_and(|v| v.is_null());
    if let Some(prev) = previous {
        let prev_present = prev
            .repository_identity
            .as_ref()
            .is_some_and(|v| !v.is_null());
        if next_missing && prev_present && prev.workspace_root == next.workspace_root {
            next.repository_identity = prev.repository_identity.clone();
        }
    }
    next
}

pub fn merge_shell_snapshot_projects(
    previous: Option<&ShellSnapshot>,
    mut next: ShellSnapshot,
    resolved_repository_identity_roots: Option<&[String]>,
) -> ShellSnapshot {
    let Some(prev) = previous else {
        return next;
    };
    if let Some(resolved_roots) = resolved_repository_identity_roots {
        let root_set: HashSet<&str> = resolved_roots.iter().map(|s| s.as_str()).collect();
        let next_by_id: HashMap<&str, &ProjectShell> =
            next.projects.iter().map(|p| (p.id.as_str(), p)).collect();
        let mut updated = prev.clone();
        for proj in &mut updated.projects {
            let Some(cand) = next_by_id.get(proj.id.as_str()) else {
                continue;
            };
            if cand.workspace_root != proj.workspace_root {
                continue;
            }
            if root_set.contains(proj.workspace_root.as_str()) {
                proj.repository_identity = cand.repository_identity.clone();
            } else {
                let prev_missing = proj
                    .repository_identity
                    .as_ref()
                    .is_none_or(|v| v.is_null());
                let cand_present = cand
                    .repository_identity
                    .as_ref()
                    .is_some_and(|v| !v.is_null());
                if prev_missing && cand_present {
                    proj.repository_identity = cand.repository_identity.clone();
                }
            }
        }
        return updated;
    }

    let prev_by_id: HashMap<&str, &ProjectShell> =
        prev.projects.iter().map(|p| (p.id.as_str(), p)).collect();
    next.projects = next
        .projects
        .into_iter()
        .map(|p| retain_repository_identity(prev_by_id.get(p.id.as_str()).copied(), p))
        .collect();
    next
}

fn upsert_project(items: &mut Vec<ProjectShell>, item: ProjectShell) {
    if let Some(pos) = items.iter().position(|p| p.id == item.id) {
        items[pos] = item;
    } else {
        items.push(item);
    }
}

fn upsert_thread(items: &mut Vec<ThreadShell>, item: ThreadShell) {
    if let Some(pos) = items.iter().position(|t| t.id == item.id) {
        items[pos] = item;
    } else {
        items.push(item);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn sample_project(id: &str, root: &str, repo_id: Option<serde_json::Value>) -> ProjectShell {
        ProjectShell {
            id: id.to_string(),
            title: id.to_string(),
            workspace_root: root.to_string(),
            repository_identity: repo_id,
            default_model_selection: None,
            pinned_at: None,
            archived_at: None,
            created_at: None,
            updated_at: None,
            extra: BTreeMap::new(),
        }
    }

    fn sample_thread(id: &str, project_id: &str, status: &str) -> ThreadShell {
        ThreadShell {
            id: id.to_string(),
            project_id: project_id.to_string(),
            title: format!("Thread {id}"),
            provider_instance_id: None,
            model_selection: None,
            runtime_mode: None,
            interaction_mode: None,
            branch: None,
            worktree_path: None,
            lineage: zxcz_wire::ThreadLineage::default(),
            status: status.to_string(),
            activity_run_status: None,
            active_run_id: None,
            latest_run_id: None,
            pending_runtime_request: None,
            latest_visible_message: None,
            has_actionable_proposed_plan: false,
            item_count: 0,
            visible_item_count: 0,
            created_at: None,
            updated_at: Some("2026-12-09T00:00:00Z".to_string()),
            archived_at: None,
            settled_override: None,
            settled_at: None,
            pinned_at: None,
            snoozed_until: None,
            last_visited_at: None,
            deleted_at: None,
            last_error: None,
            remote_stop_status: None,
            title_regeneration: None,
            tags: Vec::new(),
            extra: BTreeMap::new(),
        }
    }

    #[test]
    fn ignores_stale_sequence_and_retains_repo_identity() {
        let mut store = ShellStore::new();
        store.mark_synchronizing();
        let snap = ShellSnapshot {
            schema_version: 1,
            snapshot_sequence: 10,
            projects: vec![sample_project(
                "p1",
                "/repo",
                Some(serde_json::json!({"canonicalKey": "github:a/b"})),
            )],
            threads: vec![sample_thread("t1", "p1", "running")],
            archived_threads: Vec::new(),
            older_settled: None,
        };
        store.apply_item(ShellStreamItem::Snapshot {
            snapshot: snap,
            resolved_repository_identity_roots: None,
        });
        assert_eq!(store.status(), &SyncStatus::Synchronizing);

        // Stale seq 10 ignored
        let stale = store.apply_item(ShellStreamItem::ThreadRemoved {
            sequence: 10,
            location: "active".to_string(),
            thread_id: "t1".to_string(),
        });
        assert!(!stale.changed);
        assert_eq!(store.snapshot().unwrap().threads.len(), 1);

        // Project update with null repositoryIdentity retains previous identity for same root
        store.apply_item(ShellStreamItem::ProjectUpdated {
            sequence: 11,
            project: sample_project("p1", "/repo", None),
        });
        assert_eq!(
            store.snapshot().unwrap().projects[0].repository_identity,
            Some(serde_json::json!({"canonicalKey": "github:a/b"}))
        );

        let sync_res = store.apply_item(ShellStreamItem::Synchronized);
        assert!(sync_res.became_live);
        assert_eq!(store.status(), &SyncStatus::Live);

        let vm = store.view_model();
        assert_eq!(vm.hud.active_run_count, 1);
        assert_eq!(vm.threads.len(), 1);
    }

    #[test]
    fn thread_updated_archive_location_removes_from_active() {
        let mut store = ShellStore::from_cached(ShellSnapshot {
            schema_version: 1,
            snapshot_sequence: 5,
            projects: vec![sample_project("p1", "/repo", None)],
            threads: vec![sample_thread("t1", "p1", "idle")],
            archived_threads: Vec::new(),
            older_settled: None,
        });
        store.apply_item(ShellStreamItem::ThreadUpdated {
            sequence: 6,
            location: "archived".to_string(),
            thread: sample_thread("t1", "p1", "idle"),
        });
        assert!(store.snapshot().unwrap().threads.is_empty());
        assert_eq!(store.snapshot_sequence(), Some(6));
    }

    #[test]
    fn sidebar_view_model_propagates_thread_worktree_path() {
        let mut wt_thread = sample_thread("t-wt", "p1", "idle");
        wt_thread.branch = Some("feat/worktree".to_string());
        wt_thread.worktree_path = Some("/repo/.worktrees/feat".to_string());
        let root_thread = sample_thread("t-root", "p1", "idle");

        let store = ShellStore::from_cached(ShellSnapshot {
            schema_version: 1,
            snapshot_sequence: 1,
            projects: vec![sample_project("p1", "/repo", None)],
            threads: vec![wt_thread, root_thread],
            archived_threads: Vec::new(),
            older_settled: None,
        });
        let vm = store.view_model();
        let wt_row = vm.threads.iter().find(|t| t.id == "t-wt").unwrap();
        let root_row = vm.threads.iter().find(|t| t.id == "t-root").unwrap();
        assert_eq!(wt_row.worktree_path.as_deref(), Some("/repo/.worktrees/feat"));
        assert_eq!(wt_row.branch.as_deref(), Some("feat/worktree"));
        assert_eq!(root_row.worktree_path, None);
    }

    #[test]
    fn no_op_thread_updated_advances_sequence_without_marking_changed() {
        let mut store = ShellStore::from_cached(ShellSnapshot {
            schema_version: 1,
            snapshot_sequence: 5,
            projects: vec![sample_project("p1", "/repo", None)],
            threads: vec![sample_thread("t1", "p1", "idle")],
            archived_threads: Vec::new(),
            older_settled: None,
        });
        store.apply_item(ShellStreamItem::Synchronized);
        let outcome = store.apply_item(ShellStreamItem::ThreadUpdated {
            sequence: 6,
            location: "active".to_string(),
            thread: sample_thread("t1", "p1", "idle"),
        });
        assert!(!outcome.changed);
        assert_eq!(store.snapshot_sequence(), Some(6));
    }

    #[test]
    fn shell_tracks_pending_request_summary_and_emits_resolved_events() {
        let mut store = ShellStore::new();
        let initial = ShellSnapshot {
            schema_version: 1,
            snapshot_sequence: 1,
            projects: vec![sample_project("p1", "/repo", None)],
            threads: vec![sample_thread("t1", "p1", "running")],
            archived_threads: Vec::new(),
            older_settled: None,
        };
        store.apply_item(ShellStreamItem::Snapshot {
            snapshot: initial,
            resolved_repository_identity_roots: None,
        });
        assert!(store.drain_attention_events().is_empty());

        // Thread receives a pending approval request.
        let mut with_req = sample_thread("t1", "p1", "waiting");
        with_req.title = "Deploy Check".to_string();
        with_req.pending_runtime_request = Some(zxcz_wire::PendingRuntimeRequestSummary {
            id: "req-42".to_string(),
            kind: "command_approval".to_string(),
            created_at: "2026-12-21T02:00:00Z".to_string(),
            title: Some("Run migration".to_string()),
            summary: Some("Execute\nsqlx migrate run".to_string()),
            response_capability: Some("live".to_string()),
            blocking: Some(true),
            user_only: Some(false),
        });
        store.apply_item(ShellStreamItem::ThreadUpdated {
            sequence: 2,
            location: "active".to_string(),
            thread: with_req,
        });
        let vm = store.view_model();
        let req = vm.threads[0].pending_request.as_ref().expect("pending_request on shell row");
        assert_eq!(req.id, "req-42");
        assert_eq!(req.kind, "command_approval");
        assert_eq!(req.title, "Run migration");
        assert_eq!(req.summary.as_deref(), Some("Execute sqlx migrate run"));
        assert_eq!(req.response_capability, "live");

        let events = store.drain_attention_events();
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            AttentionEvent::RequestPending { thread_id, thread_title, request }
                if thread_id == "t1" && thread_title == "Deploy Check" && request.id == "req-42"
        ));

        // Request is resolved -> emits RequestResolved.
        let resolved_thread = sample_thread("t1", "p1", "running");
        store.apply_item(ShellStreamItem::ThreadUpdated {
            sequence: 3,
            location: "active".to_string(),
            thread: resolved_thread,
        });
        let resolved_events = store.drain_attention_events();
        assert_eq!(
            resolved_events,
            vec![AttentionEvent::RequestResolved {
                thread_id: "t1".to_string(),
                request_id: "req-42".to_string(),
            }]
        );
        assert!(store.view_model().threads[0].pending_request.is_none());
    }
}

fn single_line_summary(raw: &str, max_chars: usize) -> Option<String> {
    let collapsed: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() > max_chars {
        Some(format!("{}…", trimmed.chars().take(max_chars).collect::<String>()))
    } else {
        Some(trimmed.to_string())
    }
}

fn build_shell_pending_request(t: &ThreadShell) -> Option<ShellPendingRequest> {
    let req = t.pending_runtime_request.as_ref()?;
    if req.kind == "auth_refresh" {
        return None;
    }
    let default_title = match req.kind.as_str() {
        "user_input" | "user-input" | "question" => "Input required",
        _ => "Approval required",
    };
    let title = req
        .title
        .as_deref()
        .and_then(|s| single_line_summary(s, 80))
        .unwrap_or_else(|| default_title.to_string());
    let summary = req
        .summary
        .as_deref()
        .and_then(|s| single_line_summary(s, 140))
        .or_else(|| {
            t.latest_visible_message
                .as_ref()
                .and_then(|m| single_line_summary(&m.text, 140))
        });
    let response_capability = req
        .response_capability
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| {
            if req.user_only == Some(true) {
                "user_only".to_string()
            } else {
                "live".to_string()
            }
        });
    Some(ShellPendingRequest {
        id: req.id.clone(),
        kind: req.kind.clone(),
        title,
        summary,
        response_capability,
    })
}

fn collect_active_requests(snap: &ShellSnapshot) -> HashMap<String, ShellPendingRequest> {
    let mut map = HashMap::new();
    for t in &snap.threads {
        if t.deleted_at.is_some() || t.archived_at.is_some() {
            continue;
        }
        if let Some(req) = build_shell_pending_request(t) {
            map.insert(t.id.clone(), req);
        }
    }
    map
}
