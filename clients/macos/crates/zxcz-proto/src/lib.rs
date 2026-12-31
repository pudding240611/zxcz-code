use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use socket2::{SockRef, TcpKeepalive};
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;
use tokio::time::{Instant, MissedTickBehavior};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

/// Prefix marking non-final parts of a split WebSocket text frame (`frameParts=1`).
pub const FRAME_PART_PREFIX: char = '\u{001e}';
pub const MAX_REASSEMBLED_FRAME_BYTES: usize = 64 * 1024 * 1024;
pub const DEFAULT_LIVENESS_TIMEOUT: Duration = Duration::from_secs(45);
pub const DEFAULT_PING_INTERVAL: Duration = Duration::from_secs(10);
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
pub const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(60);
const TCP_KEEPALIVE_TIME: Duration = Duration::from_secs(20);
const TCP_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(10);
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "linux", target_os = "freebsd"))]
const TCP_KEEPALIVE_RETRIES: u32 = 3;

#[derive(Debug, Error)]
pub enum ProtoError {
    #[error("websocket upgrade rejected (HTTP {status}): {detail}")]
    UpgradeRejected { status: u16, detail: String },
    #[error("orchestration protocol version mismatch (HTTP 426): {detail}")]
    ProtocolIncompatible { detail: String },
    #[error("cloudflare access blocked websocket upgrade (HTTP {status})")]
    CfAccessBlocked { status: u16 },
    #[error("websocket transport error: {0}")]
    Transport(String),
    #[error("connection liveness timeout after {0:?}")]
    LivenessTimeout(Duration),
    #[error("RPC deadline elapsed; the result is unknown")]
    RpcTimeout,
    #[error("rpc call failed: {0}")]
    RpcFailure(String),
    #[error("rpc defect: {0}")]
    RpcDefect(String),
    #[error("rpc serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("rpc session closed")]
    Closed,
}

impl ProtoError {
    /// Returns `true` when the error represents a transient socket/transport failure
    /// (such as Broken pipe, Connection reset, or liveness timeout) rather than an
    /// auth/protocol/application rejection.
    pub fn is_transient_transport(&self) -> bool {
        matches!(
            self,
            Self::Transport(_) | Self::LivenessTimeout(_) | Self::Closed
        )
    }

    /// Clones a connection-termination reason for failing pending unary/stream callers
    /// without double-wrapping `ProtoError::Transport`.
    pub(crate) fn clone_for_pending(&self) -> Self {
        match self {
            Self::Transport(msg) => Self::Transport(msg.clone()),
            Self::LivenessTimeout(dur) => Self::LivenessTimeout(*dur),
            Self::Closed => Self::Closed,
            other => Self::Transport(other.to_string()),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "_tag")]
enum ClientMessage<'a, P: Serialize + ?Sized = serde_json::Value> {
    Request {
        id: String,
        tag: &'a str,
        payload: &'a P,
        headers: Vec<(String, String)>,
    },
    Ack {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Interrupt {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Ping,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerMessageEnvelope {
    #[serde(rename = "_tag")]
    tag: String,
    #[serde(default)]
    request_id: Option<RequestIdWire>,
    #[serde(default)]
    values: Option<Vec<Box<RawValue>>>,
    #[serde(default)]
    exit: Option<Box<RawValue>>,
    #[serde(default)]
    defect: Option<Box<RawValue>>,
}

#[derive(Debug, Deserialize)]
struct ExitEnvelope {
    #[serde(rename = "_tag")]
    tag: String,
    #[serde(default)]
    value: Option<Box<RawValue>>,
    #[serde(default)]
    cause: Option<Box<RawValue>>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RequestIdWire {
    String(String),
    Number(u64),
}

impl RequestIdWire {
    fn as_key(&self) -> String {
        match self {
            Self::String(s) => s.clone(),
            Self::Number(n) => n.to_string(),
        }
    }
}

/// Reassembles `\u001e`-prefixed split WebSocket text frames (`frameParts=1`) with a hard byte cap.
pub struct FramePartJoiner {
    pending: String,
    max_bytes: usize,
}

impl Default for FramePartJoiner {
    fn default() -> Self {
        Self::with_max_bytes(MAX_REASSEMBLED_FRAME_BYTES)
    }
}

impl FramePartJoiner {
    pub fn with_max_bytes(max_bytes: usize) -> Self {
        Self {
            pending: String::new(),
            max_bytes,
        }
    }

    /// Returns `Ok(Some(complete_json_frame))` when a whole message is ready,
    /// `Ok(None)` when a non-final part was buffered (still counts as socket liveness),
    /// or `Err` if reassembled size would exceed `max_bytes`.
    pub fn push<'a>(&mut self, frame: &'a str) -> Result<Option<Cow<'a, str>>, ProtoError> {
        if let Some(rest) = frame.strip_prefix(FRAME_PART_PREFIX) {
            if self.pending.len().saturating_add(rest.len()) > self.max_bytes {
                self.pending.clear();
                return Err(ProtoError::Transport(format!(
                    "split frame exceeded max size ({} bytes)",
                    self.max_bytes
                )));
            }
            self.pending.push_str(rest);
            return Ok(None);
        }
        if self.pending.is_empty() {
            if frame.len() > self.max_bytes {
                return Err(ProtoError::Transport(format!(
                    "frame exceeded max size ({} bytes)",
                    self.max_bytes
                )));
            }
            return Ok(Some(Cow::Borrowed(frame)));
        }
        if self.pending.len().saturating_add(frame.len()) > self.max_bytes {
            self.pending.clear();
            return Err(ProtoError::Transport(format!(
                "split frame exceeded max size ({} bytes)",
                self.max_bytes
            )));
        }
        let mut complete = std::mem::take(&mut self.pending);
        complete.push_str(frame);
        Ok(Some(Cow::Owned(complete)))
    }
}

pub enum StreamEvent {
    Item(Box<RawValue>),
    End,
    Error(ProtoError),
}

pub enum StreamTryRecv {
    Item(Box<RawValue>),
    Empty,
    Ended,
    Error(ProtoError),
}

pub struct RpcStream {
    request_id: String,
    rx: mpsc::Receiver<StreamEvent>,
    outbound: mpsc::Sender<String>,
    closed: bool,
}

impl RpcStream {
    pub async fn next(&mut self) -> Option<Result<Box<RawValue>, ProtoError>> {
        let ev = self.rx.recv().await?;
        self.map_event(ev)
    }

    pub fn try_next(&mut self) -> StreamTryRecv {
        if self.closed {
            return StreamTryRecv::Ended;
        }
        match self.rx.try_recv() {
            Ok(StreamEvent::Item(raw)) => StreamTryRecv::Item(raw),
            Ok(StreamEvent::End) => {
                self.closed = true;
                StreamTryRecv::Ended
            }
            Ok(StreamEvent::Error(err)) => {
                self.closed = true;
                StreamTryRecv::Error(err)
            }
            Err(mpsc::error::TryRecvError::Empty) => StreamTryRecv::Empty,
            Err(mpsc::error::TryRecvError::Disconnected) => {
                self.closed = true;
                StreamTryRecv::Ended
            }
        }
    }

    fn map_event(&mut self, ev: StreamEvent) -> Option<Result<Box<RawValue>, ProtoError>> {
        match ev {
            StreamEvent::Item(raw) => Some(Ok(raw)),
            StreamEvent::End => {
                self.closed = true;
                None
            }
            StreamEvent::Error(err) => {
                self.closed = true;
                Some(Err(err))
            }
        }
    }

    pub async fn interrupt(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        if let Some(text) = interrupt_frame(&self.request_id) {
            let _ = self.outbound.send(text).await;
        }
    }
}

impl Drop for RpcStream {
    fn drop(&mut self) {
        if !self.closed && let Some(text) = interrupt_frame(&self.request_id) {
            let _ = self.outbound.try_send(text);
        }
    }
}

fn interrupt_frame(id: &str) -> Option<String> {
    serde_json::to_string(&ClientMessage::<serde_json::Value>::Interrupt {
        request_id: id.to_owned(),
    })
    .ok()
}

enum PendingRequest {
    Unary(oneshot::Sender<Result<Box<RawValue>, ProtoError>>),
    Stream(mpsc::Sender<StreamEvent>),
}

#[derive(Default)]
struct Pending(Mutex<HashMap<String, PendingRequest>>);

impl Pending {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, PendingRequest>> {
        self.0.lock().unwrap_or_else(|poison| poison.into_inner())
    }
}

struct PendingUnary<'a> {
    conn: &'a RpcConnection,
    id: &'a str,
}

impl Drop for PendingUnary<'_> {
    fn drop(&mut self) {
        if self.conn.pending.lock().remove(self.id).is_some() {
            // The peer may already have applied a write. Interrupt once, never replay it.
            if let Some(text) = interrupt_frame(self.id) {
                let _ = self.conn.outbound.try_send(text);
            }
        }
    }
}

/// Keep a connection handle while consuming its streams; the last handle closes the transport.
#[derive(Clone)]
pub struct RpcConnection {
    next_id: Arc<AtomicU64>,
    outbound: mpsc::Sender<String>,
    pending: Arc<Pending>,
    inbound_frames: Arc<AtomicU64>,
    // Only connection handles own these workers; ACK/Pong senders must not keep the socket alive.
    _io: Arc<JoinSet<()>>,
}

pub struct ConnectConfig {
    pub ws_url: String,
    pub extra_headers: Vec<(String, String)>,
    pub liveness_timeout: Duration,
    pub ping_interval: Duration,
    pub raw_frame_tap: Option<mpsc::UnboundedSender<String>>,
}

impl ConnectConfig {
    pub fn new(ws_url: impl Into<String>) -> Self {
        Self {
            ws_url: ws_url.into(),
            extra_headers: Vec::new(),
            liveness_timeout: DEFAULT_LIVENESS_TIMEOUT,
            ping_interval: DEFAULT_PING_INTERVAL,
            raw_frame_tap: None,
        }
    }
}

impl RpcConnection {
    pub async fn connect(cfg: ConnectConfig) -> Result<Self, ProtoError> {
        let mut req = cfg
            .ws_url
            .as_str()
            .into_client_request()
            .map_err(|e| ProtoError::Transport(e.to_string()))?;

        req.headers_mut().insert(
            HeaderName::from_static("user-agent"),
            HeaderValue::from_static("zxcz-client"),
        );

        for (k, v) in &cfg.extra_headers {
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|e| ProtoError::Transport(e.to_string()))?;
            let value = HeaderValue::from_str(v)
                .map_err(|e| ProtoError::Transport(e.to_string()))?;
            req.headers_mut().insert(name, value);
        }

        let (ws_stream, _response) = tokio::time::timeout(DEFAULT_CONNECT_TIMEOUT, async move {
            let tcp = connect_tcp_with_keepalive(req.uri()).await?;
            tokio_tungstenite::client_async_tls_with_config(req, tcp, None, None)
                .await
                .map_err(map_tungstenite_connect_error)
        })
        .await
        .map_err(|_| ProtoError::Transport("websocket connect timed out after 15s".to_string()))??;

        Ok(Self::from_socket(ws_stream, cfg))
    }

    fn from_socket<S>(ws_stream: WebSocketStream<S>, cfg: ConnectConfig) -> Self
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (mut ws_sink, mut ws_rx) = ws_stream.split();
        let mut io = JoinSet::new();
        let (outbound_tx, mut outbound_rx) = mpsc::channel::<Message>(256);
        let (text_tx, mut text_rx) = mpsc::channel::<String>(256);
        let pending = Arc::new(Pending::default());
        let inbound_frames = Arc::new(AtomicU64::new(0));

        // Dedicated writer task so reader Ack/Pong sends can never self-deadlock on outbound_tx.
        let (writer_done_tx, mut writer_done_rx) = oneshot::channel::<ProtoError>();
        let writer_outbound = outbound_tx.clone();
        let forward_task = io.spawn(async move {
            while let Some(text) = text_rx.recv().await {
                if writer_outbound.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        });
        let writer_task = io.spawn(async move {
            let reason = 'writer: loop {
                let Some(first) = outbound_rx.recv().await else {
                    break ProtoError::Closed;
                };
                if let Err(err) = ws_sink.feed(first).await {
                    break ProtoError::Transport(err.to_string());
                }
                while let Ok(next) = outbound_rx.try_recv() {
                    if let Err(err) = ws_sink.feed(next).await {
                        break 'writer ProtoError::Transport(err.to_string());
                    }
                }
                if let Err(err) = ws_sink.flush().await {
                    break ProtoError::Transport(err.to_string());
                }
            };
            let _ = writer_done_tx.send(reason);
        });

        let pending_reader = Arc::clone(&pending);
        let inbound_reader = Arc::clone(&inbound_frames);
        let ack_tx = text_tx.clone();
        let pong_tx = outbound_tx.clone();
        let tap = cfg.raw_frame_tap;
        let liveness_timeout = cfg.liveness_timeout;
        let ping_interval = cfg.ping_interval;

        io.spawn(async move {
            let mut joiner = FramePartJoiner::default();
            let mut last_frame = Instant::now();
            // On macOS, monotonic `Instant` freezes while the system is asleep.
            // Track wall-clock time alongside `Instant` so waking from sleep immediately
            // retires a stale TCP/TUN socket instead of writing into a dead Broken pipe.
            let mut last_frame_wall = SystemTime::now();
            let mut ping_tick = tokio::time::interval(ping_interval);
            ping_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
            ping_tick.tick().await; // skip immediate first tick

            let close_reason: ProtoError = loop {
                tokio::select! {
                    res = &mut writer_done_rx => {
                        break res.unwrap_or(ProtoError::Closed);
                    }
                    _ = ping_tick.tick() => {
                        let wall_elapsed = SystemTime::now()
                            .duration_since(last_frame_wall)
                            .unwrap_or_default();
                        if last_frame.elapsed() >= liveness_timeout || wall_elapsed >= liveness_timeout {
                            break ProtoError::LivenessTimeout(liveness_timeout);
                        }
                        // Send both WebSocket protocol-level Ping (keeps Cloudflare/Nginx/TUN proxies warm)
                        // and RPC-level JSON Ping (keeps Effect RPC server liveness happy).
                        let _ = pong_tx.try_send(Message::Ping(Vec::new().into()));
                        if let Ok(ping_json) =
                            serde_json::to_string(&ClientMessage::<serde_json::Value>::Ping)
                        {
                            if pong_tx.send(Message::Text(ping_json.into())).await.is_err() {
                                break ProtoError::Closed;
                            }
                        }
                    }
                    maybe_in = ws_rx.next() => {
                        match maybe_in {
                            Some(Ok(Message::Text(text))) => {
                                last_frame = Instant::now();
                                last_frame_wall = SystemTime::now();
                                inbound_reader.fetch_add(1, Ordering::Relaxed);
                                let whole = match joiner.push(text.as_str()) {
                                    Ok(Some(whole)) => whole,
                                    Ok(None) => continue,
                                    Err(err) => break err,
                                };
                                if let Some(ref tap_tx) = tap {
                                    let _ = tap_tx.send(whole.as_ref().to_owned());
                                }
                                if let Err(err) =
                                    handle_server_frame(whole.as_ref(), &pending_reader, &ack_tx)
                                        .await
                                {
                                    tracing::warn!(%err, "failed to decode server RPC frame");
                                }
                            }
                            Some(Ok(Message::Ping(payload))) => {
                                last_frame = Instant::now();
                                last_frame_wall = SystemTime::now();
                                let _ = pong_tx.try_send(Message::Pong(payload));
                            }
                            Some(Ok(Message::Pong(_))) => {
                                last_frame = Instant::now();
                                last_frame_wall = SystemTime::now();
                            }
                            Some(Ok(Message::Close(_))) | None => {
                                break ProtoError::Closed;
                            }
                            Some(Ok(Message::Binary(_))) | Some(Ok(Message::Frame(_))) => {
                                last_frame = Instant::now();
                                last_frame_wall = SystemTime::now();
                            }
                            Some(Err(err)) => {
                                break ProtoError::Transport(err.to_string());
                            }
                        }
                    }
                }
            };

            forward_task.abort();
            writer_task.abort();

            let closed = std::mem::take(&mut *pending_reader.lock());
            for (_, req) in closed {
                match req {
                    PendingRequest::Unary(tx) => {
                        let _ = tx.send(Err(close_reason.clone_for_pending()));
                    }
                    PendingRequest::Stream(tx) => {
                        let _ = tx
                            .send(StreamEvent::Error(close_reason.clone_for_pending()))
                            .await;
                    }
                }
            }
        });

        Self {
            next_id: Arc::new(AtomicU64::new(1)),
            outbound: text_tx,
            pending,
            inbound_frames,
            _io: Arc::new(io),
        }
    }

    pub fn inbound_frame_count(&self) -> u64 {
        self.inbound_frames.load(Ordering::Relaxed)
    }

    pub async fn call_raw(
        &self,
        tag: &str,
        payload: serde_json::Value,
    ) -> Result<Box<RawValue>, ProtoError> {
        self.call_raw_until(tag, payload, Instant::now() + DEFAULT_RPC_TIMEOUT)
            .await
    }

    pub async fn call_raw_until(
        &self,
        tag: &str,
        payload: serde_json::Value,
        deadline: Instant,
    ) -> Result<Box<RawValue>, ProtoError> {
        self.call_raw_serializable_until(tag, &payload, deadline)
            .await
    }

    pub async fn call_raw_json(
        &self,
        tag: &str,
        payload_json: &str,
    ) -> Result<Box<RawValue>, ProtoError> {
        self.call_raw_json_until(tag, payload_json, Instant::now() + DEFAULT_RPC_TIMEOUT)
            .await
    }

    pub async fn call_raw_json_until(
        &self,
        tag: &str,
        payload_json: &str,
        deadline: Instant,
    ) -> Result<Box<RawValue>, ProtoError> {
        let raw_payload: Box<RawValue> = serde_json::from_str(payload_json)?;
        self.call_raw_serializable_until(tag, raw_payload.as_ref(), deadline)
            .await
    }

    async fn call_raw_serializable_until<P: Serialize + ?Sized>(
        &self,
        tag: &str,
        payload: &P,
        deadline: Instant,
    ) -> Result<Box<RawValue>, ProtoError> {
        let response = async {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
            let (tx, rx) = oneshot::channel();
            self.start_request(&id, tag, payload, PendingRequest::Unary(tx), Some(deadline))
                .await?;
            let _pending = PendingUnary { conn: self, id: &id };
            rx.await.map_err(|_| ProtoError::Closed)?
        };
        tokio::time::timeout_at(deadline, response)
            .await
            .map_err(|_| ProtoError::RpcTimeout)?
    }

    async fn start_request<P: Serialize + ?Sized>(
        &self,
        id: &str,
        tag: &str,
        payload: &P,
        entry: PendingRequest,
        deadline: Option<Instant>,
    ) -> Result<(), ProtoError> {
        let frame = serde_json::to_string(&ClientMessage::Request {
            id: id.to_owned(),
            tag,
            payload,
            headers: Vec::new(),
        })?;
        let permit = self.outbound.reserve().await.map_err(|_| ProtoError::Closed)?;
        if deadline.is_some_and(|limit| Instant::now() >= limit) {
            return Err(ProtoError::RpcTimeout);
        }
        self.pending.lock().insert(id.to_owned(), entry);
        permit.send(frame);
        Ok(())
    }

    pub async fn call<T: serde::de::DeserializeOwned>(
        &self,
        tag: &str,
        payload: serde_json::Value,
    ) -> Result<T, ProtoError> {
        let raw = self.call_raw(tag, payload).await?;
        Ok(serde_json::from_str(raw.get())?)
    }

    pub async fn subscribe_raw(
        &self,
        tag: &str,
        payload: serde_json::Value,
    ) -> Result<RpcStream, ProtoError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, rx) = mpsc::channel(128);
        self.start_request(&id, tag, &payload, PendingRequest::Stream(tx), None)
            .await?;
        Ok(RpcStream {
            request_id: id,
            rx,
            outbound: self.outbound.clone(),
            closed: false,
        })
    }
}

async fn connect_tcp_with_keepalive(
    uri: &tokio_tungstenite::tungstenite::http::Uri,
) -> Result<TcpStream, ProtoError> {
    let scheme = uri.scheme_str().unwrap_or("ws");
    let raw_host = uri
        .host()
        .ok_or_else(|| ProtoError::Transport("missing host in websocket URL".to_string()))?;
    let host = raw_host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(raw_host);
    let port = uri.port_u16().unwrap_or_else(|| {
        if scheme.eq_ignore_ascii_case("wss") {
            443
        } else {
            80
        }
    });

    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|err| ProtoError::Transport(format!("IO error: {err}")))?;

    let mut last_err: Option<std::io::Error> = None;
    for addr in addrs {
        match TcpStream::connect(addr).await {
            Ok(tcp) => {
                if let Err(err) = tcp.set_nodelay(true) {
                    tracing::debug!(%err, "failed to enable TCP_NODELAY on websocket socket");
                }
                let mut keepalive = TcpKeepalive::new()
                    .with_time(TCP_KEEPALIVE_TIME)
                    .with_interval(TCP_KEEPALIVE_INTERVAL);
                #[cfg(any(
                    target_os = "macos",
                    target_os = "ios",
                    target_os = "linux",
                    target_os = "freebsd"
                ))]
                {
                    keepalive = keepalive.with_retries(TCP_KEEPALIVE_RETRIES);
                }
                if let Err(err) = SockRef::from(&tcp).set_tcp_keepalive(&keepalive) {
                    tracing::debug!(%err, "failed to enable TCP keepalive on websocket socket");
                }
                return Ok(tcp);
            }
            Err(err) => last_err = Some(err),
        }
    }

    Err(ProtoError::Transport(match last_err {
        Some(err) => format!("IO error: {err}"),
        None => format!("could not resolve host {host}:{port}"),
    }))
}

fn map_tungstenite_connect_error(err: tokio_tungstenite::tungstenite::Error) -> ProtoError {
    match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let detail = resp
                .body()
                .as_deref()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .unwrap_or_default();
            if status == 426 {
                ProtoError::ProtocolIncompatible { detail }
            } else if (300..400).contains(&status) || content_type.contains("text/html") {
                ProtoError::CfAccessBlocked { status }
            } else {
                ProtoError::UpgradeRejected { status, detail }
            }
        }
        other => ProtoError::Transport(other.to_string()),
    }
}

async fn handle_server_frame(
    frame: &str,
    pending: &Pending,
    ack_tx: &mpsc::Sender<String>,
) -> Result<(), serde_json::Error> {
    let trimmed = frame.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let messages: Vec<ServerMessageEnvelope> = if trimmed.starts_with('[') {
        serde_json::from_str(trimmed)?
    } else {
        vec![serde_json::from_str(trimmed)?]
    };

    for msg in messages {
        match msg.tag.as_str() {
            "Pong" => {}
            "Defect" => {
                if let Some(defect) = msg.defect {
                    tracing::error!(defect = defect.get(), "server sent connection-level RPC defect");
                }
            }
            "Chunk" => {
                let Some(request_id) = msg.request_id else {
                    continue;
                };
                let values = msg.values.unwrap_or_default();
                let key = request_id.as_key();
                let stream_tx = {
                    let guard = pending.lock();
                    match guard.get(&key) {
                        Some(PendingRequest::Stream(tx)) => Some(tx.clone()),
                        _ => None,
                    }
                };
                if let Some(tx) = stream_tx {
                    let mut dropped = false;
                    for raw in values {
                        if tx.send(StreamEvent::Item(raw)).await.is_err() {
                            dropped = true;
                            break;
                        }
                    }
                    if dropped {
                        pending.lock().remove(&key);
                    } else {
                        // Crucial: send Ack after queueing the chunk so the server's 8-chunk
                        // output window never stalls.
                        let ack = ClientMessage::<serde_json::Value>::Ack { request_id: key };
                        if let Ok(encoded) = serde_json::to_string(&ack) {
                            let _ = ack_tx.send(encoded).await;
                        }
                    }
                }
            }
            "Exit" => {
                let (Some(request_id), Some(exit_raw)) = (msg.request_id, msg.exit) else {
                    continue;
                };
                let exit: ExitEnvelope = serde_json::from_str(exit_raw.get())?;
                let key = request_id.as_key();
                let removed = pending.lock().remove(&key);
                let Some(entry) = removed else {
                    continue;
                };
                match (entry, exit.tag.as_str()) {
                    (PendingRequest::Unary(tx), "Success") => {
                        let value = exit.value.unwrap_or_else(|| {
                            RawValue::from_string("null".to_string()).expect("valid json")
                        });
                        let _ = tx.send(Ok(value));
                    }
                    (PendingRequest::Unary(tx), _) => {
                        let cause = exit
                            .cause
                            .map(|c| c.get().to_string())
                            .unwrap_or_else(|| exit_raw.get().to_string());
                        let _ = tx.send(Err(ProtoError::RpcFailure(cause)));
                    }
                    (PendingRequest::Stream(tx), "Success") => {
                        let _ = tx.send(StreamEvent::End).await;
                    }
                    (PendingRequest::Stream(tx), _) => {
                        let cause = exit
                            .cause
                            .map(|c| c.get().to_string())
                            .unwrap_or_else(|| exit_raw.get().to_string());
                        let _ = tx
                            .send(StreamEvent::Error(ProtoError::RpcFailure(cause)))
                            .await;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_connection(capacity: usize) -> (RpcConnection, mpsc::Receiver<String>) {
        let (outbound, wire) = mpsc::channel(capacity);
        let conn = RpcConnection {
            next_id: Arc::new(AtomicU64::new(1)),
            outbound,
            pending: Default::default(),
            inbound_frames: Default::default(),
            _io: Default::default(),
        };
        (conn, wire)
    }

    fn take_frame(wire: &mut mpsc::Receiver<String>) -> serde_json::Value {
        serde_json::from_str(&wire.try_recv().unwrap()).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn last_connection_owner_stops_backpressured_io_and_releases_waiters() {
        use tokio::io::AsyncReadExt;
        use tokio_tungstenite::tungstenite::protocol::Role;

        let (local, remote) = tokio::io::duplex(1);
        let client = WebSocketStream::from_raw_socket(local, Role::Client, None).await;
        let mut peer = WebSocketStream::from_raw_socket(remote, Role::Server, None).await;
        let (tap, mut frames) = mpsc::unbounded_channel();
        let mut cfg = ConnectConfig::new("ws://in-memory.invalid");
        cfg.raw_frame_tap = Some(tap);
        let first = RpcConnection::from_socket(client, cfg);
        let last = first.clone();
        drop(first);

        // Read just one byte of a normal subscription, leaving the writer backpressured.
        let mut stream = last.subscribe_raw("test.stream", serde_json::Value::Null).await.unwrap();
        peer.get_mut().read_u8().await.unwrap();
        let (slow, mut stalled) = mpsc::channel(1);
        slow.try_send(StreamEvent::Item(RawValue::from_string("0".into()).unwrap())).unwrap();
        last.pending.lock().insert("slow".into(), PendingRequest::Stream(slow));
        let (unary, waiting) = oneshot::channel();
        last.pending.lock().insert("waiting".into(), PendingRequest::Unary(unary));
        let chunk = r#"{"_tag":"Chunk","requestId":"slow","values":[1]}"#;
        peer.send(Message::Text(chunk.into())).await.unwrap();
        assert_eq!(frames.recv().await.as_deref(), Some(chunk));

        drop(last);
        tokio::time::timeout(Duration::from_secs(1), async {
            // No peer reads or consumer capacity are needed to release the three tasks.
            stream.outbound.closed().await;
            assert!(frames.recv().await.is_none());
            assert!(matches!(waiting.await, Err(_) | Ok(Err(_))));
            assert!(stream.next().await.is_none());
            assert!(stalled.recv().await.is_some());
            assert!(stalled.recv().await.is_none());
            peer.get_mut().read_to_end(&mut Vec::new()).await.unwrap();
        }).await.expect("connection-owned I/O did not stop");
    }

    #[tokio::test]
    async fn dropping_an_unanswered_unary_clears_just_its_registration() {
        let (conn, mut wire) = memory_connection(4);
        let mut remaining = std::pin::pin!(conn.call_raw("test.remaining", serde_json::Value::Null));
        assert!(futures_util::poll!(&mut remaining).is_pending());
        {
            let mut cancelled = std::pin::pin!(conn.call_raw("test.cancelled", serde_json::Value::Null));
            assert!(futures_util::poll!(&mut cancelled).is_pending());
        }
        assert_eq!(conn.pending.lock().len(), 1);
        assert_eq!(take_frame(&mut wire)["id"], "1");
        assert_eq!(take_frame(&mut wire)["id"], "2");
        assert_eq!(take_frame(&mut wire), serde_json::json!({"_tag":"Interrupt","requestId":"2"}));
        handle_server_frame(
            r#"[{"_tag":"Exit","requestId":"2","exit":{"_tag":"Success","value":0}},
                {"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":42}}]"#,
            &conn.pending,
            &conn.outbound,
        )
        .await
        .unwrap();
        assert_eq!(remaining.await.unwrap().get(), "42");
        assert!(conn.pending.lock().is_empty());
        assert!(wire.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn heartbeat_does_not_extend_unary_deadline() {
        let (conn, mut wire) = memory_connection(2);
        let mut call = std::pin::pin!(conn.call_raw("test.read", serde_json::Value::Null));
        assert!(futures_util::poll!(&mut call).is_pending());
        assert!(wire.try_recv().is_ok());
        tokio::time::advance(DEFAULT_RPC_TIMEOUT / 2).await;
        handle_server_frame(r#"{"_tag":"Pong"}"#, &conn.pending, &conn.outbound)
            .await
            .unwrap();
        tokio::time::advance(DEFAULT_RPC_TIMEOUT / 2).await;
        assert!(matches!(call.await, Err(ProtoError::RpcTimeout)));
        assert!(conn.pending.lock().is_empty());
        assert_eq!(take_frame(&mut wire), serde_json::json!({"_tag":"Interrupt","requestId":"1"}));
        assert!(wire.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn expired_work_is_not_registered_or_sent_even_after_capacity_returns() {
        let (conn, mut wire) = memory_connection(1);
        conn.outbound.try_send("occupied".into()).unwrap();
        let mut waiting = std::pin::pin!(conn.call_raw("test.queued", serde_json::Value::Null));
        assert!(futures_util::poll!(&mut waiting).is_pending());
        assert!(conn.pending.lock().is_empty());
        tokio::time::advance(DEFAULT_RPC_TIMEOUT).await;
        assert_eq!(wire.try_recv().unwrap(), "occupied");
        assert!(matches!(waiting.await, Err(ProtoError::RpcTimeout)));
        assert!(wire.try_recv().is_err());
        assert!(conn.pending.lock().is_empty());
    }

    #[test]
    fn reassembles_split_frame_parts() {
        let mut joiner = FramePartJoiner::default();
        assert_eq!(joiner.push("\u{001e}{\"_tag\":").unwrap(), None);
        assert_eq!(joiner.push("\u{001e}\"Pong\"").unwrap(), None);
        assert_eq!(
            joiner.push("}").unwrap().as_deref(),
            Some("{\"_tag\":\"Pong\"}")
        );
        let unsplit = joiner.push("{\"_tag\":\"Pong\"}").unwrap().unwrap();
        assert!(matches!(unsplit, Cow::Borrowed(_)));
        assert_eq!(unsplit.as_ref(), "{\"_tag\":\"Pong\"}");
    }

    #[test]
    fn rejects_oversized_split_frame_and_resets_buffer() {
        let mut joiner = FramePartJoiner::with_max_bytes(10);
        assert_eq!(joiner.push("\u{001e}123456").unwrap(), None);
        assert!(joiner.push("\u{001e}78901").is_err());
        // Buffer was cleared on overflow so subsequent small frame succeeds
        assert_eq!(joiner.push("ok").unwrap().as_deref(), Some("ok"));
    }

    #[test]
    fn encodes_effect_rpc_request_with_pair_headers() {
        let payload = serde_json::json!({ "threadId": "t-1" });
        let msg = ClientMessage::Request {
            id: "1".to_string(),
            tag: "orchestration.subscribeThread",
            payload: &payload,
            headers: Vec::new(),
        };
        let encoded = serde_json::to_string(&msg).unwrap();
        assert!(encoded.contains("\"_tag\":\"Request\""));
        assert!(encoded.contains("\"headers\":[]"));
    }

    #[test]
    fn decodes_chunk_and_exit_envelopes_with_raw_values() {
        let chunk: ServerMessageEnvelope = serde_json::from_str(
            r#"{"_tag":"Chunk","requestId":"1","values":[{"type":"snapshot","config":{}}]}"#,
        )
        .unwrap();
        assert_eq!(chunk.tag, "Chunk");
        assert_eq!(chunk.values.unwrap().len(), 1);

        let exit: ServerMessageEnvelope = serde_json::from_str(
            r#"{"_tag":"Exit","requestId":2,"exit":{"_tag":"Success","value":{"serverVersion":"0.1.14"}}}"#,
        )
        .unwrap();
        assert_eq!(exit.tag, "Exit");
        let parsed_exit: ExitEnvelope = serde_json::from_str(exit.exit.unwrap().get()).unwrap();
        assert_eq!(parsed_exit.tag, "Success");
        assert!(parsed_exit.value.unwrap().get().contains("0.1.14"));
    }

    #[test]
    fn clone_for_pending_preserves_transport_without_double_wrapping() {
        let err = ProtoError::Transport("IO error: Broken pipe (os error 32)".to_string());
        assert!(err.is_transient_transport());
        let cloned = err.clone_for_pending();
        assert_eq!(
            cloned.to_string(),
            "websocket transport error: IO error: Broken pipe (os error 32)"
        );
        assert!(ProtoError::Closed.is_transient_transport());
        assert!(ProtoError::LivenessTimeout(Duration::from_secs(45)).is_transient_transport());
        assert!(!ProtoError::RpcFailure("bad".into()).is_transient_transport());
        assert!(!ProtoError::CfAccessBlocked { status: 302 }.is_transient_transport());
    }

    #[tokio::test]
    async fn connect_sets_keepalive_and_completes_unary_rpc_over_loopback() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            if let Some(Ok(Message::Text(req))) = ws.next().await {
                let parsed: serde_json::Value = serde_json::from_str(req.as_str()).unwrap();
                let id = parsed["id"].as_str().unwrap();
                let reply = serde_json::json!({
                    "_tag": "Exit",
                    "requestId": id,
                    "exit": { "_tag": "Success", "value": { "ok": true } }
                });
                ws.send(Message::Text(reply.to_string().into())).await.unwrap();
            }
        });

        let conn = RpcConnection::connect(ConnectConfig::new(format!("ws://{addr}/ws")))
            .await
            .unwrap();
        let value: serde_json::Value = conn.call("test.ping", serde_json::json!({})).await.unwrap();
        assert_eq!(value["ok"], true);
        drop(conn);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn call_raw_json_passes_raw_payload_and_response() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            if let Some(Ok(Message::Text(req))) = ws.next().await {
                let parsed: serde_json::Value = serde_json::from_str(req.as_str()).unwrap();
                assert_eq!(parsed["payload"]["count"], 7);
                let id = parsed["id"].as_str().unwrap();
                let reply = serde_json::json!({
                    "_tag": "Exit",
                    "requestId": id,
                    "exit": { "_tag": "Success", "value": { "echo": "raw-ok" } }
                });
                ws.send(Message::Text(reply.to_string().into())).await.unwrap();
            }
        });

        let conn = RpcConnection::connect(ConnectConfig::new(format!("ws://{addr}/ws")))
            .await
            .unwrap();
        let raw = conn
            .call_raw_json("test.raw", r#"{"count":7}"#)
            .await
            .unwrap();
        assert_eq!(raw.get(), r#"{"echo":"raw-ok"}"#);
        assert!(conn.call_raw_json("test.bad", "{invalid").await.is_err());
        drop(conn);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn ws_handshake_omits_accept_language_and_locale_headers() {
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(req.starts_with("get /ws http/1.1"));
            assert!(
                req.contains("user-agent: zxcz-client"),
                "expected neutral User-Agent header: {req}"
            );
            assert!(!req.contains("accept-language:"), "unexpected Accept-Language header: {req}");
            assert!(!req.contains("x-timezone:"), "unexpected timezone header: {req}");
            assert!(!req.contains("x-locale:"), "unexpected locale header: {req}");
        });

        let _ = RpcConnection::connect(ConnectConfig::new(format!("ws://{addr}/ws"))).await;
        server.await.unwrap();
    }
}
