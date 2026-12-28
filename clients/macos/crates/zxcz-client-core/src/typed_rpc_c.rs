use serde_json::Value;
use zxcz_wire::typed_rpc_c::{
    GetTurnItemInput, GetTurnItemResult, PeerLinkSummaryWire, PeerLinksListResult,
    PersistChatAttachmentsInput, PersistChatAttachmentsResult, ProfileRoamingBundleWire,
    ProfileRoamingClearInput, ProfileRoamingGetInput, ProfileRoamingPushInput,
    ProfileRoamingPushResultWire, ProfileRoamingSaveInput, ProfileRoamingSourceWire,
    ProfileRoamingStateResult, RoamingMcpTemplateWire, RoamingSkillWire, ScheduledTaskIdInput,
    ScheduledTaskSetEnabledInput, ScheduledTaskUpsertInput, TerminalClearInput, TerminalCloseInput,
    TerminalWriteInput, WorkflowRunIdInput, rpc_methods_c,
};

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiTurnItemDetail {
    pub item_id: String,
    pub text: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProfileRoamingSource {
    pub environment_id: String,
    pub label: String,
    pub revision: u64,
}

impl From<ProfileRoamingSourceWire> for FfiProfileRoamingSource {
    fn from(wire: ProfileRoamingSourceWire) -> Self {
        Self {
            environment_id: wire.environment_id,
            label: wire.label,
            revision: wire.revision,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiRoamingSkill {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub content: String,
}

impl From<RoamingSkillWire> for FfiRoamingSkill {
    fn from(wire: RoamingSkillWire) -> Self {
        Self {
            slug: wire.slug,
            title: wire.title,
            description: wire.description,
            content: wire.content,
        }
    }
}

impl From<FfiRoamingSkill> for RoamingSkillWire {
    fn from(item: FfiRoamingSkill) -> Self {
        Self {
            slug: item.slug,
            title: item.title,
            description: item.description,
            content: item.content,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiRoamingMcpTemplate {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub transport: String,
    pub url: String,
    pub required_env_vars: Vec<String>,
}

impl From<RoamingMcpTemplateWire> for FfiRoamingMcpTemplate {
    fn from(wire: RoamingMcpTemplateWire) -> Self {
        Self {
            slug: wire.slug,
            name: wire.name,
            description: wire.description,
            transport: wire.transport,
            url: wire.url,
            required_env_vars: wire.required_env_vars,
        }
    }
}

impl From<FfiRoamingMcpTemplate> for RoamingMcpTemplateWire {
    fn from(item: FfiRoamingMcpTemplate) -> Self {
        Self {
            slug: item.slug,
            name: item.name,
            description: item.description,
            transport: item.transport,
            url: item.url,
            required_env_vars: item.required_env_vars,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProfileRoamingBundle {
    pub profile: String,
    pub revision: u64,
    pub updated_at: Option<String>,
    pub source: Option<FfiProfileRoamingSource>,
    pub personal_instructions: String,
    pub skills: Vec<FfiRoamingSkill>,
    pub mcp_templates: Vec<FfiRoamingMcpTemplate>,
}

impl From<ProfileRoamingBundleWire> for FfiProfileRoamingBundle {
    fn from(wire: ProfileRoamingBundleWire) -> Self {
        Self {
            profile: wire.profile,
            revision: wire.revision,
            updated_at: wire.updated_at,
            source: wire.source.map(Into::into),
            personal_instructions: wire.personal_instructions,
            skills: wire.skills.into_iter().map(Into::into).collect(),
            mcp_templates: wire.mcp_templates.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProfileRoamingPushResult {
    pub ok: bool,
    pub profile: String,
    pub revision: u64,
    pub target_revision: Option<u64>,
    pub skill_count: u64,
    pub mcp_template_count: u64,
    pub reason: Option<String>,
    pub message: Option<String>,
}

impl From<ProfileRoamingPushResultWire> for FfiProfileRoamingPushResult {
    fn from(wire: ProfileRoamingPushResultWire) -> Self {
        Self {
            ok: wire.ok,
            profile: wire.profile,
            revision: wire.revision,
            target_revision: wire.target_revision,
            skill_count: wire.skill_count,
            mcp_template_count: wire.mcp_template_count,
            reason: wire.reason,
            message: wire.message,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPeerLinkSummary {
    pub environment_id: String,
    pub label: String,
    pub access: String,
    pub status: String,
    pub last_error: Option<String>,
}

impl From<PeerLinkSummaryWire> for FfiPeerLinkSummary {
    fn from(wire: PeerLinkSummaryWire) -> Self {
        Self {
            environment_id: wire.environment_id,
            label: wire.label,
            access: wire.access,
            status: wire.status,
            last_error: wire.last_error,
        }
    }
}

use crate::{CoreError, ZxczClientCore};

#[uniffi::export]
impl ZxczClientCore {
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
            zxcz_wire::methods::GET_TURN_ITEM,
            &input,
        )?;
        let Some(item) = res.item else {
            return Ok(None);
        };
        let (text, detail) = zxcz_sync::project_turn_item_detail(&item);
        Ok(Some(FfiTurnItemDetail {
            item_id,
            text,
            detail,
        }))
    }

    // MARK: - Profile Roaming & Peer Links

    pub fn get_profile_roaming(
        &self,
        environment_id: String,
        profile: Option<String>,
    ) -> Result<FfiProfileRoamingBundle, CoreError> {
        let input = ProfileRoamingGetInput { profile };
        let res: ProfileRoamingStateResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::PROFILE_ROAMING_GET,
            &input,
        )?;
        Ok(res.bundle.into())
    }

    pub fn save_profile_roaming(
        &self,
        environment_id: String,
        profile: String,
        expected_revision: u64,
        personal_instructions: Option<String>,
        skills: Vec<FfiRoamingSkill>,
        mcp_templates: Vec<FfiRoamingMcpTemplate>,
    ) -> Result<FfiProfileRoamingBundle, CoreError> {
        let input = ProfileRoamingSaveInput {
            profile,
            expected_revision,
            personal_instructions,
            skills: skills.into_iter().map(Into::into).collect(),
            mcp_templates: mcp_templates.into_iter().map(Into::into).collect(),
        };
        let res: ProfileRoamingStateResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::PROFILE_ROAMING_SAVE,
            &input,
        )?;
        Ok(res.bundle.into())
    }

    pub fn clear_profile_roaming(
        &self,
        environment_id: String,
        profile: String,
        expected_revision: u64,
    ) -> Result<FfiProfileRoamingBundle, CoreError> {
        let input = ProfileRoamingClearInput {
            profile,
            expected_revision,
        };
        let res: ProfileRoamingStateResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::PROFILE_ROAMING_CLEAR,
            &input,
        )?;
        Ok(res.bundle.into())
    }

    pub fn push_profile_roaming(
        &self,
        environment_id: String,
        profile: String,
        expected_revision: u64,
        target_environment_id: String,
        expected_target_revision: Option<u64>,
        force_overwrite: Option<bool>,
    ) -> Result<FfiProfileRoamingPushResult, CoreError> {
        let input = ProfileRoamingPushInput {
            profile,
            expected_revision,
            environment_id: target_environment_id,
            expected_target_revision,
            force_overwrite,
        };
        let res: ProfileRoamingPushResultWire = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::PROFILE_ROAMING_PUSH,
            &input,
        )?;
        Ok(res.into())
    }

    pub fn list_peer_links(
        &self,
        environment_id: String,
    ) -> Result<Vec<FfiPeerLinkSummary>, CoreError> {
        let res: PeerLinksListResult = self.call_typed_rpc(
            &environment_id,
            rpc_methods_c::PEER_LINKS_LIST,
            &serde_json::json!({}),
        )?;
        Ok(res.links.into_iter().map(Into::into).collect())
    }
}
