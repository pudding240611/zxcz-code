import SwiftUI

struct DiffInspectorView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var selectedFilePath: String?

    private var activeFile: FfiDiffFile? {
        guard let diff = store.activeDiff else { return nil }
        if let path = selectedFilePath, let match = diff.files.first(where: { $0.path == path }) {
            return match
        }
        return diff.files.first
    }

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
                HSplitView {
                    List(diff.files, id: \.path, selection: $selectedFilePath) { file in
                        HStack(spacing: 6) {
                            Text(file.path)
                                .font(.callout.monospaced())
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
                        .tag(file.path)
                    }
                    .frame(minWidth: 220, idealWidth: 260, maxWidth: 360)

                    ScrollView([.vertical, .horizontal]) {
                        if let file = activeFile {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                if file.isBinary {
                                    Text("Binary file changed (\(file.path))")
                                        .font(.callout)
                                        .foregroundStyle(.secondary)
                                        .padding(16)
                                } else {
                                    ForEach(Array(file.hunks.enumerated()), id: \.offset) { _, hunk in
                                        Text(hunk.header)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 4)
                                            .background(.blue.opacity(0.08))

                                        ForEach(Array(hunk.lines.enumerated()), id: \.offset) { _, line in
                                            DiffLineRowView(line: line)
                                        }
                                    }
                                }
                            }
                            .textSelection(.enabled)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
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
        .onAppear {
            if store.activeDiff == nil {
                store.refreshActiveDiff()
            }
        }
    }
}

private struct DiffLineRowView: View {
    let line: FfiDiffLine

    var body: some View {
        HStack(spacing: 8) {
            Text(line.oldLine.map(String.init) ?? "")
                .frame(width: 40, alignment: .trailing)
                .foregroundStyle(.tertiary)
            Text(line.newLine.map(String.init) ?? "")
                .frame(width: 40, alignment: .trailing)
                .foregroundStyle(.tertiary)
            Text(prefix)
                .foregroundStyle(prefixColor)
            Text(line.text)
                .frame(maxWidth: .infinity, alignment: .leading)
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
