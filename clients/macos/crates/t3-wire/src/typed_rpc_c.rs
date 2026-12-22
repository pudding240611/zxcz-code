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
}
