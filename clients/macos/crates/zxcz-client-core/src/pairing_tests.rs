use super::*;
use std::collections::HashMap;
use zxcz_auth::TokenResponse;
use zxcz_wire::EnvironmentDescriptor;

fn exchange(environment: &str, token: &str) -> (EnvironmentDescriptor, TokenResponse, Option<String>) {
    let descriptor = serde_json::from_value(serde_json::json!({
        "environmentId": environment, "label": "fixture", "serverVersion": "1", "platform": {}
    })).unwrap();
    let response = TokenResponse {
        access_token: token.into(), token_type: "Bearer".into(), expires_in: None, scope: None,
    };
    (descriptor, response, None)
}

fn prepare(core: &ZxczClientCore, url: &str, token: &str) -> FfiPairedSession {
    core.prepare_pairing_with(url.into(), None, || Ok(exchange("env", token))).unwrap()
}

// A temporary credential store, never the OS Keychain. Staging cannot replace a selected cell.
#[derive(Default)]
struct Slots {
    bindings: HashMap<String, (String, String, String)>,
    locked: bool,
}

impl Slots {
    fn stage(&mut self, pair: &FfiPairedSession) -> Result<String, ()> {
        if self.locked { return Err(()); }
        let bound = (pair.environment_id.clone(), pair.url.clone(), pair.access_token.clone());
        assert!(self.bindings.insert(pair.credential_slot.clone(), bound).is_none());
        Ok(pair.credential_slot.clone())
    }

    fn selected(&self, profile: &FfiServerProfile) -> Option<&str> {
        let (env, url, token) = self.bindings.get(profile.credential_slot.as_ref()?)?;
        (env == &profile.environment_id && url == &profile.url).then_some(token.as_str())
    }
}

#[test]
fn unfinished_pairings_preserve_the_selected_address_and_credentials_across_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cache.sqlite").to_string_lossy().into_owned();
    let reopen = || ZxczClientCore::new(path.clone()).unwrap();
    let mut slots = Slots::default();
    let old = "https://old.invalid";
    let new = "https://new.invalid";
    let initial = reopen();
    let pair = prepare(&initial, old, "original");
    assert!(initial.list_profiles().unwrap().is_empty());
    let receipt = slots.stage(&pair).unwrap();
    initial.commit_pairing(pair.commit, receipt).unwrap();
    drop(initial);

    for url in [old, new] {
        let core = reopen();
        let canceled = prepare(&core, url, "canceled");
        drop(canceled); // Cancel before staging.
        let denied = prepare(&core, url, "denied");
        slots.locked = true;
        assert!(slots.stage(&denied).is_err());
        assert!(!slots.bindings.contains_key(&denied.credential_slot));
        slots.locked = false;
        drop(denied);
        let abandoned = prepare(&core, url, "staged");
        slots.stage(&abandoned).unwrap();
        drop(abandoned); // Exit after staging, before selecting it in the database.
        drop(core);
        let p = reopen().list_profiles().unwrap().remove(0);
        assert_eq!(p.url, old);
        assert_eq!(slots.selected(&p), Some("original"));
    }

    for (url, value) in [(old, "same address rotation"), (new, "changed address")] {
        let core = reopen();
        let pair = prepare(&core, url, value);
        let receipt = slots.stage(&pair).unwrap();
        let p = core.commit_pairing(pair.commit, receipt).unwrap();
        assert_eq!(slots.selected(&p), Some(value));
        drop(core);
        let p = reopen().list_profiles().unwrap().remove(0);
        assert_eq!(p.url, url);
        assert_eq!(slots.selected(&p), Some(value));
    }
}

#[test]
fn receipt_and_origin_are_bound_and_an_overlapping_exchange_cannot_reselect_old_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cache.sqlite").to_string_lossy().into_owned();
    let core = ZxczClientCore::new(path.clone()).unwrap();
    let other = ZxczClientCore::new(path).unwrap();
    let mut slots = Slots::default();
    let delayed = core.prepare_pairing_with("https://delayed.invalid".into(), None, || {
        let winner = prepare(&other, "https://selected.invalid", "winner");
        let receipt = slots.stage(&winner).unwrap();
        other.commit_pairing(winner.commit, receipt).unwrap();
        Ok(exchange("env", "delayed"))
    }).unwrap();
    let receipt = slots.stage(&delayed).unwrap();
    assert!(core.commit_pairing(Arc::clone(&delayed.commit), receipt.clone()).is_err());
    assert!(core.commit_pairing(delayed.commit, receipt).is_err());

    let left = prepare(&core, "https://candidate.invalid", "candidate");
    let wrong = prepare(&other, "https://selected.invalid", "unused");
    let wrong_receipt = slots.stage(&wrong).unwrap();
    assert!(core.commit_pairing(left.commit, wrong_receipt).is_err());
    let foreign = prepare(&core, "https://candidate.invalid", "different core");
    let foreign_receipt = slots.stage(&foreign).unwrap();
    assert!(other.commit_pairing(foreign.commit, foreign_receipt).is_err());
    assert_eq!(slots.selected(&other.list_profiles().unwrap()[0]), Some("winner"));

    // A second pairing at the identical address must invalidate the first candidate too.
    let obsolete = prepare(&core, "https://selected.invalid", "outdated");
    let newest = prepare(&other, "https://selected.invalid", "rotation");
    let receipt = slots.stage(&newest).unwrap();
    other.commit_pairing(newest.commit, receipt).unwrap();
    let receipt = slots.stage(&obsolete).unwrap();
    assert!(core.commit_pairing(obsolete.commit, receipt).is_err());
    assert_eq!(slots.selected(&core.list_profiles().unwrap()[0]), Some("rotation"));
}
