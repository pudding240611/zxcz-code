import SwiftUI

struct WorkflowsView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    struct WorkflowItem: Identifiable {
        let id: String
        let title: String
        let status: String
        let workflowName: String
        let updatedAt: String
        let threadId: String?
    }

    @State private var items: [WorkflowItem] = []
    @State private var isLoading = true
    @State private var errorMsg: String?
    @State private var streamId: UInt64?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("Workflows", systemImage: "flowchart")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button { restartStream() } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(theme.bgHeader)

            Divider().opacity(0.6)

            if isLoading && items.isEmpty {
                ProgressView("Loading workflows…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg, items.isEmpty {
                ContentUnavailableView("Workflows Unavailable", systemImage: "flowchart", description: Text(errorMsg))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if items.isEmpty {
                ContentUnavailableView("No Workflow Runs", systemImage: "flowchart", description: Text("Workflow runs started on the server will appear here in real time."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(items) { wf in
                            HStack(spacing: 12) {
                                Circle()
                                    .fill(wfColor(wf.status))
                                    .frame(width: 9, height: 9)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(wf.title)
                                        .font(.system(size: 13.5, weight: .semibold))
                                        .lineLimit(1)
                                    HStack(spacing: 8) {
                                        Text(wf.workflowName)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                        Text("· \(wf.status)")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                if let tid = wf.threadId {
                                    Button("Open Thread") {
                                        store.selectThread(tid)
                                        store.mainDestination = .chat
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                                if wf.status == "running" || wf.status == "waiting" {
                                    Button("Cancel", role: .destructive) {
                                        Task { _ = try? await store.callRpc("workflows.cancel", payload: ["runId": wf.id]) }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                            }
                            .padding(12)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: 960)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .background(theme.bgApp)
        .onAppear { startStream() }
        .onDisappear { stopStream() }
    }

    private func wfColor(_ status: String) -> Color {
        switch status.lowercased() {
        case "running", "starting": return theme.accent
        case "waiting", "paused": return .orange
        case "failed", "error", "cancelled": return .red
        default: return .green
        }
    }

    private func restartStream() {
        stopStream()
        startStream()
    }

    private func startStream() {
        guard let env = store.activeProfile?.environmentId else {
            isLoading = false
            return
        }
        isLoading = true
        errorMsg = nil
        let core = store.core
        let bridge = P1StreamBridge(
            onEvent: { json in
                DispatchQueue.main.async {
                    handleEvent(json)
                }
            },
            onClosed: { reason in
                DispatchQueue.main.async {
                    isLoading = false
                    if let reason { errorMsg = reason }
                }
            }
        )
        Task.detached(priority: .userInitiated) {
            do {
                let id = try core.openStreamJson(
                    environmentId: env,
                    method: "workflows.subscribe",
                    payloadJson: "{}",
                    callback: bridge
                )
                await MainActor.run { streamId = id }
            } catch {
                await MainActor.run {
                    isLoading = false
                    errorMsg = error.localizedDescription
                }
            }
        }
    }

    private func stopStream() {
        if let id = streamId {
            streamId = nil
            store.core.closeStream(streamId: id)
        }
    }

    private func handleEvent(_ raw: String) {
        isLoading = false
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let rawRuns = (obj["runs"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]])
        guard let rawRuns else { return }
        items = rawRuns.compactMap { r in
            guard let id = (r["id"] as? String) ?? (r["runId"] as? String) else { return nil }
            let title = (r["title"] as? String) ?? (r["workflowName"] as? String) ?? "Workflow Run"
            let status = (r["status"] as? String) ?? "unknown"
            let wfName = (r["workflowName"] as? String) ?? (r["definitionName"] as? String) ?? ""
            let updatedAt = (r["updatedAt"] as? String) ?? ""
            let threadId = r["threadId"] as? String
            return WorkflowItem(id: id, title: title, status: status, workflowName: wfName, updatedAt: updatedAt, threadId: threadId)
        }
    }
}

struct ScheduledTasksView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    struct TaskItem: Identifiable {
        let id: String
        let name: String
        let schedule: String
        let enabled: Bool
        let lastStatus: String?
        let nextRunAt: String?
    }

    @State private var items: [TaskItem] = []
    @State private var isLoading = true
    @State private var errorMsg: String?
    @State private var streamId: UInt64?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("Scheduled Tasks", systemImage: "clock.arrow.2.circlepath")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button { restartStream() } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(theme.bgHeader)

            Divider().opacity(0.6)

            if isLoading && items.isEmpty {
                ProgressView("Loading scheduled tasks…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg, items.isEmpty {
                ContentUnavailableView("Scheduled Tasks Unavailable", systemImage: "clock", description: Text(errorMsg))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if items.isEmpty {
                ContentUnavailableView("No Scheduled Tasks", systemImage: "clock", description: Text("No recurring or webhook tasks configured on this server."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(items) { task in
                            HStack(spacing: 12) {
                                Toggle("", isOn: Binding(
                                    get: { task.enabled },
                                    set: { newValue in
                                        Task {
                                            _ = try? await store.callRpc("scheduledTasks.setEnabled", payload: [
                                                "taskId": task.id,
                                                "enabled": newValue,
                                            ])
                                        }
                                    }
                                ))
                                .toggleStyle(.switch)
                                .labelsHidden()
                                .controlSize(.small)

                                VStack(alignment: .leading, spacing: 3) {
                                    Text(task.name)
                                        .font(.system(size: 13.5, weight: .semibold))
                                        .lineLimit(1)
                                    HStack(spacing: 8) {
                                        Text(task.schedule)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                        if let last = task.lastStatus {
                                            Text("· Last: \(last)")
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
                                        }
                                        if let next = task.nextRunAt {
                                            Text("· Next: \(next)")
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
                                        }
                                    }
                                }
                                Spacer()
                                Button("Run Now") {
                                    Task {
                                        _ = try? await store.callRpc("scheduledTasks.runNow", payload: ["taskId": task.id])
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            .padding(12)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: 960)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .background(theme.bgApp)
        .onAppear { startStream() }
        .onDisappear { stopStream() }
    }

    private func restartStream() {
        stopStream()
        startStream()
    }

    private func startStream() {
        guard let env = store.activeProfile?.environmentId else {
            isLoading = false
            return
        }
        isLoading = true
        errorMsg = nil
        let core = store.core
        let bridge = P1StreamBridge(
            onEvent: { json in
                DispatchQueue.main.async { handleEvent(json) }
            },
            onClosed: { reason in
                DispatchQueue.main.async {
                    isLoading = false
                    if let reason { errorMsg = reason }
                }
            }
        )
        Task.detached(priority: .userInitiated) {
            do {
                let id = try core.openStreamJson(
                    environmentId: env,
                    method: "scheduledTasks.subscribe",
                    payloadJson: "{}",
                    callback: bridge
                )
                await MainActor.run { streamId = id }
            } catch {
                await MainActor.run {
                    isLoading = false
                    errorMsg = error.localizedDescription
                }
            }
        }
    }

    private func stopStream() {
        if let id = streamId {
            streamId = nil
            store.core.closeStream(streamId: id)
        }
    }

    private func handleEvent(_ raw: String) {
        isLoading = false
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let rawTasks = (obj["tasks"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]])
        guard let rawTasks else { return }
        items = rawTasks.compactMap { t in
            guard let id = (t["id"] as? String) ?? (t["taskId"] as? String) else { return nil }
            let name = (t["name"] as? String) ?? (t["title"] as? String) ?? "Scheduled Task"
            let cron = (t["cron"] as? String)
                ?? ((t["schedule"] as? [String: Any])?["cron"] as? String)
                ?? (t["scheduleLabel"] as? String)
                ?? "Custom"
            let enabled = (t["enabled"] as? Bool) ?? true
            let lastStatus = t["lastRunStatus"] as? String
            let nextRunAt = t["nextRunAt"] as? String
            return TaskItem(id: id, name: name, schedule: cron, enabled: enabled, lastStatus: lastStatus, nextRunAt: nextRunAt)
        }
    }
}

private final class P1StreamBridge: StreamEventCallback, @unchecked Sendable {
    let onEvent: @Sendable (String) -> Void
    let onClosedCallback: @Sendable (String?) -> Void

    init(onEvent: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String?) -> Void) {
        self.onEvent = onEvent
        self.onClosedCallback = onClosed
    }

    func onEventJson(eventJson: String) { onEvent(eventJson) }
    func onClosed(reason: String?) { onClosedCallback(reason) }
}
