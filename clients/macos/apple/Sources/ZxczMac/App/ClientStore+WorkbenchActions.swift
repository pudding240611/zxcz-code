import Foundation

struct GitRefItem: Identifiable, Hashable, Sendable {
    var id: String { name }
    let name: String
    let current: Bool
    let isDefault: Bool
    let isRemote: Bool
}

struct SlashCommandOption: Identifiable, Hashable, Sendable {
    enum Kind: String, Sendable {
        case builtIn
        case providerCommand
        case skill
    }
    let id: String
    let command: String       // without leading "/"
    let description: String
    let kind: Kind
    let providerName: String?

    var displayLabel: String { "/\(command)" }
}

struct LiveDiffPreviewResult: Sendable {
    let parsed: FfiParsedDiff
    let baseRef: String?
    let headRef: String?
    let title: String
    let truncated: Bool
    let incomplete: Bool
}

enum ChangesSourceMode: String, CaseIterable, Identifiable {
    case workingTree = "working-tree"
    case branchRange = "branch-range"
    case checkpoint = "checkpoint"

    var id: Self { self }

    var label: String {
        switch self {
        case .workingTree: return "Working Tree"
        case .branchRange: return "Branch"
        case .checkpoint: return "Checkpoint"
        }
    }
}

extension FfiModelSelectionOptionValue {
    var descriptor: ThreadModelOptionValue {
        switch self {
        case .text(let value): return .text(value)
        case .bool(let value): return .bool(value)
        }
    }
}

extension ThreadModelOptionDescriptor {
    var ffi: FfiModelSelectionOption {
        let ffiValue: FfiModelSelectionOptionValue
        switch value {
        case .text(let v): ffiValue = .text(value: v)
        case .bool(let v): ffiValue = .bool(value: v)
        }
        return FfiModelSelectionOption(id: id, value: ffiValue)
    }
}

extension FfiThreadModelSelection {
    var descriptor: ThreadModelSelectionDescriptor {
        ThreadModelSelectionDescriptor(
            instanceId: instanceId,
            provider: provider,
            model: model,
            options: options.map { ThreadModelOptionDescriptor(id: $0.id, value: $0.value.descriptor) }
        )
    }
}

extension FfiProviderEntry {
    var isReauthRequired: Bool {
        ProviderAuthHealth.isReauthRequired(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        )
    }

    var isHealthyAuthenticated: Bool {
        ProviderAuthHealth.isHealthyAuthenticated(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        )
    }

    var isExplicitAuthFailureState: Bool {
        ProviderAuthHealth.isExplicitAuthFailureState(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        )
    }

    var authMethodLabel: String? {
        ProviderAuthHealth.authMethodLabel(authType: authType, authLabel: authLabel)
    }

    var reauthDetailMessage: String? {
        ProviderAuthHealth.detailMessage(
            message: message,
            usageUnavailableMessage: usageUnavailableMessage,
            reauthRequired: isReauthRequired
        )
    }

    var authStatusKind: ProviderAuthStatusKind {
        ProviderAuthHealth.statusKind(
            driver: driver,
            enabled: enabled,
            installed: installed,
            status: status,
            authStatus: authStatus,
            authType: authType,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        )
    }

    var authStatusSummary: ProviderAuthSummary {
        ProviderAuthHealth.summary(
            driver: driver,
            enabled: enabled,
            installed: installed,
            status: status,
            authStatus: authStatus,
            authType: authType,
            authLabel: authLabel,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage,
            canAuthenticate: canAuthenticate,
            canInstall: canInstall,
            canLogout: canLogout
        )
    }

    var threadAuthNotice: ThreadProviderAuthNotice? {
        ProviderAuthHealth.threadAuthNotice(
            instanceId: instanceId,
            displayName: displayName,
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage,
            canAuthenticate: canAuthenticate
        )
    }

    var descriptor: ProviderCatalogDescriptor {
        ProviderCatalogDescriptor(
            instanceId: instanceId,
            driver: driver,
            displayName: displayName,
            enabled: enabled,
            models: models.map { model in
                ProviderModelDescriptor(
                    slug: model.slug,
                    name: model.name,
                    reasoningOptionId: model.reasoningOptionId,
                    reasoningOptions: model.reasoningOptions.map {
                        ThreadEffortChoice(
                            id: $0.id,
                            label: $0.label,
                            description: $0.description,
                            isDefault: $0.isDefault
                        )
                    },
                    excludedReasoningOptionIds: model.excludedReasoningOptionIds,
                    optionDescriptors: model.optionDescriptors.compactMap { od in
                        guard let kind = ProviderModelOptionDescriptor.Kind(rawValue: od.kind) else {
                            return nil
                        }
                        return ProviderModelOptionDescriptor(
                            id: od.id,
                            label: od.label,
                            description: od.description,
                            kind: kind,
                            role: od.role,
                            options: od.options.map {
                                ThreadEffortChoice(
                                    id: $0.id,
                                    label: $0.label,
                                    description: $0.description,
                                    isDefault: $0.isDefault
                                )
                            },
                            defaultTextValue: od.defaultTextValue,
                            defaultBoolValue: od.defaultBoolValue
                        )
                    }
                )
            }
        )
    }
}

extension ClientStore {
    // MARK: - Typed Core Execution Helper

    func runTypedCore<T: Sendable>(
        environmentId explicitEnvironmentId: String? = nil,
        on expectedGeneration: UUID? = nil,
        _ work: @escaping @Sendable (ZxczClientCore, String) throws -> T
    ) async throws -> T {
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        guard let activeEnv = activeProfile?.environmentId else {
            throw NSError(domain: "ZxczMac", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to a server."])
        }
        let env: String
        if let explicitEnvironmentId {
            guard activeEnv == explicitEnvironmentId else {
                throw CancellationError()
            }
            env = explicitEnvironmentId
        } else {
            env = activeEnv
        }
        let core = self.core
        let result = try await Task.detached(priority: .userInitiated) {
            try work(core, env)
        }.value
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        if let explicitEnvironmentId, activeProfile?.environmentId != explicitEnvironmentId {
            throw CancellationError()
        }
        return result
    }

    // MARK: - Project CRUD

    func createProject(title: String, workspaceRoot: String, createIfMissing: Bool) async throws {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedRoot = workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty, !trimmedRoot.isEmpty else {
            throw NSError(domain: "ZxczMac", code: 2, userInfo: [NSLocalizedDescriptionKey: "Project title and workspace path are required."])
        }
        try await runTypedCore { core, env in
            try core.createProject(
                environmentId: env,
                title: trimmedTitle,
                workspaceRoot: trimmedRoot,
                createIfMissing: createIfMissing
            )
        }
    }

    func createNewProject(name: String) async throws {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw NSError(domain: "ZxczMac", code: 2, userInfo: [NSLocalizedDescriptionKey: "Project name is required."])
        }
        try await runTypedCore { core, env in
            try core.createNewProject(environmentId: env, name: trimmed)
        }
    }

    func lookupSourceControlRepository(
        provider: String,
        repository: String
    ) async throws -> FfiSourceControlRepositoryInfo {
        let trimmedProvider = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedRepository = repository.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedProvider.isEmpty, !trimmedRepository.isEmpty else {
            throw NSError(
                domain: "ZxczMac",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Provider and repository name are required."]
            )
        }
        return try await runTypedCore { core, env in
            try core.lookupSourceControlRepository(
                environmentId: env,
                provider: trimmedProvider,
                repository: trimmedRepository
            )
        }
    }

    @discardableResult
    func startProjectClone(
        title: String,
        destinationPath: String,
        provider: String? = nil,
        repository: String? = nil,
        remoteUrl: String? = nil,
        cloneProtocol: String? = nil
    ) async throws -> FfiProjectCloneStartResult {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDestination = destinationPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty, !trimmedDestination.isEmpty else {
            throw NSError(
                domain: "ZxczMac",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Project name and destination path are required."]
            )
        }
        return try await runTypedCore { core, env in
            try core.startProjectClone(
                environmentId: env,
                title: trimmedTitle,
                destinationPath: trimmedDestination,
                provider: provider,
                repository: repository,
                remoteUrl: remoteUrl,
                protocol: cloneProtocol
            )
        }
    }

    func updateProject(projectId: String, title: String? = nil, pinned: Bool? = nil, archived: Bool? = nil) async throws {
        let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        try await runTypedCore { core, env in
            try core.updateProject(
                environmentId: env,
                projectId: projectId,
                title: trimmedTitle,
                pinned: pinned,
                archived: archived
            )
        }
    }

    func deleteProject(
        projectId: String,
        force: Bool = true,
        expectedThreadIds: [String]? = nil,
        snapshotSequence: UInt64? = nil,
        environmentId explicitEnvironmentId: String? = nil,
        on expectedGeneration: UUID? = nil
    ) async throws {
        try await runTypedCore(environmentId: explicitEnvironmentId, on: expectedGeneration) { core, env in
            try core.deleteProject(
                environmentId: env,
                projectId: projectId,
                force: force,
                expectedThreadIds: expectedThreadIds,
                snapshotSequence: snapshotSequence
            )
        }
    }

    func deleteProjectCompletely(
        project: FfiProjectRow,
        runStorageCleanup: Bool,
        expectedThreadIds: [String]? = nil,
        snapshotSequence: UInt64? = nil,
        environmentId explicitEnvironmentId: String? = nil,
        on expectedGeneration: UUID? = nil
    ) async throws {
        let targetEnv = explicitEnvironmentId ?? activeProfile?.environmentId
        let generation = expectedGeneration ?? connectionGeneration
        try await deleteProject(
            projectId: project.id,
            force: true,
            expectedThreadIds: expectedThreadIds,
            snapshotSequence: snapshotSequence,
            environmentId: targetEnv,
            on: generation
        )
        if runStorageCleanup {
            do {
                try await runTypedCore(environmentId: targetEnv, on: generation) { core, env in
                    try core.runStorageCleanup(environmentId: env)
                }
            } catch is CancellationError {
                return
            } catch {
                errorBanner = "Project deleted, but storage cleanup failed: \(Self.friendlyError(error))"
            }
        }
    }

    // MARK: - Thread CRUD & Runtime/Effort

    func renameThread(_ threadId: String, title: String) async throws {
        guard let env = activeProfile?.environmentId else { return }
        let core = self.core
        try await Task.detached(priority: .userInitiated) {
            try core.renameThread(environmentId: env, threadId: threadId, title: title)
        }.value
    }

    func regenerateThreadTitle(_ threadId: String) async throws {
        try await runTypedCore { core, env in
            try core.regenerateThreadTitle(environmentId: env, threadId: threadId)
        }
    }

    func interruptThreadRun(threadId: String, runId: String) async throws {
        try await runTypedCore { core, env in
            try core.interruptThreadRun(environmentId: env, threadId: threadId, runId: runId)
        }
    }

    func deleteThread(_ threadId: String) async throws {
        guard let env = activeProfile?.environmentId else { return }
        let generation = connectionGeneration
        let core = self.core
        try await Task.detached(priority: .userInitiated) {
            try core.deleteThread(environmentId: env, threadId: threadId)
        }.value
        guard connectionGeneration == generation, activeProfile?.environmentId == env else { return }
        clearDeletedPrimarySelection(threadId)
        clearDeletedSecondarySelection(threadId)
    }

    func snoozeThread(_ threadId: String, until date: Date) async throws {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let untilIso = iso.string(from: date)
        try await runTypedCore { core, env in
            try core.setThreadSnooze(environmentId: env, threadId: threadId, snoozedUntilIso: untilIso)
        }
    }

    func unsnoozeThread(_ threadId: String) async throws {
        try await runTypedCore { core, env in
            try core.clearThreadSnooze(environmentId: env, threadId: threadId)
        }
    }

    func markThreadUnread(_ threadId: String) async throws {
        try await runTypedCore { core, env in
            try core.markThreadUnread(environmentId: env, threadId: threadId)
        }
    }

    /// Instantly creates a new thread using server defaults (no modal dialog).
    /// Users can adjust model, mode, or effort right inside the chat composer.
    func quickCreateThread(projectId explicitProjectId: String? = nil) {
        let activeProjectId = selectedThreadId.flatMap { tid in
            sidebar.threads.first(where: { $0.id == tid })?.projectId
        }
        let targetProjectId = explicitProjectId
            ?? activeProjectId
            ?? sidebar.projects.first(where: { !$0.archived && !$0.workspaceRoot.isEmpty && $0.title.lowercased() != "no project" })?.id
            ?? sidebar.projects.first(where: { !$0.archived })?.id

        guard let projectId = targetProjectId else {
            showNewThreadSheet = true
            return
        }

        let enabledProviders = providers.filter { $0.enabled && !$0.models.isEmpty }
        var chosenProvider = enabledProviders.first
        var chosenModel = chosenProvider?.models.first

        if hasLoadedServerSettingsForActiveProfile,
           let defInst = decodedServerSettings.nestedString("defaultModelSelection", key: "instanceId"),
           let defModel = decodedServerSettings.nestedString("defaultModelSelection", key: "model"),
           let matchedProvider = enabledProviders.first(where: { $0.instanceId == defInst }),
           let matchedModel = matchedProvider.models.first(where: { $0.slug == defModel }) {
            chosenProvider = matchedProvider
            chosenModel = matchedModel
        }

        guard let provider = chosenProvider, let model = chosenModel else {
            showNewThreadSheet = true
            return
        }

        let defaultRuntime = preferredDefaultRuntimeMode
        let generation = connectionGeneration

        Task {
            do {
                try await launchNewThread(
                    on: generation,
                    projectId: projectId,
                    title: "New thread",
                    providerInstanceId: provider.instanceId,
                    driver: provider.driver,
                    model: model.slug,
                    runtimeMode: defaultRuntime,
                    interactionMode: "default",
                    initialMessage: nil
                )
                showGridMonitor = false
                mainDestination = .chat
            } catch {
                errorBanner = error.localizedDescription
            }
        }
    }

    func reusePromptInActiveComposer(_ text: String, secondary: Bool = false) {
        if secondary {
            guard let visit = secondaryComposer.visit else { return }
            editSecondaryDraft(text, on: visit)
        } else {
            guard let visit = composer.visit else { return }
            editDraft(text, on: visit)
        }
    }

    func resolveRollbackTarget(threadId: String, runId: String) -> FfiRollbackTarget? {
        guard let envId = activeProfile?.environmentId, !runId.isEmpty else { return nil }
        return core.resolveRollbackTarget(environmentId: envId, threadId: threadId, runId: runId)
    }

    func rollbackToCheckpoint(
        threadId: String,
        target: FfiRollbackTarget,
        restoreFiles: Bool,
        restoredPrompt: String,
        secondary: Bool = false
    ) {
        guard let envId = activeProfile?.environmentId else { return }
        let generation = connectionGeneration
        Task {
            do {
                try await runTypedCore(environmentId: envId, on: generation) { core, env in
                    try core.rollbackCheckpoint(
                        environmentId: env,
                        threadId: threadId,
                        scopeId: target.scopeId,
                        checkpointId: target.checkpointId,
                        restoreFiles: restoreFiles
                    )
                }
                guard connectionGeneration == generation, activeProfile?.environmentId == envId else { return }
                if !restoredPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    reusePromptInActiveComposer(restoredPrompt, secondary: secondary)
                }
                refreshActiveDiff()
            } catch {
                showPaneError(error.localizedDescription, secondary: secondary)
            }
        }
    }

    func forkThreadFromResponse(_ responseExcerpt: String, runId: String? = nil, secondary: Bool = false) {
        let sourceTid = secondary ? secondaryThreadId : selectedThreadId
        guard let tid = sourceTid,
              let targetEnv = activeProfile?.environmentId else {
            return
        }
        let sourceTitle = sidebar.threads.first(where: { $0.id == tid })?.title
            ?? (secondary ? secondaryThread?.title : activeThread?.title)
            ?? "Thread"
        let trimmed = responseExcerpt.trimmingCharacters(in: .whitespacesAndNewlines)
        let excerpt = String(trimmed.prefix(2400))
        let seedPrompt = excerpt.isEmpty
            ? ""
            : "Continuing in a forked thread from \"\(sourceTitle)\":\n\n> \(excerpt.replacingOccurrences(of: "\n", with: "\n> "))\n\n"
        let trimmedRunId = runId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveRunId = (trimmedRunId?.isEmpty == false) ? trimmedRunId : nil
        let newThreadId = UUID().uuidString.lowercased()
        let generation = connectionGeneration
        Task {
            do {
                try await runTypedCore(environmentId: targetEnv, on: generation) { core, env in
                    try core.forkThread(
                        environmentId: env,
                        sourceThreadId: tid,
                        targetThreadId: newThreadId,
                        title: "Fork: \(sourceTitle)",
                        runId: effectiveRunId,
                        sideChat: false
                    )
                }
                guard connectionGeneration == generation, activeProfile?.environmentId == targetEnv else { return }
                if !seedPrompt.isEmpty {
                    try? core.saveDraft(environmentId: targetEnv, threadId: newThreadId, text: seedPrompt)
                }
                showGridMonitor = false
                mainDestination = .chat
                if secondary {
                    if selectSecondaryThread(newThreadId, allowUnlisted: true) == nil {
                        if selectedThreadId == nil {
                            _ = selectThread(newThreadId)
                        } else if secondaryError == nil || secondaryError?.isEmpty == true {
                            showPaneError("Forked thread created, but split pane could not switch while disconnected or saving draft.", secondary: true)
                        }
                    }
                } else {
                    _ = selectThread(newThreadId)
                }
            } catch {
                showPaneError(error.localizedDescription, secondary: secondary)
            }
        }
    }

    /// Opens a child/subagent thread in the right-hand split pane so the parent/main thread
    /// remains visible on the left without navigating away.
    func openChildThread(_ childThreadId: String) {
        showGridMonitor = false
        mainDestination = .chat
        guard let primaryId = selectedThreadId ?? displayedSelectedThreadId else {
            _ = selectThread(childThreadId)
            return
        }
        if primaryId == childThreadId || secondaryThreadId == childThreadId {
            return
        }
        if selectSecondaryThread(childThreadId, allowUnlisted: true) == nil,
           secondaryThreadId != childThreadId {
            if secondaryError == nil || secondaryError?.isEmpty == true {
                showPaneError("Unable to open subagent in right pane while disconnected or saving draft.", secondary: true)
            }
        }
    }

    /// Returns the primary (left) pane to a parent thread, optionally keeping the child thread
    /// visible side-by-side in the right-hand split pane.
    func returnToParentThread(
        parentThreadId: String,
        currentChildId: String? = nil,
        keepChildOnRight: Bool = false
    ) {
        showGridMonitor = false
        mainDestination = .chat
        let generation = connectionGeneration
        let env = activeProfile?.environmentId
        let needsCloseSecondaryFirst = (secondaryThreadId == parentThreadId)
        Task { @MainActor in
            if needsCloseSecondaryFirst {
                await selectSecondaryThread(nil)?.value
            }
            guard connectionGeneration == generation, activeProfile?.environmentId == env else { return }
            await selectThread(parentThreadId)?.value
            guard connectionGeneration == generation, activeProfile?.environmentId == env else { return }
            if keepChildOnRight,
               let childId = currentChildId,
               childId != parentThreadId,
               selectedThreadId == parentThreadId {
                _ = selectSecondaryThread(childId, allowUnlisted: true)
            }
        }
    }

    func openRelatedThread(_ targetThreadId: String, secondary: Bool) {
        showGridMonitor = false
        mainDestination = .chat
        if secondary {
            if selectedThreadId == targetThreadId {
                showPaneError("That thread is already open in the primary pane.", secondary: true)
                return
            }
            if selectSecondaryThread(targetThreadId, allowUnlisted: true) == nil, secondaryThreadId != targetThreadId {
                if secondaryError == nil || secondaryError?.isEmpty == true {
                    showPaneError("Unable to open thread in split pane while disconnected or saving draft.", secondary: true)
                }
            }
        } else {
            if secondaryThreadId == targetThreadId {
                showPaneError("That thread is already open in the split pane.", secondary: false)
                return
            }
            _ = selectThread(targetThreadId)
        }
    }

    @discardableResult
    func setActiveThreadModelWithEffort(
        providerInstanceId: String,
        driver: String,
        model: String,
        reasoningEffort: ReasoningEffortLevel,
        effortOptionId: String? = nil,
        preservedOptions: [ThreadModelOptionDescriptor] = []
    ) -> Task<Void, Never>? {
        setActiveThreadModelWithEffort(
            providerInstanceId: providerInstanceId,
            driver: driver,
            model: model,
            effortValue: reasoningEffort.wireValue,
            effortOptionId: effortOptionId,
            preservedOptions: preservedOptions
        )
    }

    @discardableResult
    func setActiveThreadModelWithEffort(
        providerInstanceId: String,
        driver: String,
        model: String,
        effortValue: String?,
        effortOptionId: String? = nil,
        preservedOptions: [ThreadModelOptionDescriptor] = []
    ) -> Task<Void, Never>? {
        guard !isActiveThreadModelSwitchPending else { return nil }
        return setActiveThreadModel(
            providerInstanceId: providerInstanceId,
            driver: driver,
            model: model,
            reasoningEffort: effortValue,
            effortOptionId: effortOptionId,
            preservedOptions: preservedOptions.map(\.ffi)
        )
    }

    // MARK: - Rich Message Dispatch (Attachments + Queue/Steer)

    private static func isSteerRejectionMessage(_ raw: String) -> Bool {
        let lower = raw.lowercased()
        return lower.contains("steer")
            || lower.contains("not steerable")
            || lower.contains("no active run")
            || lower.contains("run_not_active")
            || lower.contains("already finished")
            || lower.contains("not running")
    }

    @discardableResult
    func retryOutboxItem(_ entry: ComposerOutboxEntry, secondary: Bool = false) -> Task<Void, Never>? {
        guard activeProfile?.environmentId == entry.environmentId else { return nil }
        let thread = secondary ? secondaryThread : activeThread
        let hasActiveRun = thread?.threadId == entry.threadId && thread?.activeRunId != nil
        let steerableRunId = thread?.threadId == entry.threadId ? thread?.steerableRunId : nil
        let dispatchMode: String
        let targetRunId: String?
        if entry.dispatchMode == "steer_active", let steerableRunId {
            dispatchMode = "steer_active"
            targetRunId = steerableRunId
        } else if hasActiveRun {
            dispatchMode = "queue_after_active"
            targetRunId = nil
        } else {
            dispatchMode = "start_immediately"
            targetRunId = nil
        }
        let generation = connectionGeneration
        discardOutboxItem(id: entry.id, threadId: entry.threadId)
        return Task {
            do {
                _ = try await self.sendRichMessage(
                    environmentId: entry.environmentId,
                    on: generation,
                    threadId: entry.threadId,
                    text: entry.text,
                    images: [],
                    dispatchMode: dispatchMode,
                    targetRunId: targetRunId
                )
            } catch {
                if self.connectionGeneration == generation,
                   self.activeProfile?.environmentId == entry.environmentId,
                   !(error is CancellationError) {
                    let friendly = Self.friendlyError(error)
                    self.stashOutboxItem(
                        environmentId: entry.environmentId,
                        threadId: entry.threadId,
                        text: entry.text,
                        dispatchMode: dispatchMode,
                        targetRunId: targetRunId,
                        failureReason: friendly
                    )
                    self.reportThreadError(
                        friendly,
                        for: ComposerDraftState.Origin(environment: entry.environmentId, thread: entry.threadId),
                        secondary: secondary
                    )
                }
            }
        }
    }

    @discardableResult
    func submitRichMessage(
        on visit: ComposerDraftState.Visit,
        dispatchMode: String,
        targetRunId: String?,
        secondary: Bool = false
    ) -> Task<Void, Never>? {
        let environmentId = visit.origin.environment
        guard activeProfile?.environmentId == environmentId else { return nil }
        guard let session = beginRichSend(on: visit, secondary: secondary) else { return nil }
        let origin = session.draft.visit.origin
        let threadId = origin.thread
        let text = session.draft.text
        let sendImages = session.images
        let generation = connectionGeneration
        return Task {
            guard self.connectionGeneration == generation,
                  self.activeProfile?.environmentId == environmentId else {
                self.finishRichSend(session, dispatched: false, draftCleared: false, secondary: secondary)
                return
            }
            do {
                try await self.flushRichSendDraft(session, secondary: secondary)
                guard self.connectionGeneration == generation,
                      self.activeProfile?.environmentId == environmentId else {
                    self.finishRichSend(session, dispatched: false, draftCleared: false, secondary: secondary)
                    return
                }
                let draftCleared: Bool
                do {
                    draftCleared = try await self.sendRichMessage(
                        environmentId: environmentId,
                        on: generation,
                        threadId: threadId,
                        text: text,
                        images: sendImages,
                        dispatchMode: dispatchMode,
                        targetRunId: targetRunId
                    )
                } catch {
                    // Auto-fallback: if steer_active was rejected (e.g. turn ended mid-flight), queue safely instead.
                    if dispatchMode == "steer_active",
                       !(error is CancellationError),
                       Self.isSteerRejectionMessage(error.localizedDescription),
                       self.connectionGeneration == generation,
                       self.activeProfile?.environmentId == environmentId {
                        draftCleared = try await self.sendRichMessage(
                            environmentId: environmentId,
                            on: generation,
                            threadId: threadId,
                            text: text,
                            images: sendImages,
                            dispatchMode: "queue_after_active",
                            targetRunId: nil
                        )
                    } else {
                        throw error
                    }
                }
                // Dispatch succeeded (server ACKed); honor the clear for this submission ID even after a reconnect.
                self.finishRichSend(session, dispatched: true, draftCleared: draftCleared, secondary: secondary)
            } catch {
                self.finishRichSend(session, dispatched: false, draftCleared: false, secondary: secondary)
                if self.connectionGeneration == generation,
                   self.activeProfile?.environmentId == environmentId,
                   !(error is CancellationError) {
                    let friendly = Self.friendlyError(error)
                    if sendImages.isEmpty && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        self.stashOutboxItem(
                            environmentId: environmentId,
                            threadId: threadId,
                            text: text,
                            dispatchMode: dispatchMode,
                            targetRunId: targetRunId,
                            failureReason: friendly
                        )
                    }
                    // Draft writes, attachment uploads (environment HTTP auth), and dispatch calls without
                    // an authoritative server provider ID stay unbound so they are never misattributed.
                    self.reportThreadError(
                        friendly,
                        for: origin,
                        secondary: secondary,
                        originProviderInstanceId: nil
                    )
                }
            }
        }
    }

    func sendRichMessage(
        environmentId: String,
        on generation: UUID,
        threadId: String,
        text: String,
        images: [PendingImageAttachment],
        dispatchMode: String,
        targetRunId: String?
    ) async throws -> Bool {
        guard connectionGeneration == generation,
              activeProfile?.environmentId == environmentId else {
            throw CancellationError()
        }
        let core = self.core
        let prepared = try await Task.detached(priority: .userInitiated) {
            try core.prepareRichMessage(
                environmentId: environmentId,
                threadId: threadId,
                text: text
            )
        }.value
        guard connectionGeneration == generation,
              activeProfile?.environmentId == environmentId else {
            throw CancellationError()
        }
        let messageId = "msg:\(UUID().uuidString.lowercased())"
        let attachJson: String
        if !images.isEmpty {
            // Upload image attachments via persistChatAttachments and arbitrary files via signed upload URLs off MainActor.
            attachJson = try await Task.detached(priority: .userInitiated) {
                var persistedItems: [[String: Any]] = []
                let imageOnly = images.filter { $0.kind == .image }
                let fileOnly = images.filter { $0.kind == .file }

                if !imageOnly.isEmpty {
                    let payloadJson = try PendingImageAttachment.encodePersistAttachmentsRequestJson(
                        threadId: threadId,
                        messageId: messageId,
                        images: imageOnly
                    )
                    let raw = try core.persistChatAttachments(
                        environmentId: environmentId,
                        payloadJson: payloadJson
                    )
                    let extractedJson = try PendingImageAttachment.extractPersistedAttachmentsJson(
                        from: raw,
                        expectedCount: imageOnly.count
                    )
                    if let data = extractedJson.data(using: .utf8),
                       let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
                        persistedItems.append(contentsOf: arr)
                    }
                }

                for (idx, file) in fileOnly.enumerated() {
                    let neutralName = PendingImageAttachment.neutralUploadFileName(
                        kind: .file,
                        mimeType: file.mimeType,
                        originalName: file.name,
                        index: idx + 1
                    )
                    let recordJson = try core.uploadChatAttachment(
                        environmentId: environmentId,
                        attachmentType: "file",
                        name: neutralName,
                        mimeType: file.mimeType,
                        data: file.data
                    )
                    guard let data = recordJson.data(using: .utf8),
                          let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                        throw PendingImageAttachment.UploadResponseError.invalidResponse
                    }
                    persistedItems.append(dict)
                }

                guard let encoded = try? JSONSerialization.data(withJSONObject: persistedItems, options: []),
                      let finalJson = String(data: encoded, encoding: .utf8) else {
                    throw PendingImageAttachment.UploadResponseError.invalidResponse
                }
                return finalJson
            }.value
        } else {
            attachJson = "[]"
        }

        guard connectionGeneration == generation,
              activeProfile?.environmentId == environmentId else {
            throw CancellationError()
        }

        return try await Task.detached(priority: .userInitiated) {
            try core.dispatchPreparedRichMessage(
                prepared: prepared,
                messageId: messageId,
                attachmentsJson: attachJson,
                dispatchMode: dispatchMode,
                targetRunId: targetRunId
            )
        }.value
    }

    // MARK: - Workspace Files & Live Git Diff / Branches

    func searchProjectFiles(
        cwd: String,
        query: String,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> [String] {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.searchProjectEntries(environmentId: env, cwd: cwd, query: query, limit: 15)
        }
    }

    func fetchLiveGitDiff(
        cwd: String,
        sourceKind: String,
        baseRef: String? = nil,
        ignoreWhitespace: Bool = false,
        environmentId explicitEnvironmentId: String? = nil,
        on expectedGeneration: UUID? = nil
    ) async throws -> LiveDiffPreviewResult {
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        guard let activeEnv = activeProfile?.environmentId else {
            throw NSError(domain: "ZxczMac", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to a server."])
        }
        let env: String
        if let explicitEnvironmentId {
            guard activeEnv == explicitEnvironmentId else {
                throw CancellationError()
            }
            env = explicitEnvironmentId
        } else {
            env = activeEnv
        }
        let core = self.core
        let preview = try await Task.detached(priority: .userInitiated) {
            try core.getDiffPreview(
                environmentId: env,
                cwd: cwd,
                sourceKind: sourceKind,
                baseRef: baseRef,
                ignoreWhitespace: ignoreWhitespace
            )
        }.value
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        if let explicitEnvironmentId, activeProfile?.environmentId != explicitEnvironmentId {
            throw CancellationError()
        }
        return LiveDiffPreviewResult(
            parsed: preview.parsed,
            baseRef: preview.baseRef,
            headRef: preview.headRef,
            title: preview.title,
            truncated: preview.truncated || preview.parsed.truncated,
            incomplete: preview.incomplete
        )
    }

    func fetchCheckpointTurns(
        for threadId: String,
        environmentId explicitEnvironmentId: String? = nil,
        on expectedGeneration: UUID? = nil
    ) async -> [FfiCheckpointTurn] {
        if let expectedGeneration, connectionGeneration != expectedGeneration { return [] }
        guard let env = explicitEnvironmentId ?? activeProfile?.environmentId else { return [] }
        let core = self.core
        let turns = await Task.detached(priority: .userInitiated) {
            core.listCheckpointTurns(environmentId: env, threadId: threadId)
        }.value
        if let expectedGeneration, connectionGeneration != expectedGeneration { return [] }
        return turns
    }

    func fetchTurnDiff(
        threadId: String,
        fromTurnCount: UInt64,
        toTurnCount: UInt64,
        ignoreWhitespace: Bool,
        environmentId explicitEnvironmentId: String? = nil,
        on expectedGeneration: UUID? = nil
    ) async throws -> FfiParsedDiff? {
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        guard let env = explicitEnvironmentId ?? activeProfile?.environmentId else {
            throw NSError(domain: "ZxczMac", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to a server."])
        }
        let core = self.core
        let parsed = try await Task.detached(priority: .userInitiated) {
            try core.getTurnDiff(
                environmentId: env,
                threadId: threadId,
                fromTurnCount: fromTurnCount,
                toTurnCount: toTurnCount,
                ignoreWhitespace: ignoreWhitespace
            )
        }.value
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        return parsed
    }

    func fetchFullThreadDiff(
        threadId: String,
        ignoreWhitespace: Bool,
        environmentId explicitEnvironmentId: String? = nil,
        on expectedGeneration: UUID? = nil
    ) async throws -> LoadedCheckpointDiff? {
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        guard let env = explicitEnvironmentId ?? activeProfile?.environmentId else {
            throw NSError(domain: "ZxczMac", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to a server."])
        }
        let workspaceRoot = self.workspaceRoot(for: threadId)
        let core = self.core
        let loaded = try await Task.detached(priority: .userInitiated) {
            try Self.loadCheckpointOrPreviewDiff(
                core: core,
                environmentId: env,
                threadId: threadId,
                workspaceRoot: workspaceRoot,
                ignoreWhitespace: ignoreWhitespace
            )
        }.value
        if let expectedGeneration, connectionGeneration != expectedGeneration {
            throw CancellationError()
        }
        return loaded
    }

    func fetchTurnItemDetail(
        threadId: String,
        itemId: String,
        environmentId explicitEnvironmentId: String? = nil
    ) async -> FfiTurnItemDetail? {
        guard let env = explicitEnvironmentId ?? activeProfile?.environmentId else { return nil }
        let core = self.core
        return await Task.detached(priority: .userInitiated) {
            try? core.getTurnItemDetail(
                environmentId: env,
                threadId: threadId,
                itemId: itemId
            )
        }.value
    }

    // MARK: - Persisted Per-Thread Scroll Anchor (#282)

    func loadThreadScrollAnchor(for threadId: String?) -> FfiScrollAnchor? {
        guard let threadId, let env = activeProfile?.environmentId else { return nil }
        return try? core.loadThreadScrollAnchor(environmentId: env, threadId: threadId)
    }

    func saveThreadScrollAnchor(for threadId: String?, anchorItemId: String?, pinnedToBottom: Bool) {
        guard let threadId, let env = activeProfile?.environmentId else { return }
        let core = self.core
        Task.detached(priority: .utility) {
            try? core.saveThreadScrollAnchor(
                environmentId: env,
                threadId: threadId,
                anchorItemId: anchorItemId,
                pinnedToBottom: pinnedToBottom
            )
        }
    }

    func fetchGitRefs(
        cwd: String,
        refKind: String? = nil,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async -> [GitRefItem] {
        do {
            return try await fetchGitRefsThrowing(cwd: cwd, refKind: refKind, environmentId: environmentId, on: generation)
        } catch {
            return []
        }
    }

    func fetchGitRefsThrowing(
        cwd: String,
        refKind: String? = nil,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> [GitRefItem] {
        let refs = try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.listGitRefs(environmentId: env, cwd: cwd, refKind: refKind)
        }
        return refs.map {
            GitRefItem(name: $0.name, current: $0.current, isDefault: $0.isDefault, isRemote: $0.isRemote)
        }
    }

    func switchGitRef(
        cwd: String,
        refName: String,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.switchGitRef(environmentId: env, cwd: cwd, refName: refName)
        }
    }

    func pullGit(
        cwd: String,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.pullGit(environmentId: env, cwd: cwd)
        }
    }

    func fetchVcsStatusLocal(
        cwd: String,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async -> VcsSubRepoDiscovery? {
        do {
            let status = try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
                try core.refreshVcsStatusLocal(environmentId: env, cwd: cwd)
            }
            return VcsSubRepoDiscovery(
                isRootRepo: status.isRepo,
                subRepos: status.subRepos.map {
                    VcsSubRepoSummary(
                        path: $0.path,
                        branch: $0.branch,
                        clean: $0.clean,
                        dirtyCount: Int($0.dirtyCount)
                    )
                },
                truncated: status.subReposTruncated,
                historySupported: status.subRepoHistorySupported,
                remoteRefsSupported: status.remoteRefsSupported ?? true
            )
        } catch {
            return nil
        }
    }

    // MARK: - Server Environment TimeZone (matches Web `server.getConfig -> environment.timeZone`)

    func refreshServerTimeZone(environmentId: String) {
        let generation = connectionGeneration
        Task {
            do {
                let overview = try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
                    try core.getServerConfigOverview(environmentId: env)
                }
                guard self.connectionGeneration == generation,
                      self.activeProfile?.environmentId == environmentId else { return }
                if let tz = overview.timeZone, !tz.isEmpty, self.serverTimeZone != tz {
                    self.serverTimeZone = tz
                    self.onServerTimeZoneUpdated?(tz)
                }
            } catch {
                // Non-fatal: keep existing or fallback timezone.
            }
        }
    }

    // MARK: - Provider Slash Commands & Skills (from server.getConfig)

    func fetchProviderSlashCommands(
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> [SlashCommandOption] {
        let targetEnv = environmentId ?? activeProfile?.environmentId
        let targetGen = generation ?? connectionGeneration
        let overview = try await runTypedCore(environmentId: targetEnv, on: targetGen) { core, env in
            try core.getServerConfigOverview(environmentId: env)
        }
        if self.connectionGeneration == targetGen,
           self.activeProfile?.environmentId == targetEnv,
           let tz = overview.timeZone, !tz.isEmpty,
           self.serverTimeZone != tz {
            self.serverTimeZone = tz
            self.onServerTimeZoneUpdated?(tz)
        }
        return overview.commandsAndSkills.map { item in
            SlashCommandOption(
                id: item.isSkill ? "skill:\(item.name)" : "provider:\(item.name)",
                command: item.name,
                description: item.description,
                kind: item.isSkill ? .skill : .providerCommand,
                providerName: item.providerName
            )
        }
    }

    // MARK: - Queued Runs & Real Slash Commands (#266)

    func cancelQueuedRun(threadId: String, runId: String, secondary: Bool = false) {
        guard let envId = activeProfile?.environmentId else { return }
        perform(on: connectionGeneration, { [core] in
            try core.cancelQueuedRun(environmentId: envId, threadId: threadId, runId: runId)
        }) { result in
            if case .failure(let err) = result {
                self.showPaneError(Self.friendlyError(err), secondary: secondary)
            }
        }
    }

    func editQueuedRun(threadId: String, runId: String, text: String, secondary: Bool = false, completed: (() -> Void)? = nil) {
        guard let envId = activeProfile?.environmentId else { return }
        perform(on: connectionGeneration, { [core] in
            try core.editQueuedRun(environmentId: envId, threadId: threadId, runId: runId, text: text)
        }) { result in
            switch result {
            case .success:
                completed?()
            case .failure(let err):
                self.showPaneError(Self.friendlyError(err), secondary: secondary)
            }
        }
    }

    func reorderQueuedRun(threadId: String, runId: String, beforeRunId: String?, secondary: Bool = false) {
        guard let envId = activeProfile?.environmentId else { return }
        perform(on: connectionGeneration, { [core] in
            try core.reorderQueuedRun(environmentId: envId, threadId: threadId, runId: runId, beforeRunId: beforeRunId)
        }) { result in
            if case .failure(let err) = result {
                self.showPaneError(Self.friendlyError(err), secondary: secondary)
            }
        }
    }

    func steerOrStartQueuedRun(threadId: String, queuedRunId: String, targetRunId: String?, secondary: Bool = false) {
        guard let envId = activeProfile?.environmentId else { return }
        perform(on: connectionGeneration, { [core] in
            if let targetRunId, !targetRunId.isEmpty {
                try core.promoteQueuedRunToSteer(
                    environmentId: envId,
                    threadId: threadId,
                    queuedRunId: queuedRunId,
                    targetRunId: targetRunId
                )
            } else {
                try core.startQueuedRun(environmentId: envId, threadId: threadId, runId: queuedRunId)
            }
        }) { result in
            if case .failure(let err) = result {
                self.showPaneError(Self.friendlyError(err), secondary: secondary)
            }
        }
    }

    func resumeThreadQueue(threadId: String, secondary: Bool = false) {
        guard let envId = activeProfile?.environmentId else { return }
        perform(on: connectionGeneration, { [core] in
            try core.resumeThreadQueue(environmentId: envId, threadId: threadId)
        }) { result in
            if case .failure(let err) = result {
                self.showPaneError(Self.friendlyError(err), secondary: secondary)
            }
        }
    }

    /// Forks the thread into a side chat opened in the second pane (`/side`, `/btw`).
    func startSideChat(fromThreadId sourceThreadId: String, prompt: String, secondary: Bool = false) {
        guard let targetEnv = activeProfile?.environmentId else { return }
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let newThreadId = UUID().uuidString.lowercased()
        let generation = connectionGeneration
        Task {
            do {
                try await runTypedCore(environmentId: targetEnv, on: generation) { core, env in
                    try core.forkThread(
                        environmentId: env,
                        sourceThreadId: sourceThreadId,
                        targetThreadId: newThreadId,
                        title: "Side chat",
                        runId: nil,
                        sideChat: true
                    )
                }
                guard connectionGeneration == generation, activeProfile?.environmentId == targetEnv else { return }
                if !trimmedPrompt.isEmpty {
                    try await runTypedCore(environmentId: targetEnv, on: generation) { core, env in
                        try core.dispatchCustomMessage(
                            environmentId: env,
                            threadId: newThreadId,
                            text: trimmedPrompt,
                            dispatchMode: "start_immediately",
                            targetRunId: nil,
                            freshContext: false
                        )
                    }
                    guard connectionGeneration == generation, activeProfile?.environmentId == targetEnv else { return }
                }
                showGridMonitor = false
                mainDestination = .chat
                if selectSecondaryThread(newThreadId, allowUnlisted: true) == nil {
                    if selectedThreadId == nil {
                        _ = selectThread(newThreadId)
                    } else {
                        showPaneError("Side chat created, but the second pane is busy.", secondary: secondary)
                    }
                }
            } catch {
                guard connectionGeneration == generation,
                      activeProfile?.environmentId == targetEnv,
                      !(error is CancellationError) else { return }
                showPaneError(Self.friendlyError(error), secondary: secondary)
            }
        }
    }

    /// Dispatches a message with explicit `freshContext` (armed by `/clear`) or custom transformed text (`/audit`).
    func dispatchCustomMessage(
        threadId: String,
        text: String,
        freshContext: Bool = false,
        runId: String? = nil,
        queueIfActive: Bool = false,
        secondary: Bool = false,
        onSuccess: (() -> Void)? = nil
    ) {
        guard let targetEnv = activeProfile?.environmentId else { return }
        let generation = connectionGeneration
        let modeName: String
        let targetRun: String?
        if let runId, !runId.isEmpty {
            if freshContext || queueIfActive {
                modeName = "queue_after_active"
                targetRun = nil
            } else {
                modeName = "steer_active"
                targetRun = runId
            }
        } else {
            modeName = "start_immediately"
            targetRun = nil
        }
        let origin = ComposerDraftState.Origin(environment: targetEnv, thread: threadId)
        Task {
            do {
                try await runTypedCore(environmentId: targetEnv, on: generation) { core, env in
                    try core.dispatchCustomMessage(
                        environmentId: env,
                        threadId: threadId,
                        text: text,
                        dispatchMode: modeName,
                        targetRunId: targetRun,
                        freshContext: freshContext
                    )
                }
                guard connectionGeneration == generation, activeProfile?.environmentId == targetEnv else { return }
                onSuccess?()
            } catch {
                guard connectionGeneration == generation,
                      activeProfile?.environmentId == targetEnv,
                      !(error is CancellationError) else { return }
                reportThreadError(
                    Self.friendlyError(error),
                    for: origin,
                    secondary: secondary,
                    originProviderInstanceId: nil
                )
            }
        }
    }

    func configuredCrossModelAuditReviewers() -> [(instanceId: String, model: String, optionsSummary: String?)] {
        guard hasLoadedServerSettingsForActiveProfile,
              let rawJson = serverSettingsJson,
              let data = rawJson.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let reviewers = root["crossModelReviewers"] as? [[String: Any]] else {
            return []
        }
        return reviewers.compactMap { entry in
            guard let model = entry["model"] as? String, !model.isEmpty else { return nil }
            let instanceId = (entry["instanceId"] as? String) ?? (entry["provider"] as? String) ?? ""
            guard !instanceId.isEmpty else { return nil }
            var optSummary: String?
            if let opts = entry["options"] as? [[String: Any]], !opts.isEmpty {
                let parts = opts.compactMap { opt -> String? in
                    guard let id = opt["id"] as? String, let val = opt["value"] else { return nil }
                    return "\(id)=\(val)"
                }
                if !parts.isEmpty { optSummary = parts.joined(separator: ", ") }
            }
            return (instanceId: instanceId, model: model, optionsSummary: optSummary)
        }
    }

    // MARK: - Profile Roaming & Peer Links

    func fetchProfileRoaming(
        profile: String? = nil,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> FfiProfileRoamingBundle {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.getProfileRoaming(environmentId: env, profile: profile)
        }
    }

    func saveProfileRoaming(
        profile: String,
        expectedRevision: UInt64,
        personalInstructions: String?,
        skills: [FfiRoamingSkill],
        mcpTemplates: [FfiRoamingMcpTemplate],
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> FfiProfileRoamingBundle {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.saveProfileRoaming(
                environmentId: env,
                profile: profile,
                expectedRevision: expectedRevision,
                personalInstructions: personalInstructions,
                skills: skills,
                mcpTemplates: mcpTemplates
            )
        }
    }

    func clearProfileRoaming(
        profile: String,
        expectedRevision: UInt64,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> FfiProfileRoamingBundle {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.clearProfileRoaming(
                environmentId: env,
                profile: profile,
                expectedRevision: expectedRevision
            )
        }
    }

    func pushProfileRoaming(
        profile: String,
        expectedRevision: UInt64,
        targetEnvironmentId: String,
        expectedTargetRevision: UInt64? = nil,
        forceOverwrite: Bool? = nil,
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> FfiProfileRoamingPushResult {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.pushProfileRoaming(
                environmentId: env,
                profile: profile,
                expectedRevision: expectedRevision,
                targetEnvironmentId: targetEnvironmentId,
                expectedTargetRevision: expectedTargetRevision,
                forceOverwrite: forceOverwrite
            )
        }
    }

    func fetchPeerLinks(
        environmentId: String? = nil,
        on generation: UUID? = nil
    ) async throws -> [FfiPeerLinkSummary] {
        try await runTypedCore(environmentId: environmentId, on: generation) { core, env in
            try core.listPeerLinks(environmentId: env)
        }
    }
}
