use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zxcz_wire::ServerConfigStreamEvent;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderModelOptionChoice {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderModelOptionDescriptor {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
    pub kind: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub options: Vec<ProviderModelOptionChoice>,
    #[serde(default)]
    pub default_text_value: Option<String>,
    #[serde(default)]
    pub default_bool_value: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderModelView {
    pub slug: String,
    pub name: String,
    pub reasoning_option_id: Option<String>,
    pub reasoning_options: Vec<ProviderModelOptionChoice>,
    pub excluded_reasoning_option_ids: Vec<String>,
    #[serde(default)]
    pub option_descriptors: Vec<ProviderModelOptionDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderCatalogEntry {
    pub instance_id: String,
    pub driver: String,
    pub display_name: String,
    pub enabled: bool,
    pub installed: bool,
    pub version: Option<String>,
    pub status: String,
    #[serde(default)]
    pub message: Option<String>,
    pub auth_status: String,
    #[serde(default)]
    pub auth_type: Option<String>,
    #[serde(default)]
    pub auth_label: Option<String>,
    pub auth_email: Option<String>,
    #[serde(default)]
    pub usage_unavailable_message: Option<String>,
    pub can_authenticate: bool,
    pub can_logout: bool,
    pub can_install: bool,
    pub is_default: bool,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedKeybindingRuleView {
    pub command: String,
    pub key: String,
    pub meta_key: bool,
    pub ctrl_key: bool,
    pub shift_key: bool,
    pub alt_key: bool,
    pub mod_key: bool,
    pub matches_menu_context: bool,
}

#[derive(Debug, Default, Clone)]
pub struct ServerConfigStore {
    providers_raw: Vec<Value>,
    usage_sources_raw: Vec<Value>,
    keybindings_raw: Vec<Value>,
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
                if let Some(keybindings) = val
                    .get("config")
                    .and_then(|c| c.get("keybindings"))
                    .and_then(Value::as_array)
                {
                    self.keybindings_raw = keybindings.clone();
                }
                true
            }
            ServerConfigStreamEvent::ProviderStatuses { raw } => {
                let Ok(val) = serde_json::from_str::<Value>(raw.get()) else {
                    return false;
                };
                if let Some(providers) = val
                    .get("payload")
                    .and_then(|p| p.get("providers"))
                    .or_else(|| val.get("providers"))
                    .and_then(Value::as_array)
                {
                    self.providers_raw = providers.clone();
                    return true;
                }
                false
            }
            ServerConfigStreamEvent::ProviderStatusDeltas { raw } => {
                let Ok(val) = serde_json::from_str::<Value>(raw.get()) else {
                    return false;
                };
                let Some(deltas) = val
                    .get("payload")
                    .and_then(|p| p.get("providers"))
                    .or_else(|| val.get("providers"))
                    .and_then(Value::as_array)
                else {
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
                        for keep_key in ["models", "slashCommands", "skills", "auth", "setup", "quotaMode"] {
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
                let container = val.get("payload").unwrap_or(&val);
                if let Some(sources) = container
                    .get("sources")
                    .or_else(|| container.get("usageLimitSources"))
                    .and_then(Value::as_array)
                {
                    self.usage_sources_raw = sources.clone();
                    return true;
                }
                false
            }
            ServerConfigStreamEvent::KeybindingsUpdated { raw } => {
                let Ok(val) = serde_json::from_str::<Value>(raw.get()) else {
                    return false;
                };
                let container = val.get("payload").unwrap_or(&val);
                if let Some(keybindings) = container
                    .get("keybindings")
                    .and_then(Value::as_array)
                {
                    self.keybindings_raw = keybindings.clone();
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
                let installed = p.get("installed").and_then(Value::as_bool).unwrap_or(true);
                let version = p
                    .get("installedVersion")
                    .and_then(Value::as_str)
                    .or_else(|| p.get("version").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let status = p
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let message = p
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let auth = p.get("auth");
                let auth_status = auth
                    .and_then(|a| a.get("status"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let auth_type = auth
                    .and_then(|a| a.get("type"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let auth_label = auth
                    .and_then(|a| a.get("label"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let auth_email = auth
                    .and_then(|a| a.get("email").or_else(|| a.get("label")))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let usage_unavailable_message = p
                    .get("usageLimits")
                    .and_then(|u| u.get("unavailable"))
                    .and_then(|u| u.get("message"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let setup = p.get("setup");
                let can_authenticate = setup
                    .and_then(|s| s.get("canAuthenticate"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let can_logout = auth
                    .and_then(|a| a.get("canLogout"))
                    .and_then(Value::as_bool)
                    .unwrap_or(can_authenticate);
                let can_install = setup
                    .and_then(|s| s.get("canInstall"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let is_default = instance_id == driver;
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
                                let option_descriptors = extract_option_descriptors(m);
                                let (
                                    reasoning_option_id,
                                    reasoning_options,
                                    excluded_reasoning_option_ids,
                                ) = extract_reasoning_descriptor(&option_descriptors);
                                Some(ProviderModelView {
                                    slug,
                                    name,
                                    reasoning_option_id,
                                    reasoning_options,
                                    excluded_reasoning_option_ids,
                                    option_descriptors,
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
                    installed,
                    version,
                    status,
                    message,
                    auth_status,
                    auth_type,
                    auth_label,
                    auth_email,
                    usage_unavailable_message,
                    can_authenticate,
                    can_logout,
                    can_install,
                    is_default,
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
            let accounts = src
                .get("accounts")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
                .or_else(|| src.get("staleAccounts").and_then(Value::as_array));
            if let Some(accounts) = accounts {
                for acct in accounts {
                    let mut windows = extract_windows(acct.get("usageLimits").unwrap_or(acct));
                    if windows.is_empty()
                        && let Some(last_known) = acct.get("lastKnownLimits")
                    {
                        windows = extract_windows(last_known);
                    }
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
            if let Some(http_accounts) = src.get("quotaAccounts").and_then(Value::as_array) {
                for acct in http_accounts {
                    let windows = extract_windows(acct);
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
                            .get("providerInstanceId")
                            .and_then(Value::as_str)
                            .unwrap_or("http")
                            .to_string(),
                        email: acct
                            .get("label")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        plan: None,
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

    pub fn keybindings(&self) -> Vec<ResolvedKeybindingRuleView> {
        self.keybindings_raw
            .iter()
            .filter_map(|rule| {
                let command = rule
                    .get("command")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?
                    .to_string();
                let shortcut = rule.get("shortcut")?;
                let key = shortcut
                    .get("key")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())?
                    .to_string();
                let meta_key = shortcut.get("metaKey").and_then(Value::as_bool).unwrap_or(false);
                let ctrl_key = shortcut.get("ctrlKey").and_then(Value::as_bool).unwrap_or(false);
                let shift_key = shortcut.get("shiftKey").and_then(Value::as_bool).unwrap_or(false);
                let alt_key = shortcut.get("altKey").and_then(Value::as_bool).unwrap_or(false);
                let mod_key = shortcut.get("modKey").and_then(Value::as_bool).unwrap_or(false);
                let matches_menu_context = rule
                    .get("whenAst")
                    .map(|ast| evaluate_macos_menu_when_ast(ast, 0))
                    .unwrap_or(true);
                Some(ResolvedKeybindingRuleView {
                    command,
                    key,
                    meta_key,
                    ctrl_key,
                    shift_key,
                    alt_key,
                    mod_key,
                    matches_menu_context,
                })
            })
            .collect()
    }
}

fn evaluate_macos_menu_when_ast(node: &Value, depth: usize) -> bool {
    if depth > 64 {
        return false;
    }
    match node.get("type").and_then(Value::as_str) {
        Some("identifier") => match node.get("name").and_then(Value::as_str) {
            Some("true") | Some("isMac") | Some("isDesktop") => true,
            _ => false,
        },
        Some("not") => node
            .get("node")
            .map(|inner| !evaluate_macos_menu_when_ast(inner, depth + 1))
            .unwrap_or(false),
        Some("and") => match (node.get("left"), node.get("right")) {
            (Some(left), Some(right)) => {
                evaluate_macos_menu_when_ast(left, depth + 1)
                    && evaluate_macos_menu_when_ast(right, depth + 1)
            }
            _ => false,
        },
        Some("or") => match (node.get("left"), node.get("right")) {
            (Some(left), Some(right)) => {
                evaluate_macos_menu_when_ast(left, depth + 1)
                    || evaluate_macos_menu_when_ast(right, depth + 1)
            }
            _ => false,
        },
        _ => false,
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

fn extract_option_descriptors(model: &Value) -> Vec<ProviderModelOptionDescriptor> {
    let Some(descriptors) = model
        .get("capabilities")
        .and_then(|c| c.get("optionDescriptors"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    descriptors
        .iter()
        .filter_map(|d| {
            let id = d.get("id").and_then(Value::as_str)?.trim();
            if id.is_empty() {
                return None;
            }
            let kind = d.get("type").and_then(Value::as_str)?.trim();
            if !matches!(kind, "select" | "boolean") {
                return None;
            }
            let label = d
                .get("label")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_string();
            let description = d
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let role = descriptor_role(d).map(ToString::to_string);
            if kind == "boolean" {
                let default_bool_value = d.get("currentValue").and_then(Value::as_bool);
                return Some(ProviderModelOptionDescriptor {
                    id: id.to_string(),
                    label,
                    description,
                    kind: "boolean".to_string(),
                    role,
                    options: Vec::new(),
                    default_text_value: None,
                    default_bool_value,
                });
            }
            let prompt_injected: Vec<&str> = d
                .get("promptInjectedValues")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let options: Vec<ProviderModelOptionChoice> = d
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|opt| {
                            let opt_id = opt.get("id").and_then(Value::as_str)?.trim();
                            if opt_id.is_empty() || prompt_injected.contains(&opt_id) {
                                return None;
                            }
                            let opt_label = opt
                                .get("label")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(opt_id);
                            let opt_description = opt
                                .get("description")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string);
                            let is_default =
                                opt.get("isDefault").and_then(Value::as_bool).unwrap_or(false);
                            Some(ProviderModelOptionChoice {
                                id: opt_id.to_string(),
                                label: opt_label.to_string(),
                                description: opt_description,
                                is_default,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let default_text_value = d
                .get("currentValue")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !prompt_injected.contains(s))
                .map(ToString::to_string)
                .or_else(|| options.iter().find(|o| o.is_default).map(|o| o.id.clone()));
            Some(ProviderModelOptionDescriptor {
                id: id.to_string(),
                label,
                description,
                kind: "select".to_string(),
                role,
                options,
                default_text_value,
                default_bool_value: None,
            })
        })
        .collect()
}

fn extract_reasoning_descriptor(
    descriptors: &[ProviderModelOptionDescriptor],
) -> (Option<String>, Vec<ProviderModelOptionChoice>, Vec<String>) {
    if descriptors.is_empty() {
        return (None, Vec::new(), Vec::new());
    }
    let excluded_ids: Vec<String> = descriptors
        .iter()
        .filter_map(|d| {
            let role = d.role.as_deref()?;
            if role == "reasoning" {
                return None;
            }
            Some(d.id.clone())
        })
        .collect();
    let select_descriptors: Vec<&ProviderModelOptionDescriptor> =
        descriptors.iter().filter(|d| d.kind == "select").collect();
    let chosen = select_descriptors
        .iter()
        .copied()
        .find(|d| d.role.as_deref() == Some("reasoning"))
        .or_else(|| {
            REASONING_OPTION_IDS.iter().find_map(|candidate_id| {
                select_descriptors
                    .iter()
                    .copied()
                    .find(|d| d.role.is_none() && d.id == *candidate_id)
            })
        });
    let Some(descriptor) = chosen else {
        return (None, Vec::new(), excluded_ids);
    };
    (
        Some(descriptor.id.clone()),
        descriptor.options.clone(),
        excluded_ids,
    )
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
                ProviderModelOptionChoice { id: "low".into(), label: "Low".into(), description: None, is_default: false },
                ProviderModelOptionChoice { id: "high".into(), label: "High".into(), description: None, is_default: false },
            ]
        );
        let codex_model = &providers[1].models[0];
        assert_eq!(codex_model.reasoning_option_id.as_deref(), Some("reasoningEffort"));
        assert_eq!(
            codex_model.reasoning_options,
            vec![
                ProviderModelOptionChoice { id: "low".into(), label: "Low".into(), description: None, is_default: false },
                ProviderModelOptionChoice { id: "xhigh".into(), label: "Extra High".into(), description: None, is_default: false },
            ]
        );
        assert!(agy_model.excluded_reasoning_option_ids.is_empty());
        assert!(codex_model.excluded_reasoning_option_ids.is_empty());
    }

    #[test]
    fn extracts_all_select_and_boolean_option_descriptors_and_filters_prompt_injected() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "e1",
                        "label": "srv",
                        "platform": {"os": "linux", "arch": "x64"},
                        "serverVersion": "0.1.34"
                    },
                    "providers": [
                        {
                            "instanceId": "codex-2",
                            "driver": "codex",
                            "displayName": "Codex 2",
                            "models": [{
                                "slug": "gpt-6.2-sol",
                                "name": "GPT-6.2-Sol",
                                "capabilities": {
                                    "optionDescriptors": [
                                        {
                                            "id": "reasoningEffort",
                                            "label": "Reasoning",
                                            "type": "select",
                                            "currentValue": "medium",
                                            "options": [
                                                {"id": "low", "label": "Low"},
                                                {"id": "medium", "label": "Medium", "isDefault": true},
                                                {"id": "high", "label": "High"}
                                            ]
                                        },
                                        {
                                            "id": "serviceTier",
                                            "label": "Service Tier",
                                            "type": "select",
                                            "currentValue": "default",
                                            "options": [
                                                {"id": "default", "label": "Standard", "isDefault": true},
                                                {"id": "priority", "label": "Fast", "description": "2x speed, increased usage"}
                                            ]
                                        }
                                    ]
                                }
                            }]
                        },
                        {
                            "instanceId": "claudeAgent",
                            "driver": "claudeAgent",
                            "displayName": "Claude",
                            "models": [{
                                "slug": "claude-opus-5-5",
                                "name": "Claude Opus 5.5",
                                "capabilities": {
                                    "optionDescriptors": [
                                        {
                                            "id": "effort",
                                            "label": "Reasoning",
                                            "type": "select",
                                            "promptInjectedValues": ["ultrathink"],
                                            "options": [
                                                {"id": "medium", "label": "Medium", "isDefault": true},
                                                {"id": "high", "label": "High"},
                                                {"id": "ultrathink", "label": "Ultrathink"}
                                            ]
                                        },
                                        {
                                            "id": "fastMode",
                                            "label": "Fast Mode",
                                            "type": "boolean",
                                            "currentValue": false
                                        },
                                        {
                                            "id": "ultracode",
                                            "label": "Ultracode",
                                            "type": "boolean"
                                        }
                                    ]
                                }
                            }]
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(snap_raw).unwrap()));
        let providers = store.providers();
        let codex = &providers[0].models[0];
        assert_eq!(codex.option_descriptors.len(), 2);
        assert_eq!(codex.option_descriptors[0].id, "reasoningEffort");
        assert_eq!(codex.option_descriptors[0].default_text_value.as_deref(), Some("medium"));
        assert!(codex.option_descriptors[0].options[1].is_default);
        assert_eq!(codex.option_descriptors[1].id, "serviceTier");
        assert_eq!(
            codex.option_descriptors[1].options[1].description.as_deref(),
            Some("2x speed, increased usage")
        );

        let claude = &providers[1].models[0];
        assert_eq!(claude.option_descriptors.len(), 3);
        // Prompt-injected "ultrathink" is excluded from selectable choices.
        assert_eq!(
            claude.reasoning_options.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            vec!["medium", "high"]
        );
        assert_eq!(claude.option_descriptors[0].default_text_value.as_deref(), Some("medium"));
        assert_eq!(claude.option_descriptors[1].kind, "boolean");
        assert_eq!(claude.option_descriptors[1].default_bool_value, Some(false));
        assert_eq!(claude.option_descriptors[2].id, "ultracode");
        assert_eq!(claude.option_descriptors[2].default_bool_value, None);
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

        // Standard `providerStatusDeltas` retains `auth` when omitted in partial fixtures,
        // and clears `usageLimits` (windows + unavailable) when omitted per `serverProviderDeltas` contract.
        let delta_with_limits = RawValue::from_string(
            serde_json::json!({
                "type": "providerStatusDeltas",
                "providers": [{
                    "instanceId": "antigravity_a2",
                    "driver": "antigravity",
                    "displayName": "A_ultra",
                    "enabled": true,
                    "status": "ready",
                    "usageLimits": {
                        "checkedAt": "2026-12-18T06:05:00Z",
                        "windows": [
                            { "id": "gemini-5h", "label": "Gemini Models · 5-hour", "usedPercent": 20.0, "resetsAt": "2026-12-18T07:01:39Z" },
                            { "id": "gemini-weekly", "label": "Gemini Models · Weekly", "usedPercent": 33.3, "resetsAt": "2026-12-23T03:15:54Z" }
                        ]
                    }
                }]
            })
            .to_string(),
        )
        .unwrap();
        let ev2 = ServerConfigStreamEvent::from_raw(delta_with_limits).unwrap();
        assert!(store.apply_event(&ev2));
        assert_eq!(store.quota_accounts().len(), 1);
        assert_eq!(store.quota_accounts()[0].windows.len(), 2);
        assert_eq!(store.quota_accounts()[0].email.as_deref(), Some("user@example.com"));

        let delta_omitting_limits = RawValue::from_string(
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
        let ev3 = ServerConfigStreamEvent::from_raw(delta_omitting_limits).unwrap();
        assert!(store.apply_event(&ev3));
        assert!(store.quota_accounts().is_empty());
    }

    #[test]
    fn providers_extract_install_auth_and_default_flags() {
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
                            "instanceId": "codex",
                            "driver": "codex",
                            "displayName": "Codex",
                            "enabled": true,
                            "installed": true,
                            "installedVersion": "0.104.0",
                            "status": "ready",
                            "setup": { "canAuthenticate": true, "canInstall": true },
                            "auth": { "status": "authenticated", "email": "dev@example.com", "canLogout": true },
                            "models": []
                        },
                        {
                            "instanceId": "codex_work",
                            "driver": "codex",
                            "displayName": "Codex Work",
                            "enabled": true,
                            "installed": false,
                            "version": null,
                            "status": "warning",
                            "setup": { "canAuthenticate": true, "canInstall": true },
                            "auth": { "status": "unauthenticated" },
                            "models": []
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(snap_raw).unwrap()));
        let providers = store.providers();
        assert_eq!(providers.len(), 2);
        assert!(providers[0].is_default);
        assert!(providers[0].installed);
        assert_eq!(providers[0].version.as_deref(), Some("0.104.0"));
        assert_eq!(providers[0].auth_status, "authenticated");
        assert_eq!(providers[0].auth_email.as_deref(), Some("dev@example.com"));
        assert!(providers[0].can_authenticate && providers[0].can_logout && providers[0].can_install);

        assert!(!providers[1].is_default);
        assert!(!providers[1].installed);
        assert_eq!(providers[1].auth_status, "unauthenticated");
        assert!(providers[1].can_logout);

        // Delta omitting setup/auth must preserve both.
        let delta_raw = RawValue::from_string(
            serde_json::json!({
                "type": "providerStatusDeltas",
                "providers": [
                    {
                        "instanceId": "codex_work",
                        "driver": "codex",
                        "displayName": "Codex Work",
                        "enabled": true,
                        "installed": true,
                        "status": "ready"
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(delta_raw).unwrap()));
        let after = store.providers();
        assert_eq!(after.len(), 1);
        assert!(after[0].installed);
        assert!(after[0].can_install && after[0].can_authenticate);
        assert_eq!(after[0].auth_status, "unauthenticated");
    }

    #[test]
    fn providers_extract_auth_expiry_diagnostics_and_clear_message_on_recovery_delta() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "e1",
                        "label": "srv",
                        "platform": {"os": "linux", "arch": "arm64"},
                        "serverVersion": "0.1.25"
                    },
                    "providers": [
                        {
                            "instanceId": "codex",
                            "driver": "codex",
                            "displayName": "Codex",
                            "enabled": true,
                            "installed": true,
                            "status": "error",
                            "message": "OAuth refresh token was revoked. Sign in again.",
                            "setup": { "canAuthenticate": true, "canInstall": true },
                            "auth": {
                                "status": "unauthenticated",
                                "type": "chatgpt",
                                "label": "ChatGPT Plus",
                                "email": "dev@example.com",
                                "canLogout": true
                            },
                            "usageLimits": {
                                "unavailable": {
                                    "message": "HTTP 401 unauthorized"
                                }
                            },
                            "models": []
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(snap_raw).unwrap()));
        let before = store.providers();
        assert_eq!(before.len(), 1);
        assert_eq!(
            before[0].message.as_deref(),
            Some("OAuth refresh token was revoked. Sign in again.")
        );
        assert_eq!(before[0].auth_type.as_deref(), Some("chatgpt"));
        assert_eq!(before[0].auth_label.as_deref(), Some("ChatGPT Plus"));
        assert_eq!(
            before[0].usage_unavailable_message.as_deref(),
            Some("HTTP 401 unauthorized")
        );

        // Recovery delta clears `message` and restores `authenticated`.
        let recovery_raw = RawValue::from_string(
            serde_json::json!({
                "type": "providerStatusDeltas",
                "providers": [
                    {
                        "instanceId": "codex",
                        "driver": "codex",
                        "displayName": "Codex",
                        "enabled": true,
                        "installed": true,
                        "status": "ready",
                        "auth": {
                            "status": "authenticated",
                            "type": "chatgpt",
                            "label": "ChatGPT Plus",
                            "email": "dev@example.com",
                            "canLogout": true
                        },
                        "usageLimits": {
                            "windows": []
                        }
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(recovery_raw).unwrap()));
        let after = store.providers();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].status, "ready");
        assert_eq!(after[0].auth_status, "authenticated");
        assert_eq!(after[0].message, None);
        assert_eq!(after[0].usage_unavailable_message, None);
    }

    #[test]
    fn provider_status_delta_omitting_usage_limits_clears_stale_windows_and_unavailable_diagnostic() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "e1",
                        "label": "srv",
                        "platform": {"os": "linux", "arch": "arm64"},
                        "serverVersion": "0.1.25"
                    },
                    "providers": [
                        {
                            "instanceId": "codex",
                            "driver": "codex",
                            "displayName": "Codex",
                            "enabled": true,
                            "installed": true,
                            "status": "error",
                            "setup": { "canAuthenticate": true, "canInstall": true },
                            "auth": { "status": "unauthenticated", "type": "chatgpt" },
                            "usageLimits": {
                                "windows": [
                                    { "id": "codex-5h", "label": "5-hour", "usedPercent": 42.0 }
                                ],
                                "unavailable": {
                                    "message": "HTTP 401 unauthorized"
                                }
                            },
                            "models": []
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(snap_raw).unwrap()));
        assert_eq!(
            store.providers()[0].usage_unavailable_message.as_deref(),
            Some("HTTP 401 unauthorized")
        );
        assert_eq!(store.quota_accounts().len(), 1);
        assert_eq!(store.quota_accounts()[0].windows.len(), 1);

        // Delta omits `usageLimits` completely while provider stays `unauthenticated` (e.g. clean logout / account switch).
        // Both stale quota windows and stale 401 unavailable diagnostics must be cleared.
        let delta_raw = RawValue::from_string(
            serde_json::json!({
                "type": "providerStatusDeltas",
                "providers": [
                    {
                        "instanceId": "codex",
                        "driver": "codex",
                        "displayName": "Codex",
                        "enabled": true,
                        "installed": true,
                        "status": "warning",
                        "auth": { "status": "unauthenticated", "type": "chatgpt" }
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(delta_raw).unwrap()));
        let after = store.providers();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].auth_status, "unauthenticated");
        assert_eq!(after[0].usage_unavailable_message, None);
        assert!(store.quota_accounts().is_empty());
    }

    #[test]
    fn applies_payload_wrapped_provider_statuses_deltas_and_usage_sources() {
        let mut store = ServerConfigStore::default();
        let snap_raw = RawValue::from_string(
            serde_json::json!({
                "version": 1,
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
                            "instanceId": "codex",
                            "driver": "codex",
                            "displayName": "Codex",
                            "enabled": true,
                            "installed": true,
                            "status": "ready",
                            "models": [{"slug": "gpt-5", "name": "GPT-5"}]
                        },
                        {
                            "instanceId": "antigravity_agy_ultra2",
                            "driver": "antigravity",
                            "displayName": "agy_ultra2",
                            "enabled": false,
                            "installed": false,
                            "status": "disabled",
                            "models": []
                        }
                    ],
                    "usageLimitSources": []
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(snap_raw).unwrap()));
        assert_eq!(store.providers().len(), 2);

        // Real server wire format wraps `providers` under `payload` when an instance is removed.
        let statuses_raw = RawValue::from_string(
            serde_json::json!({
                "version": 1,
                "type": "providerStatuses",
                "payload": {
                    "providers": [
                        {
                            "instanceId": "codex",
                            "driver": "codex",
                            "displayName": "Codex",
                            "enabled": true,
                            "installed": true,
                            "status": "ready",
                            "models": [{"slug": "gpt-5", "name": "GPT-5"}]
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(statuses_raw).unwrap()));
        let providers = store.providers();
        assert_eq!(providers.len(), 1);
        assert_eq!(providers[0].instance_id, "codex");

        // Payload-wrapped providerStatusDeltas preserves models and updates status.
        let delta_raw = RawValue::from_string(
            serde_json::json!({
                "version": 1,
                "type": "providerStatusDeltas",
                "payload": {
                    "providers": [
                        {
                            "instanceId": "codex",
                            "driver": "codex",
                            "displayName": "Codex",
                            "enabled": false,
                            "installed": true,
                            "status": "disabled"
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(delta_raw).unwrap()));
        let after_delta = store.providers();
        assert_eq!(after_delta.len(), 1);
        assert!(!after_delta[0].enabled);
        assert_eq!(after_delta[0].models.len(), 1);

        // Payload-wrapped usageLimitSourcesUpdated populates quota accounts.
        let usage_raw = RawValue::from_string(
            serde_json::json!({
                "version": 1,
                "type": "usageLimitSourcesUpdated",
                "payload": {
                    "sources": [{
                        "label": "CPA",
                        "accounts": [{
                            "id": "acct-1",
                            "driver": "codex",
                            "email": "a@example.com",
                            "usageLimits": {
                                "windows": [{ "label": "5h", "usedPercent": 25.0, "resetsAt": "2026-12-21T10:00:00Z" }]
                            }
                        }]
                    }]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(usage_raw).unwrap()));
        assert_eq!(store.quota_accounts().len(), 1);
        assert_eq!(store.quota_accounts()[0].windows[0].used_percent, 25.0);

        // Falls back to lastKnownLimits, staleAccounts, and HTTP quotaAccounts.
        let fallback_raw = RawValue::from_string(
            serde_json::json!({
                "version": 1,
                "type": "usageLimitSourcesUpdated",
                "payload": {
                    "sources": [
                        {
                            "label": "CPA Primary",
                            "accounts": [{
                                "id": "acct-2",
                                "driver": "codex",
                                "email": "b@example.com",
                                "plan": "ChatGPT Business Subscription",
                                "usageLimits": {
                                    "windows": [],
                                    "unavailable": { "reason": "probeFailed" }
                                },
                                "lastKnownLimits": {
                                    "windows": [{ "label": "5h", "usedPercent": 64.0, "resetsAt": "2026-12-21T11:00:00Z" }]
                                }
                            }]
                        },
                        {
                            "label": "CPA Offline",
                            "error": "timeout",
                            "accounts": [],
                            "staleAccounts": [{
                                "id": "acct-3",
                                "driver": "claudeAgent",
                                "email": "c@example.com",
                                "plan": "Max",
                                "usageLimits": {
                                    "windows": [{ "label": "Weekly", "usedPercent": 41.0 }]
                                }
                            }]
                        },
                        {
                            "label": "HTTP Quota",
                            "kind": "http",
                            "accounts": [],
                            "quotaAccounts": [{
                                "id": "http-1",
                                "label": "Team Pool",
                                "windows": [{ "label": "Daily", "usedPercent": 15.0 }]
                            }]
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(fallback_raw).unwrap()));
        let accounts = store.quota_accounts();
        assert_eq!(accounts.len(), 3);
        assert_eq!(accounts[0].account_id, "acct-2");
        assert_eq!(accounts[0].windows[0].used_percent, 64.0);
        assert_eq!(accounts[1].account_id, "acct-3");
        assert_eq!(accounts[1].windows[0].used_percent, 41.0);
        assert_eq!(accounts[2].account_id, "http-1");
        assert_eq!(accounts[2].windows[0].used_percent, 15.0);
    }

    #[test]
    fn parses_keybindings_from_snapshot_and_live_updates_with_when_context() {
        let mut store = ServerConfigStore::default();
        let snap = RawValue::from_string(
            serde_json::json!({
                "version": 1,
                "type": "snapshot",
                "config": {
                    "environment": {
                        "environmentId": "env-1",
                        "label": "Test",
                        "platform": { "os": "linux", "arch": "x64" },
                        "serverVersion": "1.0.0"
                    },
                    "keybindings": [
                        {
                            "command": "terminal.toggle",
                            "shortcut": {
                                "key": "j",
                                "metaKey": false,
                                "ctrlKey": false,
                                "shiftKey": false,
                                "altKey": false,
                                "modKey": true
                            }
                        },
                        {
                            "command": "terminal.split",
                            "shortcut": {
                                "key": "d",
                                "metaKey": false,
                                "ctrlKey": false,
                                "shiftKey": false,
                                "altKey": false,
                                "modKey": true
                            },
                            "whenAst": { "type": "identifier", "name": "terminalFocus" }
                        },
                        {
                            "command": "diff.toggle",
                            "shortcut": {
                                "key": "d",
                                "metaKey": false,
                                "ctrlKey": false,
                                "shiftKey": false,
                                "altKey": false,
                                "modKey": true
                            },
                            "whenAst": {
                                "type": "not",
                                "node": { "type": "identifier", "name": "terminalFocus" }
                            }
                        },
                        {
                            "command": "terminal.previous",
                            "shortcut": {
                                "key": "[",
                                "metaKey": false,
                                "ctrlKey": true,
                                "shiftKey": false,
                                "altKey": true,
                                "modKey": false
                            },
                            "whenAst": {
                                "type": "and",
                                "left": { "type": "identifier", "name": "isMac" },
                                "right": {
                                    "type": "not",
                                    "node": { "type": "identifier", "name": "isMac" }
                                }
                            }
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(snap).unwrap()));
        let rules = store.keybindings();
        assert_eq!(rules.len(), 4);
        assert_eq!(rules[0].command, "terminal.toggle");
        assert!(rules[0].mod_key && rules[0].matches_menu_context);
        assert_eq!(rules[1].command, "terminal.split");
        assert!(!rules[1].matches_menu_context);
        assert_eq!(rules[2].command, "diff.toggle");
        assert!(rules[2].matches_menu_context);
        assert_eq!(rules[3].command, "terminal.previous");
        assert!(!rules[3].matches_menu_context);

        let update = RawValue::from_string(
            serde_json::json!({
                "version": 1,
                "type": "keybindingsUpdated",
                "payload": {
                    "keybindings": [
                        {
                            "command": "commandPalette.toggle",
                            "shortcut": {
                                "key": "p",
                                "metaKey": false,
                                "ctrlKey": false,
                                "shiftKey": true,
                                "altKey": false,
                                "modKey": true
                            }
                        }
                    ],
                    "issues": []
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store.apply_event(&ServerConfigStreamEvent::from_raw(update).unwrap()));
        let updated = store.keybindings();
        assert_eq!(updated.len(), 1);
        assert_eq!(updated[0].command, "commandPalette.toggle");
        assert_eq!(updated[0].key, "p");
        assert!(updated[0].mod_key && updated[0].shift_key && updated[0].matches_menu_context);
    }
}
