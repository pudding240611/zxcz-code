import SwiftUI

struct DiffInspectorView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var selectedFileID: DiffFileID?

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "doc.text.magnifyingglass")
                Text("Thread Diff")
                    .font(.headline)
                if let title = store.activeThread?.title, !title.isEmpty {
                    Text(verbatim: title)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer()
                Button("Done") {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)

            Divider()

            InlineThreadChanges(
                threadId: store.selectedThreadId,
                workspaceRoot: store.workspaceRoot(for: store.selectedThreadId),
                initialBranch: store.threadBranch(for: store.selectedThreadId),
                checkpointDiff: store.activeDiff,
                checkpointNotice: store.activeDiffNotice,
                isLoadingCheckpoint: store.isLoadingDiff,
                canRefresh: store.actionableSelectedThreadId != nil,
                checkpointErrorMessage: store.diffError,
                refreshCheckpoint: { store.refreshActiveDiff() },
                selectedFileID: $selectedFileID,
                initialScope: .allTurns,
                isAgentRunning: store.activeThread?.activeRunId != nil
            )
        }
        .frame(minWidth: 960, minHeight: 620)
    }
}

/// Live Git Working Tree + Branch Diff + Per-Turn Checkpoint Diff inspector with CoreText virtualized
/// Unified/Split canvas, word-level diff, overview ruler, line-range review comments, hunk triage,
/// checkpoint timeline, and guided Change Tour.
struct InlineThreadChanges: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let threadId: String?
    let workspaceRoot: String?
    let initialBranch: String?
    let checkpointDiff: FfiParsedDiff?
    var checkpointNotice: DiffNoticeMetadata = .none
    let isLoadingCheckpoint: Bool
    let canRefresh: Bool
    let checkpointErrorMessage: String?
    let refreshCheckpoint: () -> Void
    @Binding var selectedFileID: DiffFileID?
    var initialScope: DiffScopeChoice? = nil
    var isAgentRunning: Bool = false
    var onSendReview: ((String) -> Void)? = nil
    var onSendReviewImmediately: ((String) -> Void)? = nil

    @State private var scope: DiffScopeChoice = .workingTree
    @State private var didApplyInitialScope = false
    @State private var checkpointTurns: [FfiCheckpointTurn] = []
    @State private var scopedTurnDiff: FfiParsedDiff?
    @State private var scopedTurnNotice: DiffNoticeMetadata = .none
    @State private var isLoadingTurnDiff = false
    @State private var turnDiffError: String?
    @State private var turnDiffTask: Task<Void, Never>?
    @State private var controller = LiveGitChangesController<LiveDiffPreviewResult, GitRefItem>()
    @State private var reviewComments: [DiffLineReviewComment] = []
    @State private var hunkDecisionsByFile: [DiffFileID: [Int: DiffHunkDecision]] = [:]
    @State private var expandedGeneratedFileIDs: Set<DiffFileID> = []
    @State private var isChangeTourActive: Bool = false
    @State private var changeTourIndex: Int = 0
    @State private var collapsedFolderIds: Set<String> = []
    @State private var pendingRefreshAfterAgentRun: Bool = false
    @State private var undoToastMessage: String? = nil
    @State private var undoToastAction: (() -> Void)? = nil
    @State private var undoToastTask: Task<Void, Never>? = nil
    @FocusState private var isFlatFileListFocused: Bool
    @FocusState private var isTreeFileListFocused: Bool

    @AppStorage("zxcz.diffViewStyle") private var viewStyleRaw: String = DiffViewStyle.unified.rawValue
    @AppStorage("zxcz.diffHideWhitespace") private var hideWhitespace: Bool = false
    @AppStorage("zxcz.diffShowFileTree") private var showFileTree: Bool = true

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var viewStyle: DiffViewStyle {
        DiffViewStyle(rawValue: viewStyleRaw) ?? .unified
    }

    private var usesCustomCheckpointFetch: Bool {
        switch scope {
        case .latestTurn, .turn:
            return true
        case .allTurns:
            return hideWhitespace
        case .workingTree, .branchRange:
            return false
        }
    }

    private var activeDiff: FfiParsedDiff? {
        if scope.isLiveGit {
            return controller.liveDiff?.parsed
        }
        if usesCustomCheckpointFetch {
            return scopedTurnDiff
        }
        return checkpointDiff
    }

    private var activeLoading: Bool {
        if scope.isLiveGit {
            return controller.isLoadingLive
        }
        if usesCustomCheckpointFetch {
            return isLoadingTurnDiff
        }
        return isLoadingCheckpoint
    }

    private var activeNotice: DiffNoticeMetadata {
        if scope.isLiveGit {
            guard let live = controller.liveDiff else { return .none }
            return DiffNoticeMetadata(
                truncated: live.truncated || live.parsed.truncated,
                incomplete: live.incomplete,
                fallbackPreviewTitle: nil
            )
        }
        if usesCustomCheckpointFetch {
            return DiffNoticeMetadata(
                truncated: scopedTurnNotice.truncated || (scopedTurnDiff?.truncated == true),
                incomplete: scopedTurnNotice.incomplete,
                fallbackPreviewTitle: scopedTurnNotice.fallbackPreviewTitle
            )
        }
        return DiffNoticeMetadata(
            truncated: checkpointNotice.truncated || (checkpointDiff?.truncated == true),
            incomplete: checkpointNotice.incomplete,
            fallbackPreviewTitle: checkpointNotice.fallbackPreviewTitle
        )
    }

    private var activeError: String? {
        if scope.isLiveGit {
            return controller.liveError
        }
        if usesCustomCheckpointFetch {
            return turnDiffError
        }
        return checkpointErrorMessage
    }

    private var currentBranchLabel: String {
        controller.gitRefs.first(where: { $0.current })?.name
            ?? controller.liveDiff?.headRef
            ?? initialBranch
            ?? "Git"
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            if !checkpointTurns.isEmpty {
                Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
                checkpointTimelineStrip
            }
            if let diff = activeDiff, isChangeTourActive, diff.files.count >= 2 {
                Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
                changeTourBar(files: diff.files)
            }
            if let bannerMessage = activeNotice.bannerMessage, !activeLoading {
                Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
                HStack(spacing: AppSpacing.sm) {
                    Image(systemName: activeNotice.hasWarning ? "exclamationmark.triangle.fill" : "info.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(activeNotice.hasWarning ? theme.statusWarning : theme.textSecondary)
                    Text(bannerMessage)
                        .font(AppTypography.caption)
                        .foregroundStyle(activeNotice.hasWarning ? theme.statusWarningText : theme.textSecondary)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, AppSpacing.md)
                .padding(.vertical, 6)
                .background(activeNotice.hasWarning ? theme.statusWarning.opacity(colorScheme == .dark ? 0.14 : 0.10) : theme.surface)
            }
            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
            if activeLoading {
                ProgressView("Loading changes…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let diff = activeDiff, !diff.files.isEmpty {
                let files = DiffFileList(diff.files)
                HSplitView {
                    fileSidebar(files: files)
                        .frame(minWidth: 200, idealWidth: 245, maxWidth: 340)

                    if let file = files.selected(selectedFileID) {
                        let isGeneratedCollapsed = DiffGeneratedPathClassifier.isGeneratedOrLockfile(file.path)
                            && !expandedGeneratedFileIDs.contains(file.diffID)
                        FileDiffView(
                            file: file,
                            viewStyle: viewStyle,
                            hideWhitespace: hideWhitespace,
                            isGeneratedCollapsed: isGeneratedCollapsed,
                            onExpandGenerated: {
                                expandedGeneratedFileIDs.insert(file.diffID)
                            },
                            comments: reviewComments.filter { $0.filePath == file.path },
                            hunkDecisions: hunkDecisionsByFile[file.diffID] ?? [:],
                            canComment: onSendReview != nil || onSendReviewImmediately != nil,
                            onAddComment: { comment in
                                reviewComments.append(comment)
                            },
                            onSendSingleComment: { comment in
                                let markdown = DiffReviewFormatter.formatSingle(comment)
                                if let sendNow = onSendReviewImmediately {
                                    sendNow(markdown)
                                } else {
                                    onSendReview?(markdown)
                                }
                            },
                            onRemoveComment: { id in
                                reviewComments.removeAll { $0.id == id }
                            },
                            onDecideHunk: { hunkIndex, decision in
                                var map = hunkDecisionsByFile[file.diffID] ?? [:]
                                let previous = map[hunkIndex] ?? .undecided
                                let nextDecision: DiffHunkDecision = (previous == decision) ? .undecided : decision
                                map[hunkIndex] = nextDecision
                                hunkDecisionsByFile[file.diffID] = map
                                if nextDecision == .rejected {
                                    let fileId = file.diffID
                                    showUndoToast("Hunk \(hunkIndex + 1) marked rejected") {
                                        var revertMap = hunkDecisionsByFile[fileId] ?? [:]
                                        revertMap[hunkIndex] = previous
                                        hunkDecisionsByFile[fileId] = revertMap
                                    }
                                }
                            }
                        )
                        .id(file.diffID)
                    }
                }
                .onChange(of: diff.files.map(\.diffID), initial: true) { _, ids in
                    if !ids.contains(where: { $0 == selectedFileID }) {
                        selectedFileID = ids.first
                    }
                    remapComments(against: diff)
                }
            } else if let errorMessage = activeError {
                ContentUnavailableView {
                    Label("Changes Unavailable", systemImage: "doc.text.magnifyingglass")
                } description: {
                    Text(errorMessage)
                } actions: {
                    if canRefresh {
                        Button("Retry", action: triggerRefresh)
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let emptyWarning = activeNotice.emptyStateMessage {
                ContentUnavailableView {
                    Label(activeNotice.badgeLabel ?? "Partial Diff", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(emptyWarning)
                } actions: {
                    if canRefresh {
                        Button("Retry", action: triggerRefresh)
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView(
                    "No Changes",
                    systemImage: "checkmark.circle",
                    description: Text(emptyDescription)
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            if !reviewComments.isEmpty, onSendReview != nil || onSendReviewImmediately != nil {
                let outdatedCount = reviewComments.filter(\.isOutdated).count
                Divider().opacity(0.6)
                HStack(spacing: 10) {
                    Image(systemName: "text.bubble.fill")
                        .foregroundStyle(theme.accent)
                    Text("\(reviewComments.count) review comment\(reviewComments.count == 1 ? "" : "s") queued")
                        .font(.system(size: 12, weight: .medium))
                    if outdatedCount > 0 {
                        Text("· \(outdatedCount) outdated")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(theme.statusWarningText)
                    }
                    Spacer()
                    Button("Clear") {
                        reviewComments.removeAll()
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)

                    if let onSendReview {
                        Button {
                            let markdown = DiffReviewFormatter.formatBatch(reviewComments)
                            reviewComments.removeAll()
                            onSendReview(markdown)
                        } label: {
                            Label("Stage in Composer", systemImage: "text.badge.plus")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }

                    Button {
                        let markdown = DiffReviewFormatter.formatBatch(reviewComments)
                        reviewComments.removeAll()
                        if let sendNow = onSendReviewImmediately {
                            sendNow(markdown)
                        } else {
                            onSendReview?(markdown)
                        }
                    } label: {
                        Label("Send Review", systemImage: "paperplane.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(theme.bgSidebar)
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if let toastMsg = undoToastMessage {
                HStack(spacing: 10) {
                    Image(systemName: "arrow.uturn.backward.circle.fill")
                        .foregroundStyle(theme.statusWarning)
                    Text(toastMsg)
                        .font(AppTypography.captionMedium)
                        .foregroundStyle(theme.textPrimary)
                    if let action = undoToastAction {
                        Button("Undo") {
                            action()
                            dismissUndoToast()
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                    }
                    Button {
                        dismissUndoToast()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(theme.elevated, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous).strokeBorder(theme.strongBorder, lineWidth: 0.8))
                .shadow(color: theme.cardShadow, radius: 10, y: 4)
                .padding(.trailing, 18)
                .padding(.bottom, reviewComments.isEmpty ? 14 : 52)
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear {
            if !didApplyInitialScope {
                didApplyInitialScope = true
                if let initialScope {
                    scope = initialScope
                } else if workspaceRoot == nil {
                    scope = .allTurns
                }
            }
            controller.setRootWorkspace(workspaceRoot)
            loadCheckpointTurns()
            if !(isAgentRunning && scope.isLiveGit) {
                refreshSubRepos(refreshDiffOnSummaryChange: false)
                triggerRefresh()
            } else {
                pendingRefreshAfterAgentRun = true
            }
            loadRefsIfNeeded()
        }
        .onDisappear {
            turnDiffTask?.cancel()
            turnDiffTask = nil
            undoToastTask?.cancel()
            undoToastTask = nil
            controller.invalidateAll()
        }
        .onChange(of: isAgentRunning) { wasRunning, nowRunning in
            if wasRunning && !nowRunning {
                pendingRefreshAfterAgentRun = false
                loadCheckpointTurns()
                if scope.isLiveGit {
                    refreshSubRepos(refreshDiffOnSummaryChange: false)
                }
                triggerRefresh()
            } else if nowRunning && scope.isLiveGit {
                pendingRefreshAfterAgentRun = true
            }
        }
        .onChange(of: scope) { _, nextScope in
            selectedFileID = nil
            if nextScope == .branchRange {
                loadRefsIfNeeded()
            }
            triggerRefresh()
        }
        .onChange(of: hideWhitespace) { _, _ in
            triggerRefresh()
        }
        .onChange(of: threadId) { _, _ in
            scopedTurnDiff = nil
            scopedTurnNotice = .none
            turnDiffError = nil
            checkpointTurns = []
            loadCheckpointTurns()
            refreshSubRepos(refreshDiffOnSummaryChange: true)
            if !scope.isLiveGit {
                triggerRefresh()
            }
        }
        .onChange(of: workspaceRoot.map { Array($0.utf8) }) { _, _ in
            controller.setRootWorkspace(workspaceRoot)
            selectedFileID = nil
            if workspaceRoot == nil, scope.isLiveGit {
                scope = .allTurns
            }
            refreshSubRepos(refreshDiffOnSummaryChange: false)
            triggerRefresh()
            loadRefsIfNeeded(force: true)
        }
    }

    private var emptyDescription: String {
        switch scope {
        case .workingTree: return "Working tree is clean."
        case .branchRange: return "No branch diff against base ref."
        case .latestTurn: return "The latest completed turn recorded no checkpoint diff."
        case .allTurns: return "This conversation has no checkpoint diff to show."
        case .turn(let n): return "Turn \(n) recorded no file changes."
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    scopeMenu

                    if scope == .branchRange, controller.workspaceRoot != nil {
                        baseRefMenu
                    }

                    if !controller.isRootRepo && !controller.subRepos.isEmpty {
                        subRepoMenu
                        if let selectedSubRepo = controller.selectedSubRepoSummary {
                            subRepoBranchBadge(selectedSubRepo)
                        }
                    }

                    if let cwd = controller.workspaceRoot, !controller.isViewingSubRepo {
                        branchMenu(cwd: cwd)

                        Button {
                            pullBranch(cwd: cwd)
                        } label: {
                            Label("Pull", systemImage: "arrow.down.circle")
                                .labelStyle(.iconOnly)
                        }
                        .buttonStyle(.borderless)
                        .disabled(!canRefresh || controller.isGitBusy)
                        .accessibilityLabel("Git Pull")
                        .help("Git Pull")
                    }

                    if let diff = activeDiff {
                        Text("\(diff.files.count) files")
                            .foregroundStyle(theme.textSecondary)
                        Text("+\(diff.totalAdditions)").foregroundStyle(theme.statusSuccessText)
                        Text("-\(diff.totalDeletions)").foregroundStyle(theme.statusDangerText)
                        if let badge = activeNotice.badgeLabel {
                            Label(badge, systemImage: activeNotice.hasWarning ? "exclamationmark.triangle" : "eye")
                                .foregroundStyle(activeNotice.hasWarning ? theme.statusWarningText : theme.textSecondary)
                                .help(activeNotice.bannerMessage ?? badge)
                        }
                    }

                    if let note = controller.gitStatusNote {
                        Text(note)
                            .font(.caption2)
                            .foregroundStyle(theme.textSecondary)
                            .lineLimit(1)
                    } else if isAgentRunning && scope.isLiveGit {
                        HStack(spacing: 4) {
                            Circle().fill(theme.statusRunning).frame(width: 5, height: 5)
                            Text("Live refresh paused while running")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(theme.textSecondary)
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.bgSubtle, in: Capsule())
                        .help("Automatic git diff polling pauses while the agent is editing and refreshes once the turn finishes.")
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)

            if let diff = activeDiff, diff.files.count >= 4 {
                Button {
                    isChangeTourActive.toggle()
                    if isChangeTourActive {
                        let ordered = orderedTourFiles(diff.files)
                        changeTourIndex = 0
                        if let first = ordered.first {
                            selectedFileID = first.id
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "map")
                            .font(.system(size: 10))
                        Text("Tour")
                            .font(.system(size: 10.5, weight: .medium))
                    }
                    .foregroundStyle(isChangeTourActive ? theme.accentText : theme.textSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(isChangeTourActive ? theme.accentSoft : theme.bgSubtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(isChangeTourActive ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .help("Guided Change Tour: review core source files first, then configs, tests, and lockfiles")
            }

            // Unified <-> Split toggle
            Picker("Diff Layout", selection: $viewStyleRaw) {
                ForEach(DiffViewStyle.allCases) { style in
                    Text(style.label).tag(style.rawValue)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)
            .fixedSize()
            .help("Switch between Unified and Side-by-Side Split diff view")

            Button {
                hideWhitespace.toggle()
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: hideWhitespace ? "eye.slash" : "space")
                        .font(.system(size: 10))
                    Text("WS")
                        .font(.system(size: 10.5, weight: .medium))
                }
                .foregroundStyle(hideWhitespace ? theme.accentText : theme.textSecondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 3)
                .background(hideWhitespace ? theme.accentSoft : theme.bgSubtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(hideWhitespace ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(hideWhitespace ? "Include whitespace changes" : "Hide whitespace changes")
            .help(hideWhitespace ? "Showing diff without whitespace changes (click to include whitespace)" : "Hide whitespace-only changes")

            Button {
                showFileTree.toggle()
            } label: {
                Image(systemName: showFileTree ? "list.bullet.indent" : "list.bullet")
                    .font(.system(size: 11))
                    .foregroundStyle(showFileTree ? theme.accentText : theme.textSecondary)
                    .frame(width: 22, height: 20)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(showFileTree ? "Switch to flat file list" : "Switch to file tree")
            .help(showFileTree ? "Switch to flat file list" : "Switch to hierarchical file tree")

            Button(action: {
                if controller.isViewingSubRepo {
                    refreshSubRepos(refreshDiffOnSummaryChange: false, refreshDiffAfterProbe: true)
                } else {
                    refreshSubRepos(refreshDiffOnSummaryChange: false)
                    triggerRefresh()
                }
            }) {
                Label("Refresh Changes", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
            }
            .buttonStyle(.borderless)
            .disabled(!canRefresh || activeLoading || controller.isRefreshingSubRepos)
            .accessibilityLabel("Refresh Changes")
            .help("Refresh Changes")
        }
        .font(.caption.monospacedDigit())
        .controlSize(.small)
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(theme.bgHeader)
    }

    private var scopeMenu: some View {
        Menu {
            if workspaceRoot != nil {
                Button {
                    scope = .workingTree
                } label: {
                    scopeMenuLabel("Uncommitted (Working Tree)", active: scope == .workingTree)
                }
                Button {
                    scope = .branchRange
                } label: {
                    scopeMenuLabel("Branch Diff", active: scope == .branchRange)
                }
                .disabled(controller.isSubRepoHistoryLimited)
                Divider()
            }

            Button {
                scope = .allTurns
            } label: {
                scopeMenuLabel("All Thread Turns", active: scope == .allTurns)
            }

            if !checkpointTurns.isEmpty {
                Button {
                    scope = .latestTurn
                } label: {
                    let latest = checkpointTurns.last?.turnCount ?? 0
                    scopeMenuLabel("Latest Turn (Turn \(latest))", active: scope == .latestTurn)
                }

                Divider()

                ForEach(checkpointTurns.reversed(), id: \.turnCount) { turn in
                    let label = turn.promptPreview.map { "Turn \(turn.turnCount) — \($0)" } ?? "Turn \(turn.turnCount)"
                    Button {
                        scope = .turn(turn.turnCount)
                    } label: {
                        scopeMenuLabel(label, active: scope == .turn(turn.turnCount))
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: scope.isLiveGit ? "point.3.connected.trianglepath.dotted" : "clock.arrow.circlepath")
                    .font(.system(size: 10))
                Text(scope.shortLabel)
                    .font(.system(size: 11, weight: .semibold))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .help("Select diff scope (Uncommitted, Branch, Latest Turn, or a specific Turn)")
    }

    @ViewBuilder
    private func scopeMenuLabel(_ title: String, active: Bool) -> some View {
        if active {
            Label(title, systemImage: "checkmark")
        } else {
            Text(title)
        }
    }

    private var subRepoMenu: some View {
        Menu {
            ForEach(controller.subRepos) { repo in
                Button {
                    if controller.selectSubRepo(repo.path) {
                        selectedFileID = nil
                        if (controller.isSubRepoHistoryLimited && scope == .branchRange) || !scope.isLiveGit {
                            scope = .workingTree
                        } else {
                            if scope == .branchRange {
                                loadRefsIfNeeded(force: true)
                            }
                            triggerRefresh()
                        }
                    }
                } label: {
                    let base = repo.branch.map { "\(repo.path) (\($0))" } ?? repo.path
                    let detail = (!repo.clean && repo.dirtyCount > 0) ? "\(base) · \(repo.dirtyCount)" : base
                    if controller.isSubRepoSelected(repo.path) {
                        Label(detail, systemImage: "checkmark")
                    } else {
                        Text(verbatim: detail)
                    }
                }
            }
            if controller.subReposTruncated {
                Divider()
                Text("Additional repositories were omitted.")
            }
            Divider()
            Button {
                if controller.isViewingSubRepo {
                    refreshSubRepos(refreshDiffOnSummaryChange: false, refreshDiffAfterProbe: true)
                } else {
                    refreshSubRepos(refreshDiffOnSummaryChange: false)
                    triggerRefresh()
                }
            } label: {
                Label("Refresh Repositories", systemImage: "arrow.clockwise")
            }
            .disabled(controller.isRefreshingSubRepos)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "folder.badge.gearshape")
                    .font(.system(size: 10))
                Text(verbatim: controller.selectedSubRepoPath ?? controller.subRepos.first?.path ?? "Repo")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(theme.bgSubtle, in: Capsule())
            .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .help("Select repository inside this multi-repository workspace")
    }

    private func subRepoBranchBadge(_ repo: VcsSubRepoSummary) -> some View {
        let branchLabel = repo.branch ?? "detached"
        let dirtySummary = (!repo.clean && repo.dirtyCount > 0) ? " (\(repo.dirtyCount) modified)" : ""
        return HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 10))
                .foregroundStyle(.secondary)
            Text(verbatim: branchLabel)
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .lineLimit(1)
            if !repo.clean && repo.dirtyCount > 0 {
                Text(verbatim: "· \(repo.dirtyCount)")
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(theme.statusWarningText)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(theme.bgSubtle, in: Capsule())
        .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
        .fixedSize()
        .help("Current branch of \(repo.path): \(branchLabel)\(dirtySummary)")
    }

    @ViewBuilder
    private var baseRefMenu: some View {
        let currentBaseLabel = controller.selectedBaseRef
            ?? controller.liveDiff?.baseRef
            ?? "Auto"
        if !controller.remoteRefsSupported {
            HStack(spacing: 4) {
                Image(systemName: "arrow.left.arrow.right")
                    .font(.system(size: 9.5))
                Text(verbatim: "vs \(currentBaseLabel)")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .lineLimit(1)
            }
            .foregroundStyle(.tertiary)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(theme.bgSubtle.opacity(0.6), in: Capsule())
            .overlay(Capsule().strokeBorder(theme.borderSubtle.opacity(0.6), lineWidth: 0.7))
            .fixedSize()
            .help("Base branch selection requires a newer remote runner.")
        } else {
            Menu {
                Button {
                    if controller.selectBaseRef(nil) {
                        selectedFileID = nil
                        triggerRefresh()
                    }
                } label: {
                    scopeMenuLabel("Auto (default base)", active: controller.selectedBaseRef == nil)
                }

                let localRefs = controller.gitRefs.filter { !$0.isRemote }
                let remoteRefs = controller.gitRefs.filter { $0.isRemote }

                if !localRefs.isEmpty {
                    Divider()
                    Section("Local Branches") {
                        ForEach(localRefs) { ref in
                            Button {
                                if controller.selectBaseRef(ref.name) {
                                    selectedFileID = nil
                                    triggerRefresh()
                                }
                            } label: {
                                scopeMenuLabel(ref.name, active: controller.selectedBaseRef == ref.name)
                            }
                        }
                    }
                }

                if !remoteRefs.isEmpty {
                    Divider()
                    Section("Remote Branches") {
                        ForEach(remoteRefs) { ref in
                            Button {
                                if controller.selectBaseRef(ref.name) {
                                    selectedFileID = nil
                                    triggerRefresh()
                                }
                            } label: {
                                scopeMenuLabel(ref.name, active: controller.selectedBaseRef == ref.name)
                            }
                        }
                    }
                }

                if localRefs.isEmpty && remoteRefs.isEmpty {
                    Divider()
                    Text("No branches loaded")
                }

                Divider()
                Button("Reload Branches") { loadRefsIfNeeded(force: true) }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 9.5))
                        .foregroundStyle(.secondary)
                    Text(verbatim: "vs \(currentBaseLabel)")
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(theme.bgSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(!canRefresh || controller.isGitBusy)
            .help("Change comparison target. Currently \(currentBaseLabel)")
        }
    }

    private func branchMenu(cwd: String) -> some View {
        Menu {
            let localRefs = controller.gitRefs.filter { !$0.isRemote }
            if localRefs.isEmpty {
                Text("No branches loaded")
            } else {
                ForEach(localRefs) { ref in
                    Button {
                        switchBranch(cwd: cwd, refName: ref.name)
                    } label: {
                        if ref.current {
                            Label(ref.name, systemImage: "checkmark")
                        } else {
                            Text(ref.name)
                        }
                    }
                }
            }
            Divider()
            Button("Reload Branches") { loadRefsIfNeeded(force: true) }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10))
                Text(currentBranchLabel)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .lineLimit(1)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(theme.bgSubtle, in: Capsule())
            .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .disabled(!canRefresh || controller.isGitBusy)
    }

    @ViewBuilder
    private func fileSidebar(files: DiffFileList) -> some View {
        if showFileTree {
            let inputs = files.files.map { file in
                DiffFileTreeInput(
                    id: file.diffID,
                    path: file.path,
                    repository: files.repositoryLabel(for: file),
                    additions: file.additions,
                    deletions: file.deletions
                )
            }
            let tree = DiffFileTreeBuilder.build(inputs)
            let rows = DiffFileTreeBuilder.flatten(tree, collapsedFolderIds: collapsedFolderIds)
            let visibleIDs = DiffFileTreeBuilder.visibleFileIDs(in: rows)
            ScrollViewReader { scrollProxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(rows) { row in
                            switch row.kind {
                            case .folder(let folderId, let fileCount, let isCollapsed):
                                Button {
                                    if isCollapsed {
                                        collapsedFolderIds.remove(folderId)
                                    } else {
                                        collapsedFolderIds.insert(folderId)
                                    }
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                                            .font(.system(size: 8.5, weight: .semibold))
                                            .foregroundStyle(theme.textTertiary)
                                            .frame(width: 10)
                                        Image(systemName: "folder.fill")
                                            .font(.system(size: 11))
                                            .foregroundStyle(theme.folderBlue)
                                        Text(verbatim: row.name)
                                            .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                            .foregroundStyle(theme.textSecondary)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        Spacer(minLength: 4)
                                        Text("\(fileCount)")
                                            .font(.system(size: 10).monospacedDigit())
                                            .foregroundStyle(theme.textSecondary)
                                    }
                                    .padding(.leading, CGFloat(row.depth) * 12 + 8)
                                    .padding(.trailing, 8)
                                    .padding(.vertical, 4)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("\(row.name) folder, \(fileCount) files, \(isCollapsed ? "collapsed" : "expanded")")

                            case .file(let fileId, let fullPath, _, let additions, let deletions):
                                let selected = selectedFileID == fileId
                                let fStyle = FileTypeStyle.forPath(fullPath)
                                Button {
                                    selectedFileID = fileId
                                    isTreeFileListFocused = true
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: fStyle.symbol)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(fStyle.color)
                                            .frame(width: 14)
                                        Text(verbatim: row.name)
                                            .font(.system(size: 12, weight: selected ? .semibold : .regular, design: .monospaced))
                                            .foregroundStyle(theme.textPrimary)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        Spacer(minLength: 4)
                                        if additions > 0 {
                                            Text("+\(additions)")
                                                .font(.caption2.monospacedDigit())
                                                .foregroundStyle(theme.statusSuccessText)
                                        }
                                        if deletions > 0 {
                                            Text("-\(deletions)")
                                                .font(.caption2.monospacedDigit())
                                                .foregroundStyle(theme.statusDangerText)
                                        }
                                    }
                                    .padding(.leading, CGFloat(row.depth) * 12 + 12)
                                    .padding(.trailing, 8)
                                    .padding(.vertical, 4.5)
                                    .interactiveRowBackground(isSelected: selected, cornerRadius: AppRadius.sm)
                                }
                                .buttonStyle(.plain)
                                .id(fileId)
                                .help(fullPath)
                            }
                        }
                    }
                    .padding(.vertical, 6)
                    .padding(.horizontal, 4)
                }
                .background(theme.bgSidebar)
                .focusable()
                .focused($isTreeFileListFocused)
                .focusEffectDisabled()
                .onMoveCommand { direction in
                    guard direction == .up || direction == .down else { return }
                    if let nextID = DiffFileListNavigation.adjacentFileID(
                        in: visibleIDs,
                        selectedID: selectedFileID,
                        movingUp: direction == .up
                    ) {
                        selectedFileID = nextID
                        scrollProxy.scrollTo(nextID)
                    }
                }
            }
        } else {
            ScrollViewReader { scrollProxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(files.files, id: \.diffID) { file in
                            let selected = selectedFileID == file.diffID
                            let repository = files.repositoryLabel(for: file)
                            let fStyle = FileTypeStyle.forPath(file.path)
                            let split = FileTypeStyle.splitPath(file.path)
                            Button {
                                selectedFileID = file.diffID
                                isFlatFileListFocused = true
                            } label: {
                                HStack(spacing: 7) {
                                    Image(systemName: fStyle.symbol)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(fStyle.color)
                                        .frame(width: 14)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(verbatim: split.name)
                                            .font(.system(size: 12, weight: selected ? .semibold : .medium, design: .monospaced))
                                            .foregroundStyle(theme.textPrimary)
                                        if let sub = split.directory ?? repository {
                                            Text(verbatim: sub)
                                                .font(AppTypography.monoCaption)
                                                .foregroundStyle(theme.textSecondary)
                                        }
                                    }
                                    .lineLimit(1)
                                    .truncationMode(.head)
                                    Spacer(minLength: 4)
                                    if file.additions > 0 {
                                        Text("+\(file.additions)")
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(theme.statusSuccessText)
                                    }
                                    if file.deletions > 0 {
                                        Text("-\(file.deletions)")
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(theme.statusDangerText)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .interactiveRowBackground(isSelected: selected, cornerRadius: AppRadius.sm)
                            }
                            .buttonStyle(.plain)
                            .id(file.diffID)
                            .help(file.path)
                        }
                    }
                    .padding(.vertical, 6)
                    .padding(.horizontal, 4)
                }
                .background(theme.bgSidebar)
                .focusable()
                .focused($isFlatFileListFocused)
                .focusEffectDisabled()
                .onMoveCommand { direction in
                    guard direction == .up || direction == .down else { return }
                    let ids = files.files.map(\.diffID)
                    if let nextID = DiffFileListNavigation.adjacentFileID(
                        in: ids,
                        selectedID: selectedFileID,
                        movingUp: direction == .up
                    ) {
                        selectedFileID = nextID
                        scrollProxy.scrollTo(nextID)
                    }
                }
            }
        }
    }

    private func loadCheckpointTurns() {
        guard let tid = threadId else {
            checkpointTurns = []
            return
        }
        let envId = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        Task {
            let turns = await store.fetchCheckpointTurns(for: tid, environmentId: envId, on: generation)
            guard store.connectionGeneration == generation, threadId == tid else { return }
            checkpointTurns = turns
            if case .turn(let selectedTurn) = scope,
               !turns.contains(where: { $0.turnCount == selectedTurn }) {
                scope = .allTurns
            }
        }
    }

    private func triggerRefresh() {
        turnDiffTask?.cancel()
        turnDiffTask = nil

        if let kind = scope.liveSourceKind {
            guard workspaceRoot != nil else { return }
            let envId = store.activeProfile?.environmentId
            let generation = store.connectionGeneration
            let ignoreWS = hideWhitespace
            controller.refreshLiveDiff(sourceKind: kind) { cwd, sourceKind, baseRef in
                try await store.fetchLiveGitDiff(
                    cwd: cwd,
                    sourceKind: sourceKind,
                    baseRef: baseRef,
                    ignoreWhitespace: ignoreWS,
                    environmentId: envId,
                    on: generation
                )
            }
            return
        }

        controller.cancelLiveDiff()
        loadCheckpointTurns()

        if !usesCustomCheckpointFetch {
            refreshCheckpoint()
            return
        }

        guard let tid = threadId else {
            scopedTurnDiff = nil
            turnDiffError = nil
            return
        }
        let envId = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let requestedScope = scope
        let ignoreWS = hideWhitespace
        isLoadingTurnDiff = true
        turnDiffError = nil

        turnDiffTask = Task {
            do {
                let turns = await store.fetchCheckpointTurns(for: tid, environmentId: envId, on: generation)
                guard !Task.isCancelled, store.connectionGeneration == generation else { return }
                checkpointTurns = turns

                let parsed: FfiParsedDiff?
                let notice: DiffNoticeMetadata
                if let range = requestedScope.turnRange(availableTurns: turns.map(\.turnCount)) {
                    parsed = try await store.fetchTurnDiff(
                        threadId: tid,
                        fromTurnCount: range.from,
                        toTurnCount: range.to,
                        ignoreWhitespace: ignoreWS,
                        environmentId: envId,
                        on: generation
                    )
                    notice = DiffNoticeMetadata(
                        truncated: parsed?.truncated == true,
                        incomplete: false,
                        fallbackPreviewTitle: nil
                    )
                } else {
                    let loaded = try await store.fetchFullThreadDiff(
                        threadId: tid,
                        ignoreWhitespace: ignoreWS,
                        environmentId: envId,
                        on: generation
                    )
                    parsed = loaded?.parsed
                    notice = loaded?.notice ?? .none
                }
                guard !Task.isCancelled, store.connectionGeneration == generation, scope == requestedScope else { return }
                scopedTurnDiff = parsed
                scopedTurnNotice = notice
                isLoadingTurnDiff = false
            } catch is CancellationError {
                isLoadingTurnDiff = false
            } catch {
                guard !Task.isCancelled, store.connectionGeneration == generation, scope == requestedScope else { return }
                turnDiffError = error.localizedDescription
                scopedTurnDiff = nil
                scopedTurnNotice = .none
                isLoadingTurnDiff = false
            }
        }
    }

    private func refreshSubRepos(
        refreshDiffOnSummaryChange: Bool = false,
        refreshDiffAfterProbe: Bool = false
    ) {
        let envId = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        controller.refreshSubRepos(
            fetch: { rootCwd in
                await store.fetchVcsStatusLocal(cwd: rootCwd, environmentId: envId, on: generation)
            },
            onEffectiveRootChanged: {
                selectedFileID = nil
                if controller.isViewingSubRepo {
                    if (controller.isSubRepoHistoryLimited && scope == .branchRange) || !scope.isLiveGit {
                        scope = .workingTree
                    } else {
                        if scope == .branchRange {
                            loadRefsIfNeeded(force: true)
                        }
                        triggerRefresh()
                    }
                } else {
                    triggerRefresh()
                    loadRefsIfNeeded(force: true)
                }
            },
            onSubRepoSummaryChanged: {
                if controller.isSubRepoHistoryLimited && scope == .branchRange {
                    scope = .workingTree
                } else {
                    if scope == .branchRange && controller.canListRefsForCurrentTarget {
                        loadRefsIfNeeded(force: true)
                    }
                    if (refreshDiffOnSummaryChange || refreshDiffAfterProbe) && scope.isLiveGit {
                        triggerRefresh()
                    }
                }
            },
            onUnchanged: {
                if refreshDiffAfterProbe {
                    triggerRefresh()
                }
            }
        )
    }

    private func loadRefsIfNeeded(force: Bool = false) {
        guard controller.canListRefsForCurrentTarget else { return }
        let envId = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        controller.loadRefs(force: force) { cwd in
            await store.fetchGitRefs(cwd: cwd, environmentId: envId, on: generation)
        }
    }

    private func switchBranch(cwd: String, refName: String) {
        let envId = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        controller.switchBranch(
            cwd: cwd,
            refName: refName,
            switchRef: { targetCwd, targetRef in
                try await store.switchGitRef(
                    cwd: targetCwd,
                    refName: targetRef,
                    environmentId: envId,
                    on: generation
                )
            },
            fetchRefs: { targetCwd in
                await store.fetchGitRefs(cwd: targetCwd, environmentId: envId, on: generation)
            },
            onSwitched: {
                triggerRefresh()
            }
        )
    }

    private func pullBranch(cwd: String) {
        let envId = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        controller.pullBranch(
            cwd: cwd,
            pull: { targetCwd in
                try await store.pullGit(cwd: targetCwd, environmentId: envId, on: generation)
            },
            onPulled: {
                triggerRefresh()
            }
        )
    }

    private var checkpointTimelineStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.system(size: 10))
                    .foregroundStyle(theme.textTertiary)
                timelinePill(label: "All", isActive: scope == .allTurns) {
                    scope = .allTurns
                }
                timelinePill(label: "Latest", isActive: scope == .latestTurn) {
                    scope = .latestTurn
                }
                Rectangle()
                    .fill(theme.hairlineBorder)
                    .frame(width: 1, height: 11)
                    .padding(.horizontal, 2)
                ForEach(checkpointTurns.suffix(18), id: \.turnCount) { turn in
                    let active = scope == .turn(turn.turnCount)
                    Button {
                        scope = .turn(turn.turnCount)
                    } label: {
                        HStack(spacing: 3) {
                            Circle()
                                .fill(active ? theme.accent : theme.textTertiary.opacity(0.6))
                                .frame(width: 5, height: 5)
                            Text("T\(turn.turnCount)")
                                .font(.system(size: 10, weight: active ? .semibold : .regular, design: .monospaced))
                                .foregroundStyle(active ? theme.accentText : theme.textSecondary)
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2.5)
                        .background(active ? theme.accentSoft : theme.bgSubtle.opacity(0.65), in: Capsule())
                        .overlay(Capsule().strokeBorder(active ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.65))
                    }
                    .buttonStyle(.plain)
                    .help(turn.promptPreview.map { "Turn \(turn.turnCount): \($0)" } ?? "Turn \(turn.turnCount)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
        }
        .background(theme.bgHeader.opacity(0.75))
    }

    private func timelinePill(label: String, isActive: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 10, weight: isActive ? .semibold : .medium))
                .foregroundStyle(isActive ? theme.accentText : theme.textSecondary)
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(isActive ? theme.accentSoft : Color.clear, in: Capsule())
                .overlay(Capsule().strokeBorder(isActive ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.65))
        }
        .buttonStyle(.plain)
    }

    private func orderedTourFiles(_ files: [FfiDiffFile]) -> [DiffTourFileInput<DiffFileID>] {
        DiffChangeTourOrderer.orderFiles(files.map {
            DiffTourFileInput(id: $0.diffID, path: $0.path, additions: $0.additions, deletions: $0.deletions)
        })
    }

    private func changeTourBar(files: [FfiDiffFile]) -> some View {
        let ordered = orderedTourFiles(files)
        let currentIdx = min(max(0, changeTourIndex), max(0, ordered.count - 1))
        let current = ordered.isEmpty ? nil : ordered[currentIdx]
        let tierLabel: String = {
            guard let path = current?.path else { return "" }
            switch DiffChangeTourOrderer.tier(for: path) {
            case 0: return "Core Source"
            case 1: return "Config / Docs"
            case 2: return "Tests"
            default: return "Generated / Lockfile"
            }
        }()

        return HStack(spacing: 8) {
            Label("Change Tour \(currentIdx + 1)/\(ordered.count)", systemImage: "map.fill")
                .font(AppTypography.captionMedium.monospacedDigit())
                .foregroundStyle(theme.accentText)
            if !tierLabel.isEmpty {
                Text(tierLabel)
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(theme.bgSubtle, in: Capsule())
            }
            if let current {
                Text(verbatim: current.path)
                    .font(AppTypography.monoCaption)
                    .foregroundStyle(theme.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.head)
            }
            Spacer()
            Button {
                guard !ordered.isEmpty else { return }
                let prev = max(0, currentIdx - 1)
                changeTourIndex = prev
                selectedFileID = ordered[prev].id
            } label: {
                Image(systemName: "chevron.left")
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .disabled(currentIdx == 0)

            Button {
                guard !ordered.isEmpty else { return }
                let next = min(ordered.count - 1, currentIdx + 1)
                changeTourIndex = next
                selectedFileID = ordered[next].id
            } label: {
                Image(systemName: "chevron.right")
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .disabled(currentIdx + 1 >= ordered.count)

            Button("Exit") {
                isChangeTourActive = false
            }
            .buttonStyle(.borderless)
            .font(AppTypography.caption)
            .foregroundStyle(theme.textSecondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(theme.accentSoft.opacity(0.65))
    }

    private func showUndoToast(_ message: String, undo: @escaping () -> Void) {
        undoToastTask?.cancel()
        withAnimation(.easeOut(duration: 0.16)) {
            undoToastMessage = message
            undoToastAction = undo
        }
        undoToastTask = Task {
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            dismissUndoToast()
        }
    }

    private func dismissUndoToast() {
        undoToastTask?.cancel()
        undoToastTask = nil
        withAnimation(.easeIn(duration: 0.14)) {
            undoToastMessage = nil
            undoToastAction = nil
        }
    }

    private func remapComments(against diff: FfiParsedDiff) {
        guard !reviewComments.isEmpty else { return }
        var updated = reviewComments
        for file in diff.files {
            let lines = file.hunks.flatMap { $0.lines.map(\.pairInput) }
            updated = DiffReviewRemapper.remap(comments: updated, filePath: file.path, currentLines: lines)
        }
        if updated != reviewComments {
            reviewComments = updated
        }
    }
}

private extension FfiDiffLine {
    var pairInput: DiffLineInput {
        let mappedKind: DiffLineInput.Kind
        switch kind {
        case .added: mappedKind = .added
        case .removed: mappedKind = .removed
        case .context: mappedKind = .context
        }
        return DiffLineInput(kind: mappedKind, oldLine: oldLine, newLine: newLine, text: text)
    }
}

private struct FileDiffView: View {
    @Environment(\.colorScheme) private var colorScheme
    let incomingFile: FfiDiffFile
    let viewStyle: DiffViewStyle
    let hideWhitespace: Bool
    let isGeneratedCollapsed: Bool
    let onExpandGenerated: () -> Void
    let comments: [DiffLineReviewComment]
    let hunkDecisions: [Int: DiffHunkDecision]
    let canComment: Bool
    let onAddComment: (DiffLineReviewComment) -> Void
    let onSendSingleComment: (DiffLineReviewComment) -> Void
    let onRemoveComment: (UUID) -> Void
    let onDecideHunk: (Int, DiffHunkDecision) -> Void

    @State private var review: DiffHunkReview
    @State private var scrollToHunkIndex: Int?
    @State private var scrollToken: UInt64 = 0
    @State private var activeCommentRequest: DiffLineCommentRequest?
    @State private var commentDraft: String = ""
    @FocusState private var isCommentFieldFocused: Bool

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    init(
        file: FfiDiffFile,
        viewStyle: DiffViewStyle = .unified,
        hideWhitespace: Bool = false,
        isGeneratedCollapsed: Bool = false,
        onExpandGenerated: @escaping () -> Void = {},
        comments: [DiffLineReviewComment] = [],
        hunkDecisions: [Int: DiffHunkDecision] = [:],
        canComment: Bool = false,
        onAddComment: @escaping (DiffLineReviewComment) -> Void = { _ in },
        onSendSingleComment: @escaping (DiffLineReviewComment) -> Void = { _ in },
        onRemoveComment: @escaping (UUID) -> Void = { _ in },
        onDecideHunk: @escaping (Int, DiffHunkDecision) -> Void = { _, _ in }
    ) {
        incomingFile = file
        self.viewStyle = viewStyle
        self.hideWhitespace = hideWhitespace
        self.isGeneratedCollapsed = isGeneratedCollapsed
        self.onExpandGenerated = onExpandGenerated
        self.comments = comments
        self.hunkDecisions = hunkDecisions
        self.canComment = canComment
        self.onAddComment = onAddComment
        self.onSendSingleComment = onSendSingleComment
        self.onRemoveComment = onRemoveComment
        self.onDecideHunk = onDecideHunk
        _review = State(initialValue: DiffHunkReview(file: file))
    }

    var body: some View {
        let file = review.file
        let revision = review.revision
        let navigation = review.navigation
        let decidedCount = hunkDecisions.values.filter { $0 != .undecided }.count

        VStack(spacing: 0) {
            HStack(spacing: 8) {
                if let current = navigation.current {
                    Text("Change \(current.index + 1) of \(file.hunks.count)")
                        .monospacedDigit()
                } else {
                    Text("No text changes")
                }
                if decidedCount > 0 && !file.hunks.isEmpty {
                    Text("· \(decidedCount)/\(file.hunks.count) reviewed")
                        .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(decidedCount == file.hunks.count ? theme.statusSuccessText : theme.textSecondary)
                }
                Text(verbatim: file.path)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer()
                if canComment && !file.isBinary && !isGeneratedCollapsed {
                    Text("Drag gutter to comment · Drag code + ⌘C to copy")
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
                Button {
                    jumpTo(navigation.previous, revision: revision)
                } label: {
                    Label("Previous change", systemImage: "chevron.up")
                }
                .disabled(navigation.previous == nil)
                Button {
                    jumpTo(navigation.next, revision: revision)
                } label: {
                    Label("Next change", systemImage: "chevron.down")
                }
                .disabled(navigation.next == nil)
            }
            .font(AppTypography.caption)
            .controlSize(.small)
            .padding(.horizontal, AppSpacing.md)
            .padding(.vertical, 7)
            .background(theme.bgHeader)
            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if let req = activeCommentRequest {
                inlineCommentComposer(req, file: file)
                Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
            }

            if file.isBinary {
                ContentUnavailableView(
                    "Binary File Changed",
                    systemImage: "doc.zipper",
                    description: Text(file.path)
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if isGeneratedCollapsed {
                VStack(spacing: 10) {
                    Image(systemName: "doc.badge.gearshape")
                        .font(.system(size: 24))
                        .foregroundStyle(theme.textSecondary)
                    Text("Generated or Lockfile Diff Collapsed")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                    Text("\(file.path) (+\(file.additions) / -\(file.deletions)) is collapsed by default to keep review focused.")
                        .font(AppTypography.callout)
                        .foregroundStyle(theme.textSecondary)
                        .multilineTextAlignment(.center)
                    Button("Show Full Diff") {
                        onExpandGenerated()
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                CoreTextDiffCanvasView(
                    file: file,
                    language: FileTypeStyle.forPath(file.path).language,
                    viewStyle: viewStyle,
                    hideWhitespace: hideWhitespace,
                    colorScheme: colorScheme,
                    comments: comments,
                    hunkDecisions: hunkDecisions,
                    currentHunkIndex: navigation.current?.index,
                    scrollToHunkIndex: scrollToHunkIndex,
                    scrollToken: scrollToken,
                    canComment: canComment,
                    onRequestComment: { request in
                        activeCommentRequest = request
                        commentDraft = ""
                        DispatchQueue.main.async { isCommentFieldFocused = true }
                    },
                    onRemoveComment: onRemoveComment,
                    onDecideHunk: { hunkIdx, decision in
                        onDecideHunk(hunkIdx, decision)
                        // Auto-advance to the next undecided hunk after Keep/Reject.
                        var simulated = hunkDecisions
                        let prev = simulated[hunkIdx] ?? .undecided
                        simulated[hunkIdx] = (prev == decision) ? .undecided : decision
                        if simulated[hunkIdx] != .undecided,
                           let nextIdx = DiffHunkDecisionNavigator.nextUndecidedIndex(
                            after: hunkIdx,
                            totalHunks: file.hunks.count,
                            decisions: simulated
                           ),
                           file.hunks.indices.contains(nextIdx) {
                            jumpTo(DiffHunkLocation(file: file, index: nextIdx), revision: revision)
                        }
                    },
                    onSelectHunk: { hunkIdx in
                        guard file.hunks.indices.contains(hunkIdx) else { return }
                        _ = review.show(DiffHunkLocation(file: file, index: hunkIdx), revision: revision)
                    }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onChange(of: incomingFile) { _, updated in
            review.accept(updated)
        }
    }

    private func inlineCommentComposer(_ req: DiffLineCommentRequest, file: FfiDiffFile) -> some View {
        let previewComment = DiffLineReviewComment(
            filePath: file.path,
            side: req.side,
            startLine: req.startLine,
            endLine: req.endLine,
            hunkHeader: req.hunkHeader,
            quotedCode: req.quotedCode,
            body: commentDraft
        )
        let trimmed = commentDraft.trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "text.bubble.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.accent)
                Text("Comment on \(previewComment.locationLabel)")
                    .font(AppTypography.captionMedium)
                    .foregroundStyle(theme.textPrimary)
                if !req.quotedCode.isEmpty {
                    Text(req.quotedCode.split(separator: "\n").first.map(String.init) ?? "")
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textTertiary)
                        .lineLimit(1)
                }
                Spacer()
                Button {
                    activeCommentRequest = nil
                    commentDraft = ""
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 8) {
                TextField("Write review feedback… (↩ Add to Batch · ⌘↩ Send Now)", text: $commentDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12))
                    .focused($isCommentFieldFocused)
                    .onSubmit {
                        guard !trimmed.isEmpty else { return }
                        onAddComment(previewComment)
                        activeCommentRequest = nil
                        commentDraft = ""
                    }

                Button("Add to Batch") {
                    guard !trimmed.isEmpty else { return }
                    onAddComment(previewComment)
                    activeCommentRequest = nil
                    commentDraft = ""
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(trimmed.isEmpty)

                Button {
                    guard !trimmed.isEmpty else { return }
                    onSendSingleComment(previewComment)
                    activeCommentRequest = nil
                    commentDraft = ""
                } label: {
                    Label("Send Now", systemImage: "paperplane.fill")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(trimmed.isEmpty)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(theme.accentSoft.opacity(0.45))
    }

    private func jumpTo(_ target: DiffHunkLocation?, revision: UInt64) {
        guard let target, review.show(target, revision: revision) else { return }
        scrollToHunkIndex = target.index
        scrollToken &+= 1
    }
}
