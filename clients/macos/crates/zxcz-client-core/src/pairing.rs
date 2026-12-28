use std::sync::{Arc, Mutex, Weak};

use zxcz_auth::{AuthClient, AuthError, DpopSigner, P256DpopSigner, TokenResponse};
use zxcz_cache::{CacheStore, ServerProfile};
use zxcz_wire::EnvironmentDescriptor;

use crate::{CoreError, FfiServerProfile, ZxczClientCore, build_cf_access, lock_err, now_epoch_secs, now_millis};

#[derive(Clone, uniffi::Record)]
pub struct FfiPairedSession {
    pub environment_id: String,
    pub label: String,
    pub url: String,
    pub access_token: String,
    pub token_type: String,
    pub expires_at_epoch_secs: Option<i64>,
    pub dpop_private_key_pem: Option<String>,
    pub credential_slot: String,
    pub commit: Arc<PreparedPairing>,
}

#[derive(uniffi::Object)]
pub struct PreparedPairing {
    owner: Weak<Mutex<CacheStore>>,
    profiles: Mutex<Option<(Option<ServerProfile>, ServerProfile)>>,
}

#[uniffi::export]
impl ZxczClientCore {
    pub fn prepare_pairing(
        &self, url: String, pairing_token: String, label: String, use_dpop: bool,
        cf_client_id: Option<String>, cf_client_secret: Option<String>,
    ) -> Result<FfiPairedSession, CoreError> {
        let cf = build_cf_access(&url, cf_client_id, cf_client_secret)?;
        let cf_origin = cf.as_ref().map(|c| c.bound_origin.clone());
        let auth = AuthClient::new(&url, cf)?;
        self.prepare_pairing_with(url, cf_origin, || self.runtime.block_on(async {
            let desc = auth.fetch_descriptor().await?;
            let signer = (use_dpop && desc.capabilities.access_token_renewal.unwrap_or(true))
                .then(P256DpopSigner::generate);
            let signer_ref = signer.as_ref().map(|s| s as &dyn DpopSigner);
            let tok = auth.exchange_pairing_token(&pairing_token, &label, signer_ref).await?;
            let pem = signer.as_ref().map(P256DpopSigner::to_pkcs8_pem).transpose()?;
            Ok((desc, tok, pem))
        }))
    }

    pub fn commit_pairing(
        &self, pairing: Arc<PreparedPairing>, staged_credential_slot: String,
    ) -> Result<FfiServerProfile, CoreError> {
        let (expected, mut profile) = pairing.profiles.lock().map_err(lock_err)?.take()
            .ok_or_else(|| CoreError::InvalidArgument { message: "pairing already used".into() })?;
        if !Weak::ptr_eq(&pairing.owner, &Arc::downgrade(&self.cache))
            || profile.credential_slot.as_deref() != Some(staged_credential_slot.as_str()) {
            return Err(CoreError::InvalidArgument { message: "pairing credential slot does not match".into() });
        }
        profile.updated_at_ms = now_millis();
        self.cache.lock().map_err(lock_err)?.commit_profile(expected.as_ref(), &profile)?;
        Ok(profile.into())
    }
}

impl ZxczClientCore {
    pub(crate) fn prepare_pairing_with(
        &self, url: String, cf_access_origin: Option<String>,
        exchange: impl FnOnce() -> Result<(EnvironmentDescriptor, TokenResponse, Option<String>), AuthError>,
    ) -> Result<FfiPairedSession, CoreError> {
        // The environment ID is only known after discovery. Snapshot before any network suspension.
        let originals = self.cache.lock().map_err(lock_err)?.list_profiles()?;
        let (desc, tok, pem) = exchange()?;
        let expected = originals.into_iter().find(|p| p.environment_id == desc.environment_id);
        let slot = uuid::Uuid::new_v4().to_string();
        let next = ServerProfile {
            environment_id: desc.environment_id.clone(), label: desc.label.clone(), url: url.clone(),
            cf_access_origin, token_type: tok.token_type.clone(), updated_at_ms: 0,
            credential_slot: Some(slot.clone()),
        };
        Ok(FfiPairedSession {
            environment_id: desc.environment_id, label: desc.label, url,
            access_token: tok.access_token, token_type: tok.token_type,
            expires_at_epoch_secs: tok.expires_in.map(|secs| now_epoch_secs() + secs as i64),
            dpop_private_key_pem: pem, credential_slot: slot,
            commit: Arc::new(PreparedPairing {
                owner: Arc::downgrade(&self.cache), profiles: Mutex::new(Some((expected, next))),
            }),
        })
    }
}
