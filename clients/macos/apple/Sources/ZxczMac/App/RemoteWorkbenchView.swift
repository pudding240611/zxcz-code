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
    @State private var splitTree: WorkbenchSplitTree<WorkbenchSession> = .split(
        direction: .horizontal,
        ratio: 0.56,
        first: .leaf(.primary),
        second: .leaf(.secondary)
    )
    @State private var dragStartPrimaryWidth: CGFloat? = nil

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
                    let dividerW: CGFloat = 1
                    let totalW = geometry.size.width
                    let primaryW = WorkbenchSplitTree<WorkbenchSession>.resolvedPrimaryWidth(
                        totalWidth: totalW,
                        ratio: splitTree.rootRatio,
                        dividerWidth: dividerW,
                        minPrimary: 360,
                        minSecondary: 320
                    )
                    let secondaryW = max(320, totalW - primaryW - dividerW)
                    HStack(spacing: 0) {
                        pane(.primary)
                            .frame(width: primaryW, height: geometry.size.height)

                        // Double-click divider resets to 50/50 equal split without recreating child views.
                        Rectangle()
                            .fill(theme.hairlineBorder)
                            .frame(width: dividerW, height: geometry.size.height)
                            .overlay {
                                Color.clear
                                    .frame(width: 9, height: geometry.size.height)
                                    .contentShape(Rectangle())
                                    .onHover { hovering in
                                        if hovering { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
                                    }
                                    .gesture(
                                        DragGesture(minimumDistance: 1)
                                            .onChanged { value in
                                                let base = dragStartPrimaryWidth ?? primaryW
                                                if dragStartPrimaryWidth == nil { dragStartPrimaryWidth = primaryW }
                                                let nextRatio = Double((base + value.translation.width) / max(1, totalW - dividerW))
                                                splitTree = splitTree.updatingRootRatio(nextRatio)
                                            }
                                            .onEnded { _ in
                                                dragStartPrimaryWidth = nil
                                            }
                                    )
                                    .onTapGesture(count: 2) {
                                        withAnimation(.easeInOut(duration: 0.16)) {
                                            splitTree = splitTree.equalized()
                                        }
                                    }
                            }
                            .zIndex(2)

                        pane(.secondary)
                            .frame(width: secondaryW, height: geometry.size.height)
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
    @State private var hasMountedTerminalDrawer: Bool = false
    private struct PendingRevertRequest: Identifiable {
        let id = UUID()
        let threadId: String
        let promptText: String
        let target: FfiRollbackTarget?
        let secondary: Bool
    }

    @State private var showThreadFamilySheet: Bool = false
    @State private var showModelPopover: Bool = false
    @State private var showComposerOptionsPopover: Bool = false
    @State private var pendingRevert: PendingRevertRequest? = nil
    @State private var invertFollowUpPreview: Bool = false
    @State private var activeProviderAuthSheet: ActiveProviderAuthSheet? = nil
    @State private var showDedicatedProvidersSettingsSheet: Bool = false
    @State private var dismissedProviderNotices: [String: String] = [:]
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
            let paneAuthErrorState = isPrimary ? store.primaryAuthErrorState : store.secondaryAuthErrorState
            let threadProvider = store.provider(forThread: thread)
            let threadNotice = threadProvider?.threadAuthNotice
            let visibleThreadNotice: ThreadProviderAuthNotice? = {
                guard let threadNotice,
                      dismissedProviderNotices[threadNotice.instanceId] != threadNotice.dismissSignature else {
                    return nil
                }
                return threadNotice
            }()
            let suppressDuplicateAuthError = ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
                paneError: paneError,
                paneErrorOriginProviderId: paneAuthErrorState?.originProviderInstanceId,
                threadProviderNotice: visibleThreadNotice
            )
            if let error = paneError, !suppressDuplicateAuthError {
                let errorMatchesAuthExpiry = ProviderAuthHealth.isAuthExpiredMessage(error)
                let errorOriginProvider: FfiProviderEntry? = {
                    if let frozen = paneAuthErrorState, frozen.errorText == error {
                        return store.providers.first(where: { $0.instanceId == frozen.originProviderInstanceId })
                    }
                    return nil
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
               let notice = visibleThreadNotice {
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
            activeProviderAuthSheet = nil
            showDedicatedProvidersSettingsSheet = false
        }
        .onChange(of: store.providers.compactMap { $0.threadAuthNotice?.dismissSignature }) { _, _ in
            let activeSignatures = Dictionary(uniqueKeysWithValues: store.providers.compactMap { provider -> (String, String)? in
                guard let notice = provider.threadAuthNotice else { return nil }
                return (notice.instanceId, notice.dismissSignature)
            })
            dismissedProviderNotices = dismissedProviderNotices.filter { key, sig in
                activeSignatures[key] == sig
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
                        if showTerminalDrawer { hasMountedTerminalDrawer = true }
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
                // Clear macOS hidden-titlebar traffic lights when the sidebar is collapsed.
                Spacer().frame(width: 58)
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

                // Clean VS Code breadcrumb: `project / thread title`
                let projectTitle: String? = threadId
                    .flatMap { store.threadsById[$0]?.projectId }
                    .flatMap { pid in store.sidebar.projects.first(where: { $0.id == pid })?.title }
                if let title = thread?.title, !title.isEmpty {
                    let isSummarizing = threadId.flatMap { store.threadsById[$0]?.isRegeneratingTitle } == true
                    HStack(spacing: 6) {
                        if let projectTitle, !projectTitle.isEmpty, projectTitle.lowercased() != "no project" {
                            Text("\(projectTitle) /")
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(theme.textTertiary)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        Text(verbatim: title)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(theme.textEmphasis)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .accessibilityAddTraits(.isHeader)
                        if isSummarizing {
                            Label("Summarizing…", systemImage: "sparkles")
                                .font(AppTypography.micro)
                                .foregroundStyle(theme.accentText)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(theme.accentSoft, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        }
                    }
                } else {
                    Text("Session")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(theme.textEmphasis)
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
            }

            Spacer(minLength: AppSpacing.sm)

            // Crisp VS Code Modern underline tabs (Session · Changes · Files)
            let diffCount = diff?.files.count ?? 0
            HStack(spacing: 4) {
                ForEach(SessionSurface.allCases) { item in
                    let active = surface == item
                    Button {
                        withAnimation(.easeInOut(duration: 0.14)) { surface = item }
                    } label: {
                        HStack(spacing: 5) {
                            Text(item == .conversation ? "Session" : item.label)
                                .font(.system(size: 12, weight: active ? .medium : .regular))
                                .foregroundStyle(active ? theme.textEmphasis : theme.textSecondary)
                                .lineLimit(1)
                            if item == .changes && diffCount > 0 {
                                Text("\(diffCount)")
                                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                                    .foregroundStyle(active ? theme.accentText : theme.textSecondary)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(active ? theme.accentSoft : theme.bgSubtle, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                            }
                        }
                        .padding(.horizontal, 8)
                        .frame(height: 38)
                        .overlay(alignment: .bottom) {
                            if active {
                                Rectangle()
                                    .fill(theme.accentText)
                                    .frame(height: 2)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(2)
            .disabled(thread == nil)

            if thread != nil {
                Rectangle()
                    .fill(theme.hairlineBorder)
                    .frame(width: 0.75, height: 14)
            }

            // Quiet borderless-until-hover toolbar utility actions
            if thread != nil {
                HStack(spacing: AppSpacing.xxs) {
                    if store.workspaceRoot(for: threadId) != nil {
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                showTerminalDrawer.toggle()
                                if showTerminalDrawer { hasMountedTerminalDrawer = true }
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
        .frame(height: 38)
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
            let currentInstanceId = store.resolvedProviderInstanceId(forThread: thread)
            let pillTitle: String = {
                if let instanceId = currentInstanceId,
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
                HStack(spacing: 4) {
                    Text(verbatim: pillTitle)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(theme.textTertiary)
                }
                .padding(.horizontal, 6)
                .frame(height: 24)
                .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(!canAct)
            .help("Switch model (⌘/)")
            .popover(isPresented: $showModelPopover, arrowEdge: .top) {
                TwoColumnModelPickerPopover(
                    providers: store.providers.filter { $0.enabled && (!$0.models.isEmpty || $0.threadAuthNotice != nil) },
                    currentProviderInstanceId: currentInstanceId,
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
                        guard !store.isActiveThreadOptionEditPending else { return }
                        showModelPopover = false
                        guard owns(visit), canAct else { return }
                        let currentMode = thread.interactionMode == "plan" ? "plan" : "default"
                        let targetModelDesc = provider.descriptor.models.first(where: { $0.slug == model.slug })
                        let carriedOptions = targetModelDesc.map {
                            ThreadModelSelectionResolver.compatibleOptions(
                                from: thread.modelSelection?.descriptor.options ?? [],
                                for: $0
                            )
                        } ?? []
                        let reasoningId = model.reasoningOptionId
                        let carriedEffort = reasoningId.flatMap { rid in
                            carriedOptions.first(where: { $0.id == rid })?.value.textValue
                        }
                        let otherCarriedOptions = reasoningId.map { rid in
                            carriedOptions.filter { $0.id != rid }
                        } ?? carriedOptions
                        MacPreferences.shared.setRememberedModel(
                            RememberedModeModel(
                                providerInstanceId: provider.instanceId,
                                driver: provider.driver,
                                model: model.slug,
                                effortValue: carriedEffort,
                                effortOptionId: reasoningId
                            ),
                            forMode: currentMode
                        )
                        store.selectActiveThreadModel(
                            providerInstanceId: provider.instanceId,
                            driver: provider.driver,
                            model: model.slug,
                            reasoningEffort: carriedEffort,
                            effortOptionId: reasoningId,
                            preservedOptions: otherCarriedOptions.map(\.ffi)
                        )
                    }
                )
                .disabled(store.isActiveThreadOptionEditPending)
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
    private func composerOptionsPopover(visit: ComposerDraftState.Visit) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                showComposerOptionsPopover = false
                pickImages(for: visit)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "paperclip")
                        .font(.system(size: 11.5))
                        .frame(width: 16)
                    Text("Attach Files or Images…")
                        .font(.system(size: 12))
                    Spacer()
                    Text("⌘V")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.textTertiary)
                }
                .foregroundStyle(theme.textPrimary)
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isPrimary, let thread {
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

                Divider().opacity(0.5)

                Button {
                    guard owns(visit), canAct else { return }
                    let targetMode = isPlan ? "default" : "plan"
                    switchInteractionModeWithMemory(
                        to: targetMode,
                        currentThread: thread,
                        currentTarget: modelTarget,
                        currentEffort: currentEffort
                    )
                    showComposerOptionsPopover = false
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: isPlan ? "list.bullet.clipboard.fill" : "list.bullet.clipboard")
                            .font(.system(size: 11.5))
                            .foregroundStyle(isPlan ? theme.accentText : theme.textSecondary)
                            .frame(width: 16)
                        Text("Plan Mode")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.textPrimary)
                        Spacer()
                        Text(isPlan ? "On" : "Off")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(isPlan ? theme.accentText : theme.textTertiary)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .background(isPlan ? theme.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canAct)

                if modelTarget?.supportsEffortEditing == true, effortChoices.count > 1 {
                    Divider().opacity(0.5)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Reasoning Effort")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(theme.textTertiary)
                            .padding(.horizontal, 8)
                        LazyVGrid(
                            columns: [GridItem(.adaptive(minimum: 56), spacing: 4)],
                            alignment: .leading,
                            spacing: 4
                        ) {
                            ForEach(effortChoices) { choice in
                                let isChecked = choice.id.isEmpty
                                    ? !currentEffort.isExplicit
                                    : (currentEffort.rawValue?.caseInsensitiveCompare(choice.id) == .orderedSame
                                        || currentEffort.level?.rawValue == choice.id)
                                Button {
                                    guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending,
                                          let target = modelTarget else { return }
                                    applyReasoningEffortChoice(choice, target: target, thread: thread)
                                    showComposerOptionsPopover = false
                                } label: {
                                    Text(choice.label)
                                        .font(.system(size: 11, weight: isChecked ? .semibold : .regular))
                                        .foregroundStyle(isChecked ? theme.accentText : theme.textSecondary)
                                        .lineLimit(1)
                                        .frame(maxWidth: .infinity)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 3.5)
                                        .background(isChecked ? theme.accentSoft : theme.bgSubtle, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 8)
                    }
                }

                let fastControl = ThreadModelSelectionResolver.fastControl(for: modelTarget, selection: selection)
                let secondaryOptions = ThreadModelSelectionResolver.secondaryOptionDescriptors(for: modelTarget)
                if let target = modelTarget, (fastControl != nil || !secondaryOptions.isEmpty) {
                    Divider().opacity(0.5)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Model Options")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(theme.textTertiary)
                            .padding(.horizontal, 8)
                        if let fast = fastControl {
                            Button {
                                guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                                applyModelOptionValue(
                                    optionId: fast.optionId,
                                    value: fast.isActive ? fast.inactiveValue : fast.activeValue,
                                    target: target
                                )
                                showComposerOptionsPopover = false
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "bolt.fill")
                                        .font(.system(size: 11))
                                        .foregroundStyle(fast.isActive ? Color.orange : theme.textSecondary)
                                        .frame(width: 16)
                                    Text(fast.label)
                                        .font(.system(size: 12))
                                        .foregroundStyle(theme.textPrimary)
                                    Spacer()
                                    Text(fast.isActive ? "On" : "Off")
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(fast.isActive ? Color.orange : theme.textTertiary)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(fast.isActive ? Color.orange.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(!canAct || store.isActiveThreadModelSwitchPending)
                            .help(fast.description ?? "Toggle \(fast.label)")
                        }
                        ForEach(secondaryOptions) { descriptor in
                            switch descriptor.kind {
                            case .boolean:
                                let isOn = ThreadModelSelectionResolver.effectiveBoolValue(for: descriptor, in: selection)
                                Button {
                                    guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                                    applyModelOptionValue(
                                        optionId: descriptor.id,
                                        value: .bool(!isOn),
                                        target: target
                                    )
                                    showComposerOptionsPopover = false
                                } label: {
                                    HStack(spacing: 8) {
                                        Image(systemName: isOn ? "checkmark.circle.fill" : "circle")
                                            .font(.system(size: 11))
                                            .foregroundStyle(isOn ? theme.accentText : theme.textSecondary)
                                            .frame(width: 16)
                                        Text(descriptor.label)
                                            .font(.system(size: 12))
                                            .foregroundStyle(theme.textPrimary)
                                        Spacer()
                                        Text(isOn ? "On" : "Off")
                                            .font(.system(size: 11, weight: .medium))
                                            .foregroundStyle(isOn ? theme.accentText : theme.textTertiary)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .background(isOn ? theme.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(!canAct || store.isActiveThreadModelSwitchPending)
                                .help(descriptor.description ?? "")
                            case .select:
                                let activeVal = ThreadModelSelectionResolver.effectiveTextValue(for: descriptor, in: selection)
                                let activeLabel = descriptor.options.first(where: { $0.id == activeVal })?.label ?? activeVal ?? "Default"
                                HStack(spacing: 8) {
                                    Text(descriptor.label)
                                        .font(.system(size: 12))
                                        .foregroundStyle(theme.textPrimary)
                                    Spacer()
                                    Menu {
                                        ForEach(descriptor.options) { opt in
                                            Button {
                                                guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                                                applyModelOptionValue(
                                                    optionId: descriptor.id,
                                                    value: .text(opt.id),
                                                    target: target
                                                )
                                                showComposerOptionsPopover = false
                                            } label: {
                                                if opt.id == activeVal {
                                                    Label(opt.label, systemImage: "checkmark")
                                                } else {
                                                    Text(opt.label)
                                                }
                                            }
                                        }
                                    } label: {
                                        HStack(spacing: 3) {
                                            Text(activeLabel)
                                                .font(.system(size: 11, weight: .medium))
                                            Image(systemName: "chevron.down")
                                                .font(.system(size: 8, weight: .semibold))
                                        }
                                        .foregroundStyle(theme.textSecondary)
                                    }
                                    .menuStyle(.borderlessButton)
                                    .fixedSize()
                                    .disabled(!canAct || store.isActiveThreadModelSwitchPending)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                            }
                        }
                    }
                }

                Divider().opacity(0.5)
                let rMode = ThreadRuntimeMode.resolve(thread.runtimeMode)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Runtime Access")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(theme.textTertiary)
                        .padding(.horizontal, 8)
                    ForEach(ThreadRuntimeMode.allCases) { mode in
                        let selected = rMode == mode
                        Button {
                            guard owns(visit), canAct else { return }
                            store.setActiveThreadRuntimeMode(mode.rawValue)
                            showComposerOptionsPopover = false
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: mode.symbolName)
                                    .font(.system(size: 11))
                                    .foregroundStyle(selected ? theme.accentText : theme.textSecondary)
                                    .frame(width: 16)
                                Text(mode.menuLabel)
                                    .font(.system(size: 12))
                                    .foregroundStyle(selected ? theme.textEmphasis : theme.textPrimary)
                                Spacer()
                                if selected {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(theme.accentText)
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(selected ? theme.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(8)
        .frame(width: 248)
        .background(theme.elevated)
    }

    private func sessionBody(_ thread: FfiThreadDetailViewModel, visit: ComposerDraftState.Visit) -> some View {
        let generation = store.connectionGeneration
        return VStack(spacing: 0) {
            if !canAct {
                HStack {
                    Text("Not live. Actions are paused.")
                    Spacer()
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
                    onRevertPrompt: { text, runId in
                        if isRunLive {
                            store.showPaneError("Interrupt the current turn before reverting checkpoints.", secondary: !isPrimary)
                            return
                        }
                        let target = runId.flatMap { store.resolveRollbackTarget(threadId: thread.threadId, runId: $0) }
                        pendingRevert = PendingRevertRequest(
                            threadId: thread.threadId,
                            promptText: text,
                            target: target,
                            secondary: !isPrimary
                        )
                    },
                    onForkResponse: { content, runId in
                        store.forkThreadFromResponse(content, runId: runId, secondary: !isPrimary)
                    },
                    onAskInSideThread: { quote in
                        let trimmedQuote = quote.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmedQuote.isEmpty else { return }
                        let framed = trimmedQuote
                            .components(separatedBy: .newlines)
                            .map { "> \($0)" }
                            .joined(separator: "\n") + "\n\nExplain or follow up on the quoted passage above."
                        store.startSideChat(fromThreadId: thread.threadId, prompt: framed, secondary: !isPrimary)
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
                    isAgentRunning: thread.activeRunId != nil,
                    onSendReview: { reviewMarkdown in
                        guard owns(visit) else { return }
                        if isPrimary { store.editDraft(reviewMarkdown, on: visit) }
                        else { store.editSecondaryDraft(reviewMarkdown, on: visit) }
                        surface = .conversation
                    },
                    onSendReviewImmediately: { reviewMarkdown in
                        guard owns(visit), let tid = threadId else { return }
                        store.dispatchCustomMessage(
                            threadId: tid,
                            text: reviewMarkdown,
                            freshContext: false,
                            runId: thread.steerableRunId ?? thread.activeRunId,
                            queueIfActive: thread.activeRunId != nil,
                            secondary: !isPrimary
                        )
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

            let blockedChildren = store.sidebar.threads.filter {
                !$0.archived && $0.parentThreadId == thread.threadId && $0.pendingRequestId != nil
            }
            if !blockedChildren.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "hand.raised.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(theme.statusWarning)
                    Text(blockedChildren.count == 1
                         ? "Subagent \"\(blockedChildren[0].title)\" is waiting for approval"
                         : "\(blockedChildren.count) subagents are waiting for approval")
                        .font(AppTypography.captionMedium)
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Button("Jump") {
                        store.openChildThread(blockedChildren[0].id)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(theme.statusWarning.opacity(colorScheme == .dark ? 0.14 : 0.10), in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                        .strokeBorder(theme.statusWarning.opacity(0.38), lineWidth: 0.75)
                )
                .frame(maxWidth: 780)
                .padding(.horizontal, 24)
                .padding(.bottom, 6)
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

            // Keep terminal drawer mounted once opened so collapsing hides it without tearing down the live PTY session.
            if (showTerminalDrawer || hasMountedTerminalDrawer),
               let tid = threadId,
               let checkout = store.checkoutTarget(for: tid) {
                TerminalDrawerView(
                    threadId: tid,
                    cwd: checkout.path,
                    worktreePath: checkout.isWorktree ? checkout.path : nil,
                    isCollapsed: !showTerminalDrawer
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
        .confirmationDialog(
            pendingRevert?.target != nil ? "Revert to before this message?" : "Revert unavailable for this turn",
            isPresented: Binding(
                get: { pendingRevert != nil },
                set: { if !$0 { pendingRevert = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let req = pendingRevert {
                if let target = req.target {
                    if target.canRestoreFiles {
                        Button("Revert & Restore Files", role: .destructive) {
                            pendingRevert = nil
                            store.rollbackToCheckpoint(
                                threadId: req.threadId,
                                target: target,
                                restoreFiles: true,
                                restoredPrompt: req.promptText,
                                secondary: req.secondary
                            )
                        }
                    }
                    Button("Revert Conversation Only", role: target.canRestoreFiles ? nil : .destructive) {
                        pendingRevert = nil
                        store.rollbackToCheckpoint(
                            threadId: req.threadId,
                            target: target,
                            restoreFiles: false,
                            restoredPrompt: req.promptText,
                            secondary: req.secondary
                        )
                    }
                    Button("Copy to Composer Only") {
                        pendingRevert = nil
                        store.reusePromptInActiveComposer(req.promptText, secondary: req.secondary)
                    }
                } else {
                    Button("Copy to Composer") {
                        pendingRevert = nil
                        store.reusePromptInActiveComposer(req.promptText, secondary: req.secondary)
                    }
                }
                Button("Cancel", role: .cancel) {
                    pendingRevert = nil
                }
            }
        } message: {
            if let req = pendingRevert {
                if req.target != nil {
                    Text("Removes this message and all following turns from the thread and restores the prompt into the composer.")
                } else {
                    Text("This turn does not have a rewindable checkpoint. You can still copy the prompt into the composer.")
                }
            }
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
                let currentOriginId = (isPrimary ? store.primaryAuthErrorState : store.secondaryAuthErrorState)?.originProviderInstanceId
                if ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
                    paneError: currentError,
                    paneErrorOriginProviderId: currentOriginId,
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
        let steerableRunId = thread?.steerableRunId
        let defaultQueueIfActive = prefs.followUpBehavior == .queue
        let trimmedText = currentText.trimmingCharacters(in: .whitespacesAndNewlines)
        let followUpDecision = ComposerFollowUpResolver.resolve(
            hasActiveRun: runId != nil,
            hasSteerableRun: steerableRunId != nil,
            defaultQueueIfActive: defaultQueueIfActive,
            invertModifierHeld: invertFollowUpPreview,
            trimmedText: trimmedText
        )
        let willSteerOnSend = followUpDecision.willSteer
        let hint: String = {
            if runId != nil {
                return willSteerOnSend
                    ? "Steer active run…  (hold ⌥ to Queue · / commands)"
                    : "Queue a follow-up…  (hold ⌥ to Steer · / commands)"
            }
            return "Ask anything…  (/ commands · @ files)"
        }()
        let filteredSlash = filteredSlashCommands
        let activeMentionResults = popup.visit == visit ? popup.mentionResults : []
        let activePopupCount = !filteredSlash.isEmpty ? min(filteredSlash.count, 8) : min(activeMentionResults.count, 6)
        let queuedRuns = thread?.queuedRuns ?? []
        let outboxItems = store.outboxItems(for: threadId)
        let quotaWait = store.activeQuotaWait(for: threadId)
        let remoteStop = threadId.flatMap { store.unconfirmedRemoteStopPresentation(for: $0, detail: thread) }
        return VStack(alignment: .leading, spacing: 6) {
            if let quotaWait, let tid = threadId {
                HStack(spacing: 8) {
                    Image(systemName: "hourglass.badge.exclamationmark")
                        .font(.system(size: 12))
                        .foregroundStyle(theme.statusWarning)
                    Text("\(quotaWait.providerLabel) · Quota limit · Retry at \(quotaWait.retryAt.formatted(date: .omitted, time: .standard))")
                        .font(AppTypography.captionMedium.monospacedDigit())
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Button("Cancel") {
                        store.cancelQuotaWait(for: tid)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)

                    if isPrimary {
                        Button("Switch Model") {
                            store.cancelQuotaWait(for: tid)
                            showModelPopover = true
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(theme.statusWarning.opacity(colorScheme == .dark ? 0.14 : 0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.statusWarning.opacity(0.36), lineWidth: 0.7))
            }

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

            if !outboxItems.isEmpty, let tid = threadId {
                outboxShelfView(items: outboxItems, threadId: tid, visit: visit)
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
                    onSubmit: {
                        send(visit, runId: runId, queueIfActive: defaultQueueIfActive)
                    },
                    onInvertSubmit: {
                        send(visit, runId: runId, queueIfActive: !defaultQueueIfActive)
                    },
                    onInvertModifierPreviewChange: { active in
                        withAnimation(.easeOut(duration: 0.12)) {
                            invertFollowUpPreview = active
                        }
                    },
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

            // Simplified 3-control composer bar: '+' popover, borderless model name, and circular/rounded send action
            HStack(spacing: 6) {
                Button {
                    showComposerOptionsPopover.toggle()
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(showComposerOptionsPopover ? theme.accentText : theme.textSecondary)
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .fill(showComposerOptionsPopover ? theme.accentSoft : Color.clear)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .strokeBorder(showComposerOptionsPopover ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.75)
                        )
                }
                .buttonStyle(.plain)
                .disabled(!canAct || sending)
                .help("Attach files, toggle Plan mode, Reasoning Effort & Runtime Access")
                .popover(isPresented: $showComposerOptionsPopover, arrowEdge: .top) {
                    composerOptionsPopover(visit: visit)
                }

                modelMenuPill

                // Interactive model parameters (Effort, Fast/Service Tier, extra model options) & active Plan badge
                if isPrimary, let thread {
                    let selection = thread.modelSelection?.descriptor
                    let providerDescriptors = store.providers.map(\.descriptor)
                    let target = ThreadModelSelectionResolver.resolveTarget(selection: selection, providers: providerDescriptors)
                    let effort = ThreadModelSelectionResolver.effort(
                        from: selection,
                        preferredOptionId: target?.effortOptionId,
                        knownChoices: target?.reasoningOptions ?? [],
                        excludedOptionIds: target?.excludedReasoningOptionIds ?? []
                    )
                    let effortChoices = ThreadModelSelectionResolver.effortMenuChoices(for: target)
                    if let target, target.supportsEffortEditing, effortChoices.count > 1 {
                        let defaultEffortLabel = ThreadModelSelectionResolver.defaultEffortLabel(for: target)
                        let pillLabel = effort.isExplicit ? effort.label : (defaultEffortLabel ?? effort.label)
                        Menu {
                            let autoTitle = defaultEffortLabel.map { "Auto (\($0))" } ?? ReasoningEffortLevel.auto.label
                            Button {
                                guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                                applyReasoningEffortChoice(
                                    ThreadEffortChoice(id: "", label: ReasoningEffortLevel.auto.label),
                                    target: target,
                                    thread: thread
                                )
                            } label: {
                                if !effort.isExplicit {
                                    Label(autoTitle, systemImage: "checkmark")
                                } else {
                                    Text(autoTitle)
                                }
                            }
                            Divider()
                            ForEach(effortChoices.filter { !$0.id.isEmpty }) { choice in
                                let isChecked = effort.rawValue?.caseInsensitiveCompare(choice.id) == .orderedSame
                                    || effort.level?.rawValue == choice.id
                                let label = choice.isDefault ? "\(choice.label) (Default)" : choice.label
                                Button {
                                    guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                                    applyReasoningEffortChoice(choice, target: target, thread: thread)
                                } label: {
                                    if isChecked {
                                        Label(label, systemImage: "checkmark")
                                    } else {
                                        Text(label)
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 3) {
                                Text(verbatim: pillLabel)
                                    .font(.system(size: 11.5, weight: effort.isExplicit ? .medium : .regular))
                                    .foregroundStyle(effort.isExplicit ? theme.textPrimary : theme.textSecondary)
                                    .lineLimit(1)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 8, weight: .semibold))
                                    .foregroundStyle(theme.textTertiary)
                            }
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .background(
                                effort.isExplicit ? theme.bgSubtle : Color.clear,
                                in: RoundedRectangle(cornerRadius: 5, style: .continuous)
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .fixedSize()
                        .disabled(!canAct || store.isActiveThreadModelSwitchPending)
                        .help(
                            store.resolvedMenuBindingsById["thread.cycleEffort"]?.displayShortcut
                                .map { "Reasoning effort (\($0))" } ?? "Reasoning effort"
                        )
                    }

                    if let target, let fast = ThreadModelSelectionResolver.fastControl(for: target, selection: selection) {
                        Button {
                            guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                            applyModelOptionValue(
                                optionId: fast.optionId,
                                value: fast.isActive ? fast.inactiveValue : fast.activeValue,
                                target: target
                            )
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "bolt.fill")
                                    .font(.system(size: 9.5, weight: .semibold))
                                Text(verbatim: fast.label)
                                    .font(.system(size: 11, weight: fast.isActive ? .semibold : .regular))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(fast.isActive ? Color.orange : theme.textTertiary)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .background(
                                fast.isActive ? Color.orange.opacity(0.14) : Color.clear,
                                in: RoundedRectangle(cornerRadius: 5, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    .strokeBorder(fast.isActive ? Color.orange.opacity(0.32) : Color.clear, lineWidth: 0.75)
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(!canAct || store.isActiveThreadModelSwitchPending)
                        .help(fast.description ?? "Toggle \(fast.label)")
                    }

                    if let target {
                        let secondaryOptions = ThreadModelSelectionResolver.secondaryOptionDescriptors(for: target)
                        ForEach(secondaryOptions) { descriptor in
                            switch descriptor.kind {
                            case .boolean:
                                let isOn = ThreadModelSelectionResolver.effectiveBoolValue(for: descriptor, in: selection)
                                Button {
                                    guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                                    applyModelOptionValue(
                                        optionId: descriptor.id,
                                        value: .bool(!isOn),
                                        target: target
                                    )
                                } label: {
                                    Text(verbatim: descriptor.label)
                                        .font(.system(size: 11, weight: isOn ? .semibold : .regular))
                                        .foregroundStyle(isOn ? theme.accentText : theme.textTertiary)
                                        .lineLimit(1)
                                        .padding(.horizontal, 6)
                                        .frame(height: 22)
                                        .background(
                                            isOn ? theme.accentSoft : Color.clear,
                                            in: RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                .strokeBorder(isOn ? theme.accentBorder : Color.clear, lineWidth: 0.75)
                                        )
                                        .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .disabled(!canAct || store.isActiveThreadModelSwitchPending)
                                .help(descriptor.description ?? "Toggle \(descriptor.label)")
                            case .select:
                                let activeVal = ThreadModelSelectionResolver.effectiveTextValue(for: descriptor, in: selection)
                                let activeLabel = descriptor.options.first(where: { $0.id == activeVal })?.label ?? activeVal ?? descriptor.label
                                Menu {
                                    ForEach(descriptor.options) { opt in
                                        Button {
                                            guard owns(visit), canAct, !store.isActiveThreadModelSwitchPending else { return }
                                            applyModelOptionValue(
                                                optionId: descriptor.id,
                                                value: .text(opt.id),
                                                target: target
                                            )
                                        } label: {
                                            if opt.id == activeVal {
                                                Label(opt.label, systemImage: "checkmark")
                                            } else {
                                                Text(opt.label)
                                            }
                                        }
                                    }
                                } label: {
                                    HStack(spacing: 3) {
                                        Text(verbatim: activeLabel)
                                            .font(.system(size: 11, weight: .regular))
                                            .foregroundStyle(theme.textSecondary)
                                            .lineLimit(1)
                                        Image(systemName: "chevron.down")
                                            .font(.system(size: 8, weight: .semibold))
                                            .foregroundStyle(theme.textTertiary)
                                    }
                                    .padding(.horizontal, 6)
                                    .frame(height: 22)
                                    .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                }
                                .menuStyle(.borderlessButton)
                                .menuIndicator(.hidden)
                                .fixedSize()
                                .disabled(!canAct || store.isActiveThreadModelSwitchPending)
                                .help(descriptor.description ?? descriptor.label)
                            }
                        }
                    }

                    if thread.interactionMode == "plan" {
                        Button {
                            guard owns(visit), canAct else { return }
                            switchInteractionModeWithMemory(to: "default", currentThread: thread, currentTarget: target, currentEffort: effort)
                        } label: {
                            HStack(spacing: 3) {
                                Text("Plan")
                                    .font(.system(size: 11, weight: .medium))
                                Image(systemName: "xmark")
                                    .font(.system(size: 8.5, weight: .semibold))
                            }
                            .foregroundStyle(theme.accentText)
                            .padding(.horizontal, 6)
                            .frame(height: 20)
                            .background(theme.accentSoft, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .help("Plan mode active — click to return to normal mode")
                    }
                }

                Spacer(minLength: 6)
                if let runId {
                    Button(role: .destructive) {
                        guard owns(visit), canAct, thread?.activeRunId == runId else { return }
                        if isPrimary { store.interruptActiveRun() }
                        else { store.interruptSecondaryRun(on: visit, runId: runId) }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.fill").font(.system(size: 8.5))
                            Text("Stop").font(.system(size: 11.5, weight: .medium))
                        }
                        .padding(.horizontal, 9)
                        .frame(height: 24)
                        .background(theme.statusDanger.opacity(colorScheme == .dark ? 0.16 : 0.12), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(theme.statusDanger.opacity(0.30), lineWidth: 0.75))
                        .foregroundStyle(theme.statusDangerText)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canAct)
                    .help("Stop active run (⌘.)")

                    if canSend {
                        let effectiveQueue = followUpDecision.willQueue
                        Button {
                            send(visit, runId: runId, queueIfActive: effectiveQueue)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: willSteerOnSend ? "arrow.up" : "text.append")
                                    .font(.system(size: willSteerOnSend ? 10.5 : 10, weight: .bold))
                                Text(willSteerOnSend ? "Steer" : "Queue")
                                    .font(.system(size: 11.5, weight: .medium))
                                if followUpDecision.isInvertedPreview {
                                    Text("⌥↩")
                                        .font(AppTypography.micro)
                                        .opacity(0.85)
                                }
                            }
                            .foregroundStyle(theme.accentOnSolid)
                            .frame(minWidth: 24, minHeight: 24)
                            .padding(.horizontal, 9)
                            .background(
                                followUpDecision.isInvertedPreview
                                    ? theme.statusInfo
                                    : theme.accentSolidFill,
                                in: RoundedRectangle(cornerRadius: 5, style: .continuous)
                            )
                        }
                        .buttonStyle(.plain)
                        .help(willSteerOnSend
                            ? "Steer active run (hold ⌥ or press ⌥↩ to Queue instead)"
                            : "Queue follow-up after current run (hold ⌥ or press ⌥↩ to Steer instead)")
                        .contextMenu {
                            if steerableRunId != nil {
                                Button("Steer Active Run") {
                                    send(visit, runId: runId, queueIfActive: false)
                                }
                                Button("Queue After Active Run") {
                                    send(visit, runId: runId, queueIfActive: true)
                                }
                            }
                        }
                    }
                } else {
                    Button {
                        send(visit, runId: nil, queueIfActive: false)
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(canSend ? theme.accentOnSolid : theme.textTertiary)
                            .frame(width: 24, height: 24)
                            .background(
                                canSend ? theme.accentSolidFill : theme.bgSubtle,
                                in: RoundedRectangle(cornerRadius: 5, style: .continuous)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .help("Send message")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(
            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                .fill(theme.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                .strokeBorder(
                    isDropTargeted
                        ? theme.accent
                        : (composerFocused
                            ? theme.accent
                            : (composerHovered ? theme.strongBorder : theme.borderDefault)),
                    lineWidth: isDropTargeted ? 1.5 : 1.0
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
        .frame(maxWidth: 760)
        .padding(.horizontal, 24)
        .padding(.bottom, 12)
        .padding(.top, 4)
        .padding(.bottom, 24)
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
                                _ = try core.dispatchPreparedThreadAction(action: action)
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
                if isPrimary, let currentThread = thread {
                    let sel = currentThread.modelSelection?.descriptor
                    let providers = store.providers.map(\.descriptor)
                    let target = ThreadModelSelectionResolver.resolveTarget(selection: sel, providers: providers)
                    let effort = ThreadModelSelectionResolver.effort(
                        from: sel,
                        preferredOptionId: target?.effortOptionId,
                        knownChoices: target?.reasoningOptions ?? [],
                        excludedOptionIds: target?.excludedReasoningOptionIds ?? []
                    )
                    switchInteractionModeWithMemory(to: mode, currentThread: currentThread, currentTarget: target, currentEffort: effort)
                } else {
                    store.setSecondaryThreadInteractionMode(mode, on: visit)
                }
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

        // Use the rich path whenever images are attached, an active run is steerable, or user chose Queue.
        let steerableRunId = thread?.steerableRunId
        let trimmedForDispatch = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedDispatch = ComposerFollowUpResolver.resolve(
            hasActiveRun: runId != nil,
            hasSteerableRun: steerableRunId != nil,
            defaultQueueIfActive: queueIfActive,
            invertModifierHeld: false,
            trimmedText: trimmedForDispatch
        )
        if !pendingImages.isEmpty || runId != nil {
            let mode = resolvedDispatch.mode.rawValue
            let targetRunId = resolvedDispatch.willSteer ? steerableRunId : nil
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

    private func switchInteractionModeWithMemory(
        to targetMode: String,
        currentThread: FfiThreadDetailViewModel,
        currentTarget: ResolvedThreadModelTarget?,
        currentEffort: ResolvedThreadEffort
    ) {
        let prefs = MacPreferences.shared
        let outgoingMode = currentThread.interactionMode == "plan" ? "plan" : "default"
        if let currentTarget {
            prefs.setRememberedModel(
                RememberedModeModel(
                    providerInstanceId: currentTarget.providerInstanceId,
                    driver: currentTarget.driver,
                    model: currentTarget.model,
                    effortValue: currentEffort.rawValue,
                    effortOptionId: currentEffort.optionId ?? currentTarget.effortOptionId
                ),
                forMode: outgoingMode
            )
        }
        store.setActiveThreadInteractionMode(targetMode)
        guard let remembered = prefs.rememberedModel(forMode: targetMode),
              let provider = store.providers.first(where: { $0.enabled && $0.instanceId == remembered.providerInstanceId }),
              provider.models.contains(where: { $0.slug == remembered.model }) else {
            return
        }
        let sameModel = currentTarget?.providerInstanceId == remembered.providerInstanceId
            && currentTarget?.model == remembered.model
            && currentEffort.rawValue == remembered.effortValue
        guard !sameModel else { return }
        store.setActiveThreadModelWithEffort(
            providerInstanceId: remembered.providerInstanceId,
            driver: remembered.driver,
            model: remembered.model,
            effortValue: remembered.effortValue,
            effortOptionId: remembered.effortOptionId,
            preservedOptions: currentTarget?.preservedOptions ?? []
        )
    }

    @ViewBuilder
    private func outboxShelfView(items: [ComposerOutboxEntry], threadId: String, visit: ComposerDraftState.Visit) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Image(systemName: "tray.and.arrow.up.fill")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(theme.statusWarning)
                Text("\(items.count) unsent in Outbox")
                    .font(AppTypography.captionMedium)
                    .foregroundStyle(theme.textPrimary)
                Spacer()
                if canAct, items.count > 1 {
                    Button("Retry All") {
                        for item in items {
                            store.retryOutboxItem(item, secondary: !isPrimary)
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }
            }
            ForEach(items) { item in
                HStack(spacing: 6) {
                    Text(item.text.replacingOccurrences(of: "\n", with: " "))
                        .font(AppTypography.callout)
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if canAct {
                        Button("Retry") {
                            store.retryOutboxItem(item, secondary: !isPrimary)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                    Button {
                        setDraftText(item.text, on: visit, moveCaretTo: (item.text as NSString).length)
                        store.discardOutboxItem(id: item.id, threadId: threadId)
                    } label: {
                        Image(systemName: "pencil")
                            .font(.system(size: 10))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                    .help("Restore into composer")
                    Button {
                        store.discardOutboxItem(id: item.id, threadId: threadId)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                    .help("Discard unsent message")
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(theme.bgSubtle.opacity(0.65), in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous))
            }
        }
        .padding(.horizontal, AppSpacing.sm)
        .padding(.vertical, 6)
        .background(theme.statusWarning.opacity(colorScheme == .dark ? 0.09 : 0.07), in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                .strokeBorder(theme.statusWarning.opacity(0.32), lineWidth: 0.75)
        )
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
        applyReasoningEffortChoice(choice, target: target, thread: thread)
    }

    private func applyReasoningEffortChoice(
        _ choice: ThreadEffortChoice,
        target: ResolvedThreadModelTarget,
        thread: FfiThreadDetailViewModel
    ) {
        let currentMode = thread.interactionMode == "plan" ? "plan" : "default"
        MacPreferences.shared.setRememberedModel(
            RememberedModeModel(
                providerInstanceId: target.providerInstanceId,
                driver: target.driver,
                model: target.model,
                effortValue: choice.wireValue,
                effortOptionId: target.effortOptionId
            ),
            forMode: currentMode
        )
        store.setActiveThreadModelWithEffort(
            providerInstanceId: target.providerInstanceId,
            driver: target.driver,
            model: target.model,
            effortValue: choice.wireValue,
            effortOptionId: target.effortOptionId,
            preservedOptions: target.preservedOptions
        )
    }

    private func applyModelOptionValue(
        optionId: String,
        value: ThreadModelOptionValue?,
        target: ResolvedThreadModelTarget
    ) {
        let updatedOptions = ThreadModelSelectionResolver.updatingOption(
            id: optionId,
            value: value,
            in: target.preservedOptions
        )
        store.setActiveThreadModelOptions(
            providerInstanceId: target.providerInstanceId,
            driver: target.driver,
            model: target.model,
            options: updatedOptions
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
    var providerInstanceId: String? = nil
    var providerDriver: String? = nil
    var onCompactContext: (() -> Void)? = nil
    @Binding var showThreadFamilySheet: Bool

    @State private var showTelemetryPopover = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        let runningSubagents = subagents.filter(\.isRunning)
        let currentRows = (isPrimary ? store.activeThreadRows : store.secondaryThreadRows).rows
        let stepsMetrics = TurnStepsMetrics.compute(from: currentRows)
        let tel = isPrimary ? store.liveTelemetry.activeTelemetry : store.liveTelemetry.secondaryTelemetry
        let isSubAcct = store.isSubscriptionAccount(instanceId: providerInstanceId, driver: providerDriver)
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
                    } else if let cost = tel.turnCostUsd, !(isSubAcct && cost <= 0.000001) {
                        Text(tel.formattedCost)
                            .foregroundStyle(.secondary)
                    }
                    if let ctxPct = tel.contextUsedPercent {
                        Text(String(format: "ctx %.0f%%", ctxPct))
                            .foregroundStyle(theme.statusInfoText)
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
                    isSubscriptionAccount: isSubAcct,
                    onCompactContext: onCompactContext.map { action in
                        {
                            showTelemetryPopover = false
                            action()
                        }
                    },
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
