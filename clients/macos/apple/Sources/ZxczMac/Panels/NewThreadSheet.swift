import SwiftUI

struct NewThreadSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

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
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                        .fill(theme.bgSubtle)
                        .frame(width: 26, height: 26)
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                Text("New Thread")
                    .font(AppTypography.windowTitle)
                    .foregroundStyle(theme.textPrimary)
                Spacer()
                Button {
                    dismiss()
                } label: {
                    Text("Esc")
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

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
                    ForEach(ThreadRuntimeMode.allCases) { mode in
                        Text(mode.menuLabel).tag(mode.rawValue)
                    }
                }

                TextField("Initial message (optional)", text: $initialPrompt, axis: .vertical)
                    .lineLimit(3...6)
            }
            .formStyle(.grouped)
            .scrollContentBackground(.hidden)
            .background(theme.canvas)

            if let err = errorMsg {
                Text(err)
                    .font(AppTypography.callout)
                    .foregroundStyle(theme.statusDangerText)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .buttonStyle(.bordered)
                Button("Create Thread") { create(on: generation) }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(!canCreate)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(theme.surface)
        }
        .frame(width: 520)
        .background(theme.canvas)
        .tint(theme.accent)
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
                let parsed = try await store.fetchGitRefsThrowing(
                    cwd: cwd,
                    refKind: "all",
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
                    let strategy: FfiLaunchWorkspaceStrategy
                    if workspaceMode == .newWorktree {
                        let trimmedBranch = newBranchName.trimmingCharacters(in: .whitespacesAndNewlines)
                        strategy = .worktree(baseRef: baseRef, branch: trimmedBranch.isEmpty ? nil : trimmedBranch)
                    } else {
                        strategy = .existingWorktree(worktreePath: existingWorktreePath, branch: nil)
                    }
                    let targetProjectId = projectId
                    let targetInstanceId = provider.instanceId
                    let targetDriver = provider.driver
                    let targetModel = modelSlug
                    let targetRuntime = runtimeMode
                    let targetInteraction = interactionMode
                    let initialMsg = prompt.isEmpty ? nil : prompt
                    let newTid = try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                        try core.launchThreadWithStrategy(
                            environmentId: activeEnv,
                            projectId: targetProjectId,
                            title: "New thread",
                            providerInstanceId: targetInstanceId,
                            driver: targetDriver,
                            model: targetModel,
                            runtimeMode: targetRuntime,
                            interactionMode: targetInteraction,
                            strategy: strategy,
                            initialMessage: initialMsg
                        )
                    }
                    guard !Task.isCancelled, generation == store.connectionGeneration, store.activeProfile?.environmentId == env else { return }
                    if let newTid {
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
