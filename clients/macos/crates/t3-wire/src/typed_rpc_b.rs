use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod rpc_methods_b {
    pub const PULL_REQUESTS_LIST: &str = "pullRequests.list";
    pub const PULL_REQUESTS_DETAIL: &str = "pullRequests.detail";
    pub const PULL_REQUESTS_CHECKS: &str = "pullRequests.checks";
    pub const GIT_PREPARE_PR_THREAD: &str = "git.preparePullRequestThread";
    pub const ISSUES_LIST: &str = "issues.list";
    pub const ISSUES_DETAIL: &str = "issues.detail";
    pub const SERVER_GET_USAGE_SUMMARY: &str = "server.getUsageSummary";
    pub const SERVER_RUN_STORAGE_CLEANUP: &str = "server.runStorageCleanup";
    pub const SERVER_LIST_ACP_REGISTRY_PROVIDERS: &str = "server.listAcpRegistryProviders";
    pub const PROVIDER_INSTALL_START: &str = "provider.install.start";
    pub const PROVIDER_INSTALL_CANCEL: &str = "provider.install.cancel";
    pub const PROVIDER_INSTALL_REMOVE: &str = "provider.install.remove";
    pub const PROVIDER_AUTH_START: &str = "provider.auth.start";
    pub const PROVIDER_AUTH_RESPOND: &str = "provider.auth.respond";
    pub const PROVIDER_AUTH_COMPLETE: &str = "provider.auth.complete";
    pub const PROVIDER_AUTH_CANCEL: &str = "provider.auth.cancel";
    pub const PROVIDER_AUTH_LOGOUT: &str = "provider.auth.logout";
    pub const PROVIDER_AUTH_REMOVE_METHOD: &str = "provider.auth.removeMethod";
}

// MARK: - Pull Requests & Issues

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestsListInput {
    pub state: String,
    pub limit: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestRefInput {
    pub project_id: String,
    pub host: String,
    pub repository: String,
    pub number: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparePullRequestThreadInput {
    pub cwd: String,
    pub reference: String,
    pub mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparePullRequestThreadResult {
    #[serde(default)]
    pub is_on_pull_request_head: Option<bool>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuesListInput {
    pub state: String,
    pub limit: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetailInput {
    pub tracker: String,
    pub host: String,
    pub scope: String,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcErrorItemWire {
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestsListResult {
    #[serde(default)]
    pub entries: Vec<Value>,
    #[serde(default)]
    pub pull_requests: Vec<Value>,
    #[serde(default)]
    pub items: Vec<Value>,
    #[serde(default)]
    pub errors: Vec<RpcErrorItemWire>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestDetailResult {
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub pull_request: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheckWire {
    #[serde(default, alias = "context")]
    pub name: String,
    #[serde(default, alias = "state")]
    pub status: String,
    #[serde(default)]
    pub conclusion: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestChecksResult {
    #[serde(default)]
    pub checks: Vec<PullRequestCheckWire>,
    #[serde(default)]
    pub runs: Vec<PullRequestCheckWire>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuesListResult {
    #[serde(default)]
    pub entries: Vec<Value>,
    #[serde(default)]
    pub issues: Vec<Value>,
    #[serde(default)]
    pub items: Vec<Value>,
    #[serde(default)]
    pub errors: Vec<RpcErrorItemWire>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetailResult {
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub issue: Option<Value>,
}

// MARK: - Usage & Server Config / Maintenance

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryInput {
    pub since_day: String,
    pub until_day: String,
    pub time_zone: String,
    pub await_refresh: bool,
    pub provisional: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucketTotalsWire {
    #[serde(default)]
    pub uncached_input_tokens: i64,
    #[serde(default)]
    pub cached_input_tokens: i64,
    #[serde(default)]
    pub cache_creation_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucketWire {
    #[serde(default)]
    pub day: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default)]
    pub cache_savings_usd: f64,
    #[serde(default)]
    pub sessions: i64,
    #[serde(default)]
    pub totals: UsageBucketTotalsWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSourceSummaryWire {
    #[serde(default)]
    pub distinct_sessions: Option<i64>,
    #[serde(default)]
    pub sessions: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResult {
    #[serde(default)]
    pub buckets: Vec<UsageBucketWire>,
    #[serde(default)]
    pub sources: Vec<UsageSourceSummaryWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshProvidersInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAcpRegistryProvidersInput {
    pub instance_id: String,
    pub project_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAcpRegistryProvidersResult {
    #[serde(default)]
    pub providers: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpdateSettingsMutationInput {
    pub patch: Value,
    pub provider_instance_mutation: Value,
}

// MARK: - Provider Install & Auth

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstanceIdInput {
    pub instance_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstallCancelInput {
    pub instance_id: String,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthStartInput {
    pub instance_id: String,
    pub callback_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthRespondInput {
    pub instance_id: String,
    pub flow_id: String,
    pub interaction_id: String,
    pub response: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthCompleteInput {
    pub instance_id: String,
    pub flow_id: String,
    pub callback_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthCancelInput {
    pub instance_id: String,
    pub flow_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthRemoveMethodInput {
    pub instance_id: String,
    pub method_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_and_deserializes_pr_issue_usage_and_provider_payloads() {
        let pr_in = PullRequestsListInput {
            state: "open".into(),
            limit: 50,
            query: Some("macos".into()),
        };
        let v = serde_json::to_value(&pr_in).unwrap();
        assert_eq!(v["state"], "open");
        assert_eq!(v["limit"], 50);
        assert_eq!(v["query"], "macos");

        let prep: PreparePullRequestThreadResult = serde_json::from_value(serde_json::json!({
            "isOnPullRequestHead": true,
            "worktreePath": "/wt/pr-42",
            "branch": "feat/pr-42"
        }))
        .unwrap();
        assert_eq!(prep.is_on_pull_request_head, Some(true));
        assert_eq!(prep.worktree_path.as_deref(), Some("/wt/pr-42"));

        let usage: UsageSummaryResult = serde_json::from_value(serde_json::json!({
            "buckets": [{
                "day": "2026-12-22",
                "provider": "codex",
                "model": "gpt-5",
                "costUsd": 1.25,
                "cacheSavingsUsd": 0.4,
                "sessions": 3,
                "totals": {
                    "uncachedInputTokens": 1000,
                    "cachedInputTokens": 2000,
                    "cacheCreationTokens": 500,
                    "outputTokens": 750
                }
            }],
            "sources": [{ "distinctSessions": 2 }]
        }))
        .unwrap();
        assert_eq!(usage.buckets.len(), 1);
        assert_eq!(usage.buckets[0].totals.cached_input_tokens, 2000);
        assert_eq!(usage.sources[0].distinct_sessions, Some(2));

        let auth_start = ProviderAuthStartInput {
            instance_id: "codex".into(),
            callback_mode: "client".into(),
            method_id: Some("oauth".into()),
        };
        let av = serde_json::to_value(&auth_start).unwrap();
        assert_eq!(av["instanceId"], "codex");
        assert_eq!(av["callbackMode"], "client");
        assert_eq!(av["methodId"], "oauth");
    }
}
