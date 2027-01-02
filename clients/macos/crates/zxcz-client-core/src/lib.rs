mod archive;
mod checkpoint_diff;
pub use archive::{FfiArchivedThread, ThreadArchive};
mod pairing;
pub use pairing::{FfiPairedSession, PreparedPairing};
pub mod phase2;
mod thread_edit;
mod typed_rpc;
mod typed_rpc_b;
mod typed_rpc_c;
pub use thread_edit::FfiThreadEdit;
pub use typed_rpc::{
    FfiFilesystemBrowseResult, FfiFilesystemEntry, FfiGitRef, FfiLaunchWorkspaceStrategy,
    FfiProjectContentMatch, FfiProjectEntry, FfiProjectFileRead, FfiThreadFamilyMember,
    FfiThreadSearchMatch,
};
pub use typed_rpc_b::{
    FfiAcpRegistryProvider, FfiIssueSummary, FfiIssuesListResult, FfiPreparedPullRequestThread,
    FfiProviderSlashCommandItem, FfiPullRequestCheck, FfiPullRequestSummary,
    FfiPullRequestsListResult, FfiServerConfigOverview, FfiUsageBucket, FfiUsageSummaryResult,
};

use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub use phase2::{
    FfiDiffFile, FfiDiffHunk, FfiDiffLine, FfiDiffLineKind, FfiDiffRepository, FfiHostTelemetry,
    FfiOptimizationProposal, FfiParsedDiff, FfiProviderEntry, FfiProviderModel,
    FfiProviderModelOptionChoice, FfiProviderModelOptionDescriptor, FfiQuotaAccount,
    FfiQuotaWindow, FfiRenderedBlock, FfiStyledSpan,
};
use serde_json::Value;
use zxcz_auth::{AuthClient, AuthError, CloudflareAccessToken};
use zxcz_cache::{CacheError, CacheStore, DraftRevision, ServerProfile};
use zxcz_render::RenderCache;
use zxcz_sync::{
    AttentionEvent, CachedThreadSeed, CheckpointTurnSummary, ConnectionState, HudSummary,
    ModelSelectionOption, ModelSelectionOptionValue, PendingQuestion, PendingQuestionOption,
    PendingRequestCard, QueuedRunSummary, ResolvedKeybindingRuleView, RollbackTarget,
    SessionCredentials,
    ShellPendingRequest, SidebarProjectRow, SidebarThreadRow, SidebarViewModel, SubagentSummary,
    SupervisorEvent, SupervisorHandle, SyncError, SyncStatus, ThreadDelta, ThreadDetailViewModel,
    ThreadMetadata, ThreadModelSelection, ThreadStore, ThreadVisit, TranscriptRow,
    TranscriptRowTextAppend, spawn_supervisor,
};
use zxcz_wire::methods;
use zxcz_wire::{
    DismissUserInputCommand, DispatchMessageCommand, DispatchMode, InterruptRunCommand,
    RespondRuntimeRequestCommand, ReviewDiffPreviewInput, ReviewDiffPreviewResult,
    SubscribeThreadInput, ThreadStreamItem, checkpoint_rollback_command,
    get_full_thread_diff_payload_with_options,
    get_turn_diff_payload, launch_thread_payload, optimization_proposals_list_payload,
    optimization_proposals_triage_payload, queue_resume_command,
    queued_message_promote_to_steer_command, queued_run_cancel_command, queued_run_edit_command,
    queued_run_reorder_command, queued_run_start_command, thread_regenerate_title_command,
    thread_simple_command, thread_snooze_command, thread_unsnooze_command,
};
use thiserror::Error;

uniffi::setup_scaffolding!();

#[derive(Debug, Error, uniffi::Error)]
pub enum CoreError {
    #[error("auth error: {message}")]
    Auth { message: String },
    #[error("blocked by Cloudflare Access (HTTP {status})")]
    CfAccessBlocked { status: u16 },
    #[error("cache error: {message}")]
    Cache { message: String },
    #[error("sync error: {message}")]
    Sync { message: String },
    #[error("invalid argument: {message}")]
    InvalidArgument { message: String },
    #[error("not connected")]
    NotConnected,
    #[error("internal error: {message}")]
    Internal { message: String },
}

impl From<AuthError> for CoreError {
    fn from(err: AuthError) -> Self {
        match err {
            AuthError::CfAccessBlocked { status } => CoreError::CfAccessBlocked { status },
            other => CoreError::Auth {
                message: other.to_string(),
            },
        }
    }
}

impl From<CacheError> for CoreError {
    fn from(err: CacheError) -> Self {
        CoreError::Cache {
            message: err.to_string(),
        }
    }
}

impl From<SyncError> for CoreError {
    fn from(err: SyncError) -> Self {
        match err {
            SyncError::NotConnected => CoreError::NotConnected,
            SyncError::Auth(a) => a.into(),
            SyncError::Proto(zxcz_proto::ProtoError::CfAccessBlocked { status }) => {
                CoreError::CfAccessBlocked { status }
            }
            other => CoreError::Sync {
                message: other.to_string(),
            },
        }
    }
}

#[derive(Debug, Clone, uniffi::Enum)]
pub enum FfiConnectionState {
    Disconnected,
    Connecting,
    Handshaking,
    Live {
        environment_id: String,
        server_version: String,
    },
    Reconnecting {
        attempt: u32,
        backoff_ms: u64,
        reason: String,
    },
    CfAccessBlocked {
        status: u16,
    },
    AuthRequired {
        reason: String,
    },
}

impl From<ConnectionState> for FfiConnectionState {
    fn from(s: ConnectionState) -> Self {
        match s {
            ConnectionState::Disconnected => Self::Disconnected,
            ConnectionState::Connecting => Self::Connecting,
            ConnectionState::Handshaking => Self::Handshaking,
            ConnectionState::Live {
                environment_id,
                server_version,
            } => Self::Live {
                environment_id,
                server_version,
            },
            ConnectionState::Reconnecting {
                attempt,
                backoff_ms,
                reason,
            } => Self::Reconnecting {
                attempt,
                backoff_ms,
                reason,
            },
            ConnectionState::CfAccessBlocked { status } => Self::CfAccessBlocked { status },
            ConnectionState::AuthRequired { reason } => Self::AuthRequired { reason },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum FfiSyncStatus {
    Empty,
    Cached,
    Synchronizing,
    Live,
    Error { message: String },
}

impl From<SyncStatus> for FfiSyncStatus {
    fn from(s: SyncStatus) -> Self {
        match s {
            SyncStatus::Empty => Self::Empty,
            SyncStatus::Cached => Self::Cached,
            SyncStatus::Synchronizing => Self::Synchronizing,
            SyncStatus::Live => Self::Live,
            SyncStatus::Error(message) => Self::Error { message },
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiHudSummary {
    pub active_run_count: u32,
    pub pending_approval_count: u32,
    pub pending_input_count: u32,
    pub unread_thread_count: u32,
}

impl From<HudSummary> for FfiHudSummary {
    fn from(h: HudSummary) -> Self {
        Self {
            active_run_count: h.active_run_count,
            pending_approval_count: h.pending_approval_count,
            pending_input_count: h.pending_input_count,
            unread_thread_count: h.unread_thread_count,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiProjectRow {
    pub id: String,
    pub title: String,
    pub workspace_root: String,
    pub pinned: bool,
    pub archived: bool,
    pub active_thread_count: u32,
}

impl From<SidebarProjectRow> for FfiProjectRow {
    fn from(p: SidebarProjectRow) -> Self {
        Self {
            id: p.id,
            title: p.title,
            workspace_root: p.workspace_root,
            pinned: p.pinned,
            archived: p.archived,
            active_thread_count: p.active_thread_count,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiShellPendingRequest {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub summary: Option<String>,
    pub response_capability: String,
}

impl From<ShellPendingRequest> for FfiShellPendingRequest {
    fn from(r: ShellPendingRequest) -> Self {
        Self {
            id: r.id,
            kind: r.kind,
            title: r.title,
            summary: r.summary,
            response_capability: r.response_capability,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum FfiAttentionEvent {
    RequestPending {
        thread_id: String,
        thread_title: String,
        request: FfiShellPendingRequest,
    },
    RequestResolved {
        thread_id: String,
        request_id: String,
    },
}

impl From<AttentionEvent> for FfiAttentionEvent {
    fn from(ev: AttentionEvent) -> Self {
        match ev {
            AttentionEvent::RequestPending {
                thread_id,
                thread_title,
                request,
            } => Self::RequestPending {
                thread_id,
                thread_title,
                request: request.into(),
            },
            AttentionEvent::RequestResolved {
                thread_id,
                request_id,
            } => Self::RequestResolved {
                thread_id,
                request_id,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiRemoteStopStatus {
    pub state: String,
    pub needs_attention: bool,
    pub run_id: Option<String>,
    pub writer_lock_holder_thread_id: Option<String>,
    pub detail: Option<String>,
    pub updated_at: Option<String>,
}

impl From<zxcz_wire::RemoteStopStatus> for FfiRemoteStopStatus {
    fn from(s: zxcz_wire::RemoteStopStatus) -> Self {
        Self {
            state: s.state,
            needs_attention: s.needs_attention.unwrap_or(false),
            run_id: s.run_id,
            writer_lock_holder_thread_id: s.writer_lock_holder_thread_id,
            detail: s.detail,
            updated_at: s.updated_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiForceStopThreadResult {
    pub outcome: String,
    pub shared_with_thread_ids: Vec<String>,
    pub remote_stop: Option<FfiRemoteStopStatus>,
}

impl From<zxcz_wire::ForceStopThreadResult> for FfiForceStopThreadResult {
    fn from(r: zxcz_wire::ForceStopThreadResult) -> Self {
        Self {
            outcome: r.outcome,
            shared_with_thread_ids: r.shared_with_thread_ids,
            remote_stop: r.remote_stop.map(Into::into),
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiThreadRow {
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
    pub pending_request: Option<FfiShellPendingRequest>,
    pub latest_message_preview: Option<String>,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub visible_item_count: u64,
    pub updated_at: Option<String>,
    #[uniffi(default = None)]
    pub remote_stop_status: Option<FfiRemoteStopStatus>,
    #[uniffi(default = None)]
    pub model_label: Option<String>,
    #[uniffi(default = None)]
    pub active_run_id: Option<String>,
    #[uniffi(default = None)]
    pub parent_thread_id: Option<String>,
    #[uniffi(default = None)]
    pub relationship_to_parent: Option<String>,
    #[uniffi(default = false)]
    pub is_regenerating_title: bool,
}

impl From<SidebarThreadRow> for FfiThreadRow {
    fn from(t: SidebarThreadRow) -> Self {
        Self {
            id: t.id,
            project_id: t.project_id,
            title: t.title,
            status: t.status,
            is_live_run: t.is_live_run,
            is_unread: t.is_unread,
            pinned: t.pinned,
            settled: t.settled,
            archived: t.archived,
            snoozed_until: t.snoozed_until,
            pending_request_id: t.pending_request_id,
            pending_request_kind: t.pending_request_kind,
            pending_request: t.pending_request.map(Into::into),
            latest_message_preview: t.latest_message_preview,
            branch: t.branch,
            worktree_path: t.worktree_path,
            visible_item_count: t.visible_item_count,
            updated_at: t.updated_at,
            remote_stop_status: t.remote_stop_status.map(Into::into),
            model_label: t.model_label,
            active_run_id: t.active_run_id,
            parent_thread_id: t.parent_thread_id,
            relationship_to_parent: t.relationship_to_parent,
            is_regenerating_title: t.is_regenerating_title,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiSidebarViewModel {
    pub status: FfiSyncStatus,
    pub snapshot_sequence: Option<u64>,
    pub generation: u64,
    pub projects: Vec<FfiProjectRow>,
    pub threads: Vec<FfiThreadRow>,
    pub hud: FfiHudSummary,
}

impl From<SidebarViewModel> for FfiSidebarViewModel {
    fn from(vm: SidebarViewModel) -> Self {
        Self {
            status: vm.status.into(),
            snapshot_sequence: vm.snapshot_sequence,
            generation: vm.generation,
            projects: vm.projects.into_iter().map(Into::into).collect(),
            threads: vm.threads.into_iter().map(Into::into).collect(),
            hud: vm.hud.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiTranscriptRow {
    pub position: u64,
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
    #[uniffi(default = 0)]
    pub content_digest: u64,
}

fn transcript_row_content_digest(
    item_type: &str,
    status: Option<&str>,
    streaming: bool,
    title: Option<&str>,
    text: Option<&str>,
    detail: Option<&str>,
) -> u64 {
    const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut h = OFFSET;
    let mix_bytes = |h: &mut u64, bytes: &[u8]| {
        for &b in &(bytes.len() as u64).to_le_bytes() {
            *h ^= b as u64;
            *h = h.wrapping_mul(PRIME);
        }
        for &b in bytes {
            *h ^= b as u64;
            *h = h.wrapping_mul(PRIME);
        }
        *h ^= 0xff;
        *h = h.wrapping_mul(PRIME);
    };
    let mix_opt = |h: &mut u64, v: Option<&str>| {
        if let Some(s) = v {
            *h ^= 1;
            *h = h.wrapping_mul(PRIME);
            mix_bytes(h, s.as_bytes());
        } else {
            *h ^= 0;
            *h = h.wrapping_mul(PRIME);
        }
    };
    mix_bytes(&mut h, item_type.as_bytes());
    mix_opt(&mut h, status);
    h ^= if streaming { 0x55 } else { 0xaa };
    h = h.wrapping_mul(PRIME);
    mix_opt(&mut h, title);
    mix_opt(&mut h, text);
    mix_opt(&mut h, detail);
    h ^= h >> 30;
    h = h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    h ^= h >> 27;
    h = h.wrapping_mul(0x94d0_49bb_1331_11eb);
    h ^= h >> 31;
    if h == 0 { 1 } else { h }
}

#[uniffi::export]
pub fn compute_transcript_row_digest(
    item_type: String,
    status: Option<String>,
    streaming: bool,
    title: Option<String>,
    text: Option<String>,
    detail: Option<String>,
) -> u64 {
    transcript_row_content_digest(
        &item_type,
        status.as_deref(),
        streaming,
        title.as_deref(),
        text.as_deref(),
        detail.as_deref(),
    )
}

impl From<TranscriptRow> for FfiTranscriptRow {
    fn from(r: TranscriptRow) -> Self {
        let content_digest = transcript_row_content_digest(
            &r.item_type,
            r.status.as_deref(),
            r.streaming,
            r.title.as_deref(),
            r.text.as_deref(),
            r.detail.as_deref(),
        );
        Self {
            position: r.position as u64,
            item_id: r.item_id,
            item_type: r.item_type,
            ordinal: r.ordinal,
            run_id: r.run_id,
            status: r.status,
            streaming: r.streaming,
            title: r.title,
            text: r.text,
            detail: r.detail,
            created_at: r.created_at,
            updated_at: r.updated_at,
            content_digest,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPendingQuestionOption {
    pub label: String,
    pub description: String,
    pub value: Option<String>,
}

impl From<PendingQuestionOption> for FfiPendingQuestionOption {
    fn from(o: PendingQuestionOption) -> Self {
        Self {
            label: o.label,
            description: o.description,
            value: o.value,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPendingQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    pub options: Vec<FfiPendingQuestionOption>,
    pub multi_select: bool,
    pub allow_custom_answer: bool,
    pub initial_answer: Option<String>,
    pub required: bool,
}

impl From<PendingQuestion> for FfiPendingQuestion {
    fn from(q: PendingQuestion) -> Self {
        Self {
            id: q.id,
            header: q.header,
            question: q.question,
            options: q.options.into_iter().map(Into::into).collect(),
            multi_select: q.multi_select,
            allow_custom_answer: q.allow_custom_answer,
            initial_answer: q.initial_answer,
            required: q.required,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPendingRequestCard {
    pub request_id: String,
    pub thread_id: String,
    pub kind: String,
    pub prompt: Option<String>,
    pub reason: Option<String>,
    pub response_capability: String,
    pub dismissible: bool,
    pub created_at: String,
    pub options: Vec<String>,
    pub questions: Vec<FfiPendingQuestion>,
}

impl From<PendingRequestCard> for FfiPendingRequestCard {
    fn from(c: PendingRequestCard) -> Self {
        Self {
            request_id: c.request_id,
            thread_id: c.thread_id,
            kind: c.kind,
            prompt: c.prompt,
            reason: c.reason,
            response_capability: c.response_capability,
            dismissible: c.dismissible,
            created_at: c.created_at,
            options: c.options,
            questions: c.questions.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum FfiModelSelectionOptionValue {
    Text { value: String },
    Bool { value: bool },
}

impl From<ModelSelectionOptionValue> for FfiModelSelectionOptionValue {
    fn from(v: ModelSelectionOptionValue) -> Self {
        match v {
            ModelSelectionOptionValue::Text(value) => Self::Text { value },
            ModelSelectionOptionValue::Bool(value) => Self::Bool { value },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiModelSelectionOption {
    pub id: String,
    pub value: FfiModelSelectionOptionValue,
}

impl From<ModelSelectionOption> for FfiModelSelectionOption {
    fn from(o: ModelSelectionOption) -> Self {
        Self {
            id: o.id,
            value: o.value.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiThreadModelSelection {
    pub instance_id: String,
    pub provider: Option<String>,
    pub model: String,
    pub options: Vec<FfiModelSelectionOption>,
}

impl From<ThreadModelSelection> for FfiThreadModelSelection {
    fn from(ms: ThreadModelSelection) -> Self {
        Self {
            instance_id: ms.instance_id,
            provider: ms.provider,
            model: ms.model,
            options: ms.options.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FfiTurnTelemetry {
    pub running_count: u32,
    pub measured_model: Option<String>,
    pub tps: Option<f64>,
    pub ttft_seconds: Option<f64>,
    pub cache_hit_percent: Option<f64>,
    pub turn_cost_usd: Option<f64>,
    pub turn_cost_currency: Option<String>,
    pub context_used_tokens: Option<u64>,
    pub context_max_tokens: Option<u64>,
    pub context_used_percent: Option<f64>,
    pub context_cached_pct: f64,
    pub context_cache_write_pct: f64,
    pub context_uncached_pct: f64,
    pub context_reasoning_pct: f64,
    pub context_output_pct: f64,
    pub context_other_pct: f64,
}

impl From<zxcz_sync::TurnTelemetry> for FfiTurnTelemetry {
    fn from(t: zxcz_sync::TurnTelemetry) -> Self {
        Self {
            running_count: t.running_count,
            measured_model: t.measured_model,
            tps: t.tps,
            ttft_seconds: t.ttft_seconds,
            cache_hit_percent: t.cache_hit_percent,
            turn_cost_usd: t.turn_cost_usd,
            turn_cost_currency: t.turn_cost_currency,
            context_used_tokens: t.context_used_tokens,
            context_max_tokens: t.context_max_tokens,
            context_used_percent: t.context_used_percent,
            context_cached_pct: t.context_cached_pct,
            context_cache_write_pct: t.context_cache_write_pct,
            context_uncached_pct: t.context_uncached_pct,
            context_reasoning_pct: t.context_reasoning_pct,
            context_output_pct: t.context_output_pct,
            context_other_pct: t.context_other_pct,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiSubagentSummary {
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

impl From<SubagentSummary> for FfiSubagentSummary {
    fn from(s: SubagentSummary) -> Self {
        Self {
            id: s.id,
            title: s.title,
            driver: s.driver,
            model: s.model,
            status: s.status,
            child_thread_id: s.child_thread_id,
            progress: s.progress,
            result: s.result,
            started_at: s.started_at,
            completed_at: s.completed_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiCheckpointTurn {
    pub turn_count: u64,
    pub run_id: String,
    pub prompt_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiRollbackTarget {
    pub scope_id: String,
    pub checkpoint_id: String,
    pub can_restore_files: bool,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiReviewDiffPreview {
    pub parsed: FfiParsedDiff,
    pub base_ref: Option<String>,
    pub head_ref: Option<String>,
    pub title: String,
    pub source_kind: String,
    pub truncated: bool,
    pub incomplete: bool,
}

fn build_review_diff_preview(
    result: ReviewDiffPreviewResult,
    preferred_source_kind: Option<&str>,
) -> FfiReviewDiffPreview {
    let chosen = preferred_source_kind
        .and_then(|wanted| result.sources.iter().find(|s| s.kind == wanted))
        .or_else(|| result.sources.first());
    let fallback_kind = preferred_source_kind.unwrap_or("working-tree");
    let fallback_title = if fallback_kind == "branch-range" {
        "Branch Changes"
    } else {
        "Working Tree"
    };
    let incomplete = result.incomplete.unwrap_or(false);
    match chosen {
        Some(source) => {
            let mut parsed = FfiParsedDiff::from(zxcz_render::parse_unified_diff(&source.diff));
            let truncated = source.truncated || parsed.truncated;
            parsed.truncated = truncated;
            FfiReviewDiffPreview {
                parsed,
                base_ref: source.base_ref.clone(),
                head_ref: source.head_ref.clone(),
                title: if source.title.trim().is_empty() {
                    fallback_title.to_string()
                } else {
                    source.title.clone()
                },
                source_kind: source.kind.clone(),
                truncated,
                incomplete,
            }
        }
        None => FfiReviewDiffPreview {
            parsed: FfiParsedDiff::from(zxcz_render::parse_unified_diff("")),
            base_ref: None,
            head_ref: None,
            title: fallback_title.to_string(),
            source_kind: fallback_kind.to_string(),
            truncated: false,
            incomplete,
        },
    }
}

impl From<CheckpointTurnSummary> for FfiCheckpointTurn {
    fn from(value: CheckpointTurnSummary) -> Self {
        Self {
            turn_count: value.turn_count,
            run_id: value.run_id,
            prompt_preview: value.prompt_preview,
        }
    }
}

impl From<RollbackTarget> for FfiRollbackTarget {
    fn from(value: RollbackTarget) -> Self {
        Self {
            scope_id: value.scope_id,
            checkpoint_id: value.checkpoint_id,
            can_restore_files: value.can_restore_files,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiScrollAnchor {
    pub anchor_item_id: Option<String>,
    pub pinned_to_bottom: bool,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FfiQueuedRunSummary {
    pub run_id: String,
    pub message_id: String,
    pub text: String,
    pub fresh_context: bool,
    pub queue_held: bool,
    pub editable: bool,
    pub created_at: Option<String>,
}

impl From<QueuedRunSummary> for FfiQueuedRunSummary {
    fn from(q: QueuedRunSummary) -> Self {
        Self {
            run_id: q.run_id,
            message_id: q.message_id,
            text: q.text,
            fresh_context: q.fresh_context,
            queue_held: q.queue_held,
            editable: q.editable,
            created_at: q.created_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiThreadProviderError {
    pub event_key: String,
    pub provider_instance_id: String,
    pub message: String,
    pub updated_at: String,
}

impl From<zxcz_sync::ThreadProviderError> for FfiThreadProviderError {
    fn from(e: zxcz_sync::ThreadProviderError) -> Self {
        Self {
            event_key: e.event_key,
            provider_instance_id: e.provider_instance_id,
            message: e.message,
            updated_at: e.updated_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FfiThreadDetailViewModel {
    pub visit_id: u64,
    pub thread_id: String,
    pub title: String,
    pub status: FfiSyncStatus,
    pub sequence: Option<u64>,
    pub active_run_id: Option<String>,
    pub active_run_status: Option<String>,
    pub provider_instance_id: Option<String>,
    pub model_label: Option<String>,
    pub model_selection: Option<FfiThreadModelSelection>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub latest_run_output_chars: u64,
    pub telemetry: FfiTurnTelemetry,
    pub rows: Vec<FfiTranscriptRow>,
    pub pending_requests: Vec<FfiPendingRequestCard>,
    pub subagents: Vec<FfiSubagentSummary>,
    pub queued_runs: Vec<FfiQueuedRunSummary>,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
    #[uniffi(default = None)]
    pub remote_stop_status: Option<FfiRemoteStopStatus>,
    #[uniffi(default = None)]
    pub parent_thread_id: Option<String>,
    #[uniffi(default = None)]
    pub relationship_to_parent: Option<String>,
    #[uniffi(default = None)]
    pub provider_error: Option<FfiThreadProviderError>,
}

impl From<ThreadDetailViewModel> for FfiThreadDetailViewModel {
    fn from(vm: ThreadDetailViewModel) -> Self {
        Self {
            visit_id: vm.visit_id,
            thread_id: vm.thread_id,
            title: vm.title,
            status: vm.status.into(),
            sequence: vm.sequence,
            active_run_id: vm.active_run_id,
            active_run_status: vm.active_run_status,
            provider_instance_id: vm.provider_instance_id,
            model_label: vm.model_label,
            model_selection: vm.model_selection.map(Into::into),
            runtime_mode: vm.runtime_mode,
            interaction_mode: vm.interaction_mode,
            branch: vm.branch,
            worktree_path: vm.worktree_path,
            latest_run_output_chars: vm.latest_run_output_chars,
            telemetry: vm.telemetry.into(),
            rows: vm.rows.into_iter().map(Into::into).collect(),
            pending_requests: vm.pending_requests.into_iter().map(Into::into).collect(),
            subagents: vm.subagents.into_iter().map(Into::into).collect(),
            queued_runs: vm.queued_runs.into_iter().map(Into::into).collect(),
            remote_stop_status: vm.remote_stop_status.map(Into::into),
            parent_thread_id: vm.parent_thread_id,
            relationship_to_parent: vm.relationship_to_parent,
            provider_error: vm.provider_error.map(Into::into),
            has_more_history: vm.has_more_history,
            history_cursor: vm.history_cursor,
        }
    }
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FfiThreadMetadata {
    pub title: String,
    pub status: FfiSyncStatus,
    pub sequence: Option<u64>,
    pub active_run_id: Option<String>,
    pub active_run_status: Option<String>,
    pub provider_instance_id: Option<String>,
    pub model_label: Option<String>,
    pub model_selection: Option<FfiThreadModelSelection>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub latest_run_output_chars: u64,
    pub telemetry: FfiTurnTelemetry,
    pub pending_requests: Vec<FfiPendingRequestCard>,
    pub subagents: Vec<FfiSubagentSummary>,
    pub queued_runs: Vec<FfiQueuedRunSummary>,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
    #[uniffi(default = None)]
    pub remote_stop_status: Option<FfiRemoteStopStatus>,
    #[uniffi(default = None)]
    pub parent_thread_id: Option<String>,
    #[uniffi(default = None)]
    pub relationship_to_parent: Option<String>,
    #[uniffi(default = None)]
    pub provider_error: Option<FfiThreadProviderError>,
}

impl From<ThreadMetadata> for FfiThreadMetadata {
    fn from(meta: ThreadMetadata) -> Self {
        Self {
            title: meta.title,
            status: meta.status.into(),
            sequence: meta.sequence,
            active_run_id: meta.active_run_id,
            active_run_status: meta.active_run_status,
            provider_instance_id: meta.provider_instance_id,
            model_label: meta.model_label,
            model_selection: meta.model_selection.map(Into::into),
            runtime_mode: meta.runtime_mode,
            interaction_mode: meta.interaction_mode,
            branch: meta.branch,
            worktree_path: meta.worktree_path,
            latest_run_output_chars: meta.latest_run_output_chars,
            telemetry: meta.telemetry.into(),
            pending_requests: meta.pending_requests.into_iter().map(Into::into).collect(),
            subagents: meta.subagents.into_iter().map(Into::into).collect(),
            queued_runs: meta.queued_runs.into_iter().map(Into::into).collect(),
            remote_stop_status: meta.remote_stop_status.map(Into::into),
            parent_thread_id: meta.parent_thread_id,
            relationship_to_parent: meta.relationship_to_parent,
            provider_error: meta.provider_error.map(Into::into),
            has_more_history: meta.has_more_history,
            history_cursor: meta.history_cursor,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiTranscriptRowTextAppend {
    pub position: u64,
    pub item_id: String,
    pub text_append: Option<String>,
    pub detail_append: Option<String>,
    pub status: Option<String>,
    pub streaming: bool,
    pub updated_at: Option<String>,
}

impl From<TranscriptRowTextAppend> for FfiTranscriptRowTextAppend {
    fn from(append: TranscriptRowTextAppend) -> Self {
        Self {
            position: append.position as u64,
            item_id: append.item_id,
            text_append: append.text_append,
            detail_append: append.detail_append,
            status: append.status,
            streaming: append.streaming,
            updated_at: append.updated_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FfiThreadDelta {
    pub visit_id: u64,
    pub thread_id: String,
    pub metadata: Option<FfiThreadMetadata>,
    pub removed_item_ids: Vec<String>,
    pub upserts: Vec<FfiTranscriptRow>,
    pub text_appends: Vec<FfiTranscriptRowTextAppend>,
}

impl From<ThreadDelta> for FfiThreadDelta {
    fn from(delta: ThreadDelta) -> Self {
        Self {
            visit_id: delta.visit_id,
            thread_id: delta.thread_id,
            metadata: delta.metadata.map(Into::into),
            removed_item_ids: delta.removed_item_ids,
            upserts: delta.upserts.into_iter().map(Into::into).collect(),
            text_appends: delta.text_appends.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiServerDescriptor {
    pub environment_id: String,
    pub label: String,
    pub server_version: String,
    pub orchestration_protocol_version: Option<u32>,
    pub database_migration: Option<u32>,
    pub access_token_renewal: bool,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiServerProfile {
    pub environment_id: String,
    pub label: String,
    pub url: String,
    pub cf_access_origin: Option<String>,
    pub token_type: String,
    pub updated_at_ms: i64,
    pub credential_slot: Option<String>,
}

impl From<ServerProfile> for FfiServerProfile {
    fn from(p: ServerProfile) -> Self {
        Self {
            environment_id: p.environment_id,
            label: p.label,
            url: p.url,
            cf_access_origin: p.cf_access_origin,
            token_type: p.token_type,
            updated_at_ms: p.updated_at_ms,
            credential_slot: p.credential_slot,
        }
    }
}

/// Callback interface implemented by Swift (MainActor-bridged on the Swift side).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiResolvedKeybinding {
    pub command: String,
    pub key: String,
    pub meta_key: bool,
    pub ctrl_key: bool,
    pub shift_key: bool,
    pub alt_key: bool,
    pub mod_key: bool,
    pub matches_menu_context: bool,
}

impl From<ResolvedKeybindingRuleView> for FfiResolvedKeybinding {
    fn from(value: ResolvedKeybindingRuleView) -> Self {
        Self {
            command: value.command,
            key: value.key,
            meta_key: value.meta_key,
            ctrl_key: value.ctrl_key,
            shift_key: value.shift_key,
            alt_key: value.alt_key,
            mod_key: value.mod_key,
            matches_menu_context: value.matches_menu_context,
        }
    }
}

#[uniffi::export(callback_interface)]
pub trait ClientObserver: Send + Sync {
    fn on_connection_changed(&self, state: FfiConnectionState);
    fn on_token_renewed(
        &self,
        environment_id: String,
        access_token: String,
        expires_at_epoch_secs: Option<i64>,
    );
    fn on_sidebar_updated(&self, view: FfiSidebarViewModel);
    fn on_thread_updated(&self, view: FfiThreadDetailViewModel);
    fn on_thread_delta(&self, delta: FfiThreadDelta);
    fn on_config_updated(
        &self,
        providers: Vec<FfiProviderEntry>,
        quota_accounts: Vec<FfiQuotaAccount>,
    );
    fn on_keybindings_updated(&self, keybindings: Vec<FfiResolvedKeybinding>);
    fn on_session_permissions_updated(&self, permissions: Vec<String>);
    fn on_telemetry_updated(&self, telemetry: FfiHostTelemetry);
    fn on_attention_events(&self, events: Vec<FfiAttentionEvent>);
}

struct ActiveSession {
    // Reopening the same environment must not revive actions from its previous session.
    instance: Arc<()>,
    environment_id: String,
    handle: SupervisorHandle,
    auth: Option<AuthClient>,
    observer_thread: Option<std::thread::JoinHandle<()>>,
}

struct DraftDispatch {
    environment_id: String,
    thread_id: String,
    text: String,
    revision: DraftRevision,
    payload: Value,
    handle: SupervisorHandle,
    cache: Arc<Mutex<CacheStore>>,
}

#[derive(uniffi::Object)]
pub struct PreparedMessage(Mutex<Option<DraftDispatch>>);

struct RichDraftDispatch {
    environment_id: String,
    thread_id: String,
    text: String,
    revision: Option<DraftRevision>,
    cache: Arc<Mutex<CacheStore>>,
}

impl RichDraftDispatch {
    fn clear_draft(self) -> bool {
        match self.revision {
            Some(revision) => self
                .cache
                .lock()
                .ok()
                .and_then(|mut cache| {
                    cache
                        .clear_sent_draft(&self.environment_id, &self.thread_id, &self.text, revision)
                        .ok()
                })
                .unwrap_or(false),
            None => true,
        }
    }
}

#[derive(uniffi::Object)]
pub struct PreparedRichMessage(BoundOperation<RichDraftDispatch>);

struct SessionTicket<T> {
    origin: Arc<()>,
    payload: Mutex<Option<T>>,
}

impl<T> SessionTicket<T> {
    fn take(&self, current: Option<&Arc<()>>) -> Result<T, CoreError> {
        let Some(payload) = self.payload.lock().map_err(lock_err)?.take() else {
            return Err(CoreError::InvalidArgument {
                message: "This request was already used.".into(),
            });
        };
        if !current.is_some_and(|id| Arc::ptr_eq(id, &self.origin)) {
            return Err(CoreError::NotConnected);
        }
        Ok(payload)
    }
}

type BoundOperation<T> = SessionTicket<(SupervisorHandle, T)>;
type RpcWrite = (&'static str, Value);

#[derive(uniffi::Object)]
pub struct PreparedThreadAction(BoundOperation<RpcWrite>);

#[derive(uniffi::Object)]
pub struct PreparedThreadLaunch(BoundOperation<RpcWrite>);

#[derive(uniffi::Object)]
pub struct PreparedThreadOpen {
    target: BoundOperation<(String, Option<String>)>,
    visit: ThreadVisit,
}

#[uniffi::export]
impl PreparedThreadOpen {
    pub fn visit_id(&self) -> u64 { self.visit.id() }
}

#[derive(uniffi::Object)]
pub struct PreparedProposalRead(BoundOperation<Value>);

#[uniffi::export(callback_interface)]
pub trait StreamEventCallback: Send + Sync {
    fn on_event_json(&self, event_json: String);
    fn on_closed(&self, reason: Option<String>);
}

#[uniffi::export(callback_interface)]
pub trait MonitorThreadCallback: Send + Sync {
    fn on_snapshot(&self, detail: FfiThreadDetailViewModel);
    fn on_closed(&self, reason: Option<String>);
}

enum StreamSlot {
    Pending,
    Active(tokio::sync::oneshot::Sender<()>),
    Cancelled,
}

#[derive(uniffi::Object)]
pub struct ZxczClientCore {
    runtime: tokio::runtime::Runtime,
    cache: Arc<Mutex<CacheStore>>,
    render_cache: Mutex<RenderCache>,
    session: Mutex<Option<ActiveSession>>,
    streams: Arc<Mutex<std::collections::HashMap<u64, StreamSlot>>>,
    next_stream_id: std::sync::atomic::AtomicU64,
}

#[uniffi::export]
impl ZxczClientCore {
    #[uniffi::constructor]
    pub fn new(cache_db_path: String) -> Result<Arc<Self>, CoreError> {
        let cache = CacheStore::open(cache_db_path)?;
        Self::with_cache(cache)
    }

    #[uniffi::constructor]
    pub fn new_in_memory() -> Result<Arc<Self>, CoreError> {
        let cache = CacheStore::open_in_memory()?;
        Self::with_cache(cache)
    }

    pub fn list_profiles(&self) -> Result<Vec<FfiServerProfile>, CoreError> {
        let guard = self.cache.lock().map_err(lock_err)?;
        Ok(guard.list_profiles()?.into_iter().map(Into::into).collect())
    }

    pub fn delete_profile(&self, environment_id: String) -> Result<(), CoreError> {
        let mut guard = self.cache.lock().map_err(lock_err)?;
        guard.delete_profile(&environment_id)?;
        Ok(())
    }

    pub fn save_draft(
        &self,
        environment_id: String,
        thread_id: String,
        text: String,
    ) -> Result<(), CoreError> {
        let mut guard = self.cache.lock().map_err(lock_err)?;
        guard.save_draft(&environment_id, &thread_id, &text)?;
        Ok(())
    }

    pub fn load_draft(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<Option<String>, CoreError> {
        let guard = self.cache.lock().map_err(lock_err)?;
        Ok(guard.load_draft(&environment_id, &thread_id)?.map(|d| d.text))
    }

    pub fn save_thread_scroll_anchor(
        &self,
        environment_id: String,
        thread_id: String,
        anchor_item_id: Option<String>,
        pinned_to_bottom: bool,
    ) -> Result<(), CoreError> {
        let mut guard = self.cache.lock().map_err(lock_err)?;
        guard.save_scroll_anchor(
            &environment_id,
            &thread_id,
            anchor_item_id.as_deref(),
            pinned_to_bottom,
        )?;
        Ok(())
    }

    pub fn load_thread_scroll_anchor(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<Option<FfiScrollAnchor>, CoreError> {
        let guard = self.cache.lock().map_err(lock_err)?;
        Ok(guard
            .load_scroll_anchor(&environment_id, &thread_id)?
            .map(|a| FfiScrollAnchor {
                anchor_item_id: a.anchor_item_id,
                pinned_to_bottom: a.pinned_to_bottom,
            }))
    }

    pub fn inspect_server(
        &self,
        url: String,
        cf_client_id: Option<String>,
        cf_client_secret: Option<String>,
    ) -> Result<FfiServerDescriptor, CoreError> {
        let cf = build_cf_access(&url, cf_client_id, cf_client_secret)?;
        let auth = AuthClient::new(&url, cf)?;
        let desc = self.runtime.block_on(auth.fetch_descriptor())?;
        Ok(FfiServerDescriptor {
            environment_id: desc.environment_id,
            label: desc.label,
            server_version: desc.server_version,
            orchestration_protocol_version: desc.orchestration_protocol_version,
            database_migration: desc.database_migration,
            access_token_renewal: desc.capabilities.access_token_renewal.unwrap_or(false),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn connect(
        &self,
        environment_id: String,
        url: String,
        access_token: String,
        expires_at_epoch_secs: Option<i64>,
        dpop_private_key_pem: Option<String>,
        cf_client_id: Option<String>,
        cf_client_secret: Option<String>,
        observer: Box<dyn ClientObserver>,
    ) -> Result<(), CoreError> {
        self.disconnect();

        let cf_access = build_cf_access(&url, cf_client_id, cf_client_secret)?;
        let cached_shell = self
            .cache
            .lock()
            .map_err(lock_err)?
            .load_shell(&environment_id)?
            .map(|entry| entry.snapshot);

        let auth = AuthClient::new(url.clone(), cf_access.clone()).ok();
        let creds = SessionCredentials {
            url,
            expected_environment_id: environment_id.clone(),
            access_token,
            expires_at_epoch_secs,
            dpop_private_key_pem,
            cf_access,
        };

        let _guard = self.runtime.enter();
        let (handle, ev_rx) = spawn_supervisor(creds, cached_shell);
        let shutdown = handle.shutdown_signal();
        let cache = Arc::clone(&self.cache);
        let env_for_task = environment_id.clone();
        let observer: Arc<dyn ClientObserver> = Arc::from(observer);

        let (observer_thread, _cache_writer) = spawn_observer_delivery(
            self.runtime.handle(),
            cache,
            env_for_task,
            ev_rx,
            shutdown,
            observer,
        )?;

        let mut sess = self.session.lock().map_err(lock_err)?;
        *sess = Some(ActiveSession {
            instance: Arc::new(()),
            environment_id,
            handle,
            auth,
            observer_thread: Some(observer_thread),
        });
        Ok(())
    }

    pub fn disconnect(&self) {
        if let Ok(mut streams) = self.streams.lock() {
            for (_, slot) in streams.drain() {
                if let StreamSlot::Active(cancel_tx) = slot {
                    let _ = cancel_tx.send(());
                }
            }
        }
        if let Ok(mut session) = self.session.lock()
            && let Some(active) = session.take()
        {
            active.handle.request_shutdown();
            // A finishing observer may call back into the UI; never join it on the caller's thread.
            drop(active.observer_thread);
        }
    }

    pub fn reconnect_now(&self) -> Result<(), CoreError> {
        let handle = self.active_handle()?;
        self.runtime.block_on(handle.reconnect_now())?;
        Ok(())
    }

    pub fn sidebar_snapshot(&self) -> Result<FfiSidebarViewModel, CoreError> {
        let handle = self.active_handle()?;
        Ok(self.runtime.block_on(handle.sidebar_view()).into())
    }

    pub fn active_thread_snapshot(&self) -> Result<Option<FfiThreadDetailViewModel>, CoreError> {
        let handle = self.active_handle()?;
        Ok(self
            .runtime
            .block_on(handle.active_thread_view())
            .map(Into::into))
    }

    pub fn prepare_thread_open(
        &self,
        environment_id: String,
        thread_id: Option<String>,
    ) -> Result<Arc<PreparedThreadOpen>, CoreError> {
        self.prepare_thread_open_for_pane(environment_id, thread_id, false)
    }

    pub fn prepare_secondary_thread_open(
        &self,
        environment_id: String,
        thread_id: Option<String>,
    ) -> Result<Arc<PreparedThreadOpen>, CoreError> {
        self.prepare_thread_open_for_pane(environment_id, thread_id, true)
    }

    /// Ignore an old pane's close if its selection has since been replaced.
    pub fn close_secondary_thread(&self, environment_id: String, visit_id: u64) -> Result<bool, CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let Some(close) = handle.reserve_secondary_close(visit_id) else {
            return Ok(false);
        };
        self.runtime.block_on(handle.select_thread(close, None))?;
        Ok(true)
    }

    pub fn open_prepared_thread(&self, open: Arc<PreparedThreadOpen>) -> Result<(), CoreError> {
        let (handle, (environment, thread_id)) = self.claim(&open.target)?;
        if !open.visit.is_current() { return Ok(()); }
        let target = match thread_id {
            Some(id) => {
                let cached = self.cache.lock().map_err(lock_err)?.load_thread(&environment, &id)?
                    .map(|e| CachedThreadSeed {
                        sequence: e.snapshot_sequence,
                        projection: e.projection,
                        has_more_history: e.has_more_history,
                        history_cursor: e.history_cursor,
                        latest_local_turn_ordinal: e.latest_local_turn_ordinal,
                    });
                Some((id, cached))
            }
            None => None,
        };
        self.runtime.block_on(handle.select_thread(open.visit.clone(), target))?;
        Ok(())
    }

    pub fn load_older_thread_history(
        &self,
        environment_id: String,
        thread_id: String,
        cursor: String,
        secondary: bool,
    ) -> Result<bool, CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        Ok(self
            .runtime
            .block_on(handle.load_older_history(thread_id, cursor, secondary))?)
    }

    pub fn prepare_message(
        &self,
        environment_id: String,
        thread_id: String,
        text: String,
        steer_run_id: Option<String>,
    ) -> Result<Arc<PreparedMessage>, CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let revision = self.cache
            .lock().map_err(lock_err)?
            .draft_revision(&environment_id, &thread_id, &text)?
            .ok_or_else(|| CoreError::InvalidArgument {
                message: "The saved draft changed. Reopen the thread before sending.".into(),
            })?;
        let mode = match steer_run_id {
            Some(target_run_id) => DispatchMode::SteerActive { target_run_id },
            None => DispatchMode::StartImmediately,
        };
        let cmd = DispatchMessageCommand::with_mode(&thread_id, &text, mode);
        let payload = serde_json::to_value(&cmd).map_err(|e| CoreError::Internal {
            message: e.to_string(),
        })?;
        Ok(Arc::new(PreparedMessage(Mutex::new(Some(DraftDispatch {
            environment_id,
            thread_id,
            text,
            revision,
            payload,
            handle,
            cache: self.cache.clone(),
        })))))
    }

    /// Returns false after a successful dispatch if the saved draft had to be kept.
    pub fn send_prepared_message(&self, prepared: Arc<PreparedMessage>) -> Result<bool, CoreError> {
        let send = prepared.0.lock().map_err(lock_err)?.take().ok_or_else(|| CoreError::InvalidArgument {
            message: "This submission was already dispatched.".into(),
        })?;
        self.runtime.block_on(send.handle.dispatch_command(send.payload))?;
        // Once acknowledged, a local storage error is not a failed message and must not invite a retry.
        let cleared = send.cache.lock().ok().and_then(|mut cache| {
            cache.clear_sent_draft(&send.environment_id, &send.thread_id, &send.text, send.revision).ok()
        }).unwrap_or(false);
        Ok(cleared)
    }

    pub fn prepare_approval(
        &self,
        environment_id: String,
        thread_id: String,
        request_id: String,
        decision: String,
        feedback: Option<String>,
    ) -> Result<Arc<PreparedThreadAction>, CoreError> {
        let cmd = RespondRuntimeRequestCommand::approval(thread_id, request_id, decision, feedback);
        let payload = serde_json::to_value(cmd).map_err(|e| CoreError::Internal {
            message: e.to_string(),
        })?;
        self.prepare_thread_action(&environment_id, payload)
    }

    /// Answers a pending approval request by `(thread_id, request_id)` without requiring the thread to be open (#269).
    pub fn answer_pending_request(
        &self,
        environment_id: String,
        thread_id: String,
        request_id: String,
        decision: String,
        feedback: Option<String>,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let cmd = RespondRuntimeRequestCommand::approval(thread_id, request_id, decision, feedback);
        let payload = serde_json::to_value(cmd).map_err(|e| CoreError::Internal {
            message: e.to_string(),
        })?;
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn prepare_user_input_response(
        &self,
        environment_id: String,
        thread_id: String,
        request_id: String,
        answers_json: String,
    ) -> Result<Arc<PreparedThreadAction>, CoreError> {
        let answers: std::collections::BTreeMap<String, serde_json::Value> =
            serde_json::from_str(&answers_json)
                .map_err(|e| CoreError::InvalidArgument { message: e.to_string() })?;
        validate_user_input_answers(&answers)?;
        let cmd = RespondRuntimeRequestCommand::user_input(thread_id, request_id, answers);
        let payload = serde_json::to_value(cmd).map_err(|e| CoreError::Internal {
            message: e.to_string(),
        })?;
        self.prepare_thread_action(&environment_id, payload)
    }

    pub fn prepare_user_input_dismiss(
        &self,
        environment_id: String,
        thread_id: String,
        request_id: String,
    ) -> Result<Arc<PreparedThreadAction>, CoreError> {
        let cmd = DismissUserInputCommand::new(thread_id, request_id);
        let payload = serde_json::to_value(cmd).map_err(|e| CoreError::Internal {
            message: e.to_string(),
        })?;
        self.prepare_thread_action(&environment_id, payload)
    }

    pub fn prepare_thread_edit(
        &self,
        environment_id: String,
        thread_id: String,
        edit: FfiThreadEdit,
    ) -> Result<Arc<PreparedThreadAction>, CoreError> {
        self.prepare_thread_action(&environment_id, edit.payload(thread_id)?)
    }

    pub fn prepare_thread_archive(
        &self,
        environment_id: String,
        thread_id: String,
        archived: bool,
    ) -> Result<Arc<PreparedThreadAction>, CoreError> {
        let kind = if archived { "thread.archive" } else { "thread.unarchive" };
        self.prepare_thread_action(&environment_id, thread_simple_command(kind, &thread_id))
    }

    pub fn dispatch_prepared_thread_action(
        &self,
        action: Arc<PreparedThreadAction>,
    ) -> Result<Option<u64>, CoreError> {
        self.execute_write(&action.0).map(|receipt| receipt_sequence(&receipt))
    }

    pub fn thread_archive(&self, environment_id: String) -> Result<Arc<ThreadArchive>, CoreError> {
        let (active_id, handle) = self.active_env_and_handle()?;
        if active_id != environment_id {
            return Err(CoreError::NotConnected);
        }
        Ok(Arc::new(ThreadArchive::new(
            self.runtime.handle().clone(),
            handle,
        )))
    }

    pub fn snooze_thread(
        &self,
        thread_id: String,
        until_iso: Option<String>,
    ) -> Result<(), CoreError> {
        let handle = self.active_handle()?;
        let payload = match until_iso {
            Some(until) => thread_snooze_command(&thread_id, &until),
            None => thread_unsnooze_command(&thread_id),
        };
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn cancel_queued_run(
        &self,
        environment_id: String,
        thread_id: String,
        run_id: String,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let payload = queued_run_cancel_command(&thread_id, &run_id);
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn edit_queued_run(
        &self,
        environment_id: String,
        thread_id: String,
        run_id: String,
        text: String,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let payload = queued_run_edit_command(&thread_id, &run_id, &text);
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn reorder_queued_run(
        &self,
        environment_id: String,
        thread_id: String,
        run_id: String,
        before_run_id: Option<String>,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let payload = queued_run_reorder_command(&thread_id, &run_id, before_run_id.as_deref());
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn start_queued_run(
        &self,
        environment_id: String,
        thread_id: String,
        run_id: String,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let payload = queued_run_start_command(&thread_id, &run_id);
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn promote_queued_run_to_steer(
        &self,
        environment_id: String,
        thread_id: String,
        queued_run_id: String,
        target_run_id: String,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let payload = queued_message_promote_to_steer_command(
            &thread_id,
            &queued_run_id,
            &target_run_id,
        );
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn resume_thread_queue(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let payload = queue_resume_command(&thread_id);
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn render_markdown(&self, item_id: String, markdown: String) -> Vec<FfiRenderedBlock> {
        self.render_markdown_streaming(item_id, markdown, false)
    }

    pub fn render_markdown_streaming(
        &self,
        item_id: String,
        markdown: String,
        is_streaming: bool,
    ) -> Vec<FfiRenderedBlock> {
        let Ok(mut guard) = self.render_cache.lock() else {
            return Vec::new();
        };
        guard
            .get_or_parse_with_streaming(&item_id, &markdown, is_streaming)
            .into_iter()
            .map(Into::into)
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn prepare_thread_launch(
        &self,
        environment_id: String,
        project_id: String,
        title: String,
        provider_instance_id: String,
        driver: String,
        model: String,
        runtime_mode: String,
        interaction_mode: String,
        initial_message: Option<String>,
    ) -> Result<Arc<PreparedThreadLaunch>, CoreError> {
        let payload = launch_thread_payload(
            &project_id,
            &title,
            &provider_instance_id,
            &driver,
            &model,
            &runtime_mode,
            &interaction_mode,
            initial_message.as_deref(),
        );
        let bound = self.bind(&environment_id, (methods::LAUNCH_THREAD, payload))?;
        Ok(Arc::new(PreparedThreadLaunch(bound)))
    }

    pub fn launch_prepared_thread(
        &self,
        launch: Arc<PreparedThreadLaunch>,
    ) -> Result<String, CoreError> {
        let res = self.execute_write(&launch.0)?;
        let thread_id = res
            .get("threadId")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::Sync {
                message: "launchThread response missing threadId".to_string(),
            })?;
        Ok(thread_id.to_string())
    }

    pub fn get_full_thread_diff(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<Option<FfiParsedDiff>, CoreError> {
        self.get_full_thread_diff_with_options(environment_id, thread_id, false)
    }

    pub fn get_full_thread_diff_with_options(
        &self,
        environment_id: String,
        thread_id: String,
        ignore_whitespace: bool,
    ) -> Result<Option<FfiParsedDiff>, CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Ok(None);
        }
        let Some(to_turn_count) = self.runtime.block_on(handle.diff_turn_count_for(&thread_id)) else {
            return Ok(None);
        };
        let payload = get_full_thread_diff_payload_with_options(
            &thread_id,
            to_turn_count,
            ignore_whitespace,
        );
        let res = self
            .runtime
            .block_on(handle.call_rpc(methods::GET_FULL_THREAD_DIFF, payload))?;
        checkpoint_diff::parse(&res).map(Some)
    }

    pub fn list_checkpoint_turns(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Vec<FfiCheckpointTurn> {
        let Ok((active_env, handle)) = self.active_env_and_handle() else {
            return Vec::new();
        };
        if active_env != environment_id {
            return Vec::new();
        }
        self.runtime
            .block_on(handle.checkpoint_turns_for(&thread_id))
            .into_iter()
            .map(FfiCheckpointTurn::from)
            .collect()
    }

    pub fn resolve_rollback_target(
        &self,
        environment_id: String,
        thread_id: String,
        run_id: String,
    ) -> Option<FfiRollbackTarget> {
        let Ok((active_env, handle)) = self.active_env_and_handle() else {
            return None;
        };
        if active_env != environment_id {
            return None;
        }
        self.runtime
            .block_on(handle.rollback_target_for_run(&thread_id, &run_id))
            .map(FfiRollbackTarget::from)
    }

    pub fn rollback_checkpoint(
        &self,
        environment_id: String,
        thread_id: String,
        scope_id: String,
        checkpoint_id: String,
        restore_files: bool,
    ) -> Result<(), CoreError> {
        let (_, handle) = self.bound_handle(&environment_id)?;
        let payload = checkpoint_rollback_command(
            &thread_id,
            &scope_id,
            &checkpoint_id,
            restore_files,
        );
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn get_turn_diff(
        &self,
        environment_id: String,
        thread_id: String,
        from_turn_count: u64,
        to_turn_count: u64,
        ignore_whitespace: bool,
    ) -> Result<Option<FfiParsedDiff>, CoreError> {
        if to_turn_count < from_turn_count {
            return Err(CoreError::InvalidArgument {
                message: "toTurnCount must be >= fromTurnCount".into(),
            });
        }
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Ok(None);
        }
        let payload = get_turn_diff_payload(
            &thread_id,
            from_turn_count,
            to_turn_count,
            ignore_whitespace,
        );
        let res = self
            .runtime
            .block_on(handle.call_rpc(methods::GET_TURN_DIFF, payload))?;
        checkpoint_diff::parse(&res).map(Some)
    }

    pub fn get_diff_preview(
        &self,
        environment_id: String,
        cwd: String,
        source_kind: Option<String>,
        base_ref: Option<String>,
        ignore_whitespace: bool,
    ) -> Result<FfiReviewDiffPreview, CoreError> {
        let trimmed_cwd = cwd.trim();
        if trimmed_cwd.is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "cwd must not be empty".into(),
            });
        }
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let preferred_kind = source_kind
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let normalized_base_ref = base_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let input = ReviewDiffPreviewInput {
            cwd: trimmed_cwd.to_string(),
            base_ref: normalized_base_ref,
            ignore_whitespace: ignore_whitespace.then_some(true),
            source_kind: preferred_kind.clone(),
        };
        let result = self.runtime.block_on(handle.get_diff_preview(input))?;
        Ok(build_review_diff_preview(result, preferred_kind.as_deref()))
    }

    pub fn upload_chat_attachment(
        &self,
        environment_id: String,
        attachment_type: String,
        name: String,
        mime_type: String,
        data: Vec<u8>,
    ) -> Result<String, CoreError> {
        if attachment_type != "image" && attachment_type != "file" {
            return Err(CoreError::InvalidArgument {
                message: "attachment_type must be 'image' or 'file'".into(),
            });
        }
        if data.is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "attachment data must not be empty".into(),
            });
        }
        // Defense-in-depth Rust-side metadata stripping before any attachment bytes leave the client.
        let data = zxcz_media_strip::strip_image_metadata(&data, &mime_type).map_err(|err| {
            CoreError::InvalidArgument {
                message: format!("failed to sanitize image attachment: {err}"),
            }
        })?;
        let (active_env, handle, auth) = {
            let guard = self.session.lock().map_err(lock_err)?;
            let sess = guard.as_ref().ok_or(CoreError::NotConnected)?;
            let auth = sess.auth.clone().ok_or_else(|| CoreError::Auth {
                message: "invalid server url for attachment upload".into(),
            })?;
            (sess.environment_id.clone(), sess.handle.clone(), auth)
        };
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let size_bytes = data.len();
        let create_payload = serde_json::json!({
            "type": attachment_type,
            "name": name,
            "mimeType": mime_type,
            "sizeBytes": size_bytes,
        });
        let created = self
            .runtime
            .block_on(handle.call_rpc("attachments.createUploadUrl", create_payload))?;
        let attachment_id = created
            .get("attachmentId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CoreError::Sync {
                message: "attachments.createUploadUrl response missing attachmentId".into(),
            })?
            .to_string();
        let relative_url = created
            .get("relativeUrl")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CoreError::Sync {
                message: "attachments.createUploadUrl response missing relativeUrl".into(),
            })?
            .to_string();
        self.runtime
            .block_on(auth.upload_attachment(&relative_url, &mime_type, data))?;
        let record = serde_json::json!({
            "type": attachment_type,
            "id": attachment_id,
            "name": name,
            "mimeType": mime_type,
            "sizeBytes": size_bytes,
        });
        Ok(record.to_string())
    }

    pub fn get_server_settings_json(&self, environment_id: String) -> Result<String, CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let res = self
            .runtime
            .block_on(handle.call_rpc(methods::SERVER_GET_SETTINGS, serde_json::json!({})))?;
        serde_json::to_string(&res).map_err(|e| CoreError::Internal { message: e.to_string() })
    }

    pub fn update_server_settings_json(
        &self,
        environment_id: String,
        patch_json: String,
    ) -> Result<String, CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let patch: serde_json::Value = serde_json::from_str(&patch_json)
            .map_err(|e| CoreError::InvalidArgument { message: e.to_string() })?;
        zxcz_wire::validate_server_settings_patch(&patch)
            .map_err(|message| CoreError::InvalidArgument { message })?;
        let res = self.runtime.block_on(handle.call_rpc(
            methods::SERVER_UPDATE_SETTINGS,
            serde_json::json!({ "patch": patch }),
        ))?;
        serde_json::to_string(&res).map_err(|e| CoreError::Internal { message: e.to_string() })
    }

    pub fn refresh_server_providers(&self, environment_id: String) -> Result<(), CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let _ = self
            .runtime
            .block_on(handle.call_rpc(methods::SERVER_REFRESH_PROVIDERS, serde_json::json!({})))?;
        Ok(())
    }

    pub fn parse_unified_diff(&self, raw_diff: String) -> FfiParsedDiff {
        FfiParsedDiff::from(zxcz_render::parse_unified_diff(&raw_diff))
    }

    pub fn force_stop_thread(
        &self,
        environment_id: String,
        thread_id: String,
        run_id: Option<String>,
    ) -> Result<FfiForceStopThreadResult, CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let result = self
            .runtime
            .block_on(handle.force_stop_thread(&thread_id, run_id.as_deref()))?;
        Ok(result.into())
    }

    pub fn rename_thread(
        &self,
        environment_id: String,
        thread_id: String,
        title: String,
    ) -> Result<(), CoreError> {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "Thread title cannot be empty".to_string(),
            });
        }
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let cmd = zxcz_wire::thread_rename_command(&thread_id, trimmed);
        let _ = self
            .runtime
            .block_on(handle.call_rpc(methods::DISPATCH_COMMAND, cmd))?;
        Ok(())
    }

    pub fn regenerate_thread_title(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<(), CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let cmd = thread_regenerate_title_command(&thread_id);
        let _ = self
            .runtime
            .block_on(handle.call_rpc(methods::DISPATCH_COMMAND, cmd))?;
        Ok(())
    }

    pub fn interrupt_thread_run(
        &self,
        environment_id: String,
        thread_id: String,
        run_id: String,
    ) -> Result<(), CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let cmd = InterruptRunCommand::new(thread_id, run_id);
        let payload = serde_json::to_value(cmd).map_err(|e| CoreError::Internal {
            message: e.to_string(),
        })?;
        let _ = self
            .runtime
            .block_on(handle.call_rpc(methods::DISPATCH_COMMAND, payload))?;
        Ok(())
    }

    pub fn delete_thread(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<(), CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let cmd = zxcz_wire::thread_delete_command(&thread_id);
        let _ = self
            .runtime
            .block_on(handle.call_rpc(methods::DISPATCH_COMMAND, cmd))?;
        Ok(())
    }

    pub fn prepare_rich_message(
        &self,
        environment_id: String,
        thread_id: String,
        text: String,
    ) -> Result<Arc<PreparedRichMessage>, CoreError> {
        let (origin, handle) = self.bound_handle(&environment_id)?;
        let revision = if text.is_empty() {
            None
        } else {
            let rev = self
                .cache
                .lock()
                .map_err(lock_err)?
                .draft_revision(&environment_id, &thread_id, &text)?
                .ok_or_else(|| CoreError::InvalidArgument {
                    message: "The saved draft changed. Reopen the thread before sending.".into(),
                })?;
            Some(rev)
        };
        let dispatch = RichDraftDispatch {
            environment_id,
            thread_id,
            text,
            revision,
            cache: self.cache.clone(),
        };
        Ok(Arc::new(PreparedRichMessage(SessionTicket {
            origin,
            payload: Mutex::new(Some((handle, dispatch))),
        })))
    }

    /// Dispatches a prepared rich message and clears its saved draft transactionally via
    /// `clear_sent_draft`. Returns `false` after server ACK if the saved draft had to be kept.
    pub fn dispatch_prepared_rich_message(
        &self,
        prepared: Arc<PreparedRichMessage>,
        message_id: String,
        attachments_json: String,
        dispatch_mode: String,
        target_run_id: Option<String>,
    ) -> Result<bool, CoreError> {
        let (handle, send) = self.claim(&prepared.0)?;
        let attachments: Vec<serde_json::Value> = serde_json::from_str(&attachments_json)
            .map_err(|e| CoreError::InvalidArgument { message: e.to_string() })?;
        let mode = match dispatch_mode.as_str() {
            "queue_after_active" => zxcz_wire::DispatchMode::QueueAfterActive,
            "steer_active" => {
                let run_id = target_run_id.ok_or_else(|| CoreError::InvalidArgument {
                    message: "steer_active requires target_run_id".to_string(),
                })?;
                zxcz_wire::DispatchMode::SteerActive { target_run_id: run_id }
            }
            _ => zxcz_wire::DispatchMode::StartImmediately,
        };
        let cmd = zxcz_wire::DispatchMessageCommand::with_details(
            send.thread_id.clone(),
            message_id,
            send.text.clone(),
            attachments,
            mode,
        );
        let payload = serde_json::to_value(cmd)
            .map_err(|e| CoreError::Internal { message: e.to_string() })?;
        let _ = self
            .runtime
            .block_on(handle.call_rpc(methods::DISPATCH_COMMAND, payload))?;
        Ok(send.clear_draft())
    }

    pub fn reserve_stream_id(&self) -> Result<u64, CoreError> {
        let stream_id = self
            .next_stream_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        let mut guard = self.streams.lock().map_err(lock_err)?;
        guard.insert(stream_id, StreamSlot::Pending);
        Ok(stream_id)
    }

    pub fn open_stream_with_id_json(
        &self,
        stream_id: u64,
        environment_id: String,
        method: String,
        payload_json: String,
        callback: Box<dyn StreamEventCallback>,
    ) -> Result<(), CoreError> {
        {
            let guard = self.streams.lock().map_err(lock_err)?;
            match guard.get(&stream_id) {
                Some(StreamSlot::Pending) => {}
                Some(StreamSlot::Cancelled) | None => {
                    drop(guard);
                    if let Ok(mut g) = self.streams.lock() {
                        g.remove(&stream_id);
                    }
                    return Ok(());
                }
                Some(StreamSlot::Active(_)) => {
                    return Err(CoreError::InvalidArgument {
                        message: "Stream ID is already active".to_string(),
                    });
                }
            }
        }
        let (active_env, handle) = match self.active_env_and_handle() {
            Ok(pair) => pair,
            Err(err) => {
                if let Ok(mut g) = self.streams.lock() {
                    g.remove(&stream_id);
                }
                return Err(err);
            }
        };
        if active_env != environment_id {
            if let Ok(mut g) = self.streams.lock() {
                g.remove(&stream_id);
            }
            return Err(CoreError::NotConnected);
        }
        let payload: serde_json::Value = match serde_json::from_str(&payload_json) {
            Ok(v) => v,
            Err(e) => {
                if let Ok(mut g) = self.streams.lock() {
                    g.remove(&stream_id);
                }
                return Err(CoreError::InvalidArgument { message: e.to_string() });
            }
        };
        let mut stream = match self.runtime.block_on(handle.open_stream(&method, payload)) {
            Ok(s) => s,
            Err(err) => {
                if let Ok(mut g) = self.streams.lock() {
                    g.remove(&stream_id);
                }
                return Err(err.into());
            }
        };
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
        let cancelled_during_open = {
            let mut guard = self.streams.lock().map_err(lock_err)?;
            match guard.get(&stream_id) {
                Some(StreamSlot::Pending) => {
                    guard.insert(stream_id, StreamSlot::Active(cancel_tx));
                    false
                }
                _ => {
                    guard.remove(&stream_id);
                    true
                }
            }
        };
        if cancelled_during_open {
            self.runtime.block_on(stream.interrupt());
            return Ok(());
        }
        let streams = Arc::clone(&self.streams);
        self.runtime.spawn(async move {
            let reason = loop {
                tokio::select! {
                    biased;
                    _ = &mut cancel_rx => {
                        stream.interrupt().await;
                        break None;
                    }
                    item = stream.next() => {
                        match item {
                            Some(Ok(raw)) => {
                                callback.on_event_json(raw.get().to_string());
                            }
                            Some(Err(err)) => {
                                break Some(err.to_string());
                            }
                            None => {
                                break None;
                            }
                        }
                    }
                }
            };
            if let Ok(mut guard) = streams.lock() {
                guard.remove(&stream_id);
            }
            callback.on_closed(reason);
        });
        Ok(())
    }

    pub fn open_stream_json(
        &self,
        environment_id: String,
        method: String,
        payload_json: String,
        callback: Box<dyn StreamEventCallback>,
    ) -> Result<u64, CoreError> {
        let stream_id = self.reserve_stream_id()?;
        self.open_stream_with_id_json(stream_id, environment_id, method, payload_json, callback)?;
        Ok(stream_id)
    }

    /// Subscribes a Multi-Pane Monitor slot to a live `orchestration.subscribeThread` stream,
    /// reducing frames through `ThreadStore` and delivering trimmed snapshots via `callback`.
    pub fn subscribe_monitor_thread_with_id(
        &self,
        stream_id: u64,
        environment_id: String,
        thread_id: String,
        max_rows: u32,
        callback: Box<dyn MonitorThreadCallback>,
    ) -> Result<(), CoreError> {
        {
            let guard = self.streams.lock().map_err(lock_err)?;
            match guard.get(&stream_id) {
                Some(StreamSlot::Pending) => {}
                Some(StreamSlot::Cancelled) | None => {
                    drop(guard);
                    if let Ok(mut g) = self.streams.lock() {
                        g.remove(&stream_id);
                    }
                    return Ok(());
                }
                Some(StreamSlot::Active(_)) => {
                    return Err(CoreError::InvalidArgument {
                        message: "Stream ID is already active".to_string(),
                    });
                }
            }
        }
        let (active_env, handle) = match self.active_env_and_handle() {
            Ok(pair) => pair,
            Err(err) => {
                if let Ok(mut g) = self.streams.lock() {
                    g.remove(&stream_id);
                }
                return Err(err);
            }
        };
        if active_env != environment_id {
            if let Ok(mut g) = self.streams.lock() {
                g.remove(&stream_id);
            }
            return Err(CoreError::NotConnected);
        }
        let payload = serde_json::to_value(SubscribeThreadInput {
            thread_id: thread_id.clone(),
            after_sequence: None,
            request_completion_marker: Some(true),
            accept_bounded_snapshot: Some(true),
            accept_deferred_work: Some(true),
            accept_compact_turn_items: Some(true),
            accept_deduped_bodies: Some(true),
        })
        .map_err(|e| {
            if let Ok(mut g) = self.streams.lock() {
                g.remove(&stream_id);
            }
            CoreError::Internal {
                message: e.to_string(),
            }
        })?;
        let mut stream = match self
            .runtime
            .block_on(handle.open_stream(methods::SUBSCRIBE_THREAD, payload))
        {
            Ok(s) => s,
            Err(err) => {
                if let Ok(mut g) = self.streams.lock() {
                    g.remove(&stream_id);
                }
                return Err(err.into());
            }
        };
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
        let cancelled_during_open = {
            let mut guard = self.streams.lock().map_err(lock_err)?;
            match guard.get(&stream_id) {
                Some(StreamSlot::Pending) => {
                    guard.insert(stream_id, StreamSlot::Active(cancel_tx));
                    false
                }
                _ => {
                    guard.remove(&stream_id);
                    true
                }
            }
        };
        if cancelled_during_open {
            self.runtime.block_on(stream.interrupt());
            return Ok(());
        }
        let streams = Arc::clone(&self.streams);
        let row_limit = (max_rows as usize).clamp(8, 120);
        self.runtime.spawn(async move {
            let mut store = ThreadStore::new(&thread_id);
            store.mark_synchronizing();
            let mut dirty = false;
            let mut flush_tick =
                tokio::time::interval(std::time::Duration::from_millis(80));
            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            let emit = |store: &ThreadStore| {
                let mut vm = store.view_model();
                if vm.rows.len() > row_limit {
                    let drop_count = vm.rows.len() - row_limit;
                    vm.rows.drain(..drop_count);
                }
                callback.on_snapshot(vm.into());
            };

            let reason = loop {
                tokio::select! {
                    biased;
                    _ = &mut cancel_rx => {
                        stream.interrupt().await;
                        break None;
                    }
                    _ = flush_tick.tick(), if dirty => {
                        dirty = false;
                        emit(&store);
                    }
                    item = stream.next() => {
                        match item {
                            Some(Ok(raw)) => {
                                match ThreadStreamItem::from_raw(raw) {
                                    Ok(stream_item) => {
                                        let is_snapshot = matches!(
                                            stream_item,
                                            ThreadStreamItem::Snapshot { .. } | ThreadStreamItem::Synchronized
                                        );
                                        match store.apply_stream_item(stream_item) {
                                            Ok(outcome) => {
                                                if outcome.became_live || (is_snapshot && outcome.changed) {
                                                    dirty = false;
                                                    emit(&store);
                                                } else if outcome.changed {
                                                    dirty = true;
                                                }
                                            }
                                            Err(err) => {
                                                break Some(format!("thread stream decode error: {err}"));
                                            }
                                        }
                                    }
                                    Err(err) => {
                                        break Some(format!("thread stream envelope error: {err}"));
                                    }
                                }
                            }
                            Some(Err(err)) => {
                                break Some(err.to_string());
                            }
                            None => {
                                if dirty {
                                    emit(&store);
                                }
                                break None;
                            }
                        }
                    }
                }
            };
            if let Ok(mut guard) = streams.lock() {
                guard.remove(&stream_id);
            }
            callback.on_closed(reason);
        });
        Ok(())
    }

    pub fn close_stream(&self, stream_id: u64) {
        if let Ok(mut guard) = self.streams.lock() {
            match guard.get(&stream_id) {
                Some(StreamSlot::Pending) => {
                    guard.insert(stream_id, StreamSlot::Cancelled);
                }
                Some(StreamSlot::Active(_)) => {
                    if let Some(StreamSlot::Active(cancel_tx)) = guard.remove(&stream_id) {
                        let _ = cancel_tx.send(());
                    }
                }
                Some(StreamSlot::Cancelled) | None => {}
            }
        }
    }

    pub fn prepare_proposal_read(
        &self,
        environment_id: String,
        project_id: String,
        disposition: Option<String>,
    ) -> Result<Arc<PreparedProposalRead>, CoreError> {
        let payload =
            optimization_proposals_list_payload(&project_id, disposition.as_deref(), Some(50));
        Ok(Arc::new(PreparedProposalRead(self.bind(&environment_id, payload)?)))
    }

    pub fn list_optimization_proposals(
        &self,
        read: Arc<PreparedProposalRead>,
    ) -> Result<Vec<FfiOptimizationProposal>, CoreError> {
        let (handle, payload) = self.claim(&read.0)?;
        let res = self
            .runtime
            .block_on(handle.call_rpc(methods::OPTIMIZATION_PROPOSALS_LIST, payload))?;
        let proposals = res
            .get("proposals")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| {
                        Some(FfiOptimizationProposal {
                            id: p.get("id")?.as_str()?.to_string(),
                            project_id: p.get("projectId")?.as_str()?.to_string(),
                            title: p.get("title")?.as_str()?.to_string(),
                            disposition: p
                                .get("disposition")
                                .and_then(Value::as_str)
                                .unwrap_or("new")
                                .to_string(),
                            priority: p
                                .get("priority")
                                .and_then(Value::as_u64)
                                .and_then(|v| u32::try_from(v).ok()),
                            revision: p.get("revision").and_then(Value::as_u64).unwrap_or(1),
                            updated_at: p
                                .get("updatedAt")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            latest_source_kind: p
                                .get("latestSourceKind")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(proposals)
    }

    pub fn prepare_proposal_triage(
        &self,
        environment_id: String,
        project_id: String,
        proposal_id: String,
        expected_revision: u64,
        disposition: String,
    ) -> Result<Arc<PreparedThreadAction>, CoreError> {
        let payload = optimization_proposals_triage_payload(
            &project_id,
            &proposal_id,
            expected_revision,
            &disposition,
        );
        let bound = self.bind(&environment_id, (methods::OPTIMIZATION_PROPOSALS_TRIAGE, payload))?;
        Ok(Arc::new(PreparedThreadAction(bound)))
    }
}

impl ZxczClientCore {
    fn with_cache(cache: CacheStore) -> Result<Arc<Self>, CoreError> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| CoreError::Internal {
                message: e.to_string(),
            })?;
        Ok(Arc::new(Self {
            runtime,
            cache: Arc::new(Mutex::new(cache)),
            render_cache: Mutex::new(RenderCache::default()),
            session: Mutex::new(None),
            streams: Arc::new(Mutex::new(std::collections::HashMap::new())),
            next_stream_id: std::sync::atomic::AtomicU64::new(0),
        }))
    }

    fn active_handle(&self) -> Result<SupervisorHandle, CoreError> {
        self.session
            .lock()
            .map_err(lock_err)?
            .as_ref()
            .map(|s| s.handle.clone())
            .ok_or(CoreError::NotConnected)
    }

    pub(crate) fn call_typed_rpc<I: zxcz_wire::serde::Serialize, O: zxcz_wire::serde::de::DeserializeOwned>(
        &self,
        environment_id: &str,
        method: &str,
        input: &I,
    ) -> Result<O, CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Err(CoreError::NotConnected);
        }
        let payload = serde_json::to_value(input).map_err(|e| CoreError::InvalidArgument {
            message: e.to_string(),
        })?;
        let res = self.runtime.block_on(handle.call_rpc(method, payload))?;
        serde_json::from_value(res).map_err(|e| CoreError::Sync {
            message: format!("invalid {method} response: {e}"),
        })
    }

    fn active_env_and_handle(&self) -> Result<(String, SupervisorHandle), CoreError> {
        self.session
            .lock()
            .map_err(lock_err)?
            .as_ref()
            .map(|s| (s.environment_id.clone(), s.handle.clone()))
            .ok_or(CoreError::NotConnected)
    }

    fn prepare_thread_open_for_pane(
        &self,
        environment_id: String,
        thread_id: Option<String>,
        secondary: bool,
    ) -> Result<Arc<PreparedThreadOpen>, CoreError> {
        let (origin, handle) = self.bound_handle(&environment_id)?;
        let visit = if secondary { handle.reserve_secondary_visit() } else { handle.reserve_thread_visit() };
        let target = SessionTicket {
            origin,
            payload: Mutex::new(Some((handle, (environment_id, thread_id)))),
        };
        Ok(Arc::new(PreparedThreadOpen { target, visit }))
    }

    fn bound_handle(&self, environment_id: &str) -> Result<(Arc<()>, SupervisorHandle), CoreError> {
        let guard = self.session.lock().map_err(lock_err)?;
        let session = guard.as_ref()
            .filter(|s| s.environment_id == environment_id)
            .ok_or(CoreError::NotConnected)?;
        Ok((Arc::clone(&session.instance), session.handle.clone()))
    }

    fn bind<T>(&self, environment_id: &str, payload: T) -> Result<BoundOperation<T>, CoreError> {
        let (origin, handle) = self.bound_handle(environment_id)?;
        Ok(SessionTicket { origin, payload: Mutex::new(Some((handle, payload))) })
    }

    fn claim<T>(&self, operation: &BoundOperation<T>) -> Result<(SupervisorHandle, T), CoreError> {
        let current = self.session.lock().map_err(lock_err)?;
        operation.take(current.as_ref().map(|s| &s.instance))
    }

    fn prepare_thread_action(
        &self,
        environment_id: &str,
        payload: Value,
    ) -> Result<Arc<PreparedThreadAction>, CoreError> {
        let bound = self.bind(environment_id, (methods::DISPATCH_COMMAND, payload))?;
        Ok(Arc::new(PreparedThreadAction(bound)))
    }

    fn execute_write(&self, operation: &BoundOperation<RpcWrite>) -> Result<Value, CoreError> {
        let (handle, (method, payload)) = self.claim(operation)?;
        self.runtime.block_on(async {
            if !matches!(handle.connection_state().await, ConnectionState::Live { .. }) {
                return Err(CoreError::NotConnected);
            }
            Ok(handle.call_rpc(method, payload).await?)
        })
    }


}

/// Event sequence the command committed at; a live thread at or past it reflects the command.
fn receipt_sequence(receipt: &Value) -> Option<u64> {
    receipt.get("sequence").and_then(Value::as_u64)
}

const MAX_PENDING_THREAD_SNAPSHOTS: usize = 64;

#[derive(Default)]
struct PendingCacheWrites {
    shell: Option<(zxcz_wire::ShellSnapshot, String)>,
    threads: std::collections::HashMap<String, (u64, CachedThreadSeed)>,
    next_order: u64,
    closed: bool,
}

enum CacheWriteItem {
    Shell(zxcz_wire::ShellSnapshot, String),
    Thread(String, CachedThreadSeed),
}

struct CacheWriteQueue {
    pending: Mutex<PendingCacheWrites>,
    notify: tokio::sync::Notify,
}

impl CacheWriteQueue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            pending: Mutex::new(PendingCacheWrites::default()),
            notify: tokio::sync::Notify::new(),
        })
    }

    fn enqueue_shell(&self, snapshot: zxcz_wire::ShellSnapshot, server_version: String) {
        if let Ok(mut pending) = self.pending.lock()
            && !pending.closed
        {
            pending.shell = Some((snapshot, server_version));
            drop(pending);
            self.notify.notify_one();
        }
    }

    fn enqueue_thread(&self, thread_id: String, seed: CachedThreadSeed) {
        if let Ok(mut pending) = self.pending.lock()
            && !pending.closed
        {
            if !pending.threads.contains_key(&thread_id)
                && pending.threads.len() >= MAX_PENDING_THREAD_SNAPSHOTS
            {
                if let Some(oldest_id) = pending
                    .threads
                    .iter()
                    .min_by_key(|(_, (order, _))| *order)
                    .map(|(id, _)| id.clone())
                {
                    pending.threads.remove(&oldest_id);
                }
            }
            pending.next_order = pending.next_order.wrapping_add(1);
            let order = pending.next_order;
            pending.threads.insert(thread_id, (order, seed));
            drop(pending);
            self.notify.notify_one();
        }
    }

    fn close(&self) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.closed = true;
            drop(pending);
            self.notify.notify_one();
        }
    }

    fn take_next(&self) -> (Option<CacheWriteItem>, bool) {
        let Ok(mut pending) = self.pending.lock() else {
            return (None, true);
        };
        if let Some((snap, version)) = pending.shell.take() {
            return (Some(CacheWriteItem::Shell(snap, version)), pending.closed);
        }
        // Pop the oldest pending thread snapshot one at a time so recency order in SQLite
        // matches enqueue order and at most one snapshot is held outside the bounded queue.
        if let Some(oldest_id) = pending
            .threads
            .iter()
            .min_by_key(|(_, (order, _))| *order)
            .map(|(id, _)| id.clone())
        {
            let closed = pending.closed;
            if let Some((_, seed)) = pending.threads.remove(&oldest_id) {
                return (Some(CacheWriteItem::Thread(oldest_id, seed)), closed);
            }
        }
        (None, pending.closed)
    }
}

fn spawn_cache_writer(
    runtime: &tokio::runtime::Handle,
    cache: Arc<Mutex<CacheStore>>,
    environment_id: String,
    queue: Arc<CacheWriteQueue>,
    shutdown: tokio::sync::watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    spawn_cache_writer_with(
        runtime,
        cache,
        environment_id,
        queue,
        shutdown,
        |snap| serde_json::to_string(snap),
        |projection| serde_json::to_string(projection),
    )
}

fn spawn_cache_writer_with<FS, FT>(
    runtime: &tokio::runtime::Handle,
    cache: Arc<Mutex<CacheStore>>,
    environment_id: String,
    queue: Arc<CacheWriteQueue>,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
    serialize_shell: FS,
    serialize_thread: FT,
) -> tokio::task::JoinHandle<()>
where
    FS: Fn(&zxcz_wire::ShellSnapshot) -> Result<String, serde_json::Error> + Send + Sync + 'static,
    FT: Fn(&zxcz_wire::ThreadProjection) -> Result<String, serde_json::Error> + Send + Sync + 'static,
{
    let serialize_shell = Arc::new(serialize_shell);
    let serialize_thread = Arc::new(serialize_thread);
    runtime.spawn(async move {
        loop {
            let (next_item, closed) = queue.take_next();
            let Some(item) = next_item else {
                if closed || *shutdown.borrow() {
                    break;
                }
                tokio::select! {
                    biased;
                    _ = shutdown.wait_for(|done| *done) => break,
                    _ = queue.notify.notified() => continue,
                }
            };
            if *shutdown.borrow() {
                break;
            }
            let cache = Arc::clone(&cache);
            let env = environment_id.clone();
            let check_shutdown = shutdown.clone();
            let serialize_shell = Arc::clone(&serialize_shell);
            let serialize_thread = Arc::clone(&serialize_thread);
            let _ = tokio::task::spawn_blocking(move || {
                // Serialize snapshot JSON outside the cache mutex so save_draft/load_draft
                // never contend with transcript or sidebar serialization.
                match item {
                    CacheWriteItem::Shell(snap, server_version) => {
                        if !*check_shutdown.borrow()
                            && let Ok(payload_json) = serialize_shell(&snap)
                            && !*check_shutdown.borrow()
                            && let Ok(mut guard) = cache.lock()
                            && !*check_shutdown.borrow()
                        {
                            let _ = guard.save_shell_json(
                                &env,
                                snap.snapshot_sequence,
                                &server_version,
                                None,
                                &payload_json,
                            );
                        }
                    }
                    CacheWriteItem::Thread(thread_id, seed) => {
                        if !*check_shutdown.borrow()
                            && let Ok(payload_json) = serialize_thread(&seed.projection)
                            && !*check_shutdown.borrow()
                            && let Ok(mut guard) = cache.lock()
                            && !*check_shutdown.borrow()
                        {
                            let _ = guard.save_thread_json(
                                &env,
                                &thread_id,
                                seed.sequence,
                                &payload_json,
                                seed.has_more_history,
                                seed.history_cursor.as_deref(),
                                seed.latest_local_turn_ordinal,
                            );
                        }
                    }
                }
            })
            .await;
        }
    })
}

fn spawn_observer_delivery(
    runtime: &tokio::runtime::Handle,
    cache: Arc<Mutex<CacheStore>>,
    environment_id: String,
    mut ev_rx: tokio::sync::mpsc::Receiver<SupervisorEvent>,
    shutdown: tokio::sync::watch::Receiver<bool>,
    observer: Arc<dyn ClientObserver>,
) -> Result<(std::thread::JoinHandle<()>, tokio::task::JoinHandle<()>), CoreError> {
    let persist_queue = CacheWriteQueue::new();
    let writer_task = spawn_cache_writer(
        runtime,
        cache,
        environment_id.clone(),
        Arc::clone(&persist_queue),
        shutdown.clone(),
    );

    // Deliver observer callbacks on a dedicated OS thread (NOT a Tokio worker thread)
    // so Swift can safely call back into ZxczClientCore from inside any observer callback
    // without triggering `block_on` re-entrancy panics or starving network I/O workers.
    let queue_for_observer = Arc::clone(&persist_queue);
    let observer_thread = std::thread::Builder::new()
        .name("t3-observer".to_string())
        .spawn(move || {
            let can_persist = || !*shutdown.borrow();
            let mut last_server_version = String::new();
            while let Some(ev) = ev_rx.blocking_recv() {
                match ev {
                    SupervisorEvent::ConnectionChanged(state) => {
                        if let ConnectionState::Live {
                            ref server_version, ..
                        } = state
                        {
                            last_server_version = server_version.clone();
                        }
                        observer.on_connection_changed(state.into());
                    }
                    SupervisorEvent::TokenRenewed {
                        access_token,
                        expires_at_epoch_secs,
                    } => {
                        observer.on_token_renewed(
                            environment_id.clone(),
                            access_token,
                            expires_at_epoch_secs,
                        );
                    }
                    SupervisorEvent::ShellUpdated { view, snapshot } => {
                        if let Some(snap) = snapshot
                            && can_persist()
                        {
                            queue_for_observer.enqueue_shell(snap, last_server_version.clone());
                        }
                        observer.on_sidebar_updated(view.into());
                    }
                    SupervisorEvent::ThreadUpdated {
                        thread_id,
                        view,
                        persist,
                    } => {
                        if let Some(seed) = persist
                            && can_persist()
                        {
                            queue_for_observer.enqueue_thread(thread_id, seed);
                        }
                        observer.on_thread_updated(view.into());
                    }
                    SupervisorEvent::ThreadDelta {
                        thread_id,
                        delta,
                        persist,
                    } => {
                        if let Some(seed) = persist
                            && can_persist()
                        {
                            queue_for_observer.enqueue_thread(thread_id, seed);
                        }
                        if !delta.is_empty() {
                            observer.on_thread_delta(delta.into());
                        }
                    }
                    SupervisorEvent::ConfigUpdated {
                        providers,
                        quota_accounts,
                    } => {
                        observer.on_config_updated(
                            providers.into_iter().map(Into::into).collect(),
                            quota_accounts.into_iter().map(Into::into).collect(),
                        );
                    }
                    SupervisorEvent::KeybindingsUpdated(rules) => {
                        observer.on_keybindings_updated(rules.into_iter().map(Into::into).collect());
                    }
                    SupervisorEvent::SessionPermissionsUpdated(permissions) => {
                        observer.on_session_permissions_updated(permissions);
                    }
                    SupervisorEvent::TelemetryUpdated(telemetry) => {
                        observer.on_telemetry_updated(telemetry.into());
                    }
                    SupervisorEvent::AttentionEvents(events) => {
                        if !events.is_empty() {
                            observer.on_attention_events(events.into_iter().map(Into::into).collect());
                        }
                    }
                }
            }
            queue_for_observer.close();
        })
        .map_err(|e| {
            persist_queue.close();
            CoreError::Internal {
                message: format!("failed to spawn observer thread: {e}"),
            }
        })?;
    Ok((observer_thread, writer_task))
}

fn build_cf_access(
    url: &str,
    id: Option<String>,
    secret: Option<String>,
) -> Result<Option<CloudflareAccessToken>, CoreError> {
    match (id, secret) {
        (Some(id), Some(secret)) => Ok(Some(CloudflareAccessToken::new(url, id, secret)?)),
        (None, None) => Ok(None),
        _ => Err(CoreError::InvalidArgument {
            message: "both cf_client_id and cf_client_secret must be provided together".to_string(),
        }),
    }
}

fn lock_err<E: std::fmt::Display>(err: E) -> CoreError {
    CoreError::Internal {
        message: format!("mutex poisoned: {err}"),
    }
}

fn now_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod pairing_tests;
#[cfg(test)]
mod scope_tests;

fn validate_user_input_answers(
    answers: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<(), CoreError> {
    for (question_id, value) in answers {
        if question_id.trim().is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "Question ID cannot be empty.".to_string(),
            });
        }
        let valid = match value {
            serde_json::Value::String(_) => true,
            serde_json::Value::Array(items) => items.iter().all(serde_json::Value::is_string),
            _ => false,
        };
        if !valid {
            return Err(CoreError::InvalidArgument {
                message: format!(
                    "Answer for question '{question_id}' must be a string or an array of strings."
                ),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consumed_submissions_cannot_dispatch_again_and_retries_get_fresh_ids() {
        let core = ZxczClientCore::new_in_memory().unwrap();
        let consumed = Arc::new(PreparedMessage(Mutex::new(None)));
        assert!(matches!(core.send_prepared_message(consumed), Err(CoreError::InvalidArgument { .. })));
        let first = DispatchMessageCommand::with_mode("t", "same", DispatchMode::StartImmediately);
        let retry = DispatchMessageCommand::with_mode("t", "same", DispatchMode::StartImmediately);
        assert_ne!(first.command_id, retry.command_id);
        assert_ne!(first.message_id, retry.message_id);
    }

    #[test]
    fn draft_ack_preserves_newer_writes_and_same_text_aba() {
        let mut cache = CacheStore::open_in_memory().unwrap();
        let (env, thread) = ("server-a", "thread");
        cache.save_draft(env, thread, "same").unwrap();
        let guard = cache.draft_revision(env, thread, "same").unwrap().unwrap();
        cache.save_draft(env, thread, "").unwrap();
        cache.save_draft(env, thread, "same").unwrap();
        assert!(!cache.clear_sent_draft(env, thread, "same", guard).unwrap());
        assert_eq!(cache.load_draft(env, thread).unwrap().unwrap().text, "same");
        assert!(cache.draft_revision(env, thread, "no match").unwrap().is_none());

        let current = cache.draft_revision(env, thread, "same").unwrap().unwrap();
        cache.save_draft(env, thread, "same").unwrap(); // Duplicate save, not a new edit.
        cache.save_draft("server-b", thread, "other environment").unwrap();
        cache.save_draft(env, "other-thread", "other thread").unwrap();
        assert!(cache.clear_sent_draft(env, thread, "same", current).unwrap());
        assert!(cache.load_draft(env, thread).unwrap().is_none());
        assert!(cache.load_draft("server-b", thread).unwrap().is_some());
        assert!(cache.load_draft(env, "other-thread").unwrap().is_some());
    }

    #[test]
    fn draft_ack_respects_another_connection_replacing_identical_text() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("draft.sqlite");
        let mut sender = CacheStore::open(&path).unwrap();
        let mut other = CacheStore::open(&path).unwrap();
        sender.save_draft("e", "t", "original").unwrap();
        let guard = sender.draft_revision("e", "t", "original").unwrap().unwrap();
        other.save_draft("e", "t", "replacement").unwrap();
        other.save_draft("e", "t", "original").unwrap();
        assert!(!sender.clear_sent_draft("e", "t", "original", guard).unwrap());
        assert_eq!(other.load_draft("e", "t").unwrap().unwrap().text, "original");
    }

    #[test]
    fn in_memory_core_manages_drafts_and_rejects_partial_cf_credentials() {
        let core = ZxczClientCore::new_in_memory().unwrap();
        core.save_draft("env-1".into(), "t1".into(), "hello".into())
            .unwrap();
        assert_eq!(
            core.load_draft("env-1".into(), "t1".into()).unwrap(),
            Some("hello".to_string())
        );

        let err = core
            .inspect_server(
                "https://code.example.com".into(),
                Some("only-id".into()),
                None,
            )
            .unwrap_err();
        assert!(matches!(err, CoreError::InvalidArgument { .. }));
    }

    #[test]
    fn disconnect_releases_the_session_before_a_busy_callback_finishes() {
        use std::sync::mpsc;
        use std::time::Duration;

        struct Paused(Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>);
        impl ClientObserver for Paused {
            fn on_connection_changed(&self, _: FfiConnectionState) {
                if let Some((entered, resume)) = self.0.lock().unwrap().take() {
                    entered.send(()).unwrap();
                    resume.recv().unwrap();
                }
            }
            fn on_token_renewed(&self, _: String, _: String, _: Option<i64>) {}
            fn on_sidebar_updated(&self, _: FfiSidebarViewModel) {}
            fn on_thread_updated(&self, _: FfiThreadDetailViewModel) {}
            fn on_thread_delta(&self, _: FfiThreadDelta) {}
            fn on_config_updated(&self, _: Vec<FfiProviderEntry>, _: Vec<FfiQuotaAccount>) {}
            fn on_keybindings_updated(&self, _: Vec<FfiResolvedKeybinding>) {}
            fn on_session_permissions_updated(&self, _: Vec<String>) {}
            fn on_telemetry_updated(&self, _: FfiHostTelemetry) {}
            fn on_attention_events(&self, _: Vec<FfiAttentionEvent>) {}
        }

        let core = ZxczClientCore::new_in_memory().unwrap();
        let (entered, callback) = mpsc::channel();
        let (resume, wait) = mpsc::channel();
        core.connect(
            "local".into(), "invalid URL".into(), "unused".into(),
            None, None, None, None, Box::new(Paused(Mutex::new(Some((entered, wait))))),
        ).unwrap();
        callback.recv().unwrap();
        let signal = core.active_handle().unwrap().shutdown_signal();
        let (done, returned) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                core.disconnect();
                done.send(()).unwrap();
            });
            // A failure ceiling only. Success is signalled before the observer is released.
            let detached = returned.recv_timeout(Duration::from_secs(5));
            resume.send(()).unwrap();
            detached.expect("disconnect waited for the observer");
        });
        assert!(*signal.borrow());
        assert!(matches!(core.active_handle(), Err(CoreError::NotConnected)));
    }

    #[test]
    fn reentrant_observer_callback_does_not_panic_or_deadlock() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Duration;

        struct ReentrantObserver {
            core: Arc<ZxczClientCore>,
            called: Arc<AtomicBool>,
        }

        impl ClientObserver for ReentrantObserver {
            fn on_connection_changed(&self, _state: FfiConnectionState) {
                if !self.called.swap(true, Ordering::SeqCst) {
                    // Must not panic (`block_on` inside runtime) or self-join deadlock!
                    self.core
                        .save_draft("env-1".into(), "t-re".into(), "from-observer".into())
                        .unwrap();
                    self.core.disconnect();
                }
            }
            fn on_token_renewed(&self, _: String, _: String, _: Option<i64>) {}
            fn on_sidebar_updated(&self, _: FfiSidebarViewModel) {}
            fn on_thread_updated(&self, _: FfiThreadDetailViewModel) {}
            fn on_thread_delta(&self, _: FfiThreadDelta) {}
            fn on_config_updated(&self, _: Vec<FfiProviderEntry>, _: Vec<FfiQuotaAccount>) {}
            fn on_keybindings_updated(&self, _: Vec<FfiResolvedKeybinding>) {}
            fn on_session_permissions_updated(&self, _: Vec<String>) {}
            fn on_telemetry_updated(&self, _: FfiHostTelemetry) {}
            fn on_attention_events(&self, _: Vec<FfiAttentionEvent>) {}
        }

        let core = ZxczClientCore::new_in_memory().unwrap();
        let called = Arc::new(AtomicBool::new(false));
        let obs = ReentrantObserver {
            core: Arc::clone(&core),
            called: Arc::clone(&called),
        };
        core.connect(
            "env-1".into(),
            "http://127.0.0.1:1".into(),
            "tok".into(),
            None,
            None,
            None,
            None,
            Box::new(obs),
        )
        .unwrap();

        for _ in 0..50 {
            if called.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(called.load(Ordering::SeqCst));
        assert_eq!(
            core.load_draft("env-1".into(), "t-re".into()).unwrap(),
            Some("from-observer".to_string())
        );
        core.disconnect();
    }

    #[test]
    fn user_input_answer_validation_accepts_typed_question_ids_and_rejects_bad_values() {
        let mut valid = std::collections::BTreeMap::new();
        valid.insert("region".to_string(), serde_json::json!("us-east-1"));
        valid.insert("features".to_string(), serde_json::json!(["a", "b"]));
        valid.insert("optional_multi".to_string(), serde_json::json!([]));
        assert!(validate_user_input_answers(&valid).is_ok());

        let empty = std::collections::BTreeMap::new();
        assert!(validate_user_input_answers(&empty).is_ok());

        let mut blank_id = std::collections::BTreeMap::new();
        blank_id.insert("   ".to_string(), serde_json::json!("ok"));
        assert!(matches!(
            validate_user_input_answers(&blank_id),
            Err(CoreError::InvalidArgument { .. })
        ));

        let mut numeric = std::collections::BTreeMap::new();
        numeric.insert("region".to_string(), serde_json::json!(42));
        assert!(matches!(
            validate_user_input_answers(&numeric),
            Err(CoreError::InvalidArgument { .. })
        ));

        let mut mixed_array = std::collections::BTreeMap::new();
        mixed_array.insert("features".to_string(), serde_json::json!(["a", 1]));
        assert!(matches!(
            validate_user_input_answers(&mixed_array),
            Err(CoreError::InvalidArgument { .. })
        ));
    }

    #[test]
    fn disconnect_cancels_active_stream_handles() {
        let core = ZxczClientCore::new_in_memory().unwrap();
        let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();
        core.streams.lock().unwrap().insert(99, StreamSlot::Active(tx));
        core.disconnect();
        assert!(core.streams.lock().unwrap().is_empty());
        assert!(rx.try_recv().is_ok());
    }

    fn test_shell_snapshot(seq: u64) -> zxcz_wire::ShellSnapshot {
        zxcz_wire::ShellSnapshot {
            schema_version: 1, snapshot_sequence: seq, projects: vec![],
            threads: vec![], archived_threads: vec![], older_settled: None,
        }
    }

    fn test_thread_seed(id: &str, seq: u64) -> CachedThreadSeed {
        CachedThreadSeed {
            sequence: seq,
            projection: serde_json::from_value(serde_json::json!({
                "thread": { "id": id, "seq": seq },
                "updatedAt": "2026-12-17T00:00:00Z"
            })).unwrap(),
            has_more_history: false, history_cursor: None, latest_local_turn_ordinal: Some(seq as i64),
        }
    }

    #[test]
    fn observer_delivers_updates_without_waiting_for_cache_writes() {
        use std::sync::mpsc;
        use std::time::Duration;

        struct RecordingObserver(mpsc::Sender<u64>, mpsc::Sender<u64>);
        impl ClientObserver for RecordingObserver {
            fn on_connection_changed(&self, _: FfiConnectionState) {}
            fn on_token_renewed(&self, _: String, _: String, _: Option<i64>) {}
            fn on_sidebar_updated(&self, view: FfiSidebarViewModel) { let _ = self.0.send(view.generation); }
            fn on_thread_updated(&self, view: FfiThreadDetailViewModel) { let _ = self.1.send(view.visit_id); }
            fn on_thread_delta(&self, _: FfiThreadDelta) {}
            fn on_config_updated(&self, _: Vec<FfiProviderEntry>, _: Vec<FfiQuotaAccount>) {}
            fn on_keybindings_updated(&self, _: Vec<FfiResolvedKeybinding>) {}
            fn on_session_permissions_updated(&self, _: Vec<String>) {}
            fn on_telemetry_updated(&self, _: FfiHostTelemetry) {}
            fn on_attention_events(&self, _: Vec<FfiAttentionEvent>) {}
        }

        let core = ZxczClientCore::new_in_memory().unwrap();
        let (ev_tx, ev_rx) = tokio::sync::mpsc::channel(16);
        let (_shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let (sidebar_tx, sidebar_rx) = mpsc::channel();
        let (thread_tx, thread_rx) = mpsc::channel();
        let observer: Arc<dyn ClientObserver> = Arc::new(RecordingObserver(sidebar_tx, thread_tx));
        let (observer_thread, writer_task) = spawn_observer_delivery(
            core.runtime.handle(), Arc::clone(&core.cache), "env-1".into(), ev_rx, shutdown_rx, observer,
        ).unwrap();

        // Hold the cache mutex to prove delivery does not wait for SQLite writes.
        let cache_guard = core.cache.lock().unwrap();
        let sidebar_view = SidebarViewModel {
            status: SyncStatus::Live, snapshot_sequence: Some(7), generation: 42,
            projects: vec![], threads: vec![],
            hud: HudSummary { active_run_count: 0, pending_approval_count: 0, pending_input_count: 0, unread_thread_count: 0 },
        };
        let thread_view = ThreadDetailViewModel {
            visit_id: 99, thread_id: "t-1".into(), title: "T1".into(), status: SyncStatus::Live,
            sequence: Some(11), active_run_id: None, active_run_status: None,
            provider_instance_id: None, model_label: None, model_selection: None,
            runtime_mode: None, interaction_mode: None, branch: None, worktree_path: None,
            latest_run_output_chars: 0, telemetry: zxcz_sync::TurnTelemetry::default(),
            rows: vec![], pending_requests: vec![], subagents: vec![], queued_runs: vec![],
            remote_stop_status: None, parent_thread_id: None, relationship_to_parent: None,
            provider_error: None,
            has_more_history: false, history_cursor: None,
        };
        ev_tx.blocking_send(SupervisorEvent::ConnectionChanged(ConnectionState::Live {
            environment_id: "env-1".into(), server_version: "1.2.3".into(),
        })).unwrap();
        ev_tx.blocking_send(SupervisorEvent::ShellUpdated {
            view: sidebar_view, snapshot: Some(test_shell_snapshot(7)),
        }).unwrap();
        ev_tx.blocking_send(SupervisorEvent::ThreadUpdated {
            thread_id: "t-1".into(), view: thread_view, persist: Some(test_thread_seed("t-1", 11)),
        }).unwrap();

        let delivered_sidebar = sidebar_rx.recv_timeout(Duration::from_millis(500));
        let delivered_thread = thread_rx.recv_timeout(Duration::from_millis(500));
        drop(cache_guard);
        drop(ev_tx);
        observer_thread.join().unwrap();
        core.runtime.block_on(writer_task).unwrap();

        assert_eq!(delivered_sidebar.expect("sidebar update was blocked by cache write"), 42);
        assert_eq!(delivered_thread.expect("thread update was blocked by cache write"), 99);
        let mut cache = core.cache.lock().unwrap();
        let saved_shell = cache.load_shell("env-1").unwrap().expect("shell persisted");
        assert_eq!((saved_shell.snapshot.snapshot_sequence, saved_shell.server_version.as_str()), (7, "1.2.3"));
        let saved_thread = cache.load_thread("env-1", "t-1").unwrap().expect("thread persisted");
        assert_eq!((saved_thread.snapshot_sequence, saved_thread.latest_local_turn_ordinal), (11, Some(11)));
    }

    #[test]
    fn cache_writer_coalesces_pending_writes_and_stops_on_shutdown() {
        let core = ZxczClientCore::new_in_memory().unwrap();
        let queue = CacheWriteQueue::new();
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

        let cache_guard = core.cache.lock().unwrap();
        let writer_task = spawn_cache_writer(
            core.runtime.handle(), Arc::clone(&core.cache), "env-c".into(), Arc::clone(&queue), shutdown_rx,
        );
        // Queue older then newer snapshots while SQLite is busy; newer must win.
        queue.enqueue_shell(test_shell_snapshot(1), "1.0.0".into());
        queue.enqueue_shell(test_shell_snapshot(2), "2.0.0".into());
        queue.enqueue_thread("t-c".into(), test_thread_seed("t-c", 10));
        queue.enqueue_thread("t-c".into(), test_thread_seed("t-c", 20));
        queue.close();
        drop(cache_guard);
        core.runtime.block_on(writer_task).unwrap();

        let mut cache = core.cache.lock().unwrap();
        let shell = cache.load_shell("env-c").unwrap().unwrap();
        assert_eq!((shell.snapshot.snapshot_sequence, shell.server_version.as_str()), (2, "2.0.0"));
        assert_eq!(cache.load_thread("env-c", "t-c").unwrap().unwrap().snapshot_sequence, 20);
        drop(cache);

        // Shutdown must prevent persisting queued writes and terminate the writer promptly.
        let queue2 = CacheWriteQueue::new();
        let cache_guard2 = core.cache.lock().unwrap();
        let writer_task2 = spawn_cache_writer(
            core.runtime.handle(), Arc::clone(&core.cache), "env-stopped".into(), Arc::clone(&queue2), shutdown_tx.subscribe(),
        );
        queue2.enqueue_shell(test_shell_snapshot(99), "9.9.9".into());
        shutdown_tx.send_replace(true);
        drop(cache_guard2);
        core.runtime.block_on(writer_task2).unwrap();
        assert!(core.cache.lock().unwrap().load_shell("env-stopped").unwrap().is_none());
    }

    #[test]
    fn transcript_row_content_digest_is_nonzero_and_tracks_visual_fields() {
        let base = TranscriptRow {
            position: 1,
            item_id: "item-1".to_string(),
            item_type: "command_execution".to_string(),
            ordinal: 1,
            run_id: Some("run-1".to_string()),
            status: Some("completed".to_string()),
            streaming: false,
            title: Some("cargo test".to_string()),
            text: Some("cargo test --workspace".to_string()),
            detail: Some("test result: ok".to_string()),
            created_at: Some("2026-12-17T00:00:00Z".to_string()),
            updated_at: Some("2026-12-17T00:00:01Z".to_string()),
        };
        let ffi_base = FfiTranscriptRow::from(base.clone());
        assert_ne!(ffi_base.content_digest, 0);

        let mut same_visual = base.clone();
        same_visual.position = 9;
        same_visual.updated_at = Some("2026-12-17T01:00:00Z".to_string());
        assert_eq!(FfiTranscriptRow::from(same_visual).content_digest, ffi_base.content_digest);

        let mut streaming_changed = base.clone();
        streaming_changed.streaming = true;
        assert_ne!(FfiTranscriptRow::from(streaming_changed).content_digest, ffi_base.content_digest);

        let mut detail_changed = base.clone();
        detail_changed.detail = Some("test result: FAILED".to_string());
        assert_ne!(FfiTranscriptRow::from(detail_changed).content_digest, ffi_base.content_digest);

        // Distinguish boundary split ("ab", None) vs ("a", Some("b")).
        let d1 = transcript_row_content_digest("assistant_message", None, false, None, Some("ab"), None);
        let d2 = transcript_row_content_digest("assistant_message", None, false, None, Some("a"), Some("b"));
        assert_ne!(d1, d2);
    }

    #[test]
    fn thread_delta_delivers_ffi_delta_without_resending_full_snapshot() {
        use std::sync::mpsc;
        use std::time::Duration;

        struct Recording {
            snapshots: Mutex<Vec<FfiThreadDetailViewModel>>,
            deltas: Mutex<Vec<FfiThreadDelta>>,
            delta_tx: mpsc::Sender<()>,
        }
        impl ClientObserver for Recording {
            fn on_connection_changed(&self, _: FfiConnectionState) {}
            fn on_token_renewed(&self, _: String, _: String, _: Option<i64>) {}
            fn on_sidebar_updated(&self, _: FfiSidebarViewModel) {}
            fn on_thread_updated(&self, v: FfiThreadDetailViewModel) { self.snapshots.lock().unwrap().push(v); }
            fn on_thread_delta(&self, d: FfiThreadDelta) {
                self.deltas.lock().unwrap().push(d);
                let _ = self.delta_tx.send(());
            }
            fn on_config_updated(&self, _: Vec<FfiProviderEntry>, _: Vec<FfiQuotaAccount>) {}
            fn on_keybindings_updated(&self, _: Vec<FfiResolvedKeybinding>) {}
            fn on_session_permissions_updated(&self, _: Vec<String>) {}
            fn on_telemetry_updated(&self, _: FfiHostTelemetry) {}
            fn on_attention_events(&self, _: Vec<FfiAttentionEvent>) {}
        }

        let core = ZxczClientCore::new_in_memory().unwrap();
        let (ev_tx, ev_rx) = tokio::sync::mpsc::channel(16);
        let (_tx, shutdown) = tokio::sync::watch::channel(false);
        let (delta_tx, delta_rx) = mpsc::channel();
        let recording = Arc::new(Recording {
            snapshots: Mutex::new(Vec::new()),
            deltas: Mutex::new(Vec::new()),
            delta_tx,
        });
        let observer: Arc<dyn ClientObserver> = recording.clone();
        let (observer_thread, writer_task) = spawn_observer_delivery(
            core.runtime.handle(), Arc::clone(&core.cache), "env-1".into(), ev_rx, shutdown, observer,
        ).unwrap();

        let delta = ThreadDelta {
            visit_id: 7, thread_id: "t-1".into(),
            metadata: Some(ThreadMetadata {
                title: "Renamed".into(), status: SyncStatus::Live, sequence: Some(2),
                active_run_id: Some("run-1".into()), active_run_status: Some("running".into()),
                provider_instance_id: Some("codex".into()),
                model_label: Some("model-a".into()),
                model_selection: Some(ThreadModelSelection {
                    instance_id: "codex".into(),
                    provider: Some("codex".into()),
                    model: "model-a".into(),
                    options: vec![
                        ModelSelectionOption {
                            id: "reasoningEffort".into(),
                            value: ModelSelectionOptionValue::Text("high".into()),
                        },
                        ModelSelectionOption {
                            id: "fastMode".into(),
                            value: ModelSelectionOptionValue::Bool(true),
                        },
                    ],
                }),
                runtime_mode: Some("auto".into()), interaction_mode: None,
                branch: Some("main".into()), worktree_path: None, latest_run_output_chars: 11,
                telemetry: zxcz_sync::TurnTelemetry::default(),
                pending_requests: Vec::new(), subagents: Vec::new(), queued_runs: Vec::new(),
                remote_stop_status: None, parent_thread_id: None, relationship_to_parent: None,
                provider_error: None,
                has_more_history: false, history_cursor: None,
            }),
            removed_item_ids: vec!["old-row".into()],
            upserts: vec![TranscriptRow {
                position: 1, item_id: "row-2".into(), item_type: "command_execution".into(),
                ordinal: 2, run_id: Some("run-1".into()), status: Some("running".into()),
                streaming: true, title: Some("cargo test".into()), text: None,
                detail: Some("running".into()), created_at: None, updated_at: None,
            }],
            text_appends: vec![TranscriptRowTextAppend {
                position: 0, item_id: "row-1".into(), text_append: Some(" world".into()),
                detail_append: None, status: Some("streaming".into()), streaming: true,
                updated_at: Some("t2".into()),
            }],
        };

        let seed_projection_2: zxcz_wire::ThreadProjection = serde_json::from_value(serde_json::json!({
            "thread": { "id": "t-1", "projectId": "p-1", "title": "Renamed" },
            "visibleTurnItems": [], "updatedAt": "2026-01-01T00:00:01Z"
        })).unwrap();
        let seed_projection_3: zxcz_wire::ThreadProjection = serde_json::from_value(serde_json::json!({
            "thread": { "id": "t-1", "projectId": "p-1", "title": "Renamed" },
            "visibleTurnItems": [], "updatedAt": "2026-01-01T00:00:02Z"
        })).unwrap();

        // Hold cache mutex and attach a persist seed to the nonempty delta to prove
        // ThreadDelta delivery does not wait for save_thread on the observer thread.
        let cache_guard = core.cache.lock().unwrap();
        ev_tx.blocking_send(SupervisorEvent::ThreadDelta {
            thread_id: "t-1".into(),
            delta: delta.clone(),
            persist: Some(CachedThreadSeed {
                sequence: 2, projection: seed_projection_2, has_more_history: false,
                history_cursor: None, latest_local_turn_ordinal: None,
            }),
        }).unwrap();
        delta_rx.recv_timeout(Duration::from_millis(500)).expect("nonempty thread delta with persist seed was blocked by cache write");

        // An empty delta with a newer seed still persists without emitting another observer callback.
        ev_tx.blocking_send(SupervisorEvent::ThreadDelta {
            thread_id: "t-1".into(),
            delta: ThreadDelta::empty(7, "t-1"),
            persist: Some(CachedThreadSeed {
                sequence: 3, projection: seed_projection_3, has_more_history: false,
                history_cursor: None, latest_local_turn_ordinal: None,
            }),
        }).unwrap();

        drop(cache_guard);
        drop(ev_tx);
        observer_thread.join().unwrap();
        core.runtime.block_on(writer_task).unwrap();

        assert!(recording.snapshots.lock().unwrap().is_empty());
        assert_eq!(*recording.deltas.lock().unwrap(), vec![FfiThreadDelta::from(delta)]);
        assert_eq!(core.cache.lock().unwrap().load_thread("env-1", "t-1").unwrap().map(|e| e.snapshot_sequence), Some(3));
    }

    #[test]
    fn draft_save_persists_while_snapshot_writer_is_stalled_in_serialization() {
        use std::sync::mpsc;
        use std::time::Duration;

        let core = Arc::new(ZxczClientCore::new_in_memory().unwrap());
        let queue = CacheWriteQueue::new();
        let (_shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Mutex::new(release_rx);

        let writer_task = spawn_cache_writer_with(
            core.runtime.handle(),
            Arc::clone(&core.cache),
            "env-d".into(),
            Arc::clone(&queue),
            shutdown_rx,
            |snap| serde_json::to_string(snap),
            move |projection| {
                let _ = entered_tx.send(());
                let _ = release_rx.lock().unwrap().recv();
                serde_json::to_string(projection)
            },
        );

        queue.enqueue_thread("t-big".into(), test_thread_seed("t-big", 42));
        entered_rx
            .recv_timeout(Duration::from_millis(500))
            .expect("snapshot serializer did not start");

        // Save and load a draft on another thread while transcript serialization is stalled;
        // must complete promptly without waiting for the snapshot writer.
        let (draft_done_tx, draft_done_rx) = mpsc::channel();
        let core_for_draft = Arc::clone(&core);
        std::thread::spawn(move || {
            let saved = core_for_draft
                .save_draft("env-d".into(), "t-draft".into(), "typed while snapshot stalled".into())
                .and_then(|()| core_for_draft.load_draft("env-d".into(), "t-draft".into()));
            let _ = draft_done_tx.send(saved);
        });

        let loaded = draft_done_rx
            .recv_timeout(Duration::from_millis(200))
            .expect("draft save/load was blocked by stalled snapshot serialization")
            .expect("draft save/load failed");
        assert_eq!(loaded.as_deref(), Some("typed while snapshot stalled"));

        let _ = release_tx.send(());
        queue.close();
        core.runtime.block_on(writer_task).unwrap();

        let mut cache = core.cache.lock().unwrap();
        assert_eq!(
            cache.load_thread("env-d", "t-big").unwrap().map(|e| e.snapshot_sequence),
            Some(42)
        );
        assert_eq!(
            cache.load_draft("env-d", "t-draft").unwrap().map(|d| d.text),
            Some("typed while snapshot stalled".to_string())
        );
    }

    #[test]
    fn cache_write_queue_bounds_pending_threads_and_preserves_recency() {
        let queue = CacheWriteQueue::new();
        for i in 0..(MAX_PENDING_THREAD_SNAPSHOTS + 20) {
            queue.enqueue_thread(format!("t-{i}"), test_thread_seed(&format!("t-{i}"), i as u64));
        }
        // Refresh the oldest surviving thread (t-20) so t-21 becomes the next LRU eviction candidate.
        queue.enqueue_thread("t-20".into(), test_thread_seed("t-20", 999));
        queue.enqueue_thread("t-new".into(), test_thread_seed("t-new", 1000));

        let mut drained = Vec::new();
        while let (Some(CacheWriteItem::Thread(id, seed)), _) = queue.take_next() {
            drained.push((id, seed.sequence));
        }
        assert_eq!(drained.len(), MAX_PENDING_THREAD_SNAPSHOTS);
        assert!(!drained.iter().any(|(id, _)| id == "t-0" || id == "t-19" || id == "t-21"));
        assert!(drained.iter().any(|(id, seq)| id == "t-20" && *seq == 999));
        assert_eq!(drained.last().map(|(id, _)| id.as_str()), Some("t-new"));
    }

    #[test]
    fn build_review_diff_preview_surfaces_truncation_and_incomplete_flags() {
        let raw = serde_json::json!({
            "cwd": "/remote/repo",
            "generatedAt": "2026-12-22T01:30:00.000Z",
            "incomplete": true,
            "sources": [
                {
                    "id": "wt",
                    "kind": "working-tree",
                    "title": "Working Tree",
                    "baseRef": null,
                    "headRef": "main",
                    "diff": "diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-old\n+new\n",
                    "diffHash": "h1",
                    "truncated": true
                },
                {
                    "id": "br",
                    "kind": "branch-range",
                    "title": "Branch Changes",
                    "baseRef": "origin/main",
                    "headRef": "feat/remote",
                    "diff": "diff --git a/b.rs b/b.rs\n--- a/b.rs\n+++ b/b.rs\n@@ -1 +1 @@\n-x\n+y\n\n[truncated]",
                    "diffHash": "h2",
                    "truncated": false
                }
            ]
        });
        let result: ReviewDiffPreviewResult = serde_json::from_value(raw).unwrap();

        let wt = build_review_diff_preview(result.clone(), Some("working-tree"));
        assert_eq!(wt.source_kind, "working-tree");
        assert_eq!(wt.title, "Working Tree");
        assert_eq!(wt.head_ref.as_deref(), Some("main"));
        assert!(wt.truncated);
        assert!(wt.parsed.truncated);
        assert!(wt.incomplete);
        assert_eq!(wt.parsed.files.len(), 1);
        assert_eq!(wt.parsed.total_additions, 1);

        // Even when server `truncated` is false, parser `[truncated]` marker propagates.
        let br = build_review_diff_preview(result, Some("branch-range"));
        assert_eq!(br.source_kind, "branch-range");
        assert_eq!(br.base_ref.as_deref(), Some("origin/main"));
        assert_eq!(br.head_ref.as_deref(), Some("feat/remote"));
        assert!(br.truncated);
        assert!(br.parsed.truncated);
        assert!(br.incomplete);

        // Empty sources still preserve `incomplete: true` so UI can warn instead of showing "No Changes".
        let empty: ReviewDiffPreviewResult = serde_json::from_value(serde_json::json!({
            "cwd": "/remote/repo",
            "incomplete": true,
            "sources": []
        }))
        .unwrap();
        let preview = build_review_diff_preview(empty, Some("working-tree"));
        assert!(preview.parsed.files.is_empty());
        assert!(!preview.truncated);
        assert!(preview.incomplete);
    }
}
