use serde_json::Value;
use zxcz_wire::methods;
use zxcz_wire::typed_rpc_b::{
    IssueDetailInput, IssueDetailResult, IssuesListInput, IssuesListResult,
    ListAcpRegistryProvidersInput, ListAcpRegistryProvidersResult, PreparePullRequestThreadInput,
    PreparePullRequestThreadResult, ProviderAuthCancelInput, ProviderAuthCompleteInput,
    ProviderAuthRemoveMethodInput, ProviderAuthRespondInput, ProviderAuthStartInput,
    ProviderInstallCancelInput, ProviderInstanceIdInput, PullRequestChecksResult,
    PullRequestDetailResult, PullRequestRefInput, PullRequestsListInput, PullRequestsListResult,
    RefreshProvidersInput, ServerUpdateSettingsMutationInput, UsageSummaryInput,
    UsageSummaryResult, rpc_methods_b,
};

use crate::{CoreError, ZxczClientCore};

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPullRequestSummary {
    pub project_id: String,
    pub host: String,
    pub number: u32,
    pub title: String,
    pub url: String,
    pub state: String,
    pub is_draft: bool,
    pub head_branch: String,
    pub base_branch: String,
    pub author: Option<String>,
    pub additions: u32,
    pub deletions: u32,
    pub checks_state: Option<String>,
    pub repo_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPullRequestsListResult {
    pub items: Vec<FfiPullRequestSummary>,
    pub first_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPullRequestCheck {
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPreparedPullRequestThread {
    pub is_on_pull_request_head: bool,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiIssueSummary {
    pub project_id: String,
    pub host: String,
    pub key: String,
    pub display_key: String,
    pub title: String,
    pub url: String,
    pub state: String,
    pub scope: String,
    pub tracker: String,
    pub author: Option<String>,
    pub comment_count: u32,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiIssuesListResult {
    pub items: Vec<FfiIssueSummary>,
    pub first_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FfiUsageBucket {
    pub day: String,
    pub provider: String,
    pub model: String,
    pub cost_usd: f64,
    pub cache_savings_usd: f64,
    pub sessions: i64,
    pub uncached_input_tokens: i64,
    pub cached_input_tokens: i64,
    pub cache_creation_tokens: i64,
    pub output_tokens: i64,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FfiUsageSummaryResult {
    pub buckets: Vec<FfiUsageBucket>,
    pub distinct_sessions: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProviderSlashCommandItem {
    pub name: String,
    pub description: String,
    pub is_skill: bool,
    pub provider_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiServerConfigOverview {
    pub time_zone: Option<String>,
    pub commands_and_skills: Vec<FfiProviderSlashCommandItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiAcpRegistryProvider {
    pub provider_id: String,
    pub display_name: String,
    pub enabled: bool,
    pub status: String,
}

#[uniffi::export]
impl ZxczClientCore {
    // MARK: - Pull Requests & Issues

    pub fn list_pull_requests(
        &self,
        environment_id: String,
        state: String,
        query: Option<String>,
        limit: u32,
    ) -> Result<FfiPullRequestsListResult, CoreError> {
        let input = PullRequestsListInput {
            state,
            limit,
            query: query.and_then(|q| {
                let t = q.trim().to_string();
                (!t.is_empty()).then_some(t)
            }),
        };
        let res: PullRequestsListResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PULL_REQUESTS_LIST,
            &input,
        )?;
        let raw_entries = if !res.entries.is_empty() {
            res.entries
        } else if !res.pull_requests.is_empty() {
            res.pull_requests
        } else {
            res.items
        };
        let items = raw_entries
            .into_iter()
            .filter_map(|entry| {
                let summary = entry.get("summary").unwrap_or(&entry);
                let number = summary.get("number")?.as_u64()? as u32;
                let title = summary.get("title")?.as_str()?.to_string();
                let url = summary.get("url")?.as_str()?.to_string();
                let repo_label = if let Some(s) = entry.get("repository").and_then(Value::as_str)
                    && !s.is_empty()
                {
                    s.to_string()
                } else if let Some(repo) = entry.get("repository").and_then(Value::as_object)
                    && let (Some(owner), Some(name)) = (
                        repo.get("owner").and_then(Value::as_str),
                        repo.get("name").and_then(Value::as_str),
                    )
                {
                    format!("{owner}/{name}")
                } else {
                    entry
                        .get("projectTitle")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string()
                };
                let author = summary.get("author").and_then(|a| {
                    a.get("login")
                        .or_else(|| a.get("name"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                });
                Some(FfiPullRequestSummary {
                    project_id: entry
                        .get("projectId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    host: entry
                        .get("host")
                        .and_then(Value::as_str)
                        .unwrap_or("github.com")
                        .to_string(),
                    number,
                    title,
                    url,
                    state: summary
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or("open")
                        .to_string(),
                    is_draft: summary
                        .get("isDraft")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    head_branch: summary
                        .get("headBranch")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    base_branch: summary
                        .get("baseBranch")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    author,
                    additions: summary
                        .get("additions")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u32,
                    deletions: summary
                        .get("deletions")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u32,
                    checks_state: summary
                        .get("checksState")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    repo_label,
                })
            })
            .collect();
        let first_error = res.errors.into_iter().find_map(|e| e.message);
        Ok(FfiPullRequestsListResult { items, first_error })
    }

    pub fn get_pull_request_detail(
        &self,
        environment_id: String,
        project_id: String,
        host: String,
        repository: String,
        number: u32,
    ) -> Result<Option<String>, CoreError> {
        let input = PullRequestRefInput {
            project_id,
            host,
            repository,
            number,
        };
        let res: PullRequestDetailResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PULL_REQUESTS_DETAIL,
            &input,
        )?;
        Ok(res.body.or_else(|| {
            res.pull_request
                .and_then(|pr| pr.get("body").and_then(Value::as_str).map(ToString::to_string))
        }))
    }

    pub fn get_pull_request_checks(
        &self,
        environment_id: String,
        project_id: String,
        host: String,
        repository: String,
        number: u32,
    ) -> Result<Vec<FfiPullRequestCheck>, CoreError> {
        let input = PullRequestRefInput {
            project_id,
            host,
            repository,
            number,
        };
        let res: PullRequestChecksResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PULL_REQUESTS_CHECKS,
            &input,
        )?;
        let raw = if res.checks.is_empty() {
            res.runs
        } else {
            res.checks
        };
        Ok(raw
            .into_iter()
            .filter(|c| !c.name.is_empty())
            .map(|c| FfiPullRequestCheck {
                name: c.name,
                status: if c.status.is_empty() {
                    "pending".into()
                } else {
                    c.status
                },
                conclusion: c.conclusion,
            })
            .collect())
    }

    pub fn prepare_pull_request_thread(
        &self,
        environment_id: String,
        cwd: String,
        reference: String,
        mode: String,
    ) -> Result<FfiPreparedPullRequestThread, CoreError> {
        let input = PreparePullRequestThreadInput {
            cwd,
            reference,
            mode,
        };
        let res: PreparePullRequestThreadResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::GIT_PREPARE_PR_THREAD,
            &input,
        )?;
        Ok(FfiPreparedPullRequestThread {
            is_on_pull_request_head: res.is_on_pull_request_head.unwrap_or(true),
            worktree_path: res.worktree_path,
            branch: res.branch,
        })
    }

    pub fn list_issues(
        &self,
        environment_id: String,
        state: String,
        query: Option<String>,
        limit: u32,
    ) -> Result<FfiIssuesListResult, CoreError> {
        let input = IssuesListInput {
            state,
            limit,
            query: query.and_then(|q| {
                let t = q.trim().to_string();
                (!t.is_empty()).then_some(t)
            }),
        };
        let res: IssuesListResult =
            self.call_typed_rpc(&environment_id, rpc_methods_b::ISSUES_LIST, &input)?;
        let raw_entries = if !res.entries.is_empty() {
            res.entries
        } else if !res.issues.is_empty() {
            res.issues
        } else {
            res.items
        };
        let items = raw_entries
            .into_iter()
            .filter_map(|entry| {
                let summary = entry.get("summary").unwrap_or(&entry);
                let display_key = summary.get("displayKey")?.as_str()?.to_string();
                let title = summary.get("title")?.as_str()?.to_string();
                let url = summary.get("url")?.as_str()?.to_string();
                let author = summary.get("author").and_then(|a| {
                    a.get("login")
                        .or_else(|| a.get("name"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                });
                let labels = summary
                    .get("labels")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|l| l.get("name").and_then(Value::as_str).map(ToString::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                Some(FfiIssueSummary {
                    project_id: entry
                        .get("projectId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    host: summary
                        .get("host")
                        .and_then(Value::as_str)
                        .unwrap_or("github.com")
                        .to_string(),
                    key: summary
                        .get("key")
                        .and_then(Value::as_str)
                        .unwrap_or(&display_key)
                        .to_string(),
                    display_key,
                    title,
                    url,
                    state: summary
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or("open")
                        .to_string(),
                    scope: summary
                        .get("scope")
                        .and_then(Value::as_str)
                        .or_else(|| entry.get("projectTitle").and_then(Value::as_str))
                        .unwrap_or_default()
                        .to_string(),
                    tracker: summary
                        .get("tracker")
                        .and_then(Value::as_str)
                        .unwrap_or("github")
                        .to_string(),
                    author,
                    comment_count: summary
                        .get("commentCount")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u32,
                    labels,
                })
            })
            .collect();
        let first_error = res.errors.into_iter().find_map(|e| e.message);
        Ok(FfiIssuesListResult { items, first_error })
    }

    pub fn get_issue_detail(
        &self,
        environment_id: String,
        tracker: String,
        host: String,
        scope: String,
        key: String,
        project_id: Option<String>,
    ) -> Result<Option<String>, CoreError> {
        let input = IssueDetailInput {
            tracker,
            host,
            scope,
            key,
            project_id: project_id.filter(|s| !s.is_empty()),
        };
        let res: IssueDetailResult =
            self.call_typed_rpc(&environment_id, rpc_methods_b::ISSUES_DETAIL, &input)?;
        Ok(res.body.or_else(|| {
            res.issue
                .and_then(|iss| iss.get("body").and_then(Value::as_str).map(ToString::to_string))
        }))
    }

    // MARK: - Usage & Server

    pub fn get_usage_summary(
        &self,
        environment_id: String,
        since_day: String,
        until_day: String,
        time_zone: String,
        await_refresh: bool,
        provisional: bool,
    ) -> Result<FfiUsageSummaryResult, CoreError> {
        let input = UsageSummaryInput {
            since_day,
            until_day,
            time_zone,
            await_refresh,
            provisional,
        };
        let res: UsageSummaryResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::SERVER_GET_USAGE_SUMMARY,
            &input,
        )?;
        let distinct_sessions: i64 = res
            .sources
            .iter()
            .map(|s| s.distinct_sessions.or(s.sessions).unwrap_or(0))
            .sum();
        let buckets = res
            .buckets
            .into_iter()
            .map(|b| FfiUsageBucket {
                day: b.day,
                provider: if b.provider.is_empty() {
                    "unknown".into()
                } else {
                    b.provider
                },
                model: if b.model.is_empty() {
                    "unknown".into()
                } else {
                    b.model
                },
                cost_usd: b.cost_usd,
                cache_savings_usd: b.cache_savings_usd,
                sessions: b.sessions,
                uncached_input_tokens: b.totals.uncached_input_tokens,
                cached_input_tokens: b.totals.cached_input_tokens,
                cache_creation_tokens: b.totals.cache_creation_tokens,
                output_tokens: b.totals.output_tokens,
            })
            .collect();
        Ok(FfiUsageSummaryResult {
            buckets,
            distinct_sessions,
        })
    }

    pub fn get_server_config_overview(
        &self,
        environment_id: String,
    ) -> Result<FfiServerConfigOverview, CoreError> {
        let empty = serde_json::json!({});
        let res: Value = self.call_typed_rpc(&environment_id, methods::SERVER_GET_CONFIG, &empty)?;
        let time_zone = res
            .get("environment")
            .and_then(|e| e.get("timeZone"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let mut commands_and_skills = Vec::new();
        let mut seen = std::collections::HashSet::new();
        if let Some(providers) = res.get("providers").and_then(Value::as_array) {
            for p in providers {
                let p_name = p
                    .get("displayName")
                    .or_else(|| p.get("provider"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                if let Some(cmds) = p.get("slashCommands").and_then(Value::as_array) {
                    for c in cmds {
                        let Some(raw_name) = c.get("name").and_then(Value::as_str) else {
                            continue;
                        };
                        let name = raw_name.trim_matches(|ch| ch == '/' || ch == ' ');
                        if name.is_empty() || !seen.insert(format!("cmd:{}", name.to_lowercase())) {
                            continue;
                        }
                        let desc = c
                            .get("description")
                            .and_then(Value::as_str)
                            .or_else(|| {
                                c.get("input")
                                    .and_then(|i| i.get("hint"))
                                    .and_then(Value::as_str)
                            })
                            .unwrap_or("Run provider command")
                            .to_string();
                        commands_and_skills.push(FfiProviderSlashCommandItem {
                            name: name.to_string(),
                            description: desc,
                            is_skill: false,
                            provider_name: p_name.clone(),
                        });
                    }
                }
                if let Some(skills) = p.get("skills").and_then(Value::as_array) {
                    for s in skills {
                        let Some(raw_name) = s.get("name").and_then(Value::as_str) else {
                            continue;
                        };
                        let name = raw_name.trim_matches(|ch| ch == '/' || ch == ' ');
                        if name.is_empty() || !seen.insert(format!("skill:{}", name.to_lowercase())) {
                            continue;
                        }
                        let desc = s
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("Use skill")
                            .to_string();
                        commands_and_skills.push(FfiProviderSlashCommandItem {
                            name: name.to_string(),
                            description: desc,
                            is_skill: true,
                            provider_name: p_name.clone(),
                        });
                    }
                }
            }
        }
        Ok(FfiServerConfigOverview {
            time_zone,
            commands_and_skills,
        })
    }

    pub fn refresh_providers_with_options(
        &self,
        environment_id: String,
        limits_only: bool,
    ) -> Result<(), CoreError> {
        let input = RefreshProvidersInput {
            limits_only: limits_only.then_some(true),
        };
        let _: Value =
            self.call_typed_rpc(&environment_id, methods::SERVER_REFRESH_PROVIDERS, &input)?;
        Ok(())
    }

    pub fn run_storage_cleanup(&self, environment_id: String) -> Result<(), CoreError> {
        let empty = serde_json::json!({});
        let _: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::SERVER_RUN_STORAGE_CLEANUP,
            &empty,
        )?;
        Ok(())
    }

    pub fn list_acp_registry_providers(
        &self,
        environment_id: String,
        instance_id: String,
        project_id: String,
    ) -> Result<Vec<FfiAcpRegistryProvider>, CoreError> {
        let input = ListAcpRegistryProvidersInput {
            instance_id,
            project_id,
        };
        let res: ListAcpRegistryProvidersResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::SERVER_LIST_ACP_REGISTRY_PROVIDERS,
            &input,
        )?;
        Ok(res
            .providers
            .into_iter()
            .filter_map(|dict| {
                let provider_id = dict
                    .get("providerId")
                    .or_else(|| dict.get("id"))
                    .and_then(Value::as_str)?
                    .to_string();
                let current = dict.get("current").filter(|v| !v.is_null());
                let required = dict.get("required").and_then(Value::as_bool).unwrap_or(false);
                let enabled = current.is_some();
                let status = current
                    .and_then(|c| c.get("apiType").and_then(Value::as_str))
                    .map(ToString::to_string)
                    .unwrap_or_else(|| {
                        if required {
                            "required · unconfigured".into()
                        } else {
                            "unconfigured".into()
                        }
                    });
                let display_name = dict
                    .get("displayName")
                    .or_else(|| dict.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or(&provider_id)
                    .to_string();
                Some(FfiAcpRegistryProvider {
                    provider_id,
                    display_name,
                    enabled,
                    status,
                })
            })
            .collect())
    }

    pub fn mutate_provider_instance_settings(
        &self,
        environment_id: String,
        mutation_json: String,
    ) -> Result<(), CoreError> {
        let mutation: Value =
            serde_json::from_str(&mutation_json).map_err(|e| CoreError::InvalidArgument {
                message: format!("invalid provider instance mutation JSON: {e}"),
            })?;
        let input = ServerUpdateSettingsMutationInput {
            patch: serde_json::json!({}),
            provider_instance_mutation: mutation,
        };
        let _: Value =
            self.call_typed_rpc(&environment_id, methods::SERVER_UPDATE_SETTINGS, &input)?;
        Ok(())
    }

    // MARK: - Provider Install & Auth

    pub fn provider_install_start(
        &self,
        environment_id: String,
        instance_id: String,
    ) -> Result<String, CoreError> {
        let input = ProviderInstanceIdInput { instance_id };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_INSTALL_START,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_install_cancel(
        &self,
        environment_id: String,
        instance_id: String,
        operation_id: String,
    ) -> Result<String, CoreError> {
        let input = ProviderInstallCancelInput {
            instance_id,
            operation_id,
        };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_INSTALL_CANCEL,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_install_remove(
        &self,
        environment_id: String,
        instance_id: String,
    ) -> Result<String, CoreError> {
        let input = ProviderInstanceIdInput { instance_id };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_INSTALL_REMOVE,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_auth_start(
        &self,
        environment_id: String,
        instance_id: String,
        method_id: Option<String>,
    ) -> Result<String, CoreError> {
        let input = ProviderAuthStartInput {
            instance_id,
            callback_mode: "client".into(),
            method_id: method_id.filter(|s| !s.is_empty()),
        };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_AUTH_START,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_auth_respond(
        &self,
        environment_id: String,
        instance_id: String,
        flow_id: String,
        interaction_id: String,
        response_json: String,
    ) -> Result<String, CoreError> {
        let response: Value =
            serde_json::from_str(&response_json).map_err(|e| CoreError::InvalidArgument {
                message: format!("invalid auth response JSON: {e}"),
            })?;
        let input = ProviderAuthRespondInput {
            instance_id,
            flow_id,
            interaction_id,
            response,
        };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_AUTH_RESPOND,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_auth_complete(
        &self,
        environment_id: String,
        instance_id: String,
        flow_id: String,
        callback_url: String,
    ) -> Result<String, CoreError> {
        let input = ProviderAuthCompleteInput {
            instance_id,
            flow_id,
            callback_url,
        };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_AUTH_COMPLETE,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_auth_cancel(
        &self,
        environment_id: String,
        instance_id: String,
        flow_id: String,
    ) -> Result<String, CoreError> {
        let input = ProviderAuthCancelInput {
            instance_id,
            flow_id,
        };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_AUTH_CANCEL,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_auth_logout(
        &self,
        environment_id: String,
        instance_id: String,
    ) -> Result<String, CoreError> {
        let input = ProviderInstanceIdInput { instance_id };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_AUTH_LOGOUT,
            &input,
        )?;
        Ok(res.to_string())
    }

    pub fn provider_auth_remove_method(
        &self,
        environment_id: String,
        instance_id: String,
        method_id: String,
    ) -> Result<String, CoreError> {
        let input = ProviderAuthRemoveMethodInput {
            instance_id,
            method_id,
        };
        let res: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_b::PROVIDER_AUTH_REMOVE_METHOD,
            &input,
        )?;
        Ok(res.to_string())
    }
}
