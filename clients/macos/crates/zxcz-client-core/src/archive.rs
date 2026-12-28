use std::collections::HashMap;

use serde_json::{Value, json};
use zxcz_sync::{ConnectionState, SupervisorHandle};
use zxcz_wire::{ArchivedShellSnapshot, methods, thread_simple_command};

use crate::CoreError;

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiArchivedThread {
    pub id: String,
    pub title: String,
    pub project_title: Option<String>,
}

// Capture one supervisor when the archive opens. Switching profiles must not retarget a click.
#[derive(uniffi::Object)]
pub struct ThreadArchive {
    runtime: tokio::runtime::Handle,
    handle: SupervisorHandle,
}

impl ThreadArchive {
    pub(crate) fn new(runtime: tokio::runtime::Handle, handle: SupervisorHandle) -> Self {
        Self { runtime, handle }
    }
}

#[uniffi::export]
impl ThreadArchive {
    pub fn list(&self) -> Result<Vec<FfiArchivedThread>, CoreError> {
        let response = self
            .runtime
            .block_on(self.handle.call_rpc(methods::GET_ARCHIVED_SHELL_SNAPSHOT, json!({})))?;
        rows(response).map_err(|e| CoreError::Sync {
            message: format!("Invalid archived thread snapshot: {e}"),
        })
    }

    pub fn restore(&self, thread_id: String) -> Result<(), CoreError> {
        let command = thread_simple_command("thread.unarchive", &thread_id);
        self.runtime.block_on(async {
            if !matches!(self.handle.connection_state().await, ConnectionState::Live { .. }) {
                return Err(CoreError::NotConnected);
            }
            self.handle.dispatch_command(command).await?;
            Ok(())
        })
    }
}

fn rows(response: Value) -> Result<Vec<FfiArchivedThread>, serde_json::Error> {
    let snapshot: ArchivedShellSnapshot = serde_json::from_value(response)?;
    let projects: HashMap<_, _> = snapshot.projects.into_iter().map(|p| (p.id, p.title)).collect();
    let mut archived = snapshot.threads;
    archived.retain(|t| t.archived_at.is_some() && t.deleted_at.is_none());
    archived.sort_unstable_by(|a, b| {
        b.archived_at.cmp(&a.archived_at).then_with(|| a.id.cmp(&b.id))
    });
    Ok(archived
        .into_iter()
        .map(|t| FfiArchivedThread {
            id: t.id,
            title: t.title,
            project_title: projects.get(&t.project_id).cloned(),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_reads_its_own_wire_shape_and_excludes_active_or_deleted_threads() {
        let thread = |id, project, archived: Option<&str>, deleted: Option<&str>| json!({
            "id": id, "title": id, "projectId": project, "archivedAt": archived, "deletedAt": deleted,
        });
        let snapshot = json!({
            "schemaVersion": 2, "snapshotSequence": 10,
            "projects": [{"id": "p1", "title": "Project One"}],
            "threads": [
                thread("earlier", "p1", Some("2026-01-01T00:00:00.000Z"), None),
                thread("active", "p1", None, None),
                thread("later", "absent", Some("2026-02-01T00:00:00.000Z"), None),
                thread("deleted", "p1", Some("2026-03-01T00:00:00.000Z"), Some("2026-03-02T00:00:00.000Z")),
            ],
        });
        let result = rows(snapshot).unwrap();
        let ids_and_projects: Vec<_> = result
            .iter()
            .map(|t| (t.id.as_str(), t.project_title.as_deref()))
            .collect();
        assert_eq!(ids_and_projects, [("later", None), ("earlier", Some("Project One"))]);
        assert!(rows(json!({"projects": [], "archivedThreads": []})).is_err());
        assert!(rows(json!({"projects": [], "threads": []})).unwrap().is_empty());
    }
}
