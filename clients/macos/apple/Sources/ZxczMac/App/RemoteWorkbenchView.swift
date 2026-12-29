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
    @Environment(\.colorScheme) private var colorScheme
    @Binding var compactSession: WorkbenchSession
    var showSidebarToggle: Bool = false
    var onExpandSidebar: (() -> Void)? = nil
    var commandBridge: WorkbenchCommandBridge? = nil
    var isDedicatedWindow: Bool = false
    @SceneStorage("zxcz.lastPrimarySurface") private var savedPrimarySurfaceRaw: String = SessionSurface.conversation.rawValue
    @SceneStorage("zxcz.lastSecondarySurface") private var savedSecondarySurfaceRaw: String = SessionSurface.conversation.rawValue
    @State private var primarySurface: SessionSurface = .conversation
    @State private var secondarySurface: SessionSurface = .conversation
    @State private var didRestoreSurfaces = false
    @State private var primaryFileID: DiffFileID?
    @State private var secondaryFileID: DiffFileID?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(spacing: 0) {
            if let message = store.errorBanner {
                HStack(spacing: AppSpacing.sm) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(theme.statusWarning)
                    Text(message)
                        .font(AppTypography.callout)
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(2)
                    Spacer()
                    Button("Reconnect") { store.reconnectNow() }
                        .controlSize(.small)
                    Button {
                        store.errorBanner = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 22, cornerRadius: AppRadius.xs))
                    .help("Dismiss error")
                }
                .padding(.horizontal, AppSpacing.lg)
                .padding(.vertical, AppSpacing.sm)
                .background(theme.statusWarning.opacity(0.10))
                .overlay(alignment: .bottom) {
                    Rectangle().fill(theme.statusWarning.opacity(0.22)).frame(height: 0.75)
                }
            }

            GeometryReader { geometry in
                if store.secondaryThreadId == nil {
                    pane(.primary)
                } else if geometry.size.width >= 840 {
                    HSplitView {
                        pane(.primary)
                            .frame(minWidth: 380, maxWidth: .infinity, maxHeight: .infinity)
                        pane(.secondary)
                            .frame(minWidth: 340, idealWidth: max(380, geometry.size.width * 0.44), maxWidth: .infinity, maxHeight: .infinity)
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
        .onAppear {
            if !didRestoreSurfaces {
                didRestoreSurfaces = true
                if let restored = SessionSurface(rawValue: savedPrimarySurfaceRaw) {
                    primarySurface = restored
                }
                if let restoredSec = SessionSurface(rawValue: savedSecondarySurfaceRaw) {
                    secondarySurface = restoredSec
                }
            }
        }
        .onChange(of: primarySurface) { _, newValue in
            savedPrimarySurfaceRaw = newValue.rawValue
        }
        .onChange(of: secondarySurface) { _, newValue in
            savedSecondarySurfaceRaw = newValue.rawValue
        }
        .onChange(of: store.selectedThreadId) { oldValue, newValue in
            if oldValue != nil && oldValue != newValue {
                primarySurface = .conversation
            }
            primaryFileID = nil
            store.diffError = nil
            compactSession = .primary
        }
        .onChange(of: store.secondaryThreadId) { oldValue, value in
            if oldValue != nil && oldValue != value {
                secondarySurface = .conversation
            }
            secondaryFileID = nil
            store.secondaryDiffError = nil
            compactSession = value == nil ? .primary : .secondary
        }
        .onChange(of: commandBridge?.surfaceRequestSignal ?? 0) { _, _ in
            guard let raw = commandBridge?.requestedSurface,
                  let target = SessionSurface(rawValue: raw) else { return }
            withAnimation(.easeInOut(duration: 0.14)) {
                primarySurface = target
            }
        }
    }

    private func pane(_ lane: WorkbenchSession) -> some View {
        WorkspaceSessionPane(
            lane: lane,
            surface: lane == .primary ? $primarySurface : $secondarySurface,
            selectedFileID: lane == .primary ? $primaryFileID : $secondaryFileID,
            showSidebarToggle: lane == .primary && showSidebarToggle,
            onExpandSidebar: lane == .primary ? onExpandSidebar : nil,
            commandBridge: lane == .primary ? commandBridge : nil,
            isDedicatedWindow: isDedicatedWindow
        )
            .id(lane)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct WorkspaceSessionPane: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    let lane: WorkbenchSession
    @Binding var surface: SessionSurface
    @Binding var selectedFileID: DiffFileID?
    var showSidebarToggle: Bool = false
    var onExpandSidebar: (() -> Void)? = nil
    var commandBridge: WorkbenchCommandBridge? = nil
    var isDedicatedWindow: Bool = false
    private struct ActiveProviderAuthSheet: Identifiable {
        let provider: FfiProviderEntry
        let autoStartAuth: Bool
        var id: String { provider.instanceId }
    }
    @State private var composerHeight: CGFloat = 28
    @State private var isDropTargeted: Bool = false
    @State private var isThreadDropTargeted: Bool = false
    @State private var popup = ComposerPopupState()
    @State private var composerFocused: Bool = false
    @State private var composerHovered: Bool = false
    @State private var composerCursorLocation: Int = 0
    @State private var requestedCursorLocation: Int? = nil
    @State private var cursorSyncToken: Int = 0
    @State private var editingQueuedRunId: String? = nil
    @State private var freshSessionArmed: Bool = false
    @State private var mentionTask: Task<Void, Never>?
    @State private var providerSlashCommands: [SlashCommandOption] = []
    @State private var loadedSlashCommands = false
    @State private var slashCommandsTask: Task<Void, Never>?
    @State private var showTerminalDrawer: Bool = false
    @State private var showThreadFamilySheet: Bool = false
    @State private var showModelPopover: Bool = false
    @State private var activeProviderAuthSheet: ActiveProviderAuthSheet? = nil
    @State private var showDedicatedProvidersSettingsSheet: Bool = false
    @State private var dismissedProviderNotices: [String: String] = [:]
    @State private var boundAuthErrorState: BoundPaneAuthErrorState? = nil
    @State private var requestedPreviewFile: RemoteFilePreviewRequest? = nil
    @State private var findQuery: String = ""
    @State private var findMatchIndex: Int = 0
    @State private var findCaseSensitive: Bool = false
    @State private var cachedFindMatches: [ExactItemID] = []
    @FocusState private var findFieldFocused: Bool

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isPrimary: Bool { lane == .primary }
    private var thread: FfiThreadDetailViewModel? { isPrimary ? store.activeThread : store.secondaryThread }
    private var threadId: String? { isPrimary ? store.selectedThreadId : store.secondaryThreadId }
    private var draft: ComposerDraftState { isPrimary ? store.composer : store.secondaryComposer }
    private var diff: FfiParsedDiff? { isPrimary ? store.activeDiff : store.secondaryDiff }
    private var diffNotice: DiffNoticeMetadata { isPrimary ? store.activeDiffNotice : store.secondaryDiffNotice }
    private var diffError: String? { isPrimary ? store.diffError : store.secondaryDiffError }
    private var isLoadingDiff: Bool { isPrimary ? store.isLoadingDiff : store.isLoadingSecondaryDiff }

    private var sessionStatus: WorkbenchSession.Status { lane.summary(in: store).status }
    private var canAct: Bool { sessionStatus.canAct }

    var body: some View {
        VStack(spacing: 0) {
            if thread != nil || threadId != nil {
                header
                Rectangle()
                    .fill(theme.hairlineBorder)
                    .frame(height: 0.75)
            }
            let paneError = isPrimary ? store.primaryError : store.secondaryError
            let threadProvider = store.provider(forThread: thread)
            let threadNotice = threadProvider?.threadAuthNotice
            let suppressDuplicateAuthError = ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
                paneError: paneError,
                threadProviderNotice: threadNotice
            )
            if let error = paneError, !suppressDuplicateAuthError {
                let errorMatchesAuthExpiry = ProviderAuthHealth.isAuthExpiredMessage(error)
                let errorOriginProvider: FfiProviderEntry? = {
                    if let frozen = boundAuthErrorState, frozen.errorText == error {
                        return store.providers.first(where: { $0.instanceId == frozen.originProviderInstanceId })
                    }
                    return threadProvider
                }()
                let unrecoveredThreadProvider: FfiProviderEntry? = {
                    guard errorMatchesAuthExpiry,
                          let candidate = errorOriginProvider,
                          candidate.isExplicitAuthFailureState
                    else {
                        return nil
                    }
                    return candidate
                }()
                let showOpenProvidersFallback = errorMatchesAuthExpiry
                    && unrecoveredThreadProvider == nil
                    && !store.providersRequiringReauth.isEmpty
                HStack(spacing: AppSpacing.sm) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 11.5))
                        .foregroundStyle(unrecoveredThreadProvider != nil || showOpenProvidersFallback ? theme.statusDanger : theme.statusWarning)
                    Text(error)
                        .font(AppTypography.caption)
                        .foregroundStyle(theme.textPrimary.opacity(0.92))
                        .lineLimit(2)
                    Spacer()
                    if let target = unrecoveredThreadProvider {
                        if target.canAuthenticate && store.canOperateServerProviders {
                            Button("Re-authenticate") {
                                activeProviderAuthSheet = ActiveProviderAuthSheet(provider: target, autoStartAuth: true)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(theme.statusDanger)
                            .controlSize(.mini)
                        } else {
                            Button("Open Providers") {
                                openProviderSettings(focusInstanceId: target.instanceId, autoStartAuth: false)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                        }
                    } else if showOpenProvidersFallback {
                        Button("Open Providers") {
                            openProviderSettings(focusInstanceId: nil, autoStartAuth: false)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                    Button {
                        if isPrimary { store.clearPrimaryError() } else { store.clearSecondaryError() }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                    .help("Dismiss error")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, AppSpacing.lg)
                .padding(.vertical, 7)
                .background((unrecoveredThreadProvider != nil || showOpenProvidersFallback ? theme.statusDanger : theme.statusWarning).opacity(0.08))
                .overlay(alignment: .bottom) {
                    Rectangle().fill((unrecoveredThreadProvider != nil || showOpenProvidersFallback ? theme.statusDanger : theme.statusWarning).opacity(0.20)).frame(height: 0.75)
                }
            }
            if let threadProvider,
               let notice = threadNotice,
               dismissedProviderNotices[notice.instanceId] != notice.dismissSignature {
                providerAuthBanner(notice: notice, provider: threadProvider)
            }
            if let thread, let visit = draft.visit {
                sessionBody(thread, visit: visit)
            } else if threadId != nil {
                if case .live = store.connectionState {
                    ProgressView("Loading conversation…")
                        .controlSize(.small)
                        .foregroundStyle(theme.textSecondary)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView("Conversation Unavailable", systemImage: "wifi.slash",
                                           description: Text("Waiting for the paired server."))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                VStack(spacing: AppSpacing.md) {
                    ZStack {
                        RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                            .fill(theme.surface)
                            .frame(width: 48, height: 48)
                            .overlay(
                                RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                                    .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
                            )
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 20, weight: .regular))
                            .foregroundStyle(theme.textSecondary)
                    }

                    VStack(spacing: AppSpacing.xs) {
                        Text("Select a Conversation")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                        Text("Choose a thread from the sidebar or start a new one.")
                            .font(AppTypography.callout)
                            .foregroundStyle(theme.textSecondary)
                    }

                    HStack(spacing: AppSpacing.sm) {
                        Button {
                            store.showNewThreadSheet = true
                        } label: {
                            Label("New Thread", systemImage: "square.and.pencil")
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.regular)
                        .disabled(store.activeProfile == nil)

                        let paletteShortcut = store.resolvedMenuBindingsById["view.commandPalette"]?.displayShortcut
                        Button {
                            store.showCommandPalette = true
                        } label: {
                            HStack(spacing: 5) {
                                Text("Command Palette")
                                if let paletteShortcut, !paletteShortcut.isEmpty {
                                    Text(paletteShortcut)
                                        .font(AppTypography.monoCaption)
                                        .foregroundStyle(theme.textSecondary)
                                }
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.regular)
                    }
                    .padding(.top, AppSpacing.xs)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.bgApp)
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.accent, lineWidth: isThreadDropTargeted ? 2 : 0)
                .allowsHitTesting(false)
        )
        .onDrop(of: [.utf8PlainText, .plainText], isTargeted: $isThreadDropTargeted) { providers in
            guard let provider = providers.first(where: { $0.canLoadObject(ofClass: NSString.self) }) else {
                return false
            }
            let targetStore = store
            let generation = store.connectionGeneration
            let primaryPane = isPrimary
            _ = provider.loadObject(ofClass: NSString.self) { object, _ in
                guard let raw = object as? String,
                      let droppedThreadId = ThreadDragTransfer.decode(raw) else { return }
                Task { @MainActor in
                    guard targetStore.connectionGeneration == generation,
                          targetStore.sidebar.threads.contains(where: { $0.id == droppedThreadId && !$0.archived }) else {
                        return
                    }
                    if primaryPane {
                        if targetStore.selectedThreadId == nil {
                            _ = targetStore.selectThread(droppedThreadId)
                        } else if targetStore.selectedThreadId != droppedThreadId {
                            _ = targetStore.selectSecondaryThread(droppedThreadId)
                        }
                    } else if targetStore.selectedThreadId != droppedThreadId {
                        _ = targetStore.selectSecondaryThread(droppedThreadId)
                    }
                }
            }
            return true
        }
        .tint(theme.accent)
        .onChange(of: surface, initial: true) { _, value in
            if value == .changes, canAct, diff == nil, diffError == nil, !isLoadingDiff { refreshDiff() }
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            slashCommandsTask?.cancel()
            slashCommandsTask = nil
            providerSlashCommands = []
            loadedSlashCommands = false
            dismissedProviderNotices.removeAll()
            boundAuthErrorState = nil
            activeProviderAuthSheet = nil
            showDedicatedProvidersSettingsSheet = false
        }
        .onChange(of: threadId) { _, _ in
            boundAuthErrorState = nil
        }
        .onChange(of: isPrimary ? store.primaryError : store.secondaryError, initial: true) { _, newError in
            guard let newError else {
                boundAuthErrorState = nil
                return
            }
            let currentVisitId = thread?.visitId
            if let existing = boundAuthErrorState,
               existing.errorText == newError,
               existing.visitId == currentVisitId {
                // Keep the original provider binding frozen even if the user switched models since the error appeared.
                return
            }
            let origin = store.provider(forThread: thread)
            boundAuthErrorState = BoundPaneAuthErrorState.capture(
                paneError: newError,
                visitId: currentVisitId,
                originProviderInstanceId: origin?.instanceId,
                originIsExplicitAuthFailure: origin?.isExplicitAuthFailureState ?? false
            )
        }
        .onChange(of: store.providers.map { "\($0.instanceId):\($0.enabled):\($0.installed):\($0.authStatus):\($0.isReauthRequired):\($0.threadAuthNotice?.dismissSignature ?? "")" }) { _, _ in
            let activeSignatures = Dictionary(uniqueKeysWithValues: store.providers.compactMap { provider -> (String, String)? in
                guard let notice = provider.threadAuthNotice else { return nil }
                return (notice.instanceId, notice.dismissSignature)
            })
            dismissedProviderNotices = dismissedProviderNotices.filter { key, sig in
                activeSignatures[key] == sig
            }
            guard var state = boundAuthErrorState else { return }
            let currentError = isPrimary ? store.primaryError : store.secondaryError
            guard currentError == state.errorText else {
                boundAuthErrorState = nil
                return
            }
            if let originProvider = store.providers.first(where: { $0.instanceId == state.originProviderInstanceId }) {
                let shouldClear = state.evaluateOriginUpdate(
                    originProviderId: originProvider.instanceId,
                    isExplicitAuthFailure: originProvider.isExplicitAuthFailureState,
                    isHealthyAuthenticated: originProvider.isHealthyAuthenticated
                )
                if shouldClear {
                    boundAuthErrorState = nil
                    if isPrimary { store.clearPrimaryError() } else { store.clearSecondaryError() }
                } else {
                    boundAuthErrorState = state
                }
            }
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
        .modifier(
            CommandBridgeObserverModifier(
                isPrimary: isPrimary,
                commandBridge: commandBridge,
                capabilityKey: bridgeCapabilityKey,
                onSyncCapabilities: { syncCommandBridgeCapabilities() },
                onToggleTerminal: {
                    guard isPrimary, thread != nil, store.workspaceRoot(for: threadId) != nil else { return }
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showTerminalDrawer.toggle()
                    }
                },
                onToggleModelPicker: {
                    guard isPrimary, canAct, thread != nil, draft.visit != nil else { return }
                    showModelPopover.toggle()
                },
                onCycleEffort: {
                    guard isPrimary else { return }
                    cyclePrimaryReasoningEffort()
                },
                onFocusFindField: {
                    guard isPrimary, store.showTranscriptFind else { return }
                    DispatchQueue.main.async {
                        findFieldFocused = true
                    }
                },
                onFindStep: { direction in
                    guard isPrimary, store.showTranscriptFind, !cachedFindMatches.isEmpty else { return }
                    let step = direction >= 0 ? 1 : -1
                    let count = cachedFindMatches.count
                    findMatchIndex = (findMatchIndex + step + count) % count
                }
            )
        )
        .onDisappear {
            mentionTask?.cancel()
            mentionTask = nil
            slashCommandsTask?.cancel()
            slashCommandsTask = nil
        }
        .onChange(of: draft.visit, initial: true) { _, newVisit in
            mentionTask?.cancel()
            mentionTask = nil
            popup.reset(for: newVisit)
            isDropTargeted = false
            editingQueuedRunId = nil
            freshSessionArmed = false
            composerCursorLocation = (draft.text as NSString).length
        }
        .task(id: transcriptFindKey) {
            let key = transcriptFindKey
            guard key.isShowing else {
                if !cachedFindMatches.isEmpty { cachedFindMatches = [] }
                return
            }
            let raw = key.query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !raw.isEmpty else {
                if !cachedFindMatches.isEmpty { cachedFindMatches = [] }
                return
            }
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled else { return }
            let options: String.CompareOptions = key.caseSensitive ? [] : [.caseInsensitive]
            let rows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows
            let matches: [ExactItemID] = rows.compactMap { model in
                let r = model.row
                guard !TranscriptWorkGroupInfo.isHiddenTimelineItemType(r.itemType) else { return nil }
                let hit = (r.text?.range(of: raw, options: options) != nil)
                    || (r.detail?.range(of: raw, options: options) != nil)
                    || (r.title?.range(of: raw, options: options) != nil)
                return hit ? model.exactId : nil
            }
            guard !Task.isCancelled else { return }
            cachedFindMatches = matches
        }
    }

    private var header: some View {
        HStack(spacing: AppSpacing.sm) {
            if showSidebarToggle, let onExpandSidebar {
                Button(action: onExpandSidebar) {
                    Image(systemName: "sidebar.left")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                .help("Show Sidebar")
            }

            HStack(spacing: 7) {
                let parentId = thread?.parentThreadId ?? threadId.flatMap { store.threadsById[$0]?.parentThreadId }
                let parentRel = thread?.relationshipToParent ?? threadId.flatMap { store.threadsById[$0]?.relationshipToParent }

                if isPrimary, let parentId, !parentId.isEmpty {
                    let parentTitle = store.threadsById[parentId]?.title
                    Button {
                        store.returnToParentThread(
                            parentThreadId: parentId,
                            currentChildId: threadId,
                            keepChildOnRight: true
                        )
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 9.5, weight: .semibold))
                            Text(parentTitle.map { "Main: \($0)" } ?? "Back to Main")
                                .font(AppTypography.captionMedium)
                                .lineLimit(1)
                                .frame(maxWidth: 148, alignment: .leading)
                        }
                        .foregroundStyle(theme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3.5)
                        .background(theme.accentSoft, in: Capsule())
                        .overlay(Capsule().strokeBorder(theme.accentBorder, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .help("Return to parent thread on the left and keep this subagent open on the right")
                }

                // Static status dot (no continuous animation)
                ZStack {
                    if thread?.activeRunId != nil {
                        Circle()
                            .fill(theme.statusRunning.opacity(0.22))
                            .frame(width: 12, height: 12)
                    }
                    Circle()
                        .fill(thread?.activeRunId != nil ? theme.statusRunning : theme.textQuaternary)
                        .frame(width: 6.5, height: 6.5)
                }

                if let title = thread?.title, !title.isEmpty {
                    let isSummarizing = threadId.flatMap { store.threadsById[$0]?.isRegeneratingTitle } == true
                    HStack(spacing: 6) {
                        Text(verbatim: title)
                            .font(AppTypography.windowTitle)
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .accessibilityAddTraits(.isHeader)
                        if isSummarizing {
                            Label("Summarizing…", systemImage: "sparkles")
                                .font(AppTypography.micro)
                                .foregroundStyle(theme.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(theme.accentSoft, in: Capsule())
                        }
                    }
                } else {
                    Text("Conversation")
                        .font(AppTypography.windowTitle)
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                        .accessibilityAddTraits(.isHeader)
                }

                if !isPrimary {
                    if let parentId, !parentId.isEmpty {
                        let badgeLabel = (parentRel == "fork") ? "Fork" : "Subagent"
                        Text(badgeLabel)
                            .font(AppTypography.microSemibold)
                            .foregroundStyle(theme.folderBlue)
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 2)
                            .background(theme.folderBlue.opacity(0.13), in: Capsule())

                        if store.selectedThreadId != parentId {
                            Button {
                                store.returnToParentThread(parentThreadId: parentId)
                            } label: {
                                Label("Main", systemImage: "arrow.left")
                                    .font(AppTypography.micro)
                                    .foregroundStyle(theme.textSecondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(theme.bgSubtle, in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .help("Focus parent thread in the left pane")
                        }
                    } else {
                        Text(lane.label)
                            .font(AppTypography.micro)
                            .foregroundStyle(theme.textTertiary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(theme.bgSubtle, in: Capsule())
                    }
                }

                TelemetryHudPillView(
                    isPrimary: isPrimary,
                    subagents: thread?.subagents ?? [],
                    showThreadFamilySheet: $showThreadFamilySheet
                )
            }

            Spacer(minLength: AppSpacing.sm)

            if thread != nil, let checkoutCwd = store.workspaceRoot(for: threadId) {
                let row = threadId.flatMap { store.threadsById[$0] }
                GitActionsMenu(
                    cwd: checkoutCwd,
                    threadId: threadId,
                    projectId: row?.projectId,
                    initialBranch: store.threadBranch(for: threadId) ?? row?.branch,
                    onMutated: { refreshDiff() }
                )
            }

            // Sleek segmented surface switcher (Chat | Changes | Files)
            HStack(spacing: 2) {
                ForEach(SessionSurface.allCases) { item in
                    let active = surface == item
                    Button {
                        withAnimation(.easeInOut(duration: 0.14)) { surface = item }
                    } label: {
                        Text(item == .conversation ? "Chat" : item.label)
                            .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                            .foregroundStyle(active ? theme.textPrimary : theme.textSecondary)
                            .lineLimit(1)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 3.5)
                            .background(
                                RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                    .fill(active ? theme.elevated : Color.clear)
                                    .shadow(
                                        color: active ? theme.activeTabShadow : .clear,
                                        radius: 2,
                                        y: 1
                                    )
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                    .strokeBorder(active ? theme.hairlineBorder : Color.clear, lineWidth: 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(2.5)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                    .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
            )
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(2)
            .disabled(thread == nil)

            // Quiet borderless-until-hover toolbar utility actions
            if thread != nil {
                HStack(spacing: AppSpacing.xxs) {
                    if store.workspaceRoot(for: threadId) != nil {
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                showTerminalDrawer.toggle()
                            }
                        } label: {
                            Image(systemName: "terminal")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(showTerminalDrawer ? theme.accent : theme.textSecondary)
                        }
                        .buttonStyle(QuietIconButtonStyle(isActive: showTerminalDrawer, size: 26, cornerRadius: AppRadius.sm))
                        .help("Toggle Remote Terminal (⌘J)")
                    }

                    Button {
                        showThreadFamilySheet = true
                    } label: {
                        Image(systemName: "person.2")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                    .help("Subagents & Thread Family")

                    Menu {
                        Button {
                            let rows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows.map(\.row)
                            ThreadShareExporter.saveMarkdownWithPanel(
                                title: thread?.title,
                                branch: store.threadBranch(for: threadId),
                                rows: rows
                            )
                        } label: {
                            Label("Export as Markdown…", systemImage: "square.and.arrow.down")
                        }

                        Button {
                            let rows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows.map(\.row)
                            let md = ThreadShareExporter.buildMarkdown(
                                title: thread?.title,
                                branch: store.threadBranch(for: threadId),
                                rows: rows
                            )
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(md, forType: .string)
                        } label: {
                            Label("Copy as Markdown", systemImage: "doc.on.doc")
                        }

                        Divider()

                        Button {
                            let rows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows.map(\.row)
                            ThreadShareExporter.shareMarkdown(
                                title: thread?.title,
                                branch: store.threadBranch(for: threadId),
                                rows: rows
                            )
                        } label: {
                            Label("Share…", systemImage: "square.and.arrow.up")
                        }

                        if let tid = threadId {
                            let row = store.threadsById[tid]
                            Divider()
                            Button {
                                Task {
                                    do {
                                        try await store.regenerateThreadTitle(tid)
                                    } catch {
                                        store.errorBanner = error.localizedDescription
                                    }
                                }
                            } label: {
                                Label(
                                    row?.isRegeneratingTitle == true ? "Summarizing Title…" : "Regenerate Title",
                                    systemImage: "sparkles"
                                )
                            }
                            .disabled(row?.isRegeneratingTitle == true || (row?.visibleItemCount ?? 0) == 0)
                        }
                    } label: {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                            .frame(width: 26, height: 26)
                            .contentShape(RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .help("Export or Share Thread as Markdown")
                }
            }

            if !isPrimary {
                let generation = store.connectionGeneration
                let expectedThreadId = threadId
                HStack(spacing: AppSpacing.xxs) {
                    if let expectedThreadId, let title = thread?.title {
                        Button {
                            openWindow(
                                id: "thread-window",
                                value: ThreadWindowRef(
                                    threadId: expectedThreadId,
                                    title: title,
                                    environmentId: store.activeProfile?.environmentId
                                )
                            )
                        } label: {
                            Image(systemName: "macwindow.badge.plus")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(theme.textSecondary)
                        }
                        .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                        .help("Pop Out into Separate Window")
                    }

                    Button {
                        guard store.connectionGeneration == generation,
                              store.secondaryThreadId == expectedThreadId else { return }
                        store.selectSecondaryThread(nil)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                    .help("Close Right Pane")
                }
            }
        }
        .padding(.horizontal, AppSpacing.lg)
        .frame(height: 44)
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

    // Live telemetry & host HUD pills live in TelemetryHudPillView so streaming updates do not invalidate the whole pane.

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
            let pillTitle: String = {
                let instanceId = selection?.instanceId ?? thread.providerInstanceId
                if let instanceId,
                   let provider = store.providers.first(where: { $0.instanceId == instanceId }) {
                    let siblingCount = store.providers.filter { $0.enabled && $0.driver == provider.driver }.count
                    if siblingCount > 1 {
                        return "\(provider.displayName) · \(modelDisplay)"
                    }
                }
                return modelDisplay
            }()
            Button {
                showModelPopover.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "cpu")
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.textSecondary)
                    Text(verbatim: pillTitle)
                        .font(AppTypography.captionMedium)
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(theme.textTertiary)
                }
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(!canAct)
            .popover(isPresented: $showModelPopover, arrowEdge: .top) {
                TwoColumnModelPickerPopover(
                    providers: store.providers.filter { $0.enabled && (!$0.models.isEmpty || $0.threadAuthNotice != nil) },
                    currentProviderInstanceId: thread.modelSelection?.instanceId ?? thread.providerInstanceId,
                    currentModelLabel: thread.modelSelection?.model ?? thread.modelLabel,
                    isTurnRunning: thread.activeRunId != nil,
                    quotaAccounts: store.quotaAccounts,
                    allProviderInstanceIds: Set(store.providers.map(\.instanceId)),
                    onRefreshProviders: { store.refreshServerProviders() },
                    onRefreshUsageLimits: { store.refreshUsageLimits(force: false) },
                    onAuthenticateProvider: { provider in
                        showModelPopover = false
                        if provider.canAuthenticate && store.canOperateServerProviders {
                            activeProviderAuthSheet = ActiveProviderAuthSheet(
                                provider: provider,
                                autoStartAuth: provider.isReauthRequired
                            )
                        } else {
                            openProviderSettings(focusInstanceId: provider.instanceId, autoStartAuth: false)
                        }
                    },
                    onSelect: { provider, model in
                        showModelPopover = false
                        guard owns(visit), canAct else { return }
                        store.selectActiveThreadModel(
                            providerInstanceId: provider.instanceId,
                            driver: provider.driver,
                            model: model.slug
                        )
                    }
                )
            }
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
                        .font(AppTypography.captionMedium)
                }
                .foregroundStyle(isPlan ? theme.accentText : theme.textSecondary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(isPlan ? theme.accentSoft : theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(isPlan ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.75))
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
                HStack(spacing: 3.5) {
                    Image(systemName: "brain")
                        .font(.system(size: 10))
                        .foregroundStyle(currentEffort.isExplicit ? theme.accentText : theme.textSecondary)
                    Text(verbatim: currentEffort.label)
                        .font(AppTypography.captionMedium)
                        .foregroundStyle(currentEffort.isExplicit ? theme.accentText : theme.textSecondary)
                }
                .padding(.horizontal, 7.5)
                .frame(height: 24)
                .background(currentEffort.isExplicit ? theme.accentSoft : theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(currentEffort.isExplicit ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.75))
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
                HStack(spacing: 3.5) {
                    Image(systemName: rMode.symbolName)
                        .font(.system(size: 10))
                        .foregroundStyle(theme.textSecondary)
                    Text(rMode.pillLabel)
                        .font(AppTypography.captionMedium)
                        .foregroundStyle(theme.textSecondary)
                }
                .padding(.horizontal, 7.5)
                .frame(height: 24)
                .background(theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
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
                let matchingIds = cachedFindMatches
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
                        store.openChildThread(childThreadId)
                    },
                    onClickLink: { href in
                        let currentRoot = store.workspaceRoot(for: threadId)
                        if let target = RemoteFilePreviewResolver.resolve(href: href, workspaceRoot: currentRoot) {
                            requestedPreviewFile = RemoteFilePreviewRequest(
                                path: target.relativePath,
                                line: target.line
                            )
                            surface = .files
                            return true
                        }
                        return RemoteFilePreviewResolver.shouldBlockHostOpen(href: href, workspaceRoot: currentRoot)
                    },
                    onFetchStepDetail: { itemId in
                        await store.fetchTurnItemDetail(threadId: thread.threadId, itemId: itemId)
                    },
                    formatTimestamp: { raw in
                        SystemTimeFormatter.formatClock(raw)
                    },
                    hasMoreHistory: thread.hasMoreHistory && thread.historyCursor != nil,
                    isLoadingOlderHistory: isPrimary ? store.isLoadingOlderHistory : store.isLoadingOlderSecondaryHistory,
                    olderHistoryError: isPrimary ? store.olderHistoryError : store.olderSecondaryHistoryError,
                    onLoadOlderHistory: {
                        store.loadOlderHistory(secondary: !isPrimary)
                    },
                    initialScrollAnchor: store.loadThreadScrollAnchor(for: threadId),
                    onScrollAnchorChanged: { anchorItemId, pinnedToBottom in
                        store.saveThreadScrollAnchor(
                            for: threadId,
                            anchorItemId: anchorItemId,
                            pinnedToBottom: pinnedToBottom
                        )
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
                    threadId: threadId,
                    workspaceRoot: resolvedWorkspaceRoot,
                    initialBranch: store.threadBranch(for: threadId),
                    checkpointDiff: diff,
                    checkpointNotice: diffNotice,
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
                .id(Array("\(visit.id.uuidString):\(resolvedWorkspaceRoot.map { "1:\($0)" } ?? "0")".utf8))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .files:
                if let resolvedWorkspaceRoot = store.workspaceRoot(for: threadId) {
                    WorkspaceFileBrowserView(
                        cwd: resolvedWorkspaceRoot,
                        requestedFile: requestedPreviewFile
                    ) { path in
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
                .frame(maxWidth: 780)
                .frame(maxHeight: 320)
                .padding(.horizontal, 24)
                .padding(.bottom, 8)
                .frame(maxWidth: .infinity)
            } else if let request = thread.pendingRequests.first {
                approval(request, visit: visit, generation: generation)
                    .frame(maxWidth: 780)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 8)
                    .frame(maxWidth: .infinity)
            }

            if thread.subagents.contains(where: \.isRunning) {
                LiveSubagentStripView(
                    subagents: thread.subagents,
                    onOpenChildThread: { childId in
                        store.openChildThread(childId)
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
        .sheet(item: $activeProviderAuthSheet) { item in
            ProviderAuthSheet(provider: item.provider, autoStartAuth: item.autoStartAuth)
                .environment(store)
        }
        .sheet(isPresented: $showDedicatedProvidersSettingsSheet) {
            SettingsView(initialSection: .serverProviders, showsDoneButton: true)
                .environment(store)
        }
    }

    private func openProviderSettings(focusInstanceId: String?, autoStartAuth: Bool) {
        if isDedicatedWindow {
            // Detached thread windows have their own ClientStore (and potentially a different server
            // environment) than the global Settings scene, so present Providers settings in-window
            // and expand the requested provider without skipping the settings view.
            store.requestProviderSettings(
                focusInstanceId: focusInstanceId,
                openAuthSheet: autoStartAuth,
                autoStartAuth: autoStartAuth
            )
            showDedicatedProvidersSettingsSheet = true
            return
        }
        store.requestProviderSettings(
            focusInstanceId: focusInstanceId,
            openAuthSheet: autoStartAuth,
            autoStartAuth: autoStartAuth
        )
        openSettings()
        NotificationCenter.default.post(
            name: Notification.Name("zxcz.openSettingsSection"),
            object: SettingsSection.serverProviders.rawValue,
            userInfo: store.activeProfile.map { ["environmentId": $0.environmentId] }
        )
    }

    @ViewBuilder
    private func providerAuthBanner(notice: ThreadProviderAuthNotice, provider: FfiProviderEntry) -> some View {
        let isExpired = notice.kind == .reauthRequired
        let accentColor = isExpired ? theme.statusDanger : theme.statusWarning
        let titleColor = isExpired ? theme.statusDangerText : theme.statusWarningText
        HStack(spacing: AppSpacing.sm) {
            Image(systemName: isExpired ? "exclamationmark.triangle.fill" : "person.badge.key.fill")
                .font(.system(size: 11.5))
                .foregroundStyle(accentColor)
            VStack(alignment: .leading, spacing: 1.5) {
                Text(notice.headline)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(titleColor)
                    .lineLimit(1)
                if let detail = notice.detail, !detail.isEmpty {
                    Text(detail)
                        .font(AppTypography.caption)
                        .foregroundStyle(theme.textPrimary.opacity(0.88))
                        .lineLimit(2)
                }
            }
            .help(notice.detail ?? notice.headline)
            Spacer(minLength: 8)
            if notice.canAuthenticate && store.canOperateServerProviders {
                Button(isExpired ? "Re-authenticate" : "Sign In") {
                    activeProviderAuthSheet = ActiveProviderAuthSheet(
                        provider: provider,
                        autoStartAuth: isExpired
                    )
                }
                .buttonStyle(.borderedProminent)
                .tint(isExpired ? theme.statusDanger : theme.accent)
                .controlSize(.mini)
            } else {
                Button("Open Providers") {
                    openProviderSettings(focusInstanceId: provider.instanceId, autoStartAuth: false)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .help(store.providerOperateDisabledReason ?? "Inspect provider authentication in Settings")
            }
            Button {
                store.refreshServerProviders()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(theme.textSecondary)
            }
            .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
            .disabled(store.isRefreshingProviders)
            .help("Refresh provider status")
            Button {
                dismissedProviderNotices[notice.instanceId] = notice.dismissSignature
                let currentError = isPrimary ? store.primaryError : store.secondaryError
                if ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
                    paneError: currentError,
                    threadProviderNotice: notice
                ) {
                    if isPrimary { store.clearPrimaryError() } else { store.clearSecondaryError() }
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(theme.textSecondary)
            }
            .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
            .help("Dismiss notice")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, AppSpacing.lg)
        .padding(.vertical, 7)
        .background(accentColor.opacity(isExpired ? 0.10 : 0.08))
        .overlay(alignment: .bottom) {
            Rectangle().fill(accentColor.opacity(0.22)).frame(height: 0.75)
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
        let queuedRuns = thread?.queuedRuns ?? []
        let remoteStop = threadId.flatMap { store.unconfirmedRemoteStopPresentation(for: $0, detail: thread) }
        return VStack(alignment: .leading, spacing: 6) {
            if let remoteStop, let tid = threadId {
                let retrying = store.isRetryingRemoteStop(threadId: tid)
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.orange)
                        .padding(.top, 1)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(remoteStop.title)
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(.primary)
                        Text(remoteStop.fullDescription)
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 6)
                    if store.isLiveConnection {
                        Button(retrying ? remoteStop.retryingLabel : remoteStop.retryLabel) {
                            store.forceStopThread(threadId: tid, runId: remoteStop.runId, secondary: !isPrimary)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(retrying)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.orange.opacity(0.38), lineWidth: 0.7))
            }

            if !queuedRuns.isEmpty, let tid = threadId {
                let steerableRunId = thread?.steerableRunId
                QueuedRunsControlView(
                    queuedRuns: queuedRuns,
                    activeRunId: steerableRunId,
                    editingRunId: editingQueuedRunId,
                    canAct: canAct,
                    onSteerOrStart: { item in
                        store.steerOrStartQueuedRun(
                            threadId: tid,
                            queuedRunId: item.runId,
                            targetRunId: item.freshContext ? nil : steerableRunId,
                            secondary: !isPrimary
                        )
                    },
                    onEdit: { item in
                        beginEditingQueuedRun(item, on: visit)
                    },
                    onCancelEdit: {
                        editingQueuedRunId = nil
                        setDraftText("", on: visit, moveCaretTo: 0)
                    },
                    onReorder: { item, delta in
                        let ids = queuedRuns.map(\.runId)
                        guard let idx = ids.firstIndex(of: item.runId),
                              let beforeId = QueuedRunReorderHelper.beforeRunId(runIds: ids, fromIndex: idx, delta: delta) else {
                            return
                        }
                        store.reorderQueuedRun(threadId: tid, runId: item.runId, beforeRunId: beforeId, secondary: !isPrimary)
                    },
                    onCancel: { item in
                        if editingQueuedRunId == item.runId {
                            editingQueuedRunId = nil
                        }
                        store.cancelQueuedRun(threadId: tid, runId: item.runId, secondary: !isPrimary)
                    },
                    onResumeQueue: {
                        store.resumeThreadQueue(threadId: tid, secondary: !isPrimary)
                    }
                )
            }

            if let editRunId = editingQueuedRunId {
                HStack(spacing: 8) {
                    Image(systemName: "pencil.circle.fill")
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.accent)
                    Text("Editing queued message")
                        .font(.system(size: 11.5, weight: .medium))
                    Spacer()
                    Button("Cancel") {
                        editingQueuedRunId = nil
                        setDraftText("", on: visit, moveCaretTo: 0)
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
                    Button("Save") {
                        saveEditedQueuedRun(editRunId, on: visit)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                    .disabled(currentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !canAct)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(theme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.accent.opacity(0.35), lineWidth: 0.7))
            } else if freshSessionArmed {
                HStack(spacing: 8) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.accent)
                    Text("New session armed (/clear) — next message starts fresh context while keeping history visible.")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer()
                    Button {
                        freshSessionArmed = false
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Cancel /clear")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(theme.accent.opacity(0.09), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.accent.opacity(0.3), lineWidth: 0.7))
            }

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
                .background(theme.elevated, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous).strokeBorder(theme.strongBorder, lineWidth: 0.75))
                .shadow(color: theme.cardShadow, radius: 10, y: 4)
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
                                    .font(AppTypography.monoCaption)
                                    .lineLimit(1)
                                    .truncationMode(.head)
                                Spacer()
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4.5)
                            .background(selected ? theme.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(6)
                .background(theme.elevated, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous).strokeBorder(theme.strongBorder, lineWidth: 0.75))
                .shadow(color: theme.cardShadow, radius: 10, y: 4)
            }

            if !pendingImages.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: AppSpacing.sm) {
                        ForEach(pendingImages) { img in
                            let fileStyle = FileTypeStyle.forPath(img.name)
                            HStack(spacing: 7) {
                                Button {
                                    QuickLookPreviewController.shared.previewAttachment(img)
                                } label: {
                                    HStack(spacing: 7) {
                                        if img.isImage, let nsImg = NSImage(data: img.data) {
                                            Image(nsImage: nsImg)
                                                .resizable()
                                                .scaledToFill()
                                                .frame(width: 32, height: 32)
                                                .clipShape(RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous))
                                                .overlay(
                                                    RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                                        .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                                                )
                                        } else {
                                            Image(systemName: fileStyle.symbol)
                                                .font(.system(size: 14, weight: .medium))
                                                .foregroundStyle(fileStyle.color)
                                                .frame(width: 32, height: 32)
                                                .background(fileStyle.color.opacity(0.12), in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous))
                                        }
                                        VStack(alignment: .leading, spacing: 1.5) {
                                            Text(img.name)
                                                .font(AppTypography.captionMedium)
                                                .foregroundStyle(theme.textPrimary)
                                                .lineLimit(1)
                                            Text(img.formattedSize)
                                                .font(AppTypography.micro)
                                                .foregroundStyle(theme.textSecondary)
                                        }
                                        .frame(maxWidth: 132, alignment: .leading)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .help("Preview \(img.name) with Quick Look")

                                Button {
                                    store.removeAttachment(id: img.id, on: visit, secondary: !isPrimary)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(theme.textSecondary)
                                }
                                .buttonStyle(QuietIconButtonStyle(size: 32, cornerRadius: AppRadius.sm))
                                .help("Remove attachment")
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 5)
                            .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous).strokeBorder(theme.subtleBorder, lineWidth: 0.75))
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
                    requestedCursorLocation: requestedCursorLocation,
                    cursorSyncToken: cursorSyncToken,
                    onSubmit: { send(visit, runId: runId, queueIfActive: false) },
                    onSteerNextQueued: {
                        guard canAct, let tid = threadId, let first = (thread?.queuedRuns ?? []).first else { return false }
                        let steerableRunId = thread?.steerableRunId
                        store.steerOrStartQueuedRun(
                            threadId: tid,
                            queuedRunId: first.runId,
                            targetRunId: first.freshContext ? nil : steerableRunId,
                            secondary: !isPrimary
                        )
                        return true
                    },
                    onEditLatestQueued: {
                        guard canAct, let latest = (thread?.queuedRuns ?? []).last(where: \.editable) else { return false }
                        beginEditingQueuedRun(latest, on: visit)
                        return true
                    },
                    onCursorChange: { loc in
                        composerCursorLocation = loc
                    },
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
                    Image(systemName: "paperclip")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                .disabled(!canAct || sending)
                .help("Attach files or images (or drag & drop any file)")

                modelMenuPill
                modeTogglePill
                Spacer(minLength: 6)
                let steerableRunId = thread?.steerableRunId
                if let runId {
                    Button(role: .destructive) {
                        guard owns(visit), canAct, thread?.activeRunId == runId else { return }
                        if isPrimary { store.interruptActiveRun() }
                        else { store.interruptSecondaryRun(on: visit, runId: runId) }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.fill").font(.system(size: 9))
                            Text("Stop").font(AppTypography.captionMedium)
                        }
                        .padding(.horizontal, 9)
                        .frame(height: 24)
                        .background(theme.statusDanger.opacity(colorScheme == .dark ? 0.18 : 0.12), in: Capsule())
                        .overlay(Capsule().strokeBorder(theme.statusDanger.opacity(0.28), lineWidth: 0.75))
                        .foregroundStyle(theme.statusDangerText)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canAct)

                    if steerableRunId != nil {
                        Button {
                            send(visit, runId: runId, queueIfActive: true)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "text.append").font(.system(size: 10))
                                Text("Queue").font(AppTypography.captionMedium)
                            }
                            .foregroundStyle(canSend ? theme.textPrimary : theme.textTertiary)
                            .padding(.horizontal, 9)
                            .frame(height: 24)
                            .background(theme.surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(theme.subtleBorder, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                        .help("Queue message to run after active turn finishes")
                    }
                }
                Button {
                    send(visit, runId: runId, queueIfActive: false)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.up").font(.system(size: 11, weight: .bold))
                        if steerableRunId != nil {
                            Text("Steer").font(AppTypography.captionMedium)
                        }
                    }
                    .foregroundStyle(canSend ? theme.accentOnSolid : theme.textTertiary)
                    .frame(minWidth: 26, minHeight: 26)
                    .padding(.horizontal, steerableRunId != nil ? 9 : 0)
                    .background(canSend ? theme.accentSolidFill : theme.bgSubtle, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .help(steerableRunId != nil ? "Steer active run" : (runId != nil ? "Queue message" : "Send message"))
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 11)
        .padding(.bottom, 9)
        .background(
            RoundedRectangle(cornerRadius: AppRadius.xl, style: .continuous)
                .fill(colorScheme == .dark ? theme.elevated : theme.canvas)
        )
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.xl, style: .continuous)
                .strokeBorder(
                    isDropTargeted
                        ? theme.accent
                        : (composerFocused
                            ? theme.accent.opacity(colorScheme == .dark ? 0.78 : 0.72)
                            : (composerHovered ? theme.strongBorder : theme.subtleBorder)),
                    lineWidth: isDropTargeted ? 1.5 : (composerFocused ? 1.35 : 0.9)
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
            if sending {
                targetStore.showPaneError(
                    "Wait for the current message to finish sending before attaching images.",
                    secondary: secondaryPane
                )
                return false
            }
            for provider in providers {
                _ = provider.loadObject(ofClass: URL.self) { url, error in
                    Task {
                        let result: AttachmentImportResult
                        if let url {
                            result = await PendingImageAttachment.importAnyFileURLs([url])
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
        .shadow(
            color: composerFocused
                ? theme.accent.opacity(colorScheme == .dark ? 0.12 : 0.08)
                : theme.cardShadow,
            radius: composerFocused ? 14 : 16,
            y: composerFocused ? 5 : 7
        )
        .overlay(alignment: .bottom) {
            let row = threadId.flatMap { store.threadsById[$0] }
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
        panel.allowedContentTypes = [.item]
        if panel.runModal() == .OK {
            loadImageURLs(panel.urls, on: visit)
        }
    }

    private func loadImageURLs(_ urls: [URL], on visit: ComposerDraftState.Visit) {
        guard !urls.isEmpty else { return }
        let secondaryPane = !isPrimary
        Task {
            let result = await PendingImageAttachment.importAnyFileURLs(urls)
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
        let action = popup.updateTriggers(
            for: text,
            on: visit,
            hasWorkspaceRoot: cwd != nil,
            caretUtf16Offset: composerCursorLocation
        )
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

    private func setDraftText(_ updated: String, on visit: ComposerDraftState.Visit, moveCaretTo caretUtf16: Int? = nil) {
        if isPrimary { store.editDraft(updated, on: visit) }
        else { store.editSecondaryDraft(updated, on: visit) }
        if let caretUtf16 {
            composerCursorLocation = caretUtf16
            requestedCursorLocation = caretUtf16
            cursorSyncToken &+= 1
        }
    }

    private func beginEditingQueuedRun(_ item: FfiQueuedRunSummary, on visit: ComposerDraftState.Visit) {
        guard owns(visit), item.editable else { return }
        dismissPopups()
        editingQueuedRunId = item.runId
        setDraftText(item.text, on: visit, moveCaretTo: (item.text as NSString).length)
    }

    private func saveEditedQueuedRun(_ runId: String, on visit: ComposerDraftState.Visit) {
        guard owns(visit), let tid = threadId else { return }
        let updated = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !updated.isEmpty else { return }
        store.editQueuedRun(threadId: tid, runId: runId, text: updated, secondary: !isPrimary) {
            self.editingQueuedRunId = nil
            self.setDraftText("", on: visit, moveCaretTo: 0)
        }
    }

    private func applySlashCommand(_ item: SlashCommandOption, on visit: ComposerDraftState.Visit) {
        guard owns(visit) else { return }
        let range = popup.triggerRangeUtf16
        dismissPopups()
        let current = draft.text
        if current.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
            switch item.command {
            case "plan":
                if isPrimary { store.setActiveThreadInteractionMode("plan") }
                else { store.setSecondaryThreadInteractionMode("plan", on: visit) }
                setDraftText("", on: visit, moveCaretTo: 0)
                return
            case "build":
                if isPrimary { store.setActiveThreadInteractionMode("default") }
                else { store.setSecondaryThreadInteractionMode("default", on: visit) }
                setDraftText("", on: visit, moveCaretTo: 0)
                return
            case "clear":
                freshSessionArmed = true
                setDraftText("", on: visit, moveCaretTo: 0)
                return
            case "model":
                setDraftText("", on: visit, moveCaretTo: 0)
                showModelPopover = true
                return
            default:
                break
            }
        }
        if let range {
            let replaced = CaretTriggerReplacement.replace(in: current, utf16Range: range, with: "/\(item.command) ")
            setDraftText(replaced.text, on: visit, moveCaretTo: replaced.newCaretUtf16)
        } else if let slashIdx = current.lastIndex(of: "/") {
            let prefix = String(current[..<slashIdx])
            let updated = "\(prefix)/\(item.command) "
            setDraftText(updated, on: visit, moveCaretTo: (updated as NSString).length)
        }
    }

    private func insertMention(_ path: String, on visit: ComposerDraftState.Visit) {
        guard owns(visit) else { return }
        let current = draft.text
        let range = popup.triggerRangeUtf16
        dismissPopups()
        if let range {
            let replaced = CaretTriggerReplacement.replace(in: current, utf16Range: range, with: "@\(path) ")
            setDraftText(replaced.text, on: visit, moveCaretTo: replaced.newCaretUtf16)
        } else if let atIndex = current.lastIndex(of: "@") {
            let prefix = String(current[..<atIndex])
            let updated = "\(prefix)@\(path) "
            setDraftText(updated, on: visit, moveCaretTo: (updated as NSString).length)
        }
    }

    private func owns(_ visit: ComposerDraftState.Visit) -> Bool {
        draft.visit == visit && threadId == visit.origin.thread &&
            store.activeProfile?.environmentId == visit.origin.environment
    }

    private func applyModelSlashQuery(_ query: String, on visit: ComposerDraftState.Visit) {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty {
            setDraftText("", on: visit, moveCaretTo: 0)
            showModelPopover = true
            return
        }
        let enabledProviders = store.providers.filter(\.enabled)
        let pool = enabledProviders.isEmpty ? store.providers : enabledProviders
        for provider in pool {
            if let match = provider.models.first(where: {
                $0.slug.lowercased() == q || $0.name.lowercased() == q
            }) ?? provider.models.first(where: {
                $0.slug.lowercased().contains(q) || $0.name.lowercased().contains(q)
            }) {
                if isPrimary {
                    store.selectActiveThreadModel(
                        providerInstanceId: provider.instanceId,
                        driver: provider.driver,
                        model: match.slug
                    )
                } else if let tid = threadId, let envId = store.activeProfile?.environmentId {
                    let gen = store.connectionGeneration
                    let instanceId = provider.instanceId
                    let driver = provider.driver
                    let slug = match.slug
                    Task {
                        do {
                            try await store.runTypedCore(environmentId: envId, on: gen) { core, activeEnv in
                                let action = try core.prepareThreadEdit(
                                    environmentId: activeEnv,
                                    threadId: tid,
                                    edit: .setModel(
                                        providerInstanceId: instanceId,
                                        driver: driver,
                                        model: slug,
                                        reasoningEffort: nil,
                                        effortOptionId: nil,
                                        preservedOptions: []
                                    )
                                )
                                try core.dispatchPreparedThreadAction(action: action)
                            }
                        } catch is CancellationError {
                            return
                        } catch {
                            store.showPaneError(ClientStore.friendlyError(error), secondary: true)
                        }
                    }
                }
                setDraftText("", on: visit, moveCaretTo: 0)
                return
            }
        }
        setDraftText("", on: visit, moveCaretTo: 0)
        showModelPopover = true
    }

    private func send(_ visit: ComposerDraftState.Visit, runId: String?, queueIfActive: Bool) {
        guard owns(visit), canAct else { return }
        dismissPopups()
        let secondaryPane = !isPrimary
        if let editRunId = editingQueuedRunId {
            saveEditedQueuedRun(editRunId, on: visit)
            return
        }
        let pendingImages = store.pendingAttachments(for: visit, secondary: secondaryPane)

        if pendingImages.isEmpty, let slashAction = SlashCommandDispatch.parse(draft.text) {
            switch slashAction {
            case .sideChat(let prompt):
                if let tid = threadId {
                    setDraftText("", on: visit, moveCaretTo: 0)
                    store.startSideChat(fromThreadId: tid, prompt: prompt, secondary: secondaryPane)
                }
                return
            case .clearFreshSession:
                freshSessionArmed = true
                setDraftText("", on: visit, moveCaretTo: 0)
                return
            case .model(let query):
                applyModelSlashQuery(query, on: visit)
                return
            case .setInteractionMode(let mode):
                if isPrimary { store.setActiveThreadInteractionMode(mode) }
                else { store.setSecondaryThreadInteractionMode(mode, on: visit) }
                setDraftText("", on: visit, moveCaretTo: 0)
                return
            case .audit(let focus):
                if let tid = threadId {
                    let reviewers = store.configuredCrossModelAuditReviewers().map {
                        AuditReviewerTarget(instanceId: $0.instanceId, model: $0.model, optionsSummary: $0.optionsSummary)
                    }
                    let auditPrompt = CrossModelAuditPromptBuilder.build(
                        focus: focus,
                        currentInstanceId: thread?.providerInstanceId,
                        currentModel: thread?.modelSelection?.model ?? thread?.modelLabel,
                        configuredReviewers: reviewers
                    )
                    let useFresh = freshSessionArmed
                    let steerableRunId = thread?.steerableRunId
                    store.dispatchCustomMessage(
                        threadId: tid,
                        text: auditPrompt,
                        freshContext: useFresh,
                        runId: steerableRunId ?? runId,
                        queueIfActive: queueIfActive || steerableRunId == nil,
                        secondary: secondaryPane
                    ) {
                        self.freshSessionArmed = false
                        self.setDraftText("", on: visit, moveCaretTo: 0)
                    }
                }
                return
            case .compact(let text):
                if let tid = threadId {
                    store.dispatchCustomMessage(
                        threadId: tid,
                        text: text,
                        freshContext: false,
                        runId: runId,
                        queueIfActive: runId != nil,
                        secondary: secondaryPane
                    ) {
                        self.setDraftText("", on: visit, moveCaretTo: 0)
                    }
                }
                return
            }
        }

        if freshSessionArmed, pendingImages.isEmpty, let tid = threadId {
            let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            store.dispatchCustomMessage(
                threadId: tid,
                text: text,
                freshContext: true,
                runId: runId,
                queueIfActive: true,
                secondary: secondaryPane
            ) {
                self.freshSessionArmed = false
                self.setDraftText("", on: visit, moveCaretTo: 0)
            }
            return
        }

        // Use the rich path whenever images are attached or user explicitly chose Queue.
        let steerableRunId = thread?.steerableRunId
        if !pendingImages.isEmpty || (queueIfActive && runId != nil) {
            let mode: String
            let targetRunId: String?
            if let steerableRunId, !queueIfActive {
                mode = "steer_active"
                targetRunId = steerableRunId
            } else if runId != nil {
                mode = "queue_after_active"
                targetRunId = nil
            } else {
                mode = "start_immediately"
                targetRunId = nil
            }
            store.submitRichMessage(
                on: visit,
                dispatchMode: mode,
                targetRunId: targetRunId,
                secondary: secondaryPane
            )
            return
        }
        if isPrimary { store.sendCurrentMessage(on: visit) }
        else { store.sendSecondaryMessage(on: visit) }
    }

    private var transcriptFindKey: TranscriptFindKey {
        TranscriptFindKey(
            isShowing: isPrimary && store.showTranscriptFind,
            query: findQuery,
            caseSensitive: findCaseSensitive,
            rowCount: (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).count,
            threadId: threadId
        )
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

    private var bridgeCapabilityKey: BridgeCapabilityKey {
        BridgeCapabilityKey(
            canAct: canAct,
            threadId: threadId,
            hasThread: thread != nil,
            hasVisit: draft.visit != nil,
            model: thread?.modelSelection?.model,
            modelSwitchPending: store.isActiveThreadModelSwitchPending,
            providerCount: store.providers.count,
            showFind: store.showTranscriptFind,
            findMatchCount: cachedFindMatches.count
        )
    }

    private func syncCommandBridgeCapabilities() {
        guard isPrimary, let bridge = commandBridge else { return }
        bridge.canToggleTerminal = thread != nil && store.workspaceRoot(for: threadId) != nil
        bridge.canToggleModelPicker = canAct && thread != nil && draft.visit != nil
        bridge.canNavigateFindMatches = store.showTranscriptFind && !cachedFindMatches.isEmpty
        if canAct, !store.isActiveThreadModelSwitchPending, let thread {
            let selection = thread.modelSelection?.descriptor
            let providerDescriptors = store.providers.map(\.descriptor)
            if let target = ThreadModelSelectionResolver.resolveTarget(
                selection: selection,
                providers: providerDescriptors
            ), target.supportsEffortEditing {
                bridge.canCycleEffort = ThreadModelSelectionResolver.effortMenuChoices(for: target).count > 1
            } else {
                bridge.canCycleEffort = false
            }
        } else {
            bridge.canCycleEffort = false
        }
    }

    private func cyclePrimaryReasoningEffort() {
        guard isPrimary, let thread, let visit = draft.visit, owns(visit), canAct,
              !store.isActiveThreadModelSwitchPending else { return }
        let selection = thread.modelSelection?.descriptor
        let providerDescriptors = store.providers.map(\.descriptor)
        guard let target = ThreadModelSelectionResolver.resolveTarget(
            selection: selection,
            providers: providerDescriptors
        ), target.supportsEffortEditing else { return }
        let currentEffort = ThreadModelSelectionResolver.effort(
            from: selection,
            preferredOptionId: target.effortOptionId,
            knownChoices: target.reasoningOptions,
            excludedOptionIds: target.excludedReasoningOptionIds
        )
        let choices = ThreadModelSelectionResolver.effortMenuChoices(for: target)
        let currentIndex = choices.firstIndex { choice in
            choice.id.isEmpty
                ? !currentEffort.isExplicit
                : (currentEffort.rawValue?.caseInsensitiveCompare(choice.id) == .orderedSame
                    || currentEffort.level?.rawValue == choice.id)
        }
        guard let nextIndex = ReasoningEffortCycler.nextChoiceIndex(
            currentIndex: currentIndex,
            count: choices.count
        ) else { return }
        let choice = choices[nextIndex]
        store.setActiveThreadModelWithEffort(
            providerInstanceId: target.providerInstanceId,
            driver: target.driver,
            model: target.model,
            effortValue: choice.wireValue,
            effortOptionId: target.effortOptionId,
            preservedOptions: target.preservedOptions
        )
    }
}

private struct TranscriptFindKey: Equatable {
    let isShowing: Bool
    let query: String
    let caseSensitive: Bool
    let rowCount: Int
    let threadId: String?
}

private struct TelemetryHudPillView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let isPrimary: Bool
    let subagents: [FfiSubagentSummary]
    @Binding var showThreadFamilySheet: Bool

    @State private var showTelemetryPopover = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        let runningSubagents = subagents.filter(\.isRunning)
        let currentRows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows
        let stepsMetrics = TurnStepsMetrics.compute(from: currentRows)
        let tel = isPrimary ? store.liveTelemetry.activeTelemetry : store.liveTelemetry.secondaryTelemetry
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
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(theme.bgSurface, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .buttonStyle(.plain)
            .layoutPriority(1)
            .help("Click for Lineage, Live Speed, TTFT, Cache Hit, Turn Steps & Context Window")
            .popover(isPresented: $showTelemetryPopover, arrowEdge: .bottom) {
                ThreadTelemetryCard(
                    telemetry: tel,
                    steps: stepsMetrics,
                    subagents: subagents,
                    compact: false,
                    onOpenChildThread: { childId in
                        showTelemetryPopover = false
                        store.openChildThread(childId)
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
                        .foregroundStyle(tel.cpuPercent >= 80 ? theme.statusDanger : theme.textTertiary)
                    Text(String(format: "%.0f%%", tel.cpuPercent))
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textSecondary)
                    if tel.rssBytes > 0 {
                        let mb = Double(tel.rssBytes) / 1_048_576.0
                        Text(mb >= 1024 ? String(format: "· %.1fG", mb / 1024.0) : String(format: "· %.0fM", mb))
                            .font(AppTypography.monoCaption)
                            .foregroundStyle(theme.textTertiary)
                    }
                }
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .layoutPriority(1)
            .help("Host CPU & Memory RSS (click to open Usage & Monitor)")
        }
    }
}

private struct BridgeCapabilityKey: Equatable {
    let canAct: Bool
    let threadId: String?
    let hasThread: Bool
    let hasVisit: Bool
    let model: String?
    let modelSwitchPending: Bool
    let providerCount: Int
    let showFind: Bool
    let findMatchCount: Int
}

private struct CommandBridgeObserverModifier: ViewModifier {
    let isPrimary: Bool
    let commandBridge: WorkbenchCommandBridge?
    let capabilityKey: BridgeCapabilityKey
    let onSyncCapabilities: () -> Void
    let onToggleTerminal: () -> Void
    let onToggleModelPicker: () -> Void
    let onCycleEffort: () -> Void
    let onFocusFindField: () -> Void
    let onFindStep: (Int) -> Void

    func body(content: Content) -> some View {
        content
            .onChange(of: capabilityKey, initial: true) { _, _ in
                if isPrimary { onSyncCapabilities() }
            }
            .onChange(of: commandBridge?.toggleTerminalSignal ?? 0) { _, _ in
                if isPrimary { onToggleTerminal() }
            }
            .onChange(of: commandBridge?.toggleModelPickerSignal ?? 0) { _, _ in
                if isPrimary { onToggleModelPicker() }
            }
            .onChange(of: commandBridge?.cycleEffortSignal ?? 0) { _, _ in
                if isPrimary { onCycleEffort() }
            }
            .onChange(of: commandBridge?.focusFindFieldSignal ?? 0) { _, _ in
                if isPrimary { onFocusFindField() }
            }
            .onChange(of: commandBridge?.findStepSignal ?? 0) { _, _ in
                if isPrimary { onFindStep(commandBridge?.findStepDirection ?? 1) }
            }
    }
}
