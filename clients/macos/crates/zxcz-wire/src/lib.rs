pub use serde;
pub mod typed_rpc;
pub mod typed_rpc_b;
pub mod typed_rpc_c;

use std::borrow::Cow;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;

pub const ORCHESTRATION_PROTOCOL_VERSION: u32 = 2;
pub const ORCHESTRATION_PROTOCOL_QUERY_PARAM: &str = "orchestrationProtocol";
pub const ORCHESTRATION_PROTOCOL_HEADER: &str = "x-t3-orchestration-protocol";
pub const CLIENT_ANALYTICS_QUERY_PARAM: &str = "clientAnalytics";
pub const CLIENT_CAPABILITIES_QUERY_PARAM: &str = "clientCapabilities";
pub const SOCKET_FRAME_PARTS_QUERY_PARAM: &str = "frameParts";

pub const DEFAULT_CLIENT_CAPABILITIES: &str = "settingsSecretReferences,httpUsageLimitSources";

pub mod methods {
    pub const SUBSCRIBE_SERVER_CONFIG: &str = "subscribeServerConfig";
    pub const SERVER_PROBE: &str = "server.probe";
    pub const SERVER_GET_CONFIG: &str = "server.getConfig";
    pub const SERVER_GET_SETTINGS: &str = "server.getSettings";
    pub const SERVER_UPDATE_SETTINGS: &str = "server.updateSettings";
    pub const SERVER_REFRESH_PROVIDERS: &str = "server.refreshProviders";
    pub const SERVER_REPORT_CLIENT_ACTIVITY: &str = "server.reportClientActivity";
    pub const SUBSCRIBE_SHELL: &str = "orchestration.subscribeShell";
    pub const SUBSCRIBE_THREAD: &str = "orchestration.subscribeThread";
    pub const DISPATCH_COMMAND: &str = "orchestration.dispatchCommand";
    pub const FORCE_STOP_THREAD: &str = "orchestration.forceStopThread";
    pub const LAUNCH_THREAD: &str = "orchestration.launchThread";
    pub const GET_TURN_ITEM: &str = "orchestration.getTurnItem";
    pub const GET_THREAD_FAMILY: &str = "orchestration.getThreadFamily";
    pub const SEARCH_THREADS: &str = "orchestration.searchThreads";
    pub const GET_ARCHIVED_SHELL_SNAPSHOT: &str = "orchestration.getArchivedShellSnapshot";
    pub const GET_OLDER_SETTLED_THREADS: &str = "orchestration.getOlderSettledThreads";
    pub const GET_TURN_DIFF: &str = "orchestration.getTurnDiff";
    pub const GET_FULL_THREAD_DIFF: &str = "orchestration.getFullThreadDiff";
    pub const REVIEW_GET_DIFF_PREVIEW: &str = "review.getDiffPreview";
    pub const SUBSCRIBE_COMMAND_OUTPUT: &str = "orchestration.subscribeCommandOutput";
    pub const SUBSCRIBE_VCS_STATUS: &str = "subscribeVcsStatus";
    pub const ATTACHMENTS_CREATE_UPLOAD_URL: &str = "attachments.createUploadUrl";
    pub const ASSETS_CREATE_URL: &str = "assets.createUrl";
    pub const OPTIMIZATION_PROPOSALS_LIST: &str = "optimizationProposals.list";
    pub const OPTIMIZATION_PROPOSALS_TRIAGE: &str = "optimizationProposals.triage";
    pub const SUBSCRIBE_RESOURCE_TELEMETRY: &str = "subscribeResourceTelemetry";
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentPlatform {
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub arch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCapabilities {
    #[serde(default)]
    pub repository_identity: bool,
    #[serde(default)]
    pub access_token_renewal: Option<bool>,
    #[serde(default)]
    pub connection_probe: Option<bool>,
    #[serde(default)]
    pub attachment_uploads: Option<bool>,
    #[serde(default)]
    pub thread_settlement: Option<bool>,
    #[serde(default)]
    pub environment_profile: Option<bool>,
    #[serde(default)]
    pub profile_roaming: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentDescriptor {
    pub environment_id: String,
    pub label: String,
    pub platform: EnvironmentPlatform,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    pub server_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orchestration_protocol_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_migration: Option<u32>,
    #[serde(default)]
    pub capabilities: EnvironmentCapabilities,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProbeResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfigSummary {
    pub environment: EnvironmentDescriptor,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub server_time: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ServerConfigStreamEvent {
    Snapshot {
        config: ServerConfigSummary,
        raw: Box<RawValue>,
    },
    ProviderStatuses {
        raw: Box<RawValue>,
    },
    ProviderStatusDeltas {
        raw: Box<RawValue>,
    },
    UsageLimitSourcesUpdated {
        raw: Box<RawValue>,
    },
    KeybindingsUpdated {
        raw: Box<RawValue>,
    },
    SettingsUpdated {
        raw: Box<RawValue>,
    },
    EnvironmentThemesUpdated {
        raw: Box<RawValue>,
    },
    Unknown {
        event_type: String,
        raw: Box<RawValue>,
    },
}

impl ServerConfigStreamEvent {
    pub fn from_raw(raw: Box<RawValue>) -> Result<Self, serde_json::Error> {
        #[derive(Deserialize)]
        struct Envelope {
            #[serde(rename = "type")]
            event_type: String,
            #[serde(default)]
            config: Option<Box<RawValue>>,
        }
        let env: Envelope = serde_json::from_str(raw.get())?;
        Ok(match env.event_type.as_str() {
            "snapshot" => {
                let cfg_raw = env
                    .config
                    .ok_or_else(|| serde::de::Error::missing_field("config"))?;
                let config: ServerConfigSummary = serde_json::from_str(cfg_raw.get())?;
                Self::Snapshot { config, raw }
            }
            "providerStatuses" => Self::ProviderStatuses { raw },
            "providerStatusDeltas" => Self::ProviderStatusDeltas { raw },
            "usageLimitSourcesUpdated" => Self::UsageLimitSourcesUpdated { raw },
            "keybindingsUpdated" => Self::KeybindingsUpdated { raw },
            "settingsUpdated" => Self::SettingsUpdated { raw },
            "environmentThemesUpdated" => Self::EnvironmentThemesUpdated { raw },
            other => Self::Unknown {
                event_type: other.to_string(),
                raw,
            },
        })
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectShell {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub workspace_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository_identity: Option<Value>,
    #[serde(default)]
    pub default_model_selection: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadLineage {
    #[serde(default)]
    pub parent_thread_id: Option<String>,
    #[serde(default)]
    pub relationship_to_parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_chat: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_step: Option<bool>,
}

impl ThreadLineage {
    /// Mirrors `isListedThreadLineage` from `@t3tools/contracts`.
    pub fn is_listed(&self) -> bool {
        if self.side_chat == Some(true) || self.workflow_step == Some(true) {
            return false;
        }
        !matches!(self.relationship_to_parent.as_deref(), Some("subagent"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRuntimeRequestSummary {
    pub id: String,
    pub kind: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_capability: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestVisibleMessageSummary {
    pub id: String,
    pub role: String,
    pub text: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStopStatus {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_attention: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer_lock_holder_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceStopThreadInput {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceStopThreadResult {
    pub outcome: String,
    #[serde(default)]
    pub shared_with_thread_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_stop: Option<RemoteStopStatus>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadShell {
    pub id: String,
    pub project_id: String,
    pub title: String,
    #[serde(default)]
    pub provider_instance_id: Option<String>,
    #[serde(default)]
    pub model_selection: Option<Value>,
    #[serde(default)]
    pub runtime_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub lineage: ThreadLineage,
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_run_status: Option<String>,
    #[serde(default)]
    pub active_run_id: Option<String>,
    #[serde(default)]
    pub latest_run_id: Option<String>,
    #[serde(default)]
    pub pending_runtime_request: Option<PendingRuntimeRequestSummary>,
    #[serde(default)]
    pub latest_visible_message: Option<LatestVisibleMessageSummary>,
    #[serde(default)]
    pub has_actionable_proposed_plan: bool,
    #[serde(default)]
    pub item_count: u64,
    #[serde(default)]
    pub visible_item_count: u64,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub archived_at: Option<String>,
    #[serde(default)]
    pub settled_override: Option<String>,
    #[serde(default)]
    pub settled_at: Option<String>,
    #[serde(default)]
    pub pinned_at: Option<String>,
    #[serde(default)]
    pub snoozed_until: Option<String>,
    #[serde(default)]
    pub last_visited_at: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_stop_status: Option<RemoteStopStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_regeneration: Option<Value>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl ThreadShell {
    pub fn is_live_run(&self) -> bool {
        if let Some(ref act) = self.activity_run_status {
            return !act.is_empty();
        }
        matches!(
            self.status.as_str(),
            "preparing" | "queued" | "starting" | "running" | "waiting"
        )
    }

    pub fn is_unread(&self) -> bool {
        let Some(ref msg) = self.latest_visible_message else {
            return false;
        };
        if msg.role != "assistant" {
            return false;
        }
        match self.last_visited_at.as_deref() {
            Some(visited) => msg.updated_at.as_str() > visited,
            None => true,
        }
    }
}

/// The on-demand archive uses `threads`, unlike the active shell's legacy `archivedThreads`.
#[derive(Debug, Deserialize)]
pub struct ArchivedShellSnapshot {
    pub projects: Vec<ProjectShell>,
    pub threads: Vec<ThreadShell>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSnapshot {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub snapshot_sequence: u64,
    #[serde(default)]
    pub projects: Vec<ProjectShell>,
    #[serde(default)]
    pub threads: Vec<ThreadShell>,
    #[serde(default)]
    pub archived_threads: Vec<ThreadShell>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_settled: Option<Value>,
}

fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone)]
pub enum ShellStreamItem {
    Synchronized,
    SnapshotRequired,
    Snapshot {
        snapshot: ShellSnapshot,
        resolved_repository_identity_roots: Option<Vec<String>>,
    },
    ProjectUpdated {
        sequence: u64,
        project: ProjectShell,
    },
    ProjectRemoved {
        sequence: u64,
        project_id: String,
    },
    ThreadUpdated {
        sequence: u64,
        location: String,
        thread: ThreadShell,
    },
    ThreadRemoved {
        sequence: u64,
        location: String,
        thread_id: String,
    },
    Unknown {
        kind: String,
        raw: Box<RawValue>,
    },
}

impl ShellStreamItem {
    pub fn from_raw(raw: Box<RawValue>) -> Result<Self, serde_json::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Peek {
            kind: String,
            #[serde(default)]
            sequence: Option<u64>,
            #[serde(default)]
            location: Option<String>,
            #[serde(default)]
            project_id: Option<String>,
            #[serde(default)]
            thread_id: Option<String>,
            #[serde(default)]
            snapshot: Option<ShellSnapshot>,
            #[serde(default)]
            resolved_repository_identity_roots: Option<Vec<String>>,
            #[serde(default)]
            project: Option<ProjectShell>,
            #[serde(default)]
            thread: Option<ThreadShell>,
        }
        let p: Peek = serde_json::from_str(raw.get())?;
        Ok(match p.kind.as_str() {
            "synchronized" => Self::Synchronized,
            "snapshot-required" => Self::SnapshotRequired,
            "snapshot" => Self::Snapshot {
                snapshot: p
                    .snapshot
                    .ok_or_else(|| serde::de::Error::missing_field("snapshot"))?,
                resolved_repository_identity_roots: p.resolved_repository_identity_roots,
            },
            "project.updated" => Self::ProjectUpdated {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                project: p
                    .project
                    .ok_or_else(|| serde::de::Error::missing_field("project"))?,
            },
            "project.removed" => Self::ProjectRemoved {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                project_id: p
                    .project_id
                    .ok_or_else(|| serde::de::Error::missing_field("projectId"))?,
            },
            "thread.updated" => Self::ThreadUpdated {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                location: p.location.unwrap_or_else(|| "active".to_string()),
                thread: p
                    .thread
                    .ok_or_else(|| serde::de::Error::missing_field("thread"))?,
            },
            "thread.removed" => Self::ThreadRemoved {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                location: p.location.unwrap_or_else(|| "active".to_string()),
                thread_id: p
                    .thread_id
                    .ok_or_else(|| serde::de::Error::missing_field("threadId"))?,
            },
            other => Self::Unknown {
                kind: other.to_string(),
                raw,
            },
        })
    }
}

/// Full thread projection wire shape (`OrchestrationV2ThreadProjection`).
/// Entities preserve unknown fields via `Value` so cache roundtrips and TS-vs-Rust parity stay exact.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadProjection {
    pub thread: Value,
    #[serde(default)]
    pub runs: Vec<Value>,
    #[serde(default)]
    pub attempts: Vec<Value>,
    #[serde(default)]
    pub nodes: Vec<Value>,
    #[serde(default)]
    pub subagents: Vec<Value>,
    #[serde(default)]
    pub provider_sessions: Vec<Value>,
    #[serde(default)]
    pub provider_threads: Vec<Value>,
    #[serde(default)]
    pub provider_turns: Vec<Value>,
    #[serde(default)]
    pub runtime_requests: Vec<Value>,
    #[serde(default)]
    pub messages: Vec<Value>,
    #[serde(default)]
    pub plans: Vec<Value>,
    #[serde(default)]
    pub turn_items: Vec<Value>,
    #[serde(default)]
    pub checkpoint_scopes: Vec<Value>,
    #[serde(default)]
    pub checkpoints: Vec<Value>,
    #[serde(default)]
    pub context_handoffs: Vec<Value>,
    #[serde(default)]
    pub context_transfers: Vec<Value>,
    #[serde(default)]
    pub visible_turn_items: Vec<ProjectedTurnItem>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedTurnItem {
    pub position: usize,
    pub visibility: String,
    pub source_thread_id: String,
    pub source_item_id: String,
    pub item: Value,
}

/// Wire shape for `GET /api/orchestration/threads/:threadId/history?cursor=...`
/// (`OrchestrationV2ThreadHistoryPage`).
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHistoryPage {
    pub snapshot_sequence: u64,
    #[serde(default)]
    pub items: Vec<ProjectedTurnItem>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    #[serde(default)]
    pub has_more_history: bool,
    #[serde(default)]
    pub subagents: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    pub thread_id: String,
    pub occurred_at: String,
    pub payload: Value,
}

#[derive(Debug, Clone)]
pub enum ThreadStreamItem {
    Synchronized,
    Snapshot {
        snapshot_sequence: u64,
        projection: Box<RawValue>,
        history_cursor: Option<String>,
        has_more_history: bool,
        latest_local_turn_ordinal: Option<i64>,
    },
    Event {
        sequence: u64,
        event: DomainEvent,
    },
    UnknownEvent {
        sequence: u64,
        event_type: String,
    },
    Unknown {
        kind: String,
        raw: Box<RawValue>,
    },
}

impl ThreadStreamItem {
    pub fn from_raw(raw: Box<RawValue>) -> Result<Self, serde_json::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Peek<'a> {
            #[serde(borrow)]
            kind: Cow<'a, str>,
            #[serde(default)]
            snapshot_sequence: Option<u64>,
            #[serde(default)]
            sequence: Option<u64>,
            #[serde(default)]
            projection: Option<Box<RawValue>>,
            #[serde(default)]
            history_cursor: Option<String>,
            #[serde(default)]
            has_more_history: Option<bool>,
            #[serde(default)]
            latest_local_turn_ordinal: Option<i64>,
            #[serde(default)]
            event: Option<DomainEvent>,
            #[serde(default)]
            event_type: Option<String>,
        }
        let p: Peek<'_> = serde_json::from_str(raw.get())?;
        Ok(match p.kind.as_ref() {
            "synchronized" => Self::Synchronized,
            "snapshot" => Self::Snapshot {
                snapshot_sequence: p
                    .snapshot_sequence
                    .ok_or_else(|| serde::de::Error::missing_field("snapshotSequence"))?,
                projection: p
                    .projection
                    .ok_or_else(|| serde::de::Error::missing_field("projection"))?,
                history_cursor: p.history_cursor,
                has_more_history: p.has_more_history.unwrap_or(false),
                latest_local_turn_ordinal: p.latest_local_turn_ordinal,
            },
            "event" => {
                let event = p
                    .event
                    .ok_or_else(|| serde::de::Error::missing_field("event"))?;
                Self::Event {
                    sequence: p
                        .sequence
                        .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                    event,
                }
            }
            "unknown-event" => Self::UnknownEvent {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                event_type: p.event_type.unwrap_or_else(|| "unknown".to_string()),
            },
            other => Self::Unknown {
                kind: other.to_string(),
                raw,
            },
        })
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeShellInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_sequence: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_completion_marker: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeThreadInput {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_sequence: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_completion_marker: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accept_bounded_snapshot: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accept_deferred_work: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accept_compact_turn_items: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accept_deduped_bodies: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeServerConfigInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_limit_sources: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_limits_command: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DispatchMode {
    StartImmediately,
    QueueAfterActive,
    #[serde(rename_all = "camelCase")]
    SteerActive {
        target_run_id: String,
    },
    #[serde(rename_all = "camelCase")]
    RestartActive {
        target_run_id: String,
    },
}

/// Mirrors `deriveThreadTitleSeed` from `@t3tools/client-runtime/operations/threadTitle.ts`:
/// collapses whitespace, truncates to 50 chars with `"..."`, and falls back to attachment labels.
pub fn derive_thread_title_seed(text: &str, attachments: &[Value]) -> Option<String> {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if !collapsed.is_empty() {
        return Some(truncate_title_seed(&collapsed, 50));
    }

    let image_count = attachments
        .iter()
        .filter(|a| a.get("type").and_then(Value::as_str) == Some("image"))
        .count();
    if image_count == 1 {
        return Some("Attached image".to_string());
    }
    if image_count > 1 {
        return Some("Attached images".to_string());
    }

    if let Some(name) = attachments
        .first()
        .and_then(|a| a.get("name"))
        .and_then(Value::as_str)
    {
        let normalized = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if !normalized.is_empty() {
            return Some(truncate_title_seed(&format!("File: {normalized}"), 50));
        }
    }

    None
}

fn truncate_title_seed(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{}...", prefix.trim_end())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchMessageCommand {
    #[serde(rename = "type")]
    pub command_type: &'static str,
    pub command_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub text: String,
    pub attachments: Vec<Value>,
    pub dispatch_mode: DispatchMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fresh_context: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_seed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creation_source: Option<&'static str>,
}

impl DispatchMessageCommand {
    pub fn new(thread_id: impl Into<String>, text: impl Into<String>) -> Self {
        Self::with_mode(thread_id, text, DispatchMode::StartImmediately)
    }

    pub fn with_mode(
        thread_id: impl Into<String>,
        text: impl Into<String>,
        dispatch_mode: DispatchMode,
    ) -> Self {
        Self::with_details(
            thread_id,
            format!("msg:{}", uuid::Uuid::new_v4()),
            text,
            Vec::new(),
            dispatch_mode,
        )
    }

    pub fn with_details(
        thread_id: impl Into<String>,
        message_id: impl Into<String>,
        text: impl Into<String>,
        attachments: Vec<Value>,
        dispatch_mode: DispatchMode,
    ) -> Self {
        let text = text.into();
        let title_seed = derive_thread_title_seed(&text, &attachments);
        Self {
            command_type: "message.dispatch",
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            thread_id: thread_id.into(),
            message_id: message_id.into(),
            text,
            attachments,
            dispatch_mode,
            fresh_context: None,
            title_seed,
            created_by: Some("user"),
            creation_source: Some("web"),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptRunCommand {
    #[serde(rename = "type")]
    pub command_type: &'static str,
    pub command_id: String,
    pub thread_id: String,
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hold_queue: Option<bool>,
}

impl InterruptRunCommand {
    pub fn new(thread_id: impl Into<String>, run_id: impl Into<String>) -> Self {
        Self {
            command_type: "run.interrupt",
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            thread_id: thread_id.into(),
            run_id: run_id.into(),
            reason: None,
            hold_queue: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondRuntimeRequestCommand {
    #[serde(rename = "type")]
    pub command_type: &'static str,
    pub command_id: String,
    pub thread_id: String,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answers: Option<BTreeMap<String, Value>>,
}

impl RespondRuntimeRequestCommand {
    pub fn approval(
        thread_id: impl Into<String>,
        request_id: impl Into<String>,
        decision: impl Into<String>,
        feedback: Option<String>,
    ) -> Self {
        Self {
            command_type: "runtime-request.respond",
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            thread_id: thread_id.into(),
            request_id: request_id.into(),
            decision: Some(decision.into()),
            feedback,
            answers: None,
        }
    }

    pub fn user_input(
        thread_id: impl Into<String>,
        request_id: impl Into<String>,
        answers: BTreeMap<String, Value>,
    ) -> Self {
        Self {
            command_type: "runtime-request.respond",
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            thread_id: thread_id.into(),
            request_id: request_id.into(),
            decision: None,
            feedback: None,
            answers: Some(answers),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissUserInputCommand {
    #[serde(rename = "type")]
    pub command_type: &'static str,
    pub command_id: String,
    pub thread_id: String,
    pub request_id: String,
}

impl DismissUserInputCommand {
    pub fn new(thread_id: impl Into<String>, request_id: impl Into<String>) -> Self {
        Self {
            command_type: "thread.user-input.dismiss",
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            thread_id: thread_id.into(),
            request_id: request_id.into(),
        }
    }
}

pub fn thread_simple_command(command_type: &str, thread_id: &str) -> Value {
    serde_json::json!({
        "type": command_type,
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
    })
}

pub fn queued_run_cancel_command(thread_id: &str, run_id: &str) -> Value {
    serde_json::json!({
        "type": "queued-run.cancel",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "runId": run_id,
    })
}

pub fn queued_run_edit_command(thread_id: &str, run_id: &str, text: &str) -> Value {
    serde_json::json!({
        "type": "queued-run.edit",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "runId": run_id,
        "text": text,
    })
}

pub fn queued_run_reorder_command(
    thread_id: &str,
    run_id: &str,
    before_run_id: Option<&str>,
) -> Value {
    serde_json::json!({
        "type": "queued-run.reorder",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "runId": run_id,
        "beforeRunId": before_run_id,
    })
}

pub fn queued_run_start_command(thread_id: &str, run_id: &str) -> Value {
    serde_json::json!({
        "type": "queued-run.start",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "runId": run_id,
    })
}

pub fn queued_message_promote_to_steer_command(
    thread_id: &str,
    queued_run_id: &str,
    target_run_id: &str,
) -> Value {
    serde_json::json!({
        "type": "queued-message.promote-to-steer",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "queuedRunId": queued_run_id,
        "targetRunId": target_run_id,
    })
}

pub fn queue_resume_command(thread_id: &str) -> Value {
    thread_simple_command("queue.resume", thread_id)
}

pub fn checkpoint_rollback_command(
    thread_id: &str,
    scope_id: &str,
    checkpoint_id: &str,
    restore_files: bool,
) -> Value {
    serde_json::json!({
        "type": "checkpoint.rollback",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "scopeId": scope_id,
        "checkpointId": checkpoint_id,
        "restoreFiles": restore_files,
    })
}

pub fn thread_visit_command(thread_id: &str) -> Value {
    let visited_at = utc_iso_now();
    serde_json::json!({
        "type": "thread.visit",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "visitedAt": visited_at,
    })
}

fn utc_iso_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    // Howard Hinnant's civil_from_days algorithm for UTC YYYY-MM-DDTHH:MM:SS.sssZ
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub fn thread_snooze_command(thread_id: &str, until_iso: &str) -> Value {
    serde_json::json!({
        "type": "thread.snooze",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "snoozedUntil": until_iso,
    })
}

pub fn thread_unsnooze_command(thread_id: &str) -> Value {
    serde_json::json!({
        "type": "thread.unsnooze",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "reason": "user",
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WireModelOptionValue {
    Text(String),
    Bool(bool),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireModelOption {
    pub id: String,
    pub value: WireModelOptionValue,
}

pub fn thread_model_selection_command(
    thread_id: &str,
    provider_instance_id: &str,
    driver: &str,
    model: &str,
) -> Value {
    thread_model_selection_with_options_command(
        thread_id,
        provider_instance_id,
        driver,
        model,
        None,
        None,
        &[],
    )
}

pub fn thread_model_selection_with_options_command(
    thread_id: &str,
    provider_instance_id: &str,
    driver: &str,
    model: &str,
    reasoning_effort: Option<&str>,
    effort_option_id: Option<&str>,
    existing_options: &[WireModelOption],
) -> Value {
    let mut selection = serde_json::json!({
        "provider": driver,
        "instanceId": provider_instance_id,
        "model": model,
    });
    let target_option_id = effort_option_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if driver == "claudeAgent" {
                "effort"
            } else {
                "reasoningEffort"
            }
        });
    let next_effort = reasoning_effort.map(str::trim).filter(|s| !s.is_empty());

    let mut options: Vec<WireModelOption> = Vec::with_capacity(existing_options.len() + 1);
    let mut replaced = false;
    for opt in existing_options {
        let id = opt.id.trim();
        if id.is_empty() {
            continue;
        }
        if id == target_option_id {
            if let Some(effort) = next_effort
                && !replaced
            {
                options.push(WireModelOption {
                    id: target_option_id.to_string(),
                    value: WireModelOptionValue::Text(effort.to_string()),
                });
                replaced = true;
            }
            continue;
        }
        options.push(WireModelOption {
            id: id.to_string(),
            value: opt.value.clone(),
        });
    }
    if let Some(effort) = next_effort
        && !replaced
    {
        options.push(WireModelOption {
            id: target_option_id.to_string(),
            value: WireModelOptionValue::Text(effort.to_string()),
        });
    }

    if !options.is_empty()
        && let Some(map) = selection.as_object_mut()
    {
        map.insert("options".to_string(), serde_json::json!(options));
    }
    serde_json::json!({
        "type": "thread.model-selection.set",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "modelSelection": selection,
    })
}

pub fn thread_model_selection_exact_options_command(
    thread_id: &str,
    provider_instance_id: &str,
    driver: &str,
    model: &str,
    options: &[WireModelOption],
) -> Value {
    let mut selection = serde_json::json!({
        "provider": driver,
        "instanceId": provider_instance_id,
        "model": model,
    });
    let normalized: Vec<WireModelOption> = options
        .iter()
        .filter_map(|opt| {
            let id = opt.id.trim();
            if id.is_empty() {
                return None;
            }
            let value = match &opt.value {
                WireModelOptionValue::Text(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        return None;
                    }
                    WireModelOptionValue::Text(trimmed.to_string())
                }
                WireModelOptionValue::Bool(b) => WireModelOptionValue::Bool(*b),
            };
            Some(WireModelOption {
                id: id.to_string(),
                value,
            })
        })
        .collect();
    if !normalized.is_empty()
        && let Some(map) = selection.as_object_mut()
    {
        map.insert("options".to_string(), serde_json::json!(normalized));
    }
    serde_json::json!({
        "type": "thread.model-selection.set",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "modelSelection": selection,
    })
}

pub fn thread_rename_command(thread_id: &str, title: &str) -> Value {
    serde_json::json!({
        "type": "thread.metadata.update",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "title": title,
    })
}

pub fn thread_regenerate_title_command(thread_id: &str) -> Value {
    serde_json::json!({
        "type": "thread.metadata.update",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "regenerateTitle": true,
    })
}

pub fn thread_delete_command(thread_id: &str) -> Value {
    serde_json::json!({
        "type": "thread.delete",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
    })
}

pub fn thread_interaction_mode_command(thread_id: &str, interaction_mode: &str) -> Value {
    serde_json::json!({
        "type": "thread.interaction-mode.set",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "interactionMode": interaction_mode,
    })
}

pub fn thread_runtime_mode_command(thread_id: &str, runtime_mode: &str) -> Value {
    serde_json::json!({
        "type": "thread.runtime-mode.set",
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "threadId": thread_id,
        "runtimeMode": runtime_mode,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn launch_thread_payload(
    project_id: &str,
    title: &str,
    provider_instance_id: &str,
    driver: &str,
    model: &str,
    runtime_mode: &str,
    interaction_mode: &str,
    initial_message: Option<&str>,
) -> Value {
    let generate_title = title == "New thread";
    let effective_title = if generate_title {
        initial_message
            .and_then(|msg| derive_thread_title_seed(msg, &[]))
            .unwrap_or_else(|| title.to_string())
    } else {
        title.to_string()
    };
    let mut obj = serde_json::json!({
        "commandId": format!("cmd:{}", uuid::Uuid::new_v4()),
        "creationSource": "web",
        "projectId": project_id,
        "title": effective_title,
        "generateTitle": generate_title,
        "modelSelection": {
            "provider": driver,
            "instanceId": provider_instance_id,
            "model": model,
        },
        "runtimeMode": runtime_mode,
        "interactionMode": interaction_mode,
        "workspaceStrategy": { "type": "root" },
    });
    if let Some(text) = initial_message
        && !text.trim().is_empty()
        && let Some(map) = obj.as_object_mut()
    {
        map.insert(
            "initialMessage".to_string(),
            serde_json::json!({
                "messageId": format!("msg:{}", uuid::Uuid::new_v4()),
                "text": text,
                "attachments": [],
            }),
        );
    }
    obj
}

pub fn get_full_thread_diff_payload(thread_id: &str, to_turn_count: u64) -> Value {
    get_full_thread_diff_payload_with_options(thread_id, to_turn_count, false)
}

pub fn get_full_thread_diff_payload_with_options(
    thread_id: &str,
    to_turn_count: u64,
    ignore_whitespace: bool,
) -> Value {
    let mut obj = serde_json::json!({
        "threadId": thread_id,
        "toTurnCount": to_turn_count,
    });
    if ignore_whitespace {
        obj["ignoreWhitespace"] = Value::Bool(true);
    }
    obj
}

pub fn get_turn_diff_payload(
    thread_id: &str,
    from_turn_count: u64,
    to_turn_count: u64,
    ignore_whitespace: bool,
) -> Value {
    let mut obj = serde_json::json!({
        "threadId": thread_id,
        "fromTurnCount": from_turn_count,
        "toTurnCount": to_turn_count,
    });
    if ignore_whitespace {
        obj["ignoreWhitespace"] = Value::Bool(true);
    }
    obj
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffPreviewInput {
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_whitespace: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffPreviewSource {
    pub id: String,
    pub kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_base: Option<String>,
    #[serde(default)]
    pub diff: String,
    #[serde(default)]
    pub diff_hash: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patches_deferred: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiffPreviewResult {
    pub cwd: String,
    #[serde(default)]
    pub generated_at: String,
    #[serde(default)]
    pub sources: Vec<ReviewDiffPreviewSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incomplete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_token: Option<String>,
}

pub fn optimization_proposals_list_payload(
    project_id: &str,
    disposition: Option<&str>,
    limit: Option<u32>,
) -> Value {
    let mut obj = serde_json::json!({ "projectId": project_id });
    if let Some(map) = obj.as_object_mut() {
        if let Some(d) = disposition {
            map.insert("disposition".to_string(), Value::String(d.to_string()));
        }
        if let Some(l) = limit {
            map.insert("limit".to_string(), Value::from(l));
        }
    }
    obj
}

pub const RESPONSE_STREAMING_MODES: &[&str] = &["turn", "paragraph"];
pub const RUNTIME_MODES: &[&str] = &[
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
];
pub const AGENT_FEEDBACK_MODES: &[&str] = &["off", "on-request", "auto"];

/// Validates known enum fields in a `server.updateSettings` patch against the contract literals.
pub fn validate_server_settings_patch(patch: &Value) -> Result<(), String> {
    let Some(obj) = patch.as_object() else {
        return Err("Server settings patch must be a JSON object.".to_string());
    };
    if let Some(v) = obj.get("responseStreamingMode") {
        let Some(s) = v.as_str() else {
            return Err("responseStreamingMode must be a string.".to_string());
        };
        if !RESPONSE_STREAMING_MODES.contains(&s) {
            return Err(format!(
                "Invalid responseStreamingMode '{s}'; expected one of: {}",
                RESPONSE_STREAMING_MODES.join(", ")
            ));
        }
    }
    if let Some(v) = obj.get("defaultRuntimeMode") {
        let Some(s) = v.as_str() else {
            return Err("defaultRuntimeMode must be a string.".to_string());
        };
        if !RUNTIME_MODES.contains(&s) {
            return Err(format!(
                "Invalid defaultRuntimeMode '{s}'; expected one of: {}",
                RUNTIME_MODES.join(", ")
            ));
        }
    }
    if let Some(af) = obj.get("agentFeedback") {
        let Some(af_obj) = af.as_object() else {
            return Err("agentFeedback must be an object.".to_string());
        };
        let Some(v) = af_obj.get("mode") else {
            return Err("agentFeedback.mode is required.".to_string());
        };
        let Some(s) = v.as_str() else {
            return Err("agentFeedback.mode must be a string.".to_string());
        };
        if !AGENT_FEEDBACK_MODES.contains(&s) {
            return Err(format!(
                "Invalid agentFeedback.mode '{s}'; expected one of: {}",
                AGENT_FEEDBACK_MODES.join(", ")
            ));
        }
    }
    if let Some(ep) = obj.get("environmentProfile") {
        let Some(ep_obj) = ep.as_object() else {
            return Err("environmentProfile must be an object.".to_string());
        };
        if let Some(v) = ep_obj.get("profile") {
            let Some(s) = v.as_str() else {
                return Err("environmentProfile.profile must be a string.".to_string());
            };
            if !is_valid_environment_profile_id(s) {
                return Err(format!(
                    "Invalid environmentProfile.profile '{s}'; expected lowercase slug matching ^[a-z0-9][a-z0-9_-]{{0,31}}$."
                ));
            }
        }
    }
    Ok(())
}

fn is_valid_environment_profile_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}

pub fn optimization_proposals_triage_payload(
    project_id: &str,
    proposal_id: &str,
    expected_revision: u64,
    disposition: &str,
) -> Value {
    serde_json::json!({
        "projectId": project_id,
        "proposalId": proposal_id,
        "expectedRevision": expected_revision,
        "disposition": disposition,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_none_fields_on_subscribe_inputs() {
        let input = SubscribeShellInput {
            after_sequence: None,
            request_completion_marker: Some(true),
        };
        let json = serde_json::to_string(&input).unwrap();
        assert!(!json.contains("afterSequence"));
        assert!(json.contains("\"requestCompletionMarker\":true"));
    }

    #[test]
    fn builds_turn_and_full_thread_diff_payloads_with_whitespace_option() {
        let turn_plain = get_turn_diff_payload("t-1", 1, 2, false);
        assert_eq!(turn_plain["threadId"], "t-1");
        assert_eq!(turn_plain["fromTurnCount"], 1);
        assert_eq!(turn_plain["toTurnCount"], 2);
        assert!(turn_plain.get("ignoreWhitespace").is_none());

        let turn_ws = get_turn_diff_payload("t-1", 2, 3, true);
        assert_eq!(turn_ws["ignoreWhitespace"], true);

        let full_ws = get_full_thread_diff_payload_with_options("t-1", 3, true);
        assert_eq!(full_ws["toTurnCount"], 3);
        assert_eq!(full_ws["ignoreWhitespace"], true);
    }

    #[test]
    fn decodes_unknown_shell_item_without_error() {
        let raw =
            RawValue::from_string(r#"{"kind":"future.event","foo":123}"#.to_string()).unwrap();
        let item = ShellStreamItem::from_raw(raw).unwrap();
        assert!(matches!(item, ShellStreamItem::Unknown { kind, .. } if kind == "future.event"));
    }

    #[test]
    fn config_snapshot_keeps_existing_fields_with_new_optional_capabilities() {
        let value = serde_json::json!({
            "type": "snapshot",
            "config": {
                "environment": {
                    "environmentId": "fixture",
                    "label": "Synthetic environment",
                    "platform": { "os": "linux", "arch": "x64" },
                    "serverVersion": "0.0.0",
                    "capabilities": {
                        "repositoryIdentity": true,
                        "linkThreadControl": true,
                        "linkThreadControlState": false,
                        "profileRoaming": true,
                        "environmentProfile": true
                    }
                },
                "cwd": "/fixture"
            }
        });
        let stream = RawValue::from_string(value.to_string()).unwrap();
        let ServerConfigStreamEvent::Snapshot { config, raw } =
            ServerConfigStreamEvent::from_raw(stream).unwrap()
        else {
            panic!("expected a config snapshot");
        };
        assert_eq!(config.environment.environment_id, "fixture");
        assert!(config.environment.capabilities.repository_identity);
        assert_eq!(config.cwd.as_deref(), Some("/fixture"));
        assert_eq!(serde_json::from_str::<Value>(raw.get()).unwrap(), value);
        let queried: ServerConfigSummary = serde_json::from_value(value["config"].clone()).unwrap();
        assert_eq!(queried.environment, config.environment);
    }

    #[test]
    fn dispatch_message_command_includes_dispatch_mode() {
        let cmd = DispatchMessageCommand::new("thread-1", "hello");
        let val = serde_json::to_value(&cmd).unwrap();
        assert_eq!(val["type"], "message.dispatch");
        assert_eq!(val["dispatchMode"]["type"], "start_immediately");
        let steer = DispatchMessageCommand::with_mode(
            "thread-1",
            "pivot",
            DispatchMode::SteerActive {
                target_run_id: "run-9".to_string(),
            },
        );
        let steer_val = serde_json::to_value(&steer).unwrap();
        assert_eq!(steer_val["dispatchMode"]["type"], "steer_active");
        assert_eq!(steer_val["dispatchMode"]["targetRunId"], "run-9");
    }

    #[test]
    fn thread_shell_and_commands_preserve_worktree_question_ids_and_attachments() {
        let shell: ThreadShell = serde_json::from_value(serde_json::json!({
            "id": "t-wt",
            "projectId": "p-1",
            "title": "Feature worktree",
            "branch": "feat/worktree",
            "worktreePath": "/repos/app/.worktrees/feat-worktree",
            "status": "idle"
        }))
        .unwrap();
        assert_eq!(
            shell.worktree_path.as_deref(),
            Some("/repos/app/.worktrees/feat-worktree")
        );
        assert_eq!(shell.branch.as_deref(), Some("feat/worktree"));

        let mut answers = BTreeMap::new();
        answers.insert("region".to_string(), serde_json::json!("eu-west-1"));
        answers.insert("checks".to_string(), serde_json::json!(["lint", "test"]));
        let reply = RespondRuntimeRequestCommand::user_input("t-wt", "req-1", answers);
        let reply_val = serde_json::to_value(&reply).unwrap();
        assert_eq!(reply_val["type"], "runtime-request.respond");
        assert_eq!(reply_val["requestId"], "req-1");
        assert_eq!(reply_val["answers"]["region"], "eu-west-1");
        assert_eq!(reply_val["answers"]["checks"], serde_json::json!(["lint", "test"]));
        assert!(reply_val["answers"].get("answer").is_none());

        let attachment = serde_json::json!({
            "id": "img_1",
            "type": "image",
            "name": "shot.png",
            "mimeType": "image/png",
            "sizeBytes": 128
        });
        let msg = DispatchMessageCommand::with_details(
            "t-wt",
            "msg:1",
            "inspect this",
            vec![attachment.clone()],
            DispatchMode::QueueAfterActive,
        );
        let msg_val = serde_json::to_value(&msg).unwrap();
        assert_eq!(msg_val["threadId"], "t-wt");
        assert_eq!(msg_val["messageId"], "msg:1");
        assert_eq!(msg_val["dispatchMode"]["type"], "queue_after_active");
        assert_eq!(msg_val["attachments"], serde_json::json!([attachment]));
    }

    #[test]
    fn dismiss_user_input_command_matches_wire_contract() {
        let dismiss = DismissUserInputCommand::new("t-wt", "req-9");
        let val = serde_json::to_value(&dismiss).unwrap();
        assert_eq!(val["type"], "thread.user-input.dismiss");
        assert!(val["commandId"].as_str().is_some_and(|id| id.starts_with("cmd:")));
        assert_eq!(val["threadId"], "t-wt");
        assert_eq!(val["requestId"], "req-9");
        assert_eq!(val.as_object().map(serde_json::Map::len), Some(4));
    }

    #[test]
    fn model_selection_and_runtime_mode_commands_encode_canonical_options_and_auto_mode() {
        let existing = vec![
            WireModelOption {
                id: "fastMode".into(),
                value: WireModelOptionValue::Bool(true),
            },
            WireModelOption {
                id: "reasoningEffort".into(),
                value: WireModelOptionValue::Text("low".into()),
            },
            WireModelOption {
                id: "contextWindow".into(),
                value: WireModelOptionValue::Text("expanded".into()),
            },
        ];

        // Updating effort preserves unrelated boolean and string options in place.
        let codex = thread_model_selection_with_options_command(
            "t-1",
            "codex-work",
            "codex",
            "gpt-6.3-astra",
            Some("high"),
            Some("reasoningEffort"),
            &existing,
        );
        assert_eq!(codex["type"], "thread.model-selection.set");
        assert_eq!(codex["modelSelection"]["instanceId"], "codex-work");
        assert_eq!(codex["modelSelection"]["model"], "gpt-6.3-astra");
        assert_eq!(
            codex["modelSelection"]["options"],
            serde_json::json!([
                { "id": "fastMode", "value": true },
                { "id": "reasoningEffort", "value": "high" },
                { "id": "contextWindow", "value": "expanded" }
            ])
        );

        // Clearing effort (Auto) removes only the effort option and preserves unrelated boolean/string options.
        let cleared_with_others = thread_model_selection_with_options_command(
            "t-1",
            "codex-work",
            "codex",
            "gpt-6.3-astra",
            None,
            Some("reasoningEffort"),
            &existing,
        );
        assert_eq!(
            cleared_with_others["modelSelection"]["options"],
            serde_json::json!([
                { "id": "fastMode", "value": true },
                { "id": "contextWindow", "value": "expanded" }
            ])
        );

        // Claude defaults to option id "effort" and preserves distinct "max" vs "xhigh".
        let claude_max = thread_model_selection_with_options_command(
            "t-1",
            "claude-main",
            "claudeAgent",
            "claude-opus-5-5",
            Some("max"),
            None,
            &[WireModelOption {
                id: "fastMode".into(),
                value: WireModelOptionValue::Bool(false),
            }],
        );
        assert_eq!(
            claude_max["modelSelection"]["options"],
            serde_json::json!([
                { "id": "fastMode", "value": false },
                { "id": "effort", "value": "max" }
            ])
        );

        let custom = thread_model_selection_with_options_command(
            "t-1",
            "agy-1",
            "antigravity",
            "gemini-4-neon",
            Some("high"),
            Some("thought_level"),
            &[],
        );

        let exact = thread_model_selection_exact_options_command(
            "t-1",
            "codex-2",
            "codex",
            "gpt-6.2-sol",
            &[
                WireModelOption {
                    id: "reasoningEffort".into(),
                    value: WireModelOptionValue::Text("high".into()),
                },
                WireModelOption {
                    id: "serviceTier".into(),
                    value: WireModelOptionValue::Text("priority".into()),
                },
                WireModelOption {
                    id: "ultracode".into(),
                    value: WireModelOptionValue::Bool(true),
                },
                WireModelOption {
                    id: "blank".into(),
                    value: WireModelOptionValue::Text("   ".into()),
                },
            ],
        );
        assert_eq!(exact["type"], "thread.model-selection.set");
        assert_eq!(exact["modelSelection"]["instanceId"], "codex-2");
        assert_eq!(exact["modelSelection"]["model"], "gpt-6.2-sol");
        assert_eq!(
            exact["modelSelection"]["options"],
            serde_json::json!([
                { "id": "reasoningEffort", "value": "high" },
                { "id": "serviceTier", "value": "priority" },
                { "id": "ultracode", "value": true }
            ])
        );
        assert_eq!(
            custom["modelSelection"]["options"],
            serde_json::json!([{ "id": "thought_level", "value": "high" }])
        );

        // Clearing effort when no other options remain omits `options`.
        let auto_effort = thread_model_selection_with_options_command(
            "t-1",
            "codex-work",
            "codex",
            "gpt-6.3-astra",
            None,
            Some("reasoningEffort"),
            &[WireModelOption {
                id: "reasoningEffort".into(),
                value: WireModelOptionValue::Text("high".into()),
            }],
        );
        assert!(auto_effort["modelSelection"].get("options").is_none());

        let runtime = thread_runtime_mode_command("t-1", "auto");
        assert_eq!(runtime["type"], "thread.runtime-mode.set");
        assert_eq!(runtime["runtimeMode"], "auto");
    }

    #[test]
    fn validates_server_settings_patch_enums() {
        assert!(validate_server_settings_patch(&serde_json::json!({
            "responseStreamingMode": "turn",
            "defaultRuntimeMode": "full-access",
            "agentFeedback": { "mode": "on-request" }
        })).is_ok());
        assert!(validate_server_settings_patch(&serde_json::json!({
            "responseStreamingMode": "paragraph"
        })).is_ok());
        assert!(validate_server_settings_patch(&serde_json::json!({
            "responseStreamingMode": "character"
        })).is_err());
        assert!(validate_server_settings_patch(&serde_json::json!({
            "defaultRuntimeMode": "invalid-mode"
        })).is_err());
        assert!(validate_server_settings_patch(&serde_json::json!({
            "agentFeedback": { "mode": "transcript" }
        })).is_err());
        assert!(validate_server_settings_patch(&serde_json::json!({
            "environmentProfile": { "profile": "work_team-1" }
        })).is_ok());
        assert!(validate_server_settings_patch(&serde_json::json!({
            "environmentProfile": { "profile": "Work" }
        })).is_err());
        assert!(validate_server_settings_patch(&serde_json::json!({
            "environmentProfile": { "profile": "" }
        })).is_err());
    }

    #[test]
    fn builds_valid_snooze_and_unsnooze_commands() {
        let snooze = thread_snooze_command("t-1", "2026-12-18T09:00:00.000Z");
        assert_eq!(snooze["type"], "thread.snooze");
        assert_eq!(snooze["threadId"], "t-1");
        assert_eq!(snooze["snoozedUntil"], "2026-12-18T09:00:00.000Z");
        assert!(snooze.get("until").is_none());

        let unsnooze = thread_unsnooze_command("t-1");
        assert_eq!(unsnooze["type"], "thread.unsnooze");
        assert_eq!(unsnooze["threadId"], "t-1");
        assert_eq!(unsnooze["reason"], "user");
    }

    #[test]
    fn builds_valid_queued_run_and_steer_commands() {
        let cancel = queued_run_cancel_command("t-1", "r-q1");
        assert_eq!(cancel["type"], "queued-run.cancel");
        assert_eq!(cancel["threadId"], "t-1");
        assert_eq!(cancel["runId"], "r-q1");

        let edit = queued_run_edit_command("t-1", "r-q1", "updated prompt");
        assert_eq!(edit["type"], "queued-run.edit");
        assert_eq!(edit["text"], "updated prompt");

        let reorder = queued_run_reorder_command("t-1", "r-q2", Some("r-q1"));
        assert_eq!(reorder["type"], "queued-run.reorder");
        assert_eq!(reorder["beforeRunId"], "r-q1");

        let reorder_end = queued_run_reorder_command("t-1", "r-q1", None);
        assert!(reorder_end["beforeRunId"].is_null());

        let start = queued_run_start_command("t-1", "r-q1");
        assert_eq!(start["type"], "queued-run.start");

        let steer = queued_message_promote_to_steer_command("t-1", "r-q1", "r-active");
        assert_eq!(steer["type"], "queued-message.promote-to-steer");
        assert_eq!(steer["queuedRunId"], "r-q1");
        assert_eq!(steer["targetRunId"], "r-active");

        let resume = queue_resume_command("t-1");
        assert_eq!(resume["type"], "queue.resume");
    }

    #[test]
    fn parses_remote_stop_status_and_force_stop_payloads() {
        let input = ForceStopThreadInput {
            thread_id: "thread-1".into(),
            run_id: Some("run-9".into()),
        };
        let encoded = serde_json::to_value(&input).unwrap();
        assert_eq!(encoded["threadId"], "thread-1");
        assert_eq!(encoded["runId"], "run-9");

        let input_no_run = ForceStopThreadInput {
            thread_id: "thread-1".into(),
            run_id: None,
        };
        let encoded_no_run = serde_json::to_value(&input_no_run).unwrap();
        assert!(encoded_no_run.get("runId").is_none());

        let result: ForceStopThreadResult = serde_json::from_value(serde_json::json!({
            "outcome": "remote_state_unknown",
            "sharedWithThreadIds": [],
            "remoteStop": {
                "state": "remote_state_unknown",
                "needsAttention": true,
                "runId": "run-9",
                "writerLockHolderThreadId": "thread-holder",
                "detail": "Runner timed out confirming stop_job.",
                "updatedAt": "2026-12-21T10:00:00Z"
            }
        }))
        .unwrap();
        assert_eq!(result.outcome, "remote_state_unknown");
        let status = result.remote_stop.expect("remoteStop");
        assert_eq!(status.state, "remote_state_unknown");
        assert_eq!(status.needs_attention, Some(true));
        assert_eq!(status.run_id.as_deref(), Some("run-9"));
        assert_eq!(
            status.writer_lock_holder_thread_id.as_deref(),
            Some("thread-holder")
        );
        assert_eq!(
            status.detail.as_deref(),
            Some("Runner timed out confirming stop_job.")
        );
    }

    #[test]
    fn parses_review_diff_preview_input_and_result() {
        let input = ReviewDiffPreviewInput {
            cwd: "/workspace/repo".into(),
            base_ref: None,
            ignore_whitespace: Some(true),
            source_kind: Some("working-tree".into()),
        };
        let encoded = serde_json::to_value(&input).unwrap();
        assert_eq!(encoded["cwd"], "/workspace/repo");
        assert!(encoded.get("baseRef").is_none());
        assert_eq!(encoded["ignoreWhitespace"], true);
        assert_eq!(encoded["sourceKind"], "working-tree");

        let result: ReviewDiffPreviewResult = serde_json::from_value(serde_json::json!({
            "cwd": "/workspace/repo",
            "generatedAt": "2026-12-22T01:00:00.000Z",
            "incomplete": true,
            "completionToken": "tok-1",
            "sources": [
                {
                    "id": "working-tree",
                    "kind": "working-tree",
                    "title": "Working Tree",
                    "baseRef": null,
                    "headRef": "feat/remote",
                    "diff": "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1 +1 @@\n-old\n+new\n",
                    "diffHash": "abc123",
                    "truncated": true
                }
            ]
        }))
        .unwrap();
        assert_eq!(result.cwd, "/workspace/repo");
        assert_eq!(result.incomplete, Some(true));
        assert_eq!(result.completion_token.as_deref(), Some("tok-1"));
        assert_eq!(result.sources.len(), 1);
        assert_eq!(result.sources[0].kind, "working-tree");
        assert_eq!(result.sources[0].head_ref.as_deref(), Some("feat/remote"));
        assert!(result.sources[0].truncated);

        let minimal: ReviewDiffPreviewResult = serde_json::from_value(serde_json::json!({
            "cwd": "/workspace/repo",
            "sources": []
        }))
        .unwrap();
        assert_eq!(minimal.incomplete, None);
        assert!(minimal.sources.is_empty());
    }

    #[test]
    fn title_seed_and_regeneration_commands_match_web_behavior() {
        assert_eq!(
            derive_thread_title_seed("  fix   multi-pane\nlayout  ", &[]),
            Some("fix multi-pane layout".to_string())
        );
        let long = "a".repeat(60);
        assert_eq!(
            derive_thread_title_seed(&long, &[]),
            Some(format!("{}...", "a".repeat(50)))
        );
        let one_img = vec![serde_json::json!({"type": "image", "name": "a.png"})];
        assert_eq!(
            derive_thread_title_seed("   ", &one_img),
            Some("Attached image".to_string())
        );
        let two_imgs = vec![
            serde_json::json!({"type": "image", "name": "a.png"}),
            serde_json::json!({"type": "image", "name": "b.png"}),
        ];
        assert_eq!(
            derive_thread_title_seed("", &two_imgs),
            Some("Attached images".to_string())
        );
        let file = vec![serde_json::json!({"type": "file", "name": "report.pdf"})];
        assert_eq!(
            derive_thread_title_seed("", &file),
            Some("File: report.pdf".to_string())
        );
        assert_eq!(derive_thread_title_seed("   ", &[]), None);

        let cmd = DispatchMessageCommand::new("thread-1", "Refactor multi-pane monitor");
        let val = serde_json::to_value(&cmd).unwrap();
        assert_eq!(val["titleSeed"], "Refactor multi-pane monitor");

        let launched = launch_thread_payload(
            "proj-1",
            "New thread",
            "inst-1",
            "claudeAgent",
            "claude-opus",
            "approval-required",
            "default",
            Some("Inspect why multi-pane shows empty"),
        );
        assert_eq!(launched["title"], "Inspect why multi-pane shows empty");
        assert_eq!(launched["generateTitle"], true);

        let custom = launch_thread_payload(
            "proj-1",
            "PR #42: Fix login",
            "inst-1",
            "claudeAgent",
            "claude-opus",
            "approval-required",
            "default",
            Some("Please review"),
        );
        assert_eq!(custom["title"], "PR #42: Fix login");
        assert_eq!(custom["generateTitle"], false);

        let regen = thread_regenerate_title_command("thread-9");
        assert_eq!(regen["type"], "thread.metadata.update");
        assert_eq!(regen["threadId"], "thread-9");
        assert_eq!(regen["regenerateTitle"], true);
    }
}
