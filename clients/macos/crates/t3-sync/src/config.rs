use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use t3_wire::ServerConfigStreamEvent;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderModelOptionChoice {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderModelView {
    pub slug: String,
    pub name: String,
    pub reasoning_option_id: Option<String>,
    pub reasoning_options: Vec<ProviderModelOptionChoice>,
    pub excluded_reasoning_option_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderCatalogEntry {
    pub instance_id: String,
    pub driver: String,
    pub display_name: String,
    pub enabled: bool,
    pub status: String,
    pub supports_plan_mode: bool,
    pub models: Vec<ProviderModelView>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaWindowView {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaAccountView {
    pub source_label: String,
    pub account_id: String,
    pub driver: String,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub windows: Vec<QuotaWindowView>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostResourceTelemetryView {
    pub read_at: String,
    pub cpu_percent: f64,
    pub rss_bytes: u64,
    pub process_count: u32,
}

#[derive(Debug, Default, Clone)]
pub struct ServerConfigStore {
    providers_raw: Vec<Value>,
    usage_sources_raw: Vec<Value>,
}

impl ServerConfigStore {
    pub fn apply_event(&mut self, ev: &ServerConfigStreamEvent) -> bool {
        match ev {
            ServerConfigStreamEvent::Snapshot { raw, .. } => {
                let Ok(val) = serde_json::from_str::<Value>(raw.get()) else {
                    return false;
                };
                if let Some(providers) = val
                    .get("config")
                    .and_then(|c| c.get("providers"))
                    .and_then(Value::as_array)
                {
                    self.providers_raw = providers.clone();
                }
                if let Some(sources) = val
                    .get("config")
                    .and_then(|c| c.get("usageLimitSources"))
                    .and_then(Value::as_array)
                {
                    self.usage_sources_raw = sources.clone();
                }
                true
            }
            ServerConfigStreamEvent::ProviderStatuses { raw } => {
                let Ok(val) = serde_json::from_str::<Value>(raw.get()) else {
                    return false;
                };
                if let Some(providers) = val.get("providers").and_then(Value::as_array) {
                    self.providers_raw = providers.clone();
                    return true;
                }
                false
            }
            ServerConfigStreamEvent::ProviderStatusDeltas { raw } => {
                let Ok(val) = serde_json::from_str::<Value>(raw.get()) else {
                    return false;
                };
                let Some(deltas) = val.get("providers").and_then(Value::as_array) else {
                    return false;
                };
                let prev_by_id: HashMap<String, Value> = self
                    .providers_raw
                    .iter()
                    .filter_map(|p| {
                        Some((p.get("instanceId")?.as_str()?.to_string(), p.clone()))
                    })
                    .collect();
                let mut merged = Vec::with_capacity(deltas.len());
                for delta in deltas {
                    let mut next = delta.clone();
                    if let Some(id) = next.get("instanceId").and_then(Value::as_str)
                        && let Some(prev) = prev_by_id.get(id)
                        && let Some(obj) = next.as_object_mut()
                    {
                        for keep_key in ["models", "slashCommands", "skills", "usageLimits", "auth", "quotaMode"] {
                            if !obj.contains_key(keep_key)
                                && let Some(prev_val) = prev.get(keep_key)
                            {
                                obj.insert(keep_key.to_string(), prev_val.clone());
                            }
                        }
                    }
                    merged.push(next);
                }
                self.providers_raw = merged;
                true
            }
            ServerConfigStreamEvent::UsageLimitSourcesUpdated { raw } => {
                let Ok(val) = serde_json::from_str::<Value>(raw.get()) else {
                    return false;
                };
                if let Some(sources) = val
                    .get("usageLimitSources")
                    .or_else(|| val.get("sources"))
                    .and_then(Value::as_array)
                {
                    self.usage_sources_raw = sources.clone();
                    return true;
                }
                false
            }
            _ => false,
        }
    }

    pub fn providers(&self) -> Vec<ProviderCatalogEntry> {
        self.providers_raw
            .iter()
            .filter_map(|p| {
                let instance_id = p.get("instanceId")?.as_str()?.to_string();
                let driver = p.get("driver")?.as_str()?.to_string();
                let display_name = p
                    .get("displayName")
                    .and_then(Value::as_str)
                    .unwrap_or(&instance_id)
                    .to_string();
                let enabled = p.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let status = p
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let supports_plan_mode = p
                    .get("supportsPlanInteractionMode")
                    .and_then(Value::as_bool)
                    .or_else(|| p.get("showInteractionModeToggle").and_then(Value::as_bool))
                    .unwrap_or(false);
                let models = p
                    .get("models")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| {
                                let slug = m.get("slug")?.as_str()?.to_string();
                                let name = m
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or(&slug)
                                    .to_string();
                                let (
                                    reasoning_option_id,
                                    reasoning_options,
                                    excluded_reasoning_option_ids,
                                ) = extract_reasoning_descriptor(m);
                                Some(ProviderModelView {
                                    slug,
                                    name,
                                    reasoning_option_id,
                                    reasoning_options,
                                    excluded_reasoning_option_ids,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Some(ProviderCatalogEntry {
                    instance_id,
                    driver,
                    display_name,
                    enabled,
                    status,
                    supports_plan_mode,
                    models,
                })
            })
            .collect()
    }

    pub fn quota_accounts(&self) -> Vec<QuotaAccountView> {
        let mut out = Vec::new();
        // 1. Linked CPA / HTTP usage limit sources
        for src in &self.usage_sources_raw {
            let source_label = src
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or("Quota Source")
                .to_string();
            if let Some(accounts) = src.get("accounts").and_then(Value::as_array) {
                for acct in accounts {
                    let windows = extract_windows(acct.get("usageLimits").unwrap_or(acct));
                    if windows.is_empty() {
                        continue;
                    }
                    out.push(QuotaAccountView {
                        source_label: source_label.clone(),
                        account_id: acct
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("account")
                            .to_string(),
                        driver: acct
                            .get("driver")
                            .or_else(|| acct.get("issuer"))
                            .and_then(Value::as_str)
                            .unwrap_or("unknown")
                            .to_string(),
                        email: acct
                            .get("email")
                            .or_else(|| acct.get("label"))
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        plan: acct
                            .get("plan")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        windows,
                    });
                }
            }
        }
        // 2. Direct provider-level usageLimits
        for p in &self.providers_raw {
            let Some(limits) = p.get("usageLimits") else {
                continue;
            };
            let windows = extract_windows(limits);
            if windows.is_empty() {
                continue;
            }
            let display = p
                .get("displayName")
                .or_else(|| p.get("instanceId"))
                .and_then(Value::as_str)
                .unwrap_or("Provider")
                .to_string();
            let auth_obj = p.get("auth");
            let email = auth_obj
                .and_then(|a| {
                    a.get("email")
                        .or_else(|| a.get("label"))
                        .or_else(|| a.get("account"))
                })
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToString::to_string);
            let plan = auth_obj
                .and_then(|a| a.get("plan").or_else(|| a.get("tier")))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToString::to_string);
            out.push(QuotaAccountView {
                source_label: display.clone(),
                account_id: p
                    .get("instanceId")
                    .and_then(Value::as_str)
                    .unwrap_or(&display)
                    .to_string(),
                driver: p
                    .get("driver")
                    .and_then(Value::as_str)
                    .unwrap_or("provider")
                    .to_string(),
                email,
                plan,
                windows,
            });
        }
        out
    }
}

const REASONING_OPTION_IDS: &[&str] = &[
    "reasoningEffort",
    "effort",
    "reasoning",
    "variant",
    "reasoning_effort",
    "thinking_level",
    "thought_level",
];

fn descriptor_role(d: &Value) -> Option<&str> {
    d.get("role")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn extract_reasoning_descriptor(
    model: &Value,
) -> (Option<String>, Vec<ProviderModelOptionChoice>, Vec<String>) {
    let Some(descriptors) = model
        .get("capabilities")
        .and_then(|c| c.get("optionDescriptors"))
        .and_then(Value::as_array)
    else {
        return (None, Vec::new(), Vec::new());
    };
    let excluded_ids: Vec<String> = descriptors
        .iter()
        .filter_map(|d| {
            let role = descriptor_role(d)?;
            if role == "reasoning" {
                return None;
            }
            let id = d.get("id").and_then(Value::as_str)?.trim();
            (!id.is_empty()).then(|| id.to_string())
        })
        .collect();
    let select_descriptors: Vec<&Value> = descriptors
        .iter()
        .filter(|d| d.get("type").and_then(Value::as_str) == Some("select"))
        .collect();
    let chosen = select_descriptors
        .iter()
        .copied()
        .find(|d| descriptor_role(d) == Some("reasoning"))
        .or_else(|| {
            REASONING_OPTION_IDS.iter().find_map(|candidate_id| {
                select_descriptors.iter().copied().find(|d| {
                    descriptor_role(d).is_none()
                        && d.get("id").and_then(Value::as_str) == Some(*candidate_id)
                })
            })
        });
    let Some(descriptor) = chosen else {
        return (None, Vec::new(), excluded_ids);
    };
    let Some(option_id) = descriptor
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (None, Vec::new(), excluded_ids);
    };
    let choices = descriptor
        .get("options")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|opt| {
                    let id = opt.get("id").and_then(Value::as_str)?.trim();
                    if id.is_empty() {
                        return None;
                    }
                    let label = opt
                        .get("label")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(id);
                    Some(ProviderModelOptionChoice {
                        id: id.to_string(),
                        label: label.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    (Some(option_id.to_string()), choices, excluded_ids)
}

fn extract_windows(val: &Value) -> Vec<QuotaWindowView> {
    let Some(arr) = val.get("windows").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|w| {
            let used_percent = w.get("usedPercent")?.as_f64()?;
            let label = w
                .get("label")
                .or_else(|| w.get("kind"))
                .or_else(|| w.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("window")
                .to_string();
            let resets_at = w
                .get("resetsAt")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            Some(QuotaWindowView {
                label,
                used_percent,
                resets_at,
            })
        })
        .collect()
}

pub fn parse_resource_telemetry(val: &Value) -> Option<HostResourceTelemetryView> {
    let agg = val
        .get("groups")
        .and_then(|g| g.get("allT3").or_else(|| g.get("backend")))?;
    let cpu_percent = agg.get("currentCpuPercent").and_then(Value::as_f64).unwrap_or(0.0);
    let rss_bytes = agg.get("currentRssBytes").and_then(Value::as_u64).unwrap_or(0);
    let process_count = agg.get("processCount").and_then(Value::as_u64).unwrap_or(0) as u32;
    let read_at = val
        .get("readAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Some(HostResourceTelemetryView {
        read_at,
        cpu_percent,
        rss_bytes,
        process_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::value::RawValue;

    #[test]
    fn merges_provider_status_deltas_and_extracts_quota_windows() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "e1",
                        "label": "srv",
                        "platform": {"os": "linux", "arch": "arm64"},
                        "serverVersion": "0.1.14"
                    },
                    "providers": [{
                        "instanceId": "codex",
                        "driver": "codex",
                        "displayName": "Codex",
                        "enabled": true,
                        "status": "ready",
                        "supportsPlanInteractionMode": true,
                        "models": [{"slug": "gpt-5", "name": "GPT-5"}],
                        "slashCommands": [],
                        "skills": []
                    }],
                    "usageLimitSources": [{
                        "id": "cpa-1",
                        "label": "Phi CPA",
                        "accounts": [{
                            "id": "acc-1",
                            "driver": "claudeAgent",
                            "email": "dev@example.com",
                            "plan": "max",
                            "usageLimits": {
                                "windows": [{"label": "5h", "usedPercent": 42.5, "resetsAt": "2026-12-09T06:00:00Z"}]
                            }
                        }]
                    }]
                }
            })
            .to_string(),
        )
        .unwrap();
        let ev = ServerConfigStreamEvent::from_raw(snap_raw).unwrap();
        assert!(store.apply_event(&ev));
        assert_eq!(store.providers().len(), 1);
        assert_eq!(store.providers()[0].models[0].slug, "gpt-5");
        assert_eq!(store.quota_accounts().len(), 1);
        assert_eq!(store.quota_accounts()[0].windows[0].used_percent, 42.5);

        // Delta omitting models keeps previously known models
        let delta_raw = RawValue::from_string(
            serde_json::json!({
                "type": "providerStatusDeltas",
                "providers": [{
                    "instanceId": "codex",
                    "driver": "codex",
                    "displayName": "Codex",
                    "enabled": true,
                    "status": "ready",
                    "supportsPlanInteractionMode": true
                }]
            })
            .to_string(),
        )
        .unwrap();
        let ev2 = ServerConfigStreamEvent::from_raw(delta_raw).unwrap();
        assert!(store.apply_event(&ev2));
        assert_eq!(store.providers()[0].models.len(), 1);
    }

    #[test]
    fn extracts_reasoning_descriptor_id_and_choices_including_acp_role() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "e1",
                        "label": "srv",
                        "platform": {"os": "linux", "arch": "arm64"},
                        "serverVersion": "0.1.14"
                    },
                    "providers": [
                        {
                            "instanceId": "agy-1",
                            "driver": "antigravity",
                            "displayName": "Antigravity",
                            "enabled": true,
                            "status": "ready",
                            "models": [{
                                "slug": "gemini-4-neon",
                                "name": "Gemini 4 Neon",
                                "capabilities": {
                                    "optionDescriptors": [{
                                        "id": "thought_level",
                                        "label": "Thinking",
                                        "type": "select",
                                        "role": "reasoning",
                                        "options": [
                                            {"id": "low", "label": "Low"},
                                            {"id": "high", "label": "High"}
                                        ]
                                    }]
                                }
                            }]
                        },
                        {
                            "instanceId": "codex-1",
                            "driver": "codex",
                            "displayName": "Codex",
                            "enabled": true,
                            "status": "ready",
                            "models": [{
                                "slug": "gpt-6.3-astra",
                                "name": "GPT-6.3 Astra",
                                "capabilities": {
                                    "optionDescriptors": [{
                                        "id": "reasoningEffort",
                                        "label": "Reasoning",
                                        "type": "select",
                                        "options": [
                                            {"id": "low", "label": "Low"},
                                            {"id": "xhigh", "label": "Extra High"}
                                        ]
                                    }]
                                }
                            }]
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        let ev = ServerConfigStreamEvent::from_raw(snap_raw).unwrap();
        assert!(store.apply_event(&ev));
        let providers = store.providers();
        assert_eq!(providers.len(), 2);
        let agy_model = &providers[0].models[0];
        assert_eq!(agy_model.reasoning_option_id.as_deref(), Some("thought_level"));
        assert_eq!(
            agy_model.reasoning_options,
            vec![
                ProviderModelOptionChoice { id: "low".into(), label: "Low".into() },
                ProviderModelOptionChoice { id: "high".into(), label: "High".into() },
            ]
        );
        let codex_model = &providers[1].models[0];
        assert_eq!(codex_model.reasoning_option_id.as_deref(), Some("reasoningEffort"));
        assert_eq!(
            codex_model.reasoning_options,
            vec![
                ProviderModelOptionChoice { id: "low".into(), label: "Low".into() },
                ProviderModelOptionChoice { id: "xhigh".into(), label: "Extra High".into() },
            ]
        );
        assert!(agy_model.excluded_reasoning_option_ids.is_empty());
        assert!(codex_model.excluded_reasoning_option_ids.is_empty());
    }

    #[test]
    fn excludes_mode_role_descriptors_from_reasoning_inference() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "e1",
                        "label": "srv",
                        "platform": {"os": "linux", "arch": "arm64"},
                        "serverVersion": "0.1.14"
                    },
                    "providers": [{
                        "instanceId": "acp-1",
                        "driver": "acp",
                        "displayName": "ACP Agent",
                        "enabled": true,
                        "status": "ready",
                        "models": [
                            {
                                "slug": "mode-only",
                                "name": "Mode Only",
                                "capabilities": {
                                    "optionDescriptors": [{
                                        "id": "variant",
                                        "label": "Mode",
                                        "type": "select",
                                        "role": "mode",
                                        "options": [
                                            {"id": "ask", "label": "Ask"},
                                            {"id": "bypassPermissions", "label": "Bypass Permissions"}
                                        ]
                                    }]
                                }
                            },
                            {
                                "slug": "mode-and-reasoning",
                                "name": "Mode + Reasoning",
                                "capabilities": {
                                    "optionDescriptors": [
                                        {
                                            "id": "variant",
                                            "label": "Mode",
                                            "type": "select",
                                            "role": "mode",
                                            "options": [{"id": "ask", "label": "Ask"}]
                                        },
                                        {
                                            "id": "thought_level",
                                            "label": "Thinking",
                                            "type": "select",
                                            "role": "reasoning",
                                            "options": [{"id": "high", "label": "High"}]
                                        }
                                    ]
                                }
                            }
                        ]
                    }]
                }
            })
            .to_string(),
        )
        .unwrap();
        let ev = ServerConfigStreamEvent::from_raw(snap_raw).unwrap();
        assert!(store.apply_event(&ev));
        let models = &store.providers()[0].models;
        assert_eq!(models[0].reasoning_option_id, None);
        assert!(models[0].reasoning_options.is_empty());
        assert_eq!(models[0].excluded_reasoning_option_ids, vec!["variant".to_string()]);
        assert_eq!(models[1].reasoning_option_id.as_deref(), Some("thought_level"));
        assert_eq!(models[1].excluded_reasoning_option_ids, vec!["variant".to_string()]);
    }

    #[test]
    fn parses_resource_telemetry_snapshot() {
        let val = serde_json::json!({
            "readAt": "2026-12-09T05:00:00Z",
            "groups": {
                "allT3": {
                    "processCount": 7,
                    "currentCpuPercent": 14.2,
                    "currentRssBytes": 512000000
                }
            }
        });
        let parsed = parse_resource_telemetry(&val).unwrap();
        assert_eq!(parsed.process_count, 7);
        assert!((parsed.cpu_percent - 14.2).abs() < 0.01);
        assert_eq!(parsed.rss_bytes, 512_000_000);
    }

    #[test]
    fn preserves_direct_antigravity_usage_limits_and_auth_across_deltas() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "e1",
                        "label": "srv",
                        "platform": {"os": "linux", "arch": "arm64"},
                        "serverVersion": "0.1.14"
                    },
                    "providers": [{
                        "instanceId": "antigravity_a2",
                        "driver": "antigravity",
                        "displayName": "A_ultra",
                        "enabled": true,
                        "status": "ready",
                        "auth": { "label": "user@example.com", "plan": "Google AI Ultra" },
                        "usageLimits": {
                            "checkedAt": "2026-12-18T06:00:00Z",
                            "windows": [
                                { "id": "gemini-5h", "label": "Gemini Models · 5-hour", "usedPercent": 20.0, "resetsAt": "2026-12-18T07:01:39Z" },
                                { "id": "gemini-weekly", "label": "Gemini Models · Weekly", "usedPercent": 33.3, "resetsAt": "2026-12-23T03:15:54Z" }
                            ]
                        },
                        "models": [{"slug": "gemini-4-neon", "name": "Gemini 4 Neon"}]
                    }]
                }
            })
            .to_string(),
        )
        .unwrap();
        let ev1 = ServerConfigStreamEvent::from_raw(snap_raw).unwrap();
        assert!(store.apply_event(&ev1));
        assert_eq!(store.quota_accounts().len(), 1);
        assert_eq!(store.quota_accounts()[0].driver, "antigravity");
        assert_eq!(store.quota_accounts()[0].email.as_deref(), Some("user@example.com"));
        assert_eq!(store.quota_accounts()[0].plan.as_deref(), Some("Google AI Ultra"));
        assert_eq!(store.quota_accounts()[0].windows.len(), 2);

        // Delta omitting usageLimits and auth must preserve them.
        let delta_raw = RawValue::from_string(
            serde_json::json!({
                "type": "providerStatusDeltas",
                "providers": [{
                    "instanceId": "antigravity_a2",
                    "driver": "antigravity",
                    "displayName": "A_ultra",
                    "enabled": true,
                    "status": "ready"
                }]
            })
            .to_string(),
        )
        .unwrap();
        let ev2 = ServerConfigStreamEvent::from_raw(delta_raw).unwrap();
        assert!(store.apply_event(&ev2));
        assert_eq!(store.quota_accounts().len(), 1);
        assert_eq!(store.quota_accounts()[0].windows.len(), 2);
        assert_eq!(store.quota_accounts()[0].email.as_deref(), Some("user@example.com"));
    }
}
