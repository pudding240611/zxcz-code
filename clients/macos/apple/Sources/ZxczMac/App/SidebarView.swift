import SwiftUI

struct SidebarView: View {
    @Environment(ClientStore.self) private var store
    @Binding var sessionWatchPin: SessionWatchPin?

    private var filteredThreads: [FfiThreadRow] {
        let q = store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return store.sidebar.threads.filter { t in
            if t.archived { return false }
            if !store.showSettledThreads && t.settled { return false }
            if q.isEmpty { return true }
            return t.title.lowercased().contains(q)
                || (t.branch?.lowercased().contains(q) ?? false)
        }
    }

    private var threadsByProject: [String: [FfiThreadRow]] {
        Dictionary(grouping: filteredThreads, by: \.projectId)
    }

    var body: some View {
        @Bindable var bindable = store
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            List(selection: Binding(
                get: { store.selectedThreadId },
                set: { if store.connectionGeneration == generation { store.selectThread($0) } }
            )) {
                ForEach(store.sidebar.projects.filter { !$0.archived }, id: \.id) { project in
                    let projectThreads = threadsByProject[project.id] ?? []
                    if !projectThreads.isEmpty || store.searchQuery.isEmpty {
                        Section {
                            ForEach(projectThreads, id: \.id) { thread in
                                ThreadSidebarRowView(thread: thread)
                                    .tag(thread.id)
                                    .contextMenu {
                                        if let environmentId = store.activeProfile?.environmentId {
                                            let pin = SessionWatchPin(
                                                environmentId: environmentId,
                                                generation: generation,
                                                threadId: thread.id
                                            )
                                            if sessionWatchPin == pin {
                                                Button("Stop Watching") {
                                                    guard sessionWatchPin == pin else { return }
                                                    sessionWatchPin = nil
                                                }
                                            } else {
                                                Button("Watch Alongside") {
                                                    guard pin.isSecondary(
                                                        environmentId: store.activeProfile?.environmentId,
                                                        generation: store.connectionGeneration,
                                                        selectedThreadId: store.selectedThreadId
                                                    ),
                                                       store.sidebar.threads.contains(where: {
                                                           $0.id == pin.threadId && !$0.archived
                                                       }) else { return }
                                                    sessionWatchPin = pin
                                                }
                                                .disabled(store.selectedThreadId == thread.id)
                                            }
                                            Divider()
                                        }
                                        Button(thread.pinned ? "Unpin" : "Pin") {
                                            guard store.connectionGeneration == generation else { return }
                                            store.setThreadPinned(thread.id, pinned: !thread.pinned)
                                        }
                                        Button(thread.settled ? "Reopen" : "Settle") {
                                            guard store.connectionGeneration == generation else { return }
                                            store.setThreadSettled(thread.id, settled: !thread.settled)
                                        }
                                        Divider()
                                        Button("Archive", role: .destructive) {
                                            store.setThreadArchived(thread.id, archived: true, on: generation)
                                        }
                                    }
                            }
                        } header: {
                            HStack {
                                Text(project.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                Spacer()
                                if project.activeThreadCount > 0 {
                                    Text("\(project.activeThreadCount)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                            }
                        }
                    }
                }
            }
            .listStyle(.sidebar)
            .searchable(text: Binding(
                get: { store.connectionGeneration == generation ? store.searchQuery : "" },
                set: { if store.connectionGeneration == generation { store.searchQuery = $0 } }
            ), placement: .sidebar, prompt: "Filter threads")

            Divider()

            Button { if store.connectionGeneration == generation { store.openThreadArchive() } } label: {
                Label("Archived Threads", systemImage: "archivebox")
            }
            .buttonStyle(.borderless)
            .disabled(store.activeProfile == nil)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .sheet(item: Binding(
                get: { store.connectionGeneration == generation ? store.threadArchive : nil },
                set: { if store.connectionGeneration == generation { store.threadArchive = $0 } }
            )) { browser in
                ArchivedThreadsSheet(browser: browser)
            }

            HStack(spacing: 8) {
                ConnectionDotView(state: store.connectionState)
                Text(connectionLabel)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer()
                Toggle("Settled", isOn: $bindable.showSettledThreads)
                    .toggleStyle(.checkbox)
                    .font(.caption)
                    .controlSize(.small)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
    }

    private var connectionLabel: String {
        switch store.connectionState {
        case .live(_, let version):
            return "Live · v\(version)"
        case .connecting:
            return "Connecting..."
        case .handshaking:
            return "Handshaking..."
        case .reconnecting(let attempt, _, _):
            return "Reconnecting (#\(attempt))..."
        case .cfAccessBlocked(let status):
            return "CF Access Blocked (\(status))"
        case .authRequired:
            return "Sign-in Required"
        case .disconnected:
            return "Offline"
        }
    }
}

private struct ThreadSidebarRowView: View {
    let thread: FfiThreadRow

    var body: some View {
        HStack(spacing: 6) {
            if thread.isLiveRun {
                ProgressView()
                    .controlSize(.mini)
                    .frame(width: 12, height: 12)
            } else if thread.pendingRequestId != nil {
                Image(systemName: "exclamationmark.circle.fill")
                    .foregroundStyle(.orange)
                    .font(.caption)
            } else if thread.isUnread {
                Circle()
                    .fill(.blue)
                    .frame(width: 6, height: 6)
            } else if thread.pinned {
                Image(systemName: "pin.fill")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(thread.title)
                    .font(.callout.weight(thread.isUnread ? .semibold : .regular))
                    .lineLimit(1)
                if let branch = thread.branch, !branch.isEmpty {
                    Text(branch)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }
}

struct ConnectionDotView: View {
    let state: FfiConnectionState

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
    }

    private var color: Color {
        switch state {
        case .live: return .green
        case .connecting, .handshaking, .reconnecting: return .yellow
        case .cfAccessBlocked, .authRequired: return .red
        case .disconnected: return .gray
        }
    }
}
