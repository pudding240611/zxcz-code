use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use zxcz_wire::{
    DomainEvent, ProjectedTurnItem, RemoteStopStatus, ThreadHistoryPage, ThreadProjection,
    ThreadStreamItem,
};

use crate::shell::SyncStatus;
use crate::telemetry::{TurnTelemetry, derive_turn_telemetry};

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
    pub dismissible: bool,
    pub created_at: String,
    pub options: Vec<String>,
    pub questions: Vec<PendingQuestion>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelSelectionOptionValue {
    Text(String),
    Bool(bool),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelSelectionOption {
    pub id: String,
    pub value: ModelSelectionOptionValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadModelSelection {
    pub instance_id: String,
    pub provider: Option<String>,
    pub model: String,
    pub options: Vec<ModelSelectionOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubagentSummary {
    pub id: String,
    pub title: String,
    pub driver: String,
    pub model: Option<String>,
    pub status: String,
    pub child_thread_id: Option<String>,
    pub progress: Option<String>,
    pub result: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointTurnSummary {
    pub turn_count: u64,
    pub run_id: String,
    pub prompt_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollbackTarget {
    pub scope_id: String,
    pub checkpoint_id: String,
    pub can_restore_files: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedRunSummary {
    pub run_id: String,
    pub message_id: String,
    pub text: String,
    pub fresh_context: bool,
    pub queue_held: bool,
    pub editable: bool,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadMetadata {
    pub title: String,
    pub status: SyncStatus,
    pub sequence: Option<u64>,
    pub active_run_id: Option<String>,
    pub active_run_status: Option<String>,
    #[serde(default)]
    pub provider_instance_id: Option<String>,
    pub model_label: Option<String>,
    pub model_selection: Option<ThreadModelSelection>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub latest_run_output_chars: u64,
    #[serde(default)]
    pub telemetry: TurnTelemetry,
    pub pending_requests: Vec<PendingRequestCard>,
    #[serde(default)]
    pub subagents: Vec<SubagentSummary>,
    #[serde(default)]
    pub queued_runs: Vec<QueuedRunSummary>,
    #[serde(default)]
    pub remote_stop_status: Option<RemoteStopStatus>,
    #[serde(default)]
    pub parent_thread_id: Option<String>,
    #[serde(default)]
    pub relationship_to_parent: Option<String>,
    #[serde(default)]
    pub provider_error: Option<ThreadProviderError>,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
}

/// Authoritative provider-scoped runtime error surfaced from `OrchestrationV2ProviderSession`
/// (or a failed `OrchestrationV2Run` paired with its `type: "error"` turn item).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadProviderError {
    #[serde(default)]
    pub event_key: String,
    pub provider_instance_id: String,
    pub message: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptRowTextAppend {
    pub position: usize,
    pub item_id: String,
    pub text_append: Option<String>,
    pub detail_append: Option<String>,
    pub status: Option<String>,
    pub streaming: bool,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadDelta {
    pub visit_id: u64,
    pub thread_id: String,
    pub metadata: Option<ThreadMetadata>,
    pub removed_item_ids: Vec<String>,
    pub upserts: Vec<TranscriptRow>,
    pub text_appends: Vec<TranscriptRowTextAppend>,
}

impl ThreadDelta {
    pub fn empty(visit_id: u64, thread_id: impl Into<String>) -> Self {
        Self {
            visit_id,
            thread_id: thread_id.into(),
            metadata: None,
            removed_item_ids: Vec::new(),
            upserts: Vec::new(),
            text_appends: Vec::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.metadata.is_none()
            && self.removed_item_ids.is_empty()
            && self.upserts.is_empty()
            && self.text_appends.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ThreadUpdate {
    Snapshot(ThreadDetailViewModel),
    Delta(ThreadDelta),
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
    #[serde(default)]
    pub provider_instance_id: Option<String>,
    pub model_label: Option<String>,
    pub model_selection: Option<ThreadModelSelection>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub latest_run_output_chars: u64,
    #[serde(default)]
    pub telemetry: TurnTelemetry,
    pub rows: Vec<TranscriptRow>,
    pub pending_requests: Vec<PendingRequestCard>,
    #[serde(default)]
    pub subagents: Vec<SubagentSummary>,
    #[serde(default)]
    pub queued_runs: Vec<QueuedRunSummary>,
    #[serde(default)]
    pub remote_stop_status: Option<RemoteStopStatus>,
    #[serde(default)]
    pub parent_thread_id: Option<String>,
    #[serde(default)]
    pub relationship_to_parent: Option<String>,
    #[serde(default)]
    pub provider_error: Option<ThreadProviderError>,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
}

impl ThreadDetailViewModel {
    pub fn metadata(&self) -> ThreadMetadata {
        ThreadMetadata {
            title: self.title.clone(),
            status: self.status.clone(),
            sequence: self.sequence,
            active_run_id: self.active_run_id.clone(),
            active_run_status: self.active_run_status.clone(),
            provider_instance_id: self.provider_instance_id.clone(),
            model_label: self.model_label.clone(),
            model_selection: self.model_selection.clone(),
            runtime_mode: self.runtime_mode.clone(),
            interaction_mode: self.interaction_mode.clone(),
            branch: self.branch.clone(),
            worktree_path: self.worktree_path.clone(),
            latest_run_output_chars: self.latest_run_output_chars,
            telemetry: self.telemetry.clone(),
            pending_requests: self.pending_requests.clone(),
            subagents: self.subagents.clone(),
            queued_runs: self.queued_runs.clone(),
            remote_stop_status: self.remote_stop_status.clone(),
            parent_thread_id: self.parent_thread_id.clone(),
            relationship_to_parent: self.relationship_to_parent.clone(),
            provider_error: self.provider_error.clone(),
            has_more_history: self.has_more_history,
            history_cursor: self.history_cursor.clone(),
        }
    }

    /// Applies an incremental `ThreadDelta` in place. Returns `false` if `visit_id` or
    /// `thread_id` does not match this view model, leaving `self` unchanged.
    pub fn apply_delta(&mut self, delta: &ThreadDelta) -> bool {
        if self.visit_id != delta.visit_id || self.thread_id != delta.thread_id {
            return false;
        }
        if let Some(meta) = &delta.metadata {
            self.title = meta.title.clone();
            self.status = meta.status.clone();
            self.sequence = meta.sequence;
            self.active_run_id = meta.active_run_id.clone();
            self.active_run_status = meta.active_run_status.clone();
            self.provider_instance_id = meta.provider_instance_id.clone();
            self.model_label = meta.model_label.clone();
            self.model_selection = meta.model_selection.clone();
            self.runtime_mode = meta.runtime_mode.clone();
            self.interaction_mode = meta.interaction_mode.clone();
            self.branch = meta.branch.clone();
            self.worktree_path = meta.worktree_path.clone();
            self.latest_run_output_chars = meta.latest_run_output_chars;
            self.telemetry = meta.telemetry.clone();
            self.pending_requests = meta.pending_requests.clone();
            self.subagents = meta.subagents.clone();
            self.queued_runs = meta.queued_runs.clone();
            self.remote_stop_status = meta.remote_stop_status.clone();
            self.parent_thread_id = meta.parent_thread_id.clone();
            self.relationship_to_parent = meta.relationship_to_parent.clone();
            self.provider_error = meta.provider_error.clone();
            self.has_more_history = meta.has_more_history;
            self.history_cursor = meta.history_cursor.clone();
        }

        let mut earliest_shifted: Option<usize> = None;
        let mark_shifted = |earliest: &mut Option<usize>, pos: usize| {
            *earliest = Some(earliest.map_or(pos, |e| e.min(pos)));
        };

        if !delta.removed_item_ids.is_empty() {
            let removed: HashSet<&str> = delta.removed_item_ids.iter().map(String::as_str).collect();
            let mut idx = 0usize;
            self.rows.retain(|row| {
                let keep = !removed.contains(row.item_id.as_str());
                if !keep {
                    mark_shifted(&mut earliest_shifted, idx);
                }
                idx += 1;
                keep
            });
        }

        if !delta.upserts.is_empty() {
            if earliest_shifted.is_none() && delta.upserts.len() == 1 {
                let row = &delta.upserts[0];
                if row.position < self.rows.len() && self.rows[row.position].item_id == row.item_id {
                    self.rows[row.position] = row.clone();
                } else if row.position == self.rows.len()
                    && !self.rows.iter().any(|r| r.item_id == row.item_id)
                {
                    self.rows.push(row.clone());
                } else {
                    apply_general_upserts(&mut self.rows, &delta.upserts, &mut earliest_shifted);
                }
            } else {
                apply_general_upserts(&mut self.rows, &delta.upserts, &mut earliest_shifted);
            }
        }

        if let Some(start) = earliest_shifted {
            for (offset, row) in self.rows[start..].iter_mut().enumerate() {
                row.position = start + offset;
            }
        }

        for append in &delta.text_appends {
            let row = if let Some(candidate) = self.rows.get_mut(append.position)
                && candidate.item_id == append.item_id
            {
                Some(candidate)
            } else {
                self.rows.iter_mut().rev().find(|r| r.item_id == append.item_id)
            };
            if let Some(row) = row {
                if let Some(suffix) = &append.text_append {
                    row.text.get_or_insert_with(String::new).push_str(suffix);
                }
                if let Some(suffix) = &append.detail_append {
                    row.detail.get_or_insert_with(String::new).push_str(suffix);
                }
                row.status = append.status.clone();
                row.streaming = append.streaming;
                row.updated_at = append.updated_at.clone();
            }
        }

        true
    }
}

fn apply_general_upserts(
    rows: &mut Vec<TranscriptRow>,
    upserts: &[TranscriptRow],
    earliest_shifted: &mut Option<usize>,
) {
    let upsert_ids: HashSet<&str> = upserts.iter().map(|r| r.item_id.as_str()).collect();
    let mut idx = 0usize;
    rows.retain(|row| {
        let keep = !upsert_ids.contains(row.item_id.as_str());
        if !keep {
            *earliest_shifted = Some(earliest_shifted.map_or(idx, |e| e.min(idx)));
        }
        idx += 1;
        keep
    });
    let mut sorted: Vec<&TranscriptRow> = upserts.iter().collect();
    sorted.sort_by_key(|r| r.position);
    for row in sorted {
        let pos = row.position.min(rows.len());
        *earliest_shifted = Some(earliest_shifted.map_or(pos, |e| e.min(pos)));
        rows.insert(pos, row.clone());
    }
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

    fn update_item_with_append(
        &mut self,
        source_item_id: &str,
        item: &Value,
        append_chars: Option<u64>,
    ) {
        if let Some(delta_chars) = append_chars
            && let Some((existing_run, item_count)) = self.by_item.get_mut(source_item_id)
            && str_field(item, "runId") == Some(existing_run.as_str())
            && let Some(run_total) = self.by_run.get_mut(existing_run.as_str())
        {
            *item_count += delta_chars;
            *run_total += delta_chars;
            return;
        }
        self.update_item(source_item_id, item);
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

fn utf8_char_count(s: &str) -> u64 {
    s.bytes().filter(|&b| (b as i8) >= -0x40).count() as u64
}

fn item_char_fields(item: &Value) -> Option<(&str, &str, &str)> {
    let item_type = str_field(item, "type")?;
    let text = match item_type {
        "assistant_message" | "reasoning" => str_field(item, "text"),
        "proposed_plan" => str_field(item, "markdown"),
        _ => return None,
    }
    .unwrap_or("");
    let run_id = str_field(item, "runId")?;
    Some((run_id, text, str_field(item, "detail").unwrap_or("")))
}

fn item_output_chars(item: &Value) -> Option<(&str, u64)> {
    let (run_id, text, detail) = item_char_fields(item)?;
    Some((run_id, utf8_char_count(text) + utf8_char_count(detail)))
}

#[derive(Debug, Clone, Copy)]
enum AppendBase {
    Absent,
    PrefixLen(usize),
    Rewrite,
}

impl AppendBase {
    fn from_prev(prev: Option<&str>) -> Self {
        prev.map_or(Self::Absent, |s| Self::PrefixLen(s.len()))
    }

    fn record(&mut self, prev: Option<&str>, next: Option<&str>) -> bool {
        match (prev, next) {
            (None, None) => false,
            (None, Some(_)) => true,
            (Some(_), None) => {
                if !matches!(self, Self::Rewrite) {
                    *self = Self::Rewrite;
                }
                true
            }
            (Some(p), Some(n)) => {
                if p.len() == n.len() {
                    if p.as_bytes() == n.as_bytes() {
                        return false;
                    }
                    *self = Self::Rewrite;
                    return true;
                }
                if !matches!(self, Self::Rewrite)
                    && !(n.len() > p.len()
                        && n.is_char_boundary(p.len())
                        && n.as_bytes()[..p.len()] == *p.as_bytes())
                {
                    *self = Self::Rewrite;
                }
                true
            }
        }
    }

    fn suffix(self, cur: Option<&str>) -> Option<String> {
        match self {
            Self::Absent => cur.map(ToString::to_string),
            Self::PrefixLen(len) => cur
                .filter(|s| s.len() > len && s.is_char_boundary(len))
                .map(|s| s[len..].to_string()),
            Self::Rewrite => None,
        }
    }
}

#[derive(Debug, Clone)]
struct InPlaceTracker {
    idx_hint: usize,
    text: AppendBase,
    detail: AppendBase,
    immutable_changed: bool,
    projected_changed: bool,
}

impl InPlaceTracker {
    fn from_transition(idx_hint: usize, prev: &Value, next: &Value) -> Self {
        let prev_type = str_field(prev, "type").unwrap_or("unknown");
        let mut tracker = Self {
            idx_hint,
            text: AppendBase::from_prev(projected_text(prev, prev_type).as_deref()),
            detail: AppendBase::from_prev(projected_detail(prev, prev_type).as_deref()),
            immutable_changed: false,
            projected_changed: false,
        };
        tracker.record_transition(idx_hint, prev, next);
        tracker
    }

    fn record_transition(&mut self, idx_hint: usize, prev: &Value, next: &Value) {
        self.idx_hint = idx_hint;
        let prev_type = str_field(prev, "type").unwrap_or("unknown");
        let next_type = str_field(next, "type").unwrap_or("unknown");
        if matches!(prev_type, "subagent" | "notification")
            || matches!(next_type, "subagent" | "notification")
        {
            if prev != next {
                self.immutable_changed = true;
                self.projected_changed = true;
            }
            return;
        }
        if !self.immutable_changed
            && (prev_type != next_type
                || prev.get("ordinal").and_then(Value::as_i64).unwrap_or(0)
                    != next.get("ordinal").and_then(Value::as_i64).unwrap_or(0)
                || str_field(prev, "runId") != str_field(next, "runId")
                || projected_title(prev) != projected_title(next)
                || str_field(prev, "createdAt") != str_field(next, "createdAt"))
        {
            self.immutable_changed = true;
            self.projected_changed = true;
        }
        self.projected_changed |= self.text.record(
            projected_text(prev, prev_type).as_deref(),
            projected_text(next, next_type).as_deref(),
        );
        self.projected_changed |= self.detail.record(
            projected_detail(prev, prev_type).as_deref(),
            projected_detail(next, next_type).as_deref(),
        );
        self.projected_changed |= str_field(prev, "status") != str_field(next, "status")
            || projected_streaming(prev) != projected_streaming(next)
            || str_field(prev, "updatedAt") != str_field(next, "updatedAt");
    }

    fn can_delta_encode(&self) -> bool {
        !self.immutable_changed
            && !matches!(self.text, AppendBase::Rewrite)
            && !matches!(self.detail, AppendBase::Rewrite)
    }
}

#[derive(Debug, Clone)]
enum PendingRowState {
    Inserted { idx_hint: usize },
    InPlace(InPlaceTracker),
    RelocatedOrRewritten { idx_hint: usize },
    RemovedFromBaseline,
}

#[derive(Debug, Clone)]
struct ThreadDeltaTracker {
    needs_full_snapshot: bool,
    rows: HashMap<String, PendingRowState>,
    last_metadata: Option<ThreadMetadata>,
    metadata_dirty: bool,
}

impl ThreadDeltaTracker {
    fn initial() -> Self {
        Self { needs_full_snapshot: true, rows: HashMap::new(), last_metadata: None, metadata_dirty: false }
    }

    fn mark_full_snapshot(&mut self) {
        self.needs_full_snapshot = true;
        self.rows.clear();
        self.metadata_dirty = false;
    }

    fn reset_from_snapshot(&mut self, metadata: ThreadMetadata) {
        self.needs_full_snapshot = false;
        self.rows.clear();
        self.last_metadata = Some(metadata);
        self.metadata_dirty = false;
    }

    fn mark_metadata_dirty(&mut self) {
        if !self.needs_full_snapshot {
            self.metadata_dirty = true;
        }
    }

    fn record_inserted(&mut self, item_id: &str, idx_hint: usize) {
        if self.needs_full_snapshot { return; }
        let next = if self.rows.contains_key(item_id) {
            PendingRowState::RelocatedOrRewritten { idx_hint }
        } else {
            PendingRowState::Inserted { idx_hint }
        };
        self.rows.insert(item_id.to_string(), next);
    }

    fn record_in_place(&mut self, item_id: &str, idx_hint: usize, prev: &Value, next: &Value) {
        if self.needs_full_snapshot { return; }
        match self.rows.get_mut(item_id) {
            None => {
                self.rows.insert(
                    item_id.to_string(),
                    PendingRowState::InPlace(InPlaceTracker::from_transition(idx_hint, prev, next)),
                );
            }
            Some(PendingRowState::InPlace(t)) => t.record_transition(idx_hint, prev, next),
            Some(PendingRowState::Inserted { idx_hint: h })
            | Some(PendingRowState::RelocatedOrRewritten { idx_hint: h }) => *h = idx_hint,
            Some(state @ PendingRowState::RemovedFromBaseline) => {
                *state = PendingRowState::RelocatedOrRewritten { idx_hint };
            }
        }
    }

    fn record_moved(&mut self, item_id: &str, idx_hint: usize) {
        if self.needs_full_snapshot { return; }
        match self.rows.get_mut(item_id) {
            Some(PendingRowState::Inserted { idx_hint: h }) => *h = idx_hint,
            _ => {
                self.rows.insert(item_id.to_string(), PendingRowState::RelocatedOrRewritten { idx_hint });
            }
        }
    }

    fn record_removed(&mut self, item_id: &str) {
        if self.needs_full_snapshot { return; }
        if matches!(self.rows.get(item_id), Some(PendingRowState::Inserted { .. })) {
            self.rows.remove(item_id);
        } else {
            self.rows.insert(item_id.to_string(), PendingRowState::RemovedFromBaseline);
        }
    }
}

#[derive(Default)]
struct VisibleItemsMutations {
    upserted: Vec<(usize, Option<u64>)>,
    removed: Vec<String>,
    rebuilt: bool,
}

/// Exact Rust port of `packages/client-runtime/src/state/orchestrationV2Projection.ts`
/// + `orchestrationV2Timeline.ts` + `orchestrationV2DedupedBodies.ts`.
#[derive(Debug, Clone)]
pub struct ThreadStore {
    pub(crate) visit: Option<ThreadVisit>,
    thread_id: String,
    projection: Option<ThreadProjection>,
    run_output_chars: RunOutputCharCounter,
    delta_tracker: ThreadDeltaTracker,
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
            delta_tracker: ThreadDeltaTracker::initial(),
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
            delta_tracker: ThreadDeltaTracker::initial(),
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

    pub(crate) fn checkpoint_turns_for(&self, thread_id: &str) -> Vec<CheckpointTurnSummary> {
        if self.thread_id != thread_id {
            return Vec::new();
        }
        let Some(projection) = self.projection.as_ref() else {
            return Vec::new();
        };
        let completed_runs: HashMap<&str, Option<&str>> = projection
            .runs
            .iter()
            .filter(|run| str_field(run, "status") == Some("completed"))
            .filter_map(|run| Some((str_field(run, "id")?, str_field(run, "userMessageId"))))
            .collect();
        let message_text: HashMap<&str, &str> = projection
            .messages
            .iter()
            .filter_map(|msg| Some((str_field(msg, "id")?, str_field(msg, "text")?)))
            .collect();

        let mut by_turn: std::collections::BTreeMap<u64, CheckpointTurnSummary> =
            std::collections::BTreeMap::new();
        for checkpoint in &projection.checkpoints {
            if !matches!(str_field(checkpoint, "status"), Some("ready" | "missing")) {
                continue;
            }
            let Some(run_id) = str_field(checkpoint, "runId") else {
                continue;
            };
            let Some(user_msg_id) = completed_runs.get(run_id) else {
                continue;
            };
            let Some(ordinal) = checkpoint
                .get("appRunOrdinal")
                .and_then(|v| v.as_u64())
                .filter(|ordinal| *ordinal > 0)
            else {
                continue;
            };
            let prompt_preview = user_msg_id
                .and_then(|mid| message_text.get(mid).copied())
                .and_then(|text| {
                    let first_line = text
                        .lines()
                        .map(str::trim)
                        .find(|line| !line.is_empty())?;
                    let clipped: String = first_line.chars().take(72).collect();
                    Some(clipped)
                });
            by_turn.insert(
                ordinal,
                CheckpointTurnSummary {
                    turn_count: ordinal,
                    run_id: run_id.to_string(),
                    prompt_preview,
                },
            );
        }
        by_turn.into_values().collect()
    }

    /// Resolves the rewind target checkpoint immediately preceding `target_run_id`,
    /// mirroring `deriveRevertTurnCountByUserMessageId` + `findRevertCheckpoint` in `apps/web/src/session-logic.ts`.
    pub(crate) fn rollback_target_for_run(
        &self,
        thread_id: &str,
        target_run_id: &str,
    ) -> Option<RollbackTarget> {
        if self.thread_id != thread_id || target_run_id.is_empty() {
            return None;
        }
        let projection = self.projection.as_ref()?;

        let repo_scope_ids: HashSet<&str> = projection
            .checkpoint_scopes
            .iter()
            .filter(|scope| scope.get("repositoryPath").and_then(Value::as_str).is_some())
            .filter_map(|scope| str_field(scope, "id"))
            .collect();

        // Walk visible local timeline items in order to identify the local run immediately
        // preceding `target_run_id` (inherited history from parent threads is never a target).
        let mut seen_runs: HashSet<&str> = HashSet::new();
        let mut prev_run_id: Option<&str> = None;
        let mut found_target = false;
        for row in &projection.visible_turn_items {
            if row.visibility != "local" {
                continue;
            }
            let Some(rid) = str_field(&row.item, "runId") else {
                continue;
            };
            if rid == target_run_id {
                found_target = true;
                break;
            }
            if seen_runs.insert(rid) {
                prev_run_id = Some(rid);
            }
        }
        if !found_target {
            return None;
        }

        let is_thread_rewindable = |cp: &&Value| -> bool {
            let Some(scope_id) = str_field(cp, "scopeId") else {
                return false;
            };
            if repo_scope_ids.contains(scope_id) {
                return false;
            }
            str_field(cp, "status") != Some("stale")
        };

        let chosen: &Value = match prev_run_id {
            None => {
                // Rolling back the first local turn rewinds to the thread-start checkpoint (ordinal 0).
                if self.has_more_history {
                    return None;
                }
                projection.checkpoints.iter().rev().find(|cp| {
                    is_thread_rewindable(cp)
                        && cp.get("ordinalWithinScope").and_then(Value::as_u64) == Some(0)
                        && cp.get("appRunOrdinal").is_none_or(Value::is_null)
                })?
            }
            Some(prev_rid) => {
                // Match the rewindable checkpoint associated with `prev_rid`, or its appRunOrdinal.
                let direct = projection
                    .checkpoints
                    .iter()
                    .rev()
                    .find(|cp| is_thread_rewindable(cp) && str_field(cp, "runId") == Some(prev_rid));
                if let Some(cp) = direct {
                    cp
                } else {
                    let prev_ordinal = projection
                        .runs
                        .iter()
                        .find(|r| str_field(r, "id") == Some(prev_rid))
                        .and_then(|r| r.get("ordinal").and_then(Value::as_u64))?;
                    projection.checkpoints.iter().rev().find(|cp| {
                        is_thread_rewindable(cp)
                            && cp.get("appRunOrdinal").and_then(Value::as_u64) == Some(prev_ordinal)
                    })?
                }
            }
        };

        let scope_id = str_field(chosen, "scopeId")?.to_string();
        let checkpoint_id = str_field(chosen, "id")?.to_string();
        let status = str_field(chosen, "status").unwrap_or("");
        let can_restore_files = if status == "ready" {
            true
        } else if status == "missing" {
            let target_ord = chosen.get("appRunOrdinal").and_then(Value::as_u64).unwrap_or(0);
            projection.checkpoints.iter().any(|cp| {
                str_field(cp, "scopeId").is_some_and(|sid| repo_scope_ids.contains(sid))
                    && str_field(cp, "status") == Some("ready")
                    && (if target_ord == 0 {
                        cp.get("ordinalWithinScope").and_then(Value::as_u64) == Some(0)
                            && cp.get("appRunOrdinal").is_none_or(Value::is_null)
                    } else {
                        cp.get("appRunOrdinal").and_then(Value::as_u64) == Some(target_ord)
                    })
            })
        } else {
            false
        };

        Some(RollbackTarget {
            scope_id,
            checkpoint_id,
            can_restore_files,
        })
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
        self.delta_tracker.mark_metadata_dirty();
    }

    pub fn mark_needs_full_snapshot(&mut self) {
        self.delta_tracker.mark_full_snapshot();
    }

    pub fn mark_disconnected(&mut self) {
        self.awaiting_completion = false;
        self.status = if self.projection.is_some() {
            SyncStatus::Cached
        } else {
            SyncStatus::Empty
        };
        self.delta_tracker.mark_metadata_dirty();
    }

    pub fn mark_error(&mut self, err: impl Into<String>) {
        self.awaiting_completion = false;
        self.status = SyncStatus::Error(err.into());
        self.delta_tracker.mark_metadata_dirty();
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
                    if !was_live {
                        self.delta_tracker.mark_metadata_dirty();
                    }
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
                let mut effective_history_cursor = history_cursor;
                let mut effective_has_more_history = has_more_history;

                // Preserve already-loaded older history pages across bounded reconnect snapshots
                // when the new bounded window's leading visible row is already present after an
                // older prefix in the cached/live projection.
                if (effective_has_more_history || effective_history_cursor.is_some())
                    && let Some(prev_proj) = self.projection.take()
                    && let Some(first_new) = decoded.visible_turn_items.first()
                {
                    let first_key = (
                        first_new.source_thread_id.as_str(),
                        first_new.source_item_id.as_str(),
                    );
                    if let Some(prefix_len) = prev_proj.visible_turn_items.iter().position(|r| {
                        (r.source_thread_id.as_str(), r.source_item_id.as_str()) == first_key
                    }) && prefix_len > 0
                    {
                        let older_prefix = prev_proj.visible_turn_items[..prefix_len].to_vec();
                        merge_older_history_into_projection(&mut decoded, &older_prefix);
                        merge_older_subagents_into_projection(&mut decoded, &prev_proj.subagents);
                        effective_history_cursor = self.history_cursor.clone();
                        effective_has_more_history =
                            self.has_more_history && effective_history_cursor.is_some();
                    }
                }

                self.run_output_chars.rebuild(&decoded.visible_turn_items);
                self.projection = Some(decoded);
                self.last_sequence = Some(snapshot_sequence);
                self.history_cursor = effective_history_cursor;
                self.has_more_history = effective_has_more_history;
                self.latest_local_turn_ordinal = latest_local_turn_ordinal;
                let prev = self.status.clone();
                self.status = if self.awaiting_completion {
                    SyncStatus::Synchronizing
                } else {
                    SyncStatus::Live
                };
                self.delta_tracker.mark_full_snapshot();
                Ok(ThreadApplyOutcome {
                    changed: true,
                    became_live: prev != SyncStatus::Live && self.status == SyncStatus::Live,
                    unknown_event_count: 0,
                })
            }
            ThreadStreamItem::Event { sequence, event } => {
                if self.last_sequence.is_some_and(|s| sequence <= s) {
                    return Ok(ThreadApplyOutcome {
                        changed: false,
                        became_live: false,
                        unknown_event_count: 0,
                    });
                }
                let partial_timeline = self.has_more_history;
                let latest_local = self.latest_local_turn_ordinal;
                let unknown = if let Some(proj) = self.projection.as_mut() {
                    let tracker = (!self.delta_tracker.needs_full_snapshot)
                        .then_some(&mut self.delta_tracker);
                    let (recognized, mutations) = apply_domain_event_tracked(
                        proj,
                        Cow::Owned(event),
                        partial_timeline,
                        latest_local,
                        tracker,
                    );
                    if mutations.rebuilt {
                        self.run_output_chars.rebuild(&proj.visible_turn_items);
                    } else {
                        for item_id in &mutations.removed {
                            self.run_output_chars.remove_item(item_id);
                        }
                        for (idx, append_chars) in mutations.upserted {
                            if let Some(row) = proj.visible_turn_items.get(idx) {
                                self.run_output_chars.update_item_with_append(
                                    &row.source_item_id,
                                    &row.item,
                                    append_chars,
                                );
                            }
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
                self.delta_tracker.mark_metadata_dirty();
                Ok(ThreadApplyOutcome {
                    changed: true,
                    became_live: false,
                    unknown_event_count: u32::from(unknown),
                })
            }
            ThreadStreamItem::UnknownEvent { sequence, .. } => {
                if self.last_sequence.is_none_or(|s| sequence > s) {
                    self.last_sequence = Some(sequence);
                    self.delta_tracker.mark_metadata_dirty();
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

    /// Merges an older transcript history page fetched via `GET /api/orchestration/threads/:id/history`.
    /// Returns `false` if the thread cursor moved (e.g. due to a newer snapshot) since the request started.
    pub fn apply_history_page(&mut self, request_cursor: &str, page: ThreadHistoryPage) -> bool {
        if self.history_cursor.as_deref() != Some(request_cursor) {
            return false;
        }
        let Some(proj) = self.projection.as_mut() else {
            return false;
        };
        merge_older_history_into_projection(proj, &page.items);
        merge_older_subagents_into_projection(proj, &page.subagents);
        self.run_output_chars.rebuild(&proj.visible_turn_items);
        self.history_cursor = if page.has_more_history {
            page.next_cursor
        } else {
            None
        };
        self.has_more_history = page.has_more_history && self.history_cursor.is_some();
        self.delta_tracker.mark_full_snapshot();
        true
    }

    pub fn take_snapshot_view(&mut self) -> ThreadDetailViewModel {
        let view = self.view_model();
        self.delta_tracker.reset_from_snapshot(view.metadata());
        view
    }

    /// Drains accumulated changes since the last emitted snapshot or delta.
    /// Returns `ThreadUpdate::Snapshot` on open or resync, `ThreadUpdate::Delta` for
    /// incremental changes, or `None` when nothing in the view model changed.
    pub fn take_update(&mut self) -> Option<ThreadUpdate> {
        if self.delta_tracker.needs_full_snapshot {
            return Some(ThreadUpdate::Snapshot(self.take_snapshot_view()));
        }

        let pending_rows = std::mem::take(&mut self.delta_tracker.rows);
        let metadata_dirty = std::mem::take(&mut self.delta_tracker.metadata_dirty);
        if pending_rows.is_empty() && !metadata_dirty {
            return None;
        }

        let mut removed_item_ids = Vec::new();
        let mut upserts = Vec::new();
        let mut text_appends = Vec::new();

        if let Some(proj) = &self.projection {
            for (item_id, state) in pending_rows {
                match state {
                    PendingRowState::RemovedFromBaseline => {
                        removed_item_ids.push(item_id);
                    }
                    PendingRowState::Inserted { idx_hint }
                    | PendingRowState::RelocatedOrRewritten { idx_hint } => {
                        if let Some(row) = find_visible_item(proj, &item_id, idx_hint) {
                            upserts.push(project_transcript_row(row, &proj.subagents));
                        }
                    }
                    PendingRowState::InPlace(tracker) => {
                        if !tracker.projected_changed {
                            continue;
                        }
                        if let Some(row) = find_visible_item(proj, &item_id, tracker.idx_hint) {
                            if tracker.can_delta_encode() {
                                let item = &row.item;
                                let item_type = str_field(item, "type").unwrap_or("unknown");
                                text_appends.push(TranscriptRowTextAppend {
                                    position: row.position,
                                    item_id,
                                    text_append: tracker
                                        .text
                                        .suffix(projected_text(item, item_type).as_deref()),
                                    detail_append: tracker
                                        .detail
                                        .suffix(projected_detail(item, item_type).as_deref()),
                                    status: str_field(item, "status").map(ToString::to_string),
                                    streaming: projected_streaming(item),
                                    updated_at: str_field(item, "updatedAt")
                                        .map(ToString::to_string),
                                });
                            } else {
                                upserts.push(project_transcript_row(row, &proj.subagents));
                            }
                        }
                    }
                }
            }
        }

        removed_item_ids.sort();
        upserts.sort_by_key(|r| r.position);
        text_appends.sort_by_key(|a| a.position);

        let metadata = if metadata_dirty {
            let next_meta = self.build_metadata();
            if self.delta_tracker.last_metadata.as_ref() != Some(&next_meta) {
                self.delta_tracker.last_metadata = Some(next_meta.clone());
                Some(next_meta)
            } else {
                None
            }
        } else {
            None
        };

        let delta = ThreadDelta {
            visit_id: self.visit.as_ref().map_or(0, ThreadVisit::id),
            thread_id: self.thread_id.clone(),
            metadata,
            removed_item_ids,
            upserts,
            text_appends,
        };
        if delta.is_empty() {
            None
        } else {
            Some(ThreadUpdate::Delta(delta))
        }
    }

    fn build_metadata(&self) -> ThreadMetadata {
        let Some(proj) = &self.projection else {
            return ThreadMetadata {
                title: String::new(),
                status: self.status.clone(),
                sequence: self.last_sequence,
                active_run_id: None,
                active_run_status: None,
                provider_instance_id: None,
                model_label: None,
                model_selection: None,
                runtime_mode: None,
                interaction_mode: None,
                branch: None,
                worktree_path: None,
                latest_run_output_chars: 0,
                telemetry: TurnTelemetry::default(),
                pending_requests: Vec::new(),
                subagents: Vec::new(),
                queued_runs: Vec::new(),
                remote_stop_status: None,
                parent_thread_id: None,
                relationship_to_parent: None,
                provider_error: None,
                has_more_history: self.has_more_history,
                history_cursor: self.history_cursor.clone(),
            };
        };

        let title = str_field(&proj.thread, "title").unwrap_or("").to_string();
        let runtime_mode = str_field(&proj.thread, "runtimeMode").map(ToString::to_string);
        let interaction_mode = str_field(&proj.thread, "interactionMode").map(ToString::to_string);
        let branch = str_field(&proj.thread, "branch").map(ToString::to_string);
        let worktree_path = str_field(&proj.thread, "worktreePath").map(ToString::to_string);
        let model_selection = parse_model_selection(&proj.thread);
        let provider_instance_id = model_selection
            .as_ref()
            .map(|ms| ms.instance_id.clone())
            .or_else(|| {
                proj.thread
                    .get("modelSelection")
                    .and_then(|ms| str_field(ms, "instanceId").or_else(|| str_field(ms, "provider")))
                    .map(ToString::to_string)
            });
        let model_label = model_selection
            .as_ref()
            .map(|ms| ms.model.clone())
            .or_else(|| {
                proj.thread
                    .get("modelSelection")
                    .and_then(|ms| str_field(ms, "model"))
                    .map(ToString::to_string)
            });

        let active_run = proj
            .runs
            .iter()
            .rev()
            .find(|r| matches!(str_field(r, "status"), Some("running")))
            .or_else(|| {
                proj.runs.iter().rev().find(|r| {
                    matches!(
                        str_field(r, "status"),
                        Some("starting" | "preparing" | "waiting")
                    )
                })
            })
            .or_else(|| {
                proj.runs
                    .iter()
                    .rev()
                    .find(|r| matches!(str_field(r, "status"), Some("queued")))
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

        // Compact snapshots omit local visible items from `turn_items`, so scan
        // `visible_turn_items` first and let live `turn_items` updates override.
        let mut item_by_req_id: HashMap<&str, &Value> = HashMap::new();
        if proj
            .runtime_requests
            .iter()
            .any(|req| str_field(req, "status") == Some("pending"))
        {
            for item in proj
                .visible_turn_items
                .iter()
                .map(|row| &row.item)
                .chain(proj.turn_items.iter())
            {
                if matches!(
                    str_field(item, "type"),
                    Some("approval_request" | "user_input_request")
                ) && let Some(req_id) = str_field(item, "requestId")
                {
                    item_by_req_id.insert(req_id, item);
                }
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
            let dismissible = kind == "user_input" && cap == "message";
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
                dismissible,
                created_at,
                options,
                questions,
            });
        }

        let telemetry = derive_turn_telemetry(proj);
        let subagents = proj
            .subagents
            .iter()
            .filter_map(|sub| {
                let id = str_field(sub, "id")?.trim();
                if id.is_empty() {
                    return None;
                }
                let title = str_field(sub, "title")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        str_field(sub, "prompt")
                            .map(str::trim)
                            .and_then(|p| p.lines().find(|l| !l.trim().is_empty()))
                    })
                    .unwrap_or("Subagent");
                let driver = str_field(sub, "driver").unwrap_or("").to_string();
                let model = str_field(sub, "executedModel")
                    .or_else(|| str_field(sub, "model"))
                    .or_else(|| sub.get("modelSelection").and_then(|ms| str_field(ms, "model")))
                    .map(ToString::to_string);
                let status = str_field(sub, "status").unwrap_or("completed").to_string();
                let child_thread_id = str_field(sub, "childThreadId")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let progress = str_field(sub, "progress")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| truncate_chars(s, 220));
                let result = str_field(sub, "result")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| truncate_chars(s, 220));
                let started_at = str_field(sub, "startedAt")
                    .or_else(|| str_field(sub, "createdAt"))
                    .map(ToString::to_string);
                let completed_at = str_field(sub, "completedAt")
                    .or_else(|| str_field(sub, "updatedAt"))
                    .map(ToString::to_string);
                Some(SubagentSummary {
                    id: id.to_string(),
                    title: truncate_chars(title, 120),
                    driver,
                    model,
                    status,
                    child_thread_id,
                    progress,
                    result,
                    started_at,
                    completed_at,
                })
            })
            .collect();

        let queued_runs = extract_user_queued_runs(proj);
        let remote_stop_status = proj
            .thread
            .get("remoteStopStatus")
            .filter(|v| !v.is_null())
            .and_then(|v| serde_json::from_value::<RemoteStopStatus>(v.clone()).ok());
        let parent_thread_id = proj
            .thread
            .get("lineage")
            .and_then(|l| str_field(l, "parentThreadId"))
            .or_else(|| {
                proj.thread
                    .get("delegatedFrom")
                    .and_then(|d| str_field(d, "threadId"))
            })
            .map(ToString::to_string);
        let relationship_to_parent = proj
            .thread
            .get("lineage")
            .and_then(|l| str_field(l, "relationshipToParent"))
            .map(ToString::to_string)
            .or_else(|| {
                proj.thread
                    .get("delegatedFrom")
                    .filter(|v| !v.is_null())
                    .map(|_| "subagent".to_string())
            });

        let provider_error = extract_thread_provider_error(proj);

        ThreadMetadata {
            title,
            status: self.status.clone(),
            sequence: self.last_sequence,
            active_run_id,
            active_run_status,
            provider_instance_id,
            model_label,
            model_selection,
            runtime_mode,
            interaction_mode,
            branch,
            worktree_path,
            latest_run_output_chars,
            telemetry,
            pending_requests,
            subagents,
            queued_runs,
            remote_stop_status,
            parent_thread_id,
            relationship_to_parent,
            provider_error,
            has_more_history: self.has_more_history,
            history_cursor: self.history_cursor.clone(),
        }
    }

    pub fn view_model(&self) -> ThreadDetailViewModel {
        let visit_id = self.visit.as_ref().map_or(0, ThreadVisit::id);
        let meta = self.build_metadata();
        let rows = self
            .projection
            .as_ref()
            .map(|proj| {
                proj.visible_turn_items
                    .iter()
                    .map(|row| project_transcript_row(row, &proj.subagents))
                    .collect()
            })
            .unwrap_or_default();

        ThreadDetailViewModel {
            visit_id,
            thread_id: self.thread_id.clone(),
            title: meta.title,
            status: meta.status,
            sequence: meta.sequence,
            active_run_id: meta.active_run_id,
            active_run_status: meta.active_run_status,
            provider_instance_id: meta.provider_instance_id,
            model_label: meta.model_label,
            model_selection: meta.model_selection,
            runtime_mode: meta.runtime_mode,
            interaction_mode: meta.interaction_mode,
            branch: meta.branch,
            worktree_path: meta.worktree_path,
            latest_run_output_chars: meta.latest_run_output_chars,
            telemetry: meta.telemetry,
            rows,
            pending_requests: meta.pending_requests,
            subagents: meta.subagents,
            queued_runs: meta.queued_runs,
            remote_stop_status: meta.remote_stop_status,
            parent_thread_id: meta.parent_thread_id,
            relationship_to_parent: meta.relationship_to_parent,
            provider_error: meta.provider_error,
            has_more_history: meta.has_more_history,
            history_cursor: meta.history_cursor,
        }
    }
}

/// Extracts an authoritative provider-scoped runtime error for the thread by comparing:
/// 1. Latest `provider_sessions` entry if its `status == "error"` with non-empty `lastError`.
/// 2. Latest executed `runs` entry (excluding queued, rolled-back, and never-started cancelled
///    queued runs) if it failed (`"failed"` / `"error"`) and has a matching `type == "error"`
///    turn item with non-empty `failure.message`.
/// When both candidates exist, prefers the newer failure by `updated_at` so an older session
/// error never masks a newer run failure.
fn extract_thread_provider_error(proj: &ThreadProjection) -> Option<ThreadProviderError> {
    let session_error = proj
        .provider_sessions
        .iter()
        .enumerate()
        .map(|(idx, s)| (str_field(s, "updatedAt").unwrap_or(""), idx, s))
        .max_by(|(a_ts, a_idx, _), (b_ts, b_idx, _)| {
            a_ts.cmp(b_ts).then_with(|| a_idx.cmp(b_idx))
        })
        .and_then(|(updated_at, _, session)| {
            if str_field(session, "status") != Some("error") {
                return None;
            }
            let provider_instance_id = str_field(session, "providerInstanceId")
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let message = str_field(session, "lastError")
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let session_id = str_field(session, "id").unwrap_or("");
            Some(ThreadProviderError {
                event_key: format!("session:{session_id}:{updated_at}"),
                provider_instance_id: provider_instance_id.to_string(),
                message: message.to_string(),
                updated_at: updated_at.to_string(),
            })
        });

    let run_error = proj
        .runs
        .iter()
        .enumerate()
        .filter(|(_, r)| {
            let status = str_field(r, "status");
            if matches!(status, Some("queued" | "rolled_back")) {
                return false;
            }
            // Exclude queued runs that were cancelled before ever starting so they cannot
            // overshadow an earlier-ordinal active run whose turn-start just failed.
            if status == Some("cancelled")
                && str_field(r, "startedAt").is_none()
                && str_field(r, "workStartedAt").is_none()
            {
                return false;
            }
            true
        })
        .max_by(|(a_idx, a), (b_idx, b)| {
            let a_ord = a.get("ordinal").and_then(Value::as_u64).unwrap_or(0);
            let b_ord = b.get("ordinal").and_then(Value::as_u64).unwrap_or(0);
            a_ord.cmp(&b_ord).then_with(|| a_idx.cmp(b_idx))
        })
        .map(|(_, r)| r)
        .and_then(|latest_run| {
            if !matches!(str_field(latest_run, "status"), Some("failed" | "error")) {
                return None;
            }
            let run_id = str_field(latest_run, "id")?;
            let provider_instance_id = str_field(latest_run, "providerInstanceId")
                .or_else(|| {
                    latest_run.get("modelSelection").and_then(|ms| {
                        str_field(ms, "instanceId").or_else(|| str_field(ms, "provider"))
                    })
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())?;

            let item_iter = proj
                .turn_items
                .iter()
                .chain(proj.visible_turn_items.iter().map(|v| &v.item));

            let error_item = item_iter
                .enumerate()
                .filter(|(_, item)| {
                    str_field(item, "type") == Some("error")
                        && str_field(item, "runId") == Some(run_id)
                })
                .filter_map(|(idx, item)| {
                    let message = item
                        .get("failure")
                        .and_then(|f| str_field(f, "message"))
                        .or_else(|| str_field(item, "message"))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?;
                    let updated_at = str_field(item, "updatedAt")
                        .or_else(|| str_field(item, "createdAt"))
                        .or_else(|| str_field(latest_run, "completedAt"))
                        .or_else(|| str_field(latest_run, "startedAt"))
                        .or_else(|| str_field(latest_run, "requestedAt"))
                        .unwrap_or("");
                    let item_id = str_field(item, "id").unwrap_or("");
                    Some((updated_at, idx, item_id, message))
                })
                .max_by(|(a_ts, a_idx, _, _), (b_ts, b_idx, _, _)| {
                    a_ts.cmp(b_ts).then_with(|| a_idx.cmp(b_idx))
                })?;

            Some(ThreadProviderError {
                event_key: format!("run-error:{run_id}:{}:{}", error_item.2, error_item.0),
                provider_instance_id: provider_instance_id.to_string(),
                message: error_item.3.to_string(),
                updated_at: error_item.0.to_string(),
            })
        });

    match (session_error, run_error) {
        (Some(sess), Some(run)) => {
            if run.updated_at >= sess.updated_at {
                Some(run)
            } else {
                Some(sess)
            }
        }
        (Some(sess), None) => Some(sess),
        (None, Some(run)) => Some(run),
        (None, None) => None,
    }
}

/// Port of `getUserQueuedThreadRuns` + `deriveThreadQueueWorkflowState` in
/// `packages/client-runtime/src/state/threadWorkflows.ts`.
fn extract_user_queued_runs(proj: &ThreadProjection) -> Vec<QueuedRunSummary> {
    if !proj
        .runs
        .iter()
        .any(|r| str_field(r, "status") == Some("queued"))
    {
        return Vec::new();
    }
    let msg_by_id: HashMap<&str, &Value> = proj
        .messages
        .iter()
        .filter_map(|m| Some((str_field(m, "id")?, m)))
        .collect();
    let mut entries: Vec<(i64, i64, QueuedRunSummary)> = Vec::new();
    for run in &proj.runs {
        if str_field(run, "status") != Some("queued") {
            continue;
        }
        let Some(run_id) = str_field(run, "id") else {
            continue;
        };
        let message_id = str_field(run, "userMessageId").unwrap_or("");
        let msg = msg_by_id.get(message_id).copied();
        if let Some(m) = msg
            && (m.get("delegatedCompletion").is_some_and(|v| !v.is_null())
                || m.get("notification").is_some_and(|v| !v.is_null()))
        {
            continue;
        }
        if msg.is_none() && message_id == run_id {
            // Provider wake synthetic run without a user message.
            continue;
        }
        let text = msg
            .and_then(|m| str_field(m, "text"))
            .unwrap_or("")
            .to_string();
        let editable = msg
            .and_then(|m| m.get("context"))
            .and_then(|c| c.get("guest"))
            .is_none_or(Value::is_null);
        let fresh_context = run
            .get("freshContext")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let queue_held = run
            .get("queueHeld")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let created_at = msg
            .and_then(|m| str_field(m, "createdAt"))
            .or_else(|| str_field(run, "createdAt"))
            .map(ToString::to_string);
        let queue_pos = run
            .get("queuePosition")
            .and_then(Value::as_i64)
            .unwrap_or(i64::MAX);
        let ordinal = run.get("ordinal").and_then(Value::as_i64).unwrap_or(i64::MAX);
        entries.push((
            queue_pos,
            ordinal,
            QueuedRunSummary {
                run_id: run_id.to_string(),
                message_id: message_id.to_string(),
                text,
                fresh_context,
                queue_held,
                editable,
                created_at,
            },
        ));
    }
    entries.sort_by_key(|(pos, ord, _)| (*pos, *ord));
    entries.into_iter().map(|(_, _, summary)| summary).collect()
}

fn parse_model_selection(thread: &Value) -> Option<ThreadModelSelection> {
    let ms = thread.get("modelSelection")?;
    let model = str_field(ms, "model")?.trim();
    if model.is_empty() {
        return None;
    }
    let provider = str_field(ms, "provider")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let instance_id = str_field(ms, "instanceId")
        .or_else(|| str_field(thread, "providerInstanceId"))
        .or_else(|| str_field(ms, "provider"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    let options = parse_model_selection_options(ms.get("options"));
    Some(ThreadModelSelection {
        instance_id,
        provider,
        model: model.to_string(),
        options,
    })
}

fn parse_model_selection_option_value(val: &Value) -> Option<ModelSelectionOptionValue> {
    match val {
        Value::String(s) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| ModelSelectionOptionValue::Text(trimmed.to_string()))
        }
        Value::Bool(b) => Some(ModelSelectionOptionValue::Bool(*b)),
        _ => None,
    }
}

fn parse_model_selection_options(raw: Option<&Value>) -> Vec<ModelSelectionOption> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    match raw {
        Value::Array(items) => items
            .iter()
            .filter_map(|entry| {
                let id = str_field(entry, "id")?.trim();
                if id.is_empty() {
                    return None;
                }
                let value = parse_model_selection_option_value(entry.get("value")?)?;
                Some(ModelSelectionOption {
                    id: id.to_string(),
                    value,
                })
            })
            .collect(),
        Value::Object(map) => map
            .iter()
            .filter_map(|(raw_id, raw_val)| {
                let id = raw_id.trim();
                if id.is_empty() {
                    return None;
                }
                let value = parse_model_selection_option_value(raw_val)?;
                Some(ModelSelectionOption {
                    id: id.to_string(),
                    value,
                })
            })
            .collect(),
        _ => Vec::new(),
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
            // Multi-select prompts allow checking nothing (`[]`) unless `required: true`.
            let required = q
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(!multi_select);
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

fn find_visible_item<'a>(
    proj: &'a ThreadProjection,
    item_id: &str,
    idx_hint: usize,
) -> Option<&'a ProjectedTurnItem> {
    if let Some(row) = proj.visible_turn_items.get(idx_hint)
        && row.source_item_id == item_id
    {
        return Some(row);
    }
    proj.visible_turn_items
        .iter()
        .rev()
        .find(|r| r.source_item_id == item_id)
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    let mut chars = value.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn extract_mcp_text_blocks(value: &Value, depth: usize) -> Option<String> {
    if depth > 4 {
        return None;
    }
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Array(items) => {
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                let text = extract_mcp_text_blocks(item, depth + 1)?;
                if !text.is_empty() {
                    parts.push(text);
                }
            }
            Some(parts.join("\n"))
        }
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("text")
                && let Some(text) = map.get("text").and_then(Value::as_str)
            {
                return Some(text.to_string());
            }
            if map.get("type").and_then(Value::as_str) == Some("image") {
                return Some("[image]".to_string());
            }
            if map.get("type").and_then(Value::as_str) == Some("resource_link")
                && let Some(uri) = map.get("uri").and_then(Value::as_str)
            {
                return Some(uri.to_string());
            }
            if map.get("type").and_then(Value::as_str) == Some("resource")
                && let Some(resource) = map.get("resource").and_then(Value::as_object)
            {
                if let Some(text) = resource.get("text").and_then(Value::as_str) {
                    return Some(text.to_string());
                }
                if let Some(uri) = resource.get("uri").and_then(Value::as_str) {
                    return Some(uri.to_string());
                }
            }
            let keys: Vec<&str> = map
                .keys()
                .map(String::as_str)
                .filter(|k| *k != "isError" && *k != "is_error")
                .collect();
            if keys.len() == 1 && keys[0] == "content" {
                return map
                    .get("content")
                    .and_then(|v| extract_mcp_text_blocks(v, depth + 1));
            }
            if keys.len() == 2
                && keys.contains(&"content")
                && keys.contains(&"structuredContent")
            {
                let text = map
                    .get("content")
                    .and_then(|v| extract_mcp_text_blocks(v, depth + 1));
                if let Some(t) = text
                    && !t.trim().is_empty()
                {
                    return Some(t);
                }
                return map
                    .get("structuredContent")
                    .and_then(|v| serde_json::to_string_pretty(v).ok());
            }
            None
        }
        _ => None,
    }
}

fn format_pretty_json_if_valid(raw: &str) -> String {
    let trimmed = raw.trim();
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
        && let Ok(pretty) = serde_json::to_string_pretty(&parsed)
    {
        return pretty;
    }
    raw.to_string()
}

fn format_diff_pair(old_text: &str, new_text: &str) -> String {
    let mut lines = Vec::new();
    for line in old_text.lines() {
        lines.push(format!("- {line}"));
    }
    for line in new_text.lines() {
        lines.push(format!("+ {line}"));
    }
    lines.join("\n")
}

fn format_file_changes_array(items: &[Value]) -> Option<String> {
    if items.is_empty() {
        return None;
    }
    let mut blocks = Vec::with_capacity(items.len());
    for entry in items {
        let map = entry.as_object()?;
        let path = first_string_by_keys(
            map,
            &["path", "filePath", "file_path", "relativePath", "targetFile", "target_file"],
        )?;
        let kind = first_string_by_keys(map, &["kind", "action", "operation", "op", "type"])
            .unwrap_or("edit")
            .to_ascii_uppercase();
        let mut section = vec![format!("{kind} {path}")];

        if let Some(patch) = first_string_by_keys(map, &["patch", "diff", "unifiedDiff"]) {
            section.push(patch.trim_end().to_string());
        } else if let Some(content) = first_string_by_keys(map, &["content", "contents", "text", "newContent"]) {
            section.push(content.trim_end().to_string());
        } else if let (Some(old_s), Some(new_s)) = (
            first_string_by_keys(map, &["oldString", "old_string", "oldText", "old_text", "search"]),
            first_string_by_keys(map, &["newString", "new_string", "newText", "new_text", "replace"]),
        ) {
            section.push(format_diff_pair(old_s, new_s));
        } else if let Some(edits) = map.get("edits").and_then(Value::as_array) {
            for edit in edits {
                if let Some(em) = edit.as_object() {
                    if let (Some(old_s), Some(new_s)) = (
                        first_string_by_keys(em, &["oldString", "old_string", "oldText", "old_text", "search"]),
                        first_string_by_keys(em, &["newString", "new_string", "newText", "new_text", "replace"]),
                    ) {
                        section.push(format_diff_pair(old_s, new_s));
                    } else if let Some(text) = first_string_by_keys(em, &["newText", "text", "content"]) {
                        section.push(text.trim_end().to_string());
                    }
                }
            }
        }
        blocks.push(section.join("\n"));
    }
    Some(blocks.join("\n\n"))
}

fn format_file_list_array(items: &[Value]) -> Option<String> {
    if items.is_empty() {
        return None;
    }
    let mut lines = Vec::with_capacity(items.len());
    for entry in items {
        if let Some(s) = entry.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            lines.push(s.to_string());
            continue;
        }
        let map = entry.as_object()?;
        let path = first_string_by_keys(
            map,
            &["path", "filePath", "file_path", "relativePath", "fileName", "filename"],
        )?;
        let start = map
            .get("startLine")
            .or_else(|| map.get("start_line"))
            .or_else(|| map.get("offset"))
            .and_then(Value::as_u64);
        let end = map
            .get("endLine")
            .or_else(|| map.get("end_line"))
            .and_then(Value::as_u64);
        match (start, end) {
            (Some(s), Some(e)) => lines.push(format!("{path} (L{s}-L{e})")),
            (Some(s), None) => lines.push(format!("{path} (L{s}+)")),
            _ => lines.push(path.to_string()),
        }
    }
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

fn format_dynamic_tool_input(value: &Value, max_chars: usize) -> Option<String> {
    match value {
        Value::Null => None,
        Value::Object(map) => {
            if map.is_empty() {
                return None;
            }
            if map.get("truncated").and_then(Value::as_bool) == Some(true)
                && let Some(summary) = map
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                return Some(truncate_chars(summary, max_chars));
            }
            let mut lines = Vec::with_capacity(map.len());
            for (key, val) in map {
                if matches!(key.as_str(), "changes" | "edits")
                    && let Some(arr) = val.as_array()
                    && let Some(formatted) = format_file_changes_array(arr)
                {
                    lines.push(formatted);
                    continue;
                }
                if matches!(key.as_str(), "files" | "paths")
                    && let Some(arr) = val.as_array()
                    && let Some(formatted) = format_file_list_array(arr)
                {
                    lines.push(formatted);
                    continue;
                }
                let rendered = match val {
                    Value::String(s) if !s.is_empty() => format_pretty_json_if_valid(s),
                    Value::Object(_) | Value::Array(_) => {
                        let compact = serde_json::to_string(val).unwrap_or_default();
                        if compact.len() <= 140 {
                            compact
                        } else {
                            serde_json::to_string_pretty(val).unwrap_or(compact)
                        }
                    }
                    other => serde_json::to_string(other).unwrap_or_default(),
                };
                if rendered.contains('\n') {
                    lines.push(format!("{key}\n{rendered}"));
                } else {
                    lines.push(format!("{key} {rendered}"));
                }
            }
            if lines.is_empty() {
                None
            } else {
                Some(truncate_chars(&lines.join("\n\n"), max_chars))
            }
        }
        other => format_json_preview(other, max_chars),
    }
}

fn format_dynamic_tool_output(value: &Value, max_chars: usize) -> Option<String> {
    let target = if let Some(map) = value.as_object()
        && map.contains_key("__mcpApp")
        && let Some(result) = map.get("result")
    {
        result
    } else {
        value
    };
    if let Some(text) = extract_mcp_text_blocks(target, 0) {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            let formatted = format_pretty_json_if_valid(trimmed);
            return Some(truncate_chars(&formatted, max_chars));
        }
    }
    format_json_preview(target, max_chars)
}

pub fn project_turn_item_detail(item: &Value) -> (Option<String>, Option<String>) {
    let item_type = str_field(item, "type").unwrap_or("unknown");
    let text = projected_text(item, item_type).map(Cow::into_owned);
    let mut detail = projected_detail(item, item_type).map(Cow::into_owned);
    if item_type == "command_execution"
        && let Some(code) = item.get("exitCode").and_then(Value::as_i64)
        && code != 0
    {
        let suffix = format!("exit {code}");
        match &mut detail {
            Some(existing) if !existing.trim().is_empty() => {
                if !existing.contains(&suffix) {
                    existing.push_str("\n\n");
                    existing.push_str(&suffix);
                }
            }
            _ => detail = Some(suffix),
        }
    }
    (text, detail)
}

fn format_json_preview(value: &Value, max_chars: usize) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(truncate_chars(trimmed, max_chars))
            }
        }
        Value::Array(arr) if arr.is_empty() => None,
        Value::Object(map) if map.is_empty() => None,
        other => serde_json::to_string_pretty(other)
            .ok()
            .map(|rendered| truncate_chars(&rendered, max_chars)),
    }
}

fn format_tokens_compact(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        let v = tokens as f64 / 1_000_000.0;
        let s = format!("{v:.1}");
        format!("{}m", s.trim_end_matches(".0"))
    } else if tokens >= 1_000 {
        format!("{}k", (tokens + 500) / 1_000)
    } else {
        tokens.to_string()
    }
}

fn collect_tool_paths(value: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 4 || out.len() >= 8 {
        return;
    }
    const PATH_KEYS: &[&str] = &[
        "path",
        "filePath",
        "file_path",
        "relativePath",
        "filename",
        "fileName",
        "newPath",
        "oldPath",
        "target_file",
        "targetFile",
    ];
    match value {
        Value::Array(entries) => {
            for entry in entries {
                collect_tool_paths(entry, out, depth + 1);
                if out.len() >= 8 {
                    return;
                }
            }
        }
        Value::Object(map) => {
            for key in PATH_KEYS {
                if let Some(s) = map.get(*key).and_then(Value::as_str).map(str::trim)
                    && !s.is_empty()
                    && !out.iter().any(|existing| existing == s)
                {
                    out.push(s.to_string());
                    if out.len() >= 8 {
                        return;
                    }
                }
            }
            for nested in [
                "files",
                "items",
                "edits",
                "locations",
                "item",
                "input",
                "arguments",
                "rawInput",
                "changes",
            ] {
                if let Some(child) = map.get(nested) {
                    collect_tool_paths(child, out, depth + 1);
                    if out.len() >= 8 {
                        return;
                    }
                }
            }
        }
        _ => {}
    }
}

fn first_string_by_keys<'a>(map: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = map.get(*key).and_then(Value::as_str).map(str::trim)
            && !s.is_empty()
        {
            return Some(s);
        }
    }
    None
}

fn search_target_basename(raw: &str) -> Option<&str> {
    raw.rsplit(['/', '\\']).find(|part| !part.is_empty() && *part != ".")
}

fn format_search_input_label(input: &Value) -> Option<String> {
    let map = input.as_object()?;
    let query = first_string_by_keys(
        map,
        &["pattern", "query", "searchTerm", "regex", "grep", "needle", "text"],
    );
    let glob = first_string_by_keys(
        map,
        &["glob", "globPattern", "glob_pattern", "include", "filePattern", "file_pattern"],
    );
    let target = first_string_by_keys(
        map,
        &["path", "target_directory", "targetDirectory", "directory", "cwd", "root"],
    )
    .and_then(search_target_basename);

    match (query, glob, target) {
        (Some(q), _, Some(t)) => Some(format!("Searched {} in {}", truncate_chars(q, 48), t)),
        (None, Some(g), Some(t)) => Some(format!("Searched files {} in {}", truncate_chars(g, 48), t)),
        (None, Some(g), None) => Some(format!("Searched files {}", truncate_chars(g, 48))),
        (Some(q), _, None) => Some(format!("Searched {}", truncate_chars(q, 56))),
        (None, None, Some(t)) => Some(format!("Searched in {t}")),
        (None, None, None) => None,
    }
}

fn strip_mcp_tool_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some((_, rest)) = trimmed.rsplit_once("__")
        && !rest.is_empty()
    {
        return rest;
    }
    if let Some((_, rest)) = trimmed.rsplit_once('.')
        && !rest.is_empty()
    {
        return rest;
    }
    for prefix in [
        "mcp_workspace_",
        "mcp_t3_code_",
        "mcp_t3code_",
        "workspace_",
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix)
            && !rest.is_empty()
        {
            return rest;
        }
    }
    trimmed
}

fn resolve_t3_mcp_tool_title(
    tool_name: &str,
    status: Option<&str>,
    input: Option<&Value>,
) -> Option<String> {
    let bare = strip_mcp_tool_prefix(tool_name).to_ascii_lowercase();
    let in_progress = matches!(status, Some("running" | "pending" | "waiting" | "inProgress"));
    let failed = matches!(status, Some("failed"));
    let stopped = matches!(status, Some("cancelled" | "interrupted" | "stopped"));

    // Mirrors `packages/shared/src/t3McpToolPresentation.ts`
    let (action, running, completed, detail): (&str, &str, &str, &str) = match bare.as_str() {
        "pull_request_read" | "read_pull_request" | "get_pull_request" => {
            ("Read", "Reading", "Read", "a pull request")
        }
        "pull_request_list" | "list_pull_requests" => ("List", "Listing", "Listed", "pull requests"),
        "pull_request_create" | "create_pull_request" => {
            ("Open", "Opening", "Opened", "a pull request")
        }
        "pull_request_update" | "update_pull_request" => {
            ("Update", "Updating", "Updated", "a pull request")
        }
        "pull_request_respond" => ("Respond", "Responding", "Responded", "on a pull request"),
        "pull_request_review" => ("Review", "Reviewing", "Reviewed", "a pull request"),
        "pull_request_merge" => ("Merge", "Merging", "Merged", "a pull request"),
        "link_pull_request" => ("Link", "Linking", "Linked", "a pull request"),
        "link_pull_requests" => ("Link", "Linking", "Linked", "pull requests"),
        "unlink_pull_request" => ("Unlink", "Unlinking", "Unlinked", "a pull request"),
        "list_thread_pull_requests" => ("Check", "Checking", "Checked", "linked pull requests"),
        "watch_pull_request" => ("Watch", "Watching", "Watching", "a pull request"),
        "unwatch_pull_request" => ("Stop watching", "Unwatching", "Stopped watching", "a pull request"),
        "write_pull_request_guides" => ("Write", "Writing", "Started writing", "review guides"),
        "read_pull_request_guide" => ("Read", "Reading", "Read", "a review guide"),
        "ci_logs" => ("Read", "Reading", "Read", "CI logs"),
        "ci_rerun" => ("Re-run", "Re-running", "Re-ran", "CI"),
        "list_issues" => ("List", "Listing", "Listed", "issues"),
        "read_issue" => ("Read", "Reading", "Read", "an issue"),
        "create_issue" => ("File", "Filing", "Filed", "an issue"),
        "comment_on_issue" => ("Comment on", "Commenting on", "Commented on", "an issue"),
        "set_issue_state" => ("Change", "Changing", "Changed", "an issue's state"),
        "link_issue" => ("Link", "Linking", "Linked", "an issue"),
        "unlink_issue" => ("Unlink", "Unlinking", "Unlinked", "an issue"),
        "list_thread_issues" => ("Check", "Checking", "Checked", "linked issues"),
        "delegate_task" => ("Delegate", "Delegating", "Delegated", "a child task"),
        "task_status" => ("Get", "Getting", "Got", "delegated task status"),
        "task_cancel" => ("Cancel", "Canceling", "Requested cancellation of", "a delegated task"),
        "schedule_task" => ("Schedule", "Scheduling", "Scheduled", "a task"),
        "list_scheduled_tasks" => ("List", "Listing", "Listed", "scheduled tasks"),
        "update_scheduled_task" => ("Update", "Updating", "Updated", "a scheduled task"),
        "delete_scheduled_task" => ("Delete", "Deleting", "Deleted", "a scheduled task"),
        "run_scheduled_task_now" => ("Run", "Running", "Ran", "a scheduled task"),
        "create_threads" => ("Create", "Creating", "Created", "zxcz Code threads"),
        "t3_thread_start" => ("Start", "Starting", "Started", "a zxcz Code thread"),
        "t3_thread_list" => ("List", "Listing", "Listed", "zxcz Code threads"),
        "t3_thread_read" => ("Read", "Reading", "Read", "a zxcz Code thread"),
        "t3_thread_send" => ("Send", "Sending", "Sent", "to a zxcz Code thread"),
        "t3_thread_wait" => ("Wait", "Waiting", "Waited", "for a zxcz Code thread"),
        "t3_thread_watch" => ("Watch", "Watching", "Watching", "a zxcz Code thread"),
        "t3_thread_unwatch" => ("Stop watching", "Unwatching", "Stopped watching", "a zxcz Code thread"),
        "t3_thread_interrupt" => ("Interrupt", "Interrupting", "Interrupted", "a zxcz Code thread"),
        "t3_thread_search" => ("Search", "Searching", "Searched", "thread content"),
        "t3_thread_fork" => ("Fork", "Forking", "Forked", "this thread"),
        "t3_thread_update" => ("Update", "Updating", "Updated", "thread metadata"),
        "t3_thread_organize" => ("Organize", "Organizing", "Organized", "a thread"),
        "t3_thread_configuration" => ("Read", "Reading", "Read", "thread configuration"),
        "t3_thread_configure" => ("Configure", "Configuring", "Configured", "thread settings"),
        "t3_worktree_handoff" => ("Hand off", "Handing off", "Handed off", "thread to a git worktree"),
        "t3_worktree_status" => ("Get", "Getting", "Got", "worktree status"),
        "preview_open" => ("Open", "Opening", "Opened", "a page in preview browser"),
        "preview_navigate" => ("Navigate", "Navigating", "Navigated", "the preview browser"),
        "preview_snapshot" => ("Snapshot", "Snapshotting", "Snapshotted", "the preview page"),
        "preview_click" => ("Click", "Clicking", "Clicked", "in the preview browser"),
        "preview_type" => ("Type", "Typing", "Typed", "in the preview browser"),
        "preview_evaluate" => ("Evaluate", "Evaluating", "Evaluated", "script in preview browser"),
        "device_list" => ("List", "Listing", "Listed", "simulators and emulators"),
        "device_open" => ("Open", "Opening", "Opened", "a device"),
        "device_screenshot" => ("Screenshot", "Screenshotting", "Screenshotted", "the device"),
        "orchestrator_capabilities" => ("Get", "Getting", "Got", "orchestration capabilities"),
        _ => return None,
    };

    let pr_number = input
        .and_then(Value::as_object)
        .and_then(|map| map.get("number").and_then(Value::as_u64))
        .filter(|n| *n > 0);
    let target_text = if bare.contains("pull_request") && detail.contains("a pull request") {
        if let Some(num) = pr_number {
            format!("PR #{num}")
        } else {
            detail.to_string()
        }
    } else {
        detail.to_string()
    };

    let verb = if in_progress {
        running.to_string()
    } else if failed {
        format!("Failed to {}", action.to_ascii_lowercase())
    } else if stopped {
        format!("Stopped {}", running.to_ascii_lowercase())
    } else {
        completed.to_string()
    };

    Some(format!("{verb} {target_text}"))
}

fn dynamic_tool_title(item: &Value) -> String {
    let raw_title = str_field(item, "title")
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("dynamic_tool"));
    let tool_name = str_field(item, "toolName").map(str::trim).filter(|s| !s.is_empty());
    let status = str_field(item, "status");
    let input = item.get("input");

    if let Some(name) = tool_name {
        // 1. Known zxcz / T3 MCP tools (matches Web's human-readable labels)
        if let Some(human) = resolve_t3_mcp_tool_title(name, status, input) {
            return human;
        }
        // 2. Skill & JS REPL tools
        if name == "Skill" {
            if let Some(skill) = input
                .and_then(Value::as_object)
                .and_then(|m| m.get("skill").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return format!("Skill: {skill}");
            }
        }
        if matches!(name, "js" | "cua_repl.js" | "node_repl.js") {
            if let Some(t) = input
                .and_then(Value::as_object)
                .and_then(|m| m.get("title").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return t.to_string();
            }
            if let Some(t) = raw_title
                && !t.eq_ignore_ascii_case("js")
                && !t.eq_ignore_ascii_case(name)
            {
                return t.to_string();
            }
            return if name == "cua_repl.js" {
                "Computer use".to_string()
            } else {
                "Run JavaScript".to_string()
            };
        }

        // 3. File Read / Search / Edit / Shell tools (WebCodex / MCP / Claude / Codex)
        let bare = strip_mcp_tool_prefix(name).to_ascii_lowercase();
        let compact_token = bare.replace(['_', '-', ' '], "");
        if matches!(
            compact_token.as_str(),
            "read" | "readfile" | "readfiles" | "viewfile" | "openfile" | "cat"
        ) {
            let mut paths = Vec::new();
            if let Some(inp) = input {
                collect_tool_paths(inp, &mut paths, 0);
            }
            if let Some(first) = paths.first() {
                return if paths.len() > 1 {
                    format!("Read {first} +{} more", paths.len() - 1)
                } else {
                    format!("Read {first}")
                };
            }
            return "Read file".to_string();
        }
        if matches!(
            compact_token.as_str(),
            "grep"
                | "glob"
                | "find"
                | "rg"
                | "ls"
                | "searchprojecttexts"
                | "grepsearch"
                | "findbyname"
                | "listdir"
                | "searchfiles"
        ) {
            if let Some(inp) = input
                && let Some(label) = format_search_input_label(inp)
            {
                return label;
            }
        }
        if matches!(
            compact_token.as_str(),
            "editfile"
                | "editprojectfiles"
                | "writefile"
                | "applypatch"
                | "replacefilecontent"
                | "multireplacefilecontent"
        ) {
            let mut paths = Vec::new();
            if let Some(inp) = input {
                collect_tool_paths(inp, &mut paths, 0);
            }
            if let Some(first) = paths.first() {
                return if paths.len() > 1 {
                    format!("Edited {first} +{} more", paths.len() - 1)
                } else {
                    format!("Edited {first}")
                };
            }
        }
        if matches!(
            compact_token.as_str(),
            "runshell" | "runcommand" | "bash" | "shell" | "terminal" | "execcommand"
        ) {
            if let Some(cmd) = input
                .and_then(Value::as_object)
                .and_then(|m| first_string_by_keys(m, &["command", "cmd", "commandLine"]))
            {
                return format!("Ran {}", truncate_chars(cmd, 72));
            }
        }
    }

    if let Some(t) = raw_title {
        return t.to_string();
    }
    if let Some(img) = str_field(item, "viewedImagePath").map(str::trim).filter(|s| !s.is_empty()) {
        return format!("Viewed {img}");
    }
    if let Some(name) = tool_name {
        return format!("Run {name}");
    }
    "Tool call".to_string()
}

fn projected_text<'a>(item: &'a Value, item_type: &str) -> Option<Cow<'a, str>> {
    match item_type {
        "user_message" | "assistant_message" | "reasoning" => {
            str_field(item, "text").map(Cow::Borrowed)
        }
        "proposed_plan" => str_field(item, "markdown").map(Cow::Borrowed),
        "command_execution" => str_field(item, "input").map(Cow::Borrowed),
        "system_notice" | "run_interrupt_request" | "run_interrupt_result" => {
            str_field(item, "message").map(Cow::Borrowed)
        }
        "error" => item
            .get("failure")
            .and_then(|f| str_field(f, "message"))
            .map(Cow::Borrowed),
        "subagent" => str_field(item, "prompt").map(Cow::Borrowed),
        "dynamic_tool" => item
            .get("input")
            .and_then(|v| format_dynamic_tool_input(v, 8_192))
            .map(Cow::Owned)
            .or_else(|| str_field(item, "viewedImagePath").map(Cow::Borrowed)),
        "file_change" => {
            if let Some(diff) = str_field(item, "diffStr").filter(|s| !s.trim().is_empty()) {
                return Some(Cow::Borrowed(diff));
            }
            if let Some(changes) = item.get("changes").and_then(Value::as_array)
                && !changes.is_empty()
            {
                let lines: Vec<String> = changes
                    .iter()
                    .filter_map(|c| {
                        let path = str_field(c, "path")?;
                        let add = c.get("additions").and_then(Value::as_u64);
                        let del = c.get("deletions").and_then(Value::as_u64);
                        match (add, del) {
                            (Some(a), Some(d)) => Some(format!("{path} (+{a} -{d})")),
                            _ => Some(path.to_string()),
                        }
                    })
                    .collect();
                if !lines.is_empty() {
                    return Some(Cow::Owned(lines.join("\n")));
                }
            }
            str_field(item, "fileName").map(Cow::Borrowed)
        }
        "file_search" => str_field(item, "pattern").map(Cow::Borrowed),
        "web_search" => item
            .get("patterns")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .filter(|s| !s.is_empty())
            .map(Cow::Owned),
        "todo_list" => item
            .get("steps")
            .and_then(Value::as_array)
            .map(|steps| {
                steps
                    .iter()
                    .filter_map(|s| {
                        let text = str_field(s, "text")?;
                        let mark = match str_field(s, "status") {
                            Some("completed") => "[x]",
                            Some("running") => "[~]",
                            _ => "[ ]",
                        };
                        Some(format!("{mark} {text}"))
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|s| !s.is_empty())
            .map(Cow::Owned),
        "approval_request" => str_field(item, "prompt")
            .or_else(|| str_field(item, "requestKind"))
            .map(Cow::Borrowed),
        "user_input_request" => item
            .get("questions")
            .and_then(Value::as_array)
            .map(|qs| {
                qs.iter()
                    .filter_map(|q| str_field(q, "question"))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|s| !s.is_empty())
            .map(Cow::Owned),
        "compaction" | "handoff" => str_field(item, "summary").map(Cow::Borrowed),
        "notification" => str_field(item, "message")
            .or_else(|| str_field(item, "body"))
            .map(Cow::Borrowed),
        _ => str_field(item, "summary")
            .or_else(|| str_field(item, "text"))
            .or_else(|| str_field(item, "message"))
            .map(Cow::Borrowed),
    }
}

fn projected_detail<'a>(item: &'a Value, item_type: &str) -> Option<Cow<'a, str>> {
    match item_type {
        "command_execution" => str_field(item, "output").map(Cow::Borrowed),
        "subagent" => str_field(item, "result")
            .or_else(|| str_field(item, "progress"))
            .map(Cow::Borrowed),
        "dynamic_tool" => item
            .get("output")
            .and_then(|v| format_dynamic_tool_output(v, 16_384))
            .map(Cow::Owned),
        "file_search" => item
            .get("results")
            .and_then(Value::as_array)
            .map(|res| {
                res.iter()
                    .take(40)
                    .filter_map(|r| {
                        let path = str_field(r, "path").or_else(|| str_field(r, "filePath"))?;
                        let line = r.get("line").and_then(Value::as_u64);
                        Some(match line {
                            Some(l) => format!("{path}:{l}"),
                            None => path.to_string(),
                        })
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|s| !s.is_empty())
            .map(Cow::Owned),
        "web_search" => item
            .get("results")
            .and_then(Value::as_array)
            .map(|res| {
                res.iter()
                    .take(20)
                    .filter_map(|r| {
                        let title = str_field(r, "title").unwrap_or("");
                        let url = str_field(r, "url").unwrap_or("");
                        if title.is_empty() && url.is_empty() {
                            None
                        } else if title.is_empty() {
                            Some(url.to_string())
                        } else if url.is_empty() {
                            Some(title.to_string())
                        } else {
                            Some(format!("{title} — {url}"))
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|s| !s.is_empty())
            .map(Cow::Owned),
        "approval_request" => str_field(item, "reason").map(Cow::Borrowed),
        _ => str_field(item, "detail").map(Cow::Borrowed),
    }
}

fn projected_title<'a>(item: &'a Value) -> Option<Cow<'a, str>> {
    let item_type = str_field(item, "type").unwrap_or("");
    match item_type {
        "dynamic_tool" => Some(Cow::Owned(dynamic_tool_title(item))),
        "file_change" => {
            if let Some(t) = str_field(item, "title").filter(|s| !s.trim().is_empty()) {
                return Some(Cow::Borrowed(t));
            }
            if let Some(changes) = item.get("changes").and_then(Value::as_array)
                && changes.len() > 1
            {
                return Some(Cow::Owned(format!("Changed {} files", changes.len())));
            }
            str_field(item, "fileName").map(Cow::Borrowed)
        }
        "file_search" => str_field(item, "title")
            .filter(|s| !s.trim().is_empty())
            .map(Cow::Borrowed)
            .or_else(|| {
                str_field(item, "pattern")
                    .filter(|s| !s.trim().is_empty())
                    .map(|p| Cow::Owned(format!("Searched {}", truncate_chars(p, 56))))
            })
            .or(Some(Cow::Borrowed("Searched files"))),
        "web_search" => str_field(item, "title")
            .filter(|s| !s.trim().is_empty())
            .map(Cow::Borrowed)
            .or_else(|| {
                item.get("patterns")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(|p| Cow::Owned(format!("Searched the web: {}", truncate_chars(p, 56))))
            })
            .or(Some(Cow::Borrowed("Searched the web"))),
        "todo_list" => {
            if let Some(steps) = item.get("steps").and_then(Value::as_array) {
                let done = steps
                    .iter()
                    .filter(|s| str_field(s, "status") == Some("completed"))
                    .count();
                let current = steps
                    .iter()
                    .find(|s| str_field(s, "status") == Some("running"))
                    .or_else(|| steps.iter().find(|s| str_field(s, "status") == Some("pending")))
                    .and_then(|s| str_field(s, "text"));
                let label = match current {
                    Some(cur) => format!("Tasks {done}/{} · {}", steps.len(), truncate_chars(cur, 48)),
                    None => format!("Tasks {done}/{}", steps.len()),
                };
                return Some(Cow::Owned(label));
            }
            Some(Cow::Borrowed("Tasks"))
        }
        "compaction" => {
            let status = str_field(item, "status");
            let label = match status {
                Some("failed") => "Context compaction failed".to_string(),
                Some("cancelled" | "interrupted") => "Context compaction stopped".to_string(),
                Some("running" | "pending") => "Compacting context".to_string(),
                _ => match (
                    item.get("beforeTokenCount").and_then(Value::as_u64),
                    item.get("afterTokenCount").and_then(Value::as_u64),
                ) {
                    (Some(before), Some(after)) => format!(
                        "Context compacted {} → {} tokens",
                        format_tokens_compact(before),
                        format_tokens_compact(after)
                    ),
                    _ => "Context compacted".to_string(),
                },
            };
            Some(Cow::Owned(label))
        }
        "thread_created" => {
            if let Some(model) = str_field(item, "targetModel") {
                Some(Cow::Owned(format!("Created thread ({model})")))
            } else {
                Some(Cow::Borrowed("Created thread"))
            }
        }
        "handoff" => Some(Cow::Borrowed("Context handoff")),
        "checkpoint" => str_field(item, "title")
            .filter(|s| !s.trim().is_empty())
            .map(Cow::Borrowed)
            .or_else(|| {
                item.get("files")
                    .and_then(Value::as_array)
                    .filter(|f| !f.is_empty())
                    .map(|f| {
                        Cow::Owned(if f.len() == 1 {
                            "Checkpoint · 1 file".to_string()
                        } else {
                            format!("Checkpoint · {} files", f.len())
                        })
                    })
            }),
        "approval_request" => str_field(item, "title")
            .filter(|s| !s.trim().is_empty())
            .map(Cow::Borrowed)
            .or(Some(Cow::Borrowed("Approval requested"))),
        "user_input_request" => str_field(item, "title")
            .filter(|s| !s.trim().is_empty())
            .map(Cow::Borrowed)
            .or_else(|| {
                item.get("questions")
                    .and_then(Value::as_array)
                    .and_then(|qs| qs.first())
                    .and_then(|q| str_field(q, "header").or_else(|| str_field(q, "question")))
                    .map(Cow::Borrowed)
            })
            .or(Some(Cow::Borrowed("Question"))),
        _ => str_field(item, "title")
            .or_else(|| str_field(item, "fileName"))
            .map(Cow::Borrowed),
    }
}

fn projected_streaming(item: &Value) -> bool {
    item.get("streaming")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn find_linked_subagent<'a>(item: &Value, subagents: &'a [Value]) -> Option<&'a Value> {
    let item_type = str_field(item, "type").unwrap_or("");
    if item_type == "subagent" {
        if let Some(sid) = str_field(item, "subagentId") {
            return subagents.iter().find(|a| str_field(a, "id") == Some(sid));
        }
        return None;
    }
    if item_type == "notification" {
        let source = item.get("source")?.as_object()?;
        let kind = source.get("kind").and_then(Value::as_str)?;
        let cid = source
            .get("childThreadId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        if kind == "delegated_task" {
            if let Some(task_ids) = source.get("taskIds").and_then(Value::as_array) {
                if task_ids.len() > 1 {
                    return None;
                }
                if let Some(tid) = task_ids.first().and_then(Value::as_str)
                    && let Some(found) = subagents.iter().find(|a| str_field(a, "id") == Some(tid))
                {
                    return Some(found);
                }
            }
            return subagents
                .iter()
                .find(|a| str_field(a, "childThreadId") == Some(cid));
        } else if kind == "subagent" || kind == "background_task" {
            return subagents
                .iter()
                .find(|a| str_field(a, "childThreadId") == Some(cid));
        }
    }
    None
}

fn format_subagent_meta_detail(
    driver: &str,
    child_thread_id: &str,
    outcome: &str,
    extra: Option<&str>,
) -> String {
    let header = format!("__subagent__:{driver}|{child_thread_id}|{outcome}");
    match extra.map(str::trim).filter(|s| !s.is_empty()) {
        Some(body) => format!("{header}\n{body}"),
        None => header,
    }
}

fn project_transcript_row(row: &ProjectedTurnItem, subagents: &[Value]) -> TranscriptRow {
    let item = &row.item;
    let item_type = str_field(item, "type").unwrap_or("unknown").to_string();
    let created_at = str_field(item, "createdAt")
        .or_else(|| str_field(item, "startedAt"))
        .map(ToString::to_string);
    let updated_at = str_field(item, "updatedAt")
        .or_else(|| str_field(item, "completedAt"))
        .map(ToString::to_string);

    if item_type == "subagent" {
        let live = find_linked_subagent(item, subagents);
        let status = live
            .and_then(|a| str_field(a, "status"))
            .or_else(|| str_field(item, "status"))
            .unwrap_or("running");
        let driver = live
            .and_then(|a| str_field(a, "driver"))
            .or_else(|| str_field(item, "driver"))
            .unwrap_or("");
        let child_tid = live
            .and_then(|a| str_field(a, "childThreadId"))
            .or_else(|| str_field(item, "childThreadId"))
            .unwrap_or("");
        let title = live
            .and_then(|a| str_field(a, "title"))
            .or_else(|| str_field(item, "title"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Subagent")
            .to_string();
        let result = live
            .and_then(|a| str_field(a, "result"))
            .or_else(|| str_field(item, "result"))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let progress = live
            .and_then(|a| str_field(a, "progress"))
            .or_else(|| str_field(item, "progress"))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let prompt = live
            .and_then(|a| str_field(a, "prompt"))
            .or_else(|| str_field(item, "prompt"))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let settled = matches!(status, "completed" | "failed" | "cancelled" | "interrupted");
        let primary_body = if settled {
            result.or(progress).or(prompt)
        } else {
            progress.or(result).or(prompt)
        };
        let extra = match (prompt, result) {
            (Some(p), Some(r)) if p != r => Some(p),
            _ => None,
        };
        let outcome = match status {
            "completed" => "completed",
            "failed" => "failed",
            "cancelled" | "interrupted" => "cancelled",
            _ => status,
        };
        return TranscriptRow {
            position: row.position,
            item_id: row.source_item_id.clone(),
            item_type,
            ordinal: item.get("ordinal").and_then(Value::as_i64).unwrap_or(0),
            run_id: str_field(item, "runId").map(ToString::to_string),
            status: Some(status.to_string()),
            streaming: projected_streaming(item),
            title: Some(title),
            text: primary_body.map(ToString::to_string),
            detail: Some(format_subagent_meta_detail(driver, child_tid, outcome, extra)),
            created_at,
            updated_at,
        };
    }

    if item_type == "notification" {
        let outcome = str_field(item, "outcome").unwrap_or("completed");
        let mapped_status = match outcome {
            "completed" => "completed",
            "failed" => "failed",
            "cancelled" => "cancelled",
            "updated" => "in_progress",
            "unknown" => "unknown",
            _ => str_field(item, "status").unwrap_or("completed"),
        };
        if let Some(agent) = find_linked_subagent(item, subagents) {
            let driver = str_field(agent, "driver").unwrap_or("");
            let child_tid = str_field(agent, "childThreadId")
                .or_else(|| {
                    item.get("source")
                        .and_then(|s| str_field(s, "childThreadId"))
                })
                .unwrap_or("");
            let title = str_field(agent, "title")
                .or_else(|| str_field(item, "summary"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Subagent")
                .to_string();
            let primary_text = if outcome == "updated" {
                str_field(item, "summary")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| str_field(item, "detail").map(str::trim).filter(|s| !s.is_empty()))
                    .or_else(|| str_field(agent, "progress").map(str::trim).filter(|s| !s.is_empty()))
            } else {
                str_field(agent, "result")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| str_field(item, "detail").map(str::trim).filter(|s| !s.is_empty()))
                    .or_else(|| str_field(agent, "progress").map(str::trim).filter(|s| !s.is_empty()))
                    .or_else(|| str_field(item, "summary").map(str::trim).filter(|s| !s.is_empty()))
            };
            let extra = str_field(item, "detail")
                .map(str::trim)
                .filter(|s| !s.is_empty() && Some(*s) != primary_text);
            return TranscriptRow {
                position: row.position,
                item_id: row.source_item_id.clone(),
                item_type,
                ordinal: item.get("ordinal").and_then(Value::as_i64).unwrap_or(0),
                run_id: str_field(item, "runId").map(ToString::to_string),
                status: Some(mapped_status.to_string()),
                streaming: false,
                title: Some(title),
                text: primary_text.map(ToString::to_string),
                detail: Some(format_subagent_meta_detail(driver, child_tid, outcome, extra)),
                created_at,
                updated_at,
            };
        }
        let summary = str_field(item, "summary")
            .or_else(|| str_field(item, "title"))
            .map(ToString::to_string);
        let detail = str_field(item, "detail")
            .or_else(|| str_field(item, "message"))
            .map(ToString::to_string);
        return TranscriptRow {
            position: row.position,
            item_id: row.source_item_id.clone(),
            item_type,
            ordinal: item.get("ordinal").and_then(Value::as_i64).unwrap_or(0),
            run_id: str_field(item, "runId").map(ToString::to_string),
            status: Some(mapped_status.to_string()),
            streaming: false,
            title: summary,
            text: detail,
            detail: None,
            created_at,
            updated_at,
        };
    }

    let text = projected_text(item, &item_type).map(Cow::into_owned);
    let detail = projected_detail(item, &item_type).map(Cow::into_owned);
    TranscriptRow {
        position: row.position,
        item_id: row.source_item_id.clone(),
        item_type,
        ordinal: item.get("ordinal").and_then(Value::as_i64).unwrap_or(0),
        run_id: str_field(item, "runId").map(ToString::to_string),
        status: str_field(item, "status").map(ToString::to_string),
        streaming: projected_streaming(item),
        title: projected_title(item).map(Cow::into_owned),
        text,
        detail,
        created_at,
        updated_at,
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
    apply_domain_event_tracked(
        projection,
        Cow::Borrowed(event),
        partial_timeline,
        latest_local_turn_ordinal,
        None,
    )
    .0
}

fn apply_domain_event_tracked(
    projection: &mut ThreadProjection,
    event: Cow<'_, DomainEvent>,
    partial_timeline: bool,
    latest_local_turn_ordinal: Option<i64>,
    mut tracker: Option<&mut ThreadDeltaTracker>,
) -> (bool, VisibleItemsMutations) {
    let proj_thread_id = str_field(&projection.thread, "id").unwrap_or("");
    if event.thread_id != proj_thread_id {
        return (true, VisibleItemsMutations::default());
    }

    let bump_updated_at = !matches!(
        event.event_type.as_str(),
        "thread.visited" | "thread.tags-updated" | "thread.marked-unread" | "thread.visit-recorded"
    );
    if bump_updated_at {
        projection.updated_at = event.occurred_at.clone();
    }

    let take_payload = |ev: Cow<'_, DomainEvent>| -> Value {
        match ev {
            Cow::Owned(owned) => owned.payload,
            Cow::Borrowed(borrowed) => borrowed.payload.clone(),
        }
    };

    let mut mutations = VisibleItemsMutations::default();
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
            projection.thread = take_payload(event);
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
        "thread.remote-stop-updated" => {
            if let Some(thread_obj) = projection.thread.as_object_mut() {
                thread_obj.insert("remoteStopStatus".to_string(), take_payload(event));
            }
            true
        }
        "run.created" | "run.updated" => {
            let mut run = take_payload(event);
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
            let removed = refresh_active_visible_turn_items(projection);
            if !removed.is_empty() {
                if let Some(tracker) = tracker.as_deref_mut() {
                    for id in &removed {
                        tracker.record_removed(id);
                    }
                }
                mutations.rebuilt = true;
            }
            if was_queued && new_status_not_queued {
                let restored = restore_queued_user_items(
                    projection,
                    Some(run_id.as_str()),
                    tracker.as_deref_mut(),
                );
                mutations.upserted.extend(restored.into_iter().map(|idx| (idx, None)));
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
            upsert_by_id(&mut projection.attempts, take_payload(event));
            let removed = refresh_active_visible_turn_items(projection);
            if !removed.is_empty() {
                if let Some(tracker) = tracker.as_deref_mut() {
                    for id in &removed {
                        tracker.record_removed(id);
                    }
                }
                mutations.rebuilt = true;
            }
            true
        }
        "node.updated" => {
            upsert_by_id(&mut projection.nodes, take_payload(event));
            true
        }
        "subagent.updated" => {
            let mut sub = take_payload(event);
            let sub_id = str_field(&sub, "id").map(ToString::to_string);
            let child_tid = str_field(&sub, "childThreadId").map(ToString::to_string);
            if let Some(ref sid) = sub_id
                && let Some(prev) = projection
                    .subagents
                    .iter()
                    .find(|s| str_field(s, "id") == Some(sid.as_str()))
            {
                restore_subagent_bodies(&mut sub, prev);
            }
            upsert_by_id(&mut projection.subagents, sub);
            if let Some(tracker) = tracker {
                for (idx, row) in projection.visible_turn_items.iter().enumerate() {
                    let t = str_field(&row.item, "type").unwrap_or("");
                    if t == "subagent" || t == "notification" {
                        let matches = match (sub_id.as_deref(), child_tid.as_deref()) {
                            (Some(sid), _) if str_field(&row.item, "subagentId") == Some(sid) => true,
                            (_, Some(cid)) if str_field(&row.item, "childThreadId") == Some(cid) => true,
                            (Some(sid), _) => {
                                find_linked_subagent(&row.item, &projection.subagents)
                                    .and_then(|a| str_field(a, "id"))
                                    == Some(sid)
                            }
                            (None, Some(cid)) => {
                                find_linked_subagent(&row.item, &projection.subagents)
                                    .and_then(|a| str_field(a, "childThreadId"))
                                    == Some(cid)
                            }
                            (None, None) => false,
                        };
                        if matches {
                            tracker.record_moved(&row.source_item_id, idx);
                        }
                    }
                }
            }
            true
        }
        "provider-session.attached" | "provider-session.updated" => {
            upsert_by_id(&mut projection.provider_sessions, take_payload(event));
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
            let payload = take_payload(event);
            let matches_thread =
                str_field(&payload, "appThreadId") == Some(proj_thread_id);
            if matches_thread
                && !is_queued_provider_thread_placeholder(&payload)
                && let Some(pt_id) = str_field(&payload, "id").map(ToString::to_string)
                && let Some(thread_obj) = projection.thread.as_object_mut()
            {
                thread_obj.insert("activeProviderThreadId".to_string(), Value::String(pt_id));
            }
            upsert_by_id(&mut projection.provider_threads, payload);
            true
        }
        "provider-turn.updated" => {
            let mut turn = take_payload(event);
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
            upsert_by_id(&mut projection.runtime_requests, take_payload(event));
            true
        }
        "message.updated" => {
            upsert_by_id(&mut projection.messages, take_payload(event));
            true
        }
        "plan.updated" => {
            upsert_by_id(&mut projection.plans, take_payload(event));
            true
        }
        "turn-item.updated" => {
            let mut payload = take_payload(event);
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
                return (true, VisibleItemsMutations::default());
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
            if str_field(&payload, "type") == Some("run_interrupt_request") || prev_is_interrupt {
                let removed = refresh_active_visible_turn_items(projection);
                if !removed.is_empty() {
                    if let Some(tracker) = tracker.as_deref_mut() {
                        for id in &removed {
                            tracker.record_removed(id);
                        }
                    }
                    mutations.rebuilt = true;
                }
            }
            if is_turn_item_visible(
                &payload,
                &projection.runs,
                &projection.attempts,
                &projection.turn_items,
            ) {
                if let Some(upserted) = upsert_visible_turn_item_delta(
                    projection,
                    payload,
                    partial_timeline,
                    latest_local_turn_ordinal,
                    tracker.as_deref_mut(),
                ) {
                    mutations.upserted.push(upserted);
                }
            } else if remove_visible_item(&mut projection.visible_turn_items, &item_id) {
                if let Some(tracker) = tracker.as_deref_mut() {
                    tracker.record_removed(&item_id);
                }
                mutations.removed.push(item_id);
            }
            true
        }
        "checkpoint-scope.created" => {
            upsert_by_id(&mut projection.checkpoint_scopes, take_payload(event));
            true
        }
        "checkpoint.captured" => {
            upsert_by_id(&mut projection.checkpoints, take_payload(event));
            true
        }
        "checkpoint.rollback-requested" => true,
        "context-handoff.updated" => {
            upsert_by_id(&mut projection.context_handoffs, take_payload(event));
            true
        }
        "context-transfer.created" | "context-transfer.updated" => {
            upsert_by_id(&mut projection.context_transfers, take_payload(event));
            true
        }
        _ => false,
    };
    (recognized, mutations)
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

fn refresh_active_visible_turn_items(projection: &mut ThreadProjection) -> Vec<String> {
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
        return Vec::new();
    }

    let mut interrupt_runs: HashSet<&str> = HashSet::new();
    if !superseded_roots.is_empty() {
        for item in projection
            .visible_turn_items
            .iter()
            .map(|row| &row.item)
            .chain(projection.turn_items.iter())
        {
            if str_field(item, "type") == Some("run_interrupt_request")
                && let Some(rid) = str_field(item, "runId")
            {
                interrupt_runs.insert(rid);
            }
        }
    }

    let mut kept = Vec::with_capacity(projection.visible_turn_items.len());
    let mut removed_ids = Vec::new();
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
            removed_ids.push(row.source_item_id.clone());
        }
    }
    if !removed_ids.is_empty() {
        renumber_visible(&mut kept);
        projection.visible_turn_items = kept;
    }
    removed_ids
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
    tracker: Option<&mut ThreadDeltaTracker>,
) -> Option<usize> {
    upsert_visible_turn_item_delta(
        projection,
        item,
        partial_timeline,
        latest_local_turn_ordinal,
        tracker,
    )
    .map(|(idx, _)| idx)
}

fn upsert_visible_turn_item_delta(
    projection: &mut ThreadProjection,
    item: Value,
    partial_timeline: bool,
    latest_local_turn_ordinal: Option<i64>,
    mut tracker: Option<&mut ThreadDeltaTracker>,
) -> Option<(usize, Option<u64>)> {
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
            if let Some(tracker) = tracker.as_deref_mut() {
                tracker.record_in_place(
                    &source_item_id,
                    idx,
                    &projection.visible_turn_items[idx].item,
                    &item,
                );
            }
            let append_char_delta = match (
                item_char_fields(&projection.visible_turn_items[idx].item),
                item_char_fields(&item),
            ) {
                (Some((pr, pt, pd)), Some((nr, nt, nd)))
                    if pr == nr
                        && nt.len() >= pt.len()
                        && nd.len() >= pd.len()
                        && nt.as_bytes().starts_with(pt.as_bytes())
                        && nd.as_bytes().starts_with(pd.as_bytes()) =>
                {
                    Some(
                        utf8_char_count(&nt[pt.len()..]) + utf8_char_count(&nd[pd.len()..]),
                    )
                }
                _ => None,
            };
            projection.visible_turn_items[idx].item = item;
            return Some((idx, append_char_delta));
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
    if let Some(tracker) = tracker.as_deref_mut() {
        if existing_idx.is_some() {
            tracker.record_moved(&source_item_id, insert_pos);
        } else {
            tracker.record_inserted(&source_item_id, insert_pos);
        }
    }
    Some((insert_pos, None))
}

fn restore_queued_user_items(
    projection: &mut ThreadProjection,
    run_id_filter: Option<&str>,
    mut tracker: Option<&mut ThreadDeltaTracker>,
) -> Vec<usize> {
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
    let mut restored = Vec::new();
    for item in candidates {
        if let Some(idx) =
            upsert_visible_turn_item(projection, item, false, None, tracker.as_deref_mut())
        {
            restored.push(idx);
        }
    }
    restored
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
    fn applies_remote_stop_updated_event_and_projects_metadata() {
        let mut store = ThreadStore::new("t1");
        let snapshot_raw = serde_json::value::RawValue::from_string(
            serde_json::to_string(&empty_projection("t1")).unwrap(),
        )
        .unwrap();
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: snapshot_raw,
                has_more_history: false,
                history_cursor: None,
                latest_local_turn_ordinal: None,
            })
            .unwrap();
        assert!(store.view_model().remote_stop_status.is_none());

        let delta = store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 2,
                event: DomainEvent {
                    event_type: "thread.remote-stop-updated".to_string(),
                    thread_id: "t1".to_string(),
                    occurred_at: "2026-12-21T10:00:00Z".to_string(),
                    payload: json!({
                        "state": "remote_state_unknown",
                        "needsAttention": true,
                        "runId": "run-42",
                        "writerLockHolderThreadId": "t-holder",
                        "detail": "Runner unreachable after stop_job.",
                        "updatedAt": "2026-12-21T10:00:00Z"
                    }),
                },
            })
            .unwrap();
        assert!(delta.changed);
        let vm = store.view_model();
        let status = vm.remote_stop_status.expect("remote_stop_status");
        assert_eq!(status.state, "remote_state_unknown");
        assert_eq!(status.needs_attention, Some(true));
        assert_eq!(status.run_id.as_deref(), Some("run-42"));
        assert_eq!(
            status.writer_lock_holder_thread_id.as_deref(),
            Some("t-holder")
        );
        assert_eq!(
            status.detail.as_deref(),
            Some("Runner unreachable after stop_job.")
        );

        let cleared = store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 3,
                event: DomainEvent {
                    event_type: "thread.remote-stop-updated".to_string(),
                    thread_id: "t1".to_string(),
                    occurred_at: "2026-12-21T10:01:00Z".to_string(),
                    payload: json!({
                        "state": "remote_terminal_confirmed",
                        "needsAttention": false,
                        "runId": "run-42",
                        "writerLockHolderThreadId": null,
                        "detail": null,
                        "updatedAt": "2026-12-21T10:01:00Z"
                    }),
                },
            })
            .unwrap();
        assert!(cleared.changed);
        let vm2 = store.view_model();
        let status2 = vm2.remote_stop_status.expect("confirmed status");
        assert_eq!(status2.state, "remote_terminal_confirmed");
        assert_eq!(status2.needs_attention, Some(false));
    }

    #[test]
    fn provider_session_error_surfaces_authoritative_provider_id_and_clears_on_recovery() {
        let mut store = ThreadStore::new("t-err");
        let snapshot_raw = serde_json::value::RawValue::from_string(
            serde_json::to_string(&empty_projection("t-err")).unwrap(),
        )
        .unwrap();
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: snapshot_raw,
                has_more_history: false,
                history_cursor: None,
                latest_local_turn_ordinal: None,
            })
            .unwrap();
        assert!(store.view_model().provider_error.is_none());

        // Authoritative provider session enters error state with 401 message.
        let attached = store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 2,
                event: DomainEvent {
                    event_type: "provider-session.updated".to_string(),
                    thread_id: "t-err".to_string(),
                    occurred_at: "2026-12-28T20:01:00Z".to_string(),
                    payload: json!({
                        "id": "ps-1",
                        "driver": "codex",
                        "providerInstanceId": "codex",
                        "status": "error",
                        "lastError": "HTTP 401 unauthorized: refresh token expired",
                        "updatedAt": "2026-12-28T20:01:00Z"
                    }),
                },
            })
            .unwrap();
        assert!(attached.changed);
        let err = store
            .view_model()
            .provider_error
            .expect("provider_error should be surfaced");
        assert_eq!(err.event_key, "session:ps-1:2026-12-28T20:01:00Z");
        assert_eq!(err.provider_instance_id, "codex");
        assert_eq!(err.message, "HTTP 401 unauthorized: refresh token expired");
        assert_eq!(err.updated_at, "2026-12-28T20:01:00Z");

        // A newer healthy session clears provider_error.
        let recovered = store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 3,
                event: DomainEvent {
                    event_type: "provider-session.updated".to_string(),
                    thread_id: "t-err".to_string(),
                    occurred_at: "2026-12-28T20:02:00Z".to_string(),
                    payload: json!({
                        "id": "ps-1",
                        "driver": "codex",
                        "providerInstanceId": "codex",
                        "status": "ready",
                        "lastError": null,
                        "updatedAt": "2026-12-28T20:02:00Z"
                    }),
                },
            })
            .unwrap();
        assert!(recovered.changed);
        assert!(store.view_model().provider_error.is_none());
    }

    #[test]
    fn failed_run_and_error_turn_item_surface_authoritative_provider_id_without_provider_session_error() {
        let mut store = ThreadStore::new("t-turn-fail");
        let snapshot_raw = serde_json::value::RawValue::from_string(
            serde_json::to_string(&empty_projection("t-turn-fail")).unwrap(),
        )
        .unwrap();
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: snapshot_raw,
                has_more_history: false,
                history_cursor: None,
                latest_local_turn_ordinal: None,
            })
            .unwrap();

        // Real ProviderTurnStartService order: turn-item.updated (type: "error", failure.class: "provider_error")
        // arrives before run.updated (failed), and a higher-ordinal never-started cancelled queued run must not
        // overshadow the failed run.
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 2,
                event: DomainEvent {
                    event_type: "run.updated".to_string(),
                    thread_id: "t-turn-fail".to_string(),
                    occurred_at: "2026-12-28T20:09:59Z".to_string(),
                    payload: json!({
                        "id": "run-queued-cancelled",
                        "threadId": "t-turn-fail",
                        "ordinal": 2,
                        "providerInstanceId": "codex",
                        "status": "cancelled",
                        "requestedAt": "2026-12-28T20:09:59Z",
                        "startedAt": null,
                        "completedAt": "2026-12-28T20:09:59Z"
                    }),
                },
            })
            .unwrap();
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 3,
                event: DomainEvent {
                    event_type: "turn-item.updated".to_string(),
                    thread_id: "t-turn-fail".to_string(),
                    occurred_at: "2026-12-28T20:10:00Z".to_string(),
                    payload: json!({
                        "id": "item-err-1",
                        "threadId": "t-turn-fail",
                        "runId": "run-1",
                        "type": "error",
                        "ordinal": 1,
                        "failure": {
                            "class": "provider_error",
                            "message": "HTTP 401 unauthorized: session expired",
                            "code": "401",
                            "retryable": false
                        },
                        "createdAt": "2026-12-28T20:10:00Z",
                        "updatedAt": "2026-12-28T20:10:00Z"
                    }),
                },
            })
            .unwrap();
        let err_outcome = store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 4,
                event: DomainEvent {
                    event_type: "run.updated".to_string(),
                    thread_id: "t-turn-fail".to_string(),
                    occurred_at: "2026-12-28T20:10:01Z".to_string(),
                    payload: json!({
                        "id": "run-1",
                        "threadId": "t-turn-fail",
                        "ordinal": 1,
                        "providerInstanceId": "codex",
                        "status": "failed",
                        "requestedAt": "2026-12-28T20:09:58Z",
                        "startedAt": "2026-12-28T20:09:58Z",
                        "completedAt": "2026-12-28T20:10:01Z"
                    }),
                },
            })
            .unwrap();
        assert!(err_outcome.changed);
        let err = store
            .view_model()
            .provider_error
            .expect("failed run + error turn item should project authoritative provider_error despite higher-ordinal cancelled queued run");
        assert_eq!(err.event_key, "run-error:run-1:item-err-1:2026-12-28T20:10:00Z");
        assert_eq!(err.provider_instance_id, "codex");
        assert_eq!(err.message, "HTTP 401 unauthorized: session expired");

        // An older provider_sessions error must NOT mask this newer run failure.
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 5,
                event: DomainEvent {
                    event_type: "provider-session.updated".to_string(),
                    thread_id: "t-turn-fail".to_string(),
                    occurred_at: "2026-12-28T20:01:00Z".to_string(),
                    payload: json!({
                        "id": "ps-old",
                        "driver": "codex",
                        "providerInstanceId": "codex",
                        "status": "error",
                        "lastError": "HTTP 401 unauthorized: stale session error",
                        "updatedAt": "2026-12-28T20:01:00Z"
                    }),
                },
            })
            .unwrap();
        let still_newer_run = store
            .view_model()
            .provider_error
            .expect("newer run failure must win over older provider_sessions error");
        assert_eq!(still_newer_run.event_key, "run-error:run-1:item-err-1:2026-12-28T20:10:00Z");

        // A later completed run clears the projected run error (leaving only the older session error if present,
        // and detaching that older session clears provider_error completely).
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 6,
                event: DomainEvent {
                    event_type: "provider-session.detached".to_string(),
                    thread_id: "t-turn-fail".to_string(),
                    occurred_at: "2026-12-28T20:11:00Z".to_string(),
                    payload: json!({ "providerSessionId": "ps-old" }),
                },
            })
            .unwrap();
        let next_run = store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 7,
                event: DomainEvent {
                    event_type: "run.updated".to_string(),
                    thread_id: "t-turn-fail".to_string(),
                    occurred_at: "2026-12-28T20:12:00Z".to_string(),
                    payload: json!({
                        "id": "run-3",
                        "threadId": "t-turn-fail",
                        "ordinal": 3,
                        "providerInstanceId": "codex",
                        "status": "completed",
                        "requestedAt": "2026-12-28T20:11:50Z",
                        "startedAt": "2026-12-28T20:11:50Z",
                        "completedAt": "2026-12-28T20:12:00Z"
                    }),
                },
            })
            .unwrap();
        assert!(next_run.changed);
        assert!(store.view_model().provider_error.is_none());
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
    fn pending_user_input_defaults_multi_select_to_optional_and_ignores_non_request_items() {
        let mut store = ThreadStore::new("t-ui");
        let projection = json!({
            "thread": { "id": "t-ui", "title": "User Input" },
            "runtimeRequests": [
                { "id": "req-live", "status": "pending", "kind": "user_input",
                  "createdAt": "2026-12-09T00:00:01Z",
                  "responseCapability": { "type": "live", "providerSessionId": "ps-1" } },
                { "id": "req-msg", "status": "pending", "kind": "user_input",
                  "createdAt": "2026-12-09T00:00:02Z",
                  "responseCapability": { "type": "message" } }
            ],
            "turnItems": [
                { "id": "item-live", "type": "user_input_request", "requestId": "req-live",
                  "questions": [{ "id": "checks", "header": "Checks", "question": "Which checks?",
                                  "options": [{ "label": "Lint", "description": "Run linter" }],
                                  "multiSelect": true }] },
                { "id": "item-other", "type": "system_notice", "requestId": "req-live",
                  "summary": "Must not overwrite user_input_request" },
                { "id": "item-msg", "type": "user_input_request", "requestId": "req-msg",
                  "responseMode": "message",
                  "questions": [{ "id": "confirm", "header": "Confirm", "question": "Proceed?",
                                  "options": [{ "label": "Yes", "description": "Continue" }] }] }
            ],
            "visibleTurnItems": [],
            "updatedAt": "2026-12-09T00:00:02Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: serde_json::value::RawValue::from_string(projection.to_string()).unwrap(),
                history_cursor: None, has_more_history: false, latest_local_turn_ordinal: None,
            })
            .unwrap();
        let vm = store.view_model();
        assert_eq!(vm.pending_requests.len(), 2);
        let (live, msg) = (&vm.pending_requests[0], &vm.pending_requests[1]);
        assert_eq!((live.request_id.as_str(), live.response_capability.as_str(), live.dismissible), ("req-live", "live", false));
        assert_eq!(live.questions.len(), 1);
        assert_eq!((live.questions[0].id.as_str(), live.questions[0].multi_select, live.questions[0].required), ("checks", true, false));
        assert_eq!((msg.request_id.as_str(), msg.response_capability.as_str(), msg.dismissible), ("req-msg", "message", true));
        assert_eq!(msg.questions.len(), 1);
        assert!(msg.questions[0].required);
    }

    #[test]
    fn compact_snapshot_hydrates_pending_user_input_and_approval_from_visible_turn_items() {
        let mut store = ThreadStore::new("t-compact-req");
        let projection = json!({
            "thread": { "id": "t-compact-req", "title": "Compact Snapshot Requests" },
            "runtimeRequests": [
                { "id": "req-ui-1", "status": "pending", "kind": "user_input",
                  "createdAt": "2026-12-25T07:00:01Z",
                  "responseCapability": { "type": "live", "providerSessionId": "ps-1" } },
                { "id": "req-app-1", "status": "pending", "kind": "approval",
                  "createdAt": "2026-12-25T07:00:02Z",
                  "responseCapability": { "type": "live", "providerSessionId": "ps-1" } }
            ],
            "turnItems": [],
            "visibleTurnItems": [
                {
                    "position": 0,
                    "visibility": "local",
                    "sourceThreadId": "t-compact-req",
                    "sourceItemId": "item-ui-1",
                    "item": {
                        "id": "item-ui-1",
                        "type": "user_input_request",
                        "requestId": "req-ui-1",
                        "questions": [{
                            "id": "branch_strategy",
                            "header": "Question 1",
                            "question": "Which branch strategy?",
                            "options": [
                                { "label": "Squash merge first", "description": "Recommended" },
                                { "label": "Stacked branch", "description": "Keep open" }
                            ],
                            "multiSelect": false
                        }]
                    }
                },
                {
                    "position": 1,
                    "visibility": "local",
                    "sourceThreadId": "t-compact-req",
                    "sourceItemId": "item-app-1",
                    "item": {
                        "id": "item-app-1",
                        "type": "approval_request",
                        "requestId": "req-app-1",
                        "prompt": "Run deploy script?",
                        "reason": "Modifies remote host",
                        "options": [
                            { "label": "Approve", "decision": "approve" },
                            { "label": "Deny", "decision": "deny" }
                        ]
                    }
                }
            ],
            "updatedAt": "2026-12-25T07:00:02Z"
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
        assert_eq!(vm.pending_requests.len(), 2);

        let ui = &vm.pending_requests[0];
        assert_eq!(ui.request_id, "req-ui-1");
        assert_eq!(ui.questions.len(), 1);
        assert_eq!(ui.questions[0].header, "Question 1");
        assert_eq!(ui.questions[0].question, "Which branch strategy?");
        assert_eq!(ui.questions[0].options.len(), 2);
        assert_eq!(ui.questions[0].options[0].label, "Squash merge first");

        let app = &vm.pending_requests[1];
        assert_eq!(app.request_id, "req-app-1");
        assert_eq!(app.prompt.as_deref(), Some("Run deploy script?"));
        assert_eq!(app.reason.as_deref(), Some("Modifies remote host"));
        assert_eq!(app.options, vec!["Approve".to_string(), "Deny".to_string()]);

        // Unrelated live turn-item.updated pushes into `turn_items`, making it non-empty,
        // while the pending requests still live only in `visible_turn_items`.
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 2,
                event: DomainEvent {
                    event_type: "turn-item.updated".to_string(),
                    thread_id: "t-compact-req".to_string(),
                    payload: json!({
                        "id": "item-note-1",
                        "type": "assistant_message",
                        "text": "Waiting for your answer"
                    }),
                    occurred_at: "2026-12-25T07:00:03Z".to_string(),
                },
            })
            .unwrap();

        let vm_after_unrelated = store.view_model();
        assert_eq!(vm_after_unrelated.pending_requests[0].questions.len(), 1);
        assert_eq!(
            vm_after_unrelated.pending_requests[1].prompt.as_deref(),
            Some("Run deploy script?")
        );

        // Live turn-item.updated for the pending request itself overrides the snapshot payload.
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 3,
                event: DomainEvent {
                    event_type: "turn-item.updated".to_string(),
                    thread_id: "t-compact-req".to_string(),
                    payload: json!({
                        "id": "item-ui-1",
                        "type": "user_input_request",
                        "requestId": "req-ui-1",
                        "questions": [{
                            "id": "branch_strategy",
                            "header": "Question 1 (Updated)",
                            "question": "Updated question?",
                            "options": [{ "label": "Only option", "description": "Updated" }]
                        }]
                    }),
                    occurred_at: "2026-12-25T07:00:04Z".to_string(),
                },
            })
            .unwrap();

        let vm_after_live_update = store.view_model();
        assert_eq!(
            vm_after_live_update.pending_requests[0].questions[0].header,
            "Question 1 (Updated)"
        );
        assert_eq!(
            vm_after_live_update.pending_requests[0].questions[0].options.len(),
            1
        );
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
                sequence: seq,
                event: serde_json::from_value(ev).unwrap(),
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

    #[test]
    fn model_selection_and_options_roundtrip_through_snapshot_and_delta() {
        let mut store = ThreadStore::new("t-model");
        let projection = json!({
            "thread": {
                "id": "t-model",
                "title": "Model Selection",
                "providerInstanceId": "codex-work",
                "runtimeMode": "auto",
                "modelSelection": {
                    "instanceId": "codex-work",
                    "provider": "codex",
                    "model": "gpt-6.3-astra",
                    "options": [
                        { "id": "reasoningEffort", "value": "high" },
                        { "id": "fastMode", "value": true }
                    ]
                }
            },
            "visibleTurnItems": [],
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
        let mut vm = store.take_snapshot_view();
        assert_eq!(vm.runtime_mode.as_deref(), Some("auto"));
        assert_eq!(vm.model_label.as_deref(), Some("gpt-6.3-astra"));
        let sel = vm.model_selection.as_ref().expect("model_selection exposed");
        assert_eq!(sel.instance_id, "codex-work");
        assert_eq!(sel.provider.as_deref(), Some("codex"));
        assert_eq!(sel.model, "gpt-6.3-astra");
        assert_eq!(
            sel.options,
            vec![
                ModelSelectionOption {
                    id: "reasoningEffort".into(),
                    value: ModelSelectionOptionValue::Text("high".into()),
                },
                ModelSelectionOption {
                    id: "fastMode".into(),
                    value: ModelSelectionOptionValue::Bool(true),
                },
            ]
        );

        // Apply a model-selection update with legacy object-shaped options and verify delta propagation.
        let ev = json!({
            "type": "thread.model-selection-updated",
            "threadId": "t-model",
            "occurredAt": "2026-12-09T00:00:02Z",
            "payload": {
                "id": "t-model",
                "title": "Model Selection",
                "runtimeMode": "auto",
                "modelSelection": {
                    "provider": "claudeAgent",
                    "model": "claude-opus-5-5",
                    "options": { "effort": "max", "empty": "   " }
                }
            }
        });
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 2,
                event: serde_json::from_value(ev).unwrap(),
            })
            .unwrap();
        let Some(ThreadUpdate::Delta(delta)) = store.take_update() else {
            panic!("expected metadata delta on model-selection-updated");
        };
        assert!(vm.apply_delta(&delta));
        let updated = vm.model_selection.as_ref().expect("updated model_selection");
        assert_eq!(updated.instance_id, "claudeAgent");
        assert_eq!(updated.provider.as_deref(), Some("claudeAgent"));
        assert_eq!(updated.model, "claude-opus-5-5");
        assert_eq!(
            updated.options,
            vec![ModelSelectionOption {
                id: "effort".into(),
                value: ModelSelectionOptionValue::Text("max".into()),
            }]
        );
    }

    #[test]
    fn dynamic_tool_projection_matches_web_labels_and_payloads() {
        let proj: ThreadProjection = serde_json::from_value(json!({
            "thread": { "id": "t-dyn", "title": "Tools" },
            "runs": [{ "id": "r-1", "status": "completed" }],
            "visibleTurnItems": [
                {
                    "position": 0, "visibility": "local", "sourceThreadId": "t-dyn", "sourceItemId": "d-1",
                    "item": {
                        "id": "d-1", "threadId": "t-dyn", "type": "dynamic_tool", "runId": "r-1", "ordinal": 1,
                        "status": "completed", "toolName": "workspace.pull_request_read",
                        "input": { "number": 309 }, "output": { "title": "Native macOS client" }
                    }
                },
                {
                    "position": 1, "visibility": "local", "sourceThreadId": "t-dyn", "sourceItemId": "d-2",
                    "item": {
                        "id": "d-2", "threadId": "t-dyn", "type": "dynamic_tool", "runId": "r-1", "ordinal": 2,
                        "status": "completed", "toolName": "t3-code.t3_thread_list",
                        "input": { "limit": 20 }
                    }
                },
                {
                    "position": 2, "visibility": "local", "sourceThreadId": "t-dyn", "sourceItemId": "d-3",
                    "item": {
                        "id": "d-3", "threadId": "t-dyn", "type": "dynamic_tool", "runId": "r-1", "ordinal": 3,
                        "status": "completed", "toolName": "workspace.read_files",
                        "input": { "files": [{ "path": "/home/dev/app.ts" }] }
                    }
                },
                {
                    "position": 3, "visibility": "local", "sourceThreadId": "t-dyn", "sourceItemId": "d-4",
                    "item": {
                        "id": "d-4", "threadId": "t-dyn", "type": "dynamic_tool", "runId": "r-1", "ordinal": 4,
                        "status": "completed", "toolName": "mcp_workspace_tool_search",
                        "input": { "query": "threads" }
                    }
                }
            ],
            "updatedAt": "2026-12-09T00:00:01Z"
        }))
        .unwrap();
        let store = ThreadStore::from_cached(
            "t-dyn",
            CachedThreadSeed {
                sequence: 1,
                projection: proj,
                has_more_history: false,
                history_cursor: None,
                latest_local_turn_ordinal: None,
            },
        );
        let rows = store.view_model().rows;
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0].title.as_deref(), Some("Read PR #309"));
        assert!(rows[0].text.as_deref().unwrap_or("").contains("309"));
        assert!(rows[0].detail.as_deref().unwrap_or("").contains("Native macOS client"));
        assert_eq!(rows[1].title.as_deref(), Some("Listed zxcz Code threads"));
        assert_eq!(rows[2].title.as_deref(), Some("Read /home/dev/app.ts"));
        assert_eq!(rows[3].title.as_deref(), Some("Run mcp_workspace_tool_search"));
        assert_eq!(rows[3].text.as_deref(), Some("query threads"));

        let fetched = json!({
            "id": "d-shell",
            "type": "dynamic_tool",
            "toolName": "mcp_workspace_run_shell",
            "input": { "command": "pnpm test && pnpm build" },
            "output": { "content": [{ "type": "text", "text": "All 42 tests passed." }] }
        });
        let (hydrated_text, hydrated_detail) = project_turn_item_detail(&fetched);
        assert_eq!(hydrated_text.as_deref(), Some("command pnpm test && pnpm build"));
        assert_eq!(hydrated_detail.as_deref(), Some("All 42 tests passed."));

        let edit_files = json!({
            "id": "d-edit",
            "type": "dynamic_tool",
            "toolName": "mcp_workspace_edit_project_files",
            "input": {
                "changes": [
                    {
                        "kind": "create",
                        "path": "apps/worker/package.json",
                        "content": "{\n  \"name\": \"worker\"\n}\n"
                    }
                ]
            },
            "output": { "content": [{ "type": "text", "text": "{\"applied\":1}" }] }
        });
        let (edit_text, edit_detail) = project_turn_item_detail(&edit_files);
        assert_eq!(
            edit_text.as_deref(),
            Some("CREATE apps/worker/package.json\n{\n  \"name\": \"worker\"\n}")
        );
        assert_eq!(edit_detail.as_deref(), Some("{\n  \"applied\": 1\n}"));
    }

    #[test]
    fn subagent_notifications_and_in_place_deltas_preserve_questions_multi_task_and_meta() {
        let proj: ThreadProjection = serde_json::from_value(json!({
            "thread": { "id": "t-sub", "title": "Delegation" },
            "runs": [{ "id": "r-1", "status": "running" }],
            "subagents": [
                {
                    "id": "sub-1",
                    "threadId": "t-sub",
                    "childThreadId": "child-1",
                    "driver": "codex",
                    "title": "Worker 1",
                    "status": "completed",
                    "result": "Earlier result",
                    "progress": "Checking API"
                },
                {
                    "id": "sub-2",
                    "threadId": "t-sub",
                    "childThreadId": "child-2",
                    "driver": "claude",
                    "title": "Worker 2",
                    "status": "completed",
                    "result": "Done 2"
                }
            ],
            "visibleTurnItems": [
                {
                    "position": 0, "visibility": "local", "sourceThreadId": "t-sub", "sourceItemId": "n-q",
                    "item": {
                        "id": "n-q", "threadId": "t-sub", "type": "notification", "runId": "r-1", "ordinal": 1,
                        "source": { "kind": "delegated_task", "taskIds": ["sub-1"], "childThreadId": "child-1" },
                        "outcome": "updated",
                        "summary": "Delegated task \"Worker 1\" has a question"
                    }
                },
                {
                    "position": 1, "visibility": "local", "sourceThreadId": "t-sub", "sourceItemId": "n-multi",
                    "item": {
                        "id": "n-multi", "threadId": "t-sub", "type": "notification", "runId": "r-1", "ordinal": 2,
                        "source": { "kind": "delegated_task", "taskIds": ["sub-1", "sub-2"] },
                        "outcome": "completed",
                        "summary": "2 tasks completed",
                        "detail": "Worker 1 and Worker 2 finished"
                    }
                },
                {
                    "position": 2, "visibility": "local", "sourceThreadId": "t-sub", "sourceItemId": "sub-card",
                    "item": {
                        "id": "sub-card", "threadId": "t-sub", "type": "subagent", "runId": "r-1", "ordinal": 3,
                        "subagentId": "sub-local",
                        "driver": "codex",
                        "childThreadId": "child-1",
                        "title": "Worker 1",
                        "status": "running",
                        "prompt": "Check",
                        "progress": "Checking API"
                    }
                }
            ],
            "updatedAt": "2026-12-09T00:00:01Z"
        }))
        .unwrap();

        let mut store = ThreadStore::new("t-sub");
        let snapshot_raw = serde_json::value::RawValue::from_string(serde_json::to_string(&proj).unwrap()).unwrap();
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: snapshot_raw,
                history_cursor: None,
                has_more_history: false,
                latest_local_turn_ordinal: None,
            })
            .unwrap();
        let view = store.take_snapshot_view();
        assert_eq!(view.rows.len(), 3);

        // 1. Delegated question ("updated") preserves question summary, in_progress status, and updated meta.
        assert_eq!(view.rows[0].status.as_deref(), Some("in_progress"));
        assert_eq!(
            view.rows[0].text.as_deref(),
            Some("Delegated task \"Worker 1\" has a question")
        );
        assert_eq!(
            view.rows[0].detail.as_deref(),
            Some("__subagent__:codex|child-1|updated")
        );

        // 2. Multi-task completion without a single childThreadId remains a plain notification row.
        assert_eq!(view.rows[1].title.as_deref(), Some("2 tasks completed"));
        assert_eq!(view.rows[1].text.as_deref(), Some("Worker 1 and Worker 2 finished"));
        assert_eq!(view.rows[1].detail, None);

        // 3. In-place subagent turn-item update emits a full upsert with __subagent__: metadata (no text_append).
        let ev = json!({
            "type": "turn-item.updated",
            "threadId": "t-sub",
            "occurredAt": "2026-12-09T00:00:02Z",
            "payload": {
                "id": "sub-card", "threadId": "t-sub", "type": "subagent", "runId": "r-1", "ordinal": 3,
                "subagentId": "sub-local",
                "driver": "codex",
                "childThreadId": "child-1",
                "title": "Worker 1",
                "status": "running",
                "prompt": "Check\n2",
                "progress": "Checking API\nStep 2"
            }
        });
        store
            .apply_stream_item(ThreadStreamItem::Event {
                sequence: 2,
                event: serde_json::from_value(ev).unwrap(),
            })
            .unwrap();
        let update = store.take_update().expect("expected delta update");
        let delta = match update {
            ThreadUpdate::Delta(d) => d,
            other => panic!("expected Delta, got {other:?}"),
        };
        assert!(delta.text_appends.is_empty(), "subagent rows must not delta-append raw item text");
        assert_eq!(delta.upserts.len(), 1);
        assert_eq!(delta.upserts[0].item_id, "sub-card");
        assert_eq!(delta.upserts[0].text.as_deref(), Some("Checking API\nStep 2"));
        assert_eq!(
            delta.upserts[0].detail.as_deref(),
            Some("__subagent__:codex|child-1|running")
        );
    }

    #[test]
    fn apply_history_page_prepends_older_items_subagents_and_survives_reconnect() {
        let mut store = ThreadStore::new("t-hist");
        let make_row = |pos: usize, id: &str, run_id: &str, ordinal: i64, text: &str| {
            json!({
                "position": pos,
                "visibility": "local",
                "sourceThreadId": "t-hist",
                "sourceItemId": id,
                "item": {
                    "id": id,
                    "threadId": "t-hist",
                    "type": "assistant_message",
                    "runId": run_id,
                    "ordinal": ordinal,
                    "status": "completed",
                    "text": text
                }
            })
        };
        let initial_proj = json!({
            "thread": { "id": "t-hist", "title": "Long Thread" },
            "runs": [
                { "id": "r-rolled", "status": "rolled_back" },
                { "id": "r-1", "status": "completed" },
                { "id": "r-2", "status": "completed" }
            ],
            "subagents": [
                { "id": "sub-new", "title": "Recent Worker", "driver": "codex", "status": "completed" }
            ],
            "turnItems": [
                { "id": "item-3", "threadId": "t-hist", "type": "assistant_message", "runId": "r-2", "ordinal": 3, "status": "completed", "text": "Recent 3" },
                { "id": "item-4", "threadId": "t-hist", "type": "assistant_message", "runId": "r-2", "ordinal": 4, "status": "completed", "text": "Recent 4" }
            ],
            "visibleTurnItems": [
                make_row(0, "item-3", "r-2", 3, "Recent 3"),
                make_row(1, "item-4", "r-2", 4, "Recent 4")
            ],
            "updatedAt": "2026-12-21T00:00:02Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 10,
                projection: serde_json::value::RawValue::from_string(initial_proj.to_string()).unwrap(),
                history_cursor: Some("cur-1".into()),
                has_more_history: true,
                latest_local_turn_ordinal: Some(4),
            })
            .unwrap();

        // Stale cursor must be ignored.
        let stale_page: ThreadHistoryPage = serde_json::from_value(json!({
            "snapshotSequence": 10,
            "items": [make_row(0, "item-1", "r-1", 1, "Older 1")],
            "nextCursor": null,
            "hasMoreHistory": false,
            "subagents": []
        }))
        .unwrap();
        assert!(!store.apply_history_page("wrong-cursor", stale_page));
        assert_eq!(store.history_cursor(), Some("cur-1"));

        // Matching cursor prepends older items, drops rolled-back run rows, merges older subagents, and advances cursor.
        let page1: ThreadHistoryPage = serde_json::from_value(json!({
            "snapshotSequence": 10,
            "items": [
                make_row(0, "item-rolled", "r-rolled", 0, "Should skip"),
                make_row(1, "item-1", "r-1", 1, "Older 1"),
                make_row(2, "item-2", "r-1", 2, "Older 2")
            ],
            "nextCursor": "cur-2",
            "hasMoreHistory": true,
            "subagents": [
                { "id": "sub-old", "title": "Older Worker", "driver": "codex", "status": "completed" },
                { "id": "sub-new", "title": "Stale Copy", "driver": "codex", "status": "running" }
            ]
        }))
        .unwrap();
        assert!(store.apply_history_page("cur-1", page1));
        assert_eq!(store.history_cursor(), Some("cur-2"));
        assert!(store.has_more_history());
        let view = store.take_snapshot_view();
        let ids: Vec<&str> = view.rows.iter().map(|r| r.item_id.as_str()).collect();
        assert_eq!(ids, vec!["item-1", "item-2", "item-3", "item-4"]);
        assert_eq!(view.subagents.len(), 2);
        assert_eq!(view.subagents[0].id, "sub-old");
        assert_eq!(view.subagents[1].status, "completed");

        // Reconnect receiving a fresh bounded snapshot starting at item-3 must preserve cached older pages & cursor.
        let reconnect_proj = json!({
            "thread": { "id": "t-hist", "title": "Long Thread" },
            "runs": [
                { "id": "r-rolled", "status": "rolled_back" },
                { "id": "r-1", "status": "completed" },
                { "id": "r-2", "status": "completed" }
            ],
            "subagents": [
                { "id": "sub-new", "title": "Recent Worker", "driver": "codex", "status": "completed" }
            ],
            "turnItems": [
                { "id": "item-3", "threadId": "t-hist", "type": "assistant_message", "runId": "r-2", "ordinal": 3, "status": "completed", "text": "Recent 3" },
                { "id": "item-4", "threadId": "t-hist", "type": "assistant_message", "runId": "r-2", "ordinal": 4, "status": "completed", "text": "Recent 4" },
                { "id": "item-5", "threadId": "t-hist", "type": "assistant_message", "runId": "r-2", "ordinal": 5, "status": "completed", "text": "New 5" }
            ],
            "visibleTurnItems": [
                make_row(0, "item-3", "r-2", 3, "Recent 3"),
                make_row(1, "item-4", "r-2", 4, "Recent 4"),
                make_row(2, "item-5", "r-2", 5, "New 5")
            ],
            "updatedAt": "2026-12-21T00:00:05Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 12,
                projection: serde_json::value::RawValue::from_string(reconnect_proj.to_string()).unwrap(),
                history_cursor: Some("cur-1".into()),
                has_more_history: true,
                latest_local_turn_ordinal: Some(5),
            })
            .unwrap();
        let after_reconnect = store.take_snapshot_view();
        let after_ids: Vec<&str> = after_reconnect.rows.iter().map(|r| r.item_id.as_str()).collect();
        assert_eq!(after_ids, vec!["item-1", "item-2", "item-3", "item-4", "item-5"]);
        assert_eq!(after_reconnect.history_cursor.as_deref(), Some("cur-2"));
        assert!(after_reconnect.has_more_history);
        assert_eq!(after_reconnect.subagents.len(), 2);
    }

    #[test]
    fn extracts_user_queued_runs_in_queue_order_excluding_automatic_notifications() {
        let mut store = ThreadStore::new("t-q");
        let proj = json!({
            "thread": { "id": "t-q", "title": "Queue Test" },
            "runs": [
                { "id": "r-active", "status": "running", "userMessageId": "m-0", "ordinal": 1 },
                { "id": "r-q2", "status": "queued", "userMessageId": "m-2", "ordinal": 3, "queuePosition": 2, "freshContext": true },
                { "id": "r-auto", "status": "queued", "userMessageId": "m-auto", "ordinal": 2, "queuePosition": 0 },
                { "id": "r-wake", "status": "queued", "userMessageId": "r-wake", "ordinal": 4, "queuePosition": 3 },
                { "id": "r-q1", "status": "queued", "userMessageId": "m-1", "ordinal": 2, "queuePosition": 1, "queueHeld": true }
            ],
            "messages": [
                { "id": "m-0", "role": "user", "text": "active prompt" },
                { "id": "m-1", "role": "user", "text": "first queued", "createdAt": "2026-12-21T01:00:00Z" },
                { "id": "m-2", "role": "user", "text": "second queued", "context": { "guest": { "name": "G" } } },
                { "id": "m-auto", "role": "user", "text": "auto", "delegatedCompletion": { "cohortId": "c1" } }
            ],
            "visibleTurnItems": [],
            "updatedAt": "2026-12-21T01:00:00Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: serde_json::value::RawValue::from_string(proj.to_string()).unwrap(),
                history_cursor: None,
                has_more_history: false,
                latest_local_turn_ordinal: None,
            })
            .unwrap();
        let vm = store.take_snapshot_view();
        assert_eq!(vm.active_run_id.as_deref(), Some("r-active"));
        assert_eq!(vm.active_run_status.as_deref(), Some("running"));
        assert_eq!(vm.queued_runs.len(), 2);
        assert_eq!(vm.queued_runs[0].run_id, "r-q1");
        assert_eq!(vm.queued_runs[0].text, "first queued");
        assert!(vm.queued_runs[0].queue_held);
        assert!(vm.queued_runs[0].editable);
        assert_eq!(vm.queued_runs[1].run_id, "r-q2");
        assert!(vm.queued_runs[1].fresh_context);
        assert!(!vm.queued_runs[1].editable);
    }

    #[test]
    fn active_run_falls_back_to_queued_only_when_no_running_run_exists() {
        let mut store = ThreadStore::new("t-q-only");
        let proj = json!({
            "thread": { "id": "t-q-only", "title": "Queued Only" },
            "runs": [
                { "id": "r-8", "status": "completed", "userMessageId": "m-8", "ordinal": 8 },
                { "id": "r-9", "status": "queued", "userMessageId": "m-9", "ordinal": 9, "queueHeld": true }
            ],
            "messages": [
                { "id": "m-8", "role": "user", "text": "done" },
                { "id": "m-9", "role": "user", "text": "held queued" }
            ],
            "visibleTurnItems": [],
            "updatedAt": "2026-12-22T07:38:11Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: serde_json::value::RawValue::from_string(proj.to_string()).unwrap(),
                history_cursor: None,
                has_more_history: false,
                latest_local_turn_ordinal: None,
            })
            .unwrap();
        let vm = store.take_snapshot_view();
        assert_eq!(vm.active_run_id.as_deref(), Some("r-9"));
        assert_eq!(vm.active_run_status.as_deref(), Some("queued"));
    }

    #[test]
    fn checkpoint_turns_for_lists_sorted_completed_turns_with_prompt_previews() {
        let mut store = ThreadStore::new("t-cp");
        let proj = json!({
            "thread": { "id": "t-cp", "title": "Checkpoints" },
            "runs": [
                { "id": "r-1", "status": "completed", "userMessageId": "m-1" },
                { "id": "r-2", "status": "running", "userMessageId": "m-2" },
                { "id": "r-3", "status": "completed", "userMessageId": "m-3" }
            ],
            "messages": [
                { "id": "m-1", "role": "user", "text": "Fix login bug\nSecond line" },
                { "id": "m-2", "role": "user", "text": "In progress" },
                { "id": "m-3", "role": "user", "text": "  Add split diff view  " }
            ],
            "checkpoints": [
                { "id": "cp-3", "runId": "r-3", "status": "ready", "appRunOrdinal": 3 },
                { "id": "cp-2", "runId": "r-2", "status": "ready", "appRunOrdinal": 2 },
                { "id": "cp-1", "runId": "r-1", "status": "ready", "appRunOrdinal": 1 },
                { "id": "cp-0", "runId": "r-1", "status": "ready", "appRunOrdinal": 0 }
            ],
            "visibleTurnItems": [],
            "updatedAt": "2026-12-21T02:00:00Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: serde_json::value::RawValue::from_string(proj.to_string()).unwrap(),
                history_cursor: None,
                has_more_history: false,
                latest_local_turn_ordinal: None,
            })
            .unwrap();

        let turns = store.checkpoint_turns_for("t-cp");
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].turn_count, 1);
        assert_eq!(turns[0].prompt_preview.as_deref(), Some("Fix login bug"));
        assert_eq!(turns[1].turn_count, 3);
        assert_eq!(turns[1].prompt_preview.as_deref(), Some("Add split diff view"));
        assert!(store.checkpoint_turns_for("other").is_empty());
    }

    #[test]
    fn rollback_target_for_run_resolves_prior_and_thread_start_checkpoints() {
        let mut store = ThreadStore::new("t-rb");
        let snap = json!({
            "thread": { "id": "t-rb", "projectId": "p1", "title": "Rollback" },
            "runs": [
                { "id": "r1", "ordinal": 1, "status": "completed", "userMessageId": "u1" },
                { "id": "r2", "ordinal": 2, "status": "cancelled", "userMessageId": "u2" }
            ],
            "checkpointScopes": [
                { "id": "scope-thread" },
                { "id": "scope-repo", "repositoryPath": "subrepo" }
            ],
            "checkpoints": [
                { "id": "cp-start", "scopeId": "scope-thread", "status": "ready", "ordinalWithinScope": 0, "appRunOrdinal": null },
                { "id": "cp-repo-0", "scopeId": "scope-repo", "status": "ready", "ordinalWithinScope": 0, "appRunOrdinal": null },
                { "id": "cp-r1-stale", "scopeId": "scope-thread", "status": "stale", "runId": "r1", "appRunOrdinal": 1 },
                { "id": "cp-r1", "scopeId": "scope-thread", "status": "missing", "runId": "r1", "appRunOrdinal": 1 }
            ],
            "visibleTurnItems": [
                { "position": 0, "sourceThreadId": "t-rb", "sourceItemId": "item-u1", "visibility": "local", "item": { "id": "item-u1", "type": "user_message", "runId": "r1", "text": "First" } },
                { "position": 1, "sourceThreadId": "t-rb", "sourceItemId": "item-u2", "visibility": "local", "item": { "id": "item-u2", "type": "user_message", "runId": "r2", "text": "Second" } }
            ],
            "updatedAt": "2026-12-31T00:00:00Z"
        });
        store
            .apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 1,
                projection: serde_json::value::RawValue::from_string(snap.to_string()).unwrap(),
                history_cursor: None,
                has_more_history: false,
                latest_local_turn_ordinal: None,
            })
            .unwrap();

        let rb_first = store.rollback_target_for_run("t-rb", "r1").expect("r1 -> cp-start");
        assert_eq!(rb_first.scope_id, "scope-thread");
        assert_eq!(rb_first.checkpoint_id, "cp-start");
        assert!(rb_first.can_restore_files);

        let rb_second = store.rollback_target_for_run("t-rb", "r2").expect("r2 -> cp-r1");
        assert_eq!(rb_second.scope_id, "scope-thread");
        assert_eq!(rb_second.checkpoint_id, "cp-r1");
        assert!(!rb_second.can_restore_files);
    }
}

fn merge_older_history_into_projection(
    projection: &mut ThreadProjection,
    older_items: &[ProjectedTurnItem],
) {
    if older_items.is_empty() {
        return;
    }
    let thread_id = str_field(&projection.thread, "id").unwrap_or("").to_string();
    let rolled_back_runs: HashSet<&str> = projection
        .runs
        .iter()
        .filter(|run| str_field(run, "status") == Some("rolled_back"))
        .filter_map(|run| str_field(run, "id"))
        .collect();
    let current_by_key: HashMap<(String, String), ProjectedTurnItem> = projection
        .visible_turn_items
        .iter()
        .map(|row| ((row.source_thread_id.clone(), row.source_item_id.clone()), row.clone()))
        .collect();
    let mut turn_item_ids: HashSet<String> = projection
        .turn_items
        .iter()
        .filter_map(|item| str_field(item, "id").map(ToString::to_string))
        .collect();

    let mut page_keys: HashSet<(String, String)> = HashSet::new();
    let mut page: Vec<ProjectedTurnItem> = Vec::with_capacity(older_items.len());
    let mut new_local_turn_items: Vec<Value> = Vec::new();
    for page_row in older_items {
        let key = (
            page_row.source_thread_id.clone(),
            page_row.source_item_id.clone(),
        );
        if page_keys.contains(&key) {
            continue;
        }
        let is_local =
            page_row.visibility == "local" || page_row.source_thread_id == thread_id;
        let row = if let Some(existing) = current_by_key.get(&key) {
            existing.clone()
        } else {
            if is_local
                && let Some(run_id) = str_field(&page_row.item, "runId")
                && rolled_back_runs.contains(run_id)
            {
                continue;
            }
            page_row.clone()
        };
        if is_local && turn_item_ids.insert(row.source_item_id.clone()) {
            new_local_turn_items.push(row.item.clone());
        }
        page_keys.insert(key);
        page.push(row);
    }
    if page.is_empty() {
        return;
    }

    // Interleave page into current visible_turn_items (exact port of threadHistoryMerge.ts:interleavePage).
    let current = &projection.visible_turn_items;
    let current_index: HashMap<(String, String), usize> = current
        .iter()
        .enumerate()
        .map(|(idx, row)| ((row.source_thread_id.clone(), row.source_item_id.clone()), idx))
        .collect();
    let mut merged: Vec<ProjectedTurnItem> = Vec::with_capacity(current.len() + page.len());
    let mut pending: Vec<ProjectedTurnItem> = Vec::new();
    let mut next_idx = 0usize;
    let emit_current_through = |end: usize,
                                next: &mut usize,
                                out: &mut Vec<ProjectedTurnItem>| {
        while *next < end {
            let row = &current[*next];
            let key = (row.source_thread_id.clone(), row.source_item_id.clone());
            if !page_keys.contains(&key) {
                out.push(row.clone());
            }
            *next += 1;
        }
    };
    for row in page {
        let key = (row.source_thread_id.clone(), row.source_item_id.clone());
        if let Some(&idx) = current_index.get(&key) {
            emit_current_through(idx + 1, &mut next_idx, &mut merged);
            merged.append(&mut pending);
            merged.push(row);
        } else {
            pending.push(row);
        }
    }
    merged.append(&mut pending);
    emit_current_through(current.len(), &mut next_idx, &mut merged);
    for (position, row) in merged.iter_mut().enumerate() {
        row.position = position;
    }
    projection.visible_turn_items = merged;
    if !new_local_turn_items.is_empty() {
        new_local_turn_items.append(&mut projection.turn_items);
        projection.turn_items = new_local_turn_items;
    }
}

fn merge_older_subagents_into_projection(
    projection: &mut ThreadProjection,
    older_subagents: &[Value],
) {
    if older_subagents.is_empty() {
        return;
    }
    let held: HashSet<String> = projection
        .subagents
        .iter()
        .filter_map(|s| str_field(s, "id").map(ToString::to_string))
        .collect();
    let mut added: Vec<Value> = older_subagents
        .iter()
        .filter(|s| {
            str_field(s, "id").is_some_and(|id| !held.contains(id))
        })
        .cloned()
        .collect();
    if added.is_empty() {
        return;
    }
    added.append(&mut projection.subagents);
    projection.subagents = added;
}
