use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod rpc_methods {
    pub const PROJECTS_MUTATE: &str = "projects.mutate";
    pub const PROJECTS_CREATE_NEW: &str = "projects.createNew";
    pub const PROJECTS_SEARCH_ENTRIES: &str = "projects.searchEntries";
    pub const PROJECTS_LIST_ENTRIES: &str = "projects.listEntries";
    pub const PROJECTS_READ_FILE: &str = "projects.readFile";
    pub const PROJECTS_SEARCH_CONTENTS: &str = "projects.searchContents";
    pub const FILESYSTEM_BROWSE: &str = "filesystem.browse";
    pub const SOURCE_CONTROL_LOOKUP_REPOSITORY: &str = "sourceControl.lookupRepository";
    pub const PROJECT_CLONE_START: &str = "projectClone.start";
    pub const VCS_LIST_REFS: &str = "vcs.listRefs";
    pub const VCS_SWITCH_REF: &str = "vcs.switchRef";
    pub const VCS_PULL: &str = "vcs.pull";
    pub const VCS_REFRESH_STATUS: &str = "vcs.refreshStatus";
}

// MARK: - Projects & Filesystem

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCreateCommand {
    #[serde(rename = "type")]
    pub command_type: String,
    pub command_id: String,
    pub project_id: String,
    pub title: String,
    pub workspace_root: String,
    pub create_workspace_root_if_missing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUpdateCommand {
    #[serde(rename = "type")]
    pub command_type: String,
    pub command_id: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDeleteCommand {
    #[serde(rename = "type")]
    pub command_type: String,
    pub command_id: String,
    pub project_id: String,
    pub force: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_thread_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_sequence: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCreateNewInput {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSearchEntriesInput {
    pub cwd: String,
    pub query: String,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectListEntriesInput {
    pub cwd: String,
    pub directory_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEntryWire {
    pub path: String,
    #[serde(default)]
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEntriesResult {
    #[serde(default)]
    pub entries: Vec<ProjectEntryWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReadFileInput {
    pub cwd: String,
    pub relative_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReadFileResult {
    #[serde(default)]
    pub contents: String,
    #[serde(default)]
    pub byte_length: Option<u64>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSearchContentsInput {
    pub cwd: String,
    pub query: String,
    pub limit: u32,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub use_regex: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContentMatchWire {
    #[serde(default, alias = "relativePath")]
    pub path: String,
    #[serde(default, alias = "lineNumber")]
    pub line: u32,
    #[serde(default, alias = "text", alias = "preview", alias = "lineText")]
    pub line_content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSearchContentsResult {
    #[serde(default)]
    pub matches: Vec<ProjectContentMatchWire>,
    #[serde(default)]
    pub results: Vec<ProjectContentMatchWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemBrowseInput {
    pub partial_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemBrowseEntryWire {
    pub name: String,
    pub full_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemBrowseResult {
    #[serde(default)]
    pub parent_path: String,
    #[serde(default)]
    pub entries: Vec<FilesystemBrowseEntryWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlLookupRepositoryInput {
    pub provider: String,
    pub repository: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlRepositoryInfoWire {
    pub provider: String,
    pub name_with_owner: String,
    pub url: String,
    pub ssh_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCloneStartInput {
    pub project_id: String,
    pub title: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    pub destination_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCloneStartResult {
    pub project_id: String,
    pub cwd: String,
    pub remote_url: String,
    #[serde(default)]
    pub repository: Option<SourceControlRepositoryInfoWire>,
}

// MARK: - VCS

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsListRefsInput {
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsRefWire {
    pub name: String,
    #[serde(default)]
    pub current: bool,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub is_remote: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsListRefsResult {
    #[serde(default)]
    pub refs: Vec<VcsRefWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsSwitchRefInput {
    pub cwd: String,
    pub ref_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsPullInput {
    pub cwd: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsRefreshStatusInput {
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsSubRepositorySummaryWire {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub clean: bool,
    #[serde(default)]
    pub dirty_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsStatusLocalWireResult {
    #[serde(default)]
    pub is_repo: bool,
    #[serde(default)]
    pub ref_name: Option<String>,
    #[serde(default)]
    pub sub_repos: Vec<VcsSubRepositorySummaryWire>,
    #[serde(default)]
    pub sub_repos_truncated: bool,
    #[serde(default)]
    pub sub_repo_history_supported: bool,
    #[serde(default)]
    pub remote_refs_supported: Option<bool>,
}

// MARK: - Orchestration (search, family, launch with workspace strategy, fork, custom dispatch)

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchThreadsInput {
    pub query: String,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchMatchWire {
    pub thread_id: String,
    pub project_id: String,
    #[serde(default)]
    pub snippet: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchThreadSummaryWire {
    pub id: String,
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchThreadsResult {
    #[serde(default)]
    pub matches: Vec<ThreadSearchMatchWire>,
    #[serde(default)]
    pub threads: Vec<ThreadSearchThreadSummaryWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetThreadFamilyInput {
    pub thread_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFamilyLineageWire {
    #[serde(default)]
    pub relationship_to_parent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFamilyModelWire {
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFamilyMemberWire {
    #[serde(default, alias = "threadId")]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub lineage: Option<ThreadFamilyLineageWire>,
    #[serde(default)]
    pub relationship: Option<String>,
    #[serde(default)]
    pub model_selection: Option<ThreadFamilyModelWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetThreadFamilyResult {
    #[serde(default)]
    pub threads: Vec<ThreadFamilyMemberWire>,
    #[serde(default)]
    pub members: Vec<ThreadFamilyMemberWire>,
    #[serde(default)]
    pub family: Vec<ThreadFamilyMemberWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LaunchWorkspaceStrategyWire {
    Root,
    Worktree {
        #[serde(rename = "baseRef")]
        base_ref: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
    },
    ExistingWorktree {
        #[serde(rename = "worktreePath")]
        worktree_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchThreadModelSelectionWire {
    pub provider: String,
    pub instance_id: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchInitialMessageWire {
    pub message_id: String,
    pub text: String,
    pub attachments: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchThreadInputWire {
    pub command_id: String,
    pub creation_source: String,
    pub project_id: String,
    pub title: String,
    pub generate_title: bool,
    pub model_selection: LaunchThreadModelSelectionWire,
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub workspace_strategy: LaunchWorkspaceStrategyWire,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_message: Option<LaunchInitialMessageWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchThreadResultWire {
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub thread: Option<ThreadSearchThreadSummaryWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ForkSourcePointWire {
    LatestStable,
    Run {
        #[serde(rename = "runId")]
        run_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadForkCommand {
    #[serde(rename = "type")]
    pub command_type: String,
    pub created_by: String,
    pub creation_source: String,
    pub command_id: String,
    pub source_thread_id: String,
    pub target_thread_id: String,
    pub source_point: ForkSourcePointWire,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_chat: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomDispatchMessageCommand {
    #[serde(rename = "type")]
    pub command_type: String,
    pub created_by: String,
    pub creation_source: String,
    pub command_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub text: String,
    pub attachments: Vec<Value>,
    pub dispatch_mode: crate::DispatchMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fresh_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_seed: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_project_vcs_and_orchestration_commands() {
        let create = ProjectCreateCommand {
            command_type: "project.create".into(),
            command_id: "cmd:1".into(),
            project_id: "proj:1".into(),
            title: "Demo".into(),
            workspace_root: "/repo".into(),
            create_workspace_root_if_missing: true,
        };
        let v = serde_json::to_value(&create).unwrap();
        assert_eq!(v["type"], "project.create");
        assert_eq!(v["createWorkspaceRootIfMissing"], true);

        let wt = LaunchWorkspaceStrategyWire::Worktree {
            base_ref: "main".into(),
            branch: Some("feat/x".into()),
        };
        let wv = serde_json::to_value(&wt).unwrap();
        assert_eq!(wv["type"], "worktree");
        assert_eq!(wv["baseRef"], "main");
        assert_eq!(wv["branch"], "feat/x");

        let existing = LaunchWorkspaceStrategyWire::ExistingWorktree {
            worktree_path: "/wt/1".into(),
            branch: None,
        };
        let ev = serde_json::to_value(&existing).unwrap();
        assert_eq!(ev["type"], "existing_worktree");
        assert_eq!(ev["worktreePath"], "/wt/1");

        let fork = ThreadForkCommand {
            command_type: "thread.fork".into(),
            created_by: "user".into(),
            creation_source: "web".into(),
            command_id: "cmd:2".into(),
            source_thread_id: "t1".into(),
            target_thread_id: "t2".into(),
            source_point: ForkSourcePointWire::Run {
                run_id: "run-5".into(),
            },
            title: "Fork: T1".into(),
            side_chat: Some(true),
        };
        let fv = serde_json::to_value(&fork).unwrap();
        assert_eq!(fv["sourcePoint"]["type"], "run");
        assert_eq!(fv["sourcePoint"]["runId"], "run-5");
        assert_eq!(fv["sideChat"], true);
    }

    #[test]
    fn deserializes_entries_refs_search_and_family_results() {
        let entries: ProjectEntriesResult = serde_json::from_value(serde_json::json!({
            "entries": [{ "path": "src/main.rs", "kind": "file" }]
        }))
        .unwrap();
        assert_eq!(entries.entries.len(), 1);
        assert_eq!(entries.entries[0].path, "src/main.rs");

        let refs: VcsListRefsResult = serde_json::from_value(serde_json::json!({
            "refs": [{ "name": "main", "current": true, "isDefault": true, "isRemote": false }]
        }))
        .unwrap();
        assert!(refs.refs[0].current && refs.refs[0].is_default && !refs.refs[0].is_remote);

        let search: SearchThreadsResult = serde_json::from_value(serde_json::json!({
            "matches": [{ "threadId": "t1", "projectId": "p1", "snippet": "hello", "source": "message" }],
            "threads": [{ "id": "t1", "title": "Intro" }]
        }))
        .unwrap();
        assert_eq!(search.matches[0].thread_id, "t1");
        assert_eq!(search.threads[0].title, "Intro");

        let family: GetThreadFamilyResult = serde_json::from_value(serde_json::json!({
            "threads": [{
                "id": "t2",
                "title": "Forked",
                "status": "idle",
                "lineage": { "relationshipToParent": "fork" },
                "modelSelection": { "model": "gpt-5" }
            }]
        }))
        .unwrap();
        assert_eq!(
            family.threads[0]
                .lineage
                .as_ref()
                .and_then(|l| l.relationship_to_parent.as_deref()),
            Some("fork")
        );
    }

    #[test]
    fn serializes_and_deserializes_project_clone_and_lookup_payloads() {
        let lookup = SourceControlLookupRepositoryInput {
            provider: "github".into(),
            repository: "pudding240611/zxcz-code".into(),
        };
        let lv = serde_json::to_value(&lookup).unwrap();
        assert_eq!(lv["provider"], "github");
        assert_eq!(lv["repository"], "pudding240611/zxcz-code");

        let info: SourceControlRepositoryInfoWire = serde_json::from_value(serde_json::json!({
            "provider": "github",
            "nameWithOwner": "pudding240611/zxcz-code",
            "url": "https://github.com/pudding240611/zxcz-code",
            "sshUrl": "git@github.com:pudding240611/zxcz-code.git"
        }))
        .unwrap();
        assert_eq!(info.name_with_owner, "pudding240611/zxcz-code");
        assert_eq!(info.ssh_url, "git@github.com:pudding240611/zxcz-code.git");

        let start = ProjectCloneStartInput {
            project_id: "proj:1".into(),
            title: "zxcz-code".into(),
            created_at: "2026-12-23T06:00:00.000Z".into(),
            provider: Some("github".into()),
            repository: Some("pudding240611/zxcz-code".into()),
            remote_url: Some("https://github.com/pudding240611/zxcz-code".into()),
            destination_path: "/home/dev/code/zxcz-code".into(),
            protocol: Some("https".into()),
        };
        let sv = serde_json::to_value(&start).unwrap();
        assert_eq!(sv["projectId"], "proj:1");
        assert_eq!(sv["createdAt"], "2026-12-23T06:00:00.000Z");
        assert_eq!(sv["destinationPath"], "/home/dev/code/zxcz-code");
        assert_eq!(sv["remoteUrl"], "https://github.com/pudding240611/zxcz-code");
        assert_eq!(sv["protocol"], "https");

        let res: ProjectCloneStartResult = serde_json::from_value(serde_json::json!({
            "projectId": "proj:1",
            "cwd": "/home/dev/code/zxcz-code",
            "remoteUrl": "https://github.com/pudding240611/zxcz-code",
            "repository": {
                "provider": "github",
                "nameWithOwner": "pudding240611/zxcz-code",
                "url": "https://github.com/pudding240611/zxcz-code",
                "sshUrl": "git@github.com:pudding240611/zxcz-code.git"
            }
        }))
        .unwrap();
        assert_eq!(res.project_id, "proj:1");
        assert_eq!(res.cwd, "/home/dev/code/zxcz-code");
        assert_eq!(
            res.repository.as_ref().map(|r| r.name_with_owner.as_str()),
            Some("pudding240611/zxcz-code")
        );
    }

    #[test]
    fn vcs_refresh_status_decodes_legacy_and_multirepo_payloads() {
        let input = VcsRefreshStatusInput {
            cwd: "/remote/workspace".into(),
            local_only: Some(true),
        };
        let encoded = serde_json::to_value(&input).unwrap();
        assert_eq!(encoded["cwd"], "/remote/workspace");
        assert_eq!(encoded["localOnly"], true);

        let legacy: VcsStatusLocalWireResult = serde_json::from_value(serde_json::json!({
            "isRepo": true,
            "refName": "main"
        }))
        .unwrap();
        assert!(legacy.is_repo);
        assert_eq!(legacy.ref_name.as_deref(), Some("main"));
        assert!(legacy.sub_repos.is_empty());
        assert!(!legacy.sub_repos_truncated);
        assert!(!legacy.sub_repo_history_supported);
        assert_eq!(legacy.remote_refs_supported, None);

        let multi: VcsStatusLocalWireResult = serde_json::from_value(serde_json::json!({
            "isRepo": false,
            "refName": null,
            "subRepos": [
                { "path": "frontend", "branch": "main", "clean": false, "dirtyCount": 2 },
                { "path": "services/api", "branch": null, "clean": true, "dirtyCount": 0 }
            ],
            "subReposTruncated": true,
            "subRepoHistorySupported": true,
            "remoteRefsSupported": true
        }))
        .unwrap();
        assert!(!multi.is_repo);
        assert_eq!(multi.sub_repos.len(), 2);
        assert_eq!(multi.sub_repos[0].path, "frontend");
        assert_eq!(multi.sub_repos[0].branch.as_deref(), Some("main"));
        assert_eq!(multi.sub_repos[0].dirty_count, 2);
        assert_eq!(multi.sub_repos[1].branch, None);
        assert!(multi.sub_repos_truncated);
        assert!(multi.sub_repo_history_supported);
        assert_eq!(multi.remote_refs_supported, Some(true));

        let legacy_runner: VcsStatusLocalWireResult = serde_json::from_value(serde_json::json!({
            "isRepo": false,
            "subRepos": [{ "path": "frontend", "branch": "main", "clean": true, "dirtyCount": 0 }],
            "subRepoHistorySupported": true,
            "remoteRefsSupported": false
        }))
        .unwrap();
        assert_eq!(legacy_runner.remote_refs_supported, Some(false));
    }

    #[test]
    fn project_read_file_result_decodes_truncated_flag_with_default_false() {
        let server_truncated: ProjectReadFileResult = serde_json::from_value(serde_json::json!({
            "relativePath": "src/big.ts",
            "contents": "line1\nline2\n",
            "byteLength": 500000,
            "truncated": true
        }))
        .unwrap();
        assert_eq!(server_truncated.contents, "line1\nline2\n");
        assert_eq!(server_truncated.byte_length, Some(500000));
        assert!(server_truncated.truncated);

        let legacy_omitted: ProjectReadFileResult = serde_json::from_value(serde_json::json!({
            "contents": "hello",
            "byteLength": 5
        }))
        .unwrap();
        assert_eq!(legacy_omitted.contents, "hello");
        assert_eq!(legacy_omitted.byte_length, Some(5));
        assert!(!legacy_omitted.truncated);
    }
}
