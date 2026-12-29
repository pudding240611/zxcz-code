use std::time::{SystemTime, UNIX_EPOCH};

use zxcz_wire::methods;
use zxcz_wire::typed_rpc::{
    CustomDispatchMessageCommand, FilesystemBrowseInput, FilesystemBrowseResult,
    ForkSourcePointWire, GetThreadFamilyInput, GetThreadFamilyResult, LaunchInitialMessageWire,
    LaunchThreadInputWire, LaunchThreadModelSelectionWire, LaunchThreadResultWire,
    LaunchWorkspaceStrategyWire, ProjectCloneStartInput, ProjectCloneStartResult,
    ProjectCreateCommand, ProjectCreateNewInput, ProjectDeleteCommand, ProjectEntriesResult,
    ProjectListEntriesInput, ProjectReadFileInput, ProjectReadFileResult,
    ProjectSearchContentsInput, ProjectSearchContentsResult, ProjectSearchEntriesInput,
    ProjectUpdateCommand, SearchThreadsInput, SearchThreadsResult,
    SourceControlLookupRepositoryInput, SourceControlRepositoryInfoWire, ThreadForkCommand,
    VcsListRefsInput, VcsListRefsResult, VcsPullInput, VcsRefreshStatusInput,
    VcsStatusLocalWireResult, VcsSwitchRefInput, rpc_methods,
};
use zxcz_wire::{DispatchMode, thread_simple_command, thread_snooze_command, thread_unsnooze_command};

use crate::{CoreError, ZxczClientCore};

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProjectEntry {
    pub path: String,
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProjectFileRead {
    pub contents: String,
    pub byte_length: u64,
    #[uniffi(default = false)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProjectContentMatch {
    pub path: String,
    pub line: u32,
    pub line_content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiFilesystemEntry {
    pub name: String,
    pub full_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiFilesystemBrowseResult {
    pub parent_path: String,
    pub entries: Vec<FfiFilesystemEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiSourceControlRepositoryInfo {
    pub provider: String,
    pub name_with_owner: String,
    pub url: String,
    pub ssh_url: String,
}

impl From<SourceControlRepositoryInfoWire> for FfiSourceControlRepositoryInfo {
    fn from(wire: SourceControlRepositoryInfoWire) -> Self {
        Self {
            provider: wire.provider,
            name_with_owner: wire.name_with_owner,
            url: wire.url,
            ssh_url: wire.ssh_url,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProjectCloneStartResult {
    pub project_id: String,
    pub cwd: String,
    pub remote_url: String,
    pub repository: Option<FfiSourceControlRepositoryInfo>,
}

fn format_utc_iso8601(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiGitRef {
    pub name: String,
    pub current: bool,
    pub is_default: bool,
    pub is_remote: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiVcsSubRepositorySummary {
    pub path: String,
    pub branch: Option<String>,
    pub clean: bool,
    pub dirty_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiVcsStatusLocal {
    pub is_repo: bool,
    pub ref_name: Option<String>,
    pub sub_repos: Vec<FfiVcsSubRepositorySummary>,
    pub sub_repos_truncated: bool,
    pub sub_repo_history_supported: bool,
    pub remote_refs_supported: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiThreadSearchMatch {
    pub thread_id: String,
    pub project_id: String,
    pub title: Option<String>,
    pub snippet: Option<String>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiThreadFamilyMember {
    pub id: String,
    pub title: String,
    pub status: String,
    pub relationship: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum FfiLaunchWorkspaceStrategy {
    Root,
    Worktree {
        base_ref: String,
        branch: Option<String>,
    },
    ExistingWorktree {
        worktree_path: String,
        branch: Option<String>,
    },
}

#[uniffi::export]
impl ZxczClientCore {
    // MARK: - Projects & Filesystem

    pub fn create_project(
        &self,
        environment_id: String,
        title: String,
        workspace_root: String,
        create_if_missing: bool,
    ) -> Result<(), CoreError> {
        let trimmed_title = title.trim();
        let trimmed_root = workspace_root.trim();
        if trimmed_title.is_empty() || trimmed_root.is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "Project title and workspace path are required.".into(),
            });
        }
        let cmd = ProjectCreateCommand {
            command_type: "project.create".into(),
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            project_id: format!("proj:{}", uuid::Uuid::new_v4()),
            title: trimmed_title.to_string(),
            workspace_root: trimmed_root.to_string(),
            create_workspace_root_if_missing: create_if_missing,
        };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_MUTATE, &cmd)?;
        Ok(())
    }

    pub fn create_new_project(
        &self,
        environment_id: String,
        name: String,
    ) -> Result<(), CoreError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "Project name is required.".into(),
            });
        }
        let input = ProjectCreateNewInput {
            name: trimmed.to_string(),
        };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_CREATE_NEW, &input)?;
        Ok(())
    }

    pub fn lookup_source_control_repository(
        &self,
        environment_id: String,
        provider: String,
        repository: String,
    ) -> Result<FfiSourceControlRepositoryInfo, CoreError> {
        let trimmed_provider = provider.trim();
        let trimmed_repo = repository.trim();
        if trimmed_provider.is_empty() || trimmed_repo.is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "Provider and repository are required.".into(),
            });
        }
        let input = SourceControlLookupRepositoryInput {
            provider: trimmed_provider.to_string(),
            repository: trimmed_repo.to_string(),
        };
        let res: SourceControlRepositoryInfoWire = self.call_typed_rpc(
            &environment_id,
            rpc_methods::SOURCE_CONTROL_LOOKUP_REPOSITORY,
            &input,
        )?;
        Ok(res.into())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_project_clone(
        &self,
        environment_id: String,
        title: String,
        destination_path: String,
        provider: Option<String>,
        repository: Option<String>,
        remote_url: Option<String>,
        protocol: Option<String>,
    ) -> Result<FfiProjectCloneStartResult, CoreError> {
        let trimmed_title = title.trim();
        let trimmed_destination = destination_path.trim();
        let clean_opt = |value: Option<String>| {
            value
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let provider = clean_opt(provider);
        let repository = clean_opt(repository);
        let remote_url = clean_opt(remote_url);
        let protocol = clean_opt(protocol);

        if trimmed_title.is_empty() || trimmed_destination.is_empty() {
            return Err(CoreError::InvalidArgument {
                message: "Project title and destination path are required.".into(),
            });
        }
        if remote_url.is_none() && (provider.is_none() || repository.is_none()) {
            return Err(CoreError::InvalidArgument {
                message: "Either a Git URL or a source control repository is required.".into(),
            });
        }

        let input = ProjectCloneStartInput {
            project_id: format!("proj:{}", uuid::Uuid::new_v4()),
            title: trimmed_title.to_string(),
            created_at: format_utc_iso8601(SystemTime::now()),
            provider,
            repository,
            remote_url,
            destination_path: trimmed_destination.to_string(),
            protocol,
        };
        let res: ProjectCloneStartResult =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECT_CLONE_START, &input)?;
        Ok(FfiProjectCloneStartResult {
            project_id: res.project_id,
            cwd: res.cwd,
            remote_url: res.remote_url,
            repository: res.repository.map(Into::into),
        })
    }

    pub fn update_project(
        &self,
        environment_id: String,
        project_id: String,
        title: Option<String>,
        pinned: Option<bool>,
        archived: Option<bool>,
    ) -> Result<(), CoreError> {
        let cmd = ProjectUpdateCommand {
            command_type: "project.update".into(),
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            project_id,
            title: title.map(|t| t.trim().to_string()),
            pinned,
            archived,
        };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_MUTATE, &cmd)?;
        Ok(())
    }

    pub fn delete_project(
        &self,
        environment_id: String,
        project_id: String,
        force: bool,
        expected_thread_ids: Option<Vec<String>>,
        snapshot_sequence: Option<u64>,
    ) -> Result<(), CoreError> {
        let cmd = ProjectDeleteCommand {
            command_type: "project.delete".into(),
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            project_id,
            force,
            expected_thread_ids,
            snapshot_sequence,
        };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_MUTATE, &cmd)?;
        Ok(())
    }

    pub fn search_project_entries(
        &self,
        environment_id: String,
        cwd: String,
        query: String,
        limit: u32,
    ) -> Result<Vec<String>, CoreError> {
        let input = ProjectSearchEntriesInput { cwd, query, limit };
        let res: ProjectEntriesResult =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_SEARCH_ENTRIES, &input)?;
        Ok(res.entries.into_iter().map(|e| e.path).collect())
    }

    pub fn list_project_entries(
        &self,
        environment_id: String,
        cwd: String,
        directory_path: String,
    ) -> Result<Vec<FfiProjectEntry>, CoreError> {
        let input = ProjectListEntriesInput {
            cwd,
            directory_path,
        };
        let res: ProjectEntriesResult =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_LIST_ENTRIES, &input)?;
        Ok(res
            .entries
            .into_iter()
            .filter(|e| !e.path.is_empty())
            .map(|e| FfiProjectEntry {
                path: e.path,
                kind: if e.kind.is_empty() {
                    "file".into()
                } else {
                    e.kind
                },
            })
            .collect())
    }

    pub fn read_project_file(
        &self,
        environment_id: String,
        cwd: String,
        relative_path: String,
    ) -> Result<FfiProjectFileRead, CoreError> {
        let input = ProjectReadFileInput { cwd, relative_path };
        let res: ProjectReadFileResult =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_READ_FILE, &input)?;
        let byte_length = res.byte_length.unwrap_or(res.contents.len() as u64);
        Ok(FfiProjectFileRead {
            contents: res.contents,
            byte_length,
            truncated: res.truncated,
        })
    }

    pub fn search_project_contents(
        &self,
        environment_id: String,
        cwd: String,
        query: String,
        limit: u32,
        case_sensitive: bool,
        whole_word: bool,
        use_regex: bool,
    ) -> Result<Vec<FfiProjectContentMatch>, CoreError> {
        let input = ProjectSearchContentsInput {
            cwd,
            query,
            limit,
            case_sensitive,
            whole_word,
            use_regex,
        };
        let res: ProjectSearchContentsResult =
            self.call_typed_rpc(&environment_id, rpc_methods::PROJECTS_SEARCH_CONTENTS, &input)?;
        let items = if res.matches.is_empty() {
            res.results
        } else {
            res.matches
        };
        Ok(items
            .into_iter()
            .filter(|m| !m.path.is_empty())
            .map(|m| FfiProjectContentMatch {
                path: m.path,
                line: if m.line == 0 { 1 } else { m.line },
                line_content: m.line_content,
            })
            .collect())
    }

    pub fn browse_filesystem(
        &self,
        environment_id: String,
        partial_path: String,
    ) -> Result<FfiFilesystemBrowseResult, CoreError> {
        let input = FilesystemBrowseInput { partial_path };
        let res: FilesystemBrowseResult =
            self.call_typed_rpc(&environment_id, rpc_methods::FILESYSTEM_BROWSE, &input)?;
        Ok(FfiFilesystemBrowseResult {
            parent_path: res.parent_path,
            entries: res
                .entries
                .into_iter()
                .map(|e| FfiFilesystemEntry {
                    name: e.name,
                    full_path: e.full_path,
                })
                .collect(),
        })
    }

    // MARK: - VCS

    pub fn list_git_refs(
        &self,
        environment_id: String,
        cwd: String,
        ref_kind: Option<String>,
    ) -> Result<Vec<FfiGitRef>, CoreError> {
        let input = VcsListRefsInput { cwd, ref_kind };
        let res: VcsListRefsResult =
            self.call_typed_rpc(&environment_id, rpc_methods::VCS_LIST_REFS, &input)?;
        Ok(res
            .refs
            .into_iter()
            .map(|r| FfiGitRef {
                name: r.name,
                current: r.current,
                is_default: r.is_default,
                is_remote: r.is_remote,
            })
            .collect())
    }

    pub fn switch_git_ref(
        &self,
        environment_id: String,
        cwd: String,
        ref_name: String,
    ) -> Result<(), CoreError> {
        let input = VcsSwitchRefInput { cwd, ref_name };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, rpc_methods::VCS_SWITCH_REF, &input)?;
        Ok(())
    }

    pub fn pull_git(&self, environment_id: String, cwd: String) -> Result<(), CoreError> {
        let input = VcsPullInput { cwd };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, rpc_methods::VCS_PULL, &input)?;
        Ok(())
    }

    pub fn refresh_vcs_status_local(
        &self,
        environment_id: String,
        cwd: String,
    ) -> Result<FfiVcsStatusLocal, CoreError> {
        let input = VcsRefreshStatusInput {
            cwd,
            local_only: Some(true),
        };
        let res: VcsStatusLocalWireResult =
            self.call_typed_rpc(&environment_id, rpc_methods::VCS_REFRESH_STATUS, &input)?;
        Ok(FfiVcsStatusLocal {
            is_repo: res.is_repo,
            ref_name: res.ref_name,
            sub_repos: res
                .sub_repos
                .into_iter()
                .filter(|item| !item.path.trim().is_empty())
                .map(|item| FfiVcsSubRepositorySummary {
                    path: item.path,
                    branch: item.branch,
                    clean: item.clean,
                    dirty_count: item.dirty_count,
                })
                .collect(),
            sub_repos_truncated: res.sub_repos_truncated,
            sub_repo_history_supported: res.sub_repo_history_supported,
            remote_refs_supported: res.remote_refs_supported,
        })
    }

    // MARK: - Orchestration

    pub fn search_threads(
        &self,
        environment_id: String,
        query: String,
        limit: u32,
    ) -> Result<Vec<FfiThreadSearchMatch>, CoreError> {
        let input = SearchThreadsInput { query, limit };
        let res: SearchThreadsResult =
            self.call_typed_rpc(&environment_id, methods::SEARCH_THREADS, &input)?;
        let titles: std::collections::HashMap<String, String> = res
            .threads
            .into_iter()
            .filter(|t| !t.id.is_empty() && !t.title.is_empty())
            .map(|t| (t.id, t.title))
            .collect();
        Ok(res
            .matches
            .into_iter()
            .map(|m| {
                let title = titles.get(&m.thread_id).cloned();
                FfiThreadSearchMatch {
                    thread_id: m.thread_id,
                    project_id: m.project_id,
                    title,
                    snippet: m.snippet,
                    source: m.source,
                }
            })
            .collect())
    }

    pub fn get_thread_family(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<Vec<FfiThreadFamilyMember>, CoreError> {
        let input = GetThreadFamilyInput { thread_id };
        let res: GetThreadFamilyResult =
            self.call_typed_rpc(&environment_id, methods::GET_THREAD_FAMILY, &input)?;
        let raw = if !res.threads.is_empty() {
            res.threads
        } else if !res.members.is_empty() {
            res.members
        } else {
            res.family
        };
        Ok(raw
            .into_iter()
            .filter(|m| !m.id.is_empty())
            .map(|m| FfiThreadFamilyMember {
                id: m.id,
                title: if m.title.is_empty() {
                    "Thread".into()
                } else {
                    m.title
                },
                status: if m.status.is_empty() {
                    "idle".into()
                } else {
                    m.status
                },
                relationship: m
                    .lineage
                    .and_then(|l| l.relationship_to_parent)
                    .or(m.relationship),
                model: m.model_selection.and_then(|ms| ms.model),
            })
            .collect())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn launch_thread_with_strategy(
        &self,
        environment_id: String,
        project_id: String,
        title: String,
        provider_instance_id: String,
        driver: String,
        model: String,
        runtime_mode: String,
        interaction_mode: String,
        strategy: FfiLaunchWorkspaceStrategy,
        initial_message: Option<String>,
    ) -> Result<Option<String>, CoreError> {
        let workspace_strategy = match strategy {
            FfiLaunchWorkspaceStrategy::Root => LaunchWorkspaceStrategyWire::Root,
            FfiLaunchWorkspaceStrategy::Worktree { base_ref, branch } => {
                LaunchWorkspaceStrategyWire::Worktree {
                    base_ref,
                    branch: branch.and_then(|b| {
                        let t = b.trim().to_string();
                        (!t.is_empty()).then_some(t)
                    }),
                }
            }
            FfiLaunchWorkspaceStrategy::ExistingWorktree {
                worktree_path,
                branch,
            } => LaunchWorkspaceStrategyWire::ExistingWorktree {
                worktree_path,
                branch: branch.and_then(|b| {
                    let t = b.trim().to_string();
                    (!t.is_empty()).then_some(t)
                }),
            },
        };
        let initial = initial_message.and_then(|msg| {
            let trimmed = msg.trim().to_string();
            (!trimmed.is_empty()).then(|| LaunchInitialMessageWire {
                message_id: format!("msg:{}", uuid::Uuid::new_v4()),
                text: trimmed,
                attachments: Vec::new(),
            })
        });
        let generate_title = title == "New thread";
        let effective_title = if generate_title {
            initial
                .as_ref()
                .and_then(|m| zxcz_wire::derive_thread_title_seed(&m.text, &[]))
                .unwrap_or(title)
        } else {
            title
        };
        let input = LaunchThreadInputWire {
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            creation_source: "web".into(),
            project_id,
            title: effective_title,
            generate_title,
            model_selection: LaunchThreadModelSelectionWire {
                provider: driver,
                instance_id: provider_instance_id,
                model,
            },
            runtime_mode,
            interaction_mode,
            workspace_strategy,
            initial_message: initial,
        };
        let res: LaunchThreadResultWire =
            self.call_typed_rpc(&environment_id, methods::LAUNCH_THREAD, &input)?;
        Ok(res.thread_id.or_else(|| res.thread.map(|t| t.id)))
    }

    pub fn set_thread_snooze(
        &self,
        environment_id: String,
        thread_id: String,
        snoozed_until_iso: String,
    ) -> Result<(), CoreError> {
        let cmd = thread_snooze_command(&thread_id, &snoozed_until_iso);
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, methods::DISPATCH_COMMAND, &cmd)?;
        Ok(())
    }

    pub fn clear_thread_snooze(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<(), CoreError> {
        let cmd = thread_unsnooze_command(&thread_id);
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, methods::DISPATCH_COMMAND, &cmd)?;
        Ok(())
    }

    pub fn mark_thread_unread(
        &self,
        environment_id: String,
        thread_id: String,
    ) -> Result<(), CoreError> {
        let cmd = thread_simple_command("thread.mark-unread", &thread_id);
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, methods::DISPATCH_COMMAND, &cmd)?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn fork_thread(
        &self,
        environment_id: String,
        source_thread_id: String,
        target_thread_id: String,
        title: String,
        run_id: Option<String>,
        side_chat: bool,
    ) -> Result<(), CoreError> {
        let source_point = match run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(rid) => ForkSourcePointWire::Run {
                run_id: rid.to_string(),
            },
            None => ForkSourcePointWire::LatestStable,
        };
        let cmd = ThreadForkCommand {
            command_type: "thread.fork".into(),
            created_by: "user".into(),
            creation_source: "web".into(),
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            source_thread_id,
            target_thread_id,
            source_point,
            title,
            side_chat: side_chat.then_some(true),
        };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, methods::DISPATCH_COMMAND, &cmd)?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_custom_message(
        &self,
        environment_id: String,
        thread_id: String,
        text: String,
        dispatch_mode: String,
        target_run_id: Option<String>,
        fresh_context: bool,
    ) -> Result<(), CoreError> {
        let mode = match dispatch_mode.as_str() {
            "queue_after_active" => DispatchMode::QueueAfterActive,
            "steer_active" => {
                let run_id = target_run_id.ok_or_else(|| CoreError::InvalidArgument {
                    message: "steer_active requires target_run_id".into(),
                })?;
                DispatchMode::SteerActive {
                    target_run_id: run_id,
                }
            }
            _ => DispatchMode::StartImmediately,
        };
        let title_seed = zxcz_wire::derive_thread_title_seed(&text, &[]);
        let cmd = CustomDispatchMessageCommand {
            command_type: "message.dispatch".into(),
            created_by: "user".into(),
            creation_source: "web".into(),
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            thread_id,
            message_id: format!("msg:{}", uuid::Uuid::new_v4()),
            text,
            attachments: Vec::new(),
            dispatch_mode: mode,
            fresh_context: fresh_context.then_some(true),
            title_seed,
        };
        let _: serde_json::Value =
            self.call_typed_rpc(&environment_id, methods::DISPATCH_COMMAND, &cmd)?;
        Ok(())
    }
}
