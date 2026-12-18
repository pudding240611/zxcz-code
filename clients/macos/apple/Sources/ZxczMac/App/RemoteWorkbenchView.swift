import AppKit
import SwiftUI
import UniformTypeIdentifiers

private extension WorkbenchSession {
    var label: LocalizedStringKey { self == .primary ? "Session 1" : "Session 2" }
}

private enum SessionSurface: String, CaseIterable, Identifiable {
    case conversation, changes
    var id: Self { self }
    var label: LocalizedStringKey { self == .conversation ? "Conversation" : "Changes" }
}

struct RemoteWorkbenchView: View {
    @Environment(ClientStore.self) private var store
    @Binding var compactSession: WorkbenchSession
    @State private var primarySurface: SessionSurface = .conversation
    @State private var secondarySurface: SessionSurface = .conversation
    @State private var primaryFileID: DiffFileID?
    @State private var secondaryFileID: DiffFileID?

    var body: some View {
        VStack(spacing: 0) {
            if let message = store.errorBanner {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                    Text(message).font(.callout).lineLimit(2)
                    Spacer()
                    Button("Reconnect") { store.reconnectNow() }
                        .controlSize(.small)
                    Button {
                        store.errorBanner = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss error")
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 9)
                .background(.orange.opacity(0.1))
            }

            GeometryReader { geometry in
                if store.secondaryThreadId == nil {
                    pane(.primary)
                } else if geometry.size.width >= 840 {
                    HStack(spacing: 0) {
                        pane(.primary)
                        Divider()
                        pane(.secondary)
                    }
                } else {
                    VStack(spacing: 0) {
                        CompactSessionPicker(
                            selection: $compactSession,
                            primary: WorkbenchSession.primary.summary(in: store),
                            secondary: WorkbenchSession.secondary.summary(in: store)
                        )
                        Divider()
                        pane(compactSession)
                    }
                }
            }
        }
        .onChange(of: store.selectedThreadId) { _, _ in
            primarySurface = .conversation
            primaryFileID = nil
            store.diffError = nil
            compactSession = .primary
        }
        .onChange(of: store.secondaryThreadId) { _, value in
            secondarySurface = .conversation
            secondaryFileID = nil
            store.secondaryDiffError = nil
            compactSession = value == nil ? .primary : .secondary
        }
    }

    private func pane(_ lane: WorkbenchSession) -> some View {
        WorkspaceSessionPane(
            lane: lane,
            surface: lane == .primary ? $primarySurface : $secondarySurface,
            selectedFileID: lane == .primary ? $primaryFileID : $secondaryFileID
        )
            .id(lane)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct WorkspaceSessionPane: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    let lane: WorkbenchSession
    @Binding var surface: SessionSurface
    @Binding var selectedFileID: DiffFileID?
    @State private var composerHeight: CGFloat = 28
    @State private var isDropTargeted: Bool = false
    @State private var popup = ComposerPopupState()
    @State private var mentionTask: Task<Void, Never>?
    @State private var providerSlashCommands: [SlashCommandOption] = []
    @State private var loadedSlashCommands = false
    @State private var slashCommandsTask: Task<Void, Never>?
    @State private var showTerminalDrawer: Bool = false
    @State private var showThreadFamilySheet: Bool = false
    @State private var runSpeed = RunSpeedTracker()

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isPrimary: Bool { lane == .primary }
    private var thread: FfiThreadDetailViewModel? { isPrimary ? store.activeThread : store.secondaryThread }
    private var threadId: String? { isPrimary ? store.selectedThreadId : store.secondaryThreadId }
    private var draft: ComposerDraftState { isPrimary ? store.composer : store.secondaryComposer }
    private var diff: FfiParsedDiff? { isPrimary ? store.activeDiff : store.secondaryDiff }
    private var diffError: String? { isPrimary ? store.diffError : store.secondaryDiffError }
    private var isLoadingDiff: Bool { isPrimary ? store.isLoadingDiff : store.isLoadingSecondaryDiff }

    private var sessionStatus: WorkbenchSession.Status { lane.summary(in: store).status }
    private var canAct: Bool { sessionStatus.canAct }

    var body: some View {
        VStack(spacing: 0) {
            if thread != nil || threadId != nil {
                header
                Divider().opacity(0.6)
            }
            let paneError = isPrimary ? store.primaryError : store.secondaryError
            if let error = paneError {
                HStack(spacing: 8) {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.caption)
                        .foregroundStyle(.orange)
                    Spacer()
                    Button {
                        if isPrimary { store.clearPrimaryError() } else { store.clearSecondaryError() }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss error")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(.orange.opacity(0.08))
            }
            if let thread, let visit = draft.visit {
                sessionBody(thread, visit: visit)
            } else if threadId != nil {
                if case .live = store.connectionState {
                    ProgressView("Loading conversation…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView("Conversation Unavailable", systemImage: "wifi.slash",
                                           description: Text("Waiting for the paired server."))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                ContentUnavailableView {
                    Label("Select a Conversation", systemImage: "bubble.left.and.bubble.right")
                } description: {
                    Text("Choose a thread from the sidebar or start a new one.")
                } actions: {
                    Button {
                        store.showNewThreadSheet = true
                    } label: {
                        Label("New Thread", systemImage: "square.and.pencil")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
                    .disabled(store.activeProfile == nil)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.bgApp)
        .tint(theme.accent)
        .onChange(of: surface, initial: true) { _, value in
            if value == .changes, canAct, diff == nil, diffError == nil, !isLoadingDiff { refreshDiff() }
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            slashCommandsTask?.cancel()
            slashCommandsTask = nil
            providerSlashCommands = []
            loadedSlashCommands = false
        }
        .onChange(of: canAct) { _, value in
            if value, surface == .changes, diff == nil, diffError == nil, !isLoadingDiff { refreshDiff() }
            if value, !loadedSlashCommands {
                loadSlashCommandsIfNeeded()
            }
        }
        .onAppear {
            if canAct, !loadedSlashCommands {
                loadSlashCommandsIfNeeded()
            }
        }
        .onDisappear {
            mentionTask?.cancel()
            mentionTask = nil
            slashCommandsTask?.cancel()
            slashCommandsTask = nil
        }
        .onChange(of: draft.visit, initial: true) { _, newVisit in
            runSpeed.reset(for: newVisit?.id.uuidString)
            mentionTask?.cancel()
            mentionTask = nil
            popup.reset(for: newVisit)
            isDropTargeted = false
        }
        .onChange(of: thread?.activeRunId, initial: true) { _, _ in
            observeRunSpeed()
        }
        .onChange(of: thread?.latestRunOutputChars ?? 0) { _, _ in
            observeRunSpeed()
        }
    }

    private var header: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    if let title = thread?.title, !title.isEmpty {
                        Text(verbatim: title)
                            .font(.system(size: 14.5, weight: .semibold))
                            .lineLimit(1)
                            .accessibilityAddTraits(.isHeader)
                    } else {
                        Text("Conversation")
                            .font(.system(size: 14.5, weight: .semibold))
                            .accessibilityAddTraits(.isHeader)
                    }
                    statusPill
                    telemetryHudPills
                }
                if !isPrimary {
                    HStack(spacing: 5) {
                        Text(lane.label)
                        Text("·")
                        Text(verbatim: store.activeProfile?.label ?? "—")
                    }
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            if thread != nil, store.workspaceRoot(for: threadId) != nil {
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showTerminalDrawer.toggle()
                    }
                } label: {
                    Image(systemName: "terminal")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(showTerminalDrawer ? theme.accent : Color.secondary)
                        .frame(width: 24, height: 22)
                        .background(showTerminalDrawer ? theme.accent.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .keyboardShortcut("j", modifiers: [.command])
                .help("Toggle Remote Terminal (⌘J)")
            }

            if thread != nil {
                Button {
                    showThreadFamilySheet = true
                } label: {
                    Image(systemName: "person.2")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 22)
                }
                .buttonStyle(.plain)
                .help("Subagents & Thread Family")
            }

            Picker("Session view", selection: $surface) {
                ForEach(SessionSurface.allCases) { item in
                    Text(item.label).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)
            .fixedSize()
            .disabled(thread == nil)

            if !isPrimary {
                let generation = store.connectionGeneration
                let expectedThreadId = threadId
                Button {
                    guard store.connectionGeneration == generation,
                          store.secondaryThreadId == expectedThreadId else { return }
                    store.selectSecondaryThread(nil)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 22, height: 22)
                        .background(Color(nsColor: .controlBackgroundColor), in: Circle())
                }
                .buttonStyle(.plain)
                .help("Close Second Session")
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(theme.bgHeader)
    }

    @ViewBuilder
    private var statusPill: some View {
        let state = sessionStatus
        let tint: Color = switch state {
        case .waiting, .notLive: .secondary
        case .attention: .orange
        case .active: theme.accent
        case .ready: theme.doneGreen
        }
        HStack(spacing: 4) {
            Circle()
                .fill(tint)
                .frame(width: 6, height: 6)
            Text(state.rawValue)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(tint.opacity(0.12), in: Capsule())
    }

    @ViewBuilder
    private var telemetryHudPills: some View {
        if let tps = runSpeed.liveTps, tps >= 0.5 {
            HStack(spacing: 4) {
                Image(systemName: "gauge.with.dots.needle.67percent")
                    .font(.system(size: 9.5))
                    .foregroundStyle(theme.accent)
                Text(String(format: "%.0f tok/s", tps))
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(.secondary)
                if let dur = runSpeed.lastTurnDurationSec, thread?.activeRunId == nil {
                    Text(String(format: "· %.1fs", dur))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(theme.bgSubtle, in: Capsule())
            .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.6))
            .help("Estimated token generation speed")
        }

        if let tel = store.hostTelemetry {
            Button {
                store.mainDestination = .usage
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "cpu")
                        .font(.system(size: 9.5))
                        .foregroundStyle(tel.cpuPercent >= 80 ? Color.red : Color.secondary)
                    Text(String(format: "%.0f%%", tel.cpuPercent))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                    if tel.rssBytes > 0 {
                        let mb = Double(tel.rssBytes) / 1_048_576.0
                        Text(mb >= 1024 ? String(format: "· %.1fG", mb / 1024.0) : String(format: "· %.0fM", mb))
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.6))
            }
            .buttonStyle(.plain)
            .help("Host CPU & Memory RSS (click to open Usage & Monitor)")
        }
    }

    @ViewBuilder
    private var modelMenuPill: some View {
        let visit = draft.visit
        let selection = thread?.modelSelection?.descriptor
        let providerDescriptors = store.providers.map(\.descriptor)
        if isPrimary, let thread, let visit {
            let modelDisplay = ThreadModelSelectionResolver.displayModelName(
                selection: selection,
                fallbackLabel: thread.modelLabel,
                providers: providerDescriptors
            )
            Menu {
                ForEach(store.providers.filter { $0.enabled && !$0.models.isEmpty }, id: \.instanceId) { provider in
                    Section(provider.displayName) {
                        ForEach(provider.models, id: \.slug) { model in
                            let selected = ThreadModelSelectionResolver.isSelected(
                                providerInstanceId: provider.instanceId,
                                driver: provider.driver,
                                modelSlug: model.slug,
                                in: selection
                            )
                            Button {
                                guard owns(visit), canAct, !selected else { return }
                                store.selectActiveThreadModel(
                                    providerInstanceId: provider.instanceId,
                                    driver: provider.driver,
                                    model: model.slug
                                )
                            } label: {
                                if selected {
                                    Label(model.name, systemImage: "checkmark")
                                } else {
                                    Text(model.name)
                                }
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "cpu")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                    Text(verbatim: modelDisplay)
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(!canAct)
        } else if selection != nil || thread?.modelLabel != nil {
            let modelDisplay = ThreadModelSelectionResolver.displayModelName(
                selection: selection,
                fallbackLabel: thread?.modelLabel,
                providers: providerDescriptors
            )
            HStack(spacing: 4) {
                Image(systemName: "cpu").font(.system(size: 10))
                Text(verbatim: modelDisplay).font(.system(size: 11.5)).lineLimit(1)
            }
            .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var modeTogglePill: some View {
        let visit = draft.visit
        if isPrimary, let thread, let visit {
            let isPlan = thread.interactionMode == "plan"
            let selection = thread.modelSelection?.descriptor
            let providerDescriptors = store.providers.map(\.descriptor)
            let modelTarget = ThreadModelSelectionResolver.resolveTarget(
                selection: selection,
                providers: providerDescriptors
            )
            let currentEffort = ThreadModelSelectionResolver.effort(
                from: selection,
                preferredOptionId: modelTarget?.effortOptionId,
                knownChoices: modelTarget?.reasoningOptions ?? [],
                excludedOptionIds: modelTarget?.excludedReasoningOptionIds ?? []
            )
            let effortChoices = ThreadModelSelectionResolver.effortMenuChoices(for: modelTarget)
            Button {
                guard owns(visit), canAct else { return }
                store.setActiveThreadInteractionMode(isPlan ? "default" : "plan")
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: isPlan ? "map" : "bolt.fill")
                        .font(.system(size: 10))
                    Text(isPlan ? "Plan" : "Build")
                        .font(.system(size: 11.5, weight: .medium))
                }
                .foregroundStyle(isPlan ? theme.accent : Color.secondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(isPlan ? theme.accent.opacity(0.14) : theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(isPlan ? theme.accent.opacity(0.35) : theme.borderSubtle, lineWidth: 0.7))
            }
            .buttonStyle(.plain)
            .disabled(!canAct)
            .help(isPlan ? "Switch to Build (Default) mode" : "Switch to Plan mode")

            Menu {
                ForEach(effortChoices) { choice in
                    let isChecked = choice.id.isEmpty
                        ? !currentEffort.isExplicit
                        : (currentEffort.rawValue?.caseInsensitiveCompare(choice.id) == .orderedSame
                            || currentEffort.level?.rawValue == choice.id)
                    Button {
                        guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending,
                              let target = modelTarget, target.supportsEffortEditing else { return }
                        store.setActiveThreadModelWithEffort(
                            providerInstanceId: target.providerInstanceId,
                            driver: target.driver,
                            model: target.model,
                            effortValue: choice.wireValue,
                            effortOptionId: target.effortOptionId,
                            preservedOptions: target.preservedOptions
                        )
                    } label: {
                        if isChecked {
                            Label("Effort: \(choice.label)", systemImage: "checkmark")
                        } else {
                            Text("Effort: \(choice.label)")
                        }
                    }
                }
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: "brain")
                        .font(.system(size: 10))
                        .foregroundStyle(currentEffort.isExplicit ? theme.accent : Color.secondary)
                    Text(verbatim: currentEffort.label)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(currentEffort.isExplicit ? theme.accent : Color.secondary)
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(!canAct || store.isActiveThreadModelSwitchPending || modelTarget?.supportsEffortEditing != true)
            .help("Reasoning Effort")

            let rMode = ThreadRuntimeMode.resolve(thread.runtimeMode)
            Menu {
                ForEach(ThreadRuntimeMode.allCases) { mode in
                    Button {
                        guard owns(visit), canAct else { return }
                        store.setActiveThreadRuntimeMode(mode.rawValue)
                    } label: {
                        if rMode == mode {
                            Label(mode.menuLabel, systemImage: "checkmark")
                        } else {
                            Label(mode.menuLabel, systemImage: mode.symbolName)
                        }
                    }
                }
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: rMode.symbolName)
                        .font(.system(size: 10))
                        .foregroundStyle(.secondary)
                    Text(rMode.pillLabel)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(!canAct)
            .help("Runtime Permission Mode")
        }
    }

    private func sessionBody(_ thread: FfiThreadDetailViewModel, visit: ComposerDraftState.Visit) -> some View {
        let generation = store.connectionGeneration
        return VStack(spacing: 0) {
            if !canAct || (surface == .conversation && thread.hasMoreHistory) {
                HStack {
                    if !canAct { Text("Not live. Actions are paused.") }
                    Spacer()
                    if surface == .conversation && thread.hasMoreHistory { Text("Recent messages") }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
            }

            switch surface {
            case .conversation:
                TranscriptTableView(
                    rowStore: isPrimary ? store.activeThreadRows : store.secondaryThreadRows,
                    core: store.core
                )
                .equatable()
                .id(visit)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .changes:
                let resolvedWorkspaceRoot = store.workspaceRoot(for: threadId)
                InlineThreadChanges(
                    workspaceRoot: resolvedWorkspaceRoot,
                    initialBranch: store.threadBranch(for: threadId),
                    checkpointDiff: diff,
                    isLoadingCheckpoint: isLoadingDiff,
                    canRefresh: canAct,
                    checkpointErrorMessage: diffError,
                    refreshCheckpoint: { if owns(visit) { refreshDiff() } },
                    selectedFileID: $selectedFileID
                )
                .id("\(visit.id.uuidString):\(resolvedWorkspaceRoot ?? "")")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            if thread.pendingRequests.count > 1 {
                ScrollView {
                    VStack(spacing: 8) {
                        ForEach(thread.pendingRequests, id: \.requestId) { request in
                            approval(request, visit: visit, generation: generation)
                        }
                    }
                }
                .frame(maxHeight: 150)
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
            } else if let request = thread.pendingRequests.first {
                approval(request, visit: visit, generation: generation)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
            }

            composer(visit, runId: thread.activeRunId)

            if showTerminalDrawer, let tid = threadId, let checkout = store.checkoutTarget(for: tid) {
                TerminalDrawerView(
                    threadId: tid,
                    cwd: checkout.path,
                    worktreePath: checkout.isWorktree ? checkout.path : nil
                ) {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showTerminalDrawer = false
                    }
                }
            }
        }
        .sheet(isPresented: $showThreadFamilySheet) {
            if let tid = threadId {
                ThreadFamilySheet(threadId: tid).environment(store)
            }
        }
    }

    private func approval(_ request: FfiPendingRequestCard, visit: ComposerDraftState.Visit, generation: UUID) -> some View {
        ApprovalBannerView(
            request: request,
            enabled: canAct,
            respondApproval: { decision, feedback in
                guard owns(visit), canAct, store.connectionGeneration == generation else { return }
                if isPrimary {
                    store.respondApproval(threadId: request.threadId, requestId: request.requestId,
                                          decision: decision, feedback: feedback, on: generation)
                } else {
                    store.respondSecondaryApproval(threadId: request.threadId, requestId: request.requestId,
                                                   decision: decision, feedback: feedback, on: generation)
                }
            },
            respondUserInput: { answers, done in
                guard owns(visit), canAct, store.connectionGeneration == generation else { done(); return }
                if isPrimary {
                    store.respondUserInput(threadId: request.threadId, requestId: request.requestId,
                                           answers: answers, on: generation, finished: done)
                } else {
                    store.respondSecondaryUserInput(threadId: request.threadId, requestId: request.requestId,
                                                    answers: answers, on: generation, finished: done)
                }
            },
            dismissUserInput: { done in
                guard owns(visit), canAct, store.connectionGeneration == generation else { done(); return }
                if isPrimary {
                    store.dismissUserInput(threadId: request.threadId, requestId: request.requestId,
                                           on: generation, finished: done)
                } else {
                    store.dismissSecondaryUserInput(threadId: request.threadId, requestId: request.requestId,
                                                    on: generation, finished: done)
                }
            }
        )
        .id(request.requestId)
    }

    private func composer(_ visit: ComposerDraftState.Visit, runId: String?) -> some View {
        let prefs = MacPreferences.shared
        let currentText = owns(visit) ? draft.text : ""
        let pendingImages = store.pendingAttachments(for: visit, secondary: !isPrimary)
        let sending = draft.isSending || store.isRichSending(secondary: !isPrimary)
        let canSend = canAct && !sending && (!currentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingImages.isEmpty)
        let hint = prefs.sendWithCommandEnter ? "Message…  (/ commands · @ files · ⌘V image · ⌘↩ Send)" : "Message…  (/ commands · @ files · ⌘V image · ↩ Send)"
        let filteredSlash = filteredSlashCommands
        let activeMentionResults = popup.visit == visit ? popup.mentionResults : []
        let activePopupCount = !filteredSlash.isEmpty ? min(filteredSlash.count, 8) : min(activeMentionResults.count, 6)
        return VStack(alignment: .leading, spacing: 6) {
            if !filteredSlash.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(filteredSlash.prefix(8).enumerated()), id: \.element.id) { idx, item in
                        let selected = idx == min(popup.selectedIndex, activePopupCount - 1)
                        Button {
                            applySlashCommand(item, on: visit)
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: item.kind == .skill ? "sparkles" : (item.kind == .providerCommand ? "terminal" : "command"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(selected ? theme.accent : Color.secondary)
                                    .frame(width: 14)
                                Text(item.displayLabel)
                                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(.primary)
                                Text(item.description)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                if let provider = item.providerName {
                                    Text(provider)
                                        .font(.system(size: 10))
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(selected ? theme.accent.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(6)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderDefault, lineWidth: 0.7))
            } else if !activeMentionResults.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(activeMentionResults.prefix(6).enumerated()), id: \.element) { idx, path in
                        let fStyle = FileTypeStyle.forPath(path)
                        let selected = idx == min(popup.selectedIndex, activePopupCount - 1)
                        Button {
                            insertMention(path, on: visit)
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: fStyle.symbol)
                                    .font(.system(size: 11))
                                    .foregroundStyle(fStyle.color)
                                Text(path)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .lineLimit(1)
                                    .truncationMode(.head)
                                Spacer()
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(selected ? theme.accent.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(6)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderDefault, lineWidth: 0.7))
            }

            if !pendingImages.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(pendingImages) { img in
                            HStack(spacing: 6) {
                                if let nsImg = NSImage(data: img.data) {
                                    Image(nsImage: nsImg)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 28, height: 28)
                                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                }
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(img.name)
                                        .font(.system(size: 11, weight: .medium))
                                        .lineLimit(1)
                                    Text(img.formattedSize)
                                        .font(.system(size: 9.5))
                                        .foregroundStyle(.tertiary)
                                }
                                .frame(maxWidth: 120, alignment: .leading)
                                Button {
                                    store.removeAttachment(id: img.id, on: visit, secondary: !isPrimary)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 12))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 5)
                            .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }
                }
            }

            ZStack(alignment: .topLeading) {
                if currentText.isEmpty {
                    Text(sending ? "Sending…" : hint)
                        .font(.system(size: 13.5))
                        .foregroundStyle(.tertiary)
                        .padding(.leading, 5)
                        .padding(.top, 5)
                        .allowsHitTesting(false)
                }
                ComposerTextView(
                    text: Binding(
                        get: { owns(visit) ? draft.text : "" },
                        set: { text in
                            guard owns(visit) else { return }
                            if isPrimary { store.editDraft(text, on: visit) }
                            else { store.editSecondaryDraft(text, on: visit) }
                            updateCompletionTriggers(for: text, on: visit)
                        }
                    ),
                    measuredHeight: $composerHeight,
                    isEditable: !sending,
                    sendWithCommandEnter: prefs.sendWithCommandEnter,
                    minHeight: 28,
                    maxHeight: 160,
                    hasActivePopup: activePopupCount > 0,
                    onSubmit: { send(visit, runId: runId, queueIfActive: false) },
                    onPasteImageURLs: { urls in
                        loadImageURLs(urls, on: visit)
                    },
                    onPasteImageTiff: { tiff in
                        loadPasteboardTiff(tiff, on: visit)
                    },
                    onPopupMove: { delta in
                        popup.moveSelection(delta: delta, activeCount: activePopupCount)
                    },
                    onPopupAccept: {
                        if !filteredSlash.isEmpty {
                            let idx = min(popup.selectedIndex, filteredSlash.count - 1)
                            applySlashCommand(filteredSlash[idx], on: visit)
                        } else if !activeMentionResults.isEmpty {
                            let idx = min(popup.selectedIndex, activeMentionResults.count - 1)
                            insertMention(activeMentionResults[idx], on: visit)
                        }
                    },
                    onPopupDismiss: {
                        dismissPopups()
                    }
                )
                .id(visit)
                .frame(maxWidth: .infinity)
                .frame(height: composerHeight)
            }

            HStack(spacing: 6) {
                Button {
                    pickImages(for: visit)
                } label: {
                    Image(systemName: "photo.badge.plus")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .background(theme.bgSubtle, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canAct || sending)
                .help("Attach image (PNG, JPG, WebP, GIF)")

                modelMenuPill
                modeTogglePill
                Spacer(minLength: 6)
                if let runId {
                    Button(role: .destructive) {
                        guard owns(visit), canAct, thread?.activeRunId == runId else { return }
                        if isPrimary { store.interruptActiveRun() }
                        else { store.interruptSecondaryRun(on: visit, runId: runId) }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.fill").font(.system(size: 9.5))
                            Text("Stop").font(.system(size: 11.5, weight: .semibold))
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Color.red.opacity(0.16), in: Capsule())
                        .foregroundStyle(.red)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canAct)

                    Button {
                        send(visit, runId: runId, queueIfActive: true)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "text.append").font(.system(size: 10))
                            Text("Queue").font(.system(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(canSend ? Color.primary : Color.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(theme.bgSubtle, in: Capsule())
                        .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .help("Queue message to run after active turn finishes")
                }
                Button {
                    send(visit, runId: runId, queueIfActive: false)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.up").font(.system(size: 11, weight: .bold))
                        if runId != nil {
                            Text("Steer").font(.system(size: 11.5, weight: .semibold))
                        }
                    }
                    .foregroundStyle(canSend ? Color.white : Color.secondary)
                    .frame(minWidth: 26, minHeight: 26)
                    .padding(.horizontal, runId != nil ? 9 : 0)
                    .background(canSend ? theme.accent : theme.bgSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .help(runId == nil ? "Send message" : "Steer active run")
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(isDropTargeted ? theme.accent : theme.borderDefault, lineWidth: isDropTargeted ? 1.5 : 0.8)
        )
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
            let dropVisit = visit
            let secondaryPane = !isPrimary
            let targetStore = store
            for provider in providers {
                _ = provider.loadObject(ofClass: URL.self) { url, error in
                    Task {
                        let result: AttachmentImportResult
                        if let url {
                            result = await PendingImageAttachment.importFileURLs([url])
                        } else {
                            let reason = error?.localizedDescription ?? "dropped item is not a readable file URL"
                            result = AttachmentImportResult(
                                attachments: [],
                                failures: [.init(name: "dropped file", reason: reason)]
                            )
                        }
                        await MainActor.run {
                            targetStore.applyAttachmentImport(result, on: dropVisit, secondary: secondaryPane)
                        }
                    }
                }
            }
            return true
        }
        .shadow(color: .black.opacity(colorScheme == .dark ? 0.32 : 0.08), radius: 12, y: 4)
        .frame(maxWidth: 780)
        .padding(.horizontal, 24)
        .padding(.top, 2)
        .padding(.bottom, 14)
        .frame(maxWidth: .infinity)
    }

    private func pickImages(for visit: ComposerDraftState.Visit) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.allowedContentTypes = [.png, .jpeg, .webP, .gif]
        if panel.runModal() == .OK {
            loadImageURLs(panel.urls, on: visit)
        }
    }

    private func loadImageURLs(_ urls: [URL], on visit: ComposerDraftState.Visit) {
        guard !urls.isEmpty else { return }
        let secondaryPane = !isPrimary
        Task {
            let result = await PendingImageAttachment.importFileURLs(urls)
            store.applyAttachmentImport(result, on: visit, secondary: secondaryPane)
        }
    }

    private func loadPasteboardTiff(_ tiff: Data, on visit: ComposerDraftState.Visit) {
        let secondaryPane = !isPrimary
        Task {
            let result: AttachmentImportResult
            switch await PendingImageAttachment.importPasteboardTiff(tiff) {
            case .success(let img):
                result = AttachmentImportResult(attachments: [img], failures: [])
            case .failure(let failure):
                result = AttachmentImportResult(attachments: [], failures: [failure])
            }
            store.applyAttachmentImport(result, on: visit, secondary: secondaryPane)
        }
    }

    private var builtInSlashCommands: [SlashCommandOption] {
        [
            SlashCommandOption(id: "builtin:plan", command: "plan", description: "Switch to Plan mode", kind: .builtIn, providerName: nil),
            SlashCommandOption(id: "builtin:build", command: "build", description: "Switch to Build (Default) mode", kind: .builtIn, providerName: nil),
            SlashCommandOption(id: "builtin:compact", command: "compact", description: "Compact conversation context", kind: .builtIn, providerName: nil),
            SlashCommandOption(id: "builtin:clear", command: "clear", description: "Start a fresh session; earlier messages stay visible", kind: .builtIn, providerName: nil),
            SlashCommandOption(id: "builtin:audit", command: "audit", description: "Run a parallel cross-model code audit on current changes", kind: .builtIn, providerName: nil),
            SlashCommandOption(id: "builtin:side", command: "side", description: "Ask a side question in a new side chat", kind: .builtIn, providerName: nil),
            SlashCommandOption(id: "builtin:btw", command: "btw", description: "Same as /side", kind: .builtIn, providerName: nil),
            SlashCommandOption(id: "builtin:model", command: "model", description: "Switch response model for this thread", kind: .builtIn, providerName: nil),
        ]
    }

    private var filteredSlashCommands: [SlashCommandOption] {
        guard popup.visit == draft.visit, let q = popup.slashQuery else { return [] }
        let all = builtInSlashCommands + providerSlashCommands
        let trimmed = q.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.isEmpty { return all }
        return all.filter {
            $0.command.lowercased().contains(trimmed) || $0.description.lowercased().contains(trimmed)
        }
    }

    private func observeRunSpeed() {
        guard let thread, let visit = draft.visit, thread.threadId == visit.origin.thread else {
            runSpeed.reset(for: draft.visit?.id.uuidString)
            return
        }
        runSpeed.observe(
            threadId: visit.id.uuidString,
            activeRunId: thread.activeRunId,
            latestRunOutputChars: thread.latestRunOutputChars
        )
    }

    private func loadSlashCommandsIfNeeded() {
        guard !loadedSlashCommands, slashCommandsTask == nil,
              let envId = store.activeProfile?.environmentId else { return }
        let generation = store.connectionGeneration
        let secondaryPane = !isPrimary
        slashCommandsTask = Task {
            defer {
                if store.connectionGeneration == generation {
                    slashCommandsTask = nil
                }
            }
            do {
                let commands = try await store.fetchProviderSlashCommands(
                    environmentId: envId,
                    on: generation
                )
                guard !Task.isCancelled,
                      store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == envId else { return }
                providerSlashCommands = commands
                loadedSlashCommands = true
            } catch {
                guard !Task.isCancelled,
                      !(error is CancellationError),
                      store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == envId else { return }
                store.showPaneError(error.localizedDescription, secondary: secondaryPane)
            }
        }
    }

    private func dismissPopups() {
        mentionTask?.cancel()
        mentionTask = nil
        popup.dismiss()
    }

    private func updateCompletionTriggers(for text: String, on visit: ComposerDraftState.Visit) {
        mentionTask?.cancel()
        mentionTask = nil
        let cwd = store.workspaceRoot(for: visit.origin.thread)
        let action = popup.updateTriggers(for: text, on: visit, hasWorkspaceRoot: cwd != nil)
        guard let query = action.mentionSearchQuery, let token = action.token, let cwd else {
            return
        }
        let generation = store.connectionGeneration
        let environmentId = visit.origin.environment
        let secondaryPane = !isPrimary
        mentionTask = Task {
            try? await Task.sleep(nanoseconds: 140_000_000)
            guard !Task.isCancelled, owns(visit), store.connectionGeneration == generation else { return }
            do {
                let results = try await store.searchProjectFiles(
                    cwd: cwd,
                    query: query,
                    environmentId: environmentId,
                    on: generation
                )
                guard !Task.isCancelled, owns(visit), store.connectionGeneration == generation else { return }
                popup.applyMentionResults(results, for: visit, query: query, token: token)
            } catch {
                guard !Task.isCancelled,
                      !(error is CancellationError),
                      owns(visit),
                      store.connectionGeneration == generation,
                      popup.mentionToken == token else { return }
                store.showPaneError(error.localizedDescription, secondary: secondaryPane)
            }
        }
    }

    private func applySlashCommand(_ item: SlashCommandOption, on visit: ComposerDraftState.Visit) {
        guard owns(visit) else { return }
        dismissPopups()
        // Instant mode toggles for /plan and /build when typed at prompt start
        let current = draft.text
        if current.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
            if item.command == "plan" {
                if isPrimary { store.setActiveThreadInteractionMode("plan") }
                else { store.setSecondaryThreadInteractionMode("plan", on: visit) }
                if isPrimary { store.editDraft("", on: visit) } else { store.editSecondaryDraft("", on: visit) }
                return
            } else if item.command == "build" {
                if isPrimary { store.setActiveThreadInteractionMode("default") }
                else { store.setSecondaryThreadInteractionMode("default", on: visit) }
                if isPrimary { store.editDraft("", on: visit) } else { store.editSecondaryDraft("", on: visit) }
                return
            }
        }
        if let slashIdx = current.lastIndex(of: "/") {
            let prefix = String(current[..<slashIdx])
            let updated = "\(prefix)/\(item.command) "
            if isPrimary { store.editDraft(updated, on: visit) }
            else { store.editSecondaryDraft(updated, on: visit) }
        }
    }

    private func insertMention(_ path: String, on visit: ComposerDraftState.Visit) {
        guard owns(visit) else { return }
        let current = draft.text
        if let atIndex = current.lastIndex(of: "@") {
            let prefix = String(current[..<atIndex])
            let updated = "\(prefix)@\(path) "
            if isPrimary { store.editDraft(updated, on: visit) }
            else { store.editSecondaryDraft(updated, on: visit) }
        }
        dismissPopups()
    }

    private func owns(_ visit: ComposerDraftState.Visit) -> Bool {
        draft.visit == visit && threadId == visit.origin.thread &&
            store.activeProfile?.environmentId == visit.origin.environment
    }

    private func send(_ visit: ComposerDraftState.Visit, runId: String?, queueIfActive: Bool) {
        guard owns(visit), canAct else { return }
        dismissPopups()
        let secondaryPane = !isPrimary
        let pendingImages = store.pendingAttachments(for: visit, secondary: secondaryPane)
        // Use the rich path whenever images are attached or user explicitly chose Queue.
        if !pendingImages.isEmpty || (queueIfActive && runId != nil) {
            let mode = runId == nil ? "start_immediately" : (queueIfActive ? "queue_after_active" : "steer_active")
            store.submitRichMessage(
                on: visit,
                dispatchMode: mode,
                targetRunId: runId,
                secondary: secondaryPane
            )
            return
        }
        if isPrimary { store.sendCurrentMessage(on: visit) }
        else { store.sendSecondaryMessage(on: visit) }
    }

    private func refreshDiff() {
        if isPrimary { store.refreshActiveDiff() }
        else { store.refreshSecondaryDiff() }
    }
}
