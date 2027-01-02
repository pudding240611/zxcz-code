use serde_json::Value;
use zxcz_wire::{
    InterruptRunCommand, WireModelOption, WireModelOptionValue, thread_interaction_mode_command,
    thread_model_selection_exact_options_command, thread_model_selection_with_options_command,
    thread_runtime_mode_command, thread_simple_command, thread_visit_command,
};

use crate::{CoreError, FfiModelSelectionOption, FfiModelSelectionOptionValue};

#[derive(uniffi::Enum)]
pub enum FfiThreadEdit {
    Interrupt { run_id: String },
    Pin { pinned: bool },
    Settle { settled: bool },
    Visit,
    SetModel {
        provider_instance_id: String,
        driver: String,
        model: String,
        reasoning_effort: Option<String>,
        effort_option_id: Option<String>,
        preserved_options: Vec<FfiModelSelectionOption>,
    },
    SetModelOptions {
        provider_instance_id: String,
        driver: String,
        model: String,
        options: Vec<FfiModelSelectionOption>,
    },
    SetInteractionMode { mode: String },
    SetRuntimeMode { mode: String },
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
            Self::SetModel {
                provider_instance_id,
                driver,
                model,
                reasoning_effort,
                effort_option_id,
                preserved_options,
            } => {
                let wire_options: Vec<WireModelOption> = preserved_options
                    .into_iter()
                    .map(|opt| WireModelOption {
                        id: opt.id,
                        value: match opt.value {
                            FfiModelSelectionOptionValue::Text { value } => {
                                WireModelOptionValue::Text(value)
                            }
                            FfiModelSelectionOptionValue::Bool { value } => {
                                WireModelOptionValue::Bool(value)
                            }
                        },
                    })
                    .collect();
                thread_model_selection_with_options_command(
                    &thread_id,
                    &provider_instance_id,
                    &driver,
                    &model,
                    reasoning_effort.as_deref(),
                    effort_option_id.as_deref(),
                    &wire_options,
                )
            }
            Self::SetModelOptions {
                provider_instance_id,
                driver,
                model,
                options,
            } => {
                let wire_options: Vec<WireModelOption> = options
                    .into_iter()
                    .map(|opt| WireModelOption {
                        id: opt.id,
                        value: match opt.value {
                            FfiModelSelectionOptionValue::Text { value } => {
                                WireModelOptionValue::Text(value)
                            }
                            FfiModelSelectionOptionValue::Bool { value } => {
                                WireModelOptionValue::Bool(value)
                            }
                        },
                    })
                    .collect();
                thread_model_selection_exact_options_command(
                    &thread_id,
                    &provider_instance_id,
                    &driver,
                    &model,
                    &wire_options,
                )
            }
            Self::SetInteractionMode { mode } => thread_interaction_mode_command(&thread_id, &mode),
            Self::SetRuntimeMode { mode } => {
                if !matches!(
                    mode.as_str(),
                    "approval-required" | "auto-accept-edits" | "auto" | "full-access"
                ) {
                    return Err(CoreError::InvalidArgument {
                        message: format!("unsupported runtime mode: {mode}"),
                    });
                }
                thread_runtime_mode_command(&thread_id, &mode)
            }
        })
    }
}
