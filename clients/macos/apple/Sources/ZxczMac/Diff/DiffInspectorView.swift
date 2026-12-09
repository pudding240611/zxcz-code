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
                        HStack(spacing: 6) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: file.path)
                                    .font(.callout.monospaced())
                                    .accessibilityLabel(Text(verbatim: repository.map { "\(file.path), \($0)" } ?? file.path))
                                if let repository {
                                    Text(verbatim: repository)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .accessibilityHidden(true)
                                }
                            }
                            .lineLimit(1)
                            .truncationMode(.middle)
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

private struct FileDiffView: View {
    let incomingFile: FfiDiffFile
    @State private var review: DiffHunkReview
    @AccessibilityFocusState(for: .voiceOver) private var focusedHeading: DiffHunkLocation?

    init(file: FfiDiffFile) {
        incomingFile = file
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
                                Text(hunk.header)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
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
                                ForEach(Array(hunk.lines.enumerated()), id: \.offset) { _, line in
                                    DiffLineRowView(line: line)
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

private struct DiffLineRowView: View {
    let line: FfiDiffLine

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
            Text(line.text)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(Text(verbatim: line.spokenDescription))
        }
        .font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 10)
        .padding(.vertical, 1)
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
