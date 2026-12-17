use std::sync::{Arc, Mutex};
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use t3_wire::{DomainEvent, ProjectedTurnItem, ThreadProjection, ThreadStreamItem};

use crate::shell::SyncStatus;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptRow {
    pub position: usize,
    pub item_id: String,
    pub item_type: String,
    pub ordinal: i64,
    pub run_id: Option<String>,
    pub status: Option<String>,
    pub streaming: bool,
    pub title: Option<String>,
    pub text: Option<String>,
    pub detail: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingQuestionOption {
    pub label: String,
    pub description: String,
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    pub options: Vec<PendingQuestionOption>,
    pub multi_select: bool,
    pub allow_custom_answer: bool,
    pub initial_answer: Option<String>,
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingRequestCard {
    pub request_id: String,
    pub thread_id: String,
    pub kind: String,
    pub prompt: Option<String>,
    pub reason: Option<String>,
    pub response_capability: String,
    pub created_at: String,
    pub options: Vec<String>,
    pub questions: Vec<PendingQuestion>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadDetailViewModel {
    pub visit_id: u64,
    pub thread_id: String,
    pub title: String,
    pub status: SyncStatus,
    pub sequence: Option<u64>,
    pub active_run_id: Option<String>,
    pub active_run_status: Option<String>,
    pub model_label: Option<String>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub latest_run_output_chars: u64,
    pub rows: Vec<TranscriptRow>,
    pub pending_requests: Vec<PendingRequestCard>,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadApplyOutcome {
    pub changed: bool,
    pub became_live: bool,
    pub unknown_event_count: u32,
}

#[derive(Debug, Clone)]
pub struct CachedThreadSeed {
    pub sequence: u64,
    pub projection: ThreadProjection,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
    pub latest_local_turn_ordinal: Option<i64>,
}

/// One user selection on one supervisor, including selections of the same thread.
#[derive(Debug, Clone)]
pub struct ThreadVisit {
    clock: Arc<Mutex<u64>>,
    id: u64,
}

impl ThreadVisit {
    pub(crate) fn reserve(clock: &Arc<Mutex<u64>>) -> Self {
        Self::reserve_checked(clock, None).expect("unconditional visit reservation")
    }

    pub(crate) fn reserve_checked(clock: &Arc<Mutex<u64>>, expected: Option<u64>) -> Option<Self> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let mut current = clock.lock().unwrap_or_else(|e| e.into_inner());
        if expected.is_some_and(|expected| expected == 0 || *current != expected) {
            return None;
        }
        *current = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        Some(Self { clock: Arc::clone(clock), id: *current })
    }

    pub fn id(&self) -> u64 { self.id }

    pub(crate) fn belongs_to(&self, clock: &Arc<Mutex<u64>>) -> bool {
        Arc::ptr_eq(&self.clock, clock)
    }

    pub fn is_current(&self) -> bool { self.commit(|| ()).is_some() }

    // Linearize reservation with replacing the active store/accepting a subscription. No I/O here.
    pub(crate) fn commit<T>(&self, apply: impl FnOnce() -> T) -> Option<T> {
        let current = self.clock.lock().unwrap_or_else(|e| e.into_inner());
        (*current == self.id).then(apply)
    }
}

#[derive(Debug, Clone, Default)]
struct RunOutputCharCounter {
    by_run: HashMap<String, u64>,
    by_item: HashMap<String, (String, u64)>,
    #[cfg(test)]
    full_rebuilds: u64,
}

impl RunOutputCharCounter {
    fn from_visible_items(rows: &[ProjectedTurnItem]) -> Self {
        let mut counter = Self::default();
        counter.rebuild(rows);
        counter
    }

    fn rebuild(&mut self, rows: &[ProjectedTurnItem]) {
        self.by_run.clear();
        self.by_item.clear();
        for row in rows {
            self.update_item(&row.source_item_id, &row.item);
        }
        #[cfg(test)]
        {
            self.full_rebuilds += 1;
        }
    }

    fn update_item(&mut self, source_item_id: &str, item: &Value) {
        self.remove_item(source_item_id);
        if let Some((run_id, count)) = item_output_chars(item) {
            let run_id_owned = run_id.to_string();
            self.by_item
                .insert(source_item_id.to_string(), (run_id_owned.clone(), count));
            *self.by_run.entry(run_id_owned).or_insert(0) += count;
        }
    }

    fn remove_item(&mut self, source_item_id: &str) {
        if let Some((prev_run, prev_count)) = self.by_item.remove(source_item_id)
            && let Some(total) = self.by_run.get_mut(&prev_run)
        {
            *total = total.saturating_sub(prev_count);
            if *total == 0 {
                self.by_run.remove(&prev_run);
            }
        }
    }

    fn count_for_run(&self, run_id: &str) -> u64 {
        self.by_run.get(run_id).copied().unwrap_or(0)
    }
}

fn item_output_chars(item: &Value) -> Option<(&str, u64)> {
    let item_type = str_field(item, "type")?;
    let text = match item_type {
        "assistant_message" | "reasoning" => str_field(item, "text"),
        "proposed_plan" => str_field(item, "markdown"),
        _ => return None,
    };
    let run_id = str_field(item, "runId")?;
    let detail = str_field(item, "detail");
    let count = text.map_or(0, |s| s.chars().count()) as u64
        + detail.map_or(0, |s| s.chars().count()) as u64;
    Some((run_id, count))
}

enum VisibleItemsMutation {
    None,
    Upserted(usize),
    Removed(String),
    Rebuilt,
}

/// Exact Rust port of `packages/client-runtime/src/state/orchestrationV2Projection.ts`
/// + `orchestrationV2Timeline.ts` + `orchestrationV2DedupedBodies.ts`.
#[derive(Debug, Clone)]
pub struct ThreadStore {
    pub(crate) visit: Option<ThreadVisit>,
    thread_id: String,
    projection: Option<ThreadProjection>,
    run_output_chars: RunOutputCharCounter,
    last_sequence: Option<u64>,
    status: SyncStatus,
    awaiting_completion: bool,
    has_more_history: bool,
    history_cursor: Option<String>,
    latest_local_turn_ordinal: Option<i64>,
}

impl ThreadStore {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            visit: None,
            thread_id: thread_id.into(),
            projection: None,
            run_output_chars: RunOutputCharCounter::default(),
            last_sequence: None,
            status: SyncStatus::Empty,
            awaiting_completion: false,
            has_more_history: false,
            history_cursor: None,
            latest_local_turn_ordinal: None,
        }
    }

    pub fn from_cached(thread_id: impl Into<String>, mut seed: CachedThreadSeed) -> Self {
        restore_snapshot_bodies(&mut seed.projection);
        let run_output_chars =
            RunOutputCharCounter::from_visible_items(&seed.projection.visible_turn_items);
        Self {
            visit: None,
            thread_id: thread_id.into(),
            projection: Some(seed.projection),
            run_output_chars,
            last_sequence: Some(seed.sequence),
            status: SyncStatus::Cached,
            awaiting_completion: false,
            has_more_history: seed.has_more_history,
            history_cursor: seed.history_cursor,
            latest_local_turn_ordinal: seed.latest_local_turn_ordinal,
        }
    }

    pub fn has_more_history(&self) -> bool {
        self.has_more_history
    }

    pub fn history_cursor(&self) -> Option<&str> {
        self.history_cursor.as_deref()
    }

    pub fn latest_local_turn_ordinal(&self) -> Option<i64> {
        self.latest_local_turn_ordinal
    }

    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    pub fn projection(&self) -> Option<&ThreadProjection> {
        self.projection.as_ref()
    }

    pub(crate) fn diff_turn_count_for(&self, thread_id: &str) -> Option<u64> {
        if self.thread_id != thread_id {
            return None;
        }
        let projection = self.projection.as_ref()?;
        let completed: HashSet<&str> = projection
            .runs
            .iter()
            .filter(|run| str_field(run, "status") == Some("completed"))
            .filter_map(|run| str_field(run, "id"))
            .collect();
        // A non-Git thread folder can still have changes in its nested repositories.
        projection
            .checkpoints
            .iter()
            .filter(|checkpoint| {
                matches!(str_field(checkpoint, "status"), Some("ready" | "missing"))
                    && str_field(checkpoint, "runId").is_some_and(|id| completed.contains(id))
            })
            .filter_map(|checkpoint| checkpoint.get("appRunOrdinal")?.as_u64())
            .filter(|ordinal| *ordinal > 0)
            .max()
    }

    pub fn last_sequence(&self) -> Option<u64> {
        self.last_sequence
    }

    pub fn status(&self) -> &SyncStatus {
        &self.status
    }

    pub fn mark_synchronizing(&mut self) {
        self.awaiting_completion = true;
        self.status = SyncStatus::Synchronizing;
    }

    pub fn mark_disconnected(&mut self) {
        self.awaiting_completion = false;
        self.status = if self.projection.is_some() {
            SyncStatus::Cached
        } else {
            SyncStatus::Empty
        };
    }

    pub fn mark_error(&mut self, err: impl Into<String>) {
        self.awaiting_completion = false;
        self.status = SyncStatus::Error(err.into());
    }

    pub fn apply_stream_item(
        &mut self,
        item: ThreadStreamItem,
    ) -> Result<ThreadApplyOutcome, serde_json::Error> {
        match item {
            ThreadStreamItem::Synchronized => {
                self.awaiting_completion = false;
                if self.projection.is_some() {
                    let was_live = self.status == SyncStatus::Live;
                    self.status = SyncStatus::Live;
                    return Ok(ThreadApplyOutcome {
                        changed: !was_live,
                        became_live: !was_live,
                        unknown_event_count: 0,
                    });
                }
                Ok(ThreadApplyOutcome {
                    changed: false,
                    became_live: false,
                    unknown_event_count: 0,
                })
            }
            ThreadStreamItem::Snapshot {
                snapshot_sequence,
                projection,
                history_cursor,
                has_more_history,
                latest_local_turn_ordinal,
            } => {
                let mut decoded: ThreadProjection = serde_json::from_str(projection.get())?;
                restore_snapshot_bodies(&mut decoded);
                self.run_output_chars.rebuild(&decoded.visible_turn_items);
                self.projection = Some(decoded);
                self.last_sequence = Some(snapshot_sequence);
                self.history_cursor = history_cursor;
                self.has_more_history = has_more_history;
                self.latest_local_turn_ordinal = latest_local_turn_ordinal;
                let prev = self.status.clone();
                self.status = if self.awaiting_completion {
                    SyncStatus::Synchronizing
                } else {
                    SyncStatus::Live
                };
                Ok(ThreadApplyOutcome {
                    changed: true,
                    became_live: prev != SyncStatus::Live && self.status == SyncStatus::Live,
                    unknown_event_count: 0,
                })
            }
            ThreadStreamItem::Event {
                sequence, event, ..
            } => {
                if self.last_sequence.is_some_and(|s| sequence <= s) {
                    return Ok(ThreadApplyOutcome {
                        changed: false,
                        became_live: false,
                        unknown_event_count: 0,
                    });
                }
                let domain_event: DomainEvent = serde_json::from_str(event.get())?;
                let partial_timeline = self.has_more_history;
                let latest_local = self.latest_local_turn_ordinal;
                let unknown = if let Some(proj) = self.projection.as_mut() {
                    let (recognized, mutation) = apply_domain_event_tracked(
                        proj,
                        &domain_event,
                        partial_timeline,
                        latest_local,
                    );
                    match mutation {
                        VisibleItemsMutation::None => {}
                        VisibleItemsMutation::Upserted(idx) => {
                            if let Some(row) = proj.visible_turn_items.get(idx) {
                                self.run_output_chars
                                    .update_item(&row.source_item_id, &row.item);
                            }
                        }
                        VisibleItemsMutation::Removed(item_id) => {
                            self.run_output_chars.remove_item(&item_id);
                        }
                        VisibleItemsMutation::Rebuilt => {
                            self.run_output_chars.rebuild(&proj.visible_turn_items);
                        }
                    }
                    !recognized
                } else {
                    false
                };
                self.last_sequence = Some(sequence);
                if !self.awaiting_completion {
                    self.status = SyncStatus::Live;
                }
                Ok(ThreadApplyOutcome {
                    changed: true,
                    became_live: false,
                    unknown_event_count: u32::from(unknown),
                })
            }
            ThreadStreamItem::UnknownEvent { sequence, .. } => {
                if self.last_sequence.is_none_or(|s| sequence > s) {
                    self.last_sequence = Some(sequence);
                }
                Ok(ThreadApplyOutcome {
                    changed: false,
                    became_live: false,
                    unknown_event_count: 1,
                })
            }
            ThreadStreamItem::Unknown { .. } => Ok(ThreadApplyOutcome {
                changed: false,
                became_live: false,
                unknown_event_count: 1,
            }),
        }
    }

    pub fn view_model(&self) -> ThreadDetailViewModel {
        let visit_id = self.visit.as_ref().map_or(0, ThreadVisit::id);
        let Some(proj) = &self.projection else {
            return ThreadDetailViewModel {
                visit_id,
                thread_id: self.thread_id.clone(),
                title: String::new(),
                status: self.status.clone(),
                sequence: self.last_sequence,
                active_run_id: None,
                active_run_status: None,
                model_label: None,
                runtime_mode: None,
                interaction_mode: None,
                branch: None,
                worktree_path: None,
                latest_run_output_chars: 0,
                rows: Vec::new(),
                pending_requests: Vec::new(),
                has_more_history: self.has_more_history,
                history_cursor: self.history_cursor.clone(),
            };
        };

        let title = str_field(&proj.thread, "title").unwrap_or("").to_string();
        let runtime_mode = str_field(&proj.thread, "runtimeMode").map(ToString::to_string);
        let interaction_mode = str_field(&proj.thread, "interactionMode").map(ToString::to_string);
        let branch = str_field(&proj.thread, "branch").map(ToString::to_string);
        let worktree_path = str_field(&proj.thread, "worktreePath").map(ToString::to_string);
        let model_label = proj
            .thread
            .get("modelSelection")
            .and_then(|ms| str_field(ms, "model"))
            .map(ToString::to_string);

        let active_run = proj.runs.iter().rev().find(|r| {
            matches!(
                str_field(r, "status"),
                Some("preparing" | "queued" | "starting" | "running" | "waiting")
            )
        });
        let active_run_id = active_run
            .and_then(|r| str_field(r, "id"))
            .map(ToString::to_string);
        let active_run_status = active_run
            .and_then(|r| str_field(r, "status"))
            .map(ToString::to_string);

        let target_run_id = active_run_id
            .as_deref()
            .or_else(|| proj.runs.last().and_then(|r| str_field(r, "id")));
        let latest_run_output_chars =
            target_run_id.map_or(0, |id| self.run_output_chars.count_for_run(id));
        let rows: Vec<TranscriptRow> = proj
            .visible_turn_items
            .iter()
            .map(project_transcript_row)
            .collect();

        // Build lookup of approval_request / user_input_request items to enrich pending runtimeRequests.
        let mut item_by_req_id: HashMap<&str, &Value> = HashMap::new();
        for item in &proj.turn_items {
            if let Some(req_id) = str_field(item, "requestId") {
                item_by_req_id.insert(req_id, item);
            }
        }

        let mut pending_requests = Vec::new();
        for req in &proj.runtime_requests {
            if str_field(req, "status") != Some("pending") {
                continue;
            }
            let Some(req_id) = str_field(req, "id") else {
                continue;
            };
            let kind = str_field(req, "kind").unwrap_or("unknown").to_string();
            let cap = req
                .get("responseCapability")
                .and_then(|c| str_field(c, "type"))
                .unwrap_or("live")
                .to_string();
            let created_at = str_field(req, "createdAt").unwrap_or("").to_string();
            let item = item_by_req_id.get(req_id).copied();
            let prompt = item
                .and_then(|i| str_field(i, "prompt").or_else(|| str_field(i, "summary")))
                .map(ToString::to_string);
            let reason = item
                .and_then(|i| str_field(i, "reason"))
                .map(ToString::to_string);
            let options = item
                .and_then(|i| i.get("options"))
                .and_then(|o| o.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|opt| str_field(opt, "label").or_else(|| opt.as_str()))
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let questions = item
                .and_then(|i| i.get("questions"))
                .or_else(|| req.get("questions"))
                .and_then(Value::as_array)
                .map(|arr| parse_pending_questions(arr))
                .unwrap_or_default();
            pending_requests.push(PendingRequestCard {
                request_id: req_id.to_string(),
                thread_id: self.thread_id.clone(),
                kind,
                prompt,
                reason,
                response_capability: cap,
                created_at,
                options,
                questions,
            });
        }

        ThreadDetailViewModel {
            visit_id,
            thread_id: self.thread_id.clone(),
            title,
            status: self.status.clone(),
            sequence: self.last_sequence,
            active_run_id,
            active_run_status,
            model_label,
            runtime_mode,
            interaction_mode,
            branch,
            worktree_path,
            latest_run_output_chars,
            rows,
            pending_requests,
            has_more_history: self.has_more_history,
            history_cursor: self.history_cursor.clone(),
        }
    }
}

fn parse_pending_questions(raw_questions: &[Value]) -> Vec<PendingQuestion> {
    raw_questions
        .iter()
        .filter_map(|q| {
            let id = str_field(q, "id")?.trim();
            if id.is_empty() {
                return None;
            }
            let header = str_field(q, "header").unwrap_or("").to_string();
            let question = str_field(q, "question").unwrap_or("").to_string();
            let options = q
                .get("options")
                .and_then(Value::as_array)
                .map(|opts| {
                    opts.iter()
                        .filter_map(|opt| {
                            let label = str_field(opt, "label")?.to_string();
                            let description =
                                str_field(opt, "description").unwrap_or("").to_string();
                            let value = str_field(opt, "value").map(ToString::to_string);
                            Some(PendingQuestionOption {
                                label,
                                description,
                                value,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let multi_select = q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false);
            let allow_custom_answer = q
                .get("allowCustomAnswer")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let initial_answer = str_field(q, "initialAnswer").map(ToString::to_string);
            let required = q.get("required").and_then(Value::as_bool).unwrap_or(true);
            Some(PendingQuestion {
                id: id.to_string(),
                header,
                question,
                options,
                multi_select,
                allow_custom_answer,
                initial_answer,
                required,
            })
        })
        .collect()
}

fn project_transcript_row(row: &ProjectedTurnItem) -> TranscriptRow {
    let item = &row.item;
    let item_type = str_field(item, "type").unwrap_or("unknown").to_string();
    let text = match item_type.as_str() {
        "user_message" | "assistant_message" | "reasoning" => {
            str_field(item, "text").map(ToString::to_string)
        }
        "proposed_plan" => str_field(item, "markdown").map(ToString::to_string),
        "command_execution" => str_field(item, "input").map(ToString::to_string),
        "system_notice" | "run_interrupt_request" | "run_interrupt_result" => {
            str_field(item, "message").map(ToString::to_string)
        }
        "error" => item
            .get("failure")
            .and_then(|f| str_field(f, "message"))
            .map(ToString::to_string),
        "subagent" => str_field(item, "prompt").map(ToString::to_string),
        _ => str_field(item, "summary")
            .or_else(|| str_field(item, "text"))
            .or_else(|| str_field(item, "message"))
            .map(ToString::to_string),
    };
    let detail = match item_type.as_str() {
        "command_execution" => str_field(item, "output").map(ToString::to_string),
        "subagent" => str_field(item, "result")
            .or_else(|| str_field(item, "progress"))
            .map(ToString::to_string),
        _ => str_field(item, "detail").map(ToString::to_string),
    };
    TranscriptRow {
        position: row.position,
        item_id: row.source_item_id.clone(),
        item_type,
        ordinal: item.get("ordinal").and_then(Value::as_i64).unwrap_or(0),
        run_id: str_field(item, "runId").map(ToString::to_string),
        status: str_field(item, "status").map(ToString::to_string),
        streaming: item
            .get("streaming")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        title: str_field(item, "title")
            .or_else(|| str_field(item, "fileName"))
            .map(ToString::to_string),
        text,
        detail,
        created_at: str_field(item, "createdAt").map(ToString::to_string),
        updated_at: str_field(item, "updatedAt").map(ToString::to_string),
    }
}

/// Applies one `OrchestrationV2DomainEvent` directly onto `projection`, matching
/// `applyOrchestrationV2ProjectionEvent` from `packages/client-runtime/src/state/orchestrationV2Projection.ts`.
/// Returns `true` if the event type was recognized, `false` for forward-compatible unknown event types.
pub fn apply_domain_event(projection: &mut ThreadProjection, event: &DomainEvent) -> bool {
    apply_domain_event_with_options(projection, event, false, None)
}

pub fn apply_domain_event_with_options(
    projection: &mut ThreadProjection,
    event: &DomainEvent,
    partial_timeline: bool,
    latest_local_turn_ordinal: Option<i64>,
) -> bool {
    apply_domain_event_tracked(projection, event, partial_timeline, latest_local_turn_ordinal).0
}

fn apply_domain_event_tracked(
    projection: &mut ThreadProjection,
    event: &DomainEvent,
    partial_timeline: bool,
    latest_local_turn_ordinal: Option<i64>,
) -> (bool, VisibleItemsMutation) {
    let proj_thread_id = str_field(&projection.thread, "id").unwrap_or("");
    if event.thread_id != proj_thread_id {
        return (true, VisibleItemsMutation::None);
    }

    let bump_updated_at = !matches!(
        event.event_type.as_str(),
        "thread.visited" | "thread.tags-updated" | "thread.marked-unread" | "thread.visit-recorded"
    );
    if bump_updated_at {
        projection.updated_at = event.occurred_at.clone();
    }

    let mut mutation = VisibleItemsMutation::None;
    let recognized = match event.event_type.as_str() {
        "thread.created"
        | "thread.archived"
        | "thread.unarchived"
        | "thread.deleted"
        | "thread.settled"
        | "thread.unsettled"
        | "thread.snoozed"
        | "thread.unsnoozed"
        | "thread.auto-settle-set"
        | "thread.pinned"
        | "thread.unpinned"
        | "thread.pin-reordered"
        | "thread.active-reordered"
        | "thread.metadata-updated"
        | "thread.pull-request-synced"
        | "thread.watch-updated"
        | "thread.issue-synced"
        | "thread.runtime-mode-updated"
        | "thread.interaction-mode-updated"
        | "thread.model-selection-updated"
        | "thread.provider-switched"
        | "thread.guest-share-updated"
        | "thread.visited"
        | "thread.tags-updated"
        | "thread.marked-unread" => {
            projection.thread = event.payload.clone();
            true
        }
        "thread.visit-recorded" => {
            if let (Some(thread_obj), Some(visit_obj)) =
                (projection.thread.as_object_mut(), event.payload.as_object())
            {
                if let Some(last_visited) = visit_obj.get("lastVisitedAt") {
                    thread_obj.insert("lastVisitedAt".to_string(), last_visited.clone());
                }
                if let Some(opens) = visit_obj.get("opens") {
                    thread_obj.insert("opens".to_string(), opens.clone());
                }
            }
            true
        }
        "thread.pull-request-link-updated" => {
            if let Some(thread_obj) = projection.thread.as_object_mut() {
                if let Some(links) = event.payload.get("pullRequests") {
                    thread_obj.insert("pullRequests".to_string(), links.clone());
                }
                if let Some(linked) = event.payload.get("linkedPullRequest") {
                    thread_obj.insert("linkedPullRequest".to_string(), linked.clone());
                }
            }
            true
        }
        "run.created" | "run.updated" => {
            let mut run = event.payload.clone();
            let run_id = str_field(&run, "id").unwrap_or("").to_string();
            let known = projection
                .runs
                .iter()
                .find(|r| str_field(r, "id") == Some(run_id.as_str()));
            let was_queued = known.and_then(|r| str_field(r, "status")) == Some("queued");
            if run.get("output").is_none()
                && let Some(known_out) = known.and_then(|r| r.get("output")).cloned()
                && let Some(obj) = run.as_object_mut()
            {
                obj.insert("output".to_string(), known_out);
            }
            let new_status_not_queued = str_field(&run, "status") != Some("queued");
            upsert_by_id(&mut projection.runs, run);
            if refresh_active_visible_turn_items(projection) {
                mutation = VisibleItemsMutation::Rebuilt;
            }
            if was_queued && new_status_not_queued {
                restore_queued_user_items(projection, Some(run_id.as_str()));
            }
            true
        }
        "run.background-work-cancelled" => {
            if let Some(run_id) = str_field(&event.payload, "runId")
                && let Some(val) = event.payload.get("restartCancelledBackgroundWork").cloned()
                && let Some(run) = projection
                    .runs
                    .iter_mut()
                    .find(|r| str_field(r, "id") == Some(run_id))
                && let Some(obj) = run.as_object_mut()
            {
                obj.insert("restartCancelledBackgroundWork".to_string(), val);
            }
            true
        }
        "run.output-submitted" => {
            if let Some(run_id) = str_field(&event.payload, "runId")
                && let Some(output) = event.payload.get("output").cloned()
                && let Some(run) = projection
                    .runs
                    .iter_mut()
                    .find(|r| str_field(r, "id") == Some(run_id))
                && let Some(obj) = run.as_object_mut()
            {
                obj.insert("output".to_string(), output);
            }
            true
        }
        "run-attempt.created" | "run-attempt.updated" => {
            upsert_by_id(&mut projection.attempts, event.payload.clone());
            if refresh_active_visible_turn_items(projection) {
                mutation = VisibleItemsMutation::Rebuilt;
            }
            true
        }
        "node.updated" => {
            upsert_by_id(&mut projection.nodes, event.payload.clone());
            true
        }
        "subagent.updated" => {
            let mut sub = event.payload.clone();
            if let Some(sub_id) = str_field(&sub, "id").map(ToString::to_string)
                && let Some(prev) = projection
                    .subagents
                    .iter()
                    .find(|s| str_field(s, "id") == Some(sub_id.as_str()))
            {
                restore_subagent_bodies(&mut sub, prev);
            }
            upsert_by_id(&mut projection.subagents, sub);
            true
        }
        "provider-session.attached" | "provider-session.updated" => {
            upsert_by_id(&mut projection.provider_sessions, event.payload.clone());
            true
        }
        "provider-session.detached" => {
            if let Some(sid) = str_field(&event.payload, "providerSessionId") {
                projection
                    .provider_sessions
                    .retain(|s| str_field(s, "id") != Some(sid));
            }
            true
        }
        "provider-thread.updated" => {
            let matches_thread =
                str_field(&event.payload, "appThreadId") == Some(proj_thread_id);
            if matches_thread
                && !is_queued_provider_thread_placeholder(&event.payload)
                && let Some(pt_id) = str_field(&event.payload, "id").map(ToString::to_string)
                && let Some(thread_obj) = projection.thread.as_object_mut()
            {
                thread_obj.insert("activeProviderThreadId".to_string(), Value::String(pt_id));
            }
            upsert_by_id(&mut projection.provider_threads, event.payload.clone());
            true
        }
        "provider-turn.updated" => {
            let mut turn = event.payload.clone();
            if turn.get("tokenUsage").is_none()
                && let Some(tid) = str_field(&turn, "id").map(ToString::to_string)
                && let Some(prev_usage) = projection
                    .provider_turns
                    .iter()
                    .find(|t| str_field(t, "id") == Some(tid.as_str()))
                    .and_then(|t| t.get("tokenUsage"))
                    .cloned()
                && let Some(obj) = turn.as_object_mut()
            {
                obj.insert("tokenUsage".to_string(), prev_usage);
            }
            upsert_by_id(&mut projection.provider_turns, turn);
            true
        }
        "runtime-request.updated" => {
            upsert_by_id(&mut projection.runtime_requests, event.payload.clone());
            true
        }
        "message.updated" => {
            upsert_by_id(&mut projection.messages, event.payload.clone());
            true
        }
        "plan.updated" => {
            upsert_by_id(&mut projection.plans, event.payload.clone());
            true
        }
        "turn-item.updated" => {
            let mut payload = event.payload.clone();
            restore_turn_item_bodies_from_projection(&mut payload, projection);
            let item_id = str_field(&payload, "id").unwrap_or("").to_string();
            let existing_idx = projection
                .turn_items
                .iter()
                .rposition(|i| str_field(i, "id") == Some(item_id.as_str()));
            let prev_is_interrupt = existing_idx.is_some_and(|idx| {
                str_field(&projection.turn_items[idx], "type") == Some("run_interrupt_request")
            });
            if partial_timeline
                && existing_idx.is_none()
                && should_drop_missing_partial_turn_item(
                    projection,
                    &payload,
                    latest_local_turn_ordinal,
                )
            {
                return (true, VisibleItemsMutation::None);
            }
            if let Some(idx) = existing_idx {
                if let Some(deferred) = projection.turn_items[idx].get("deferredWork").cloned()
                    && let Some(obj) = payload.as_object_mut()
                {
                    obj.insert("deferredWork".to_string(), deferred);
                }
                projection.turn_items[idx] = payload.clone();
            } else {
                projection.turn_items.push(payload.clone());
            }
            let rebuilt = (str_field(&payload, "type") == Some("run_interrupt_request")
                || prev_is_interrupt)
                && refresh_active_visible_turn_items(projection);
            if is_turn_item_visible(
                &payload,
                &projection.runs,
                &projection.attempts,
                &projection.turn_items,
            ) {
                let inserted_idx = upsert_visible_turn_item(
                    projection,
                    payload,
                    partial_timeline,
                    latest_local_turn_ordinal,
                );
                if rebuilt {
                    mutation = VisibleItemsMutation::Rebuilt;
                } else if let Some(idx) = inserted_idx {
                    mutation = VisibleItemsMutation::Upserted(idx);
                }
            } else {
                let removed = remove_visible_item(&mut projection.visible_turn_items, &item_id);
                if rebuilt {
                    mutation = VisibleItemsMutation::Rebuilt;
                } else if removed {
                    mutation = VisibleItemsMutation::Removed(item_id);
                }
            }
            true
        }
        "checkpoint-scope.created" => {
            upsert_by_id(&mut projection.checkpoint_scopes, event.payload.clone());
            true
        }
        "checkpoint.captured" => {
            upsert_by_id(&mut projection.checkpoints, event.payload.clone());
            true
        }
        "checkpoint.rollback-requested" => true,
        "context-handoff.updated" => {
            upsert_by_id(&mut projection.context_handoffs, event.payload.clone());
            true
        }
        "context-transfer.created" | "context-transfer.updated" => {
            upsert_by_id(&mut projection.context_transfers, event.payload.clone());
            true
        }
        _ => false,
    };
    (recognized, mutation)
}

fn str_field<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    val.get(key).and_then(Value::as_str)
}

fn upsert_by_id(items: &mut Vec<Value>, item: Value) {
    if let Some(id) = str_field(&item, "id")
        && let Some(pos) = items.iter().position(|c| str_field(c, "id") == Some(id))
    {
        items[pos] = item;
        return;
    }
    items.push(item);
}

fn is_queued_provider_thread_placeholder(pt: &Value) -> bool {
    str_field(pt, "status") == Some("not_loaded")
        && pt.get("firstRunOrdinal").is_some_and(Value::is_null)
        && pt.get("nativeThreadRef").is_some_and(Value::is_null)
        && pt.get("providerSessionId").is_some_and(Value::is_null)
}

fn is_held_run(run: &Value) -> bool {
    let status = str_field(run, "status");
    status == Some("queued")
        || (status == Some("cancelled")
            && run.get("startedAt").is_none_or(Value::is_null))
}

pub fn is_turn_item_visible(
    item: &Value,
    runs: &[Value],
    attempts: &[Value],
    items: &[Value],
) -> bool {
    let run_id = str_field(item, "runId");
    if let Some(rid) = run_id {
        if runs
            .iter()
            .any(|r| str_field(r, "id") == Some(rid) && str_field(r, "status") == Some("rolled_back"))
        {
            return false;
        }
        if str_field(item, "type") == Some("user_message")
            && str_field(item, "inputIntent") == Some("queued_turn")
            && runs
                .iter()
                .any(|r| str_field(r, "id") == Some(rid) && is_held_run(r))
        {
            return false;
        }
    }

    if str_field(item, "type") == Some("run_interrupt_result")
        && let (Some(rid), Some(nid)) = (run_id, str_field(item, "nodeId"))
    {
        let superseded = attempts.iter().any(|a| {
            str_field(a, "runId") == Some(rid)
                && str_field(a, "rootNodeId") == Some(nid)
                && str_field(a, "status") == Some("superseded")
        });
        if superseded {
            let has_matching_req = items.iter().any(|cand| {
                str_field(cand, "type") == Some("run_interrupt_request")
                    && str_field(cand, "runId") == Some(rid)
            });
            if !has_matching_req {
                return false;
            }
        }
    }
    true
}

fn refresh_active_visible_turn_items(projection: &mut ThreadProjection) -> bool {
    let mut rolled_back_or_held: HashMap<&str, &str> = HashMap::new();
    for run in &projection.runs {
        let Some(rid) = str_field(run, "id") else {
            continue;
        };
        let status = str_field(run, "status").unwrap_or("");
        if status == "rolled_back" || is_held_run(run) {
            rolled_back_or_held.insert(rid, status);
        } else {
            rolled_back_or_held.remove(rid);
        }
    }

    let mut superseded_roots: HashMap<&str, HashSet<&str>> = HashMap::new();
    for attempt in &projection.attempts {
        if str_field(attempt, "status") != Some("superseded") {
            continue;
        }
        if let (Some(rid), Some(root)) = (str_field(attempt, "runId"), str_field(attempt, "rootNodeId"))
        {
            superseded_roots.entry(rid).or_default().insert(root);
        }
    }

    if rolled_back_or_held.is_empty() && superseded_roots.is_empty() {
        return false;
    }

    let mut interrupt_runs: HashSet<&str> = HashSet::new();
    if !superseded_roots.is_empty() {
        for item in &projection.turn_items {
            if str_field(item, "type") == Some("run_interrupt_request")
                && let Some(rid) = str_field(item, "runId")
            {
                interrupt_runs.insert(rid);
            }
        }
    }

    let mut kept = Vec::with_capacity(projection.visible_turn_items.len());
    let mut removed_any = false;
    for row in &projection.visible_turn_items {
        let keep = if row.visibility != "local" {
            true
        } else {
            let item = &row.item;
            let run_id = str_field(item, "runId");
            let status = run_id.and_then(|rid| rolled_back_or_held.get(rid).copied());
            if status == Some("rolled_back") {
                false
            } else if matches!(status, Some("queued" | "cancelled"))
                && str_field(item, "type") == Some("user_message")
                && str_field(item, "inputIntent") == Some("queued_turn")
            {
                false
            } else if str_field(item, "type") == Some("run_interrupt_result")
                && let (Some(rid), Some(nid)) = (run_id, str_field(item, "nodeId"))
            {
                !(superseded_roots
                    .get(rid)
                    .is_some_and(|roots| roots.contains(nid))
                    && !interrupt_runs.contains(rid))
            } else {
                true
            }
        };
        if keep {
            kept.push(row.clone());
        } else {
            removed_any = true;
        }
    }
    if removed_any {
        renumber_visible(&mut kept);
        projection.visible_turn_items = kept;
    }
    removed_any
}

fn remove_visible_item(rows: &mut Vec<ProjectedTurnItem>, source_item_id: &str) -> bool {
    if let Some(pos) = rows.iter().position(|r| r.source_item_id == source_item_id) {
        rows.remove(pos);
        renumber_visible(rows);
        return true;
    }
    false
}

fn renumber_visible(rows: &mut [ProjectedTurnItem]) {
    for (idx, row) in rows.iter_mut().enumerate() {
        row.position = idx;
    }
}

fn should_drop_missing_partial_turn_item(
    projection: &ThreadProjection,
    item: &Value,
    latest_local_turn_ordinal: Option<i64>,
) -> bool {
    let item_id = str_field(item, "id").unwrap_or("");
    if projection
        .visible_turn_items
        .iter()
        .any(|r| r.source_item_id == item_id)
    {
        return false;
    }
    let item_ordinal = item.get("ordinal").and_then(Value::as_i64).unwrap_or(0);
    let Some(run_id) = str_field(item, "runId") else {
        return is_below_partial_window(projection, item_ordinal, latest_local_turn_ordinal);
    };
    if projection.runs.iter().any(|r| {
        str_field(r, "id") == Some(run_id)
            && matches!(
                str_field(r, "status"),
                Some("preparing" | "queued" | "starting" | "running" | "waiting")
            )
    }) {
        return false;
    }
    if projection.visible_turn_items.iter().any(|r| {
        r.visibility == "local"
            && str_field(&r.item, "runId") == Some(run_id)
            && r.item.get("ordinal").and_then(Value::as_i64).unwrap_or(0) <= item_ordinal
    }) {
        return false;
    }
    is_below_partial_window(projection, item_ordinal, latest_local_turn_ordinal)
}

fn is_below_partial_window(
    projection: &ThreadProjection,
    item_ordinal: i64,
    latest_local_turn_ordinal: Option<i64>,
) -> bool {
    if let Some(latest) = latest_local_turn_ordinal
        && item_ordinal <= latest
    {
        return true;
    }
    let oldest = projection
        .visible_turn_items
        .iter()
        .filter(|r| r.visibility == "local")
        .filter_map(|r| r.item.get("ordinal").and_then(Value::as_i64))
        .min();
    oldest.is_some_and(|min_ord| item_ordinal < min_ord)
}

fn upsert_visible_turn_item(
    projection: &mut ThreadProjection,
    item: Value,
    partial_timeline: bool,
    latest_local_turn_ordinal: Option<i64>,
) -> Option<usize> {
    let source_item_id = str_field(&item, "id").unwrap_or("").to_string();
    let source_thread_id = str_field(&item, "threadId").unwrap_or("").to_string();
    let item_ordinal = item.get("ordinal").and_then(Value::as_i64).unwrap_or(0);

    let existing_idx = projection
        .visible_turn_items
        .iter()
        .rposition(|r| r.source_item_id == source_item_id);

    if let Some(idx) = existing_idx {
        let prev = &projection.visible_turn_items[idx];
        let prev_ordinal = prev.item.get("ordinal").and_then(Value::as_i64).unwrap_or(0);
        if prev.visibility == "local"
            && prev.source_thread_id == source_thread_id
            && prev_ordinal == item_ordinal
        {
            projection.visible_turn_items[idx].item = item;
            return Some(idx);
        }
    } else if partial_timeline
        && should_drop_missing_partial_turn_item(projection, &item, latest_local_turn_ordinal)
    {
        return None;
    }

    let next_row = ProjectedTurnItem {
        position: 0,
        visibility: "local".to_string(),
        source_thread_id,
        source_item_id: source_item_id.clone(),
        item,
    };

    if let Some(idx) = existing_idx {
        projection.visible_turn_items.remove(idx);
    }

    let insert_pos = projection
        .visible_turn_items
        .iter()
        .position(|row| {
            if row.visibility != "local" {
                return false;
            }
            let row_ord = row.item.get("ordinal").and_then(Value::as_i64).unwrap_or(0);
            row_ord > item_ordinal
                || (row_ord == item_ordinal
                    && row.source_item_id.as_str() > source_item_id.as_str())
        })
        .unwrap_or(projection.visible_turn_items.len());

    projection.visible_turn_items.insert(insert_pos, next_row);
    renumber_visible(&mut projection.visible_turn_items);
    Some(insert_pos)
}

fn restore_queued_user_items(projection: &mut ThreadProjection, run_id_filter: Option<&str>) {
    let candidates: Vec<Value> = projection
        .turn_items
        .iter()
        .filter(|item| {
            let matches_run = run_id_filter.is_none_or(|rid| str_field(item, "runId") == Some(rid));
            matches_run
                && str_field(item, "type") == Some("user_message")
                && str_field(item, "inputIntent") == Some("queued_turn")
                && is_turn_item_visible(
                    item,
                    &projection.runs,
                    &projection.attempts,
                    &projection.turn_items,
                )
        })
        .cloned()
        .collect();
    for item in candidates {
        upsert_visible_turn_item(projection, item, false, None);
    }
}

/// Restores blanked deduped bodies (`textOmitted`, `filesOmitted`, `promptOmitted`, `resultOmitted`)
/// matching `restoreSnapshotBodies` from `@t3tools/shared/orchestrationV2DedupedBodies`.
pub fn restore_snapshot_bodies(projection: &mut ThreadProjection) {
    let messages: HashMap<String, String> = projection
        .messages
        .iter()
        .filter_map(|m| Some((str_field(m, "id")?.to_string(), str_field(m, "text")?.to_string())))
        .collect();
    let checkpoints: HashMap<String, Value> = projection
        .checkpoints
        .iter()
        .filter_map(|c| Some((str_field(c, "id")?.to_string(), c.get("files")?.clone())))
        .collect();
    let subagents: HashMap<String, Value> = projection
        .subagents
        .iter()
        .filter_map(|s| Some((str_field(s, "id")?.to_string(), s.clone())))
        .collect();

    let thread_id = str_field(&projection.thread, "id").unwrap_or("").to_string();
    for item in &mut projection.turn_items {
        restore_item_with_maps(item, &messages, &checkpoints, &subagents);
    }
    for row in &mut projection.visible_turn_items {
        if row.visibility == "local" || row.source_thread_id == thread_id {
            restore_item_with_maps(&mut row.item, &messages, &checkpoints, &subagents);
        }
    }
}

fn restore_turn_item_bodies_from_projection(item: &mut Value, projection: &ThreadProjection) {
    let Some(obj) = item.as_object_mut() else {
        return;
    };
    let item_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    match item_type {
        "user_message" | "assistant_message" => {
            if obj.get("textOmitted").and_then(Value::as_bool) == Some(true)
                && let Some(mid) = obj.get("messageId").and_then(Value::as_str)
                && let Some(text) = projection
                    .messages
                    .iter()
                    .rev()
                    .find(|m| str_field(m, "id") == Some(mid))
                    .and_then(|m| str_field(m, "text"))
            {
                obj.remove("textOmitted");
                obj.insert("text".to_string(), Value::String(text.to_string()));
            }
        }
        "checkpoint" => {
            if obj.get("filesOmitted").and_then(Value::as_bool) == Some(true)
                && let Some(cid) = obj.get("checkpointId").and_then(Value::as_str)
                && let Some(files) = projection
                    .checkpoints
                    .iter()
                    .rev()
                    .find(|c| str_field(c, "id") == Some(cid))
                    .and_then(|c| c.get("files"))
                    .cloned()
            {
                obj.remove("filesOmitted");
                obj.insert("files".to_string(), files);
            }
        }
        "subagent" => {
            let needs_prompt = obj.get("promptOmitted").and_then(Value::as_bool) == Some(true);
            let needs_result = obj.get("resultOmitted").and_then(Value::as_bool) == Some(true);
            if (needs_prompt || needs_result)
                && let Some(sid) = obj.get("subagentId").and_then(Value::as_str)
                && let Some(prev) = projection
                    .subagents
                    .iter()
                    .rev()
                    .find(|s| str_field(s, "id") == Some(sid))
            {
                restore_subagent_obj(obj, prev);
            }
        }
        _ => {}
    }
}

fn restore_item_with_maps(
    item: &mut Value,
    messages: &HashMap<String, String>,
    checkpoints: &HashMap<String, Value>,
    subagents: &HashMap<String, Value>,
) {
    let Some(obj) = item.as_object_mut() else {
        return;
    };
    let item_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    match item_type {
        "user_message" | "assistant_message" => {
            if obj.get("textOmitted").and_then(Value::as_bool) == Some(true)
                && let Some(mid) = obj.get("messageId").and_then(Value::as_str)
                && let Some(text) = messages.get(mid)
            {
                obj.remove("textOmitted");
                obj.insert("text".to_string(), Value::String(text.clone()));
            }
        }
        "checkpoint" => {
            if obj.get("filesOmitted").and_then(Value::as_bool) == Some(true)
                && let Some(cid) = obj.get("checkpointId").and_then(Value::as_str)
                && let Some(files) = checkpoints.get(cid)
            {
                obj.remove("filesOmitted");
                obj.insert("files".to_string(), files.clone());
            }
        }
        "subagent" => {
            let needs_prompt = obj.get("promptOmitted").and_then(Value::as_bool) == Some(true);
            let needs_result = obj.get("resultOmitted").and_then(Value::as_bool) == Some(true);
            if (needs_prompt || needs_result)
                && let Some(sid) = obj.get("subagentId").and_then(Value::as_str)
                && let Some(prev) = subagents.get(sid)
            {
                restore_subagent_obj(obj, prev);
            }
        }
        _ => {}
    }
}

fn restore_subagent_bodies(value: &mut Value, previous: &Value) {
    if let Some(obj) = value.as_object_mut() {
        restore_subagent_obj(obj, previous);
    }
}

fn restore_subagent_obj(obj: &mut Map<String, Value>, previous: &Value) {
    let restore_prompt = obj.get("promptOmitted").and_then(Value::as_bool) == Some(true)
        && previous.get("promptOmitted").and_then(Value::as_bool) != Some(true);
    let restore_result = obj.get("resultOmitted").and_then(Value::as_bool) == Some(true)
        && previous.get("resultOmitted").and_then(Value::as_bool) != Some(true);
    if restore_prompt && let Some(p) = previous.get("prompt").cloned() {
        obj.remove("promptOmitted");
        obj.insert("prompt".to_string(), p);
    }
    if restore_result && let Some(r) = previous.get("result").cloned() {
        obj.remove("resultOmitted");
        obj.insert("result".to_string(), r);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn empty_projection(thread_id: &str) -> ThreadProjection {
        ThreadProjection {
            thread: json!({
                "id": thread_id,
                "title": "Test Thread",
                "runtimeMode": "full-access",
                "interactionMode": "default"
            }),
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
    fn diff_target_uses_completed_checkpoint_ordinals_for_the_requested_thread() {
        let mut store = ThreadStore::new("thread");
        assert_eq!(store.diff_turn_count_for("thread"), None);
        let apply = |store: &mut ThreadStore, frame: Value| {
            let raw = serde_json::value::to_raw_value(&frame).unwrap();
            store.apply_stream_item(ThreadStreamItem::from_raw(raw).unwrap()).unwrap();
        };
        let projection = json!({
            "thread": {"id": "thread"}, "updatedAt": "2026-01-01T00:00:00Z",
            "runs": [
                {"id": "done", "status": "completed"}, {"id": "nested", "status": "completed"},
                {"id": "later", "status": "running"}, {"id": "stopped", "status": "rolled_back"}
            ],
            "checkpoints": [
                {"status": "ready", "runId": "done", "appRunOrdinal": 4},
                {"status": "missing", "runId": "nested", "appRunOrdinal": 6},
                {"status": "ready", "runId": "later", "appRunOrdinal": 7},
                {"status": "ready", "runId": "stopped", "appRunOrdinal": 8},
                {"status": "error", "runId": "done", "appRunOrdinal": 9},
                {"status": "stale", "runId": "done", "appRunOrdinal": 10},
                {"status": "ready", "runId": null, "appRunOrdinal": 11},
                {"status": "ready", "runId": "done", "ordinalWithinScope": 80, "appRunOrdinal": null}
            ]
        });
        apply(&mut store, json!({"kind": "snapshot", "snapshotSequence": 1, "projection": projection,
            "hasMoreHistory": true, "latestLocalTurnOrdinal": 100}));
        assert_eq!(store.diff_turn_count_for("other"), None);
        assert_eq!(store.diff_turn_count_for("thread"), Some(6));
        apply(&mut store, json!({"kind": "event", "sequence": 2, "event": {"type": "run.updated",
            "threadId": "thread", "occurredAt": "2026-01-01T00:00:01Z",
            "payload": {"id": "later", "status": "completed"}}}));
        assert_eq!(store.diff_turn_count_for("thread"), Some(7));
    }

    #[test]
    fn restores_deduped_message_body_and_orders_visible_items() {
        let mut proj = empty_projection("t1");
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "message.updated".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T00:00:01Z".to_string(),
                payload: json!({"id": "m1", "role": "assistant", "text": "Hello Rust!"}),
            },
        );
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "turn-item.updated".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T00:00:02Z".to_string(),
                payload: json!({
                    "id": "item-2",
                    "threadId": "t1",
                    "runId": "r1",
                    "nodeId": "n1",
                    "ordinal": 2,
                    "type": "assistant_message",
                    "messageId": "m1",
                    "text": "",
                    "textOmitted": true,
                    "streaming": false
                }),
            },
        );
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "turn-item.updated".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T00:00:03Z".to_string(),
                payload: json!({
                    "id": "item-1",
                    "threadId": "t1",
                    "runId": "r1",
                    "nodeId": "n1",
                    "ordinal": 1,
                    "type": "user_message",
                    "messageId": "m0",
                    "text": "Hi",
                    "inputIntent": "normal"
                }),
            },
        );

        assert_eq!(proj.visible_turn_items.len(), 2);
        assert_eq!(proj.visible_turn_items[0].source_item_id, "item-1");
        assert_eq!(proj.visible_turn_items[0].position, 0);
        assert_eq!(proj.visible_turn_items[1].source_item_id, "item-2");
        assert_eq!(proj.visible_turn_items[1].position, 1);
        assert_eq!(proj.visible_turn_items[1].item["text"], "Hello Rust!");
        assert!(proj.visible_turn_items[1].item.get("textOmitted").is_none());
    }

    #[test]
    fn hides_queued_user_item_until_run_starts_and_hides_rolled_back_runs() {
        let mut proj = empty_projection("t1");
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "run.created".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T00:00:01Z".to_string(),
                payload: json!({"id": "r1", "status": "queued", "startedAt": null}),
            },
        );
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "turn-item.updated".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T00:00:02Z".to_string(),
                payload: json!({
                    "id": "u1",
                    "threadId": "t1",
                    "runId": "r1",
                    "nodeId": null,
                    "ordinal": 1,
                    "type": "user_message",
                    "inputIntent": "queued_turn",
                    "text": "queued prompt"
                }),
            },
        );
        assert!(proj.visible_turn_items.is_empty());

        // Transition run out of queued -> restores queued user item!
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "run.updated".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T00:00:03Z".to_string(),
                payload: json!({"id": "r1", "status": "running", "startedAt": "2026-12-09T00:00:03Z"}),
            },
        );
        assert_eq!(proj.visible_turn_items.len(), 1);
        assert_eq!(proj.visible_turn_items[0].source_item_id, "u1");

        // Roll back run -> hides again
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "run.updated".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T00:00:04Z".to_string(),
                payload: json!({"id": "r1", "status": "rolled_back", "startedAt": "2026-12-09T00:00:03Z"}),
            },
        );
        assert!(proj.visible_turn_items.is_empty());
    }

    #[test]
    fn visited_event_does_not_bump_updated_at() {
        let mut proj = empty_projection("t1");
        apply_domain_event(
            &mut proj,
            &DomainEvent {
                event_type: "thread.visit-recorded".to_string(),
                thread_id: "t1".to_string(),
                occurred_at: "2026-12-09T01:00:00Z".to_string(),
                payload: json!({"lastVisitedAt": "2026-12-09T01:00:00Z"}),
            },
        );
        assert_eq!(proj.updated_at, "2026-12-09T00:00:00Z");
        assert_eq!(proj.thread["lastVisitedAt"], "2026-12-09T01:00:00Z");
    }

    #[test]
    fn view_model_exposes_worktree_questions_and_current_run_char_count() {
        let mut store = ThreadStore::new("t-detail");
        let projection = json!({
            "thread": {
                "id": "t-detail",
                "title": "Detail",
                "branch": "feat/wt",
                "worktreePath": "/repo/.worktrees/feat-wt"
            },
            "runs": [
                { "id": "r-old", "status": "completed" },
                { "id": "r-active", "status": "running" }
            ],
            "runtimeRequests": [
                {
                    "id": "req-q1",
                    "status": "pending",
                    "kind": "user_input",
                    "createdAt": "2026-12-09T00:00:01Z",
                    "responseCapability": { "type": "live" }
                }
            ],
            "turnItems": [
                {
                    "id": "item-q1",
                    "type": "user_input_request",
                    "requestId": "req-q1",
                    "questions": [
                        {
                            "id": "region",
                            "header": "Region",
                            "question": "Pick deployment region",
                            "options": [
                                { "label": "US East", "description": "Virginia", "value": "us-east-1" },
                                { "label": "EU West", "description": "Ireland", "value": "eu-west-1" }
                            ],
                            "multiSelect": false,
                            "allowCustomAnswer": false,
                            "required": true
                        },
                        {
                            "id": "extras",
                            "header": "Extras",
                            "question": "Optional add-ons",
                            "options": [
                                { "label": "Metrics", "description": "Prometheus" }
                            ],
                            "multiSelect": true,
                            "required": false
                        }
                    ]
                }
            ],
            "visibleTurnItems": [
                {
                    "position": 0,
                    "visibility": "visible",
                    "sourceThreadId": "t-detail",
                    "sourceItemId": "old-msg",
                    "item": {
                        "id": "old-msg",
                        "type": "assistant_message",
                        "runId": "r-old",
                        "ordinal": 1,
                        "text": "Historical output that must not be counted in active run"
                    }
                },
                {
                    "position": 1,
                    "visibility": "visible",
                    "sourceThreadId": "t-detail",
                    "sourceItemId": "cur-msg",
                    "item": {
                        "id": "cur-msg",
                        "type": "assistant_message",
                        "runId": "r-active",
                        "ordinal": 2,
                        "text": "Hello!"
                    }
                }
            ],
            "updatedAt": "2026-12-09T00:00:01Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: serde_json::value::RawValue::from_string(projection.to_string()).unwrap(),
                history_cursor: None,
                has_more_history: false,
                latest_local_turn_ordinal: None,
            })
            .unwrap();
        let vm = store.view_model();
        assert_eq!(vm.worktree_path.as_deref(), Some("/repo/.worktrees/feat-wt"));
        assert_eq!(vm.branch.as_deref(), Some("feat/wt"));
        assert_eq!(vm.latest_run_output_chars, 6);
        assert_eq!(vm.pending_requests.len(), 1);
        let req = &vm.pending_requests[0];
        assert_eq!(req.questions.len(), 2);
        assert_eq!(req.questions[0].id, "region");
        assert!(!req.questions[0].allow_custom_answer);
        assert!(req.questions[0].required);
        assert_eq!(req.questions[0].options[0].value.as_deref(), Some("us-east-1"));
        assert_eq!(req.questions[1].id, "extras");
        assert!(req.questions[1].multi_select);
        assert!(!req.questions[1].required);
    }

    #[test]
    fn latest_run_output_chars_updates_incrementally_without_rebuilding_per_delta() {
        let mut store = ThreadStore::new("t-inc");
        let projection = json!({
            "thread": { "id": "t-inc", "title": "Streaming" },
            "runs": [{ "id": "r-1", "status": "completed" }, { "id": "r-2", "status": "running" }],
            "visibleTurnItems": [{
                "position": 0, "visibility": "local", "sourceThreadId": "t-inc", "sourceItemId": "old-a",
                "item": { "id": "old-a", "threadId": "t-inc", "type": "assistant_message", "runId": "r-1", "ordinal": 1, "text": "Earlier run text" }
            }],
            "updatedAt": "2026-12-09T00:00:01Z"
        });
        store.apply_stream_item(ThreadStreamItem::Snapshot {
            snapshot_sequence: 1,
            projection: serde_json::value::RawValue::from_string(projection.to_string()).unwrap(),
            history_cursor: None, has_more_history: false, latest_local_turn_ordinal: None,
        }).unwrap();
        assert_eq!(store.run_output_chars.full_rebuilds, 1);
        assert_eq!(store.view_model().latest_run_output_chars, 0);

        let send = |store: &mut ThreadStore, seq: u64, kind: &str, payload: Value| {
            let ev = json!({ "type": kind, "threadId": "t-inc", "occurredAt": "2026-12-09T00:00:02Z", "payload": payload });
            store.apply_stream_item(ThreadStreamItem::Event {
                sequence: seq, event_type: kind.to_string(),
                event: serde_json::value::RawValue::from_string(ev.to_string()).unwrap(),
            }).unwrap();
        };

        send(&mut store, 2, "turn-item.updated", json!({ "id": "r2-reason", "threadId": "t-inc", "type": "reasoning", "runId": "r-2", "ordinal": 2, "text": "Think" }));
        assert_eq!(store.view_model().latest_run_output_chars, 5);
        send(&mut store, 3, "turn-item.updated", json!({ "id": "r2-msg", "threadId": "t-inc", "type": "assistant_message", "runId": "r-2", "ordinal": 3, "text": "Hi", "detail": "!" }));
        assert_eq!(store.view_model().latest_run_output_chars, 8);
        send(&mut store, 4, "turn-item.updated", json!({ "id": "r2-msg", "threadId": "t-inc", "type": "assistant_message", "runId": "r-2", "ordinal": 3, "text": "Hello 世界", "detail": "" }));
        assert_eq!(store.view_model().latest_run_output_chars, 13);
        send(&mut store, 5, "turn-item.updated", json!({ "id": "r2-cmd", "threadId": "t-inc", "type": "command_execution", "runId": "r-2", "ordinal": 4, "input": "ls -la", "output": "ignored output" }));
        assert_eq!(store.view_model().latest_run_output_chars, 13);
        send(&mut store, 6, "turn-item.updated", json!({ "id": "r2-plan", "threadId": "t-inc", "type": "proposed_plan", "runId": "r-2", "ordinal": 5, "markdown": "Plan" }));
        assert_eq!(store.view_model().latest_run_output_chars, 17);
        assert_eq!(store.run_output_chars.full_rebuilds, 1, "streaming turn-item deltas must update counters incrementally");

        // Rolling back r-2 removes its visible rows and drops its char count to 0.
        send(&mut store, 7, "run.updated", json!({ "id": "r-2", "status": "rolled_back" }));
        assert_eq!(store.view_model().latest_run_output_chars, 0);
        assert_eq!(store.run_output_chars.full_rebuilds, 2);

        // Cached thread seeds initialize the counter without needing a live snapshot.
        let cached_proj: ThreadProjection = serde_json::from_value(json!({
            "thread": { "id": "t-cached", "title": "Cached" },
            "runs": [{ "id": "r-cached", "status": "completed" }],
            "visibleTurnItems": [{
                "position": 0, "visibility": "local", "sourceThreadId": "t-cached", "sourceItemId": "c-1",
                "item": { "id": "c-1", "threadId": "t-cached", "type": "assistant_message", "runId": "r-cached", "ordinal": 1, "text": "Cached!" }
            }],
            "updatedAt": "2026-12-09T00:00:01Z"
        })).unwrap();
        let cached_store = ThreadStore::from_cached("t-cached", CachedThreadSeed {
            sequence: 1, projection: cached_proj, has_more_history: false, history_cursor: None, latest_local_turn_ordinal: None,
        });
        assert_eq!(cached_store.view_model().latest_run_output_chars, 7);
    }
}
