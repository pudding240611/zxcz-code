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
    @State private var streamController = ManagedStreamController()

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isLive: Bool {
        if case .live = store.connectionState { return true }
        return false
    }
    private var connectionKey: String {
        "\(store.connectionGeneration.uuidString):\(store.activeProfile?.environmentId ?? "")"
    }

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

            if streamController.isLoading && items.isEmpty {
                ProgressView("Loading workflows…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg = streamController.errorMsg, items.isEmpty {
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
        .onDisappear { streamController.stop() }
        .onChange(of: connectionKey) { _, _ in
            items = []
            startStream()
        }
        .onChange(of: isLive) { _, live in
            streamController.handleConnectionStateChanged(isLive: live)
        }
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
        startStream()
    }

    private func startStream() {
        streamController.start(
            transport: CoreManagedStreamTransport(core: store.core),
            environmentId: store.activeProfile?.environmentId,
            method: "workflows.subscribe",
            payloadJson: "{}"
        ) { json in
            handleEvent(json)
        }
    }

    private func handleEvent(_ raw: String) {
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
        let prompt: String
        let projectId: String
        let schedule: String
        let intervalMinutes: Int
        let enabled: Bool
        let lastStatus: String?
        let nextRunAt: String?
    }

    @State private var items: [TaskItem] = []
    @State private var streamController = ManagedStreamController()
    @State private var showNewTaskSheet = false
    @State private var editingTask: TaskItem? = nil

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isLive: Bool {
        if case .live = store.connectionState { return true }
        return false
    }
    private var connectionKey: String {
        "\(store.connectionGeneration.uuidString):\(store.activeProfile?.environmentId ?? "")"
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("Scheduled Tasks", systemImage: "clock.arrow.2.circlepath")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button {
                    showNewTaskSheet = true
                } label: {
                    Label("New Task", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(store.activeProfile == nil)
                Button { restartStream() } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(theme.bgHeader)

            Divider().opacity(0.6)

            if streamController.isLoading && items.isEmpty {
                ProgressView("Loading scheduled tasks…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg = streamController.errorMsg, items.isEmpty {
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
                                                "id": task.id,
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
                                Button("Edit") {
                                    editingTask = task
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                Button("Run Now") {
                                    Task {
                                        _ = try? await store.callRpc("scheduledTasks.runNow", payload: ["id": task.id])
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                Button(role: .destructive) {
                                    Task {
                                        _ = try? await store.callRpc("scheduledTasks.delete", payload: ["id": task.id])
                                    }
                                } label: {
                                    Image(systemName: "trash")
                                }
                                .buttonStyle(.borderless)
                                .help("Delete task")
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
        .onDisappear { streamController.stop() }
        .onChange(of: connectionKey) { _, _ in
            items = []
            startStream()
        }
        .onChange(of: isLive) { _, live in
            streamController.handleConnectionStateChanged(isLive: live)
        }
        .sheet(isPresented: $showNewTaskSheet) {
            ScheduledTaskEditorSheet(existing: nil).environment(store)
        }
        .sheet(item: $editingTask) { task in
            ScheduledTaskEditorSheet(existing: task).environment(store)
        }
    }

    private func restartStream() {
        startStream()
    }

    private func startStream() {
        streamController.start(
            transport: CoreManagedStreamTransport(core: store.core),
            environmentId: store.activeProfile?.environmentId,
            method: "scheduledTasks.subscribe",
            payloadJson: "{}"
        ) { json in
            handleEvent(json)
        }
    }

    private func handleEvent(_ raw: String) {
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let rawTasks = (obj["tasks"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]])
        guard let rawTasks else { return }
        items = rawTasks.compactMap { t in
            guard let id = (t["id"] as? String) ?? (t["taskId"] as? String) else { return nil }
            let name = (t["title"] as? String) ?? (t["name"] as? String) ?? "Scheduled Task"
            let prompt = (t["prompt"] as? String) ?? ""
            let projectId = (t["projectId"] as? String) ?? ""
            let schedObj = t["schedule"] as? [String: Any]
            let everyMs = (schedObj?["everyMs"] as? NSNumber)?.intValue ?? 3_600_000
            let intervalMins = max(everyMs / 60_000, 1)
            let schedLabel: String
            if let type = schedObj?["type"] as? String {
                if type == "interval" {
                    schedLabel = intervalMins >= 60 ? "Every \(intervalMins / 60)h" : "Every \(intervalMins)m"
                } else {
                    schedLabel = type.capitalized
                }
            } else {
                schedLabel = (t["cron"] as? String) ?? (t["scheduleLabel"] as? String) ?? "Custom"
            }
            let enabled = (t["enabled"] as? Bool) ?? true
            let lastStatus = t["lastRunStatus"] as? String
            let nextRunAt = t["nextRunAt"] as? String
            return TaskItem(
                id: id,
                name: name,
                prompt: prompt,
                projectId: projectId,
                schedule: schedLabel,
                intervalMinutes: intervalMins,
                enabled: enabled,
                lastStatus: lastStatus,
                nextRunAt: nextRunAt
            )
        }
    }
}

private struct ScheduledTaskEditorSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let existing: ScheduledTasksView.TaskItem?

    @State private var title: String
    @State private var prompt: String
    @State private var projectId: String
    @State private var providerInstanceId: String = ""
    @State private var modelSlug: String = ""
    @State private var intervalMinutes: Int
    @State private var runtimeMode: String = "full-access"
    @State private var enabled: Bool
    @State private var isSaving = false
    @State private var errorMsg: String?

    init(existing: ScheduledTasksView.TaskItem?) {
        self.existing = existing
        self._title = State(initialValue: existing?.name ?? "")
        self._prompt = State(initialValue: existing?.prompt ?? "")
        self._projectId = State(initialValue: existing?.projectId ?? "")
        self._intervalMinutes = State(initialValue: existing?.intervalMinutes ?? 60)
        self._enabled = State(initialValue: existing?.enabled ?? true)
    }

    private var enabledProviders: [FfiProviderEntry] {
        store.providers.filter { $0.enabled && !$0.models.isEmpty }
    }

    private var selectedProvider: FfiProviderEntry? {
        enabledProviders.first(where: { $0.instanceId == providerInstanceId }) ?? enabledProviders.first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(existing == nil ? "New Scheduled Task" : "Edit Scheduled Task")
                .font(.title2.bold())

            Form {
                TextField("Task Title", text: $title, prompt: Text("e.g. Daily repo health check"))
                Picker("Project", selection: $projectId) {
                    ForEach(store.sidebar.projects.filter { !$0.archived }, id: \.id) { p in
                        Text(p.title).tag(p.id)
                    }
                }
                Picker("Interval", selection: $intervalMinutes) {
                    Text("Every 15 minutes").tag(15)
                    Text("Every 30 minutes").tag(30)
                    Text("Every 1 hour").tag(60)
                    Text("Every 6 hours").tag(360)
                    Text("Every 12 hours").tag(720)
                    Text("Every 24 hours").tag(1440)
                }
                Picker("Provider", selection: $providerInstanceId) {
                    ForEach(enabledProviders, id: \.instanceId) { p in
                        Text(p.displayName).tag(p.instanceId)
                    }
                }
                .onChange(of: providerInstanceId) { _, _ in
                    modelSlug = selectedProvider?.models.first?.slug ?? ""
                }
                if let p = selectedProvider {
                    Picker("Model", selection: $modelSlug) {
                        ForEach(p.models, id: \.slug) { m in
                            Text(m.name).tag(m.slug)
                        }
                    }
                }
                Picker("Runtime Mode", selection: $runtimeMode) {
                    Text("Full Access").tag("full-access")
                    Text("Auto-Accept Edits").tag("auto-accept-edits")
                    Text("Approval Required").tag("approval-required")
                }
                Toggle("Enabled", isOn: $enabled)
                TextField("Prompt", text: $prompt, axis: .vertical)
                    .lineLimit(4...8)
            }
            .formStyle(.grouped)

            if let errorMsg {
                Text(errorMsg).font(.callout).foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Save Task") { save() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || projectId.isEmpty || selectedProvider == nil || modelSlug.isEmpty)
            }
        }
        .padding(20)
        .frame(width: 500)
        .onAppear {
            if projectId.isEmpty {
                projectId = store.sidebar.projects.first(where: { !$0.archived })?.id ?? ""
            }
            if let first = enabledProviders.first {
                providerInstanceId = first.instanceId
                modelSlug = first.models.first?.slug ?? ""
            }
        }
    }

    private func save() {
        guard let provider = selectedProvider else { return }
        isSaving = true
        errorMsg = nil
        var payload: [String: Any] = [
            "commandId": "cmd:\(UUID().uuidString.lowercased())",
            "title": title.trimmingCharacters(in: .whitespacesAndNewlines),
            "prompt": prompt.trimmingCharacters(in: .whitespacesAndNewlines),
            "enabled": enabled,
            "schedule": [
                "type": "interval",
                "everyMs": max(intervalMinutes, 1) * 60_000,
            ],
            "projectId": projectId,
            "workspaceStrategy": ["type": "root"],
            "modelSelection": [
                "provider": provider.driver,
                "instanceId": provider.instanceId,
                "model": modelSlug,
            ],
            "runtimeMode": runtimeMode,
            "interactionMode": "default",
        ]
        if let existing {
            payload["id"] = existing.id
            payload["requireExisting"] = true
        }
        Task {
            do {
                _ = try await store.callRpc("scheduledTasks.upsert", payload: payload)
                dismiss()
            } catch {
                errorMsg = error.localizedDescription
            }
            isSaving = false
        }
    }
}

private final class CoreManagedStreamTransport: ManagedStreamTransport, @unchecked Sendable {
    private let core: T3ClientCore

    init(core: T3ClientCore) {
        self.core = core
    }

    func reserveStreamId() throws -> UInt64 {
        try core.reserveStreamId()
    }

    func openStreamWithId(
        streamId: UInt64,
        environmentId: String,
        method: String,
        payloadJson: String,
        onEvent: @escaping @Sendable (String) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) throws {
        let bridge = CallbackBridge(onEvent: onEvent, onClosed: onClosed)
        try core.openStreamWithIdJson(
            streamId: streamId,
            environmentId: environmentId,
            method: method,
            payloadJson: payloadJson,
            callback: bridge
        )
    }

    func closeStream(streamId: UInt64) {
        core.closeStream(streamId: streamId)
    }

    private final class CallbackBridge: StreamEventCallback, @unchecked Sendable {
        let onEvent: @Sendable (String) -> Void
        let onClosedCallback: @Sendable (String?) -> Void

        init(onEvent: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String?) -> Void) {
            self.onEvent = onEvent
            self.onClosedCallback = onClosed
        }

        func onEventJson(eventJson: String) { onEvent(eventJson) }
        func onClosed(reason: String?) { onClosedCallback(reason) }
    }
}
