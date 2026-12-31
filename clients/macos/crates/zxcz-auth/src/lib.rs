use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::pkcs8::{DecodePrivateKey, EncodePrivateKey, LineEnding};
use rand::rngs::OsRng;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zxcz_wire::{
    EnvironmentDescriptor, ThreadHistoryPage, CLIENT_ANALYTICS_QUERY_PARAM,
    CLIENT_CAPABILITIES_QUERY_PARAM, DEFAULT_CLIENT_CAPABILITIES, ORCHESTRATION_PROTOCOL_HEADER,
    ORCHESTRATION_PROTOCOL_QUERY_PARAM, ORCHESTRATION_PROTOCOL_VERSION,
    SOCKET_FRAME_PARTS_QUERY_PARAM,
};
use thiserror::Error;
use url::Url;

pub const CF_ACCESS_CLIENT_ID_HEADER: &str = "CF-Access-Client-Id";
pub const CF_ACCESS_CLIENT_SECRET_HEADER: &str = "CF-Access-Client-Secret";

const GRANT_TYPE_TOKEN_EXCHANGE: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
const SUBJECT_TYPE_BOOTSTRAP: &str = "urn:t3:params:oauth:token-type:environment-bootstrap";
const SUBJECT_TYPE_ACCESS_TOKEN: &str = "urn:ietf:params:oauth:token-type:access_token";
const REQUESTED_TYPE_ACCESS_TOKEN: &str = "urn:ietf:params:oauth:token-type:access_token";
const TRANSIENT_HTTP_RETRY_DELAYS: [Duration; 5] = [
    Duration::from_millis(150),
    Duration::from_millis(300),
    Duration::from_millis(500),
    Duration::from_millis(800),
    Duration::from_millis(1200),
];

fn is_retryable_transport_error(err: &reqwest::Error, allow_timeout_retry: bool) -> bool {
    // Only retry pre-response transport/connection failures (e.g. Fake-IP TUN instant RST,
    // TLS handshake reset, Broken pipe) — never HTTP status rejections or decode errors.
    // Non-idempotent POSTs (such as DPoP token renewal) exclude timeouts so an already-rotated
    // token is never retried after a slow server response.
    if err.status().is_some() {
        return false;
    }
    if err.is_timeout() {
        return allow_timeout_retry;
    }
    err.is_connect() || err.is_request()
}

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("invalid server url: {0}")]
    InvalidUrl(String),
    #[error("cloudflare access blocked request (HTTP {status})")]
    CfAccessBlocked { status: u16 },
    #[error("http request failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("server rejected auth request: {detail}")]
    Rejected { status: u16, detail: String },
    #[error("incompatible orchestration protocol: server reports {found:?}, client requires {required}")]
    ProtocolIncompatible { found: Option<u32>, required: u32 },
    #[error("invalid server response: {0}")]
    InvalidResponse(String),
    #[error("crypto error: {0}")]
    Crypto(String),
}

/// Cloudflare Access service token bound strictly to a single HTTPS origin.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudflareAccessToken {
    /// Canonical origin, e.g. `https://code.example.com` (no trailing slash).
    pub bound_origin: String,
    pub client_id: String,
    pub client_secret: String,
}

impl CloudflareAccessToken {
    pub fn new(
        bound_origin: impl AsRef<str>,
        client_id: impl Into<String>,
        client_secret: impl Into<String>,
    ) -> Result<Self, AuthError> {
        let parsed = Url::parse(bound_origin.as_ref())
            .map_err(|e| AuthError::InvalidUrl(e.to_string()))?;
        if parsed.scheme() != "https" {
            return Err(AuthError::InvalidUrl(
                "Cloudflare Access service tokens require an https:// origin".to_string(),
            ));
        }
        Ok(Self {
            bound_origin: canonical_origin(&parsed),
            client_id: client_id.into(),
            client_secret: client_secret.into(),
        })
    }

    /// Returns gateway headers ONLY when `target` is HTTPS/WSS and matches `bound_origin`.
    pub fn headers_for(&self, target: &Url) -> Option<Vec<(String, String)>> {
        let scheme_ok = target.scheme() == "https" || target.scheme() == "wss";
        if !scheme_ok {
            return None;
        }
        let target_https_origin = canonical_https_origin(target);
        if target_https_origin != self.bound_origin {
            return None;
        }
        Some(vec![
            (CF_ACCESS_CLIENT_ID_HEADER.to_string(), self.client_id.clone()),
            (
                CF_ACCESS_CLIENT_SECRET_HEADER.to_string(),
                self.client_secret.clone(),
            ),
        ])
    }
}

pub fn canonical_origin(url: &Url) -> String {
    match url.port() {
        Some(port) => format!("{}://{}:{}", url.scheme(), url.host_str().unwrap_or(""), port),
        None => format!("{}://{}", url.scheme(), url.host_str().unwrap_or("")),
    }
}

fn canonical_https_origin(url: &Url) -> String {
    let scheme = match url.scheme() {
        "wss" => "https",
        "ws" => "http",
        other => other,
    };
    match url.port() {
        Some(port) => format!("{}://{}:{}", scheme, url.host_str().unwrap_or(""), port),
        None => format!("{}://{}", scheme, url.host_str().unwrap_or("")),
    }
}

/// Abstraction over ES256/P-256 signing so macOS can swap between Login Keychain software keys
/// (works on unsigned/ad-hoc builds) and Secure Enclave (Developer ID signed builds).
pub trait DpopSigner: Send + Sync {
    fn public_jwk(&self) -> serde_json::Value;
    fn sign_es256_raw(&self, input: &[u8]) -> Result<[u8; 64], AuthError>;
}

pub struct P256DpopSigner {
    key: SigningKey,
}

impl P256DpopSigner {
    pub fn generate() -> Self {
        Self {
            key: SigningKey::random(&mut OsRng),
        }
    }

    pub fn from_pkcs8_pem(pem: &str) -> Result<Self, AuthError> {
        let key = SigningKey::from_pkcs8_pem(pem).map_err(|e| AuthError::Crypto(e.to_string()))?;
        Ok(Self { key })
    }

    pub fn to_pkcs8_pem(&self) -> Result<String, AuthError> {
        let pem = self
            .key
            .to_pkcs8_pem(LineEnding::LF)
            .map_err(|e| AuthError::Crypto(e.to_string()))?;
        Ok(pem.to_string())
    }
}

impl DpopSigner for P256DpopSigner {
    fn public_jwk(&self) -> serde_json::Value {
        let verifying = self.key.verifying_key();
        let point = verifying.to_encoded_point(false);
        let x = URL_SAFE_NO_PAD.encode(point.x().expect("uncompressed P-256 x"));
        let y = URL_SAFE_NO_PAD.encode(point.y().expect("uncompressed P-256 y"));
        serde_json::json!({
            "kty": "EC",
            "crv": "P-256",
            "x": x,
            "y": y,
        })
    }

    fn sign_es256_raw(&self, input: &[u8]) -> Result<[u8; 64], AuthError> {
        let sig: Signature = self.key.sign(input);
        let bytes = sig.to_bytes();
        let mut out = [0u8; 64];
        out.copy_from_slice(&bytes);
        Ok(out)
    }
}

/// Builds a fresh RFC 9449 DPoP proof JWT (`typ: dpop+jwt`, `alg: ES256`).
pub fn create_dpop_proof(
    signer: &dyn DpopSigner,
    htm: &str,
    htu_url: &Url,
    access_token_for_ath: Option<&str>,
    clock_offset_secs: i64,
) -> Result<String, AuthError> {
    let mut htu = htu_url.clone();
    htu.set_query(None);
    htu.set_fragment(None);
    let htu_str = if htu.scheme() == "wss" {
        htu.as_str().replacen("wss://", "https://", 1)
    } else if htu.scheme() == "ws" {
        htu.as_str().replacen("ws://", "http://", 1)
    } else {
        htu.to_string()
    };

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
        + clock_offset_secs;

    let header = serde_json::json!({
        "typ": "dpop+jwt",
        "alg": "ES256",
        "jwk": signer.public_jwk(),
    });

    let mut payload = serde_json::json!({
        "htm": htm,
        "htu": htu_str,
        "jti": uuid::Uuid::new_v4().to_string(),
        "iat": now_secs,
    });
    if let Some(tok) = access_token_for_ath {
        let digest = Sha256::digest(tok.as_bytes());
        payload["ath"] = serde_json::Value::String(URL_SAFE_NO_PAD.encode(digest));
    }

    let h_b64 = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&header).map_err(|e| AuthError::Crypto(e.to_string()))?,
    );
    let p_b64 = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&payload).map_err(|e| AuthError::Crypto(e.to_string()))?,
    );
    let signing_input = format!("{h_b64}.{p_b64}");
    let raw_sig = signer.sign_es256_raw(signing_input.as_bytes())?;
    let sig_b64 = URL_SAFE_NO_PAD.encode(raw_sig);
    Ok(format!("{signing_input}.{sig_b64}"))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub token_type: String,
    #[serde(default)]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub scope: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSocketTicketResponse {
    pub ticket: String,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAuthInfo {
    #[serde(default)]
    pub server_update_scope: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStateResponse {
    pub authenticated: bool,
    #[serde(default)]
    pub scopes: Option<Vec<String>>,
    #[serde(default)]
    pub permissions: Option<Vec<String>>,
    #[serde(default)]
    pub auth: Option<SessionAuthInfo>,
}

const LEGACY_SCOPE_PARENTS: &[(&str, &str)] = &[
    ("proposals:submit", "orchestration:operate"),
    ("filesystem:read", "orchestration:read"),
    ("diagnostics:read", "orchestration:read"),
    ("settings:write", "orchestration:operate"),
    ("providers:manage", "orchestration:operate"),
    ("environment:maintain", "orchestration:operate"),
    ("preview:operate", "orchestration:operate"),
    ("source-control:write", "orchestration:operate"),
    ("filesystem:write", "orchestration:operate"),
    ("terminal:read", "terminal:operate"),
];

impl SessionStateResponse {
    /// Mirrors `sessionGrantsScope` in `packages/contracts/src/auth.ts`.
    pub fn grants_scope(&self, scope: &str) -> bool {
        if !self.authenticated {
            return false;
        }
        if let Some(permissions) = self.permissions.as_deref() {
            return permissions.iter().any(|s| s == scope);
        }
        let scopes = self.scopes.as_deref().unwrap_or(&[]);
        if scopes.iter().any(|s| s == scope) {
            return true;
        }
        if self
            .auth
            .as_ref()
            .and_then(|a| a.server_update_scope.as_deref())
            .is_some()
        {
            return false;
        }
        LEGACY_SCOPE_PARENTS
            .iter()
            .find(|(child, _)| *child == scope)
            .is_some_and(|(_, parent)| scopes.iter().any(|s| s == parent))
    }

    pub fn effective_permissions(&self) -> Vec<String> {
        if !self.authenticated {
            return Vec::new();
        }
        if let Some(permissions) = self.permissions.as_ref() {
            return permissions.clone();
        }
        let mut granted = self.scopes.clone().unwrap_or_default();
        if self
            .auth
            .as_ref()
            .and_then(|a| a.server_update_scope.as_deref())
            .is_none()
        {
            for (child, parent) in LEGACY_SCOPE_PARENTS {
                if granted.iter().any(|s| s == parent) && !granted.iter().any(|s| s == child) {
                    granted.push((*child).to_string());
                }
            }
        }
        granted
    }
}

#[derive(Clone)]
pub struct AuthClient {
    http: reqwest::Client,
    base_url: Url,
    cf_access: Option<CloudflareAccessToken>,
    clock_offset_secs: i64,
}

impl AuthClient {
    pub fn new(
        base_url: impl AsRef<str>,
        cf_access: Option<CloudflareAccessToken>,
    ) -> Result<Self, AuthError> {
        let parsed = Url::parse(base_url.as_ref().trim_end_matches('/'))
            .map_err(|e| AuthError::InvalidUrl(e.to_string()))?;
        // Policy::none() is mandatory so CF Access secrets are never leaked across 3xx redirects.
        // Neutral User-Agent avoids leaking OS/locale/device details; no Accept-Language is attached.
        let http = reqwest::Client::builder()
            .user_agent("zxcz-client")
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .tcp_keepalive(Duration::from_secs(20))
            .pool_idle_timeout(Duration::from_secs(45))
            .pool_max_idle_per_host(2)
            .timeout(Duration::from_secs(20))
            .build()?;
        Ok(Self {
            http,
            base_url: parsed,
            cf_access,
            clock_offset_secs: 0,
        })
    }

    pub fn set_clock_offset_secs(&mut self, secs: i64) {
        self.clock_offset_secs = secs;
    }

    fn endpoint(&self, path: &str) -> Result<Url, AuthError> {
        self.base_url
            .join(path)
            .map_err(|e| AuthError::InvalidUrl(e.to_string()))
    }

    pub fn ws_gateway_headers(&self, ws_url: &Url) -> Vec<(String, String)> {
        self.cf_access
            .as_ref()
            .and_then(|cf| cf.headers_for(ws_url))
            .unwrap_or_default()
    }

    fn apply_gateway_headers(
        &self,
        mut req: reqwest::RequestBuilder,
        target: &Url,
    ) -> reqwest::RequestBuilder {
        if let Some(headers) = self.cf_access.as_ref().and_then(|cf| cf.headers_for(target)) {
            for (k, v) in headers {
                req = req.header(k, v);
            }
        }
        req
    }

    fn is_cf_access_block(status: u16, content_type: &str) -> bool {
        (300..400).contains(&status) || content_type.to_ascii_lowercase().contains("text/html")
    }

    fn check_response_status(
        status: reqwest::StatusCode,
        content_type: &str,
    ) -> Result<(), AuthError> {
        let code = status.as_u16();
        if Self::is_cf_access_block(code, content_type) {
            return Err(AuthError::CfAccessBlocked { status: code });
        }
        if code >= 400 {
            // The reconnect UI displays detail without the enclosing error.
            let reason = status.canonical_reason().unwrap_or("request rejected");
            return Err(AuthError::Rejected {
                status: code,
                detail: format!("HTTP {code}: {reason}"),
            });
        }
        Ok(())
    }

    fn decode_response<T: serde::de::DeserializeOwned>(
        status: u16,
        body: &[u8],
    ) -> Result<T, AuthError> {
        use serde_json::error::Category;

        serde_json::from_slice(body).map_err(|error| {
            let detail = match error.classify() {
                Category::Eof => "incomplete JSON".to_owned(),
                Category::Syntax => "invalid JSON syntax".to_owned(),
                Category::Io => "could not read JSON".to_owned(),
                Category::Data => {
                    // Serde may quote a rejected value. Only return schema-owned field names.
                    const REQUIRED_FIELDS: &[&str] = &[
                        "access_token", "token_type", "ticket", "environmentId",
                        "label", "platform", "serverVersion",
                    ];
                    let message = error.to_string();
                    let field = message
                        .strip_prefix("missing field `")
                        .and_then(|rest| rest.split_once('`'))
                        .and_then(|(missing, _)| {
                            REQUIRED_FIELDS.iter().copied().find(|&field| field == missing)
                        });
                    match field {
                        Some(field) => format!("missing field {field}"),
                        None => "invalid response field type or value".to_owned(),
                    }
                }
            };
            AuthError::InvalidResponse(format!("HTTP {status}: {detail}"))
        })
    }

    async fn check_json_response<T: serde::de::DeserializeOwned>(
        resp: reqwest::Response,
    ) -> Result<T, AuthError> {
        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        Self::check_response_status(status, content_type)?;
        Self::decode_response(status.as_u16(), &resp.bytes().await?)
    }

    /// Sends an HTTP request with short automatic retries on transient pre-response transport
    /// errors (such as Fake-IP TUN / proxy instant TCP RST or stale keep-alive socket drop).
    async fn send_with_transient_retry<F>(
        &self,
        allow_timeout_retry: bool,
        mut build_request: F,
    ) -> Result<reqwest::Response, AuthError>
    where
        F: FnMut() -> Result<reqwest::RequestBuilder, AuthError>,
    {
        let mut attempt = 0usize;
        loop {
            let req = build_request()?;
            match req.send().await {
                Ok(resp) => return Ok(resp),
                Err(err)
                    if is_retryable_transport_error(&err, allow_timeout_retry)
                        && attempt < TRANSIENT_HTTP_RETRY_DELAYS.len() =>
                {
                    let delay = TRANSIENT_HTTP_RETRY_DELAYS[attempt];
                    attempt += 1;
                    tokio::time::sleep(delay).await;
                }
                Err(err) => return Err(AuthError::Http(err)),
            }
        }
    }

    /// Fetches `GET /.well-known/zxcz/environment` (falling back to legacy `/.well-known/t3/environment`
    /// on 404) and validates `orchestrationProtocolVersion == 2`.
    pub async fn fetch_descriptor(&self) -> Result<EnvironmentDescriptor, AuthError> {
        let primary_url = self.endpoint("/.well-known/zxcz/environment")?;
        let resp = self
            .send_with_transient_retry(true, || {
                Ok(self
                    .apply_gateway_headers(self.http.get(primary_url.clone()), &primary_url)
                    .header(
                        ORCHESTRATION_PROTOCOL_HEADER,
                        ORCHESTRATION_PROTOCOL_VERSION.to_string(),
                    ))
            })
            .await?;
        let resp = if resp.status() == reqwest::StatusCode::NOT_FOUND {
            let legacy_url = self.endpoint("/.well-known/t3/environment")?;
            self.send_with_transient_retry(true, || {
                Ok(self
                    .apply_gateway_headers(self.http.get(legacy_url.clone()), &legacy_url)
                    .header(
                        ORCHESTRATION_PROTOCOL_HEADER,
                        ORCHESTRATION_PROTOCOL_VERSION.to_string(),
                    ))
            })
            .await?
        } else {
            resp
        };
        let desc: EnvironmentDescriptor = Self::check_json_response(resp).await?;
        if desc.orchestration_protocol_version != Some(ORCHESTRATION_PROTOCOL_VERSION) {
            return Err(AuthError::ProtocolIncompatible {
                found: desc.orchestration_protocol_version,
                required: ORCHESTRATION_PROTOCOL_VERSION,
            });
        }
        Ok(desc)
    }

    /// Exchanges a one-time pairing credential at `POST /oauth/token`.
    /// When `dpop_signer` is provided, issues a renewable DPoP session; otherwise a 30-day Bearer token.
    pub async fn exchange_pairing_token(
        &self,
        pairing_token: &str,
        client_label: &str,
        dpop_signer: Option<&dyn DpopSigner>,
    ) -> Result<TokenResponse, AuthError> {
        let url = self.endpoint("/oauth/token")?;
        let form = [
            ("grant_type", GRANT_TYPE_TOKEN_EXCHANGE),
            ("subject_token", pairing_token),
            ("subject_token_type", SUBJECT_TYPE_BOOTSTRAP),
            ("requested_token_type", REQUESTED_TYPE_ACCESS_TOKEN),
            ("client_label", client_label),
            ("client_device_type", "desktop"),
            ("client_os", std::env::consts::OS),
        ];
        let mut req = self
            .apply_gateway_headers(self.http.post(url.clone()), &url)
            .form(&form);
        if let Some(signer) = dpop_signer {
            let proof = create_dpop_proof(signer, "POST", &url, None, self.clock_offset_secs)?;
            req = req.header("DPoP", proof);
        }
        let resp = req.send().await?;
        Self::check_json_response(resp).await
    }

    /// Renews a DPoP access token in place at `POST /oauth/token`.
    pub async fn renew_dpop_token(
        &self,
        current_access_token: &str,
        dpop_signer: &dyn DpopSigner,
    ) -> Result<TokenResponse, AuthError> {
        let url = self.endpoint("/oauth/token")?;
        let form = [
            ("grant_type", GRANT_TYPE_TOKEN_EXCHANGE),
            ("subject_token", current_access_token),
            ("subject_token_type", SUBJECT_TYPE_ACCESS_TOKEN),
            ("requested_token_type", REQUESTED_TYPE_ACCESS_TOKEN),
        ];
        // Retry only pre-response connect/transport drops (not timeouts) with a fresh DPoP jti.
        let resp = self
            .send_with_transient_retry(false, || {
                let proof =
                    create_dpop_proof(dpop_signer, "POST", &url, None, self.clock_offset_secs)?;
                Ok(self
                    .apply_gateway_headers(self.http.post(url.clone()), &url)
                    .header("DPoP", proof)
                    .form(&form))
            })
            .await?;
        Self::check_json_response(resp).await
    }

    /// Fetches `GET /api/auth/session` to inspect the authenticated session's granted permissions.
    pub async fn fetch_session_state(
        &self,
        access_token: &str,
        dpop_signer: Option<&dyn DpopSigner>,
    ) -> Result<SessionStateResponse, AuthError> {
        let url = self.endpoint("/api/auth/session")?;
        let resp = self
            .send_with_transient_retry(true, || {
                let mut req = self.apply_gateway_headers(self.http.get(url.clone()), &url);
                if let Some(signer) = dpop_signer {
                    let proof = create_dpop_proof(
                        signer,
                        "GET",
                        &url,
                        Some(access_token),
                        self.clock_offset_secs,
                    )?;
                    req = req
                        .header("Authorization", format!("DPoP {access_token}"))
                        .header("DPoP", proof);
                } else {
                    req = req.header("Authorization", format!("Bearer {access_token}"));
                }
                Ok(req)
            })
            .await?;
        Self::check_json_response(resp).await
    }

    /// Fetches `GET /api/orchestration/threads/:threadId/history?cursor=...` for older turns.
    pub async fn fetch_thread_history_page(
        &self,
        thread_id: &str,
        cursor: &str,
        access_token: &str,
        dpop_signer: Option<&dyn DpopSigner>,
    ) -> Result<ThreadHistoryPage, AuthError> {
        let mut url = self.base_url.clone();
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| AuthError::InvalidUrl("base url cannot be a base".to_string()))?;
            segments.pop_if_empty();
            segments.push("api");
            segments.push("orchestration");
            segments.push("threads");
            segments.push(thread_id);
            segments.push("history");
        }
        url.query_pairs_mut().append_pair("cursor", cursor);
        let resp = self
            .send_with_transient_retry(true, || {
                let mut req = self
                    .apply_gateway_headers(self.http.get(url.clone()), &url)
                    .header(
                        ORCHESTRATION_PROTOCOL_HEADER,
                        ORCHESTRATION_PROTOCOL_VERSION.to_string(),
                    );
                if let Some(signer) = dpop_signer {
                    let proof = create_dpop_proof(
                        signer,
                        "GET",
                        &url,
                        Some(access_token),
                        self.clock_offset_secs,
                    )?;
                    req = req
                        .header("Authorization", format!("DPoP {access_token}"))
                        .header("DPoP", proof);
                } else {
                    req = req.header("Authorization", format!("Bearer {access_token}"));
                }
                Ok(req)
            })
            .await?;
        Self::check_json_response(resp).await
    }

    /// Uploads raw attachment bytes to a server-minted `/api/attachments/upload/...` URL.
    pub async fn upload_attachment(
        &self,
        relative_url: &str,
        mime_type: &str,
        bytes: Vec<u8>,
    ) -> Result<(), AuthError> {
        if !relative_url.starts_with("/api/attachments/upload/")
            || relative_url.contains("..")
            || relative_url.contains("://")
        {
            return Err(AuthError::InvalidUrl(
                "invalid attachment upload path".to_string(),
            ));
        }
        let url = self.endpoint(relative_url)?;
        let mime = mime_type.to_string();
        let resp = self
            .send_with_transient_retry(false, || {
                let req = self
                    .http
                    .post(url.clone())
                    .header("Content-Type", &mime)
                    .body(bytes.clone());
                Ok(self.apply_gateway_headers(req, &url))
            })
            .await?;
        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        Self::check_response_status(status, content_type)
    }

    /// Requests a short-lived RPC WebSocket ticket and constructs the signed `/ws` URL.
    pub async fn resolve_ws_url(
        &self,
        access_token: &str,
        dpop_signer: Option<&dyn DpopSigner>,
    ) -> Result<Url, AuthError> {
        let ticket_res = self.issue_ws_ticket(access_token, dpop_signer).await?;

        let mut ws_url = self.endpoint("/ws")?;
        let ws_scheme = match ws_url.scheme() {
            "https" => "wss".to_string(),
            "http" => "ws".to_string(),
            other => other.to_string(),
        };
        ws_url
            .set_scheme(&ws_scheme)
            .map_err(|_| AuthError::InvalidUrl("failed to set ws scheme".to_string()))?;

        let upgrade_dpop = match dpop_signer {
            Some(signer) => Some(create_dpop_proof(
                signer,
                "GET",
                &ws_url,
                Some(&ticket_res.ticket),
                self.clock_offset_secs,
            )?),
            None => None,
        };

        {
            let mut pairs = ws_url.query_pairs_mut();
            pairs.append_pair("wsTicket", &ticket_res.ticket);
            if let Some(ref proof) = upgrade_dpop {
                pairs.append_pair("dpop", proof);
            }
            pairs.append_pair(
                ORCHESTRATION_PROTOCOL_QUERY_PARAM,
                &ORCHESTRATION_PROTOCOL_VERSION.to_string(),
            );
            pairs.append_pair(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
            pairs.append_pair(CLIENT_ANALYTICS_QUERY_PARAM, "off");
            pairs.append_pair(CLIENT_CAPABILITIES_QUERY_PARAM, DEFAULT_CLIENT_CAPABILITIES);
        }
        Ok(ws_url)
    }

    async fn issue_ws_ticket(
        &self,
        access_token: &str,
        dpop_signer: Option<&dyn DpopSigner>,
    ) -> Result<WebSocketTicketResponse, AuthError> {
        let scoped_url = self.endpoint("/api/auth/websocket-ticket/rpc")?;
        match self
            .post_ws_ticket(&scoped_url, access_token, dpop_signer)
            .await
        {
            Ok(ticket) => Ok(ticket),
            Err(AuthError::Rejected { status: 404, .. }) => {
                // Older server without /:use route — sign fresh proof for bare path.
                let bare_url = self.endpoint("/api/auth/websocket-ticket")?;
                self.post_ws_ticket(&bare_url, access_token, dpop_signer)
                    .await
            }
            Err(other) => Err(other),
        }
    }

    async fn post_ws_ticket(
        &self,
        url: &Url,
        access_token: &str,
        dpop_signer: Option<&dyn DpopSigner>,
    ) -> Result<WebSocketTicketResponse, AuthError> {
        let resp = self
            .send_with_transient_retry(true, || {
                let mut req = self.apply_gateway_headers(self.http.post(url.clone()), url);
                if let Some(signer) = dpop_signer {
                    let proof = create_dpop_proof(
                        signer,
                        "POST",
                        url,
                        Some(access_token),
                        self.clock_offset_secs,
                    )?;
                    req = req
                        .header("Authorization", format!("DPoP {access_token}"))
                        .header("DPoP", proof);
                } else {
                    req = req.header("Authorization", format!("Bearer {access_token}"));
                }
                Ok(req)
            })
            .await?;
        Self::check_json_response(resp).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_errors_report_only_status_category_and_known_field_names() {
        let missing = br#"{"access_token":"placeholder-for-unit-test"}"#;
        let err = AuthClient::decode_response::<TokenResponse>(200, missing).unwrap_err();
        assert_eq!(err.to_string(), "invalid server response: HTTP 200: missing field token_type");

        // Unicode values and their lengths must not change the diagnostic.
        for count in [1, 32, 128] {
            let body = serde_json::to_vec(&serde_json::json!({
                "access_token": "placeholder-for-unit-test",
                "token_type": "Bearer",
                "expires_in": "示例字段".repeat(count)
            })).unwrap();
            let err = AuthClient::decode_response::<TokenResponse>(200, &body).unwrap_err();
            assert_eq!(
                err.to_string(),
                "invalid server response: HTTP 200: invalid response field type or value"
            );
        }
        let err = AuthClient::decode_response::<WebSocketTicketResponse>(202, "示例".as_bytes())
            .unwrap_err();
        assert_eq!(err.to_string(), "invalid server response: HTTP 202: invalid JSON syntax");
        let err = AuthClient::decode_response::<EnvironmentDescriptor>(200, b"{").unwrap_err();
        assert_eq!(err.to_string(), "invalid server response: HTTP 200: incomplete JSON");
    }

    #[test]
    fn rejected_auth_responses_use_standard_http_reasons_not_server_text() {
        let err = AuthClient::check_response_status(
            reqwest::StatusCode::FORBIDDEN, "application/json",
        ).unwrap_err();
        assert!(matches!(
            err,
            AuthError::Rejected { status: 403, ref detail } if detail == "HTTP 403: Forbidden"
        ));
        assert!(matches!(
            AuthClient::check_response_status(reqwest::StatusCode::FOUND, "text/plain"),
            Err(AuthError::CfAccessBlocked { status: 302 })
        ));
        let body = br#"{"access_token":"placeholder-for-unit-test","token_type":"Bearer"}"#;
        let token: TokenResponse = AuthClient::decode_response(200, body).unwrap();
        assert_eq!(token.token_type, "Bearer");
    }

    #[test]
    fn cf_access_headers_require_exact_https_or_wss_origin() {
        let cf = CloudflareAccessToken::new("https://code.example.com/foo", "id-1", "sec-1")
            .expect("valid https origin");
        assert_eq!(cf.bound_origin, "https://code.example.com");

        let same_https = Url::parse("https://code.example.com/oauth/token").unwrap();
        assert!(cf.headers_for(&same_https).is_some());

        let same_wss = Url::parse("wss://code.example.com/ws").unwrap();
        assert!(cf.headers_for(&same_wss).is_some());

        let http_downgrade = Url::parse("http://code.example.com/oauth/token").unwrap();
        assert!(cf.headers_for(&http_downgrade).is_none());

        let other_host = Url::parse("https://evil.example.com/ws").unwrap();
        assert!(cf.headers_for(&other_host).is_none());
    }

    #[test]
    fn dpop_proof_has_es256_header_jwk_htu_and_ath() {
        let signer = P256DpopSigner::generate();
        let url = Url::parse("wss://code.example.com/ws?wsTicket=abc").unwrap();
        let jwt = create_dpop_proof(&signer, "GET", &url, Some("ticket-123"), 0).unwrap();
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let header: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
        let payload: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(header["typ"], "dpop+jwt");
        assert_eq!(header["alg"], "ES256");
        assert_eq!(header["jwk"]["crv"], "P-256");
        assert_eq!(payload["htm"], "GET");
        assert_eq!(payload["htu"], "https://code.example.com/ws");
        assert!(payload["ath"].as_str().is_some());
        assert_eq!(URL_SAFE_NO_PAD.decode(parts[2]).unwrap().len(), 64);
    }

    #[test]
    fn cf_access_rejects_http_origin_and_flags_redirect_or_html() {
        assert!(CloudflareAccessToken::new("http://code.example.com", "id", "sec").is_err());
        assert!(AuthClient::is_cf_access_block(302, "text/plain"));
        assert!(AuthClient::is_cf_access_block(200, "text/html; charset=utf-8"));
        assert!(!AuthClient::is_cf_access_block(200, "application/json"));
        assert!(!AuthClient::is_cf_access_block(401, "application/json"));
    }

    #[test]
    fn dpop_pem_roundtrip_preserves_public_jwk() {
        let signer = P256DpopSigner::generate();
        let pem = signer.to_pkcs8_pem().unwrap();
        let restored = P256DpopSigner::from_pkcs8_pem(&pem).unwrap();
        assert_eq!(signer.public_jwk(), restored.public_jwk());
    }

    #[test]
    fn session_state_grants_scope_matches_contract_rules() {
        let read_only = SessionStateResponse {
            authenticated: true,
            scopes: Some(vec!["orchestration:read".into()]),
            permissions: Some(vec!["orchestration:read".into()]),
            auth: None,
        };
        assert!(!read_only.grants_scope("settings:write"));
        assert!(!read_only.effective_permissions().iter().any(|s| s == "settings:write"));

        let empty_permissions = SessionStateResponse {
            authenticated: true,
            scopes: Some(vec!["orchestration:operate".into()]),
            permissions: Some(Vec::new()),
            auth: None,
        };
        assert!(!empty_permissions.grants_scope("settings:write"));
        assert!(empty_permissions.effective_permissions().is_empty());

        let writable = SessionStateResponse {
            authenticated: true,
            scopes: Some(vec!["orchestration:read".into(), "orchestration:operate".into()]),
            permissions: Some(vec![
                "orchestration:read".into(),
                "settings:write".into(),
            ]),
            auth: None,
        };
        assert!(writable.grants_scope("settings:write"));
        assert!(writable.effective_permissions().iter().any(|s| s == "settings:write"));

        let legacy = SessionStateResponse {
            authenticated: true,
            scopes: Some(vec!["orchestration:operate".into()]),
            permissions: None,
            auth: None,
        };
        assert!(legacy.grants_scope("settings:write"));
        assert!(legacy.effective_permissions().iter().any(|s| s == "settings:write"));

        let split_without_permissions = SessionStateResponse {
            authenticated: true,
            scopes: Some(vec!["orchestration:operate".into()]),
            permissions: None,
            auth: Some(SessionAuthInfo {
                server_update_scope: Some("environment:maintain".into()),
            }),
        };
        assert!(!split_without_permissions.grants_scope("settings:write"));
        assert!(
            !split_without_permissions
                .effective_permissions()
                .iter()
                .any(|s| s == "settings:write")
        );

        let unauthenticated = SessionStateResponse {
            authenticated: false,
            scopes: Some(vec!["settings:write".into()]),
            permissions: Some(vec!["settings:write".into()]),
            auth: None,
        };
        assert!(!unauthenticated.grants_scope("settings:write"));
        assert!(unauthenticated.effective_permissions().is_empty());
    }

    #[test]
    fn legacy_scope_expansion_matches_all_contract_children() {
        let expected_children: &[(&str, &str)] = &[
            ("proposals:submit", "orchestration:operate"),
            ("filesystem:read", "orchestration:read"),
            ("diagnostics:read", "orchestration:read"),
            ("settings:write", "orchestration:operate"),
            ("providers:manage", "orchestration:operate"),
            ("environment:maintain", "orchestration:operate"),
            ("preview:operate", "orchestration:operate"),
            ("source-control:write", "orchestration:operate"),
            ("filesystem:write", "orchestration:operate"),
            ("terminal:read", "terminal:operate"),
        ];

        for (child, parent) in expected_children {
            let legacy_with_parent = SessionStateResponse {
                authenticated: true,
                scopes: Some(vec![(*parent).into()]),
                permissions: None,
                auth: None,
            };
            assert!(
                legacy_with_parent.grants_scope(child),
                "expected legacy parent {parent} to grant {child}"
            );
            assert!(
                legacy_with_parent
                    .effective_permissions()
                    .iter()
                    .any(|s| s == child),
                "expected effective_permissions for {parent} to include {child}"
            );

            let split_server = SessionStateResponse {
                authenticated: true,
                scopes: Some(vec![(*parent).into()]),
                permissions: None,
                auth: Some(SessionAuthInfo {
                    server_update_scope: Some("environment:maintain".into()),
                }),
            };
            assert!(
                !split_server.grants_scope(child),
                "split server without explicit permissions must not expand {child}"
            );
            assert!(
                !split_server
                    .effective_permissions()
                    .iter()
                    .any(|s| s == child),
                "split server effective_permissions must not expand {child}"
            );

            let wrong_parent = if *parent == "terminal:operate" {
                "orchestration:operate"
            } else {
                "terminal:operate"
            };
            let legacy_wrong_parent = SessionStateResponse {
                authenticated: true,
                scopes: Some(vec![wrong_parent.into()]),
                permissions: None,
                auth: None,
            };
            assert!(
                !legacy_wrong_parent.grants_scope(child),
                "unrelated parent {wrong_parent} must not grant {child}"
            );
        }

        // Guard against the prior underscore typo.
        let operate = SessionStateResponse {
            authenticated: true,
            scopes: Some(vec!["orchestration:operate".into()]),
            permissions: None,
            auth: None,
        };
        assert!(!operate.grants_scope("source_control:write"));
        assert!(
            !operate
                .effective_permissions()
                .iter()
                .any(|s| s == "source_control:write")
        );
    }

    #[tokio::test]
    async fn resolve_ws_url_retries_once_after_transient_tcp_drop() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            // Attempt 1: immediately drop the TCP socket (simulates Fake-IP TUN instant RST/EOF).
            let (first, _) = listener.accept().await.unwrap();
            drop(first);

            // Attempt 2: return a valid WebSocket ticket JSON response.
            let (mut second, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = second.read(&mut buf).await;
            let body = r#"{"ticket":"tok-retry-ok"}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            second.write_all(response.as_bytes()).await.unwrap();
            let _ = second.shutdown().await;
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let ws_url = client
            .resolve_ws_url("access-token-test", None)
            .await
            .expect("retry should recover after transient drop");
        assert!(ws_url.as_str().contains("wsTicket=tok-retry-ok"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn resolve_ws_url_recovers_after_three_consecutive_tcp_drops() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            // Simulate 3 consecutive Fake-IP TUN instant resets before a healthy socket lands.
            for _ in 0..3 {
                let (dropped, _) = listener.accept().await.unwrap();
                drop(dropped);
            }
            let (mut ok_sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = ok_sock.read(&mut buf).await;
            let body = r#"{"ticket":"tok-after-burst"}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            ok_sock.write_all(response.as_bytes()).await.unwrap();
            let _ = ok_sock.shutdown().await;
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let ws_url = client
            .resolve_ws_url("access-token-test", None)
            .await
            .expect("retry budget must survive 3 consecutive transient resets");
        assert!(ws_url.as_str().contains("wsTicket=tok-after-burst"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn sequential_ticket_and_session_reuse_single_keepalive_connection() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            // Accept exactly ONE TCP connection and serve both requests on it.
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];

            let n1 = sock.read(&mut buf).await.unwrap();
            let req1 = String::from_utf8_lossy(&buf[..n1]);
            assert!(req1.starts_with("POST /api/auth/websocket-ticket/rpc "));
            let body1 = r#"{"ticket":"tok-keepalive"}"#;
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
                body1.len(),
                body1
            );
            sock.write_all(resp1.as_bytes()).await.unwrap();

            let n2 = sock.read(&mut buf).await.unwrap();
            let req2 = String::from_utf8_lossy(&buf[..n2]);
            assert!(req2.starts_with("GET /api/auth/session "));
            let body2 = r#"{"authenticated":true,"permissions":["orchestration:read"]}"#;
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body2.len(),
                body2
            );
            sock.write_all(resp2.as_bytes()).await.unwrap();
            let _ = sock.shutdown().await;
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let ws_url = client.resolve_ws_url("access-token-test", None).await.unwrap();
        assert!(ws_url.as_str().contains("wsTicket=tok-keepalive"));
        let session = client.fetch_session_state("access-token-test", None).await.unwrap();
        assert!(session.authenticated);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn renew_dpop_token_retries_after_transient_tcp_drop() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (first, _) = listener.accept().await.unwrap();
            drop(first);

            let (mut second, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = second.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /oauth/token "));
            let body = r#"{"access_token":"renewed-tok","token_type":"DPoP","expires_in":3600}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            second.write_all(resp.as_bytes()).await.unwrap();
            let _ = second.shutdown().await;
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let signer = P256DpopSigner::generate();
        let renewed = client
            .renew_dpop_token("old-tok", &signer)
            .await
            .expect("renew_dpop_token should retry transient TCP drop");
        assert_eq!(renewed.access_token, "renewed-tok");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn fetch_thread_history_page_sends_cursor_protocol_header_and_dpop() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(
                req.starts_with("GET /api/orchestration/threads/thread-1/history?cursor=cur-1 "),
                "unexpected request line: {req}"
            );
            let lower = req.to_ascii_lowercase();
            assert!(lower.contains("x-t3-orchestration-protocol: 2"));
            assert!(lower.contains("authorization: dpop tok-hist"));
            assert!(lower.contains("dpop: "));
            let body = r#"{"snapshotSequence":42,"items":[],"nextCursor":"cur-2","hasMoreHistory":true,"subagents":[]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            let _ = sock.shutdown().await;
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let signer = P256DpopSigner::generate();
        let page = client
            .fetch_thread_history_page("thread-1", "cur-1", "tok-hist", Some(&signer))
            .await
            .expect("history page should decode");
        assert_eq!(page.snapshot_sequence, 42);
        assert_eq!(page.next_cursor.as_deref(), Some("cur-2"));
        assert!(page.has_more_history);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn upload_attachment_posts_raw_bytes_and_rejects_invalid_paths() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /api/attachments/upload/tok.sig HTTP/1.1"));
            assert!(req.to_ascii_lowercase().contains("content-type: application/pdf"));
            assert!(req.ends_with("%PDF-1.7"));
            let resp = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        assert!(client
            .upload_attachment("/api/other/path", "text/plain", b"hi".to_vec())
            .await
            .is_err());
        client
            .upload_attachment(
                "/api/attachments/upload/tok.sig",
                "application/pdf",
                b"%PDF-1.7".to_vec(),
            )
            .await
            .expect("upload_attachment should succeed on 204");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn outgoing_http_requests_use_neutral_headers_without_accept_language() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(!req.contains("accept-language:"), "unexpected Accept-Language header: {req}");
            assert!(req.contains("user-agent: zxcz-client"), "expected neutral User-Agent: {req}");
            let body = r#"{"environmentId":"env-1","label":"hub","capabilities":{}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let _ = client.fetch_descriptor().await;
        server.await.unwrap();
    }

    #[tokio::test]
    async fn fetch_descriptor_prefers_zxcz_endpoint_and_falls_back_to_legacy_t3_on_404() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            // 1. Primary request hits /.well-known/zxcz/environment -> 404
            let (mut sock1, _) = listener.accept().await.unwrap();
            let mut buf1 = [0u8; 4096];
            let n1 = sock1.read(&mut buf1).await.unwrap();
            let req1 = String::from_utf8_lossy(&buf1[..n1]);
            assert!(
                req1.starts_with("GET /.well-known/zxcz/environment "),
                "expected primary /.well-known/zxcz/environment, got: {req1}"
            );
            sock1
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();

            // 2. Fallback request hits /.well-known/t3/environment -> 200
            let (mut sock2, _) = listener.accept().await.unwrap();
            let mut buf2 = [0u8; 4096];
            let n2 = sock2.read(&mut buf2).await.unwrap();
            let req2 = String::from_utf8_lossy(&buf2[..n2]);
            assert!(
                req2.starts_with("GET /.well-known/t3/environment "),
                "expected legacy fallback /.well-known/t3/environment, got: {req2}"
            );
            let body = r#"{"environmentId":"env-legacy","label":"legacy-hub","platform":{"os":"linux","arch":"arm64"},"serverVersion":"0.1.33","orchestrationProtocolVersion":2}"#;
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock2.write_all(resp2.as_bytes()).await.unwrap();
        });

        let client = AuthClient::new(format!("http://{addr}"), None).unwrap();
        let desc = client.fetch_descriptor().await.expect("fallback should succeed");
        assert_eq!(desc.environment_id, "env-legacy");
        server.await.unwrap();
    }
}
