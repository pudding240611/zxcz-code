import AppKit
import SwiftUI
import UniformTypeIdentifiers

private extension WorkbenchSession {
    var label: LocalizedStringKey { self == .primary ? "Session 1" : "Session 2" }
}

private enum SessionSurface: String, CaseIterable, Identifiable {
    case conversation, changes, files
    var id: Self { self }
    var label: LocalizedStringKey {
        switch self {
        case .conversation: return "Conversation"
        case .changes: return "Changes"
        case .files: return "Files"
        }
    }
}

struct RemoteWorkbenchView: View {
    @Environment(ClientStore.self) private var store
    @Binding var compactSession: WorkbenchSession
    var showSidebarToggle: Bool = false
    var onExpandSidebar: (() -> Void)? = nil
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
            selectedFileID: lane == .primary ? $primaryFileID : $secondaryFileID,
            showSidebarToggle: lane == .primary && showSidebarToggle,
            onExpandSidebar: lane == .primary ? onExpandSidebar : nil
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
    var showSidebarToggle: Bool = false
    var onExpandSidebar: (() -> Void)? = nil
    @State private var composerHeight: CGFloat = 28
    @State private var reasoningEffort: ReasoningEffortLevel = .auto
    @State private var isDropTargeted: Bool = false
    @State private var composerFocused: Bool = false
    @State private var composerHovered: Bool = false
    @State private var mentionResults: [String] = []
    @State private var mentionQuery: String? = nil
    @State private var mentionTask: Task<Void, Never>?
    @State private var slashQuery: String? = nil
    @State private var providerSlashCommands: [SlashCommandOption] = []
    @State private var loadedSlashCommands = false
    @State private var popupSelectedIndex: Int = 0
    @State private var showTerminalDrawer: Bool = false
    @State private var showThreadFamilySheet: Bool = false
    @State private var showTelemetryPopover: Bool = false
    @State private var showModelPopover: Bool = false
    @State private var findQuery: String = ""
    @State private var findMatchIndex: Int = 0
    @State private var findCaseSensitive: Bool = false
    @FocusState private var findFieldFocused: Bool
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
            if !isPrimary, let error = store.secondaryError {
                Label(error, systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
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
        .onChange(of: canAct) { _, value in
            if value, surface == .changes, diff == nil, diffError == nil, !isLoadingDiff { refreshDiff() }
            if value, !loadedSlashCommands {
                loadedSlashCommands = true
                Task { providerSlashCommands = await store.fetchProviderSlashCommands() }
            }
        }
        .onAppear {
            if canAct, !loadedSlashCommands {
                loadedSlashCommands = true
                Task { providerSlashCommands = await store.fetchProviderSlashCommands() }
            }
        }
        .onChange(of: threadId) { _, newThreadId in
            runSpeed.reset(for: newThreadId)
            mentionTask?.cancel()
            mentionQuery = nil
            mentionResults = []
            slashQuery = nil
        }
        .onChange(of: thread?.activeRunId, initial: true) { _, newRun in
            runSpeed.observe(
                threadId: threadId,
                activeRunId: newRun,
                latestRunOutputChars: thread?.latestRunOutputChars ?? 0
            )
        }
        .onChange(of: thread?.latestRunOutputChars ?? 0) { _, newChars in
            runSpeed.observe(
                threadId: threadId,
                activeRunId: thread?.activeRunId,
                latestRunOutputChars: newChars
            )
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            if showSidebarToggle, let onExpandSidebar {
                Button(action: onExpandSidebar) {
                    Image(systemName: "sidebar.left")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 26, height: 24)
                }
                .buttonStyle(.plain)
                .help("Show Sidebar")
            }

            HStack(spacing: 8) {
                Circle()
                    .trim(from: 0, to: thread?.activeRunId != nil ? 0.72 : 1.0)
                    .stroke(
                        thread?.activeRunId != nil ? theme.doneGreen : theme.accent.opacity(0.75),
                        style: StrokeStyle(lineWidth: 2, lineCap: .round)
                    )
                    .frame(width: 11, height: 11)

                if let title = thread?.title, !title.isEmpty {
                    Text(verbatim: title)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(.primary.opacity(0.95))
                        .lineLimit(1)
                        .accessibilityAddTraits(.isHeader)
                } else {
                    Text("Conversation")
                        .font(.system(size: 13.5, weight: .semibold))
                        .accessibilityAddTraits(.isHeader)
                }

                if !isPrimary {
                    Text(lane.label)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.bgSubtle, in: Capsule())
                }

                telemetryHudPills
            }

            Spacer(minLength: 8)

            if thread != nil, let checkoutCwd = store.workspaceRoot(for: threadId) {
                let row = store.sidebar.threads.first(where: { $0.id == threadId })
                GitActionsMenu(
                    cwd: checkoutCwd,
                    threadId: threadId,
                    projectId: row?.projectId,
                    initialBranch: store.threadBranch(for: threadId) ?? row?.branch,
                    onMutated: { refreshDiff() }
                )
            }

            if thread != nil {
                Button {
                    showThreadFamilySheet = true
                } label: {
                    Image(systemName: "person.2")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 26, height: 24)
                        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                }
                .buttonStyle(.plain)
                .help("Subagents & Thread Family")
            }

            // Custom sleek pill segmented switcher (Chat | Changes | Files)
            HStack(spacing: 2) {
                ForEach(SessionSurface.allCases) { item in
                    let active = surface == item
                    Button {
                        withAnimation(.easeInOut(duration: 0.14)) { surface = item }
                    } label: {
                        Text(item == .conversation ? "Chat" : item.label)
                            .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                            .foregroundStyle(active ? Color.primary : Color.secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(active ? theme.bgSubtle : Color.clear)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(2.5)
            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            .disabled(thread == nil)

            if thread != nil, store.workspaceRoot(for: threadId) != nil {
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showTerminalDrawer.toggle()
                    }
                } label: {
                    Image(systemName: "terminal")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(showTerminalDrawer ? theme.accent : Color.secondary)
                        .frame(width: 26, height: 24)
                        .background(showTerminalDrawer ? theme.accent.opacity(0.14) : theme.bgSurface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(showTerminalDrawer ? theme.accent.opacity(0.35) : theme.borderSubtle, lineWidth: 0.7))
                }
                .buttonStyle(.plain)
                .keyboardShortcut("j", modifiers: [.command])
                .help("Toggle Remote Terminal (⌘J)")
            }

            if !isPrimary {
                let generation = store.connectionGeneration
                let expectedThreadId = threadId
                Button {
                    guard store.connectionGeneration == generation,
                          store.secondaryThreadId == expectedThreadId else { return }
                    store.selectSecondaryThread(nil)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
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
        let subagents = thread?.subagents ?? []
        let runningSubagents = subagents.filter(\.isRunning)
        let currentRows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows
        let stepsMetrics = TurnStepsMetrics.compute(from: currentRows)
        let tel = thread?.telemetry
        let hasTelemetryOrExtras = (tel?.hasData == true) || stepsMetrics.latestTurnSteps > 0 || !subagents.isEmpty

        if hasTelemetryOrExtras, let tel {
            Button {
                showTelemetryPopover.toggle()
            } label: {
                HStack(spacing: 6) {
                    if !runningSubagents.isEmpty {
                        HStack(spacing: 3.5) {
                            Circle()
                                .fill(Color(hex: 0x3B82F6))
                                .frame(width: 5.5, height: 5.5)
                            Text(runningSubagents.count == 1 ? "1 agent" : "\(runningSubagents.count) agents")
                                .foregroundStyle(Color(hex: 0x60A5FA))
                        }
                    }
                    if let tps = tel.tps {
                        HStack(spacing: 3) {
                            Circle()
                                .fill(theme.doneGreen)
                                .frame(width: 5.5, height: 5.5)
                            Text("\(Int(tps.rounded())) tok/s")
                                .foregroundStyle(theme.doneGreen)
                        }
                    }
                    if let ttft = tel.ttftSeconds {
                        Text(String(format: "%.1fs", ttft))
                            .foregroundStyle(.secondary)
                    }
                    if let cache = tel.cacheHitPercent {
                        Text(String(format: "%.1f%%", cache))
                            .foregroundStyle(cache >= 50 ? theme.doneGreen : .secondary)
                    }
                    if tel.turnCostUsd != nil {
                        Text(tel.formattedCost)
                            .foregroundStyle(.secondary)
                    }
                    if stepsMetrics.latestTurnSteps > 0 {
                        Text(stepsMetrics.latestTurnSteps == 1 ? "1 step" : "\(stepsMetrics.latestTurnSteps) steps")
                            .foregroundStyle(.secondary)
                    }
                    if let ctxPct = tel.contextUsedPercent {
                        Text(String(format: "ctx %.1f%%", ctxPct))
                            .foregroundStyle(Color(hex: 0x38BDF8))
                    }
                }
                .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(theme.bgSurface, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .buttonStyle(.plain)
            .help("Click for Lineage, Live Speed, TTFT, Cache Hit, Turn Steps & Context Window")
            .popover(isPresented: $showTelemetryPopover, arrowEdge: .bottom) {
                ThreadTelemetryCard(
                    telemetry: tel,
                    steps: stepsMetrics,
                    subagents: subagents,
                    compact: false,
                    onOpenChildThread: { childId in
                        showTelemetryPopover = false
                        store.openRelatedThread(childId, secondary: !isPrimary)
                    },
                    onOpenFamilySheet: {
                        showTelemetryPopover = false
                        showThreadFamilySheet = true
                    }
                )
                .padding(12)
                .frame(width: 318)
                .background(theme.bgApp)
            }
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
        if isPrimary, let thread, let visit {
            let activeSelection = currentProviderAndModel(for: thread)
            let pillTitle: String = {
                let modelText = activeSelection?.model.name ?? thread.modelLabel ?? "Select Model"
                guard let provider = activeSelection?.provider else { return modelText }
                let siblingCount = store.providers.filter { $0.enabled && $0.driver == provider.driver }.count
                return siblingCount > 1 ? "\(provider.displayName) · \(modelText)" : modelText
            }()
            Button {
                showModelPopover.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "cpu")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                    Text(pillTitle)
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .buttonStyle(.plain)
            .disabled(!canAct)
            .popover(isPresented: $showModelPopover, arrowEdge: .top) {
                TwoColumnModelPickerPopover(
                    providers: store.providers.filter { $0.enabled && !$0.models.isEmpty },
                    currentProviderInstanceId: thread.providerInstanceId,
                    currentModelLabel: thread.modelLabel,
                    quotaAccounts: store.quotaAccounts,
                    allProviderInstanceIds: Set(store.providers.map(\.instanceId)),
                    onRefreshProviders: { store.refreshServerProviders() },
                    onSelect: { provider, model in
                        showModelPopover = false
                        guard owns(visit), canAct else { return }
                        store.setActiveThreadModel(
                            providerInstanceId: provider.instanceId,
                            driver: provider.driver,
                            model: model.slug
                        )
                    }
                )
            }
        } else if let model = thread?.modelLabel {
            HStack(spacing: 4) {
                Image(systemName: "cpu").font(.system(size: 10))
                Text(verbatim: model).font(.system(size: 11.5)).lineLimit(1)
            }
            .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var modeTogglePill: some View {
        let visit = draft.visit
        if isPrimary, let thread, let visit {
            let isPlan = thread.interactionMode == "plan"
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
                ForEach(ReasoningEffortLevel.allCases) { level in
                    Button {
                        reasoningEffort = level
                        if let currentModel = currentProviderAndModel(for: thread) {
                            store.setActiveThreadModelWithEffort(
                                providerInstanceId: currentModel.provider.instanceId,
                                driver: currentModel.provider.driver,
                                model: currentModel.model.slug,
                                reasoningEffort: level
                            )
                        }
                    } label: {
                        if reasoningEffort == level {
                            Label("Effort: \(level.label)", systemImage: "checkmark")
                        } else {
                            Text("Effort: \(level.label)")
                        }
                    }
                }
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: "brain")
                        .font(.system(size: 10))
                        .foregroundStyle(reasoningEffort == .auto ? Color.secondary : theme.accent)
                    Text(reasoningEffort.label)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(reasoningEffort == .auto ? Color.secondary : theme.accent)
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(!canAct)
            .help("Reasoning Effort")

            let rMode = thread.runtimeMode ?? store.preferredDefaultRuntimeMode
            Menu {
                Button { store.setThreadRuntimeMode("full-access", secondary: !isPrimary) } label: {
                    rMode == "full-access" ? Label("Full Access", systemImage: "checkmark") : Label("Full Access", systemImage: "lock.open")
                }
                Button { store.setThreadRuntimeMode("auto", secondary: !isPrimary) } label: {
                    rMode == "auto" ? Label("Auto", systemImage: "checkmark") : Label("Auto", systemImage: "bolt.shield")
                }
                Button { store.setThreadRuntimeMode("auto-accept-edits", secondary: !isPrimary) } label: {
                    rMode == "auto-accept-edits" ? Label("Auto-Accept Edits", systemImage: "checkmark") : Label("Auto-Accept Edits", systemImage: "pencil.and.outline")
                }
                Button { store.setThreadRuntimeMode("approval-required", secondary: !isPrimary) } label: {
                    rMode == "approval-required" ? Label("Approval Required", systemImage: "checkmark") : Label("Approval Required", systemImage: "hand.raised")
                }
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: Self.runtimeModeIcon(rMode))
                        .font(.system(size: 10))
                        .foregroundStyle(.secondary)
                    Text(Self.runtimeModeLabel(rMode))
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

    private static func runtimeModeLabel(_ mode: String) -> String {
        switch mode {
        case "full-access": return "Full"
        case "auto": return "Auto"
        case "auto-accept-edits": return "Edits"
        default: return "Ask"
        }
    }

    private static func runtimeModeIcon(_ mode: String) -> String {
        switch mode {
        case "full-access": return "shield.lefthalf.filled"
        case "auto": return "bolt.shield"
        case "auto-accept-edits": return "pencil.and.outline"
        default: return "hand.raised"
        }
    }

    private func currentProviderAndModel(for thread: FfiThreadDetailViewModel) -> (provider: FfiProviderEntry, model: FfiProviderModel)? {
        let label = thread.modelLabel ?? ""
        if let instanceId = thread.providerInstanceId,
           !instanceId.isEmpty,
           let exactProvider = store.providers.first(where: { $0.instanceId == instanceId }) {
            if let exactModel = exactProvider.models.first(where: {
                $0.slug == label || $0.name == label || label.hasSuffix("/\($0.slug)")
            }) {
                return (exactProvider, exactModel)
            }
            if !label.isEmpty {
                return (exactProvider, FfiProviderModel(slug: label, name: label))
            }
            if let firstModel = exactProvider.models.first {
                return (exactProvider, firstModel)
            }
        }
        for p in store.providers where p.enabled {
            for m in p.models {
                if label == m.slug || label == m.name || label.contains(m.slug) || label.contains(m.name) {
                    return (p, m)
                }
            }
        }
        if let p = store.providers.first(where: { $0.enabled && !$0.models.isEmpty }),
           let m = p.models.first {
            return (p, m)
        }
        return nil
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
                let matchingIds = transcriptFindMatches
                let activeMatchId: ExactItemID? = (isPrimary && store.showTranscriptFind && !matchingIds.isEmpty)
                    ? matchingIds[min(max(findMatchIndex, 0), matchingIds.count - 1)]
                    : nil
                let isRunLive: Bool = {
                    guard let st = thread.activeRunStatus?.lowercased() else { return false }
                    return st == "running" || st == "pending" || st == "waiting" || st == "starting" || st == "preparing" || st == "queued"
                }()
                TranscriptTableView(
                    rowStore: isPrimary ? store.activeThreadRows : store.secondaryThreadRows,
                    core: store.core,
                    highlightedRowId: activeMatchId,
                    isSecondary: !isPrimary,
                    isThreadRunLive: isRunLive,
                    groupWorkItems: true,
                    onReusePrompt: { text in
                        store.reusePromptInActiveComposer(text, secondary: !isPrimary)
                    },
                    onForkResponse: { content, runId in
                        store.forkThreadFromResponse(content, runId: runId, secondary: !isPrimary)
                    },
                    onOpenChildThread: { childThreadId in
                        store.openRelatedThread(childThreadId, secondary: !isPrimary)
                    },
                    formatTimestamp: { raw in
                        SystemTimeFormatter.formatClock(raw)
                    }
                )
                .equatable()
                .borderlessOverlayScrollbars()
                .id(visit)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .topTrailing) {
                    if isPrimary && store.showTranscriptFind {
                        transcriptFindBar(matchCount: matchingIds.count)
                            .padding(.top, 10)
                            .padding(.trailing, 18)
                            .transition(.opacity.combined(with: .move(edge: .top)))
                    }
                }
                .animation(.easeOut(duration: 0.14), value: store.showTranscriptFind)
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
                    selectedFileID: $selectedFileID,
                    onSendReview: { reviewMarkdown in
                        guard owns(visit) else { return }
                        if isPrimary { store.editDraft(reviewMarkdown, on: visit) }
                        else { store.editSecondaryDraft(reviewMarkdown, on: visit) }
                        surface = .conversation
                    }
                )
                .id("\(visit.id.uuidString):\(resolvedWorkspaceRoot ?? "")")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .files:
                if let resolvedWorkspaceRoot = store.workspaceRoot(for: threadId) {
                    WorkspaceFileBrowserView(cwd: resolvedWorkspaceRoot) { path in
                        let current = owns(visit) ? draft.text : ""
                        let sep = current.isEmpty || current.hasSuffix(" ") || current.hasSuffix("\n") ? "" : " "
                        let updated = "\(current)\(sep)@\(path) "
                        if isPrimary { store.editDraft(updated, on: visit) }
                        else { store.editSecondaryDraft(updated, on: visit) }
                        surface = .conversation
                    }
                    .id("\(visit.id.uuidString):files:\(resolvedWorkspaceRoot)")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView("Files Unavailable", systemImage: "folder", description: Text("This thread's project has no local workspace root."))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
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

            if thread.subagents.contains(where: \.isRunning) {
                LiveSubagentStripView(
                    subagents: thread.subagents,
                    onOpenChildThread: { childId in
                        store.openRelatedThread(childId, secondary: !isPrimary)
                    },
                    onOpenFamilySheet: {
                        showThreadFamilySheet = true
                    }
                )
                .frame(maxWidth: 780)
                .padding(.horizontal, 24)
                .padding(.bottom, 6)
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
                ThreadFamilySheet(threadId: tid, isSecondary: !isPrimary).environment(store)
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
        let activePopupCount = !filteredSlash.isEmpty ? min(filteredSlash.count, 8) : min(mentionResults.count, 6)
        return VStack(alignment: .leading, spacing: 6) {
            if !filteredSlash.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(filteredSlash.prefix(8).enumerated()), id: \.element.id) { idx, item in
                        let selected = idx == min(popupSelectedIndex, activePopupCount - 1)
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
            } else if !mentionResults.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(mentionResults.prefix(6).enumerated()), id: \.element) { idx, path in
                        let fStyle = FileTypeStyle.forPath(path)
                        let selected = idx == min(popupSelectedIndex, activePopupCount - 1)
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
                            updateCompletionTriggers(for: text)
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
                        guard activePopupCount > 0 else { return }
                        popupSelectedIndex = (popupSelectedIndex + delta + activePopupCount) % activePopupCount
                    },
                    onPopupAccept: {
                        if !filteredSlash.isEmpty {
                            let idx = min(popupSelectedIndex, filteredSlash.count - 1)
                            applySlashCommand(filteredSlash[idx], on: visit)
                        } else if !mentionResults.isEmpty {
                            let idx = min(popupSelectedIndex, mentionResults.count - 1)
                            insertMention(mentionResults[idx], on: visit)
                        }
                    },
                    onPopupDismiss: {
                        slashQuery = nil
                        mentionQuery = nil
                        mentionResults = []
                    },
                    onFocusChange: { focused in
                        withAnimation(.easeOut(duration: 0.14)) {
                            composerFocused = focused
                        }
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
        .padding(.horizontal, 14)
        .padding(.top, 11)
        .padding(.bottom, 10)
        .background(
            RoundedRectangle(cornerRadius: 15, style: .continuous)
                .fill(colorScheme == .dark ? Color(hex: 0x1D1E24) : theme.bgSurface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 15, style: .continuous)
                .strokeBorder(
                    isDropTargeted
                        ? AnyShapeStyle(theme.accent)
                        : composerFocused
                            ? AnyShapeStyle(
                                LinearGradient(
                                    colors: [
                                        theme.accent.opacity(0.62),
                                        theme.accent.opacity(0.28),
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                            )
                            : AnyShapeStyle(
                                LinearGradient(
                                    colors: colorScheme == .dark
                                        ? [
                                            Color.white.opacity(composerHovered ? 0.20 : 0.14),
                                            Color.white.opacity(composerHovered ? 0.10 : 0.065),
                                        ]
                                        : [
                                            Color.black.opacity(composerHovered ? 0.16 : 0.11),
                                            Color.black.opacity(composerHovered ? 0.11 : 0.08),
                                        ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                            ),
                    lineWidth: isDropTargeted ? 1.5 : (composerFocused ? 1.15 : 1.0)
                )
        )
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.12)) {
                composerHovered = hovering
            }
        }
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
            let dropVisit = visit
            let secondaryPane = !isPrimary
            let targetStore = store
            for provider in providers {
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    Task {
                        let loaded = await PendingImageAttachment.loadFromFileURLs([url])
                        guard !loaded.isEmpty else { return }
                        _ = await MainActor.run {
                            targetStore.appendAttachments(loaded, on: dropVisit, secondary: secondaryPane)
                        }
                    }
                }
            }
            return true
        }
        .shadow(
            color: composerFocused
                ? theme.accent.opacity(colorScheme == .dark ? 0.14 : 0.10)
                : Color.black.opacity(colorScheme == .dark ? 0.48 : 0.10),
            radius: composerFocused ? 18 : 22,
            y: composerFocused ? 6 : 10
        )
        .shadow(
            color: Color.black.opacity(colorScheme == .dark ? 0.30 : 0.06),
            radius: 5,
            y: 2
        )
        .overlay(alignment: .bottom) {
            let row = store.sidebar.threads.first(where: { $0.id == threadId })
            HStack(spacing: 8) {
                if let branch = row?.branch, !branch.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10))
                        Text(branch)
                            .font(.system(size: 11, design: .monospaced))
                    }
                    .foregroundStyle(.tertiary)
                }
                Spacer()
                Text(prefs.sendWithCommandEnter ? "⌘↩ Send · ↩ New line" : "↩ Send · ⇧↩ New line")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 6)
            .offset(y: 22)
        }
        .frame(maxWidth: 780)
        .padding(.horizontal, 24)
        .padding(.top, 4)
        .padding(.bottom, 30)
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
            let loaded = await PendingImageAttachment.loadFromFileURLs(urls)
            guard !loaded.isEmpty, owns(visit) else { return }
            store.appendAttachments(loaded, on: visit, secondary: secondaryPane)
        }
    }

    private func loadPasteboardTiff(_ tiff: Data, on visit: ComposerDraftState.Visit) {
        let secondaryPane = !isPrimary
        Task {
            guard let img = await PendingImageAttachment.loadFromPasteboardTiff(tiff),
                  owns(visit) else { return }
            store.appendAttachments([img], on: visit, secondary: secondaryPane)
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
        guard let q = slashQuery else { return [] }
        let all = builtInSlashCommands + providerSlashCommands
        let trimmed = q.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.isEmpty { return all }
        return all.filter {
            $0.command.lowercased().contains(trimmed) || $0.description.lowercased().contains(trimmed)
        }
    }

    private func updateCompletionTriggers(for text: String) {
        popupSelectedIndex = 0
        // 1. Check "/" slash command trigger (at start or after whitespace)
        if let slashIdx = text.lastIndex(of: "/") {
            let afterSlash = String(text[text.index(after: slashIdx)...])
            let validBoundary = slashIdx == text.startIndex || text[text.index(before: slashIdx)].isWhitespace
            if validBoundary && !afterSlash.contains(" ") && !afterSlash.contains("\n") && !afterSlash.contains("/") && afterSlash.count <= 48 {
                slashQuery = afterSlash
                mentionQuery = nil
                mentionResults = []
                return
            }
        }
        slashQuery = nil
        // 2. Otherwise check "@" file mention trigger
        updateMentionQuery(for: text)
    }

    private func applySlashCommand(_ item: SlashCommandOption, on visit: ComposerDraftState.Visit) {
        guard owns(visit) else { return }
        slashQuery = nil
        popupSelectedIndex = 0
        // Instant mode toggles for /plan and /build when typed at prompt start
        let current = draft.text
        if current.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
            if item.command == "plan" {
                store.setThreadInteractionMode("plan", secondary: !isPrimary)
                if isPrimary { store.editDraft("", on: visit) } else { store.editSecondaryDraft("", on: visit) }
                return
            } else if item.command == "build" {
                store.setThreadInteractionMode("default", secondary: !isPrimary)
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

    private func updateMentionQuery(for text: String) {
        mentionTask?.cancel()
        guard let cwd = store.workspaceRoot(for: threadId),
              let atIndex = text.lastIndex(of: "@") else {
            mentionQuery = nil
            mentionResults = []
            return
        }
        let afterAt = String(text[text.index(after: atIndex)...])
        guard !afterAt.contains(" "), !afterAt.contains("\n"), afterAt.count <= 64 else {
            mentionQuery = nil
            mentionResults = []
            return
        }
        if atIndex > text.startIndex {
            let before = text[text.index(before: atIndex)]
            if !before.isWhitespace {
                mentionQuery = nil
                mentionResults = []
                return
            }
        }
        mentionQuery = afterAt
        mentionTask = Task {
            try? await Task.sleep(nanoseconds: 140_000_000)
            guard !Task.isCancelled else { return }
            let results = await store.searchProjectFiles(cwd: cwd, query: afterAt)
            guard !Task.isCancelled else { return }
            mentionResults = results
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
        mentionQuery = nil
        mentionResults = []
    }

    private func owns(_ visit: ComposerDraftState.Visit) -> Bool {
        draft.visit == visit && threadId == visit.origin.thread &&
            store.activeProfile?.environmentId == visit.origin.environment
    }

    private func send(_ visit: ComposerDraftState.Visit, runId: String?, queueIfActive: Bool) {
        guard owns(visit), canAct else { return }
        mentionQuery = nil
        mentionResults = []
        let secondaryPane = !isPrimary
        let text = draft.text
        let pendingImages = store.pendingAttachments(for: visit, secondary: secondaryPane)
        // Use the rich path whenever images are attached or user explicitly chose Queue.
        if !pendingImages.isEmpty || (queueIfActive && runId != nil) {
            let mode = runId == nil ? "start_immediately" : (queueIfActive ? "queue_after_active" : "steer_active")
            store.submitRichMessage(
                on: visit,
                text: text,
                dispatchMode: mode,
                targetRunId: runId,
                secondary: secondaryPane
            )
            return
        }
        if isPrimary { store.sendCurrentMessage(on: visit) }
        else { store.sendSecondaryMessage(on: visit) }
    }

    private var transcriptFindMatches: [ExactItemID] {
        guard isPrimary, store.showTranscriptFind else { return [] }
        let raw = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return [] }
        let options: String.CompareOptions = findCaseSensitive ? [] : [.caseInsensitive]
        let rows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows
        return rows.compactMap { model in
            let r = model.row
            let hit = (r.text?.range(of: raw, options: options) != nil)
                || (r.detail?.range(of: raw, options: options) != nil)
                || (r.title?.range(of: raw, options: options) != nil)
            return hit ? model.exactId : nil
        }
    }

    private func transcriptFindBar(matchCount: Int) -> some View {
        let hasQuery = !findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(spacing: 8) {
            HStack(spacing: 4) {
                TextField("Find", text: $findQuery)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .focused($findFieldFocused)
                    .frame(width: 170)
                    .onChange(of: findQuery) { _, _ in findMatchIndex = 0 }
                    .onChange(of: findCaseSensitive) { _, _ in findMatchIndex = 0 }
                    .onSubmit {
                        guard matchCount > 0 else { return }
                        findMatchIndex = (findMatchIndex + 1) % matchCount
                    }

                Button {
                    findCaseSensitive.toggle()
                } label: {
                    Text("Aa")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(findCaseSensitive ? Color.white : Color.secondary)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 2)
                        .background(
                            findCaseSensitive ? theme.accent : Color.clear,
                            in: RoundedRectangle(cornerRadius: 4, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
                .help("Match Case")
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(colorScheme == .dark ? Color(hex: 0x16171C) : Color(nsColor: .textBackgroundColor))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(findFieldFocused ? theme.accent.opacity(0.7) : theme.borderDefault, lineWidth: 0.9)
            )

            Text(
                !hasQuery
                    ? "No results"
                    : (matchCount > 0 ? "\(min(findMatchIndex + 1, matchCount)) of \(matchCount)" : "No results")
            )
            .font(.system(size: 11.5).monospacedDigit())
            .foregroundStyle(hasQuery && matchCount == 0 ? Color.red.opacity(0.9) : Color.secondary)
            .frame(minWidth: 56, alignment: .leading)
            .lineLimit(1)

            HStack(spacing: 2) {
                Button {
                    guard matchCount > 0 else { return }
                    findMatchIndex = (findMatchIndex - 1 + matchCount) % matchCount
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(matchCount > 0 ? Color.primary.opacity(0.85) : Color.secondary.opacity(0.4))
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(matchCount == 0)
                .help("Previous Match")

                Button {
                    guard matchCount > 0 else { return }
                    findMatchIndex = (findMatchIndex + 1) % matchCount
                } label: {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(matchCount > 0 ? Color.primary.opacity(0.85) : Color.secondary.opacity(0.4))
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(matchCount == 0)
                .help("Next Match")

                Button {
                    findQuery = ""
                    store.showTranscriptFind = false
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.escape, modifiers: [])
                .help("Close (Esc)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(colorScheme == .dark ? Color(hex: 0x202229) : theme.bgSurface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(theme.borderDefault, lineWidth: 0.9)
        )
        .shadow(color: .black.opacity(colorScheme == .dark ? 0.45 : 0.14), radius: 14, y: 6)
        .onAppear {
            DispatchQueue.main.async {
                findFieldFocused = true
            }
        }
    }

    private func refreshDiff() {
        if isPrimary { store.refreshActiveDiff() }
        else { store.refreshSecondaryDiff() }
    }
}
