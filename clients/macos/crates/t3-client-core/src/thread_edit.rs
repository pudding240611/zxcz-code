use serde_json::Value;
use t3_wire::{
    InterruptRunCommand, thread_interaction_mode_command, thread_model_selection_command,
    thread_simple_command, thread_visit_command,
};

use crate::CoreError;

#[derive(uniffi::Enum)]
pub enum FfiThreadEdit {
    Interrupt { run_id: String },
    Pin { pinned: bool },
    Settle { settled: bool },
    Visit,
    SetModel { provider_instance_id: String, driver: String, model: String },
    SetInteractionMode { mode: String },
}

impl FfiThreadEdit {
    pub(crate) fn payload(self, thread_id: String) -> Result<Value, CoreError> {
        Ok(match self {
            Self::Interrupt { run_id } => {
                serde_json::to_value(InterruptRunCommand::new(thread_id, run_id))
                    .map_err(|e| CoreError::Internal { message: e.to_string() })?
            }
            Self::Pin { pinned } => {
                thread_simple_command(if pinned { "thread.pin" } else { "thread.unpin" }, &thread_id)
            }
            Self::Settle { settled } => {
                let kind = if settled { "thread.settle" } else { "thread.unsettle" };
                thread_simple_command(kind, &thread_id)
            }
            Self::Visit => thread_visit_command(&thread_id),
            Self::SetModel { provider_instance_id, driver, model } => {
                thread_model_selection_command(&thread_id, &provider_instance_id, &driver, &model)
            }
            Self::SetInteractionMode { mode } => thread_interaction_mode_command(&thread_id, &mode),
        })
    }
}
