use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use t3_auth::{AuthClient, AuthError, CloudflareAccessToken, DpopSigner, P256DpopSigner};
use t3_proto::{ConnectConfig, DEFAULT_RPC_TIMEOUT, ProtoError, RpcConnection, RpcStream};
use t3_wire::methods;
use t3_wire::{
    ServerConfigStreamEvent, ShellSnapshot, ShellStreamItem, SubscribeServerConfigInput,
    SubscribeShellInput, SubscribeThreadInput, ThreadStreamItem,
};
use thiserror::Error;
use tokio::sync::{RwLock, mpsc, oneshot, watch};
use tokio::time::Instant;

use crate::config::{
    HostResourceTelemetryView, ProviderCatalogEntry, QuotaAccountView, ServerConfigStore,
    parse_resource_telemetry,
};
use crate::shell::{ShellStore, SidebarViewModel};
use crate::thread::{CachedThreadSeed, ThreadDetailViewModel, ThreadStore, ThreadVisit};

const COALESCE_INTERVAL: Duration = Duration::from_millis(33); // ~30 Hz UI push cap
const CACHE_PERSIST_INTERVAL: Duration = Duration::from_secs(2);
const RENEW_BEFORE_EXPIRY_SECS: i64 = 300;
const INITIAL_BACKOFF_MS: u64 = 500;
const MAX_BACKOFF_MS: u64 = 15_000;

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
    ConfigUpdated {
        providers: Vec<ProviderCatalogEntry>,
        quota_accounts: Vec<QuotaAccountView>,
    },
    TelemetryUpdated(HostResourceTelemetryView),
}

enum ControlMsg {
    SelectThread {
        visit: ThreadVisit,
        target: Option<(String, Option<CachedThreadSeed>)>,
    },
    CallRpc {
        deadline: Instant,
        method: String,
        payload: Value,
        reply: oneshot::Sender<Result<Value, SyncError>>,
    },
    ReconnectNow,
    Shutdown,
}

#[derive(Clone)]
pub struct SupervisorHandle {
    tx: mpsc::Sender<ControlMsg>,
    visits: Arc<Mutex<u64>>,
    shutdown_tx: watch::Sender<bool>,
    state: Arc<RwLock<ConnectionState>>,
    shell: Arc<RwLock<ShellStore>>,
    active_thread: Arc<RwLock<Option<ThreadStore>>>,
}

impl SupervisorHandle {
    pub async fn connection_state(&self) -> ConnectionState {
        self.state.read().await.clone()
    }

    pub async fn sidebar_view(&self) -> SidebarViewModel {
        self.shell.read().await.view_model()
    }

    pub async fn active_thread_view(&self) -> Option<ThreadDetailViewModel> {
        self.active_thread.read().await.as_ref()
            .filter(|store| store.visit.as_ref().is_some_and(ThreadVisit::is_current))
            .map(ThreadStore::view_model)
    }

    pub async fn diff_turn_count_for(&self, thread_id: &str) -> Option<u64> {
        self.active_thread
            .read()
            .await
            .as_ref()
            .filter(|store| store.visit.as_ref().is_some_and(ThreadVisit::is_current))?
            .diff_turn_count_for(thread_id)
    }

    pub fn reserve_thread_visit(&self) -> ThreadVisit {
        ThreadVisit::reserve(&self.visits)
    }

    pub async fn select_thread(
        &self,
        visit: ThreadVisit,
        target: Option<(String, Option<CachedThreadSeed>)>,
    ) -> Result<(), SyncError> {
        if !visit.belongs_to(&self.visits) {
            return Err(SyncError::NotConnected);
        }
        if visit.is_current() {
            self.tx.send(ControlMsg::SelectThread { visit, target }).await
                .map_err(|_| SyncError::Shutdown)?;
        }
        Ok(())
    }

    pub async fn dispatch_command(&self, command: Value) -> Result<Value, SyncError> {
        self.call_rpc(methods::DISPATCH_COMMAND, command).await
    }

    pub async fn call_rpc(&self, method: &str, payload: Value) -> Result<Value, SyncError> {
        let deadline = Instant::now() + DEFAULT_RPC_TIMEOUT;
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
    let active_thread = Arc::new(RwLock::new(None));

    let handle = SupervisorHandle {
        tx: ctrl_tx,
        visits: Default::default(),
        shutdown_tx,
        state: Arc::clone(&state),
        shell: Arc::clone(&shell),
        active_thread: Arc::clone(&active_thread),
    };

    tokio::spawn(run_supervisor(
        creds,
        ctrl_rx,
        shutdown_rx,
        ev_tx,
        state,
        shell,
        active_thread,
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

async fn establish_connection(
    creds: &mut SessionCredentials,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    state: &Arc<RwLock<ConnectionState>>,
) -> Result<(RpcConnection, RpcStream, ServerConfigStore, String, String), SyncError> {
    set_conn_state(state, ev_tx, ConnectionState::Connecting).await;
    let auth = AuthClient::new(&creds.url, creds.cf_access.clone())?;

    // Proactive DPoP renewal before connecting if close to expiry.
    if let Err(err) = maybe_renew_token(creds, &auth, ev_tx, false).await {
        tracing::warn!(error = %err, "proactive DPoP renewal failed; trying current token");
    }

    let signer = match creds.dpop_private_key_pem.as_deref() {
        Some(pem) => Some(P256DpopSigner::from_pkcs8_pem(pem)?),
        None => None,
    };
    let signer_ref: Option<&dyn DpopSigner> = signer.as_ref().map(|s| s as &dyn DpopSigner);

    let ws_url = match auth.resolve_ws_url(&creds.access_token, signer_ref).await {
        Ok(url) => url,
        Err(AuthError::Rejected { status: 401, .. }) if creds.dpop_private_key_pem.is_some() => {
            // Token expired on server -> attempt one in-place DPoP renewal before surfacing AuthRequired.
            maybe_renew_token(creds, &auth, ev_tx, true).await?;
            auth.resolve_ws_url(&creds.access_token, signer_ref).await?
        }
        Err(err) => return Err(SyncError::Auth(err)),
    };

    let gateway_headers = auth.ws_gateway_headers(&ws_url);
    let mut cfg = ConnectConfig::new(ws_url.to_string());
    cfg.extra_headers = gateway_headers;

    set_conn_state(state, ev_tx, ConnectionState::Handshaking).await;
    let conn = RpcConnection::connect(cfg).await?;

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
    let (env_id, server_version) = loop {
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
            break (
                config.environment.environment_id,
                config.environment.server_version,
            );
        }
    };

    Ok((conn, cfg_stream, config_store, env_id, server_version))
}

async fn run_supervisor(
    mut creds: SessionCredentials,
    mut ctrl_rx: mpsc::Receiver<ControlMsg>,
    mut shutdown_rx: watch::Receiver<bool>,
    ev_tx: mpsc::Sender<SupervisorEvent>,
    state: Arc<RwLock<ConnectionState>>,
    shell: Arc<RwLock<ShellStore>>,
    active_thread: Arc<RwLock<Option<ThreadStore>>>,
) {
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
            res = establish_connection(&mut creds, &ev_tx, &state) => res,
        };
        match connect_result {
            Ok((conn, mut cfg_stream, mut config_store, env_id, server_version)) => {
                set_conn_state(
                    &state,
                    &ev_tx,
                    ConnectionState::Live {
                        environment_id: env_id,
                        server_version,
                    },
                )
                .await;

                let _ = ev_tx
                    .send(SupervisorEvent::ConfigUpdated {
                        providers: config_store.providers(),
                        quota_accounts: config_store.quota_accounts(),
                    })
                    .await;

                // Keep serverConfig stream drained and emit live provider/quota updates.
                let cfg_ev_tx = ev_tx.clone();
                let cfg_task = tokio::spawn(async move {
                    while let Some(res) = cfg_stream.next().await {
                        match res {
                            Ok(raw) => {
                                if let Ok(ev) = ServerConfigStreamEvent::from_raw(raw)
                                    && config_store.apply_event(&ev)
                                {
                                    let _ = cfg_ev_tx
                                        .send(SupervisorEvent::ConfigUpdated {
                                            providers: config_store.providers(),
                                            quota_accounts: config_store.quota_accounts(),
                                        })
                                        .await;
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

                // Run the active session until socket drop, reconnect request, or shutdown.
                let outcome = run_connected_session(
                    &conn,
                    &mut ctrl_rx,
                    &mut shutdown_rx,
                    &ev_tx,
                    &shell,
                    &active_thread,
                )
                .await;

                cfg_task.abort();
                telemetry_task.abort();
                {
                    shell.write().await.mark_disconnected();
                    if let Some(t) = active_thread.write().await.as_mut() {
                        t.mark_disconnected();
                    }
                }

                match outcome {
                    SessionEnd::Shutdown => {
                        set_conn_state(&state, &ev_tx, ConnectionState::Disconnected).await;
                        break 'outer;
                    }
                    SessionEnd::Reconnect(reason) => {
                        attempt = 1;
                        set_conn_state(
                            &state,
                            &ev_tx,
                            ConnectionState::Reconnecting {
                                attempt,
                                backoff_ms: INITIAL_BACKOFF_MS,
                                reason,
                            },
                        )
                        .await;
                    }
                }
            }
            Err(SyncError::Auth(AuthError::CfAccessBlocked { status }))
            | Err(SyncError::Proto(ProtoError::CfAccessBlocked { status })) => {
                set_conn_state(&state, &ev_tx, ConnectionState::CfAccessBlocked { status }).await;
                if wait_for_manual_retry_or_shutdown(&mut ctrl_rx, &mut shutdown_rx, &active_thread, &ev_tx).await {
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
                if wait_for_manual_retry_or_shutdown(&mut ctrl_rx, &mut shutdown_rx, &active_thread, &ev_tx).await {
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
                                Some(ControlMsg::SelectThread { visit, target }) => {
                                    apply_selection(&active_thread, &ev_tx, &visit, target, || ()).await;
                                }
                                Some(ControlMsg::CallRpc { reply, .. }) => {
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
    active_thread: &Arc<RwLock<Option<ThreadStore>>>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
) -> bool {
    while let Some(msg) = next_control(ctrl_rx, shutdown_rx).await {
        match msg {
            ControlMsg::Shutdown => return true,
            ControlMsg::ReconnectNow => return false,
            ControlMsg::SelectThread { visit, target } => {
                apply_selection(active_thread, ev_tx, &visit, target, || ()).await;
            }
            ControlMsg::CallRpc { reply, .. } => {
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
    let store = target.map(|(id, seed)| {
        let mut store = match seed {
            Some(seed) => ThreadStore::from_cached(id, seed),
            None => ThreadStore::new(id),
        };
        store.visit = Some(visit.clone());
        store
    });
    let view = store.as_ref().map(ThreadStore::view_model);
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

async fn subscribe_thread_stream(
    conn: &RpcConnection,
    active_thread: &Arc<RwLock<Option<ThreadStore>>>,
    force_full: bool,
    current: &mut Option<RpcStream>,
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
        let after_sequence = if force_full {
            None
        } else {
            store.last_sequence()
        };
        (store.thread_id().to_string(), after_sequence, visit)
    };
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

async fn run_connected_session(
    conn: &RpcConnection,
    ctrl_rx: &mut mpsc::Receiver<ControlMsg>,
    shutdown_rx: &mut watch::Receiver<bool>,
    ev_tx: &mpsc::Sender<SupervisorEvent>,
    shell: &Arc<RwLock<ShellStore>>,
    active_thread: &Arc<RwLock<Option<ThreadStore>>>,
) -> SessionEnd {
    let mut shell_stream = match subscribe_shell_stream(conn, shell, false).await {
        Ok(s) => s,
        Err(err) => return SessionEnd::Reconnect(format!("subscribeShell failed: {err}")),
    };

    let mut thread_stream = None;
    if let Err(err) = subscribe_thread_stream(conn, active_thread, false, &mut thread_stream).await {
        tracing::warn!(error = %err, "initial subscribeThread failed");
    }

    let mut shell_dirty = false;
    let mut shell_needs_persist = false;
    let mut shell_persist_now = false;
    let mut thread_dirty = false;
    let mut thread_needs_persist = false;
    let mut thread_persist_now = false;
    let mut coalesce_tick = tokio::time::interval(COALESCE_INTERVAL);
    coalesce_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut persist_tick = tokio::time::interval(CACHE_PERSIST_INTERVAL);
    persist_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = persist_tick.tick(), if shell_needs_persist || thread_needs_persist => {
                if shell_needs_persist {
                    shell_needs_persist = false;
                    let (view, snap) = {
                        let guard = shell.read().await;
                        (guard.view_model(), guard.snapshot().cloned())
                    };
                    let _ = ev_tx.send(SupervisorEvent::ShellUpdated { view, snapshot: snap }).await;
                }
                if thread_needs_persist {
                    thread_needs_persist = false;
                    let payload = {
                        let guard = active_thread.read().await;
                        guard.as_ref().map(|t| (
                            t.thread_id().to_string(),
                            t.view_model(),
                            build_cached_seed(t),
                        ))
                    };
                    if let Some((thread_id, view, persist)) = payload {
                        let _ = ev_tx.send(SupervisorEvent::ThreadUpdated {
                            thread_id,
                            view,
                            persist,
                        }).await;
                    }
                }
            }

            _ = coalesce_tick.tick(), if shell_dirty || thread_dirty => {
                if shell_dirty {
                    shell_dirty = false;
                    let include_snap = shell_persist_now;
                    shell_persist_now = false;
                    if include_snap {
                        shell_needs_persist = false;
                    }
                    let (view, snap) = {
                        let guard = shell.read().await;
                        (
                            guard.view_model(),
                            if include_snap { guard.snapshot().cloned() } else { None },
                        )
                    };
                    let _ = ev_tx.send(SupervisorEvent::ShellUpdated { view, snapshot: snap }).await;
                }
                if thread_dirty {
                    thread_dirty = false;
                    let include_snap = thread_persist_now;
                    thread_persist_now = false;
                    if include_snap {
                        thread_needs_persist = false;
                    }
                    let payload = {
                        let guard = active_thread.read().await;
                        guard.as_ref().map(|t| (
                            t.thread_id().to_string(),
                            t.view_model(),
                            if include_snap { build_cached_seed(t) } else { None },
                        ))
                    };
                    if let Some((thread_id, view, persist)) = payload {
                        let _ = ev_tx.send(SupervisorEvent::ThreadUpdated {
                            thread_id,
                            view,
                            persist,
                        }).await;
                    }
                }
            }

            maybe_shell = shell_stream.next() => {
                match maybe_shell {
                    Some(Ok(raw)) => {
                        match ShellStreamItem::from_raw(raw) {
                            Ok(item) => {
                                let outcome = shell.write().await.apply_item(item);
                                if outcome.snapshot_required {
                                    tracing::info!("shell requested full snapshot; resubscribing without cursor");
                                    shell_stream.interrupt().await;
                                    match subscribe_shell_stream(conn, shell, true).await {
                                        Ok(s) => shell_stream = s,
                                        Err(e) => return SessionEnd::Reconnect(e.to_string()),
                                    }
                                } else if outcome.changed || outcome.became_live {
                                    shell_dirty = true;
                                    shell_needs_persist = true;
                                    if outcome.became_live {
                                        shell_persist_now = true;
                                    }
                                }
                            }
                            Err(err) => {
                                tracing::warn!(error = %err, "shell item decode failed; reloading full snapshot");
                                shell_stream.interrupt().await;
                                match subscribe_shell_stream(conn, shell, true).await {
                                    Ok(s) => shell_stream = s,
                                    Err(e) => return SessionEnd::Reconnect(e.to_string()),
                                }
                            }
                        }
                    }
                    Some(Err(err)) => {
                        return SessionEnd::Reconnect(format!("shell stream error: {err}"));
                    }
                    None => {
                        return SessionEnd::Reconnect("shell stream ended".to_string());
                    }
                }
            }

            maybe_thread = async {
                match thread_stream.as_mut() {
                    Some(s) => s.next().await,
                    None => std::future::pending().await,
                }
            } => {
                match maybe_thread {
                    Some(Ok(raw)) => {
                        match ThreadStreamItem::from_raw(raw) {
                            Ok(item) => {
                                let res = {
                                    let mut guard = active_thread.write().await;
                                    guard.as_mut().map(|t| t.apply_stream_item(item))
                                };
                                match res {
                                    Some(Ok(outcome)) if outcome.changed || outcome.became_live => {
                                        thread_dirty = true;
                                        thread_needs_persist = true;
                                        if outcome.became_live {
                                            thread_persist_now = true;
                                        }
                                    }
                                    Some(Err(err)) => {
                                        tracing::warn!(error = %err, "thread item decode error; reloading full snapshot");
                                        if let Some(mut old) = thread_stream.take() {
                                            old.interrupt().await;
                                        }
                                        let _ = subscribe_thread_stream(conn, active_thread, true, &mut thread_stream).await;
                                    }
                                    _ => {}
                                }
                            }
                            Err(err) => {
                                tracing::warn!(error = %err, "thread stream envelope decode error; reloading");
                                if let Some(mut old) = thread_stream.take() {
                                    old.interrupt().await;
                                }
                                let _ = subscribe_thread_stream(conn, active_thread, true, &mut thread_stream).await;
                            }
                        }
                    }
                    Some(Err(err)) => {
                        tracing::warn!(error = %err, "thread stream errored");
                        thread_stream = None;
                        if let Some(t) = active_thread.write().await.as_mut() {
                            t.mark_error(err.to_string());
                            thread_dirty = true;
                        }
                    }
                    None => {
                        thread_stream = None;
                    }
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
                        if thread_needs_persist {
                            let payload = {
                                let guard = active_thread.read().await;
                                guard.as_ref().map(|t| (
                                    t.thread_id().to_string(),
                                    t.view_model(),
                                    build_cached_seed(t),
                                ))
                            };
                            if let Some((thread_id, view, persist)) = payload {
                                let _ = ev_tx.send(SupervisorEvent::ThreadUpdated {
                                    thread_id,
                                    view,
                                    persist,
                                }).await;
                            }
                        }
                        // Dropping the streams interrupts without waiting for space in the old socket.
                        return SessionEnd::Shutdown;
                    }
                    Some(ControlMsg::ReconnectNow) => {
                        shell_stream.interrupt().await;
                        if let Some(mut ts) = thread_stream.take() {
                            ts.interrupt().await;
                        }
                        return SessionEnd::Reconnect("manual reconnect".to_string());
                    }
                    Some(ControlMsg::SelectThread { visit, target }) => {
                        let Some(previous) = apply_selection(active_thread, ev_tx, &visit, target, || thread_stream.take()).await else {
                            continue;
                        };
                        thread_dirty = false;
                        thread_needs_persist = false;
                        thread_persist_now = false;
                        if let Some(mut old) = previous { old.interrupt().await; }
                        if let Err(err) = subscribe_thread_stream(conn, active_thread, false, &mut thread_stream).await {
                            tracing::warn!(error = %err, "subscribeThread failed");
                        }
                    }
                    Some(ControlMsg::CallRpc { deadline, method, payload, reply }) => {
                        complete_rpc(shutdown_rx, reply, async {
                            let raw = conn.call_raw_until(&method, payload, deadline).await?;
                            Ok(serde_json::from_str(raw.get())?)
                        }).await;
                    }
                }
            }
        }
    }
}

async fn complete_rpc(
    shutdown: &mut watch::Receiver<bool>,
    mut reply: oneshot::Sender<Result<Value, SyncError>>,
    work: impl Future<Output = Result<Value, SyncError>>,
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
            active_thread: Default::default(),
        };
        let (events, mut views) = mpsc::channel(4);
        let first = handle.reserve_thread_visit();
        handle.select_thread(first.clone(), Some(("A".into(), None))).await.unwrap();
        let delayed = queue.recv().await.unwrap();
        let (release, gate) = oneshot::channel();
        let delayed = tokio::spawn(async move { gate.await.unwrap(); delayed });

        let second = handle.reserve_thread_visit();
        handle.select_thread(second.clone(), Some(("B".into(), None))).await.unwrap();
        let Some(ControlMsg::SelectThread { visit, target }) = queue.recv().await else { panic!() };
        let mut subscribed = None;
        let replaced = apply_selection(&handle.active_thread, &events, &visit, target, || subscribed.take()).await;
        assert!(matches!(replaced, Some(None)));
        let (b_updates, live) = mpsc::channel(1);
        second.commit(|| subscribed = Some(live)).unwrap();
        let Some(SupervisorEvent::ThreadUpdated { view, .. }) = views.recv().await else { panic!() };
        assert_eq!((view.thread_id.as_str(), view.visit_id), ("B", second.id()));

        release.send(()).unwrap();
        let ControlMsg::SelectThread { visit, target } = delayed.await.unwrap() else { panic!() };
        assert!(apply_selection(&handle.active_thread, &events, &visit, target, || subscribed.take()).await.is_none());
        assert!(views.try_recv().is_err());
        b_updates.send("B update after delayed A").await.unwrap();
        assert_eq!(subscribed.as_mut().unwrap().recv().await, Some("B update after delayed A"));
        assert_eq!(handle.active_thread_view().await.unwrap().visit_id, second.id());

        let reopened = handle.reserve_thread_visit();
        assert!(apply_selection(&handle.active_thread, &events, &reopened, Some(("A".into(), None)),
            || subscribed.take()).await.unwrap().is_some());
        assert!(first.commit(|| panic!("late first-A stream installed on second A")).is_none());
        assert_eq!(handle.active_thread_view().await.unwrap().visit_id, reopened.id());
        let clear = handle.reserve_thread_visit();
        assert!(apply_selection(&handle.active_thread, &events, &clear, None, || ()).await.is_some());
        assert!(apply_selection(&handle.active_thread, &events, &reopened, Some(("A".into(), None)), || ()).await.is_none());
        assert!(handle.active_thread_view().await.is_none());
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
            active_thread: Default::default(),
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
        let (reply, received) = oneshot::channel();
        drop(received);
        complete_rpc(&mut shutdown, reply, async { panic!("cancelled work started") }).await;
    }
}
