import SwiftUI

struct NewThreadSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    enum WorkspaceMode: String, CaseIterable, Identifiable {
        case local = "Local"
        case newWorktree = "New Worktree"
        case existingWorktree = "Existing Worktree"
        var id: Self { self }
    }

    @State private var projectId: String = ""
    @State private var workspaceMode: WorkspaceMode = .local
    @State private var baseRef: String = ""
    @State private var newBranchName: String = ""
    @State private var existingWorktreePath: String = ""
    @State private var availableRefs: [GitRefItem] = []
    @State private var isLoadingRefs: Bool = false
    @State private var refsWarning: String? = nil

    @State private var providerInstanceId: String = ""
    @State private var modelSlug: String = ""
    @State private var interactionMode: String = "default"
    @State private var runtimeMode: String = "approval-required"
    @State private var initialPrompt: String = ""
    @State private var errorMsg: String?
    @State private var isCreating: Bool = false
    @State private var work: Task<Void, Never>?
    @State private var refsRequestToken = UUID()
    @State private var refsTask: Task<Void, Never>?

    private var enabledProviders: [FfiProviderEntry] {
        store.providers.filter { $0.enabled && !$0.models.isEmpty }
    }

    private var selectedProvider: FfiProviderEntry? {
        enabledProviders.first(where: { $0.instanceId == providerInstanceId }) ?? enabledProviders.first
    }

    private var selectedProject: FfiProjectRow? {
        store.sidebar.projects.first(where: { $0.id == projectId })
    }

    private var projectExistingWorktrees: [String] {
        let paths = store.sidebar.threads
            .filter { $0.projectId == projectId && !$0.archived }
            .compactMap(\.worktreePath)
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return Array(Set(paths)).sorted()
    }

    var body: some View {
        let generation = store.connectionGeneration
        VStack(alignment: .leading, spacing: 14) {
            Text("New Thread")
                .font(.title2.bold())

            Form {
                Picker("Project", selection: $projectId) {
                    ForEach(store.sidebar.projects.filter { !$0.archived }, id: \.id) { p in
                        Text(p.title).tag(p.id)
                    }
                }
                .onChange(of: projectId) { _, _ in
                    loadProjectRefs()
                }
                .onChange(of: store.connectionGeneration) { _, _ in
                    loadProjectRefs()
                }

                Picker("Workspace", selection: $workspaceMode) {
                    ForEach(WorkspaceMode.allCases) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)

                if let refsWarning, workspaceMode != .local {
                    Label(refsWarning, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }

                if workspaceMode == .newWorktree {
                    HStack {
                        Picker("Base Branch", selection: $baseRef) {
                            if availableRefs.isEmpty {
                                Text(isLoadingRefs ? "Loading branches…" : "Unavailable").tag("")
                            } else {
                                ForEach(availableRefs) { ref in
                                    Text(ref.isRemote ? "\(ref.name) (remote)" : ref.name).tag(ref.name)
                                }
                            }
                        }
                        if isLoadingRefs {
                            ProgressView().controlSize(.small)
                        }
                    }
                    TextField("New branch name (optional)", text: $newBranchName, prompt: Text("Auto-generated if empty"))
                        .font(.system(.body, design: .monospaced))
                } else if workspaceMode == .existingWorktree {
                    if projectExistingWorktrees.isEmpty {
                        Text("No active worktrees found in this project.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Picker("Worktree", selection: $existingWorktreePath) {
                            ForEach(projectExistingWorktrees, id: \.self) { path in
                                Text((path as NSString).lastPathComponent).tag(path)
                            }
                        }
                    }
                }

                Picker("Provider", selection: $providerInstanceId) {
                    ForEach(enabledProviders, id: \.instanceId) { p in
                        Text(p.displayName).tag(p.instanceId)
                    }
                }
                .onChange(of: providerInstanceId) { _, _ in
                    modelSlug = selectedProvider?.models.first?.slug ?? ""
                }

                if let provider = selectedProvider {
                    Picker("Model", selection: $modelSlug) {
                        ForEach(provider.models, id: \.slug) { m in
                            Text(m.name).tag(m.slug)
                        }
                    }
                }

                Picker("Interaction Mode", selection: $interactionMode) {
                    Text("Default").tag("default")
                    Text("Plan").tag("plan")
                }

                Picker("Runtime Mode", selection: $runtimeMode) {
                    Text("Approval Required").tag("approval-required")
                    Text("Auto-Accept Edits").tag("auto-accept-edits")
                    Text("Auto").tag("auto")
                    Text("Full Access").tag("full-access")
                }

                TextField("Initial message (optional)", text: $initialPrompt, axis: .vertical)
                    .lineLimit(3...6)
            }
            .formStyle(.grouped)

            if let err = errorMsg {
                Text(err)
                    .font(.callout)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Create Thread") { create(on: generation) }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(!canCreate)
            }
        }
        .padding(20)
        .frame(width: 520)
        .onDisappear {
            work?.cancel()
            refsTask?.cancel()
            refsTask = nil
        }
        .onAppear {
            runtimeMode = store.preferredDefaultRuntimeMode
            if let preset = store.newThreadDefaultProjectId,
               store.sidebar.projects.contains(where: { $0.id == preset && !$0.archived }) {
                projectId = preset
                store.newThreadDefaultProjectId = nil
            } else {
                projectId = store.sidebar.projects.first(where: { !$0.archived })?.id ?? ""
            }
            if let first = enabledProviders.first {
                providerInstanceId = first.instanceId
                modelSlug = first.models.first?.slug ?? ""
            }
            loadProjectRefs()
        }
    }

    private var canCreate: Bool {
        guard !isCreating, !projectId.isEmpty, selectedProvider != nil, !modelSlug.isEmpty else {
            return false
        }
        switch workspaceMode {
        case .local:
            return true
        case .newWorktree:
            return !baseRef.isEmpty && refsWarning == nil
        case .existingWorktree:
            return !existingWorktreePath.isEmpty
        }
    }

    private func loadProjectRefs() {
        refsTask?.cancel()
        refsTask = nil
        let requestToken = UUID()
        refsRequestToken = requestToken
        let requestedProjectId = projectId
        let requestedGeneration = store.connectionGeneration
        let requestedEnv = store.activeProfile?.environmentId

        availableRefs = []
        baseRef = ""
        refsWarning = nil
        existingWorktreePath = projectExistingWorktrees.first ?? ""
        guard let cwd = selectedProject?.workspaceRoot, !cwd.isEmpty else {
            isLoadingRefs = false
            refsWarning = "This project has no local workspace root for branch/worktree selection."
            return
        }
        isLoadingRefs = true
        refsTask = Task {
            defer {
                if refsRequestToken == requestToken,
                   projectId == requestedProjectId,
                   store.connectionGeneration == requestedGeneration,
                   store.activeProfile?.environmentId == requestedEnv {
                    isLoadingRefs = false
                }
            }
            do {
                let res = try await store.callRpc(
                    "vcs.listRefs",
                    payload: [
                        "cwd": cwd,
                        "refKind": "all",
                    ],
                    environmentId: requestedEnv,
                    on: requestedGeneration
                )
                guard !Task.isCancelled,
                      refsRequestToken == requestToken,
                      projectId == requestedProjectId,
                      store.connectionGeneration == requestedGeneration,
                      store.activeProfile?.environmentId == requestedEnv else {
                    return
                }
                let rawRefs = res["refs"] as? [[String: Any]] ?? []
                let parsed: [GitRefItem] = rawRefs.compactMap { item in
                    guard let name = item["name"] as? String else { return nil }
                    return GitRefItem(
                        name: name,
                        current: (item["current"] as? Bool) ?? false,
                        isDefault: (item["isDefault"] as? Bool) ?? false,
                        isRemote: (item["isRemote"] as? Bool) ?? false
                    )
                }
                availableRefs = parsed
                baseRef = parsed.first(where: { $0.isDefault && !$0.isRemote })?.name
                    ?? parsed.first(where: { $0.current })?.name
                    ?? parsed.first?.name
                    ?? ""
                if parsed.isEmpty {
                    refsWarning = "No Git branches found in \(cwd). Worktree creation is unavailable."
                }
            } catch {
                guard !Task.isCancelled,
                      refsRequestToken == requestToken,
                      projectId == requestedProjectId,
                      store.connectionGeneration == requestedGeneration,
                      store.activeProfile?.environmentId == requestedEnv,
                      !(error is CancellationError) else {
                    return
                }
                refsWarning = "Git branch discovery unavailable for this workspace: \(error.localizedDescription)"
            }
        }
    }

    private func create(on generation: UUID) {
        guard generation == store.connectionGeneration, let provider = selectedProvider else { return }
        isCreating = true
        errorMsg = nil
        let prompt = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let env = store.activeProfile?.environmentId
        work = Task {
            defer { isCreating = false }
            guard !Task.isCancelled, generation == store.connectionGeneration, store.activeProfile?.environmentId == env else { return }
            do {
                if workspaceMode == .local {
                    try await store.launchNewThread(
                        on: generation, projectId: projectId,
                        title: "New thread",
                        providerInstanceId: provider.instanceId,
                        driver: provider.driver,
                        model: modelSlug,
                        runtimeMode: runtimeMode,
                        interactionMode: interactionMode,
                        initialMessage: prompt.isEmpty ? nil : prompt
                    )
                } else {
                    var strategy: [String: Any]
                    if workspaceMode == .newWorktree {
                        strategy = ["type": "worktree", "baseRef": baseRef]
                        let trimmedBranch = newBranchName.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmedBranch.isEmpty {
                            strategy["branch"] = trimmedBranch
                        }
                    } else {
                        strategy = ["type": "existing_worktree", "worktreePath": existingWorktreePath]
                    }
                    var payload: [String: Any] = [
                        "commandId": "cmd:\(UUID().uuidString.lowercased())",
                        "creationSource": "web",
                        "projectId": projectId,
                        "title": "New thread",
                        "generateTitle": true,
                        "modelSelection": [
                            "provider": provider.driver,
                            "instanceId": provider.instanceId,
                            "model": modelSlug,
                        ],
                        "runtimeMode": runtimeMode,
                        "interactionMode": interactionMode,
                        "workspaceStrategy": strategy,
                    ]
                    if !prompt.isEmpty {
                        payload["initialMessage"] = [
                            "messageId": "msg:\(UUID().uuidString.lowercased())",
                            "text": prompt,
                            "attachments": [],
                        ]
                    }
                    let res = try await store.callRpc("orchestration.launchThread", payload: payload, environmentId: env, on: generation)
                    guard !Task.isCancelled, generation == store.connectionGeneration, store.activeProfile?.environmentId == env else { return }
                    if let newTid = (res["threadId"] as? String) ?? ((res["thread"] as? [String: Any])?["id"] as? String) {
                        store.mainDestination = .chat
                        _ = store.selectThread(newTid)
                    }
                }
                guard !Task.isCancelled, generation == store.connectionGeneration, store.activeProfile?.environmentId == env else { return }
                dismiss()
            } catch {
                guard !Task.isCancelled, generation == store.connectionGeneration, store.activeProfile?.environmentId == env else { return }
                errorMsg = error.localizedDescription
            }
        }
    }
}
