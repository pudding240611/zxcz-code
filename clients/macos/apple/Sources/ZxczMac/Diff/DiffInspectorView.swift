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
                if let diff = store.activeDiff {
                    Text("\(diff.files.count) files")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text("+\(diff.totalAdditions)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.green)
                    Text("-\(diff.totalDeletions)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.red)
                    if diff.truncated {
                        Text("Truncated")
                            .font(.caption2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.orange.opacity(0.2), in: Capsule())
                    }
                }
                Spacer()
                Button {
                    store.refreshActiveDiff()
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(store.isLoadingDiff)

                Button("Done") {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)

            Divider()

            if store.isLoadingDiff {
                ProgressView("Loading diff...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let diff = store.activeDiff, !diff.files.isEmpty {
                let files = DiffFileList(diff.files)
                HSplitView {
                    List(files.files, id: \.diffID, selection: $selectedFileID) { file in
                        let repository = files.repositoryLabel(for: file)
                        let fStyle = FileTypeStyle.forPath(file.path)
                        let split = FileTypeStyle.splitPath(file.path)
                        HStack(spacing: 7) {
                            Image(systemName: fStyle.symbol)
                                .font(.system(size: 12))
                                .foregroundStyle(fStyle.color)
                                .frame(width: 14)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(verbatim: split.name)
                                    .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                                    .accessibilityLabel(Text(verbatim: repository.map { "\(file.path), \($0)" } ?? file.path))
                                if let sub = split.directory ?? repository {
                                    Text(verbatim: sub)
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(.tertiary)
                                        .accessibilityHidden(true)
                                }
                            }
                            .lineLimit(1)
                            .truncationMode(.head)
                            Spacer()
                            if file.additions > 0 {
                                Text("+\(file.additions)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.green)
                            }
                            if file.deletions > 0 {
                                Text("-\(file.deletions)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.red)
                            }
                        }
                        .tag(file.diffID)
                    }
                    .frame(minWidth: 220, idealWidth: 260, maxWidth: 360)

                    if let file = files.selected(selectedFileID) {
                        FileDiffView(file: file)
                            .id(file.diffID)
                    }
                }
                .onChange(of: diff.files.map(\.diffID), initial: true) { _, ids in
                    if !ids.contains(where: { $0 == selectedFileID }) {
                        selectedFileID = ids.first
                    }
                }
            } else {
                ContentUnavailableView(
                    "No Changes",
                    systemImage: "checkmark.circle",
                    description: Text("No git checkpoint diff was returned for this thread.")
                )
            }
        }
        .frame(minWidth: 860, minHeight: 560)
        .onAppear { store.refreshActiveDiff() }
    }
}

struct DiffReviewComment: Identifiable, Hashable {
    let id = UUID()
    let filePath: String
    let hunkHeader: String
    let body: String
}

/// Live Git Working Tree + Branch Diff + Checkpoint Diff inspector with branch switcher & pull.
struct InlineThreadChanges: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let workspaceRoot: String?
    let initialBranch: String?
    let checkpointDiff: FfiParsedDiff?
    let isLoadingCheckpoint: Bool
    let canRefresh: Bool
    let checkpointErrorMessage: String?
    let refreshCheckpoint: () -> Void
    @Binding var selectedFileID: DiffFileID?
    var onSendReview: ((String) -> Void)? = nil

    @State private var sourceMode: ChangesSourceMode = .workingTree
    @State private var controller = LiveGitChangesController<LiveDiffPreviewResult, GitRefItem>()
    @State private var reviewComments: [DiffReviewComment] = []

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var activeDiff: FfiParsedDiff? {
        sourceMode == .checkpoint ? checkpointDiff : controller.liveDiff?.parsed
    }
    private var activeLoading: Bool {
        sourceMode == .checkpoint ? isLoadingCheckpoint : controller.isLoadingLive
    }
    private var activeError: String? {
        sourceMode == .checkpoint ? checkpointErrorMessage : controller.liveError
    }
    private var currentBranchLabel: String {
        controller.gitRefs.first(where: { $0.current })?.name ?? controller.liveDiff?.headRef ?? initialBranch ?? "Git"
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider().opacity(0.6)
            if activeLoading {
                ProgressView("Loading changes…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let diff = activeDiff, !diff.files.isEmpty {
                let files = DiffFileList(diff.files)
                HSplitView {
                    List(files.files, id: \.diffID, selection: $selectedFileID) { file in
                        let repository = files.repositoryLabel(for: file)
                        let fStyle = FileTypeStyle.forPath(file.path)
                        let split = FileTypeStyle.splitPath(file.path)
                        HStack(spacing: 7) {
                            Image(systemName: fStyle.symbol)
                                .font(.system(size: 11.5))
                                .foregroundStyle(fStyle.color)
                                .frame(width: 14)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(verbatim: split.name)
                                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                                if let sub = split.directory ?? repository {
                                    Text(verbatim: sub)
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            .lineLimit(1)
                            .truncationMode(.head)
                            Spacer(minLength: 4)
                            if file.additions > 0 {
                                Text("+\(file.additions)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.green)
                            }
                            if file.deletions > 0 {
                                Text("-\(file.deletions)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.red)
                            }
                        }
                        .tag(file.diffID)
                    }
                    .listStyle(.sidebar)
                    .scrollContentBackground(.hidden)
                    .background(theme.bgSidebar)
                    .frame(minWidth: 190, idealWidth: 235, maxWidth: 320)

                    if let file = files.selected(selectedFileID) {
                        FileDiffView(
                            file: file,
                            comments: reviewComments.filter { $0.filePath == file.path },
                            onAddComment: onSendReview == nil ? nil : { hunkHeader, body in
                                reviewComments.append(DiffReviewComment(filePath: file.path, hunkHeader: hunkHeader, body: body))
                            },
                            onRemoveComment: { id in
                                reviewComments.removeAll { $0.id == id }
                            }
                        ).id(file.diffID)
                    }
                }
                .onChange(of: diff.files.map(\.diffID), initial: true) { _, ids in
                    if !ids.contains(where: { $0 == selectedFileID }) { selectedFileID = ids.first }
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
            } else {
                ContentUnavailableView(
                    "No Changes",
                    systemImage: "checkmark.circle",
                    description: Text(sourceMode == .workingTree
                        ? "Working tree is clean."
                        : (sourceMode == .branchRange ? "No branch diff against base ref." : "This conversation has no checkpoint diff to show."))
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
            controller.setWorkspaceRoot(workspaceRoot)
            if workspaceRoot == nil {
                sourceMode = .checkpoint
            }
            triggerRefresh()
            loadRefsIfNeeded()
        }
        .onDisappear {
            controller.invalidate()
        }
        .onChange(of: sourceMode) { _, _ in
            selectedFileID = nil
            triggerRefresh()
        }
        .onChange(of: workspaceRoot) { _, updatedRoot in
            controller.setWorkspaceRoot(updatedRoot)
            selectedFileID = nil
            if updatedRoot == nil {
                sourceMode = .checkpoint
            }
            triggerRefresh()
            loadRefsIfNeeded(force: true)
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Picker("Diff Source", selection: $sourceMode) {
                ForEach(ChangesSourceMode.allCases) { mode in
                    Text(mode.label).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)
            .fixedSize()
            .disabled(workspaceRoot == nil)

            if let cwd = workspaceRoot {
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

                Button {
                    pullBranch(cwd: cwd)
                } label: {
                    Label("Pull", systemImage: "arrow.down.circle")
                        .labelStyle(.iconOnly)
                }
                .buttonStyle(.borderless)
                .disabled(!canRefresh || controller.isGitBusy)
                .help("Git Pull")
            } else {
                Text("Checkout unavailable")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .help("Live Git actions are disabled because this thread's checkout path is unavailable.")
            }

            if let diff = activeDiff {
                Text("\(diff.files.count) files")
                    .foregroundStyle(.secondary)
                Text("+\(diff.totalAdditions)").foregroundStyle(.green)
                Text("-\(diff.totalDeletions)").foregroundStyle(.red)
                if diff.truncated || (controller.liveDiff?.truncated == true && sourceMode != .checkpoint) {
                    Label("Partial", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange)
                        .help("This diff is truncated.")
                }
            }

            if let note = controller.gitStatusNote {
                Text(note)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer()

            Button(action: triggerRefresh) {
                Label("Refresh Changes", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
            }
            .buttonStyle(.borderless)
            .disabled(!canRefresh || activeLoading)
            .help("Refresh Changes")
        }
        .font(.caption.monospacedDigit())
        .controlSize(.small)
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(theme.bgHeader)
    }

    private func triggerRefresh() {
        if sourceMode == .checkpoint {
            controller.cancelLiveDiff()
            refreshCheckpoint()
            return
        }
        guard workspaceRoot != nil else { return }
        let kind = sourceMode.rawValue
        let envId = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        controller.refreshLiveDiff(sourceKind: kind) { cwd, sourceKind in
            try await store.fetchLiveGitDiff(
                cwd: cwd,
                sourceKind: sourceKind,
                environmentId: envId,
                on: generation
            )
        }
    }

    private func loadRefsIfNeeded(force: Bool = false) {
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

private struct FileDiffView: View {
    let incomingFile: FfiDiffFile
    let comments: [DiffReviewComment]
    let onAddComment: ((String, String) -> Void)?
    let onRemoveComment: ((UUID) -> Void)?
    @State private var review: DiffHunkReview
    @State private var activeCommentHunkIndex: Int?
    @State private var commentDraft = ""
    @AccessibilityFocusState(for: .voiceOver) private var focusedHeading: DiffHunkLocation?

    init(
        file: FfiDiffFile,
        comments: [DiffReviewComment] = [],
        onAddComment: ((String, String) -> Void)? = nil,
        onRemoveComment: ((UUID) -> Void)? = nil
    ) {
        incomingFile = file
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
                .font(.caption)
                .controlSize(.small)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                Divider()

                ScrollView([.vertical, .horizontal]) {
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
                                HStack(spacing: 8) {
                                    Text(hunk.header)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(.secondary)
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
                                                .font(.system(size: 11, weight: .medium))
                                        }
                                        .buttonStyle(.borderless)
                                        .foregroundStyle(Color.accentColor)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 4)
                                .background(navigation.current == location ? Color.accentColor.opacity(0.16) : Color.blue.opacity(0.08))
                                .accessibilityLabel(Text(verbatim: location.heading(total: file.hunks.count, header: hunk.header)))
                                .accessibilityAddTraits(.isHeader)
                                .accessibilityFocused($focusedHeading, equals: location)
                                .id(location)
                                .onChange(of: review.pendingFocus, initial: true) { _, pending in
                                    // A distant heading cannot receive VoiceOver focus until the lazy stack mounts it.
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

                                DiffHunkLinesView(
                                    hunk: hunk,
                                    language: FileTypeStyle.forPath(file.path).language
                                )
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
    @Environment(\.colorScheme) private var colorScheme
    @State private var highlightedLines: [AttributedString]?

    private var taskKey: DiffHunkTaskKey {
        DiffHunkTaskKey(lines: hunk.lines, language: language, isDark: colorScheme == .dark)
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(hunk.lines.enumerated()), id: \.offset) { index, line in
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
                DiffLineRowView(line: line, highlightedText: preHighlighted)
            }
        }
        .task(id: taskKey) {
            let texts = hunk.lines.map(\.text)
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

private struct DiffLineRowView: View {
    let line: FfiDiffLine
    let highlightedText: AttributedString?

    var body: some View {
        HStack(spacing: 8) {
            Text(line.oldLine.map(String.init) ?? "")
                .frame(width: 40, alignment: .trailing)
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
            Text(line.newLine.map(String.init) ?? "")
                .frame(width: 40, alignment: .trailing)
                .foregroundStyle(.tertiary)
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
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(Text(verbatim: line.spokenDescription))
        }
        .font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 10)
        .padding(.vertical, 1.5)
        .background(background)
    }

    private var prefix: String {
        switch line.kind {
        case .added: return "+"
        case .removed: return "-"
        case .context: return " "
        }
    }

    private var prefixColor: Color {
        switch line.kind {
        case .added: return .green
        case .removed: return .red
        case .context: return .secondary
        }
    }

    private var background: Color {
        switch line.kind {
        case .added: return .green.opacity(0.12)
        case .removed: return .red.opacity(0.12)
        case .context: return .clear
        }
    }
}
