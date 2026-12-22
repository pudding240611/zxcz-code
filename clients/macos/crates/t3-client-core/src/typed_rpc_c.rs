use serde_json::Value;
use t3_wire::typed_rpc_c::{
    GetTurnItemInput, GetTurnItemResult, PersistChatAttachmentsInput,
    PersistChatAttachmentsResult, ScheduledTaskIdInput, ScheduledTaskSetEnabledInput,
    ScheduledTaskUpsertInput, TerminalClearInput, TerminalCloseInput, TerminalWriteInput,
    WorkflowRunIdInput, rpc_methods_c,
};

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiTurnItemDetail {
    pub item_id: String,
    pub text: Option<String>,
    pub detail: Option<String>,
}

use crate::{CoreError, T3ClientCore};

#[uniffi::export]
impl T3ClientCore {
    // MARK: - Terminal

    pub fn write_terminal(
        &self,
        environment_id: String,
        thread_id: String,
        terminal_id: String,
        data: String,
        expected_pid: i64,
    ) -> Result<bool, CoreError> {
        let input = TerminalWriteInput {
            thread_id,
            terminal_id,
            data,
            expected_pid,
        };
        let res: Value =
            self.call_typed_rpc(&environment_id, rpc_methods_c::TERMINAL_WRITE, &input)?;
        Ok(res.as_bool().unwrap_or(true))
    }

    pub fn clear_terminal(
        &self,
        environment_id: String,
        thread_id: String,
        terminal_id: String,
    ) -> Result<(), CoreError> {
        let input = TerminalClearInput {
            thread_id,
            terminal_id,
        };
        let _: Value =
            self.call_typed_rpc(&environment_id, rpc_methods_c::TERMINAL_CLEAR, &input)?;
        Ok(())
    }

    pub fn close_terminal(
        &self,
        environment_id: String,
        thread_id: String,
        terminal_id: String,
        delete_history: bool,
    ) -> Result<(), CoreError> {
        let input = TerminalCloseInput {
            thread_id,
            terminal_id,
            delete_history,
        };
        let _: Value =
            self.call_typed_rpc(&environment_id, rpc_methods_c::TERMINAL_CLOSE, &input)?;
        Ok(())
    }

    // MARK: - Workflows & Scheduled Tasks

    pub fn get_workflow_run(
        &self,
        environment_id: String,
        run_id: String,
    ) -> Result<String, CoreError> {
        let input = WorkflowRunIdInput { run_id };
        let res: Value =
            self.call_typed_rpc(&environment_id, rpc_methods_c::WORKFLOWS_GET, &input)?;
        Ok(res.to_string())
    }

    pub fn cancel_workflow_run(
        &self,
        environment_id: String,
        run_id: String,
    ) -> Result<(), CoreError> {
        let input = WorkflowRunIdInput { run_id };
        let _: Value =
            self.call_typed_rpc(&environment_id, rpc_methods_c::WORKFLOWS_CANCEL, &input)?;
        Ok(())
    }

    pub fn set_scheduled_task_enabled(
        &self,
        environment_id: String,
        task_id: String,
        enabled: bool,
    ) -> Result<(), CoreError> {
        let input = ScheduledTaskSetEnabledInput {
            id: task_id,
            enabled,
        };
        let _: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::SCHEDULED_TASKS_SET_ENABLED,
            &input,
        )?;
        Ok(())
    }

    pub fn run_scheduled_task_now(
        &self,
        environment_id: String,
        task_id: String,
    ) -> Result<(), CoreError> {
        let input = ScheduledTaskIdInput { id: task_id };
        let _: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::SCHEDULED_TASKS_RUN_NOW,
            &input,
        )?;
        Ok(())
    }

    pub fn delete_scheduled_task(
        &self,
        environment_id: String,
        task_id: String,
    ) -> Result<(), CoreError> {
        let input = ScheduledTaskIdInput { id: task_id };
        let _: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::SCHEDULED_TASKS_DELETE,
            &input,
        )?;
        Ok(())
    }

    pub fn upsert_scheduled_task(
        &self,
        environment_id: String,
        payload_json: String,
    ) -> Result<(), CoreError> {
        let input: ScheduledTaskUpsertInput =
            serde_json::from_str(&payload_json).map_err(|e| CoreError::InvalidArgument {
                message: format!("invalid scheduled task payload: {e}"),
            })?;
        let _: Value = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::SCHEDULED_TASKS_UPSERT,
            &input,
        )?;
        Ok(())
    }

    // MARK: - Chat Attachments

    pub fn persist_chat_attachments(
        &self,
        environment_id: String,
        payload_json: String,
    ) -> Result<String, CoreError> {
        let input: PersistChatAttachmentsInput =
            serde_json::from_str(&payload_json).map_err(|e| CoreError::InvalidArgument {
                message: format!("invalid persistChatAttachments payload: {e}"),
            })?;
        let res: PersistChatAttachmentsResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::ASSETS_PERSIST_CHAT_ATTACHMENTS,
            &input,
        )?;
        serde_json::to_string(&res).map_err(|e| CoreError::Internal {
            message: e.to_string(),
        })
    }

    // MARK: - Turn Item Detail Hydration

    pub fn get_turn_item_detail(
        &self,
        environment_id: String,
        thread_id: String,
        item_id: String,
    ) -> Result<Option<FfiTurnItemDetail>, CoreError> {
        let input = GetTurnItemInput {
            thread_id,
            item_id: item_id.clone(),
        };
        let res: GetTurnItemResult = self.call_typed_rpc(
            &environment_id,
            t3_wire::methods::GET_TURN_ITEM,
            &input,
        )?;
        let Some(item) = res.item else {
            return Ok(None);
        };
        let (text, detail) = t3_sync::project_turn_item_detail(&item);
        Ok(Some(FfiTurnItemDetail {
            item_id,
            text,
            detail,
        }))
    }
}
