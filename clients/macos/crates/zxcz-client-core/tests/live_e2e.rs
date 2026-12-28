use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use zxcz_client_core::{
    ClientObserver, FfiAttentionEvent, FfiConnectionState, FfiHostTelemetry, FfiProviderEntry,
    FfiQuotaAccount, FfiResolvedKeybinding, FfiSidebarViewModel, FfiSyncStatus, FfiThreadDelta,
    FfiThreadDetailViewModel, ZxczClientCore,
};

#[derive(Default)]
struct ObserverState {
    connection: Option<FfiConnectionState>,
    sidebar_updates: Vec<FfiSidebarViewModel>,
    thread_updates: Vec<FfiThreadDetailViewModel>,
    providers: Vec<FfiProviderEntry>,
    quota_accounts: Vec<FfiQuotaAccount>,
    telemetry: Option<FfiHostTelemetry>,
    renewed_tokens: Vec<String>,
}

struct RecordingObserver {
    inner: Arc<(Mutex<ObserverState>, Condvar)>,
}

impl RecordingObserver {
    fn new() -> (Self, Arc<(Mutex<ObserverState>, Condvar)>) {
        let inner = Arc::new((Mutex::new(ObserverState::default()), Condvar::new()));
        (
            Self {
                inner: Arc::clone(&inner),
            },
            inner,
        )
    }
}

impl ClientObserver for RecordingObserver {
    fn on_connection_changed(&self, state: FfiConnectionState) {
        let (lock, cv) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.connection = Some(state);
        cv.notify_all();
    }

    fn on_token_renewed(
        &self,
        _environment_id: String,
        access_token: String,
        _expires_at_epoch_secs: Option<i64>,
    ) {
        let (lock, cv) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.renewed_tokens.push(access_token);
        cv.notify_all();
    }

    fn on_sidebar_updated(&self, view: FfiSidebarViewModel) {
        let (lock, cv) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.sidebar_updates.push(view);
        cv.notify_all();
    }

    fn on_thread_updated(&self, view: FfiThreadDetailViewModel) {
        let (lock, cv) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.thread_updates.push(view);
        cv.notify_all();
    }

    fn on_thread_delta(&self, delta: FfiThreadDelta) {
        let (lock, cv) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        if let Some(mut next) = guard
            .thread_updates
            .iter()
            .rev()
            .find(|t| t.thread_id == delta.thread_id && t.visit_id == delta.visit_id)
            .cloned()
        {
            if let Some(meta) = delta.metadata {
                next.title = meta.title;
                next.status = meta.status;
                next.sequence = meta.sequence;
                next.active_run_id = meta.active_run_id;
                next.active_run_status = meta.active_run_status;
                next.model_label = meta.model_label;
                next.model_selection = meta.model_selection;
                next.runtime_mode = meta.runtime_mode;
                next.interaction_mode = meta.interaction_mode;
                next.branch = meta.branch;
                next.worktree_path = meta.worktree_path;
                next.latest_run_output_chars = meta.latest_run_output_chars;
                next.telemetry = meta.telemetry;
                next.pending_requests = meta.pending_requests;
                next.has_more_history = meta.has_more_history;
                next.history_cursor = meta.history_cursor;
            }
            next.rows.retain(|r| !delta.removed_item_ids.contains(&r.item_id));
            for upsert in delta.upserts {
                next.rows.retain(|r| r.item_id != upsert.item_id);
                let pos = (upsert.position as usize).min(next.rows.len());
                next.rows.insert(pos, upsert);
            }
            for (i, row) in next.rows.iter_mut().enumerate() { row.position = i as u64; }
            for a in delta.text_appends {
                if let Some(r) = next.rows.iter_mut().find(|r| r.item_id == a.item_id) {
                    if let Some(s) = a.text_append { r.text.get_or_insert_with(String::new).push_str(&s); }
                    if let Some(s) = a.detail_append { r.detail.get_or_insert_with(String::new).push_str(&s); }
                    r.status = a.status; r.streaming = a.streaming; r.updated_at = a.updated_at;
                }
            }
            guard.thread_updates.push(next);
        }
        cv.notify_all();
    }

    fn on_config_updated(
        &self,
        providers: Vec<FfiProviderEntry>,
        quota_accounts: Vec<FfiQuotaAccount>,
    ) {
        let (lock, cv) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.providers = providers;
        guard.quota_accounts = quota_accounts;
        cv.notify_all();
    }

    fn on_keybindings_updated(&self, _keybindings: Vec<FfiResolvedKeybinding>) {}

    fn on_session_permissions_updated(&self, _permissions: Vec<String>) {}

    fn on_telemetry_updated(&self, telemetry: FfiHostTelemetry) {
        let (lock, cv) = &*self.inner;
        let mut guard = lock.lock().unwrap();
        guard.telemetry = Some(telemetry);
        cv.notify_all();
    }

    fn on_attention_events(&self, _events: Vec<FfiAttentionEvent>) {}
}

fn wait_until<F>(
    shared: &Arc<(Mutex<ObserverState>, Condvar)>,
    timeout: Duration,
    mut pred: F,
) -> bool
where
    F: FnMut(&ObserverState) -> bool,
{
    let (lock, cv) = &**shared;
    let guard = lock.lock().unwrap();
    let (guard, _) = cv
        .wait_timeout_while(guard, timeout, |st| !pred(st))
        .unwrap();
    pred(&guard)
}

#[test]
#[ignore = "requires an isolated test server and one-time pairing token"]
fn live_client_core_pair_sync_cache_and_resume() {
    let url = std::env::var("T3_LIVE_TEST_URL").expect("T3_LIVE_TEST_URL must be set");
    let pairing_token = std::env::var("T3_LIVE_PAIRING_TOKEN")
        .expect("T3_LIVE_PAIRING_TOKEN must be set when T3_LIVE_TEST_URL is set");
    let directory = tempfile::tempdir().expect("create isolated cache directory");
    let db_path = directory.path().join("cache.sqlite").to_string_lossy().into_owned();

    let core = ZxczClientCore::new(db_path.clone()).expect("open sqlite cache");
    let desc = core
        .inspect_server(url.clone(), None, None)
        .expect("inspect server");
    assert_eq!(desc.orchestration_protocol_version, Some(2));

    let paired = core
        .prepare_pairing(
            url.clone(),
            pairing_token,
            "zxcz-client-core-e2e".to_string(),
            true,
            None,
            None,
        )
        .expect("pair via DPoP");
    assert_eq!(paired.token_type, "DPoP");
    assert!(paired.dpop_private_key_pem.is_some());
    // This disposable fixture retains its new credentials in memory for the whole test.
    core.commit_pairing(paired.commit.clone(), paired.credential_slot.clone()).expect("select test profile");

    // 1. Cold connect -> wait for Live sidebar
    let (obs1, state1) = RecordingObserver::new();
    core.connect(
        paired.environment_id.clone(),
        url.clone(),
        paired.access_token.clone(),
        paired.expires_at_epoch_secs,
        paired.dpop_private_key_pem.clone(),
        None,
        None,
        Box::new(obs1),
    )
    .expect("connect");

    assert!(
        wait_until(&state1, Duration::from_secs(10), |st| {
            st.sidebar_updates
                .iter()
                .any(|s| matches!(s.status, FfiSyncStatus::Live))
        }),
        "timed out waiting for live sidebar"
    );

    let first_thread_id = {
        let guard = state1.0.lock().unwrap();
        let live = guard
            .sidebar_updates
            .iter()
            .rev()
            .find(|s| matches!(s.status, FfiSyncStatus::Live))
            .unwrap();
        assert!(
            !live.projects.is_empty(),
            "expected projects from real server DB"
        );
        assert!(
            !live.threads.is_empty(),
            "expected threads from real server DB"
        );
        live.threads
            .iter()
            .find(|t| t.visible_item_count > 0)
            .unwrap_or(&live.threads[0])
            .id
            .clone()
    };

    // 2. Open real thread -> wait for Live transcript rows (tests split-frame reassembly + SQLite persistence)
    let open = core.prepare_thread_open(paired.environment_id.clone(), Some(first_thread_id.clone()))
        .expect("prepare thread open");
    core.open_prepared_thread(open).expect("open thread");
    assert!(
        wait_until(&state1, Duration::from_secs(10), |st| {
            st.thread_updates
                .iter()
                .any(|t| t.thread_id == first_thread_id && matches!(t.status, FfiSyncStatus::Live))
        }),
        "timed out waiting for live thread"
    );
    {
        let guard = state1.0.lock().unwrap();
        let live_t = guard
            .thread_updates
            .iter()
            .rev()
            .find(|t| t.thread_id == first_thread_id && matches!(t.status, FfiSyncStatus::Live))
            .unwrap();
        assert!(!live_t.rows.is_empty(), "expected transcript rows");
        if let Some(first_text) = live_t.rows.iter().find_map(|r| r.text.clone()) {
            let blocks = core.render_markdown("e2e-row".to_string(), first_text);
            assert!(!blocks.is_empty(), "expected rendered markdown blocks");
        }
        assert!(
            !guard.providers.is_empty(),
            "expected providers catalog from subscribeServerConfig"
        );
    }

    core.disconnect();
    drop(core);

    // 3. Reopen from the SAME SQLite file -> must emit instant Cached sidebar first, then resume Live!
    let core2 = ZxczClientCore::new(db_path.clone()).expect("reopen sqlite cache");
    assert_eq!(core2.list_profiles().unwrap().len(), 1);
    let (obs2, state2) = RecordingObserver::new();
    core2
        .connect(
            paired.environment_id.clone(),
            url,
            paired.access_token,
            paired.expires_at_epoch_secs,
            paired.dpop_private_key_pem,
            None,
            None,
            Box::new(obs2),
        )
        .expect("reconnect");

    assert!(
        wait_until(&state2, Duration::from_secs(10), |st| {
            st.sidebar_updates
                .iter()
                .any(|s| matches!(s.status, FfiSyncStatus::Cached))
                && st
                    .sidebar_updates
                    .iter()
                    .any(|s| matches!(s.status, FfiSyncStatus::Live))
        }),
        "expected cached cold-start followed by live resume"
    );

    core2.disconnect();
}
