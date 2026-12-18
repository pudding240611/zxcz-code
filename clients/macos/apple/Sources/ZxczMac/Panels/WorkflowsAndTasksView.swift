import SwiftUI

struct WorkflowsView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    struct WorkflowStepNode: Identifiable {
        let id: String
        let label: String
        let status: String
        let detail: String?
    }

    struct WorkflowItem: Identifiable {
        let id: String
        let title: String
        let status: String
        let workflowName: String
        let updatedAt: String
        let threadId: String?
        let currentStep: String?
        let steps: [WorkflowStepNode]
    }

    @State private var items: [WorkflowItem] = []
    @State private var statusFilter: String = "all"
    @State private var streamController = ManagedStreamController()

    private var filteredItems: [WorkflowItem] {
        switch statusFilter {
        case "running":
            return items.filter { ["running", "starting", "waiting", "paused"].contains($0.status.lowercased()) }
        case "completed":
            return items.filter { ["completed", "succeeded", "done"].contains($0.status.lowercased()) }
        case "failed":
            return items.filter { ["failed", "error", "cancelled", "stopped"].contains($0.status.lowercased()) }
        default:
            return items
        }
    }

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
                Picker("Filter", selection: $statusFilter) {
                    Text("All").tag("all")
                    Text("Running").tag("running")
                    Text("Completed").tag("completed")
                    Text("Failed").tag("failed")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 240)
                .controlSize(.small)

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
            } else if filteredItems.isEmpty {
                ContentUnavailableView("No Matching Workflow Runs", systemImage: "flowchart", description: Text("Workflow runs started on the server will appear here in real time."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(filteredItems) { wf in
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 12) {
                                    Circle()
                                        .fill(wfColor(wf.status))
                                        .frame(width: 9, height: 9)
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(wf.title)
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .lineLimit(1)
                                        HStack(spacing: 8) {
                                            if !wf.workflowName.isEmpty {
                                                Text(wf.workflowName)
                                                    .font(.caption.monospaced())
                                                    .foregroundStyle(.secondary)
                                            }
                                            Text(wf.status.capitalized)
                                                .font(.caption2.weight(.semibold))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1.5)
                                                .background(wfColor(wf.status).opacity(0.14), in: Capsule())
                                                .foregroundStyle(wfColor(wf.status))
                                            if let step = wf.currentStep, !step.isEmpty {
                                                Text("· \(step)")
                                                    .font(.caption)
                                                    .foregroundStyle(.secondary)
                                                    .lineLimit(1)
                                            }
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

                                // Visual multi-stage pipeline timeline
                                if !wf.steps.isEmpty {
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        HStack(spacing: 6) {
                                            ForEach(Array(wf.steps.enumerated()), id: \.element.id) { idx, step in
                                                if idx > 0 {
                                                    Image(systemName: "arrow.right")
                                                        .font(.system(size: 9, weight: .semibold))
                                                        .foregroundStyle(.tertiary)
                                                }
                                                HStack(spacing: 6) {
                                                    Image(systemName: stepIcon(step.status))
                                                        .font(.system(size: 11))
                                                        .foregroundStyle(wfColor(step.status))
                                                    VStack(alignment: .leading, spacing: 1) {
                                                        Text(step.label)
                                                            .font(.system(size: 11.5, weight: .medium))
                                                            .lineLimit(1)
                                                        if let detail = step.detail, !detail.isEmpty {
                                                            Text(detail)
                                                                .font(.system(size: 9.5, design: .monospaced))
                                                                .foregroundStyle(.tertiary)
                                                                .lineLimit(1)
                                                        }
                                                    }
                                                }
                                                .padding(.horizontal, 9)
                                                .padding(.vertical, 5)
                                                .background(wfColor(step.status).opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                                .overlay(
                                                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                                                        .strokeBorder(wfColor(step.status).opacity(0.28), lineWidth: 0.7)
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                            .padding(13)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: 1040)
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
        case "failed", "error", "cancelled", "stopped": return .red
        case "skipped": return .secondary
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

    private func stepIcon(_ status: String) -> String {
        switch status.lowercased() {
        case "running", "starting": return "bolt.circle.fill"
        case "waiting", "paused": return "clock.fill"
        case "failed", "error", "cancelled", "stopped": return "xmark.circle.fill"
        case "skipped": return "forward.circle"
        default: return "checkmark.circle.fill"
        }
    }

    private func handleEvent(_ raw: String) {
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let rawRuns = (obj["runs"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]])
        guard let rawRuns else { return }
        items = rawRuns.compactMap { r in
            guard let id = (r["id"] as? String) ?? (r["runId"] as? String) else { return nil }
            let wfName = (r["workflow"] as? String) ?? (r["workflowName"] as? String) ?? (r["definitionName"] as? String) ?? ""
            let title = (r["title"] as? String) ?? (wfName.isEmpty ? "Workflow Run" : wfName)
            let status = (r["status"] as? String) ?? "unknown"
            let updatedAt = (r["updatedAt"] as? String) ?? ""
            let threadId = r["threadId"] as? String
            let currentStep = (r["currentStep"] as? String)
                ?? (r["activeStage"] as? String)
                ?? ((r["waitReason"] as? [String: Any])?["step"] as? String)
                ?? (r["detail"] as? String)
            let rawSteps = (r["steps"] as? [[String: Any]]) ?? (r["stages"] as? [[String: Any]]) ?? []
            let parsedSteps: [WorkflowStepNode] = rawSteps.enumerated().map { idx, st in
                let sid = (st["id"] as? String) ?? "\(id)-step-\(idx)"
                let label = (st["name"] as? String) ?? (st["label"] as? String) ?? (st["stepId"] as? String) ?? "Stage \(idx + 1)"
                let stStatus = (st["status"] as? String) ?? "completed"
                let detail = (st["duration"] as? String) ?? (st["model"] as? String) ?? (st["summary"] as? String)
                return WorkflowStepNode(id: sid, label: label, status: stStatus, detail: detail)
            }
            return WorkflowItem(
                id: id,
                title: title,
                status: status,
                workflowName: wfName,
                updatedAt: updatedAt,
                threadId: threadId,
                currentStep: currentStep,
                steps: parsedSteps
            )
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
        let scheduleType: String
        let intervalMinutes: Int
        let rawScheduleJson: String?
        let rawWorkspaceStrategyJson: String?
        let rawModelSelectionJson: String?
        let runtimeMode: String
        let interactionMode: String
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
                                            Text("· Next: \(SystemTimeFormatter.formatDateTime(next) ?? next)")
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
            let schedType = (schedObj?["type"] as? String) ?? "interval"
            let intervalMins: Int
            let schedLabel: String
            if schedType == "interval", let everyMs = (schedObj?["everyMs"] as? NSNumber)?.intValue {
                intervalMins = max(everyMs / 60_000, 1)
                schedLabel = intervalMins >= 60 ? "Every \(intervalMins / 60)h" : "Every \(intervalMins)m"
            } else {
                intervalMins = 60
                schedLabel = (t["cron"] as? String) ?? (t["scheduleLabel"] as? String) ?? schedType.replacingOccurrences(of: "_", with: " ").capitalized
            }
            let encodeJson: (Any?) -> String? = { val in
                guard let val,
                      JSONSerialization.isValidJSONObject(val),
                      let d = try? JSONSerialization.data(withJSONObject: val) else { return nil }
                return String(data: d, encoding: .utf8)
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
                scheduleType: schedType,
                intervalMinutes: intervalMins,
                rawScheduleJson: encodeJson(schedObj),
                rawWorkspaceStrategyJson: encodeJson(t["workspaceStrategy"]),
                rawModelSelectionJson: encodeJson(t["modelSelection"]),
                runtimeMode: (t["runtimeMode"] as? String) ?? "approval-required",
                interactionMode: (t["interactionMode"] as? String) ?? "default",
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
    @State private var preservedProviderDriver: String = ""
    @State private var modelSlug: String = ""
    @State private var intervalMinutes: Int
    @State private var overrideScheduleWithInterval: Bool
    @State private var runtimeMode: String
    @State private var enabled: Bool
    @State private var isSaving = false
    @State private var errorMsg: String?

    init(existing: ScheduledTasksView.TaskItem?) {
        self.existing = existing
        self._title = State(initialValue: existing?.name ?? "")
        self._prompt = State(initialValue: existing?.prompt ?? "")
        self._projectId = State(initialValue: existing?.projectId ?? "")
        let savedModel = Self.decodeJsonDict(existing?.rawModelSelectionJson)
        self._providerInstanceId = State(initialValue: (savedModel?["instanceId"] as? String) ?? "")
        self._modelSlug = State(initialValue: (savedModel?["model"] as? String) ?? "")
        self._preservedProviderDriver = State(initialValue: (savedModel?["provider"] as? String) ?? "")
        self._intervalMinutes = State(initialValue: existing?.intervalMinutes ?? 60)
        self._overrideScheduleWithInterval = State(initialValue: existing == nil || existing?.scheduleType == "interval")
        self._runtimeMode = State(initialValue: existing?.runtimeMode ?? "")
        self._enabled = State(initialValue: existing?.enabled ?? true)
    }

    private static func decodeJsonDict(_ json: String?) -> [String: Any]? {
        guard let json,
              let data = json.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return dict
    }

    private var presetIntervals: [Int] { [15, 30, 60, 360, 720, 1440] }

    private var enabledProviders: [FfiProviderEntry] {
        store.providers.filter { $0.enabled && !$0.models.isEmpty }
    }

    private var selectedProvider: FfiProviderEntry? {
        enabledProviders.first(where: { $0.instanceId == providerInstanceId })
    }

    private var hasValidProviderSelection: Bool {
        selectedProvider != nil || (existing != nil && !providerInstanceId.isEmpty)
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
                if let existing, !overrideScheduleWithInterval {
                    LabeledContent("Schedule") {
                        HStack(spacing: 8) {
                            Text(existing.schedule)
                                .foregroundStyle(.secondary)
                            Button("Switch to Interval…") {
                                overrideScheduleWithInterval = true
                            }
                            .buttonStyle(.borderless)
                            .controlSize(.small)
                        }
                    }
                } else {
                    Picker("Interval", selection: $intervalMinutes) {
                        if !presetIntervals.contains(intervalMinutes) {
                            Text("Every \(intervalMinutes) minutes").tag(intervalMinutes)
                        }
                        Text("Every 15 minutes").tag(15)
                        Text("Every 30 minutes").tag(30)
                        Text("Every 1 hour").tag(60)
                        Text("Every 6 hours").tag(360)
                        Text("Every 12 hours").tag(720)
                        Text("Every 24 hours").tag(1440)
                    }
                }
                Picker("Provider", selection: $providerInstanceId) {
                    if !providerInstanceId.isEmpty && !enabledProviders.contains(where: { $0.instanceId == providerInstanceId }) {
                        let knownDisplay = store.providers.first(where: { $0.instanceId == providerInstanceId })?.displayName ?? ""
                        let label = !knownDisplay.isEmpty
                            ? "\(knownDisplay) (unavailable)"
                            : (preservedProviderDriver.isEmpty ? "\(providerInstanceId) (unavailable)" : "\(preservedProviderDriver) (\(providerInstanceId))")
                        Text(label).tag(providerInstanceId)
                    }
                    ForEach(enabledProviders, id: \.instanceId) { p in
                        Text(p.displayName).tag(p.instanceId)
                    }
                }
                .onChange(of: providerInstanceId) { _, newValue in
                    if let models = enabledProviders.first(where: { $0.instanceId == newValue })?.models {
                        if !models.contains(where: { $0.slug == modelSlug }) {
                            modelSlug = models.first?.slug ?? ""
                        }
                    } else if let existingModel = Self.decodeJsonDict(existing?.rawModelSelectionJson),
                              (existingModel["instanceId"] as? String) == newValue,
                              let savedSlug = existingModel["model"] as? String,
                              !savedSlug.isEmpty {
                        modelSlug = savedSlug
                    }
                }
                if let p = selectedProvider {
                    Picker("Model", selection: $modelSlug) {
                        if !modelSlug.isEmpty, !p.models.contains(where: { $0.slug == modelSlug }) {
                            Text(modelSlug).tag(modelSlug)
                        }
                        ForEach(p.models, id: \.slug) { m in
                            Text(m.name).tag(m.slug)
                        }
                    }
                } else if !modelSlug.isEmpty {
                    Picker("Model", selection: $modelSlug) {
                        Text(modelSlug).tag(modelSlug)
                    }
                }
                Picker("Runtime Mode", selection: $runtimeMode) {
                    Text("Approval Required").tag("approval-required")
                    Text("Auto-Accept Edits").tag("auto-accept-edits")
                    Text("Auto").tag("auto")
                    Text("Full Access").tag("full-access")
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
                    .disabled(isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || projectId.isEmpty || !hasValidProviderSelection || modelSlug.isEmpty)
            }
        }
        .padding(20)
        .frame(width: 500)
        .onAppear {
            if projectId.isEmpty {
                projectId = store.sidebar.projects.first(where: { !$0.archived })?.id ?? ""
            }
            if runtimeMode.isEmpty {
                runtimeMode = existing?.runtimeMode ?? store.preferredDefaultRuntimeMode
            }
            if providerInstanceId.isEmpty {
                if let first = enabledProviders.first {
                    providerInstanceId = first.instanceId
                    modelSlug = first.models.first?.slug ?? ""
                }
            }
            if modelSlug.isEmpty, let firstSlug = selectedProvider?.models.first?.slug {
                modelSlug = firstSlug
            }
        }
    }

    private func save() {
        var modelPayload: [String: Any]
        if let provider = selectedProvider {
            modelPayload = [
                "provider": provider.driver,
                "instanceId": provider.instanceId,
                "model": modelSlug,
            ]
            if let existingModel = Self.decodeJsonDict(existing?.rawModelSelectionJson),
               (existingModel["instanceId"] as? String) == provider.instanceId,
               (existingModel["model"] as? String) == modelSlug,
               let options = existingModel["options"] {
                modelPayload["options"] = options
            }
        } else if let existingModel = Self.decodeJsonDict(existing?.rawModelSelectionJson),
                  (existingModel["instanceId"] as? String) == providerInstanceId {
            var preserved = existingModel
            preserved["instanceId"] = providerInstanceId
            preserved["model"] = modelSlug
            if (existingModel["model"] as? String) != modelSlug {
                preserved.removeValue(forKey: "options")
            }
            modelPayload = preserved
        } else {
            return
        }
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        isSaving = true
        errorMsg = nil

        let schedulePayload: [String: Any]
        if let existing, !overrideScheduleWithInterval,
           let preservedSchedule = Self.decodeJsonDict(existing.rawScheduleJson) {
            schedulePayload = preservedSchedule
        } else if let existing,
                  existing.scheduleType == "interval",
                  intervalMinutes == existing.intervalMinutes,
                  let preservedSchedule = Self.decodeJsonDict(existing.rawScheduleJson) {
            schedulePayload = preservedSchedule
        } else {
            schedulePayload = [
                "type": "interval",
                "everyMs": max(intervalMinutes, 1) * 60_000,
            ]
        }

        let strategyPayload = Self.decodeJsonDict(existing?.rawWorkspaceStrategyJson) ?? ["type": "root"]

        var payload: [String: Any] = [
            "commandId": "cmd:\(UUID().uuidString.lowercased())",
            "title": title.trimmingCharacters(in: .whitespacesAndNewlines),
            "prompt": prompt.trimmingCharacters(in: .whitespacesAndNewlines),
            "enabled": enabled,
            "schedule": schedulePayload,
            "projectId": projectId,
            "workspaceStrategy": strategyPayload,
            "modelSelection": modelPayload,
            "runtimeMode": runtimeMode.isEmpty ? store.preferredDefaultRuntimeMode : runtimeMode,
            "interactionMode": existing?.interactionMode ?? "default",
        ]
        if let existing {
            payload["id"] = existing.id
            payload["requireExisting"] = true
        }
        Task {
            do {
                _ = try await store.callRpc("scheduledTasks.upsert", payload: payload, environmentId: env, on: generation)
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
