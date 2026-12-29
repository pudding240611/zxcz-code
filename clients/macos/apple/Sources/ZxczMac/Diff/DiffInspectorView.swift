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
                initialScope: .allTurns
            )
        }
        .frame(minWidth: 960, minHeight: 620)
    }
}

struct DiffReviewComment: Identifiable, Hashable {
    let id = UUID()
    let filePath: String
    let hunkHeader: String
    let body: String
}

/// Live Git Working Tree + Branch Diff + Per-Turn Checkpoint Diff inspector with Split/Unified view,
/// Hide Whitespace, collapsible file tree, and branch switcher.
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
    var onSendReview: ((String) -> Void)? = nil

    @State private var scope: DiffScopeChoice = .workingTree
    @State private var didApplyInitialScope = false
    @State private var checkpointTurns: [FfiCheckpointTurn] = []
    @State private var scopedTurnDiff: FfiParsedDiff?
    @State private var scopedTurnNotice: DiffNoticeMetadata = .none
    @State private var isLoadingTurnDiff = false
    @State private var turnDiffError: String?
    @State private var turnDiffTask: Task<Void, Never>?
    @State private var controller = LiveGitChangesController<LiveDiffPreviewResult, GitRefItem>()
    @State private var reviewComments: [DiffReviewComment] = []
    @State private var collapsedFolderIds: Set<String> = []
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
                        FileDiffView(
                            file: file,
                            viewStyle: viewStyle,
                            hideWhitespace: hideWhitespace,
                            comments: reviewComments.filter { $0.filePath == file.path },
                            onAddComment: onSendReview == nil ? nil : { hunkHeader, body in
                                reviewComments.append(DiffReviewComment(filePath: file.path, hunkHeader: hunkHeader, body: body))
                            },
                            onRemoveComment: { id in
                                reviewComments.removeAll { $0.id == id }
                            }
                        )
                        .id(file.diffID)
                    }
                }
                .onChange(of: diff.files.map(\.diffID), initial: true) { _, ids in
                    if !ids.contains(where: { $0 == selectedFileID }) {
                        selectedFileID = ids.first
                    }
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
            if !reviewComments.isEmpty, let onSendReview {
                Divider().opacity(0.6)
                HStack(spacing: 10) {
                    Image(systemName: "text.bubble.fill")
                        .foregroundStyle(theme.accent)
                    Text("\(reviewComments.count) review comment\(reviewComments.count == 1 ? "" : "s") queued")
                        .font(.system(size: 12, weight: .medium))
                    Spacer()
                    Button("Clear") {
                        reviewComments.removeAll()
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)

                    Button {
                        let markdown = formatReviewMarkdown(reviewComments)
                        reviewComments.removeAll()
                        onSendReview(markdown)
                    } label: {
                        Label("Send Review to Chat", systemImage: "paperplane.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(theme.bgSidebar)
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
            refreshSubRepos(refreshDiffOnSummaryChange: false)
            triggerRefresh()
            loadRefsIfNeeded()
        }
        .onDisappear {
            turnDiffTask?.cancel()
            turnDiffTask = nil
            controller.invalidateAll()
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
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)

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

    private func formatReviewMarkdown(_ comments: [DiffReviewComment]) -> String {
        var lines: [String] = ["Please address the following diff review comments:"]
        var seenFiles: [String] = []
        for comment in comments where !seenFiles.contains(comment.filePath) {
            seenFiles.append(comment.filePath)
        }
        for filePath in seenFiles {
            lines.append("")
            lines.append("### `\(filePath)`")
            for comment in comments where comment.filePath == filePath {
                lines.append("- **\(comment.hunkHeader)**: \(comment.body)")
            }
        }
        return lines.joined(separator: "\n")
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
    let comments: [DiffReviewComment]
    let onAddComment: ((String, String) -> Void)?
    let onRemoveComment: ((UUID) -> Void)?
    @State private var review: DiffHunkReview
    @State private var activeCommentHunkIndex: Int?
    @State private var commentDraft = ""
    @AccessibilityFocusState(for: .voiceOver) private var focusedHeading: DiffHunkLocation?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    init(
        file: FfiDiffFile,
        viewStyle: DiffViewStyle = .unified,
        hideWhitespace: Bool = false,
        comments: [DiffReviewComment] = [],
        onAddComment: ((String, String) -> Void)? = nil,
        onRemoveComment: ((UUID) -> Void)? = nil
    ) {
        incomingFile = file
        self.viewStyle = viewStyle
        self.hideWhitespace = hideWhitespace
        self.comments = comments
        self.onAddComment = onAddComment
        self.onRemoveComment = onRemoveComment
        _review = State(initialValue: DiffHunkReview(file: file))
    }

    var body: some View {
        let file = review.file
        let revision = review.revision
        let navigation = review.navigation
        ScrollViewReader { reader in
            VStack(spacing: 0) {
                HStack {
                    if let current = navigation.current {
                        Text("Change \(current.index + 1) of \(file.hunks.count)")
                            .monospacedDigit()
                    } else {
                        Text("No text changes")
                    }
                    Text(verbatim: file.path)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.head)
                    Spacer()
                    Button {
                        show(navigation.previous, revision: revision, using: reader)
                    } label: {
                        Label("Previous change", systemImage: "chevron.up")
                    }
                    .disabled(navigation.previous == nil)
                    Button {
                        show(navigation.next, revision: revision, using: reader)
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

                ScrollView(viewStyle == .split ? [.vertical] : [.vertical, .horizontal]) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if file.isBinary {
                            Text("Binary file changed (\(file.path))")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                                .padding(16)
                        } else {
                            ForEach(Array(file.hunks.enumerated()), id: \.offset) { index, hunk in
                                let location = DiffHunkLocation(file: file, index: index)
                                let hunkComments = comments.filter { $0.hunkHeader == hunk.header }
                                HStack(spacing: AppSpacing.sm) {
                                    Text(hunk.header)
                                        .font(AppTypography.monoCaption)
                                        .foregroundStyle(navigation.current == location ? theme.accentText : theme.textSecondary)
                                    Spacer(minLength: 8)
                                    if onAddComment != nil {
                                        Button {
                                            if activeCommentHunkIndex == index {
                                                activeCommentHunkIndex = nil
                                                commentDraft = ""
                                            } else {
                                                activeCommentHunkIndex = index
                                                commentDraft = ""
                                            }
                                        } label: {
                                            Label("Comment", systemImage: "plus.bubble")
                                                .font(AppTypography.captionMedium)
                                        }
                                        .buttonStyle(.borderless)
                                        .foregroundStyle(theme.accentText)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, AppSpacing.md)
                                .padding(.vertical, 5)
                                .background(navigation.current == location ? theme.accentSoft : theme.surface)
                                .overlay(alignment: .top) {
                                    Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
                                }
                                .overlay(alignment: .bottom) {
                                    Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)
                                }
                                .accessibilityLabel(Text(verbatim: location.heading(total: file.hunks.count, header: hunk.header)))
                                .accessibilityAddTraits(.isHeader)
                                .accessibilityFocused($focusedHeading, equals: location)
                                .id(location)
                                .onChange(of: review.pendingFocus, initial: true) { _, pending in
                                    if pending == location, review.takeFocus(for: location, revision: revision) {
                                        focusedHeading = location
                                    }
                                }

                                if !hunkComments.isEmpty {
                                    VStack(alignment: .leading, spacing: 4) {
                                        ForEach(hunkComments) { item in
                                            HStack(alignment: .top, spacing: 8) {
                                                Image(systemName: "text.bubble")
                                                    .font(.system(size: 11))
                                                    .foregroundStyle(Color.accentColor)
                                                    .padding(.top, 2)
                                                Text(item.body)
                                                    .font(.system(size: 12))
                                                    .frame(maxWidth: .infinity, alignment: .leading)
                                                if let onRemoveComment {
                                                    Button {
                                                        onRemoveComment(item.id)
                                                    } label: {
                                                        Image(systemName: "xmark")
                                                            .font(.system(size: 10, weight: .semibold))
                                                            .foregroundStyle(.secondary)
                                                    }
                                                    .buttonStyle(.plain)
                                                }
                                            }
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(
                                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                    .fill(Color.accentColor.opacity(0.08))
                                            )
                                        }
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                }

                                if activeCommentHunkIndex == index, let onAddComment {
                                    HStack(spacing: 8) {
                                        TextField("Add review comment for this hunk…", text: $commentDraft)
                                            .textFieldStyle(.roundedBorder)
                                            .font(.system(size: 12))
                                            .onSubmit {
                                                let trimmed = commentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                                                guard !trimmed.isEmpty else { return }
                                                onAddComment(hunk.header, trimmed)
                                                commentDraft = ""
                                                activeCommentHunkIndex = nil
                                            }
                                        Button("Add") {
                                            let trimmed = commentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                                            guard !trimmed.isEmpty else { return }
                                            onAddComment(hunk.header, trimmed)
                                            commentDraft = ""
                                            activeCommentHunkIndex = nil
                                        }
                                        .buttonStyle(.borderedProminent)
                                        .controlSize(.small)
                                        .disabled(commentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                                        Button("Cancel") {
                                            activeCommentHunkIndex = nil
                                            commentDraft = ""
                                        }
                                        .buttonStyle(.borderless)
                                        .controlSize(.small)
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(Color.secondary.opacity(0.06))
                                }

                                if viewStyle == .split {
                                    SplitDiffHunkLinesView(
                                        hunk: hunk,
                                        language: FileTypeStyle.forPath(file.path).language,
                                        hideWhitespace: hideWhitespace
                                    )
                                } else {
                                    DiffHunkLinesView(
                                        hunk: hunk,
                                        language: FileTypeStyle.forPath(file.path).language,
                                        hideWhitespace: hideWhitespace
                                    )
                                }
                            }
                        }
                    }
                    .textSelection(.enabled)
                }
                .id(revision)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onChange(of: incomingFile) { _, updated in
            review.accept(updated)
            focusedHeading = nil
        }
    }

    private func show(_ target: DiffHunkLocation?, revision: UInt64, using reader: ScrollViewProxy) {
        guard let target, review.show(target, revision: revision) else { return }
        reader.scrollTo(target, anchor: .topLeading)
    }
}

private struct DiffHunkTaskKey: Equatable {
    let count: Int
    let digest: Int
    let language: String?
    let isDark: Bool

    init(lines: [FfiDiffLine], language: String?, isDark: Bool) {
        var hasher = Hasher()
        hasher.combine(lines.count)
        for line in lines {
            hasher.combine(line.text)
        }
        self.count = lines.count
        self.digest = hasher.finalize()
        self.language = language
        self.isDark = isDark
    }
}

private struct DiffHunkLinesView: View {
    let hunk: FfiDiffHunk
    let language: String?
    let hideWhitespace: Bool
    @Environment(\.colorScheme) private var colorScheme
    @State private var highlightedLines: [AttributedString]?
    @State private var expandedLargeHunk = false

    private static let initialLineCap = 450

    private var taskKey: DiffHunkTaskKey {
        DiffHunkTaskKey(lines: hunk.lines, language: language, isDark: colorScheme == .dark)
    }

    private var mutedIndices: Set<Int> {
        guard hideWhitespace else { return [] }
        return DiffSplitPairer.whitespaceMutedUnifiedIndices(hunk.lines.map(\.pairInput))
    }

    var body: some View {
        let total = hunk.lines.count
        let visibleCount = (expandedLargeHunk || total <= Self.initialLineCap) ? total : Self.initialLineCap
        let muted = mutedIndices
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(0..<visibleCount, id: \.self) { index in
                let line = hunk.lines[index]
                let preHighlighted: AttributedString? = {
                    if let lines = highlightedLines, index < lines.count {
                        return lines[index]
                    }
                    return CodeSyntaxHighlighter.cachedHighlight(
                        line.text,
                        language: language,
                        colorScheme: colorScheme
                    )
                }()
                DiffLineRowView(
                    line: line,
                    highlightedText: preHighlighted,
                    isWhitespaceMuted: muted.contains(index)
                )
            }
            if visibleCount < total {
                Button("Show remaining \(total - visibleCount) lines…") {
                    expandedLargeHunk = true
                }
                .buttonStyle(.borderless)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(Color.accentColor)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
            }
        }
        .task(id: taskKey) {
            let texts = hunk.lines.prefix(expandedLargeHunk ? hunk.lines.count : Self.initialLineCap).map(\.text)
            let lang = language
            let scheme = colorScheme
            let computed = await Task.detached(priority: .userInitiated) {
                texts.map { CodeSyntaxHighlighter.highlight($0, language: lang, colorScheme: scheme) }
            }.value
            guard !Task.isCancelled else { return }
            highlightedLines = computed
        }
    }
}

private struct SplitDiffHunkLinesView: View {
    let hunk: FfiDiffHunk
    let language: String?
    let hideWhitespace: Bool
    @Environment(\.colorScheme) private var colorScheme
    @State private var highlightedLines: [AttributedString]?
    @State private var expandedLargeHunk = false

    private static let initialRowCap = 350

    private var taskKey: DiffHunkTaskKey {
        DiffHunkTaskKey(lines: hunk.lines, language: language, isDark: colorScheme == .dark)
    }

    var body: some View {
        let pairedRows = DiffSplitPairer.pair(hunk.lines.map(\.pairInput), hideWhitespace: hideWhitespace)
        let visibleCount = (expandedLargeHunk || pairedRows.count <= Self.initialRowCap) ? pairedRows.count : Self.initialRowCap
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(0..<visibleCount, id: \.self) { idx in
                let row = pairedRows[idx]
                HStack(spacing: 0) {
                    splitCellView(row.left, sidePrefix: row.left.kind == .removed ? "-" : " ")
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Divider().opacity(0.5)
                    splitCellView(row.right, sidePrefix: row.right.kind == .added ? "+" : " ")
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            if visibleCount < pairedRows.count {
                Button("Show remaining \(pairedRows.count - visibleCount) split rows…") {
                    expandedLargeHunk = true
                }
                .buttonStyle(.borderless)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(Color.accentColor)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
            }
        }
        .task(id: taskKey) {
            let texts = hunk.lines.prefix(expandedLargeHunk ? hunk.lines.count : Self.initialRowCap * 2).map(\.text)
            let lang = language
            let scheme = colorScheme
            let computed = await Task.detached(priority: .userInitiated) {
                texts.map { CodeSyntaxHighlighter.highlight($0, language: lang, colorScheme: scheme) }
            }.value
            guard !Task.isCancelled else { return }
            highlightedLines = computed
        }
    }

    private func highlighted(for cell: DiffSplitCell) -> AttributedString? {
        guard cell.kind != .empty else { return nil }
        if let src = cell.sourceIndex, let lines = highlightedLines, src < lines.count {
            return lines[src]
        }
        return CodeSyntaxHighlighter.cachedHighlight(cell.text, language: language, colorScheme: colorScheme)
    }

    @ViewBuilder
    private func splitCellView(_ cell: DiffSplitCell, sidePrefix: String) -> some View {
        let theme = AppTheme(scheme: colorScheme)
        let bg: Color = {
            switch cell.kind {
            case .added: return theme.statusSuccess.opacity(colorScheme == .dark ? 0.13 : 0.10)
            case .removed: return theme.statusDanger.opacity(colorScheme == .dark ? 0.13 : 0.10)
            case .empty: return theme.surface.opacity(0.6)
            case .context, .whitespaceMuted: return .clear
            }
        }()
        let prefixColor: Color = {
            switch cell.kind {
            case .added: return theme.statusSuccessText
            case .removed: return theme.statusDangerText
            case .context, .whitespaceMuted, .empty: return theme.textSecondary
            }
        }()
        let lineNumColor: Color = {
            switch cell.kind {
            case .added: return theme.statusSuccessText
            case .removed: return theme.statusDangerText
            case .context, .whitespaceMuted, .empty: return theme.textSecondary
            }
        }()
        HStack(alignment: .top, spacing: 6) {
            Text(cell.lineNumber.map(String.init) ?? "")
                .frame(width: 36, alignment: .trailing)
                .foregroundStyle(lineNumColor)
                .monospacedDigit()
                .accessibilityHidden(true)
            Text(sidePrefix)
                .foregroundStyle(prefixColor)
                .accessibilityHidden(true)
            Group {
                if let attr = highlighted(for: cell) {
                    Text(attr)
                } else {
                    Text(verbatim: cell.text)
                }
            }
            .opacity(cell.kind == .whitespaceMuted ? 0.55 : 1.0)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.system(size: 11.5, design: .monospaced))
        .padding(.horizontal, 8)
        .padding(.vertical, 2)
        .background(bg)
    }
}

private struct DiffLineRowView: View {
    @Environment(\.colorScheme) private var colorScheme
    let line: FfiDiffLine
    let highlightedText: AttributedString?
    var isWhitespaceMuted: Bool = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        HStack(spacing: 8) {
            Text(line.oldLine.map(String.init) ?? "")
                .frame(width: 40, alignment: .trailing)
                .foregroundStyle(prefixColor)
                .monospacedDigit()
                .accessibilityHidden(true)
            Text(line.newLine.map(String.init) ?? "")
                .frame(width: 40, alignment: .trailing)
                .foregroundStyle(prefixColor)
                .monospacedDigit()
                .accessibilityHidden(true)
            Text(prefix)
                .foregroundStyle(prefixColor)
                .accessibilityHidden(true)
            Group {
                if let highlightedText {
                    Text(highlightedText)
                } else {
                    Text(verbatim: line.text)
                }
            }
            .opacity(isWhitespaceMuted ? 0.55 : 1.0)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityLabel(Text(verbatim: line.spokenDescription))
        }
        .font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 10)
        .padding(.vertical, 2)
        .background(background)
    }

    private var prefix: String {
        if isWhitespaceMuted { return "·" }
        switch line.kind {
        case .added: return "+"
        case .removed: return "-"
        case .context: return " "
        }
    }

    private var prefixColor: Color {
        if isWhitespaceMuted { return theme.textSecondary }
        switch line.kind {
        case .added: return theme.statusSuccessText
        case .removed: return theme.statusDangerText
        case .context: return theme.textSecondary
        }
    }

    private var background: Color {
        if isWhitespaceMuted { return .clear }
        switch line.kind {
        case .added: return theme.statusSuccess.opacity(colorScheme == .dark ? 0.13 : 0.10)
        case .removed: return theme.statusDanger.opacity(colorScheme == .dark ? 0.13 : 0.10)
        case .context: return .clear
        }
    }
}
