use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod rpc_methods_c {
    pub const TERMINAL_WRITE: &str = "terminal.write";
    pub const TERMINAL_CLEAR: &str = "terminal.clear";
    pub const TERMINAL_CLOSE: &str = "terminal.close";
    pub const WORKFLOWS_GET: &str = "workflows.get";
    pub const WORKFLOWS_CANCEL: &str = "workflows.cancel";
    pub const SCHEDULED_TASKS_SET_ENABLED: &str = "scheduledTasks.setEnabled";
    pub const SCHEDULED_TASKS_RUN_NOW: &str = "scheduledTasks.runNow";
    pub const SCHEDULED_TASKS_DELETE: &str = "scheduledTasks.delete";
    pub const SCHEDULED_TASKS_UPSERT: &str = "scheduledTasks.upsert";
    pub const ASSETS_PERSIST_CHAT_ATTACHMENTS: &str = "assets.persistChatAttachments";
    pub const PROFILE_ROAMING_GET: &str = "profileRoaming.get";
    pub const PROFILE_ROAMING_SAVE: &str = "profileRoaming.save";
    pub const PROFILE_ROAMING_CLEAR: &str = "profileRoaming.clear";
    pub const PROFILE_ROAMING_PUSH: &str = "profileRoaming.push";
    pub const PEER_LINKS_LIST: &str = "peerLinks.list";
}

// MARK: - Terminal

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWriteInput {
    pub thread_id: String,
    pub terminal_id: String,
    pub data: String,
    pub expected_pid: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalClearInput {
    pub thread_id: String,
    pub terminal_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCloseInput {
    pub thread_id: String,
    pub terminal_id: String,
    pub delete_history: bool,
}

// MARK: - Workflows & Scheduled Tasks

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunIdInput {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskSetEnabledInput {
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskIdInput {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskUpsertInput {
    pub command_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_existing: Option<bool>,
    pub title: String,
    pub prompt: String,
    pub enabled: bool,
    pub schedule: Value,
    pub project_id: String,
    pub workspace_strategy: Value,
    pub model_selection: Value,
    pub runtime_mode: String,
    pub interaction_mode: String,
}

// MARK: - Chat Attachments

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistChatAttachmentItemWire {
    #[serde(rename = "type")]
    pub attachment_type: String,
    pub name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub data_url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistChatAttachmentsInput {
    pub thread_id: String,
    pub message_id: String,
    pub attachments: Vec<PersistChatAttachmentItemWire>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistChatAttachmentsResult {
    pub attachments: Vec<Value>,
}

// ---------------------------------------------------------------------------
// Turn Item Detail (`orchestration.getTurnItem`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetTurnItemInput {
    pub thread_id: String,
    pub item_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetTurnItemResult {
    pub item: Option<Value>,
}

// ---------------------------------------------------------------------------
// Profile Roaming (`profileRoaming.*`) & Peer Links (`peerLinks.list`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingGetInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingSourceWire {
    pub environment_id: String,
    pub label: String,
    pub revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoamingSkillWire {
    pub slug: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoamingMcpTemplateWire {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub transport: String,
    pub url: String,
    #[serde(default)]
    pub required_env_vars: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingBundleWire {
    pub profile: String,
    pub revision: u64,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub source: Option<ProfileRoamingSourceWire>,
    #[serde(default)]
    pub personal_instructions: String,
    #[serde(default)]
    pub skills: Vec<RoamingSkillWire>,
    #[serde(default)]
    pub mcp_templates: Vec<RoamingMcpTemplateWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingStateResult {
    pub bundle: ProfileRoamingBundleWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingSaveInput {
    pub profile: String,
    pub expected_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personal_instructions: Option<String>,
    pub skills: Vec<RoamingSkillWire>,
    pub mcp_templates: Vec<RoamingMcpTemplateWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingClearInput {
    pub profile: String,
    pub expected_revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingPushInput {
    pub profile: String,
    pub expected_revision: u64,
    pub environment_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_target_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force_overwrite: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRoamingPushResultWire {
    pub ok: bool,
    pub profile: String,
    pub revision: u64,
    #[serde(default)]
    pub target_revision: Option<u64>,
    #[serde(default)]
    pub skill_count: u64,
    #[serde(default)]
    pub mcp_template_count: u64,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLinkSummaryWire {
    pub environment_id: String,
    pub label: String,
    pub access: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerLinksListResult {
    #[serde(default)]
    pub links: Vec<PeerLinkSummaryWire>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_terminal_workflow_task_and_attachment_payloads() {
        let tw = TerminalWriteInput {
            thread_id: "t1".into(),
            terminal_id: "term-1".into(),
            data: "ls\n".into(),
            expected_pid: 4242,
        };
        let v = serde_json::to_value(&tw).unwrap();
        assert_eq!(v["threadId"], "t1");
        assert_eq!(v["terminalId"], "term-1");
        assert_eq!(v["expectedPid"], 4242);

        let tc = TerminalCloseInput {
            thread_id: "t1".into(),
            terminal_id: "term-1".into(),
            delete_history: true,
        };
        let cv = serde_json::to_value(&tc).unwrap();
        assert_eq!(cv["deleteHistory"], true);

        let task_in: ScheduledTaskUpsertInput = serde_json::from_value(serde_json::json!({
            "commandId": "cmd:1",
            "title": "Nightly",
            "prompt": "Run checks",
            "enabled": true,
            "schedule": { "type": "interval", "everyMs": 3600000 },
            "projectId": "p1",
            "workspaceStrategy": { "type": "root" },
            "modelSelection": { "provider": "codex", "instanceId": "codex", "model": "gpt-5" },
            "runtimeMode": "auto",
            "interactionMode": "default"
        }))
        .unwrap();
        assert_eq!(task_in.title, "Nightly");
        assert!(task_in.id.is_none());

        let persist_in: PersistChatAttachmentsInput = serde_json::from_value(serde_json::json!({
            "threadId": "t1",
            "messageId": "msg:1",
            "attachments": [{
                "type": "image",
                "name": "shot.png",
                "mimeType": "image/png",
                "sizeBytes": 3,
                "dataUrl": "data:image/png;base64,AQID"
            }]
        }))
        .unwrap();
        assert_eq!(persist_in.attachments.len(), 1);
        assert_eq!(persist_in.attachments[0].attachment_type, "image");

        let gti = GetTurnItemInput {
            thread_id: "t1".into(),
            item_id: "item-9".into(),
        };
        let gv = serde_json::to_value(&gti).unwrap();
        assert_eq!(gv["threadId"], "t1");
        assert_eq!(gv["itemId"], "item-9");
    }

    #[test]
    fn serializes_and_deserializes_profile_roaming_and_peer_link_payloads() {
        let get_in = ProfileRoamingGetInput {
            profile: Some("work".into()),
        };
        assert_eq!(serde_json::to_value(&get_in).unwrap()["profile"], "work");
        let empty_get = ProfileRoamingGetInput { profile: None };
        assert!(serde_json::to_value(&empty_get).unwrap().get("profile").is_none());

        let state: ProfileRoamingStateResult = serde_json::from_value(serde_json::json!({
            "bundle": {
                "profile": "personal",
                "revision": 3,
                "updatedAt": "2026-12-24T09:00:00.000Z",
                "source": {
                    "environmentId": "env-hub",
                    "label": "oracle-phi",
                    "revision": 2
                },
                "personalInstructions": "- Prefer concise replies.",
                "skills": [{
                    "slug": "release-check",
                    "title": "Release Check",
                    "description": "Verify tags",
                    "content": "# Release Check\nRun tests."
                }],
                "mcpTemplates": [{
                    "slug": "docs-mcp",
                    "name": "Docs",
                    "description": "Internal docs",
                    "transport": "http",
                    "url": "https://mcp.example.com/sse",
                    "requiredEnvVars": ["DOCS_TOKEN"]
                }]
            }
        }))
        .unwrap();
        assert_eq!(state.bundle.profile, "personal");
        assert_eq!(state.bundle.revision, 3);
        assert_eq!(state.bundle.source.as_ref().unwrap().label, "oracle-phi");
        assert_eq!(state.bundle.skills.len(), 1);
        assert_eq!(state.bundle.mcp_templates[0].required_env_vars, vec!["DOCS_TOKEN"]);

        // Backward-compatible decoding when personalInstructions is omitted by an older server.
        let legacy: ProfileRoamingStateResult = serde_json::from_value(serde_json::json!({
            "bundle": {
                "profile": "personal",
                "revision": 0,
                "updatedAt": null,
                "source": null,
                "skills": [],
                "mcpTemplates": []
            }
        }))
        .unwrap();
        assert_eq!(legacy.bundle.personal_instructions, "");

        let save_in = ProfileRoamingSaveInput {
            profile: "personal".into(),
            expected_revision: 3,
            personal_instructions: Some("- Prefer concise replies.".into()),
            skills: state.bundle.skills.clone(),
            mcp_templates: state.bundle.mcp_templates.clone(),
        };
        let sv = serde_json::to_value(&save_in).unwrap();
        assert_eq!(sv["expectedRevision"], 3);
        assert_eq!(sv["personalInstructions"], "- Prefer concise replies.");
        assert_eq!(sv["mcpTemplates"][0]["requiredEnvVars"][0], "DOCS_TOKEN");

        let push_in = ProfileRoamingPushInput {
            profile: "personal".into(),
            expected_revision: 4,
            environment_id: "env-peer".into(),
            expected_target_revision: Some(2),
            force_overwrite: Some(true),
        };
        let pv = serde_json::to_value(&push_in).unwrap();
        assert_eq!(pv["environmentId"], "env-peer");
        assert_eq!(pv["expectedTargetRevision"], 2);
        assert_eq!(pv["forceOverwrite"], true);

        let push_res: ProfileRoamingPushResultWire = serde_json::from_value(serde_json::json!({
            "ok": false,
            "profile": "personal",
            "revision": 4,
            "targetRevision": 2,
            "skillCount": 1,
            "mcpTemplateCount": 1,
            "reason": "target_has_local_edits",
            "message": "Target has local edits."
        }))
        .unwrap();
        assert!(!push_res.ok);
        assert_eq!(push_res.target_revision, Some(2));
        assert_eq!(push_res.reason.as_deref(), Some("target_has_local_edits"));

        let peers: PeerLinksListResult = serde_json::from_value(serde_json::json!({
            "links": [{
                "environmentId": "env-seattle",
                "label": "Seattle",
                "urls": ["https://seattle.example.com"],
                "access": "full-access",
                "linkedAt": "2026-12-01T00:00:00.000Z",
                "expiresAt": "2027-01-01T00:00:00.000Z",
                "lastReachedAt": null,
                "lastError": null,
                "status": "reachable"
            }]
        }))
        .unwrap();
        assert_eq!(peers.links.len(), 1);
        assert_eq!(peers.links[0].access, "full-access");
        assert_eq!(peers.links[0].status, "reachable");
    }
}
