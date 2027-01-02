use super::*;

#[test]
fn prepared_thread_actions_only_release_once_for_the_original_connection() {
    let a = Arc::new(());
    let b = Arc::new(());
    let reopened_a = Arc::new(());
    let approval = RespondRuntimeRequestCommand::approval("thread", "request", "decline", None);
    for payload in [
        serde_json::to_value(approval).unwrap(),
        thread_simple_command("thread.archive", "thread"),
    ] {
        let click = || SessionTicket {
            origin: Arc::clone(&a),
            payload: Mutex::new(Some(("origin-handle", payload.clone()))),
        };
        for current in [None, Some(&b), Some(&reopened_a)] {
            let queued = click();
            assert!(matches!(queued.take(current), Err(CoreError::NotConnected)));
            assert!(queued.take(Some(&a)).is_err(), "a rejected action is never replayed");
        }
        let valid = click();
        assert_eq!(valid.take(Some(&a)).unwrap(), ("origin-handle", payload));
        assert!(valid.take(Some(&a)).is_err());
    }
}

#[test]
fn inactive_core_cannot_prepare_approval_or_archive() {
    let core = ZxczClientCore::new_in_memory().unwrap();
    assert!(matches!(
        core.prepare_approval("env".into(), "thread".into(), "request".into(), "decline".into(), None),
        Err(CoreError::NotConnected)
    ));
    assert!(matches!(
        core.prepare_thread_archive("env".into(), "thread".into(), true),
        Err(CoreError::NotConnected)
    ));
}

// Exit a current-thread scheduler without driving it. The handles are inert; no server or socket exists.
fn select_fixture(core: &ZxczClientCore, environment: &str) {
    let scheduler = tokio::runtime::Builder::new_current_thread().build().unwrap();
    let (handle, _) = {
        let _scope = scheduler.enter();
        spawn_supervisor(SessionCredentials {
            url: String::new(),
            expected_environment_id: environment.into(),
            access_token: String::new(),
            expires_at_epoch_secs: None,
            dpop_private_key_pem: None,
            cf_access: None,
        }, None)
    };
    drop(scheduler);
    *core.session.lock().unwrap() = Some(ActiveSession {
        environment_id: environment.into(),
        instance: Arc::new(()),
        handle,
        auth: None,
        observer_thread: None,
    });
}

#[test]
fn replaced_connection_rejects_queued_edits_open_launch_and_control_center_queries() {
    let core = ZxczClientCore::new_in_memory().unwrap();
    select_fixture(&core, "A");
    assert!(matches!(core.prepare_thread_open("B".into(), Some("thread".into())), Err(CoreError::NotConnected)));
    let actions = [
        core.prepare_approval("A".into(), "thread".into(), "request".into(), "decline".into(), None),
        core.prepare_thread_archive("A".into(), "thread".into(), true),
        core.prepare_thread_edit("A".into(), "thread".into(), FfiThreadEdit::Visit),
        core.prepare_proposal_triage("A".into(), "project".into(), "proposal".into(), 1, "dismissed".into()),
    ].map(Result::unwrap);
    let open = core.prepare_thread_open("A".into(), Some("thread".into())).unwrap();
    let launch = core.prepare_thread_launch("A".into(), "project".into(), "title".into(),
        "instance".into(), "driver".into(), "model".into(), "default".into(), "default".into(), None).unwrap();
    let proposals = core.prepare_proposal_read("A".into(), "project".into(), None).unwrap();
    select_fixture(&core, "B");
    assert!(matches!(core.open_prepared_thread(open), Err(CoreError::NotConnected)));
    select_fixture(&core, "A");
    for action in actions {
        assert!(matches!(core.dispatch_prepared_thread_action(action), Err(CoreError::NotConnected)));
    }
    assert!(matches!(core.launch_prepared_thread(launch), Err(CoreError::NotConnected)));
    assert!(matches!(core.list_optimization_proposals(proposals), Err(CoreError::NotConnected)));
}

#[test]
fn reserving_a_new_view_does_not_rebind_or_discard_the_original_durable_visit() {
    let core = ZxczClientCore::new_in_memory().unwrap();
    select_fixture(&core, "env");
    let first = core.prepare_thread_open("env".into(), Some("A".into())).unwrap();
    let seen = core.prepare_thread_edit("env".into(), "A".into(), FfiThreadEdit::Visit).unwrap();
    let second = core.prepare_thread_open("env".into(), Some("B".into())).unwrap();
    let again = core.prepare_thread_open("env".into(), Some("A".into())).unwrap();
    let clear = core.prepare_thread_open("env".into(), None).unwrap();
    let ids = [first.visit_id(), second.visit_id(), again.visit_id(), clear.visit_id()];
    assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
    // The inert supervisor has no receiver: all three stale opens must finish without sending.
    for stale in [first, second, again] {
        assert!(core.open_prepared_thread(stale).is_ok());
    }
    let (_, (method, command)) = core.claim(&seen.0).unwrap();
    assert_eq!(method, methods::DISPATCH_COMMAND);
    assert_eq!(command["type"], "thread.visit");
    assert_eq!(command["threadId"], "A");
}

#[test]
fn typed_edits_preserve_reverse_actions_and_the_selected_thread() {
    use FfiThreadEdit::*;
    let core = ZxczClientCore::new_in_memory().unwrap();
    select_fixture(&core, "A");
    for (edit, name) in [
        (Interrupt { run_id: "r".into() }, "run.interrupt"),
        (Pin { pinned: true }, "thread.pin"), (Pin { pinned: false }, "thread.unpin"),
        (Settle { settled: true }, "thread.settle"), (Settle { settled: false }, "thread.unsettle"),
        (Visit, "thread.visit"),
        (
            SetModel {
                provider_instance_id: "i".into(),
                driver: "d".into(),
                model: "m".into(),
                reasoning_effort: Some("high".into()),
                effort_option_id: None,
                preserved_options: vec![
                    FfiModelSelectionOption {
                        id: "fastMode".into(),
                        value: FfiModelSelectionOptionValue::Bool { value: true },
                    },
                    FfiModelSelectionOption {
                        id: "contextWindow".into(),
                        value: FfiModelSelectionOptionValue::Text { value: "expanded".into() },
                    },
                ],
            },
            "thread.model-selection.set",
        ),
        (SetInteractionMode { mode: "plan".into() }, "thread.interaction-mode.set"),
        (SetRuntimeMode { mode: "auto".into() }, "thread.runtime-mode.set"),
    ] {
        let click = core.prepare_thread_edit("A".into(), "selected".into(), edit).unwrap();
        let (_, (method, payload)) = core.claim(&click.0).unwrap();
        assert_eq!(method, methods::DISPATCH_COMMAND);
        assert_eq!(payload["type"], name);
        assert_eq!(payload["threadId"], "selected");
        if name == "thread.model-selection.set" {
            assert_eq!(
                payload["modelSelection"]["options"],
                serde_json::json!([
                    { "id": "fastMode", "value": true },
                    { "id": "contextWindow", "value": "expanded" },
                    { "id": "reasoningEffort", "value": "high" }
                ])
            );
        }
    }
    // Clearing effort to Auto preserves non-effort boolean and string options.
    let clear_effort = core
        .prepare_thread_edit(
            "A".into(),
            "selected".into(),
            SetModel {
                provider_instance_id: "claude".into(),
                driver: "claudeAgent".into(),
                model: "claude-opus-5-5".into(),
                reasoning_effort: None,
                effort_option_id: Some("effort".into()),
                preserved_options: vec![
                    FfiModelSelectionOption {
                        id: "fastMode".into(),
                        value: FfiModelSelectionOptionValue::Bool { value: true },
                    },
                    FfiModelSelectionOption {
                        id: "effort".into(),
                        value: FfiModelSelectionOptionValue::Text { value: "max".into() },
                    },
                ],
            },
        )
        .unwrap();
    let (_, (_, cleared_payload)) = core.claim(&clear_effort.0).unwrap();
    assert_eq!(
        cleared_payload["modelSelection"]["options"],
        serde_json::json!([{ "id": "fastMode", "value": true }])
    );
    assert!(matches!(
        core.prepare_thread_edit(
            "A".into(),
            "selected".into(),
            SetRuntimeMode { mode: "bogus".into() }
        ),
        Err(CoreError::InvalidArgument { .. })
    ));
}

#[test]
fn prepare_user_input_response_and_dismiss_enforce_session_scope_and_payloads() {
    let core = ZxczClientCore::new_in_memory().unwrap();
    assert!(matches!(core.prepare_user_input_response("A".into(), "t-1".into(), "req-1".into(), "{}".into()), Err(CoreError::NotConnected)));
    assert!(matches!(core.prepare_user_input_dismiss("A".into(), "t-1".into(), "req-1".into()), Err(CoreError::NotConnected)));

    select_fixture(&core, "A");

    let answers_json = serde_json::json!({ "region": "us-east-1", "features": ["Metrics", "otlp-tracing"], "optional_multi": [] }).to_string();
    let respond = core.prepare_user_input_response("A".into(), "t-1".into(), "req-1".into(), answers_json).unwrap();
    let (_, (method, payload)) = core.claim(&respond.0).unwrap();
    assert_eq!(method, methods::DISPATCH_COMMAND);
    assert_eq!(payload["type"], "runtime-request.respond");
    assert_eq!(payload["threadId"], "t-1");
    assert_eq!(payload["requestId"], "req-1");
    assert_eq!(payload["answers"]["region"], "us-east-1");
    assert_eq!(payload["answers"]["features"], serde_json::json!(["Metrics", "otlp-tracing"]));
    assert_eq!(payload["answers"]["optional_multi"], serde_json::json!([]));
    assert!(payload["answers"].get("answer").is_none() && payload.get("decision").is_none());

    // All-optional single-choice prompt with none selected sends `{}`.
    let empty_respond = core.prepare_user_input_response("A".into(), "t-1".into(), "req-empty".into(), "{}".into()).unwrap();
    let (_, (_, empty_payload)) = core.claim(&empty_respond.0).unwrap();
    assert_eq!(empty_payload["answers"], serde_json::json!({}));
    assert!(matches!(
        core.prepare_user_input_response("A".into(), "t-1".into(), "req-bad".into(), r#"{"region":123}"#.into()),
        Err(CoreError::InvalidArgument { .. })
    ));

    let dismiss = core.prepare_user_input_dismiss("A".into(), "t-1".into(), "req-2".into()).unwrap();
    let (_, (dismiss_method, dismiss_payload)) = core.claim(&dismiss.0).unwrap();
    assert_eq!(dismiss_method, methods::DISPATCH_COMMAND);
    assert_eq!(dismiss_payload["type"], "thread.user-input.dismiss");
    assert_eq!(dismiss_payload["threadId"], "t-1");
    assert_eq!(dismiss_payload["requestId"], "req-2");
    assert!(dismiss_payload["commandId"].as_str().is_some_and(|id| id.starts_with("cmd:")));

    // Stale session actions cannot dispatch after reconnecting.
    let stale_respond = core.prepare_user_input_response("A".into(), "t-1".into(), "req-1".into(), r#"{"region":"eu-west-1"}"#.into()).unwrap();
    let stale_dismiss = core.prepare_user_input_dismiss("A".into(), "t-1".into(), "req-2".into()).unwrap();
    select_fixture(&core, "A");
    assert!(matches!(core.dispatch_prepared_thread_action(stale_respond), Err(CoreError::NotConnected)));
    assert!(matches!(core.dispatch_prepared_thread_action(stale_dismiss), Err(CoreError::NotConnected)));
}

#[test]
fn prepare_rich_message_uses_transactional_draft_revision_and_session_scope() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("rich-draft.sqlite");
    let core = ZxczClientCore::new(db_path.to_string_lossy().into_owned()).unwrap();
    let mut peer = CacheStore::open(&db_path).unwrap();

    // Disconnected core rejects preparation.
    assert!(matches!(
        core.prepare_rich_message("A".into(), "t-1".into(), "hello".into()),
        Err(CoreError::NotConnected)
    ));

    select_fixture(&core, "A");
    // Missing saved draft rejects non-empty rich send, while empty text (image-only) succeeds.
    assert!(matches!(
        core.prepare_rich_message("A".into(), "t-1".into(), "unsaved".into()),
        Err(CoreError::InvalidArgument { .. })
    ));
    let image_only = core.prepare_rich_message("A".into(), "t-1".into(), String::new()).unwrap();
    let (_, img_dispatch) = core.claim(&image_only.0).unwrap();
    assert!(img_dispatch.revision.is_none() && img_dispatch.clear_draft());

    // Capturing revision before a concurrent peer ABA write preserves the peer's draft on clear.
    core.save_draft("A".into(), "t-1".into(), "original".into()).unwrap();
    let guarded = core.prepare_rich_message("A".into(), "t-1".into(), "original".into()).unwrap();
    peer.save_draft("A", "t-1", "replacement").unwrap();
    peer.save_draft("A", "t-1", "original").unwrap();
    let (_, guarded_dispatch) = core.claim(&guarded.0).unwrap();
    assert!(!guarded_dispatch.clear_draft(), "ABA peer write must not be deleted");
    assert_eq!(core.load_draft("A".into(), "t-1".into()).unwrap().as_deref(), Some("original"));

    // An untouched draft revision clears atomically.
    let untouched = core.prepare_rich_message("A".into(), "t-1".into(), "original".into()).unwrap();
    let (_, untouched_dispatch) = core.claim(&untouched.0).unwrap();
    assert!(untouched_dispatch.clear_draft());
    assert!(core.load_draft("A".into(), "t-1".into()).unwrap().is_none());

    // Reconnecting invalidates a previously prepared rich message.
    core.save_draft("A".into(), "t-1".into(), "stale".into()).unwrap();
    let stale = core.prepare_rich_message("A".into(), "t-1".into(), "stale".into()).unwrap();
    select_fixture(&core, "A");
    assert!(matches!(
        core.dispatch_prepared_rich_message(stale, "msg:1".into(), "[]".into(), "start_immediately".into(), None),
        Err(CoreError::NotConnected)
    ));
}

#[test]
fn command_receipt_exposes_its_sequence() {
    assert_eq!(crate::receipt_sequence(&serde_json::json!({ "sequence": 42 })), Some(42));
    assert_eq!(crate::receipt_sequence(&serde_json::json!({})), None);
}
