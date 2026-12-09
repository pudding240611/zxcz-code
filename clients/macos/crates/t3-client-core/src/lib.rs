mod archive;
pub use archive::{FfiArchivedThread, ThreadArchive};
pub mod phase2;
mod thread_edit;
pub use thread_edit::FfiThreadEdit;

use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub use phase2::{
    FfiDiffFile, FfiDiffHunk, FfiDiffLine, FfiDiffLineKind, FfiHostTelemetry,
    FfiOptimizationProposal, FfiParsedDiff, FfiProviderEntry, FfiProviderModel, FfiQuotaAccount,
    FfiQuotaWindow, FfiRenderedBlock, FfiStyledSpan, FfiWebCodexOverview, FfiWebCodexRunner,
};
use serde_json::Value;
use t3_auth::{AuthClient, AuthError, CloudflareAccessToken, DpopSigner, P256DpopSigner};
use t3_cache::{CacheError, CacheStore, DraftRevision, ServerProfile};
use t3_render::{RenderCache, parse_unified_diff};
use t3_sync::{
    CachedThreadSeed, ConnectionState, HudSummary, PendingRequestCard, SessionCredentials,
    SidebarProjectRow, SidebarThreadRow, SidebarViewModel, SupervisorEvent, SupervisorHandle,
    SyncError, SyncStatus, ThreadDetailViewModel, TranscriptRow, spawn_supervisor,
};
use t3_wire::methods;
use t3_wire::{
    DispatchMessageCommand, DispatchMode, RespondRuntimeRequestCommand,
    get_full_thread_diff_payload, launch_thread_payload, optimization_proposals_list_payload,
    optimization_proposals_triage_payload, thread_runtime_mode_command, thread_simple_command,
    thread_snooze_command,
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
            SyncError::Proto(t3_proto::ProtoError::CfAccessBlocked { status }) => {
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

#[derive(Debug, Clone, uniffi::Enum)]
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
    pub latest_message_preview: Option<String>,
    pub branch: Option<String>,
    pub visible_item_count: u64,
    pub updated_at: Option<String>,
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
            latest_message_preview: t.latest_message_preview,
            branch: t.branch,
            visible_item_count: t.visible_item_count,
            updated_at: t.updated_at,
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

#[derive(Debug, Clone, uniffi::Record)]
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
}

impl From<TranscriptRow> for FfiTranscriptRow {
    fn from(r: TranscriptRow) -> Self {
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
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiPendingRequestCard {
    pub request_id: String,
    pub thread_id: String,
    pub kind: String,
    pub prompt: Option<String>,
    pub reason: Option<String>,
    pub response_capability: String,
    pub created_at: String,
    pub options: Vec<String>,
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
            created_at: c.created_at,
            options: c.options,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiThreadDetailViewModel {
    pub thread_id: String,
    pub title: String,
    pub status: FfiSyncStatus,
    pub sequence: Option<u64>,
    pub active_run_id: Option<String>,
    pub active_run_status: Option<String>,
    pub model_label: Option<String>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub rows: Vec<FfiTranscriptRow>,
    pub pending_requests: Vec<FfiPendingRequestCard>,
    pub has_more_history: bool,
    pub history_cursor: Option<String>,
}

impl From<ThreadDetailViewModel> for FfiThreadDetailViewModel {
    fn from(vm: ThreadDetailViewModel) -> Self {
        Self {
            thread_id: vm.thread_id,
            title: vm.title,
            status: vm.status.into(),
            sequence: vm.sequence,
            active_run_id: vm.active_run_id,
            active_run_status: vm.active_run_status,
            model_label: vm.model_label,
            runtime_mode: vm.runtime_mode,
            interaction_mode: vm.interaction_mode,
            rows: vm.rows.into_iter().map(Into::into).collect(),
            pending_requests: vm.pending_requests.into_iter().map(Into::into).collect(),
            has_more_history: vm.has_more_history,
            history_cursor: vm.history_cursor,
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
pub struct FfiPairedSession {
    pub environment_id: String,
    pub label: String,
    pub url: String,
    pub access_token: String,
    pub token_type: String,
    pub expires_at_epoch_secs: Option<i64>,
    pub dpop_private_key_pem: Option<String>,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiServerProfile {
    pub environment_id: String,
    pub label: String,
    pub url: String,
    pub cf_access_origin: Option<String>,
    pub token_type: String,
    pub updated_at_ms: i64,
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
        }
    }
}

/// Callback interface implemented by Swift (MainActor-bridged on the Swift side).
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
    fn on_config_updated(
        &self,
        providers: Vec<FfiProviderEntry>,
        quota_accounts: Vec<FfiQuotaAccount>,
    );
    fn on_telemetry_updated(&self, telemetry: FfiHostTelemetry);
}

struct ActiveSession {
    // Reopening the same environment must not revive actions from its previous session.
    instance: Arc<()>,
    environment_id: String,
    handle: SupervisorHandle,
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
pub struct PreparedThreadOpen(BoundOperation<(String, String)>);

#[derive(uniffi::Object)]
pub struct PreparedProposalRead(BoundOperation<Value>);

#[derive(uniffi::Object)]
pub struct PreparedWebcodexRead(BoundOperation<()>);

#[derive(uniffi::Object)]
pub struct T3ClientCore {
    runtime: tokio::runtime::Runtime,
    cache: Arc<Mutex<CacheStore>>,
    render_cache: Mutex<RenderCache>,
    session: Mutex<Option<ActiveSession>>,
}

#[uniffi::export]
impl T3ClientCore {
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

    pub fn pair_server(
        &self,
        url: String,
        pairing_token: String,
        label: String,
        use_dpop: bool,
        cf_client_id: Option<String>,
        cf_client_secret: Option<String>,
    ) -> Result<FfiPairedSession, CoreError> {
        let cf = build_cf_access(&url, cf_client_id, cf_client_secret)?;
        let cf_origin = cf.as_ref().map(|c| c.bound_origin.clone());
        let auth = AuthClient::new(&url, cf)?;
        let (desc, tok, dpop_pem) = self.runtime.block_on(async {
            let desc = auth.fetch_descriptor().await?;
            let enable_dpop = use_dpop && desc.capabilities.access_token_renewal.unwrap_or(true);
            let signer = if enable_dpop {
                Some(P256DpopSigner::generate())
            } else {
                None
            };
            let signer_ref: Option<&dyn DpopSigner> =
                signer.as_ref().map(|s| s as &dyn DpopSigner);
            let tok = auth
                .exchange_pairing_token(&pairing_token, &label, signer_ref)
                .await?;
            let pem = signer
                .as_ref()
                .map(P256DpopSigner::to_pkcs8_pem)
                .transpose()?;
            Ok::<_, AuthError>((desc, tok, pem))
        })?;

        let expires_at_epoch_secs = tok
            .expires_in
            .map(|secs| now_epoch_secs() + secs as i64);

        let profile = ServerProfile {
            environment_id: desc.environment_id.clone(),
            label: desc.label.clone(),
            url: url.clone(),
            cf_access_origin: cf_origin,
            token_type: tok.token_type.clone(),
            updated_at_ms: now_millis(),
        };
        self.cache
            .lock()
            .map_err(lock_err)?
            .upsert_profile(&profile)?;

        Ok(FfiPairedSession {
            environment_id: desc.environment_id,
            label: desc.label,
            url,
            access_token: tok.access_token,
            token_type: tok.token_type,
            expires_at_epoch_secs,
            dpop_private_key_pem: dpop_pem,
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

        let creds = SessionCredentials {
            url,
            expected_environment_id: environment_id.clone(),
            access_token,
            expires_at_epoch_secs,
            dpop_private_key_pem,
            cf_access,
        };

        let _guard = self.runtime.enter();
        let (handle, mut ev_rx) = spawn_supervisor(creds, cached_shell);
        let shutdown = handle.shutdown_signal();
        let cache = Arc::clone(&self.cache);
        let env_for_task = environment_id.clone();
        let observer: Arc<dyn ClientObserver> = Arc::from(observer);

        // Deliver observer callbacks on a dedicated OS thread (NOT a Tokio worker thread)
        // so Swift can safely call back into T3ClientCore from inside any observer callback
        // without triggering `block_on` re-entrancy panics or starving network I/O workers.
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
                                env_for_task.clone(),
                                access_token,
                                expires_at_epoch_secs,
                            );
                        }
                        SupervisorEvent::ShellUpdated { view, snapshot } => {
                            if let Some(snap) = snapshot
                                && let Ok(mut guard) = cache.lock()
                                && can_persist()
                            {
                                let _ = guard.save_shell(
                                    &env_for_task,
                                    &snap,
                                    &last_server_version,
                                    None,
                                );
                            }
                            observer.on_sidebar_updated(view.into());
                        }
                        SupervisorEvent::ThreadUpdated {
                            thread_id,
                            view,
                            persist,
                        } => {
                            if let Some(seed) = persist
                                && let Ok(mut guard) = cache.lock()
                                && can_persist()
                            {
                                let _ = guard.save_thread(
                                    &env_for_task,
                                    &thread_id,
                                    seed.sequence,
                                    &seed.projection,
                                    seed.has_more_history,
                                    seed.history_cursor.as_deref(),
                                    seed.latest_local_turn_ordinal,
                                );
                            }
                            observer.on_thread_updated(view.into());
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
                        SupervisorEvent::TelemetryUpdated(telemetry) => {
                            observer.on_telemetry_updated(telemetry.into());
                        }
                    }
                }
            })
            .map_err(|e| CoreError::Internal {
                message: format!("failed to spawn observer thread: {e}"),
            })?;

        let mut sess = self.session.lock().map_err(lock_err)?;
        *sess = Some(ActiveSession {
            instance: Arc::new(()),
            environment_id,
            handle,
            observer_thread: Some(observer_thread),
        });
        Ok(())
    }

    pub fn disconnect(&self) {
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
        thread_id: String,
    ) -> Result<Arc<PreparedThreadOpen>, CoreError> {
        let target = (environment_id.clone(), thread_id);
        Ok(Arc::new(PreparedThreadOpen(self.bind(&environment_id, target)?)))
    }

    pub fn open_prepared_thread(&self, open: Arc<PreparedThreadOpen>) -> Result<(), CoreError> {
        let (handle, (environment, thread_id)) = self.claim(&open.0)?;
        let cached = self
            .cache
            .lock()
            .map_err(lock_err)?
            .load_thread(&environment, &thread_id)?
            .map(|e| CachedThreadSeed {
                sequence: e.snapshot_sequence,
                projection: e.projection,
                has_more_history: e.has_more_history,
                history_cursor: e.history_cursor,
                latest_local_turn_ordinal: e.latest_local_turn_ordinal,
            });
        self.runtime.block_on(handle.open_thread(thread_id, cached))?;
        Ok(())
    }

    pub fn close_thread(&self, thread_id: String) -> Result<(), CoreError> {
        let handle = self.active_handle()?;
        self.runtime.block_on(handle.close_thread(thread_id))?;
        Ok(())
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
    ) -> Result<(), CoreError> {
        self.execute_write(&action.0).map(|_| ())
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
            None => thread_simple_command("thread.unsnooze", &thread_id),
        };
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn render_markdown(&self, item_id: String, markdown: String) -> Vec<FfiRenderedBlock> {
        let Ok(mut guard) = self.render_cache.lock() else {
            return Vec::new();
        };
        guard
            .get_or_parse(&item_id, &markdown)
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

    pub fn set_thread_runtime_mode(
        &self,
        thread_id: String,
        runtime_mode: String,
    ) -> Result<(), CoreError> {
        let handle = self.active_handle()?;
        let payload = thread_runtime_mode_command(&thread_id, &runtime_mode);
        self.runtime.block_on(handle.dispatch_command(payload))?;
        Ok(())
    }

    pub fn get_full_thread_diff(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<Option<FfiParsedDiff>, CoreError> {
        let (active_env, handle) = self.active_env_and_handle()?;
        if active_env != environment_id {
            return Ok(None);
        }
        let Some(to_turn_count) = self.runtime.block_on(handle.diff_turn_count_for(&thread_id)) else {
            return Ok(None);
        };
        let payload = get_full_thread_diff_payload(&thread_id, to_turn_count);
        let res = self
            .runtime
            .block_on(handle.call_rpc(methods::GET_FULL_THREAD_DIFF, payload))?;
        let mut combined = res
            .get("diff")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some(repos) = res.get("repositories").and_then(Value::as_array) {
            for repo in repos {
                if let Some(rd) = repo.get("diff").and_then(Value::as_str)
                    && !rd.trim().is_empty()
                {
                    if !combined.is_empty() {
                        combined.push('\n');
                    }
                    combined.push_str(rd);
                }
            }
        }
        Ok(Some(parse_unified_diff(&combined).into()))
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

    pub fn prepare_webcodex_read(
        &self,
        environment_id: String,
    ) -> Result<Arc<PreparedWebcodexRead>, CoreError> {
        Ok(Arc::new(PreparedWebcodexRead(self.bind(&environment_id, ())?)))
    }

    pub fn get_webcodex_overview(
        &self,
        read: Arc<PreparedWebcodexRead>,
    ) -> Result<FfiWebCodexOverview, CoreError> {
        let (handle, ()) = self.claim(&read.0)?;
        let status = self
            .runtime
            .block_on(handle.call_rpc(methods::REMOTE_WORKSPACE_GET_STATUS, serde_json::json!({})))?;
        let hub = self
            .runtime
            .block_on(handle.call_rpc(methods::REMOTE_WORKSPACE_HUB_STATUS, serde_json::json!({})))
            .ok();
        let runners_val = self
            .runtime
            .block_on(handle.call_rpc(
                methods::REMOTE_WORKSPACE_HUB_LIST_RUNNERS,
                serde_json::json!({}),
            ))
            .ok();

        let runners = runners_val
            .as_ref()
            .and_then(|v| v.get("runners"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|r| {
                        Some(FfiWebCodexRunner {
                            runner_id: r.get("runnerId")?.as_str()?.to_string(),
                            online: r.get("online").and_then(Value::as_bool).unwrap_or(false),
                            platform: r
                                .get("platform")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            version: r
                                .get("version")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            last_seen_at: r
                                .get("lastSeenAt")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            project_count: r
                                .get("projects")
                                .and_then(Value::as_array)
                                .map_or(0, |p| p.len() as u32),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(FfiWebCodexOverview {
            configured: status
                .get("configured")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            endpoint: status
                .get("endpoint")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            pat_configured: status
                .get("patConfigured")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            hub_state: hub
                .as_ref()
                .and_then(|h| h.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string(),
            hub_version: hub
                .as_ref()
                .and_then(|h| h.get("installedVersion"))
                .and_then(Value::as_str)
                .map(ToString::to_string),
            hub_pid: hub.as_ref().and_then(|h| h.get("pid")).and_then(Value::as_i64),
            last_error: hub
                .as_ref()
                .and_then(|h| h.get("lastError"))
                .and_then(Value::as_str)
                .or_else(|| status.get("configIssue").and_then(Value::as_str))
                .map(ToString::to_string),
            runners,
        })
    }
}

impl T3ClientCore {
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

    fn active_env_and_handle(&self) -> Result<(String, SupervisorHandle), CoreError> {
        self.session
            .lock()
            .map_err(lock_err)?
            .as_ref()
            .map(|s| (s.environment_id.clone(), s.handle.clone()))
            .ok_or(CoreError::NotConnected)
    }

    fn bind<T>(&self, environment_id: &str, payload: T) -> Result<BoundOperation<T>, CoreError> {
        let guard = self.session.lock().map_err(lock_err)?;
        let session = guard
            .as_ref()
            .filter(|s| s.environment_id == environment_id)
            .ok_or(CoreError::NotConnected)?;
        Ok(SessionTicket {
            origin: Arc::clone(&session.instance),
            payload: Mutex::new(Some((session.handle.clone(), payload))),
        })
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
mod scope_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consumed_submissions_cannot_dispatch_again_and_retries_get_fresh_ids() {
        let core = T3ClientCore::new_in_memory().unwrap();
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
        let core = T3ClientCore::new_in_memory().unwrap();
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
            fn on_config_updated(&self, _: Vec<FfiProviderEntry>, _: Vec<FfiQuotaAccount>) {}
            fn on_telemetry_updated(&self, _: FfiHostTelemetry) {}
        }

        let core = T3ClientCore::new_in_memory().unwrap();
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
            core: Arc<T3ClientCore>,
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
            fn on_config_updated(&self, _: Vec<FfiProviderEntry>, _: Vec<FfiQuotaAccount>) {}
            fn on_telemetry_updated(&self, _: FfiHostTelemetry) {}
        }

        let core = T3ClientCore::new_in_memory().unwrap();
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
}
