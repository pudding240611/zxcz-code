use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use zxcz_auth::{AuthClient, AuthError, CloudflareAccessToken, DpopSigner, P256DpopSigner};
use zxcz_proto::{
    ConnectConfig, DEFAULT_RPC_TIMEOUT, ProtoError, RpcConnection, RpcStream, StreamTryRecv,
};
use zxcz_wire::methods;
use zxcz_wire::{
    ServerConfigStreamEvent, ShellSnapshot, ShellStreamItem, SubscribeServerConfigInput,
    SubscribeShellInput, SubscribeThreadInput, ThreadHistoryPage, ThreadStreamItem,
};
use thiserror::Error;
use tokio::sync::{RwLock, mpsc, oneshot, watch};
use tokio::time::Instant;

use crate::config::{
    HostResourceTelemetryView, ProviderCatalogEntry, QuotaAccountView, ServerConfigStore,
    parse_resource_telemetry,
};
use crate::shell::{AttentionEvent, ShellStore, SidebarViewModel};
use crate::thread::{
    CachedThreadSeed, CheckpointTurnSummary, RollbackTarget, ThreadDelta, ThreadDetailViewModel,
    ThreadStore,
    ThreadUpdate, ThreadVisit,
};

const COALESCE_INTERVAL: Duration = Duration::from_millis(16); // ~60 Hz UI push cap
const STREAM_BATCH_LIMIT: usize = 64;
const CACHE_PERSIST_INTERVAL: Duration = Duration::from_secs(2);
const RENEW_BEFORE_EXPIRY_SECS: i64 = 300;
const TOKEN_RENEWAL_CHECK_INTERVAL: Duration = Duration::from_secs(60);
const INITIAL_BACKOFF_MS: u64 = 500;
const MAX_BACKOFF_MS: u64 = 15_000;
const HANDSHAKE_TRANSIENT_RETRY_DELAYS: [Duration; 4] = [
    Duration::from_millis(150),
    Duration::from_millis(350),
    Duration::from_millis(700),
    Duration::from_millis(1200),
];
const SHORT_SESSION_THRESHOLD: Duration = Duration::from_secs(2);
const HEAVY_RPC_TIMEOUT: Duration = Duration::from_secs(180);
const REFRESH_PROVIDERS_RPC_TIMEOUT: Duration = Duration::from_secs(45);
const CLIENT_ACTIVITY_INTERVAL: Duration = Duration::from_secs(25);
const CLIENT_ACTIVITY_RPC_TIMEOUT: Duration = Duration::from_secs(15);
const CLIENT_ACTIVITY_TTL_MS: u64 = 45_000;

fn rpc_timeout_for(method: &str) -> Duration {
    match method {
        "projects.mutate" | "projectClone.start" | "server.runStorageCleanup" => HEAVY_RPC_TIMEOUT,
        methods::SERVER_REFRESH_PROVIDERS
        | "sourceControl.lookupRepository"
        | "profileRoaming.push" => REFRESH_PROVIDERS_RPC_TIMEOUT,
        _ => DEFAULT_RPC_TIMEOUT,
    }
}

/// Format a UTC `SystemTime` as ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`) without external crates.
fn format_utc_iso8601(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm (days since 1970-01-01 -> Y-M-D).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn client_activity_payload(environment_id: &str, client_id: &str, now: SystemTime) -> Value {
    let mut obj = serde_json::Map::new();
    if !environment_id.is_empty() {
        obj.insert("environmentId".into(), Value::String(environment_id.to_string()));
    }
    obj.insert("clientId".into(), Value::String(client_id.to_string()));
    obj.insert("clientKind".into(), Value::String("desktop-renderer".into()));
    obj.insert("visible".into(), Value::Bool(true));
    obj.insert("focused".into(), Value::Bool(true));
    obj.insert("recentlyInteracted".into(), Value::Bool(true));
    obj.insert("appState".into(), Value::String("active".into()));
    obj.insert(
        "scopes".into(),
        serde_json::json!([
            { "type": "provider-status" },
            { "type": "diagnostics" }
        ]),
    );
    obj.insert("ttlMs".into(), Value::from(CLIENT_ACTIVITY_TTL_MS));
    obj.insert("observedAt".into(), Value::String(format_utc_iso8601(now)));
    Value::Object(obj)
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Debug, Error)]
pub enum SyncError {
    #[error("not connected")]
    NotConnected,
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("protocol error: {0}")]
    Proto(#[from] ProtoError),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("supervisor shut down")]
    Shutdown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ConnectionState {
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

#[derive(Debug, Clone)]
pub struct SessionCredentials {
    pub url: String,
    pub expected_environment_id: String,
    pub access_token: String,
    pub expires_at_epoch_secs: Option<i64>,
    pub dpop_private_key_pem: Option<String>,
    pub cf_access: Option<CloudflareAccessToken>,
}

#[derive(Debug, Clone)]
pub enum SupervisorEvent {
    ConnectionChanged(ConnectionState),
    TokenRenewed {
        access_token: String,
        expires_at_epoch_secs: Option<i64>,
    },
    ShellUpdated {
        view: SidebarViewModel,
        snapshot: Option<ShellSnapshot>,
    },
    ThreadUpdated {
        thread_id: String,
        view: ThreadDetailViewModel,
        persist: Option<CachedThreadSeed>,
    },
    ThreadDelta {
        thread_id: String,
        delta: ThreadDelta,
        persist: Option<CachedThreadSeed>,
    },
    ConfigUpdated {
        providers: Vec<ProviderCatalogEntry>,
        quota_accounts: Vec<QuotaAccountView>,
    },
    KeybindingsUpdated(Vec<crate::config::ResolvedKeybindingRuleView>),
    SessionPermissionsUpdated(Vec<String>),
    TelemetryUpdated(HostResourceTelemetryView),
    AttentionEvents(Vec<AttentionEvent>),
}

type ThreadSlot = Arc<RwLock<Option<ThreadStore>>>;
type ThreadSlots = [ThreadSlot; 2];
const PRIMARY: usize = 0;
const SECONDARY: usize = 1;

enum ControlMsg {
    SelectThread {
        slot: usize,
        visit: ThreadVisit,
        target: Option<(String, Option<CachedThreadSeed>)>,
    },
    LoadOlderHistory {
        slot: usize,
        thread_id: String,
        cursor: String,
        reply: oneshot::Sender<Result<bool, SyncError>>,
    },
    CallRpc {
        deadline: Instant,
        method: String,
        payload: Value,
        reply: oneshot::Sender<Result<Value, SyncError>>,
    },
    #[allow(dead_code)]
    CallRpcRawJson {
        deadline: Instant,
        method: String,
        payload_json: String,
        reply: oneshot::Sender<Result<String, SyncError>>,
    },
    OpenStream {
        method: String,
        payload: Value,
        reply: oneshot::Sender<Result<RpcStream, SyncError>>,
    },
    ReconnectNow,
    Shutdown,
}

#[derive(Clone)]
pub struct VisitTracker {
    visits: [Arc<Mutex<u64>>; 2],
}

impl VisitTracker {
    pub fn is_current(&self, visit_id: u64) -> bool {
        visit_id != 0
            && self
                .visits
                .iter()
                .any(|clock| *clock.lock().unwrap_or_else(|e| e.into_inner()) == visit_id)
    }
}

#[derive(Clone)]
pub struct SupervisorHandle {
    tx: mpsc::Sender<ControlMsg>,
    visits: [Arc<Mutex<u64>>; 2],
    shutdown_tx: watch::Sender<bool>,
    state: Arc<RwLock<ConnectionState>>,
    shell: Arc<RwLock<ShellStore>>,
    threads: ThreadSlots,
}

impl SupervisorHandle {
    pub fn visit_tracker(&self) -> VisitTracker {
        VisitTracker {
            visits: self.visits.clone(),
        }
    }
    pub async fn connection_state(&self) -> ConnectionState {
        self.state.read().await.clone()
    }

    pub async fn sidebar_view(&self) -> SidebarViewModel {
        self.shell.read().await.view_model()
    }

    pub async fn active_thread_view(&self) -> Option<ThreadDetailViewModel> {
        self.threads[PRIMARY].read().await.as_ref()
            .filter(|store| store.visit.as_ref().is_some_and(ThreadVisit::is_current))
            .map(ThreadStore::view_model)
    }

    pub async fn diff_turn_count_for(&self, thread_id: &str) -> Option<u64> {
        for slot in &self.threads {
            let guard = slot.read().await;
            if let Some(count) = guard.as_ref()
                .filter(|store| store.visit.as_ref().is_some_and(ThreadVisit::is_current))
                .and_then(|store| store.diff_turn_count_for(thread_id))
            {
                return Some(count);
            }
        }
        None
    }

    pub async fn checkpoint_turns_for(&self, thread_id: &str) -> Vec<CheckpointTurnSummary> {
        for slot in &self.threads {
            let guard = slot.read().await;
            if let Some(turns) = guard
                .as_ref()
                .filter(|store| store.visit.as_ref().is_some_and(ThreadVisit::is_current))
                .map(|store| store.checkpoint_turns_for(thread_id))
                .filter(|turns| !turns.is_empty())
            {
                return turns;
            }
        }
        Vec::new()
    }

    pub async fn rollback_target_for_run(
        &self,
        thread_id: &str,
        run_id: &str,
    ) -> Option<RollbackTarget> {
        for slot in &self.threads {
            let guard = slot.read().await;
            if let Some(target) = guard
                .as_ref()
                .filter(|store| store.visit.as_ref().is_some_and(ThreadVisit::is_current))
                .and_then(|store| store.rollback_target_for_run(thread_id, run_id))
            {
                return Some(target);
            }
        }
        None
    }

    pub fn reserve_thread_visit(&self) -> ThreadVisit {
        ThreadVisit::reserve(&self.visits[PRIMARY])
    }

    pub fn reserve_secondary_visit(&self) -> ThreadVisit {
        ThreadVisit::reserve(&self.visits[SECONDARY])
    }

    pub fn reserve_secondary_close(&self, expected: u64) -> Option<ThreadVisit> {
        ThreadVisit::reserve_checked(&self.visits[SECONDARY], Some(expected))
    }

    pub async fn select_thread(
        &self,
        visit: ThreadVisit,
        target: Option<(String, Option<CachedThreadSeed>)>,
    ) -> Result<(), SyncError> {
        let slot = self.visits.iter().position(|clock| visit.belongs_to(clock))
            .ok_or(SyncError::NotConnected)?;
        if visit.is_current() {
            self.tx.send(ControlMsg::SelectThread { slot, visit, target }).await
                .map_err(|_| SyncError::Shutdown)?;
        }
        Ok(())
    }

    pub async fn load_older_history(
        &self,
        thread_id: String,
        cursor: String,
        secondary: bool,
    ) -> Result<bool, SyncError> {
        let (tx, rx) = oneshot::channel();
        let slot = if secondary { SECONDARY } else { PRIMARY };
        self.tx
            .send(ControlMsg::LoadOlderHistory {
                slot,
                thread_id,
                cursor,
                reply: tx,
            })
            .await
            .map_err(|_| SyncError::Shutdown)?;
        rx.await.map_err(|_| SyncError::Shutdown)?
    }

    pub async fn dispatch_command(&self, command: Value) -> Result<Value, SyncError> {
        self.call_rpc(methods::DISPATCH_COMMAND, command).await
    }

    pub async fn force_stop_thread(
        &self,
        thread_id: &str,
        run_id: Option<&str>,
    ) -> Result<zxcz_wire::ForceStopThreadResult, SyncError> {
        let input = zxcz_wire::ForceStopThreadInput {
            thread_id: thread_id.to_string(),
            run_id: run_id.map(ToString::to_string),
        };
        let payload = serde_json::to_value(&input)?;
        let res = self.call_rpc(methods::FORCE_STOP_THREAD, payload).await?;
        Ok(serde_json::from_value(res)?)
    }

    pub async fn get_diff_preview(
        &self,
        input: zxcz_wire::ReviewDiffPreviewInput,
    ) -> Result<zxcz_wire::ReviewDiffPreviewResult, SyncError> {
        let payload = serde_json::to_value(&input)?;
        let res = self.call_rpc(methods::REVIEW_GET_DIFF_PREVIEW, payload).await?;
        Ok(serde_json::from_value(res)?)
    }

    pub async fn call_rpc(&self, method: &str, payload: Value) -> Result<Value, SyncError> {
        let deadline = Instant::now() + rpc_timeout_for(method);
        let mut shutdown = self.shutdown_signal();
        let response = async {
            let (reply, received) = oneshot::channel();
            self.tx
                .send(ControlMsg::CallRpc {
                    deadline,
                    method: method.to_string(),
                    payload,
                    reply,
                })
                .await
                .map_err(|_| SyncError::Shutdown)?;
            received.await.map_err(|_| {
                if *self.shutdown_tx.borrow() {
                    SyncError::Shutdown
                } else {
                    SyncError::Proto(ProtoError::Closed)
                }
            })?
        };
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|done| *done) => Err(SyncError::Shutdown),
            res = tokio::time::timeout_at(deadline, response) => res.map_err(|_| ProtoError::RpcTimeout)?,
        }
    }

    #[cfg(any(debug_assertions, test))]
    pub async fn call_rpc_json(&self, method: &str, payload_json: &str) -> Result<String, SyncError> {
        let _: Box<RawValue> = serde_json::from_str(payload_json)?;
        let deadline = Instant::now() + rpc_timeout_for(method);
        let mut shutdown = self.shutdown_signal();
        let response = async {
            let (reply, received) = oneshot::channel();
            self.tx
                .send(ControlMsg::CallRpcRawJson {
                    deadline,
                    method: method.to_string(),
                    payload_json: payload_json.to_string(),
                    reply,
                })
                .await
                .map_err(|_| SyncError::Shutdown)?;
            received.await.map_err(|_| {
                if *self.shutdown_tx.borrow() {
                    SyncError::Shutdown
                } else {
                    SyncError::Proto(ProtoError::Closed)
                }
            })?
        };
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|done| *done) => Err(SyncError::Shutdown),
            res = tokio::time::timeout_at(deadline, response) => res.map_err(|_| ProtoError::RpcTimeout)?,
        }
    }

    pub async fn open_stream(&self, method: &str, payload: Value) -> Result<RpcStream, SyncError> {
        let deadline = Instant::now() + DEFAULT_RPC_TIMEOUT;
        let mut shutdown = self.shutdown_signal();
        let response = async {
            let (reply, received) = oneshot::channel();
            self.tx
                .send(ControlMsg::OpenStream {
                    method: method.to_string(),
                    payload,
                    reply,
                })
                .await
                .map_err(|_| SyncError::Shutdown)?;
            received.await.map_err(|_| SyncError::Shutdown)?
        };
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|done| *done) => Err(SyncError::Shutdown),
            res = tokio::time::timeout_at(deadline, response) => res.map_err(|_| ProtoError::RpcTimeout)?,
        }
    }

    pub async fn reconnect_now(&self) -> Result<(), SyncError> {
        self.tx
            .send(ControlMsg::ReconnectNow)
            .await
            .map_err(|_| SyncError::Shutdown)
    }

    pub fn shutdown_signal(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    pub fn request_shutdown(&self) {
        self.shutdown_tx.send_replace(true);
    }
}

async fn next_control(
    control: &mut mpsc::Receiver<ControlMsg>,
    shutdown: &mut watch::Receiver<bool>,
) -> Option<ControlMsg> {
    tokio::select! {
        biased;
        _ = shutdown.wait_for(|done| *done) => Some(ControlMsg::Shutdown),
        msg = control.recv() => msg,
    }
}

pub fn spawn_supervisor(
    creds: SessionCredentials,
    cached_shell: Option<ShellSnapshot>,
) -> (SupervisorHandle, mpsc::Receiver<SupervisorEvent>) {
    let (ctrl_tx, ctrl_rx) = mpsc::channel(64);
    let (ev_tx, ev_rx) = mpsc::channel(128);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let initial_shell = match cached_shell {
        Some(snap) => ShellStore::from_cached(snap),
        None => ShellStore::new(),
    };

    let state = Arc::new(RwLock::new(ConnectionState::Disconnected));
    let shell = Arc::new(RwLock::new(initial_shell));
    let threads: ThreadSlots = std::array::from_fn(|_| Arc::new(RwLock::new(None)));

    let handle = SupervisorHandle {
        tx: ctrl_tx,
        visits: Default::default(),
        shutdown_tx,
        state: Arc::clone(&state),
        shell: Arc::clone(&shell),
        threads: threads.clone(),
    };

    tokio::spawn(run_supervisor(
        creds,
        ctrl_rx,
        shutdown_rx,
        ev_tx,
        state,
        shell,
        threads,
    ));

    (handle, ev_rx)
}

fn now_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

async fn set_conn_state(
    state: &Arc<RwLock<ConnectionState>>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    next: ConnectionState,
) {
    let mut guard = state.write().await;
    if *guard != next {
        *guard = next.clone();
        drop(guard);
        let _ = ev_tx.send(SupervisorEvent::ConnectionChanged(next)).await;
    }
}

async fn maybe_renew_token(
    creds: &mut SessionCredentials,
    auth: &AuthClient,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    force: bool,
) -> Result<(), AuthError> {
    let Some(pem) = creds.dpop_private_key_pem.as_deref() else {
        return Ok(());
    };
    let should_renew = force
        || creds
            .expires_at_epoch_secs
            .is_some_and(|exp| exp - now_epoch_secs() <= RENEW_BEFORE_EXPIRY_SECS);
    if !should_renew {
        return Ok(());
    }
    let signer = P256DpopSigner::from_pkcs8_pem(pem)?;
    let renewed = auth.renew_dpop_token(&creds.access_token, &signer).await?;
    creds.access_token = renewed.access_token.clone();
    creds.expires_at_epoch_secs = renewed
        .expires_in
        .map(|secs| now_epoch_secs() + secs as i64);
    let _ = ev_tx
        .send(SupervisorEvent::TokenRenewed {
            access_token: creds.access_token.clone(),
            expires_at_epoch_secs: creds.expires_at_epoch_secs,
        })
        .await;
    Ok(())
}

async fn renew_shared_token(
    creds: &Arc<tokio::sync::Mutex<SessionCredentials>>,
    auth: &AuthClient,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    expected_token: Option<&str>,
    force: bool,
) -> Result<(String, Option<String>), AuthError> {
    let creds = Arc::clone(creds);
    let auth = auth.clone();
    let ev_tx = ev_tx.clone();
    let expected_token = expected_token.map(str::to_owned);
    // Spawn onto the runtime so caller cancellation (e.g. session close) cannot
    // drop an in-flight non-idempotent POST /oauth/token before the rotated token
    // is stored in `creds` and persisted via `SupervisorEvent::TokenRenewed`.
    tokio::spawn(async move {
        let mut guard = creds.lock().await;
        let should_call = match expected_token.as_deref() {
            Some(prev) => guard.access_token == prev,
            None => true,
        };
        if should_call {
            maybe_renew_token(&mut guard, &auth, &ev_tx, force).await?;
        }
        Ok((guard.access_token.clone(), guard.dpop_private_key_pem.clone()))
    })
    .await
    .unwrap_or_else(|e| Err(AuthError::InvalidResponse(format!("token renewal task failed: {e}"))))
}

async fn fetch_thread_history_with_renewal(
    auth: &AuthClient,
    creds: &Arc<tokio::sync::Mutex<SessionCredentials>>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    thread_id: &str,
    cursor: &str,
) -> Result<ThreadHistoryPage, SyncError> {
    let (access_token, dpop_pem) = match renew_shared_token(creds, auth, ev_tx, None, false).await {
        Ok(pair) => pair,
        Err(err) => {
            tracing::warn!(
                error = %err,
                "proactive DPoP renewal before history fetch failed; trying current token"
            );
            let guard = creds.lock().await;
            (guard.access_token.clone(), guard.dpop_private_key_pem.clone())
        }
    };
    let signer = match dpop_pem.as_deref() {
        Some(pem) => Some(P256DpopSigner::from_pkcs8_pem(pem)?),
        None => None,
    };
    let signer_ref: Option<&dyn DpopSigner> = signer.as_ref().map(|s| s as &dyn DpopSigner);

    match auth
        .fetch_thread_history_page(thread_id, cursor, &access_token, signer_ref)
        .await
    {
        Ok(page) => Ok(page),
        Err(AuthError::Rejected { status: 401, .. }) if signer_ref.is_some() => {
            let (refreshed_token, _) =
                renew_shared_token(creds, auth, ev_tx, Some(&access_token), true).await?;
            Ok(auth
                .fetch_thread_history_page(thread_id, cursor, &refreshed_token, signer_ref)
                .await?)
        }
        Err(err) => Err(SyncError::Auth(err)),
    }
}

struct EstablishedConnection {
    conn: RpcConnection,
    cfg_stream: RpcStream,
    config_store: ServerConfigStore,
    env_id: String,
    server_version: String,
    session_permissions: Vec<String>,
}

async fn establish_connection(
    creds: &mut SessionCredentials,
    cached_auth: &mut Option<AuthClient>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    state: &Arc<RwLock<ConnectionState>>,
) -> Result<EstablishedConnection, SyncError> {
    set_conn_state(state, ev_tx, ConnectionState::Connecting).await;
    if cached_auth.is_none() {
        *cached_auth = Some(AuthClient::new(&creds.url, creds.cf_access.clone())?);
    }
    let auth = cached_auth.as_ref().expect("auth client initialized");

    // Proactive DPoP renewal before connecting if close to expiry.
    if let Err(err) = maybe_renew_token(creds, auth, ev_tx, false).await {
        tracing::warn!(error = %err, "proactive DPoP renewal failed; trying current token");
    }

    let signer = match creds.dpop_private_key_pem.as_deref() {
        Some(pem) => Some(P256DpopSigner::from_pkcs8_pem(pem)?),
        None => None,
    };
    let signer_ref: Option<&dyn DpopSigner> = signer.as_ref().map(|s| s as &dyn DpopSigner);

    // Fetch WS ticket first, then query /api/auth/session sequentially on the same AuthClient so
    // the second request reuses the warm TLS keep-alive socket instead of opening a second cold
    // TLS handshake through local TUN/proxy hops.
    let ws_url = match auth.resolve_ws_url(&creds.access_token, signer_ref).await {
        Ok(url) => url,
        Err(AuthError::Rejected { status: 401, .. }) if creds.dpop_private_key_pem.is_some() => {
            // Token expired on server -> attempt one in-place DPoP renewal before surfacing AuthRequired.
            maybe_renew_token(creds, auth, ev_tx, true).await?;
            auth.resolve_ws_url(&creds.access_token, signer_ref).await?
        }
        Err(err) => return Err(SyncError::Auth(err)),
    };
    let session_res = auth.fetch_session_state(&creds.access_token, signer_ref).await;

    let session_permissions = match session_res {
        Ok(session) => session.effective_permissions(),
        Err(err) => {
            tracing::warn!(error = %err, "failed to read /api/auth/session; defaulting to read-only permissions");
            Vec::new()
        }
    };

    set_conn_state(state, ev_tx, ConnectionState::Handshaking).await;
    let mut current_ws_url = ws_url;
    let mut retry_idx = 0usize;
    let conn = loop {
        let mut cfg = ConnectConfig::new(current_ws_url.to_string());
        cfg.extra_headers = auth.ws_gateway_headers(&current_ws_url);
        match RpcConnection::connect(cfg).await {
            Ok(conn) => break conn,
            Err(err)
                if err.is_transient_transport()
                    && retry_idx < HANDSHAKE_TRANSIENT_RETRY_DELAYS.len() =>
            {
                // Fake-IP TUN proxies and Cloudflare edge hops occasionally reset the initial TCP/TLS
                // handshake with EPIPE (Broken pipe) or ECONNRESET. Retry briefly with a fresh WS
                // ticket before surfacing a reconnect backoff to the UI.
                let delay = HANDSHAKE_TRANSIENT_RETRY_DELAYS[retry_idx];
                retry_idx += 1;
                tracing::info!(attempt = retry_idx, error = %err, "transient websocket handshake error; retrying");
                tokio::time::sleep(delay).await;
                current_ws_url = auth.resolve_ws_url(&creds.access_token, signer_ref).await?;
            }
            Err(err) => return Err(SyncError::Proto(err)),
        }
    };

    let mut cfg_stream = conn
        .subscribe_raw(
            methods::SUBSCRIBE_SERVER_CONFIG,
            serde_json::to_value(SubscribeServerConfigInput {
                usage_limit_sources: Some(true),
                usage_limits_command: Some(true),
            })?,
        )
        .await?;

    let mut config_store = ServerConfigStore::default();
    let (env_id, server_version) = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let Some(item) = cfg_stream.next().await else {
                return Err(SyncError::Proto(ProtoError::Closed));
            };
            let ev = ServerConfigStreamEvent::from_raw(item?)?;
            config_store.apply_event(&ev);
            if let ServerConfigStreamEvent::Snapshot { config, .. } = ev {
                if !creds.expected_environment_id.is_empty()
                    && config.environment.environment_id != creds.expected_environment_id
                {
                    return Err(SyncError::Auth(AuthError::InvalidResponse(format!(
                        "environmentId mismatch: expected {}, got {}",
                        creds.expected_environment_id, config.environment.environment_id
                    ))));
                }
                return Ok((
                    config.environment.environment_id,
                    config.environment.server_version,
                ));
            }
        }
    })
    .await
    .map_err(|_| SyncError::Proto(ProtoError::Transport("server config handshake timed out after 20s".to_string())))??;

    Ok(EstablishedConnection {
        conn,
        cfg_stream,
        config_store,
        env_id,
        server_version,
        session_permissions,
    })
}

async fn run_supervisor(
    creds: SessionCredentials,
    mut ctrl_rx: mpsc::Receiver<ControlMsg>,
    mut shutdown_rx: watch::Receiver<bool>,
    ev_tx: mpsc::Sender<SupervisorEvent>,
    state: Arc<RwLock<ConnectionState>>,
    shell: Arc<RwLock<ShellStore>>,
    threads: ThreadSlots,
) {
    let creds = Arc::new(tokio::sync::Mutex::new(creds));
    // Emit initial cached shell view immediately for instant cold-start rendering.
    {
        let guard = shell.read().await;
        if guard.snapshot().is_some() {
            let _ = ev_tx
                .send(SupervisorEvent::ShellUpdated {
                    view: guard.view_model(),
                    snapshot: None,
                })
                .await;
        }
    }

    let mut attempt: u32 = 0;
    let mut cached_auth: Option<AuthClient> = None;

    'outer: loop {
        if *shutdown_rx.borrow() {
            set_conn_state(&state, &ev_tx, ConnectionState::Disconnected).await;
            break 'outer;
        }
        let connect_result = tokio::select! {
            _ = shutdown_rx.changed() => {
                set_conn_state(&state, &ev_tx, ConnectionState::Disconnected).await;
                break 'outer;
            }
            res = async {
                let mut guard = creds.lock().await;
                establish_connection(&mut guard, &mut cached_auth, &ev_tx, &state).await
            } => res,
        };
        match connect_result {
            Ok(EstablishedConnection {
                conn,
                mut cfg_stream,
                mut config_store,
                env_id,
                server_version,
                session_permissions,
            }) => {
                set_conn_state(
                    &state,
                    &ev_tx,
                    ConnectionState::Live {
                        environment_id: env_id.clone(),
                        server_version,
                    },
                )
                .await;

                let _ = ev_tx
                    .send(SupervisorEvent::SessionPermissionsUpdated(session_permissions))
                    .await;

                let _ = ev_tx
                    .send(SupervisorEvent::ConfigUpdated {
                        providers: config_store.providers(),
                        quota_accounts: config_store.quota_accounts(),
                    })
                    .await;

                let _ = ev_tx
                    .send(SupervisorEvent::KeybindingsUpdated(config_store.keybindings()))
                    .await;

                // Keep serverConfig stream drained and emit live provider/quota/keybinding updates.
                let cfg_ev_tx = ev_tx.clone();
                let cfg_task = tokio::spawn(async move {
                    while let Some(res) = cfg_stream.next().await {
                        match res {
                            Ok(raw) => {
                                if let Ok(ev) = ServerConfigStreamEvent::from_raw(raw)
                                    && config_store.apply_event(&ev)
                                {
                                    match ev {
                                        ServerConfigStreamEvent::KeybindingsUpdated { .. } => {
                                            let _ = cfg_ev_tx
                                                .send(SupervisorEvent::KeybindingsUpdated(
                                                    config_store.keybindings(),
                                                ))
                                                .await;
                                        }
                                        ServerConfigStreamEvent::Snapshot { .. } => {
                                            let _ = cfg_ev_tx
                                                .send(SupervisorEvent::ConfigUpdated {
                                                    providers: config_store.providers(),
                                                    quota_accounts: config_store.quota_accounts(),
                                                })
                                                .await;
                                            let _ = cfg_ev_tx
                                                .send(SupervisorEvent::KeybindingsUpdated(
                                                    config_store.keybindings(),
                                                ))
                                                .await;
                                        }
                                        _ => {
                                            let _ = cfg_ev_tx
                                                .send(SupervisorEvent::ConfigUpdated {
                                                    providers: config_store.providers(),
                                                    quota_accounts: config_store.quota_accounts(),
                                                })
                                                .await;
                                        }
                                    }
                                }
                            }
                            Err(_) => break,
                        }
                    }
                });

                // Optional host resource telemetry stream (silently stops if unsupported/denied).
                let tel_conn = conn.clone();
                let tel_ev_tx = ev_tx.clone();
                let telemetry_task = tokio::spawn(async move {
                    let Ok(mut stream) = tel_conn
                        .subscribe_raw(methods::SUBSCRIBE_RESOURCE_TELEMETRY, serde_json::json!({}))
                        .await
                    else {
                        return;
                    };
                    while let Some(res) = stream.next().await {
                        match res {
                            Ok(raw) => {
                                if let Ok(val) = serde_json::from_str::<Value>(raw.get())
                                    && let Some(view) = parse_resource_telemetry(&val)
                                {
                                    let _ = tel_ev_tx
                                        .send(SupervisorEvent::TelemetryUpdated(view))
                                        .await;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                });

                // Keep the server's BackgroundPolicy leases alive for provider-status & diagnostics
                // while this desktop client is connected so CPA & provider usage limits keep
                // refreshing automatically on the server (matching Web's backgroundActivityReporter).
                let activity_conn = conn.clone();
                let activity_env_id = env_id.clone();
                let activity_client_id = format!(
                    "macos-desktop-{}-{}",
                    std::process::id(),
                    SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0)
                );
                let activity_task = tokio::spawn(async move {
                    let mut ticker = tokio::time::interval(CLIENT_ACTIVITY_INTERVAL);
                    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    loop {
                        ticker.tick().await;
                        let payload = client_activity_payload(
                            &activity_env_id,
                            &activity_client_id,
                            SystemTime::now(),
                        );
                        let deadline = Instant::now() + CLIENT_ACTIVITY_RPC_TIMEOUT;
                        match activity_conn
                            .call_raw_until(methods::SERVER_REPORT_CLIENT_ACTIVITY, payload, deadline)
                            .await
                        {
                            Ok(_) => {}
                            Err(ProtoError::Closed) => break,
                            Err(ProtoError::RpcFailure(msg))
                                if msg.contains("Unknown")
                                    || msg.contains("not found")
                                    || msg.contains("Forbidden")
                                    || msg.contains("Unauthorized") =>
                            {
                                tracing::debug!(error = %msg, "stopping client activity lease heartbeat");
                                break;
                            }
                            Err(err) => {
                                tracing::debug!(error = %err, "client activity heartbeat failed; will retry");
                            }
                        }
                    }
                });

                // Run the active session until socket drop, reconnect request, or shutdown.
                let session_started = Instant::now();
                let auth_client = cached_auth.as_ref().expect("auth client initialized");
                let outcome = run_connected_session(
                    &conn,
                    auth_client,
                    &creds,
                    &mut ctrl_rx,
                    &mut shutdown_rx,
                    &ev_tx,
                    &shell,
                    &threads,
                )
                .await;
                let session_duration = session_started.elapsed();

                cfg_task.abort();
                telemetry_task.abort();
                activity_task.abort();
                {
                    shell.write().await.mark_disconnected();
                    // Publish the stale detail views before any later Live handshake.
                    // Reopening a socket does not make a previous approval current.
                    for slot in &threads {
                        if let Some(t) = slot.write().await.as_mut() {
                            t.mark_disconnected();
                        }
                        publish_thread_update(slot, &ev_tx, false).await;
                    }
                }

                match outcome {
                    SessionEnd::Shutdown => {
                        set_conn_state(&state, &ev_tx, ConnectionState::Disconnected).await;
                        break 'outer;
                    }
                    SessionEnd::Reconnect(reason) => {
                        let is_manual = reason == "manual reconnect";
                        attempt = 0;
                        set_conn_state(
                            &state,
                            &ev_tx,
                            ConnectionState::Reconnecting {
                                attempt: 1,
                                backoff_ms: INITIAL_BACKOFF_MS,
                                reason,
                            },
                        )
                        .await;
                        if !is_manual && session_duration < SHORT_SESSION_THRESHOLD {
                            let sleep = tokio::time::sleep(Duration::from_millis(INITIAL_BACKOFF_MS));
                            tokio::pin!(sleep);
                            loop {
                                tokio::select! {
                                    _ = &mut sleep => break,
                                    msg = next_control(&mut ctrl_rx, &mut shutdown_rx) => {
                                        match msg {
                                            Some(ControlMsg::Shutdown) | None => {
                                                set_conn_state(&state, &ev_tx, ConnectionState::Disconnected).await;
                                                break 'outer;
                                            }
                                            Some(ControlMsg::ReconnectNow) => break,
                                            Some(ControlMsg::SelectThread { slot, visit, target }) => {
                                                apply_selection(&threads[slot], &ev_tx, &visit, target, || ()).await;
                                            }
                                            Some(ControlMsg::LoadOlderHistory { reply, .. }) => {
                                                let _ = reply.send(Err(SyncError::NotConnected));
                                            }
                                            Some(ControlMsg::CallRpc { reply, .. }) => {
                                                let _ = reply.send(Err(SyncError::NotConnected));
                                            }
                                            Some(ControlMsg::CallRpcRawJson { reply, .. }) => {
                                                let _ = reply.send(Err(SyncError::NotConnected));
                                            }
                                            Some(ControlMsg::OpenStream { reply, .. }) => {
                                                let _ = reply.send(Err(SyncError::NotConnected));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Err(SyncError::Auth(AuthError::CfAccessBlocked { status }))
            | Err(SyncError::Proto(ProtoError::CfAccessBlocked { status })) => {
                set_conn_state(&state, &ev_tx, ConnectionState::CfAccessBlocked { status }).await;
                if wait_for_manual_retry_or_shutdown(&mut ctrl_rx, &mut shutdown_rx, &threads, &ev_tx).await {
                    break 'outer;
                }
            }
            Err(SyncError::Auth(AuthError::Rejected { status: 401 | 403, detail })) => {
                set_conn_state(
                    &state,
                    &ev_tx,
                    ConnectionState::AuthRequired { reason: detail },
                )
                .await;
                if wait_for_manual_retry_or_shutdown(&mut ctrl_rx, &mut shutdown_rx, &threads, &ev_tx).await {
                    break 'outer;
                }
            }
            Err(err) => {
                attempt = attempt.saturating_add(1);
                let backoff_ms =
                    (INITIAL_BACKOFF_MS.saturating_mul(1u64 << attempt.min(5))).min(MAX_BACKOFF_MS);
                set_conn_state(
                    &state,
                    &ev_tx,
                    ConnectionState::Reconnecting {
                        attempt,
                        backoff_ms,
                        reason: err.to_string(),
                    },
                )
                .await;

                let sleep = tokio::time::sleep(Duration::from_millis(backoff_ms));
                tokio::pin!(sleep);
                loop {
                    tokio::select! {
                        _ = &mut sleep => break,
                        msg = next_control(&mut ctrl_rx, &mut shutdown_rx) => {
                            match msg {
                                Some(ControlMsg::Shutdown) | None => {
                                    set_conn_state(&state, &ev_tx, ConnectionState::Disconnected).await;
                                    break 'outer;
                                }
                                Some(ControlMsg::ReconnectNow) => break,
                                Some(ControlMsg::SelectThread { slot, visit, target }) => {
                                    apply_selection(&threads[slot], &ev_tx, &visit, target, || ()).await;
                                }
                                Some(ControlMsg::LoadOlderHistory { reply, .. }) => {
                                    let _ = reply.send(Err(SyncError::NotConnected));
                                }
                                Some(ControlMsg::CallRpc { reply, .. }) => {
                                    let _ = reply.send(Err(SyncError::NotConnected));
                                }
                                Some(ControlMsg::CallRpcRawJson { reply, .. }) => {
                                    let _ = reply.send(Err(SyncError::NotConnected));
                                }
                                Some(ControlMsg::OpenStream { reply, .. }) => {
                                    let _ = reply.send(Err(SyncError::NotConnected));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

async fn wait_for_manual_retry_or_shutdown(
    ctrl_rx: &mut mpsc::Receiver<ControlMsg>,
    shutdown_rx: &mut watch::Receiver<bool>,
    threads: &ThreadSlots,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
) -> bool {
    while let Some(msg) = next_control(ctrl_rx, shutdown_rx).await {
        match msg {
            ControlMsg::Shutdown => return true,
            ControlMsg::ReconnectNow => return false,
            ControlMsg::SelectThread { slot, visit, target } => {
                apply_selection(&threads[slot], ev_tx, &visit, target, || ()).await;
            }
            ControlMsg::LoadOlderHistory { reply, .. } => {
                let _ = reply.send(Err(SyncError::NotConnected));
            }
            ControlMsg::CallRpc { reply, .. } => {
                let _ = reply.send(Err(SyncError::NotConnected));
            }
            ControlMsg::CallRpcRawJson { reply, .. } => {
                let _ = reply.send(Err(SyncError::NotConnected));
            }
            ControlMsg::OpenStream { reply, .. } => {
                let _ = reply.send(Err(SyncError::NotConnected));
            }
        }
    }
    true
}

async fn apply_selection<S>(
    active_thread: &Arc<RwLock<Option<ThreadStore>>>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    visit: &ThreadVisit,
    target: Option<(String, Option<CachedThreadSeed>)>,
    take_subscription: impl FnOnce() -> S,
) -> Option<S> {
    if !visit.is_current() { return None; }
    let mut store = target.map(|(id, seed)| {
        let mut store = match seed {
            Some(seed) => ThreadStore::from_cached(id, seed),
            None => ThreadStore::new(id),
        };
        store.visit = Some(visit.clone());
        store
    });
    let view = store.as_mut().map(ThreadStore::take_snapshot_view);
    let mut slot = active_thread.write().await;
    let (previous, subscription) = visit.commit(|| {
        (std::mem::replace(&mut *slot, store), take_subscription())
    })?;
    drop(slot);
    drop(previous);
    if let Some(view) = view {
        let _ = ev_tx.send(SupervisorEvent::ThreadUpdated {
            thread_id: view.thread_id.clone(), view, persist: None,
        }).await;
    }
    Some(subscription)
}

enum SessionEnd {
    Shutdown,
    Reconnect(String),
}

async fn subscribe_shell_stream(
    conn: &RpcConnection,
    shell: &Arc<RwLock<ShellStore>>,
    force_full: bool,
) -> Result<RpcStream, SyncError> {
    let after_sequence = {
        let mut guard = shell.write().await;
        guard.mark_synchronizing();
        if force_full {
            None
        } else {
            guard.snapshot_sequence()
        }
    };
    let stream = conn
        .subscribe_raw(
            methods::SUBSCRIBE_SHELL,
            serde_json::to_value(SubscribeShellInput {
                after_sequence,
                request_completion_marker: Some(true),
            })?,
        )
        .await?;
    Ok(stream)
}

async fn publish_thread_update(
    slot: &ThreadSlot,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    persist: bool,
) {
    let payload = {
        let mut guard = slot.write().await;
        guard
            .as_mut()
            .filter(|t| t.visit.as_ref().is_some_and(ThreadVisit::is_current))
            .and_then(|t| {
                let seed = if persist { build_cached_seed(t) } else { None };
                match t.take_update() {
                    Some(ThreadUpdate::Snapshot(view)) => Some(SupervisorEvent::ThreadUpdated {
                        thread_id: t.thread_id().to_string(),
                        view,
                        persist: seed,
                    }),
                    Some(ThreadUpdate::Delta(delta)) => Some(SupervisorEvent::ThreadDelta {
                        thread_id: t.thread_id().to_string(),
                        delta,
                        persist: seed,
                    }),
                    None => seed.map(|seed| SupervisorEvent::ThreadDelta {
                        thread_id: t.thread_id().to_string(),
                        delta: ThreadDelta::empty(
                            t.visit.as_ref().map_or(0, ThreadVisit::id),
                            t.thread_id().to_string(),
                        ),
                        persist: Some(seed),
                    }),
                }
            })
    };
    if let Some(payload) = payload {
        let _ = ev_tx.send(payload).await;
    }
}

async fn subscribe_thread_stream(
    conn: &RpcConnection,
    active_thread: &Arc<RwLock<Option<ThreadStore>>>,
    force_full: bool,
    current: &mut Option<RpcStream>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
) -> Result<(), SyncError> {
    let (thread_id, after_sequence, visit) = {
        let mut guard = active_thread.write().await;
        let Some(store) = guard.as_mut() else {
            return Ok(());
        };
        let Some(visit) = store.visit.clone().filter(ThreadVisit::is_current) else {
            return Ok(());
        };
        store.mark_synchronizing();
        if force_full {
            store.mark_needs_full_snapshot();
        }
        let after_sequence = if force_full {
            None
        } else {
            store.last_sequence()
        };
        (store.thread_id().to_string(), after_sequence, visit)
    };
    publish_thread_update(active_thread, ev_tx, false).await;
    if !visit.is_current() {
        return Ok(());
    }
    let stream = conn
        .subscribe_raw(
            methods::SUBSCRIBE_THREAD,
            serde_json::to_value(SubscribeThreadInput {
                thread_id,
                after_sequence,
                request_completion_marker: Some(true),
                accept_bounded_snapshot: Some(true),
                accept_deferred_work: Some(true),
                accept_compact_turn_items: Some(true),
                accept_deduped_bodies: Some(true),
            })?,
        )
        .await?;
    visit.commit(|| *current = Some(stream));
    Ok(())
}

struct ThreadSubscription<'a> {
    slot: &'a ThreadSlot,
    stream: Option<RpcStream>,
    dirty: bool,
    needs_persist: bool,
    persist_now: bool,
}

impl<'a> ThreadSubscription<'a> {
    fn new(slot: &'a ThreadSlot) -> Self {
        Self { slot, stream: None, dirty: false, needs_persist: false, persist_now: false }
    }

    async fn flush(&self, ev_tx: &mpsc::Sender<SupervisorEvent>, persist: bool) {
        publish_thread_update(self.slot, ev_tx, persist).await;
    }

    async fn interrupt(&mut self) {
        if let Some(mut stream) = self.stream.take() {
            stream.interrupt().await;
        }
    }

    async fn subscribe(&mut self, conn: &RpcConnection, ev_tx: &mpsc::Sender<SupervisorEvent>, force_full: bool) {
        if let Err(err) = subscribe_thread_stream(conn, self.slot, force_full, &mut self.stream, ev_tx).await {
            self.mark_error(err.to_string()).await;
        }
    }

    async fn mark_error(&mut self, reason: String) {
        if let Some(t) = self.slot.write().await.as_mut() {
            t.mark_error(reason);
            self.dirty = true;
        }
    }

    async fn select(
        &mut self,
        conn: &RpcConnection,
        ev_tx: &mpsc::Sender<SupervisorEvent>,
        visit: &ThreadVisit,
        target: Option<(String, Option<CachedThreadSeed>)>,
    ) {
        let stream = &mut self.stream;
        let Some(previous) = apply_selection(self.slot, ev_tx, visit, target, || stream.take()).await else {
            return;
        };
        self.dirty = false;
        self.needs_persist = false;
        self.persist_now = false;
        if let Some(mut old) = previous {
            old.interrupt().await;
        }
        self.subscribe(conn, ev_tx, false).await;
    }

    async fn next(&mut self) -> Option<Result<Box<RawValue>, ProtoError>> {
        match self.stream.as_mut() {
            Some(stream) => stream.next().await,
            None => std::future::pending().await,
        }
    }

    async fn apply(
        &mut self,
        conn: &RpcConnection,
        ev_tx: &mpsc::Sender<SupervisorEvent>,
        first: Option<Result<Box<RawValue>, ProtoError>>,
    ) -> Option<String> {
        let mut items = Vec::new();
        let mut trailing_err: Option<ProtoError> = None;
        let mut trailing_ended = false;
        let mut reload_needed = false;

        match first {
            Some(Ok(raw)) => match ThreadStreamItem::from_raw(raw) {
                Ok(item) => items.push(item),
                Err(err) => {
                    tracing::warn!(error = %err, "thread stream envelope decode error; reloading");
                    reload_needed = true;
                }
            },
            Some(Err(err)) if err.is_transient_transport() => {
                self.stream = None;
                return Some(format!("thread stream transport error: {err}"));
            }
            Some(Err(err)) => {
                self.stream = None;
                self.mark_error(err.to_string()).await;
                return None;
            }
            None => {
                self.stream = None;
                self.mark_error("Conversation stream closed.".into()).await;
                return None;
            }
        }

        if !reload_needed && let Some(stream) = self.stream.as_mut() {
            while items.len() < STREAM_BATCH_LIMIT {
                match stream.try_next() {
                    StreamTryRecv::Item(raw) => match ThreadStreamItem::from_raw(raw) {
                        Ok(item) => items.push(item),
                        Err(err) => {
                            tracing::warn!(error = %err, "thread stream envelope decode error; reloading");
                            reload_needed = true;
                            break;
                        }
                    },
                    StreamTryRecv::Empty => break,
                    StreamTryRecv::Ended => {
                        trailing_ended = true;
                        break;
                    }
                    StreamTryRecv::Error(err) => {
                        trailing_err = Some(err);
                        break;
                    }
                }
            }
        }

        if !items.is_empty() {
            let mut decode_err: Option<serde_json::Error> = None;
            {
                let mut guard = self.slot.write().await;
                if let Some(t) = guard
                    .as_mut()
                    .filter(|t| t.visit.as_ref().is_some_and(ThreadVisit::is_current))
                {
                    for item in items {
                        match t.apply_stream_item(item) {
                            Ok(outcome) if outcome.changed || outcome.became_live => {
                                self.dirty = true;
                                self.needs_persist = true;
                                self.persist_now |= outcome.became_live;
                            }
                            Ok(_) => {}
                            Err(err) => {
                                decode_err = Some(err);
                                break;
                            }
                        }
                    }
                }
            }
            if let Some(err) = decode_err {
                tracing::warn!(error = %err, "thread item decode error; reloading full snapshot");
                self.interrupt().await;
                self.subscribe(conn, ev_tx, true).await;
                return None;
            }
        }

        if reload_needed {
            self.interrupt().await;
            self.subscribe(conn, ev_tx, true).await;
            return None;
        }
        if let Some(err) = trailing_err {
            self.stream = None;
            if err.is_transient_transport() {
                return Some(format!("thread stream transport error: {err}"));
            }
            self.mark_error(err.to_string()).await;
        } else if trailing_ended {
            self.stream = None;
            self.mark_error("Conversation stream closed.".into()).await;
        }
        None
    }
}

enum QueuedRpc {
    Value {
        deadline: Instant,
        method: String,
        payload: Value,
        reply: oneshot::Sender<Result<Value, SyncError>>,
    },
    RawJson {
        deadline: Instant,
        method: String,
        payload_json: String,
        reply: oneshot::Sender<Result<String, SyncError>>,
    },
}

fn is_read_only_rpc(method: &str) -> bool {
    matches!(
        method,
        methods::SERVER_PROBE
            | methods::SERVER_GET_CONFIG
            | methods::SERVER_GET_SETTINGS
            | methods::GET_TURN_ITEM
            | methods::GET_THREAD_FAMILY
            | methods::SEARCH_THREADS
            | methods::GET_ARCHIVED_SHELL_SNAPSHOT
            | methods::GET_OLDER_SETTLED_THREADS
            | methods::GET_TURN_DIFF
            | methods::GET_FULL_THREAD_DIFF
            | methods::OPTIMIZATION_PROPOSALS_LIST
            | "projects.listEntries"
            | "projects.searchEntries"
            | "projects.readFile"
            | "filesystem.browse"
            | "sourceControl.lookupRepository"
            | "pullRequests.list"
            | "pullRequests.detail"
            | "pullRequests.checks"
            | "issues.list"
            | "issues.detail"
            | "git.status"
            | "git.diff"
            | "git.listBranches"
            | "profileRoaming.get"
            | "peerLinks.list"
    )
}

struct SessionCloseSignal(watch::Sender<bool>);

impl Drop for SessionCloseSignal {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

async fn run_connected_session(
    conn: &RpcConnection,
    auth: &AuthClient,
    creds: &Arc<tokio::sync::Mutex<SessionCredentials>>,
    ctrl_rx: &mut mpsc::Receiver<ControlMsg>,
    shutdown_rx: &mut watch::Receiver<bool>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    shell: &Arc<RwLock<ShellStore>>,
    threads: &ThreadSlots,
) -> SessionEnd {
    let mut shell_stream = match subscribe_shell_stream(conn, shell, false).await {
        Ok(s) => s,
        Err(err) => return SessionEnd::Reconnect(format!("subscribeShell failed: {err}")),
    };

    let mut primary = ThreadSubscription::new(&threads[PRIMARY]);
    let mut secondary = ThreadSubscription::new(&threads[SECONDARY]);
    primary.subscribe(conn, ev_tx, false).await;
    secondary.subscribe(conn, ev_tx, false).await;

    let mut shell_dirty = false;
    let mut shell_needs_persist = false;
    let mut shell_persist_now = false;
    let mut coalesce_tick = tokio::time::interval(COALESCE_INTERVAL);
    coalesce_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut persist_tick = tokio::time::interval(CACHE_PERSIST_INTERVAL);
    persist_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    // Run mutating RPCs sequentially on a dedicated per-session task instead of awaiting
    // them inline inside the `select!` loop, while read-only RPCs run concurrently.
    let (session_close_tx, session_close_rx) = watch::channel(false);
    let _session_close_guard = SessionCloseSignal(session_close_tx);
    // Keep DPoP credentials fresh during long-lived connected sessions so both
    // the active WebSocket deadline and on-demand HTTP requests stay valid.
    let _token_renew_task = {
        let renew_auth = auth.clone();
        let renew_creds = Arc::clone(creds);
        let renew_ev_tx = ev_tx.clone();
        AbortOnDrop(tokio::spawn(async move {
            let mut ticker = tokio::time::interval_at(
                Instant::now() + TOKEN_RENEWAL_CHECK_INTERVAL,
                TOKEN_RENEWAL_CHECK_INTERVAL,
            );
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                if let Err(err) =
                    renew_shared_token(&renew_creds, &renew_auth, &renew_ev_tx, None, false).await
                {
                    tracing::warn!(error = %err, "background DPoP token renewal failed");
                }
            }
        }))
    };
    let (rpc_tx, mut rpc_rx) = mpsc::unbounded_channel::<QueuedRpc>();
    let rpc_conn = conn.clone();
    let mut rpc_shutdown = shutdown_rx.clone();
    let _rpc_worker = AbortOnDrop(tokio::spawn(async move {
        while let Some(req) = rpc_rx.recv().await {
            match req {
                QueuedRpc::Value { deadline, method, payload, reply } => {
                    complete_rpc(&mut rpc_shutdown, reply, async {
                        let raw = rpc_conn.call_raw_until(&method, payload, deadline).await?;
                        Ok(serde_json::from_str(raw.get())?)
                    })
                    .await;
                }
                QueuedRpc::RawJson { deadline, method, payload_json, reply } => {
                    complete_rpc(&mut rpc_shutdown, reply, async {
                        let raw = rpc_conn.call_raw_json_until(&method, &payload_json, deadline).await?;
                        Ok(raw.get().to_owned())
                    })
                    .await;
                }
            }
        }
    }));

    loop {
        tokio::select! {
            _ = persist_tick.tick(), if shell_needs_persist || primary.needs_persist || secondary.needs_persist => {
                if shell_needs_persist {
                    shell_needs_persist = false;
                    let (view, snap) = {
                        let guard = shell.read().await;
                        (guard.view_model(), guard.snapshot().cloned())
                    };
                    let _ = ev_tx.send(SupervisorEvent::ShellUpdated { view, snapshot: snap }).await;
                }
                for thread in [&mut primary, &mut secondary] {
                    if thread.needs_persist {
                        thread.needs_persist = false;
                        thread.dirty = false;
                        thread.persist_now = false;
                        thread.flush(ev_tx, true).await;
                    }
                }
            }

            _ = coalesce_tick.tick(), if shell_dirty || primary.dirty || secondary.dirty => {
                if shell_dirty {
                    shell_dirty = false;
                    let include_snap = shell_persist_now;
                    shell_persist_now = false;
                    if include_snap {
                        shell_needs_persist = false;
                    }
                    let (view, snap, attention) = {
                        let mut guard = shell.write().await;
                        (
                            guard.view_model(),
                            if include_snap { guard.snapshot().cloned() } else { None },
                            guard.drain_attention_events(),
                        )
                    };
                    let _ = ev_tx.send(SupervisorEvent::ShellUpdated { view, snapshot: snap }).await;
                    if !attention.is_empty() {
                        let _ = ev_tx.send(SupervisorEvent::AttentionEvents(attention)).await;
                    }
                }
                for thread in [&mut primary, &mut secondary] {
                    if thread.dirty {
                        thread.dirty = false;
                        let include_snap = std::mem::take(&mut thread.persist_now);
                        if include_snap {
                            thread.needs_persist = false;
                        }
                        thread.flush(ev_tx, include_snap).await;
                    }
                }
            }

            maybe_shell = shell_stream.next() => {
                let mut shell_items = Vec::new();
                let mut shell_reload = false;
                let mut shell_end: Option<SessionEnd> = None;

                match maybe_shell {
                    Some(Ok(raw)) => match ShellStreamItem::from_raw(raw) {
                        Ok(item) => shell_items.push(item),
                        Err(err) => {
                            tracing::warn!(error = %err, "shell item decode failed; reloading full snapshot");
                            shell_reload = true;
                        }
                    },
                    Some(Err(err)) => return SessionEnd::Reconnect(format!("shell stream error: {err}")),
                    None => return SessionEnd::Reconnect("shell stream ended".to_string()),
                }

                if !shell_reload {
                    while shell_items.len() < STREAM_BATCH_LIMIT {
                        match shell_stream.try_next() {
                            StreamTryRecv::Item(raw) => match ShellStreamItem::from_raw(raw) {
                                Ok(item) => shell_items.push(item),
                                Err(err) => {
                                    tracing::warn!(error = %err, "shell item decode failed; reloading full snapshot");
                                    shell_reload = true;
                                    break;
                                }
                            },
                            StreamTryRecv::Empty => break,
                            StreamTryRecv::Ended => {
                                shell_end = Some(SessionEnd::Reconnect("shell stream ended".to_string()));
                                break;
                            }
                            StreamTryRecv::Error(err) => {
                                shell_end = Some(SessionEnd::Reconnect(format!("shell stream error: {err}")));
                                break;
                            }
                        }
                    }
                }

                if !shell_items.is_empty() {
                    let mut guard = shell.write().await;
                    for item in shell_items {
                        let outcome = guard.apply_item(item);
                        if outcome.snapshot_required {
                            shell_reload = true;
                            break;
                        } else if outcome.changed || outcome.became_live {
                            shell_dirty = true;
                            shell_needs_persist = true;
                            if outcome.became_live {
                                shell_persist_now = true;
                            }
                        }
                    }
                }

                if shell_reload {
                    tracing::info!("resubscribing shell stream without cursor");
                    shell_stream.interrupt().await;
                    match subscribe_shell_stream(conn, shell, true).await {
                        Ok(s) => shell_stream = s,
                        Err(e) => return SessionEnd::Reconnect(e.to_string()),
                    }
                } else if let Some(end) = shell_end {
                    return end;
                }
            }

            item = primary.next() => {
                if let Some(reason) = primary.apply(conn, ev_tx, item).await {
                    return SessionEnd::Reconnect(reason);
                }
            }
            item = secondary.next() => {
                if let Some(reason) = secondary.apply(conn, ev_tx, item).await {
                    return SessionEnd::Reconnect(reason);
                }
            }

            ctrl = next_control(ctrl_rx, shutdown_rx) => {
                match ctrl {
                    Some(ControlMsg::Shutdown) | None => {
                        if shell_needs_persist {
                            let (view, snap) = {
                                let guard = shell.read().await;
                                (guard.view_model(), guard.snapshot().cloned())
                            };
                            let _ = ev_tx.send(SupervisorEvent::ShellUpdated { view, snapshot: snap }).await;
                        }
                        for thread in [&primary, &secondary] {
                            if thread.needs_persist {
                                thread.flush(ev_tx, true).await;
                            }
                        }
                        // Dropping the streams interrupts without waiting for space in the old socket.
                        return SessionEnd::Shutdown;
                    }
                    Some(ControlMsg::ReconnectNow) => {
                        shell_stream.interrupt().await;
                        primary.interrupt().await;
                        secondary.interrupt().await;
                        return SessionEnd::Reconnect("manual reconnect".to_string());
                    }
                    Some(ControlMsg::SelectThread { slot, visit, target }) => {
                        let thread = if slot == PRIMARY { &mut primary } else { &mut secondary };
                        thread.select(conn, ev_tx, &visit, target).await;
                    }
                    Some(ControlMsg::LoadOlderHistory { slot, thread_id, cursor, reply }) => {
                        let auth_clone = auth.clone();
                        let creds_clone = Arc::clone(creds);
                        let thread_slot = Arc::clone(&threads[slot]);
                        let ev_tx_clone = ev_tx.clone();
                        let mut read_shutdown = shutdown_rx.clone();
                        let mut session_closed = session_close_rx.clone();
                        tokio::spawn(async move {
                            complete_rpc(&mut read_shutdown, reply, async {
                                tokio::select! {
                                    biased;
                                    _ = session_closed.wait_for(|done| *done) => {
                                        Err(SyncError::Proto(ProtoError::Closed))
                                    }
                                    res = async {
                                        let page = fetch_thread_history_with_renewal(
                                            &auth_clone,
                                            &creds_clone,
                                            &ev_tx_clone,
                                            &thread_id,
                                            &cursor,
                                        )
                                        .await?;
                                        let applied = {
                                            let mut guard = thread_slot.write().await;
                                            match guard.as_mut() {
                                                Some(store)
                                                    if store.thread_id() == thread_id
                                                        && store
                                                            .visit
                                                            .as_ref()
                                                            .is_some_and(ThreadVisit::is_current) =>
                                                {
                                                    store.apply_history_page(&cursor, page)
                                                }
                                                _ => false,
                                            }
                                        };
                                        if applied {
                                            publish_thread_update(&thread_slot, &ev_tx_clone, true).await;
                                        }
                                        Ok::<bool, SyncError>(applied)
                                    } => res,
                                }
                            })
                            .await;
                        });
                    }
                    Some(ControlMsg::CallRpc { deadline, method, payload, reply }) => {
                        if is_read_only_rpc(&method) {
                            let read_conn = conn.clone();
                            let mut read_shutdown = shutdown_rx.clone();
                            let mut session_closed = session_close_rx.clone();
                            tokio::spawn(async move {
                                complete_rpc(&mut read_shutdown, reply, async {
                                    tokio::select! {
                                        biased;
                                        _ = session_closed.wait_for(|done| *done) => Err(SyncError::Proto(ProtoError::Closed)),
                                        res = read_conn.call_raw_until(&method, payload, deadline) => {
                                            let raw = res?;
                                            Ok(serde_json::from_str(raw.get())?)
                                        }
                                    }
                                })
                                .await;
                            });
                        } else if let Err(err) = rpc_tx.send(QueuedRpc::Value { deadline, method, payload, reply }) {
                            if let QueuedRpc::Value { reply, .. } = err.0 {
                                let _ = reply.send(Err(SyncError::Proto(ProtoError::Closed)));
                            }
                        }
                    }
                    Some(ControlMsg::CallRpcRawJson { deadline, method, payload_json, reply }) => {
                        if is_read_only_rpc(&method) {
                            let read_conn = conn.clone();
                            let mut read_shutdown = shutdown_rx.clone();
                            let mut session_closed = session_close_rx.clone();
                            tokio::spawn(async move {
                                complete_rpc(&mut read_shutdown, reply, async {
                                    tokio::select! {
                                        biased;
                                        _ = session_closed.wait_for(|done| *done) => Err(SyncError::Proto(ProtoError::Closed)),
                                        res = read_conn.call_raw_json_until(&method, &payload_json, deadline) => {
                                            let raw = res?;
                                            Ok(raw.get().to_owned())
                                        }
                                    }
                                })
                                .await;
                            });
                        } else if let Err(err) = rpc_tx.send(QueuedRpc::RawJson { deadline, method, payload_json, reply }) {
                            if let QueuedRpc::RawJson { reply, .. } = err.0 {
                                let _ = reply.send(Err(SyncError::Proto(ProtoError::Closed)));
                            }
                        }
                    }
                    Some(ControlMsg::OpenStream { method, payload, reply }) => {
                        let res = conn.subscribe_raw(&method, payload).await.map_err(SyncError::from);
                        let _ = reply.send(res);
                    }
                }
            }
        }
    }
}

async fn complete_rpc<T>(
    shutdown: &mut watch::Receiver<bool>,
    mut reply: oneshot::Sender<Result<T, SyncError>>,
    work: impl Future<Output = Result<T, SyncError>>,
) {
    // Keep mutations in order, but never wait on a cancelled caller or an old session.
    let result = tokio::select! {
        biased;
        _ = shutdown.wait_for(|done| *done) => Err(SyncError::Shutdown),
        _ = reply.closed() => return,
        result = work => result,
    };
    let _ = reply.send(result);
}

fn build_cached_seed(store: &ThreadStore) -> Option<CachedThreadSeed> {
    Some(CachedThreadSeed {
        sequence: store.last_sequence()?,
        projection: store.projection()?.clone(),
        has_more_history: store.has_more_history(),
        history_cursor: store.history_cursor().map(ToString::to_string),
        latest_local_turn_ordinal: store.latest_local_turn_ordinal(),
    })
}

#[cfg(test)]
mod shutdown_tests {
    use super::*;

    #[tokio::test]
    async fn a_delayed_selection_cannot_replace_the_live_thread_subscription() {
        let (tx, mut queue) = mpsc::channel(2);
        let (shutdown_tx, _keep) = watch::channel(false);
        let handle = SupervisorHandle {
            tx, visits: Default::default(), shutdown_tx,
            state: Arc::new(RwLock::new(ConnectionState::Disconnected)),
            shell: Arc::new(RwLock::new(ShellStore::new())),
            threads: Default::default(),
        };
        let (events, mut views) = mpsc::channel(4);
        let first = handle.reserve_thread_visit();
        handle.select_thread(first.clone(), Some(("A".into(), None))).await.unwrap();
        let delayed = queue.recv().await.unwrap();
        let (release, gate) = oneshot::channel();
        let delayed = tokio::spawn(async move { gate.await.unwrap(); delayed });

        let second = handle.reserve_thread_visit();
        handle.select_thread(second.clone(), Some(("B".into(), None))).await.unwrap();
        let Some(ControlMsg::SelectThread { visit, target, .. }) = queue.recv().await else { panic!() };
        let mut subscribed = None;
        let replaced = apply_selection(&handle.threads[PRIMARY], &events, &visit, target, || subscribed.take()).await;
        assert!(matches!(replaced, Some(None)));
        let (b_updates, live) = mpsc::channel(1);
        second.commit(|| subscribed = Some(live)).unwrap();
        let Some(SupervisorEvent::ThreadUpdated { view, .. }) = views.recv().await else { panic!() };
        assert_eq!((view.thread_id.as_str(), view.visit_id), ("B", second.id()));

        release.send(()).unwrap();
        let ControlMsg::SelectThread { visit, target, .. } = delayed.await.unwrap() else { panic!() };
        assert!(apply_selection(&handle.threads[PRIMARY], &events, &visit, target, || subscribed.take()).await.is_none());
        assert!(views.try_recv().is_err());
        b_updates.send("B update after delayed A").await.unwrap();
        assert_eq!(subscribed.as_mut().unwrap().recv().await, Some("B update after delayed A"));
        assert_eq!(handle.active_thread_view().await.unwrap().visit_id, second.id());

        let reopened = handle.reserve_thread_visit();
        assert!(apply_selection(&handle.threads[PRIMARY], &events, &reopened, Some(("A".into(), None)),
            || subscribed.take()).await.unwrap().is_some());
        assert!(first.commit(|| panic!("late first-A stream installed on second A")).is_none());
        assert_eq!(handle.active_thread_view().await.unwrap().visit_id, reopened.id());
        let clear = handle.reserve_thread_visit();
        assert!(apply_selection(&handle.threads[PRIMARY], &events, &clear, None, || ()).await.is_some());
        assert!(apply_selection(&handle.threads[PRIMARY], &events, &reopened, Some(("A".into(), None)), || ()).await.is_none());
        assert!(handle.active_thread_view().await.is_none());
    }

    #[tokio::test]
    async fn closing_or_replacing_the_secondary_visit_leaves_the_primary_current() {
        let (tx, mut queue) = mpsc::channel(4);
        let (shutdown_tx, _) = watch::channel(false);
        let handle = SupervisorHandle {
            tx, visits: Default::default(), shutdown_tx,
            state: Arc::new(RwLock::new(ConnectionState::Disconnected)),
            shell: Arc::new(RwLock::new(ShellStore::new())),
            threads: Default::default(),
        };
        let (events, mut views) = mpsc::channel(4);
        let left = handle.reserve_thread_visit();
        let right = handle.reserve_secondary_visit();
        assert_ne!(left.id(), right.id());
        for (visit, name, want) in [(left.clone(), "left", PRIMARY), (right.clone(), "right", SECONDARY)] {
            handle.select_thread(visit, Some((name.into(), None))).await.unwrap();
            let Some(ControlMsg::SelectThread { slot, visit, target }) = queue.recv().await else { panic!() };
            assert_eq!(slot, want);
            apply_selection(&handle.threads[slot], &events, &visit, target, || ()).await.unwrap();
            let Some(SupervisorEvent::ThreadUpdated { view, .. }) = views.recv().await else { panic!() };
            assert_eq!((view.thread_id.as_str(), view.visit_id), (name, visit.id()));
        }
        assert_eq!(handle.active_thread_view().await.unwrap().visit_id, left.id());
        let right_new = handle.reserve_secondary_visit();
        assert!(handle.reserve_secondary_close(right.id()).is_none());
        assert!(right_new.is_current());
        assert!(!right.is_current());
        let close = handle.reserve_secondary_close(right_new.id()).unwrap();
        assert!(apply_selection(&handle.threads[SECONDARY], &events, &close, None, || ()).await.is_some());
        assert!(handle.threads[SECONDARY].read().await.is_none());
        assert!(left.is_current());
        assert_eq!(handle.active_thread_view().await.unwrap().thread_id, "left");
        assert!(apply_selection(&handle.threads[SECONDARY], &events, &right_new, Some(("stale".into(), None)), || ()).await.is_none());
        assert!(views.try_recv().is_err());
    }

    #[tokio::test]
    async fn rejected_stop_preserves_both_live_lane_projections() {
        use crate::shell::SyncStatus;
        use zxcz_wire::InterruptRunCommand;

        let (tx, mut queue) = mpsc::channel(4);
        let (shutdown_tx, _) = watch::channel(false);
        let handle = SupervisorHandle {
            tx,
            visits: Default::default(),
            shutdown_tx,
            state: Arc::new(RwLock::new(ConnectionState::Live {
                environment_id: "fixture".into(),
                server_version: "0.0.0".into(),
            })),
            shell: Arc::new(RwLock::new(ShellStore::new())),
            threads: Default::default(),
        };
        let (events, mut views) = mpsc::channel(4);
        let fixtures = [
            (PRIMARY, handle.reserve_thread_visit(), "left", "left-run", "left-approval"),
            (SECONDARY, handle.reserve_secondary_visit(), "right", "right-run", "right-approval"),
        ];
        let mut before = Vec::new();
        for (slot, visit, thread, run, approval) in &fixtures {
            apply_selection(&handle.threads[*slot], &events, visit, Some(((*thread).into(), None)), || ())
                .await
                .unwrap();
            assert!(matches!(views.recv().await, Some(SupervisorEvent::ThreadUpdated { .. })));
            let projection = serde_json::json!({
                "thread": { "id": thread, "title": thread },
                "runs": [{ "id": run, "status": "waiting" }],
                "runtimeRequests": [{
                    "id": approval, "status": "pending", "kind": "approval",
                    "responseCapability": { "type": "live" }
                }],
                "updatedAt": "2026-01-01T00:00:00.000Z"
            });
            let mut lane = handle.threads[*slot].write().await;
            let store = lane.as_mut().unwrap();
            store.apply_stream_item(ThreadStreamItem::Snapshot {
                snapshot_sequence: 7,
                projection: RawValue::from_string(projection.to_string()).unwrap(),
                history_cursor: None,
                has_more_history: false,
                latest_local_turn_ordinal: None,
            }).unwrap();
            store.apply_stream_item(ThreadStreamItem::Synchronized).unwrap();
            let view = store.view_model();
            assert_eq!(view.status, SyncStatus::Live);
            assert_eq!(view.active_run_id.as_deref(), Some(*run));
            assert_eq!(view.pending_requests.len(), 1);
            assert_eq!(view.pending_requests[0].request_id, *approval);
            before.push(view);
        }

        for (_, _, thread, run, _) in &fixtures {
            let stop = serde_json::to_value(InterruptRunCommand::new(*thread, *run)).unwrap();
            let respond = async {
                let Some(ControlMsg::CallRpc { method, payload, reply, .. }) = queue.recv().await else {
                    panic!("expected a queued call");
                };
                assert_eq!(method, methods::DISPATCH_COMMAND);
                assert_eq!(payload["type"], "run.interrupt");
                assert_eq!(payload["threadId"], *thread);
                assert_eq!(payload["runId"], *run);
                complete_rpc(&mut handle.shutdown_signal(), reply, async {
                    Err(ProtoError::RpcFailure("fixture stop rejected".into()).into())
                }).await;
            };
            let (result, ()) = tokio::join!(handle.dispatch_command(stop), respond);
            assert!(matches!(result, Err(SyncError::Proto(ProtoError::RpcFailure(message)))
                if message == "fixture stop rejected"));
            for (slot, original) in before.iter().enumerate() {
                let view = handle.threads[slot].read().await.as_ref().unwrap().view_model();
                assert_eq!(&view, original);
            }
            assert!(matches!(views.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
        }
    }

    #[tokio::test]
    async fn shutdown_preempts_inflight_work_and_a_full_control_queue() {
        let (tx, mut control) = mpsc::channel(1);
        let (shutdown_tx, mut signal) = watch::channel(false);
        let handle = SupervisorHandle {
            tx,
            visits: Default::default(),
            shutdown_tx,
            state: Arc::new(RwLock::new(ConnectionState::Disconnected)),
            shell: Arc::new(RwLock::new(ShellStore::new())),
            threads: Default::default(),
        };
        let submit = handle.clone();
        let original = tokio::spawn(async move { submit.call_rpc("test.first", Value::Null).await });
        let Some(ControlMsg::CallRpc { reply, .. }) = control.recv().await else {
            panic!("expected a queued call");
        };
        let (entered, started) = oneshot::channel();
        let outstanding = tokio::spawn(async move {
            complete_rpc(&mut signal, reply, async {
                entered.send(()).unwrap();
                std::future::pending().await
            })
            .await;
        });
        started.await.unwrap();
        let (reply, queued) = oneshot::channel();
        handle.tx.try_send(ControlMsg::CallRpc {
            deadline: Instant::now() + DEFAULT_RPC_TIMEOUT,
            method: "test.queued".into(),
            payload: Value::Null,
            reply,
        }).unwrap();

        handle.request_shutdown();
        outstanding.await.unwrap();
        assert!(matches!(original.await.unwrap(), Err(SyncError::Shutdown)));
        assert!(matches!(
            next_control(&mut control, &mut handle.shutdown_signal()).await,
            Some(ControlMsg::Shutdown)
        ));
        drop(control);
        assert!(queued.await.is_err());
        assert!(matches!(handle.call_rpc("test.after", Value::Null).await, Err(SyncError::Shutdown)));
    }

    #[tokio::test]
    async fn cancelled_caller_does_not_start_queued_work() {
        let (_keep, mut shutdown) = watch::channel(false);
        let (reply, received) = oneshot::channel::<Result<Value, SyncError>>();
        drop(received);
        complete_rpc(&mut shutdown, reply, async { panic!("cancelled work started") }).await;
    }

    #[tokio::test]
    async fn thread_subscription_flush_emits_snapshots_on_open_and_resync_and_deltas_on_stream() {
        use serde_json::json;

        let (tx, _rx) = mpsc::channel(4);
        let (shutdown_tx, _keep) = watch::channel(false);
        let handle = SupervisorHandle {
            tx, visits: Default::default(), shutdown_tx,
            state: Arc::new(RwLock::new(ConnectionState::Disconnected)),
            shell: Arc::new(RwLock::new(ShellStore::new())),
            threads: Default::default(),
        };
        let tracker = handle.visit_tracker();
        let (events, mut out) = mpsc::channel(8);
        let visit = handle.reserve_thread_visit();
        let secondary = handle.reserve_secondary_visit();
        assert!(tracker.is_current(visit.id()) && tracker.is_current(secondary.id()));

        apply_selection(&handle.threads[PRIMARY], &events, &visit, Some(("t1".into(), None)), || ()).await.unwrap();
        let Some(SupervisorEvent::ThreadUpdated { mut view, persist, .. }) = out.recv().await else {
            panic!("expected full snapshot on open");
        };
        assert!(persist.is_none());
        assert_eq!(view, handle.active_thread_view().await.unwrap());

        let sub = ThreadSubscription::new(&handle.threads[PRIMARY]);
        let apply_raw = |store: &mut ThreadStore, frame: Value| {
            let raw = RawValue::from_string(frame.to_string()).unwrap();
            store.apply_stream_item(ThreadStreamItem::from_raw(raw).unwrap()).unwrap();
        };
        let ev = |seq: u64, kind: &str, payload: Value| json!({
            "kind": "event", "sequence": seq,
            "event": { "type": kind, "threadId": "t1", "occurredAt": "2026-12-09T00:00:01Z", "payload": payload }
        });
        let initial_proj = json!({
            "thread": { "id": "t1", "title": "Flush Test" },
            "runs": [{ "id": "r1", "status": "running" }],
            "visibleTurnItems": [],
            "updatedAt": "2026-12-09T00:00:00Z"
        });

        // Initial server snapshot flushes as a full snapshot.
        apply_raw(handle.threads[PRIMARY].write().await.as_mut().unwrap(),
            json!({ "kind": "snapshot", "snapshotSequence": 1, "projection": initial_proj, "hasMoreHistory": false }));
        sub.flush(&events, false).await;
        let Some(SupervisorEvent::ThreadUpdated { view: snap_view, .. }) = out.recv().await else {
            panic!("expected full snapshot after initial server snapshot");
        };
        view = snap_view;
        assert_eq!(view, handle.active_thread_view().await.unwrap());

        // New row flushes as a delta upsert.
        apply_raw(handle.threads[PRIMARY].write().await.as_mut().unwrap(),
            ev(2, "turn-item.updated", json!({ "id": "m1", "threadId": "t1", "runId": "r1", "ordinal": 1, "type": "assistant_message", "text": "Hel", "streaming": true, "updatedAt": "t1" })));
        sub.flush(&events, false).await;
        let Some(SupervisorEvent::ThreadDelta { delta, persist, .. }) = out.recv().await else { panic!("expected delta") };
        assert!(persist.is_none() && delta.upserts.len() == 1 && view.apply_delta(&delta));
        assert_eq!(view, handle.active_thread_view().await.unwrap());

        // Coalesced text appends flush as a single delta-encoded text_append.
        {
            let mut guard = handle.threads[PRIMARY].write().await;
            let store = guard.as_mut().unwrap();
            apply_raw(store, ev(3, "turn-item.updated", json!({ "id": "m1", "threadId": "t1", "runId": "r1", "ordinal": 1, "type": "assistant_message", "text": "Hello", "streaming": true, "updatedAt": "t2" })));
            apply_raw(store, ev(4, "turn-item.updated", json!({ "id": "m1", "threadId": "t1", "runId": "r1", "ordinal": 1, "type": "assistant_message", "text": "Hello!", "streaming": false, "updatedAt": "t3" })));
        }
        sub.flush(&events, false).await;
        let Some(SupervisorEvent::ThreadDelta { delta, .. }) = out.recv().await else { panic!("expected delta") };
        assert!(delta.upserts.is_empty() && delta.text_appends.len() == 1);
        assert_eq!(delta.text_appends[0].text_append.as_deref(), Some("lo!"));
        assert_eq!(delta.metadata.as_ref().unwrap().latest_run_output_chars, 6);
        assert!(view.apply_delta(&delta) && view == handle.active_thread_view().await.unwrap());

        // Persist-only flush emits an empty delta carrying the cached seed.
        sub.flush(&events, true).await;
        let Some(SupervisorEvent::ThreadDelta { delta, persist, .. }) = out.recv().await else { panic!("expected persist delta") };
        assert!(delta.is_empty() && persist.unwrap().sequence == 4);

        // Rollback emits a removal delta.
        apply_raw(handle.threads[PRIMARY].write().await.as_mut().unwrap(),
            ev(5, "run.updated", json!({ "id": "r1", "status": "rolled_back" })));
        sub.flush(&events, false).await;
        let Some(SupervisorEvent::ThreadDelta { delta, .. }) = out.recv().await else { panic!("expected removal delta") };
        assert_eq!(delta.removed_item_ids, vec!["m1".to_string()]);
        assert!(view.apply_delta(&delta) && view == handle.active_thread_view().await.unwrap());

        // Resync snapshot emits a full snapshot again.
        apply_raw(handle.threads[PRIMARY].write().await.as_mut().unwrap(),
            json!({ "kind": "snapshot", "snapshotSequence": 10, "projection": initial_proj, "hasMoreHistory": false }));
        sub.flush(&events, true).await;
        let Some(SupervisorEvent::ThreadUpdated { view: resync_view, persist, .. }) = out.recv().await else {
            panic!("expected full snapshot on resync");
        };
        assert_eq!(persist.unwrap().sequence, 10);
        assert_eq!(resync_view, handle.active_thread_view().await.unwrap());

        // Switching primary retires old primary visit while keeping secondary visit current.
        let next_primary = handle.reserve_thread_visit();
        assert!(!tracker.is_current(visit.id()) && tracker.is_current(next_primary.id()) && tracker.is_current(secondary.id()));
    }

    #[test]
    fn heavy_mutations_get_extended_rpc_timeout() {
        assert_eq!(rpc_timeout_for("projects.mutate"), Duration::from_secs(180));
        assert_eq!(rpc_timeout_for("projectClone.start"), Duration::from_secs(180));
        assert_eq!(rpc_timeout_for("server.runStorageCleanup"), Duration::from_secs(180));
        assert_eq!(
            rpc_timeout_for(methods::SERVER_REFRESH_PROVIDERS),
            Duration::from_secs(45)
        );
        assert_eq!(
            rpc_timeout_for("sourceControl.lookupRepository"),
            Duration::from_secs(45)
        );
        assert_eq!(
            rpc_timeout_for("profileRoaming.push"),
            Duration::from_secs(45)
        );
        assert!(is_read_only_rpc("profileRoaming.get"));
        assert!(is_read_only_rpc("peerLinks.list"));
        assert!(!is_read_only_rpc("profileRoaming.save"));
        assert!(!is_read_only_rpc("profileRoaming.clear"));
        assert!(!is_read_only_rpc("profileRoaming.push"));
        assert_eq!(rpc_timeout_for("orchestration.dispatchCommand"), DEFAULT_RPC_TIMEOUT);
    }

    #[test]
    fn formats_utc_iso8601_and_client_activity_payload() {
        assert_eq!(format_utc_iso8601(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        // 2024-02-29T23:59:59.500Z (leap day)
        let leap = UNIX_EPOCH + Duration::from_millis(1_709_251_199_500);
        assert_eq!(format_utc_iso8601(leap), "2024-02-29T23:59:59.500Z");
        // 2026-12-21T05:30:00.000Z
        let dec_2026 = UNIX_EPOCH + Duration::from_secs(1_797_831_000);
        assert_eq!(format_utc_iso8601(dec_2026), "2026-12-21T05:30:00.000Z");

        let payload = client_activity_payload("env-phi", "macos-client-1", dec_2026);
        assert_eq!(payload["environmentId"], "env-phi");
        assert_eq!(payload["clientId"], "macos-client-1");
        assert_eq!(payload["clientKind"], "desktop-renderer");
        assert_eq!(payload["visible"], true);
        assert_eq!(payload["focused"], true);
        assert_eq!(payload["recentlyInteracted"], true);
        assert_eq!(payload["appState"], "active");
        assert_eq!(payload["ttlMs"], CLIENT_ACTIVITY_TTL_MS);
        assert_eq!(payload["observedAt"], "2026-12-21T05:30:00.000Z");
        assert_eq!(payload["scopes"][0]["type"], "provider-status");
        assert_eq!(payload["scopes"][1]["type"], "diagnostics");
    }

    #[tokio::test]
    async fn unary_rpc_does_not_deadlock_when_shell_stream_exceeds_channel_capacity() {
        use futures_util::{SinkExt, StreamExt};
        use serde_json::json;
        use tokio::net::TcpListener;
        use tokio_tungstenite::tungstenite::Message;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let (server_done_tx, mut server_done_rx) = oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let mut shell_req_id: Option<String> = None;

            loop {
                tokio::select! {
                    _ = &mut server_done_rx => break,
                    maybe_msg = ws.next() => {
                        let Some(Ok(msg)) = maybe_msg else { break };
                        let Message::Text(text) = msg else { continue };
                        let parsed: Value = serde_json::from_str(&text).unwrap();
                        if parsed.get("_tag").and_then(Value::as_str) != Some("Request") {
                            continue;
                        }
                        let req_id = parsed["id"].as_str().unwrap().to_string();
                        let tag = parsed["tag"].as_str().unwrap();

                        if tag == methods::SUBSCRIBE_SHELL {
                            shell_req_id = Some(req_id.clone());
                            let snap = json!({
                                "_tag": "Chunk",
                                "requestId": req_id,
                                "values": [{
                                    "kind": "snapshot",
                                    "snapshot": {
                                        "snapshotSequence": 1,
                                        "projects": [{
                                            "id": "p1",
                                            "title": "ToDelete",
                                            "workspaceRoot": "/tmp/to-delete",
                                            "deletedAt": null
                                        }],
                                        "threads": []
                                    }
                                }]
                            });
                            ws.send(Message::Text(snap.to_string().into())).await.unwrap();
                        } else if tag == "projects.mutate" {
                            let shell_id = shell_req_id.clone().expect("shell stream must be open");
                            // Emit 200 shell events (> zxcz-proto's 128-slot stream channel) BEFORE
                            // replying to the unary RPC. Previously, awaiting CallRpc inline inside
                            // run_connected_session caused a circular deadlock until RPC timeout.
                            for seq in 2..=201u64 {
                                let ev = json!({
                                    "_tag": "Chunk",
                                    "requestId": shell_id,
                                    "values": [{
                                        "kind": "event",
                                        "event": {
                                            "sequence": seq,
                                            "type": "thread.deleted",
                                            "payload": { "threadId": format!("t-{seq}") }
                                        }
                                    }]
                                });
                                ws.send(Message::Text(ev.to_string().into())).await.unwrap();
                            }
                            let reply = json!({
                                "_tag": "Exit",
                                "requestId": req_id,
                                "exit": { "_tag": "Success", "value": { "deleted": true } }
                            });
                            ws.send(Message::Text(reply.to_string().into())).await.unwrap();
                        }
                    }
                }
            }
        });

        let conn = RpcConnection::connect(ConnectConfig::new(format!("ws://{addr}"))).await.unwrap();
        let (ctrl_tx, mut ctrl_rx) = mpsc::channel(16);
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let (ev_tx, mut ev_rx) = mpsc::channel(64);
        let shell = Arc::new(RwLock::new(ShellStore::new()));
        let threads: ThreadSlots = Default::default();

        let auth = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let creds = Arc::new(tokio::sync::Mutex::new(SessionCredentials {
            url: format!("http://{addr}"),
            access_token: "test-tok".to_string(),
            expires_at_epoch_secs: None,
            dpop_private_key_pem: None,
            cf_access: None,
            expected_environment_id: "env-1".to_string(),
        }));

        let session = tokio::spawn({
            let conn = conn.clone();
            let shell = shell.clone();
            let threads = threads.clone();
            async move {
                run_connected_session(
                    &conn,
                    &auth,
                    &creds,
                    &mut ctrl_rx,
                    &mut shutdown_rx,
                    &ev_tx,
                    &shell,
                    &threads,
                )
                .await
            }
        });

        let (reply_tx, reply_rx) = oneshot::channel();
        ctrl_tx
            .send(ControlMsg::CallRpc {
                deadline: Instant::now() + Duration::from_secs(5),
                method: "projects.mutate".to_string(),
                payload: json!({ "type": "project.delete", "projectId": "p1" }),
                reply: reply_tx,
            })
            .await
            .unwrap();

        let result = tokio::time::timeout(Duration::from_secs(5), reply_rx)
            .await
            .expect("RPC must not deadlock when >128 shell events precede the Exit frame")
            .unwrap()
            .unwrap();
        assert_eq!(result["deleted"], true);

        let _ = shutdown_tx.send(true);
        let _ = server_done_tx.send(());
        let _ = session.await;
        let _ = server.await;
        // Drain ev_rx just to avoid unused warning.
        let _ = ev_rx.try_recv();
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;

        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut chunk).await.unwrap();
            assert!(n > 0, "unexpected EOF reading HTTP headers");
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let headers_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let content_len = headers_str
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.eq_ignore_ascii_case("content-length") {
                    v.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_len {
            let n = stream.read(&mut chunk).await.unwrap();
            assert!(n > 0, "unexpected EOF reading HTTP body");
            buf.extend_from_slice(&chunk[..n]);
        }
        String::from_utf8_lossy(&buf).to_string()
    }

    async fn write_http_json(stream: &mut tokio::net::TcpStream, status: &str, body: &str) {
        use tokio::io::AsyncWriteExt;

        let resp = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(resp.as_bytes()).await.unwrap();
        let _ = stream.shutdown().await;
    }

    #[tokio::test]
    async fn load_older_history_renews_dpop_token_on_401_and_retries() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let renew_calls = Arc::new(AtomicUsize::new(0));
        let history_calls = Arc::new(AtomicUsize::new(0));

        let renew_calls_srv = Arc::clone(&renew_calls);
        let history_calls_srv = Arc::clone(&history_calls);
        let server = tokio::spawn(async move {
            // Expect 3 requests: history (401) -> /oauth/token (200) -> history (200)
            for _ in 0..3 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_http_request(&mut sock).await;
                let lower = req.to_ascii_lowercase();
                if req.starts_with("POST /oauth/token ") {
                    renew_calls_srv.fetch_add(1, Ordering::SeqCst);
                    assert!(lower.contains("dpop: "), "missing DPoP proof on renewal");
                    assert!(req.contains("subject_token=tok-expired"), "unexpected body: {req}");
                    write_http_json(
                        &mut sock,
                        "200 OK",
                        r#"{"access_token":"tok-fresh","token_type":"DPoP","expires_in":3600}"#,
                    )
                    .await;
                } else if req.starts_with("GET /api/orchestration/threads/t-1/history?cursor=cur-1 ") {
                    history_calls_srv.fetch_add(1, Ordering::SeqCst);
                    if lower.contains("authorization: dpop tok-expired") {
                        write_http_json(&mut sock, "401 Unauthorized", r#"{"error":"expired"}"#)
                            .await;
                    } else if lower.contains("authorization: dpop tok-fresh") {
                        write_http_json(
                            &mut sock,
                            "200 OK",
                            r#"{"snapshotSequence":99,"items":[],"nextCursor":"cur-2","hasMoreHistory":false,"subagents":[]}"#,
                        )
                        .await;
                    } else {
                        panic!("unexpected history auth header: {req}");
                    }
                } else {
                    panic!("unexpected request: {req}");
                }
            }
        });

        let pem = P256DpopSigner::generate().to_pkcs8_pem().unwrap();
        let auth = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let creds = Arc::new(tokio::sync::Mutex::new(SessionCredentials {
            url: format!("http://{addr}"),
            access_token: "tok-expired".to_string(),
            expires_at_epoch_secs: Some(now_epoch_secs() + 3600),
            dpop_private_key_pem: Some(pem),
            cf_access: None,
            expected_environment_id: "env-1".to_string(),
        }));
        let (ev_tx, mut ev_rx) = mpsc::channel(8);

        let page = fetch_thread_history_with_renewal(&auth, &creds, &ev_tx, "t-1", "cur-1")
            .await
            .expect("history fetch should recover after 401 DPoP renewal");
        server.await.unwrap();

        assert_eq!(page.snapshot_sequence, 99);
        assert_eq!(renew_calls.load(Ordering::SeqCst), 1);
        assert_eq!(history_calls.load(Ordering::SeqCst), 2);
        assert_eq!(creds.lock().await.access_token, "tok-fresh");
        match ev_rx.try_recv().expect("TokenRenewed event must be emitted") {
            SupervisorEvent::TokenRenewed { access_token, expires_at_epoch_secs } => {
                assert_eq!(access_token, "tok-fresh");
                assert!(expires_at_epoch_secs.is_some());
            }
            other => panic!("unexpected supervisor event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn load_older_history_proactively_renews_expiring_dpop_token() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let renew_calls = Arc::new(AtomicUsize::new(0));

        let renew_calls_srv = Arc::clone(&renew_calls);
        let server = tokio::spawn(async move {
            // Expect 2 requests: proactive /oauth/token (200) -> history with fresh token (200)
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_http_request(&mut sock).await;
                let lower = req.to_ascii_lowercase();
                if req.starts_with("POST /oauth/token ") {
                    renew_calls_srv.fetch_add(1, Ordering::SeqCst);
                    assert!(req.contains("subject_token=tok-expiring"));
                    write_http_json(
                        &mut sock,
                        "200 OK",
                        r#"{"access_token":"tok-proactive","token_type":"DPoP","expires_in":3600}"#,
                    )
                    .await;
                } else if req.starts_with("GET /api/orchestration/threads/t-1/history?cursor=cur-1 ") {
                    assert!(
                        lower.contains("authorization: dpop tok-proactive"),
                        "history fetch must use proactively renewed token: {req}"
                    );
                    write_http_json(
                        &mut sock,
                        "200 OK",
                        r#"{"snapshotSequence":55,"items":[],"nextCursor":null,"hasMoreHistory":false,"subagents":[]}"#,
                    )
                    .await;
                } else {
                    panic!("unexpected request: {req}");
                }
            }
        });

        let pem = P256DpopSigner::generate().to_pkcs8_pem().unwrap();
        let auth = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let creds = Arc::new(tokio::sync::Mutex::new(SessionCredentials {
            url: format!("http://{addr}"),
            access_token: "tok-expiring".to_string(),
            expires_at_epoch_secs: Some(now_epoch_secs() + 60),
            dpop_private_key_pem: Some(pem),
            cf_access: None,
            expected_environment_id: "env-1".to_string(),
        }));
        let (ev_tx, mut ev_rx) = mpsc::channel(8);

        let page = fetch_thread_history_with_renewal(&auth, &creds, &ev_tx, "t-1", "cur-1")
            .await
            .expect("proactive renewal should succeed before history fetch");
        server.await.unwrap();

        assert_eq!(page.snapshot_sequence, 55);
        assert_eq!(renew_calls.load(Ordering::SeqCst), 1);
        assert_eq!(creds.lock().await.access_token, "tok-proactive");
        assert!(matches!(
            ev_rx.try_recv().ok(),
            Some(SupervisorEvent::TokenRenewed { access_token, .. }) if access_token == "tok-proactive"
        ));
    }

    #[tokio::test]
    async fn concurrent_history_loads_share_single_dpop_renewal_on_401() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let renew_calls = Arc::new(AtomicUsize::new(0));
        let first_wave_barrier = Arc::new(tokio::sync::Barrier::new(2));

        let renew_calls_srv = Arc::clone(&renew_calls);
        let barrier_srv = Arc::clone(&first_wave_barrier);
        let server = tokio::spawn(async move {
            // Expect 5 requests total: 2 initial 401s + 1 renewal + 2 retried 200s.
            let mut handlers = Vec::new();
            for _ in 0..5 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let renew_calls = Arc::clone(&renew_calls_srv);
                let barrier = Arc::clone(&barrier_srv);
                handlers.push(tokio::spawn(async move {
                    let req = read_http_request(&mut sock).await;
                    let lower = req.to_ascii_lowercase();
                    if req.starts_with("POST /oauth/token ") {
                        let count = renew_calls.fetch_add(1, Ordering::SeqCst) + 1;
                        if count == 1 {
                            write_http_json(
                                &mut sock,
                                "200 OK",
                                r#"{"access_token":"tok-shared","token_type":"DPoP","expires_in":3600}"#,
                            )
                            .await;
                        } else {
                            // Non-idempotent rotation rejects a duplicate renewal of the old token.
                            write_http_json(
                                &mut sock,
                                "401 Unauthorized",
                                r#"{"error":"already_rotated"}"#,
                            )
                            .await;
                        }
                    } else if req.starts_with("GET /api/orchestration/threads/t-1/history?") {
                        if lower.contains("authorization: dpop tok-expired") {
                            barrier.wait().await;
                            write_http_json(&mut sock, "401 Unauthorized", r#"{"error":"expired"}"#)
                                .await;
                        } else if lower.contains("authorization: dpop tok-shared") {
                            write_http_json(
                                &mut sock,
                                "200 OK",
                                r#"{"snapshotSequence":77,"items":[],"nextCursor":null,"hasMoreHistory":false,"subagents":[]}"#,
                            )
                            .await;
                        } else {
                            panic!("unexpected history auth header: {req}");
                        }
                    } else {
                        panic!("unexpected request: {req}");
                    }
                }));
            }
            for h in handlers {
                h.await.unwrap();
            }
        });

        let pem = P256DpopSigner::generate().to_pkcs8_pem().unwrap();
        let auth = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let creds = Arc::new(tokio::sync::Mutex::new(SessionCredentials {
            url: format!("http://{addr}"),
            access_token: "tok-expired".to_string(),
            expires_at_epoch_secs: Some(now_epoch_secs() + 3600),
            dpop_private_key_pem: Some(pem),
            cf_access: None,
            expected_environment_id: "env-1".to_string(),
        }));
        let (ev_tx, _ev_rx) = mpsc::channel(8);

        let (res_a, res_b) = tokio::join!(
            fetch_thread_history_with_renewal(&auth, &creds, &ev_tx, "t-1", "cur-a"),
            fetch_thread_history_with_renewal(&auth, &creds, &ev_tx, "t-1", "cur-b"),
        );
        server.await.unwrap();

        assert_eq!(res_a.expect("first concurrent fetch should succeed").snapshot_sequence, 77);
        assert_eq!(res_b.expect("second concurrent fetch should succeed").snapshot_sequence, 77);
        assert_eq!(renew_calls.load(Ordering::SeqCst), 1);
        assert_eq!(creds.lock().await.access_token, "tok-shared");
    }
}
