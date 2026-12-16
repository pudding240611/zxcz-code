import SwiftUI

extension FfiArchivedThread: Identifiable {}

struct ArchivedThreadsSheet: View {
    let browser: ThreadArchiveBrowser<FfiArchivedThread>
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Archived Threads").font(.title2.weight(.semibold))
                    Text(browser.serverLabel).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer()
                Button("Refresh") { Task { await browser.refresh() } }
                    .disabled(browser.work != .idle)
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            Text("Restoring a thread also restores any side chats that were archived with it.")
                .font(.callout).foregroundStyle(.secondary)

            if let error = browser.error {
                Label(error, systemImage: "exclamationmark.triangle")
                    .font(.callout).foregroundStyle(.secondary)
            }
            if let rows = browser.rows, !rows.isEmpty {
                List(rows) { row in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(row.title).lineLimit(1)
                            if let project = row.projectTitle {
                                Text(project).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer()
                        Button(browser.work == .restoring(row.id) ? "Restoring…" : "Restore") {
                            Task { await browser.restore(row.id) }
                        }
                        .disabled(browser.work != .idle)
                        .buttonStyle(.bordered)
                        .accessibilityLabel("Restore " + row.title)
                        .accessibilityHint("Also restores side chats archived with this thread.")
                    }
                }
            } else {
                Group {
                    if browser.work == .loading {
                        ProgressView("Loading archived threads…")
                    } else if browser.error != nil {
                        Button("Try Again") { Task { await browser.refresh() } }
                    } else if browser.rows?.isEmpty == true {
                        ContentUnavailableView("No Archived Threads", systemImage: "archivebox")
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .padding(20)
        .frame(minWidth: 480, minHeight: 320)
        .task { await browser.refresh() }
    }
}
