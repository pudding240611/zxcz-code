pub mod config;
pub mod shell;
pub mod supervisor;
pub mod telemetry;
pub mod thread;

pub use config::{
    HostResourceTelemetryView, ProviderCatalogEntry, ProviderModelOptionChoice,
    ProviderModelOptionDescriptor, ProviderModelView, QuotaAccountView, QuotaWindowView,
    ResolvedKeybindingRuleView, ServerConfigStore, parse_resource_telemetry,
};
pub use telemetry::{TurnTelemetry, derive_turn_telemetry};
pub use shell::{
    AttentionEvent, HudSummary, ShellApplyOutcome, ShellPendingRequest, ShellStore,
    SidebarProjectRow, SidebarThreadRow, SidebarViewModel, SyncStatus,
    merge_shell_snapshot_projects,
};
pub use supervisor::{
    ConnectionState, SessionCredentials, SupervisorEvent, SupervisorHandle, SyncError,
    VisitTracker, spawn_supervisor,
};
pub use thread::{
    CachedThreadSeed, CheckpointTurnSummary, ModelSelectionOption, ModelSelectionOptionValue,
    PendingQuestion, PendingQuestionOption, PendingRequestCard, QueuedRunSummary, RollbackTarget,
    SubagentSummary,
    ThreadApplyOutcome, ThreadDelta, ThreadDetailViewModel, ThreadMetadata, ThreadModelSelection,
    ThreadProviderError, ThreadStore, ThreadUpdate, ThreadVisit, TranscriptRow,
    TranscriptRowTextAppend, apply_domain_event, apply_domain_event_with_options,
    is_turn_item_visible, project_turn_item_detail, restore_snapshot_bodies,
};
