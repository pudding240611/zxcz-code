use serde::Deserialize;
use serde_json::Value;
use t3_sync::{ShellStore, apply_domain_event, restore_snapshot_bodies};
use t3_wire::{DomainEvent, ShellSnapshot, ShellStreamItem, ThreadProjection};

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
