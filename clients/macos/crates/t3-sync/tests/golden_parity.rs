use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use t3_sync::{
    ShellStore, SyncStatus, ThreadDetailViewModel, ThreadStore, ThreadUpdate, apply_domain_event,
    restore_snapshot_bodies,
};
use t3_wire::{DomainEvent, ShellSnapshot, ShellStreamItem, ThreadProjection, ThreadStreamItem};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenFile {
    thread: ThreadGolden,
    shell: ShellGolden,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadGolden {
    initial_projection: ThreadProjection,
    events: Vec<DomainEvent>,
    expected_projection: ThreadProjection,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShellGolden {
    initial_snapshot: ShellSnapshot,
    second_snapshot: ShellSnapshot,
    deltas: Vec<Value>,
    expected_snapshot: ShellSnapshot,
}

#[test]
fn rust_thread_reducer_matches_typescript_golden_exactly() {
    let raw = include_str!("fixtures/reducer-goldens.json");
    let golden: GoldenFile = serde_json::from_str(raw).expect("parse reducer-goldens.json");

    let mut proj = golden.thread.initial_projection;
    restore_snapshot_bodies(&mut proj);

    for ev in &golden.thread.events {
        let recognized = apply_domain_event(&mut proj, ev);
        assert!(recognized, "unrecognized golden event type: {}", ev.event_type);
    }

    let actual_val = serde_json::to_value(&proj).unwrap();
    let expected_val = serde_json::to_value(&golden.thread.expected_projection).unwrap();
    assert_eq!(actual_val, expected_val);
}

#[test]
fn rust_shell_reducer_matches_typescript_golden_exactly() {
    let raw = include_str!("fixtures/reducer-goldens.json");
    let golden: GoldenFile = serde_json::from_str(raw).expect("parse reducer-goldens.json");

    let mut store = ShellStore::new();
    store.apply_item(ShellStreamItem::Snapshot {
        snapshot: golden.shell.initial_snapshot,
        resolved_repository_identity_roots: None,
    });
    store.apply_item(ShellStreamItem::Snapshot {
        snapshot: golden.shell.second_snapshot,
        resolved_repository_identity_roots: None,
    });

    for delta in golden.shell.deltas {
        let raw_val = serde_json::value::RawValue::from_string(delta.to_string()).unwrap();
        let item = ShellStreamItem::from_raw(raw_val).expect("decode golden shell delta");
        store.apply_item(item);
    }

    let actual_val = serde_json::to_value(store.snapshot().unwrap()).unwrap();
    let expected_val = serde_json::to_value(&golden.shell.expected_snapshot).unwrap();
    assert_eq!(actual_val, expected_val);
}

fn snapshot_item(seq: u64, proj: &Value) -> ThreadStreamItem {
    ThreadStreamItem::Snapshot {
        snapshot_sequence: seq,
        projection: RawValue::from_string(proj.to_string()).unwrap(),
        history_cursor: None, has_more_history: false, latest_local_turn_ordinal: None,
    }
}

fn event_item(seq: u64, kind: &str, thread_id: &str, payload: Value) -> ThreadStreamItem {
    let ev = json!({ "type": kind, "threadId": thread_id, "occurredAt": format!("2026-12-09T00:00:{:02}Z", seq % 60), "payload": payload });
    ThreadStreamItem::Event {
        sequence: seq, event_type: kind.to_string(),
        event: RawValue::from_string(ev.to_string()).unwrap(),
    }
}

#[test]
fn golden_thread_deltas_reconstruct_full_view_model_across_batch_sizes() {
    let golden: GoldenFile = serde_json::from_str(include_str!("fixtures/reducer-goldens.json")).unwrap();
    let initial_val = serde_json::to_value(&golden.thread.initial_projection).unwrap();

    for batch_size in [1usize, 2, 4, golden.thread.events.len()] {
        let mut store = ThreadStore::new("thread:golden-1");
        store.mark_synchronizing();
        store.apply_stream_item(snapshot_item(1, &initial_val)).unwrap();
        let Some(ThreadUpdate::Snapshot(mut reconstructed)) = store.take_update() else {
            panic!("expected initial full snapshot for batch_size={batch_size}");
        };
        assert_eq!(reconstructed, store.view_model());
        assert!(store.take_update().is_none());

        let mut seq = 1u64;
        for chunk in golden.thread.events.chunks(batch_size) {
            for ev in chunk {
                seq += 1;
                store.apply_stream_item(ThreadStreamItem::Event {
                    sequence: seq, event_type: ev.event_type.clone(),
                    event: RawValue::from_string(serde_json::to_string(ev).unwrap()).unwrap(),
                }).unwrap();
            }
            let Some(ThreadUpdate::Delta(delta)) = store.take_update() else {
                panic!("expected delta for batch_size={batch_size} at seq={seq}");
            };
            assert!(reconstructed.apply_delta(&delta) && reconstructed == store.view_model());
        }

        store.apply_stream_item(ThreadStreamItem::Synchronized).unwrap();
        let Some(ThreadUpdate::Delta(live_delta)) = store.take_update() else { panic!("expected live delta") };
        assert!(live_delta.upserts.is_empty() && live_delta.removed_item_ids.is_empty() && live_delta.text_appends.is_empty());
        assert_eq!(live_delta.metadata.as_ref().unwrap().status, SyncStatus::Live);
        assert!(reconstructed.apply_delta(&live_delta) && reconstructed == store.view_model());
    }
}

#[test]
fn streaming_appends_rewrites_reorders_removals_and_resync_match_full_view_model() {
    let tid = "t-stream";
    let initial_visible: Vec<Value> = (0..200).map(|i| json!({
        "position": i, "visibility": "local", "sourceThreadId": tid, "sourceItemId": format!("hist-{i:04}"),
        "item": { "id": format!("hist-{i:04}"), "threadId": tid, "runId": "r-hist", "ordinal": (i as i64) * 10, "type": "assistant_message", "text": format!("Historical row {i}"), "streaming": false }
    })).collect();
    let proj = json!({
        "thread": { "id": tid, "title": "Streaming" },
        "runs": [{ "id": "r-hist", "status": "completed" }, { "id": "r-live", "status": "running" }],
        "visibleTurnItems": initial_visible, "updatedAt": "2026-12-09T00:00:00Z"
    });

    let mut store = ThreadStore::new(tid);
    store.apply_stream_item(snapshot_item(1, &proj)).unwrap();
    let Some(ThreadUpdate::Snapshot(mut vm)) = store.take_update() else { panic!("expected snapshot") };
    assert!(vm.rows.len() == 200 && vm == store.view_model());

    // 1. Insert streaming assistant_message + command_execution
    store.apply_stream_item(event_item(2, "turn-item.updated", tid, json!({
        "id": "m-1", "threadId": tid, "runId": "r-live", "ordinal": 2000, "type": "assistant_message", "text": "Hello", "streaming": true, "updatedAt": "t2"
    }))).unwrap();
    store.apply_stream_item(event_item(3, "turn-item.updated", tid, json!({
        "id": "c-1", "threadId": tid, "runId": "r-live", "ordinal": 2010, "type": "command_execution", "input": "cargo test", "output": "run", "status": "running", "streaming": true, "updatedAt": "t3"
    }))).unwrap();
    let Some(ThreadUpdate::Delta(d1)) = store.take_update() else { panic!("expected delta") };
    assert!(d1.upserts.len() == 2 && d1.text_appends.is_empty() && vm.apply_delta(&d1) && vm == store.view_model());

    // 2. Coalesced UTF-8 text + detail appends and streaming completion
    store.apply_stream_item(event_item(4, "turn-item.updated", tid, json!({
        "id": "m-1", "threadId": tid, "runId": "r-live", "ordinal": 2000, "type": "assistant_message", "text": "Hello 世", "streaming": true, "updatedAt": "t4"
    }))).unwrap();
    store.apply_stream_item(event_item(5, "turn-item.updated", tid, json!({
        "id": "m-1", "threadId": tid, "runId": "r-live", "ordinal": 2000, "type": "assistant_message", "text": "Hello 世界 🚀", "streaming": false, "status": "completed", "updatedAt": "t5"
    }))).unwrap();
    store.apply_stream_item(event_item(6, "turn-item.updated", tid, json!({
        "id": "c-1", "threadId": tid, "runId": "r-live", "ordinal": 2010, "type": "command_execution", "input": "cargo test", "output": "running... ok", "status": "completed", "streaming": false, "updatedAt": "t6"
    }))).unwrap();
    let Some(ThreadUpdate::Delta(d2)) = store.take_update() else { panic!("expected delta") };
    assert!(d2.upserts.is_empty() && d2.text_appends.len() == 2);
    assert_eq!(d2.text_appends[0].text_append.as_deref(), Some(" 世界 🚀"));
    assert_eq!(d2.text_appends[1].detail_append.as_deref(), Some("ning... ok"));
    assert_eq!(d2.metadata.as_ref().unwrap().latest_run_output_chars, 10);
    assert!(vm.apply_delta(&d2) && vm == store.view_model());

    // 3. Non-prefix rewrite falls back to full upsert
    store.apply_stream_item(event_item(7, "turn-item.updated", tid, json!({
        "id": "m-1", "threadId": tid, "runId": "r-live", "ordinal": 2000, "type": "assistant_message", "text": "Replaced body", "streaming": false, "updatedAt": "t7"
    }))).unwrap();
    let Some(ThreadUpdate::Delta(d3)) = store.take_update() else { panic!("expected delta") };
    assert!(d3.upserts.len() == 1 && d3.text_appends.is_empty() && vm.apply_delta(&d3) && vm == store.view_model());

    // 4. Same-window middle insert + ordinal move + shifted text append + transient insert/remove cancel-out
    store.apply_stream_item(event_item(8, "turn-item.updated", tid, json!({ "id": "mid-insert", "threadId": tid, "runId": "r-hist", "ordinal": 5, "type": "user_message", "text": "Inserted early" }))).unwrap();
    store.apply_stream_item(event_item(9, "turn-item.updated", tid, json!({ "id": "hist-0002", "threadId": tid, "runId": "r-hist", "ordinal": 2050, "type": "assistant_message", "text": "Historical row 2 moved to tail" }))).unwrap();
    store.apply_stream_item(event_item(10, "turn-item.updated", tid, json!({ "id": "m-1", "threadId": tid, "runId": "r-live", "ordinal": 2000, "type": "assistant_message", "text": "Replaced body + tail", "streaming": false, "updatedAt": "t10" }))).unwrap();
    store.apply_stream_item(event_item(11, "run.created", tid, json!({ "id": "r-temp", "status": "running" }))).unwrap();
    store.apply_stream_item(event_item(12, "turn-item.updated", tid, json!({ "id": "temp-row", "threadId": tid, "runId": "r-temp", "ordinal": 2060, "type": "assistant_message", "text": "ephemeral" }))).unwrap();
    store.apply_stream_item(event_item(13, "run.updated", tid, json!({ "id": "r-temp", "status": "rolled_back" }))).unwrap();
    let Some(ThreadUpdate::Delta(d4)) = store.take_update() else { panic!("expected delta") };
    assert!(!d4.removed_item_ids.iter().any(|id| id == "temp-row") && !d4.upserts.iter().any(|r| r.item_id == "temp-row"));
    assert_eq!(d4.text_appends.len(), 1);
    assert_eq!(d4.text_appends[0].text_append.as_deref(), Some(" + tail"));
    assert!(vm.apply_delta(&d4) && vm == store.view_model());

    // 5. Rollback removal + mismatched visit rejection
    store.apply_stream_item(event_item(14, "run.updated", tid, json!({ "id": "r-live", "status": "rolled_back" }))).unwrap();
    let Some(ThreadUpdate::Delta(d5)) = store.take_update() else { panic!("expected delta") };
    assert_eq!(d5.removed_item_ids, vec!["c-1".to_string(), "m-1".to_string()]);
    assert!(vm.apply_delta(&d5) && vm == store.view_model());

    let mut wrong_delta = d5.clone();
    wrong_delta.visit_id = 999;
    let before_wrong: ThreadDetailViewModel = vm.clone();
    assert!(!vm.apply_delta(&wrong_delta) && vm == before_wrong);

    // 6. Resync snapshot (with trailing event before flush) emits a full Snapshot
    let resync_proj = json!({ "thread": { "id": tid, "title": "Resynced" }, "runs": [], "visibleTurnItems": [], "updatedAt": "2026-12-09T01:00:00Z" });
    store.apply_stream_item(snapshot_item(20, &resync_proj)).unwrap();
    store.apply_stream_item(event_item(21, "turn-item.updated", tid, json!({ "id": "after-resync", "threadId": tid, "ordinal": 1, "type": "user_message", "text": "Fresh start" }))).unwrap();
    let Some(ThreadUpdate::Snapshot(resynced)) = store.take_update() else { panic!("expected full snapshot after resync") };
    assert!(resynced.title == "Resynced" && resynced.rows.len() == 1 && resynced == store.view_model());
}
