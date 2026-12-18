import SwiftUI

struct SidebarView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openWindow) private var openWindow
    let onSelectSecondSession: () -> Void

    private enum RenameTarget: Identifiable {
        case project(id: String, title: String)
        case thread(id: String, title: String)
        var id: String {
            switch self {
            case .project(let id, _): return "proj:\(id)"
            case .thread(let id, _): return "thread:\(id)"
            }
        }
        var heading: String {
            switch self {
            case .project: return "Rename Project"
            case .thread: return "Rename Thread"
            }
        }
        var title: String {
            switch self {
            case .project(_, let t), .thread(_, let t): return t
            }
        }
    }

    private enum DeleteTarget: Identifiable {
        case project(id: String, title: String)
        case thread(id: String, title: String)
        var id: String {
            switch self {
            case .project(let id, _): return "proj:\(id)"
            case .thread(let id, _): return "thread:\(id)"
            }
        }
        var title: String {
            switch self {
            case .project(_, let t), .thread(_, let t): return t
            }
        }
    }

    @State private var renameTarget: RenameTarget?
    @State private var deleteTarget: DeleteTarget?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            HStack(spacing: 9) {
                Image(systemName: "server.rack")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Workspace").font(.headline)
                    Text(verbatim: store.activeProfile?.label ?? "—")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Button {
                    store.showNewProjectSheet = true
                } label: {
                    Image(systemName: "folder.badge.plus")
                        .font(.system(size: 13))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
                .disabled(store.activeProfile == nil)
                .help("Add Project")

                Button {
                    store.showPairingSheet = true
                } label: {
                    Label("Manage Server Connection", systemImage: "link")
                        .labelStyle(.iconOnly)
                }
                .buttonStyle(.borderless)
                .help("Manage Server Connection")
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 10)
            Divider()

            List(selection: Binding(
                get: { store.mainDestination == .chat ? store.selectedThreadId : nil },
                set: { id in
                    guard store.connectionGeneration == generation else { return }
                    store.mainDestination = .chat
                    if let id, id == store.secondaryThreadId {
                        onSelectSecondSession()
                    } else {
                        store.selectThread(id)
                    }
                }
            )) {
                ForEach(store.sidebarSections) { section in
                    let project = section.project
                    Section {
                        ForEach(section.threads, id: \.id) { thread in
                                ThreadSidebarRowView(thread: thread, isInSecondSession: store.secondaryThreadId == thread.id)
                                    .tag(thread.id)
                                    .contextMenu {
                                        if store.secondaryThreadId == thread.id {
                                            Button("Close Second Session") {
                                                guard store.connectionGeneration == generation,
                                                      store.secondaryThreadId == thread.id else { return }
                                                store.selectSecondaryThread(nil)
                                            }
                                        } else {
                                            Button("Open in Second Session") {
                                                guard store.connectionGeneration == generation,
                                                      store.selectedThreadId != thread.id,
                                                      store.sidebar.threads.contains(where: { $0.id == thread.id && !$0.archived }) else { return }
                                                store.selectSecondaryThread(thread.id)
                                                if store.secondaryThreadId == thread.id { onSelectSecondSession() }
                                            }
                                            .disabled(store.selectedThreadId == thread.id)
                                        }
                                        Button("Open in New Window") {
                                            openWindow(id: "thread-window", value: ThreadWindowRef(threadId: thread.id, title: thread.title))
                                        }
                                        Divider()
                                        Button("Rename…") {
                                            renameTarget = .thread(id: thread.id, title: thread.title)
                                        }
                                        Button(thread.pinned ? "Unpin" : "Pin") {
                                            guard store.connectionGeneration == generation else { return }
                                            store.setThreadPinned(thread.id, pinned: !thread.pinned)
                                        }
                                        Button(thread.settled ? "Reopen" : "Settle") {
                                            guard store.connectionGeneration == generation else { return }
                                            store.setThreadSettled(thread.id, settled: !thread.settled)
                                        }
                                        Button("Mark as Unread") {
                                            Task { try? await store.markThreadUnread(thread.id) }
                                        }
                                        if thread.snoozedUntil != nil {
                                            Button("Wake Up (Unsnooze)") {
                                                Task { try? await store.unsnoozeThread(thread.id) }
                                            }
                                        } else {
                                            Menu("Snooze") {
                                                Button("For 1 Hour") {
                                                    Task { try? await store.snoozeThread(thread.id, until: Date().addingTimeInterval(3600)) }
                                                }
                                                Button("For 3 Hours") {
                                                    Task { try? await store.snoozeThread(thread.id, until: Date().addingTimeInterval(3 * 3600)) }
                                                }
                                                Button("Until Tomorrow Morning") {
                                                    let cal = Calendar.current
                                                    let nextDay = cal.date(byAdding: .day, value: 1, to: Date()) ?? Date().addingTimeInterval(86400)
                                                    let morning = cal.date(bySettingHour: 9, minute: 0, second: 0, of: nextDay) ?? nextDay
                                                    Task { try? await store.snoozeThread(thread.id, until: morning) }
                                                }
                                            }
                                        }
                                        Divider()
                                        Button("Archive") {
                                            store.setThreadArchived(thread.id, archived: true, on: generation)
                                        }
                                        Button("Delete…", role: .destructive) {
                                            deleteTarget = .thread(id: thread.id, title: thread.title)
                                        }
                                    }
                            }
                        } header: {
                            HStack(spacing: 6) {
                                Text(project.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                Spacer()
                                if project.activeThreadCount > 0 {
                                    Text("\(project.activeThreadCount)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                                Button {
                                    store.newThreadDefaultProjectId = project.id
                                    store.showNewThreadSheet = true
                                } label: {
                                    Image(systemName: "plus")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .help("New thread in \(project.title)")
                            }
                            .contextMenu {
                                Button("New Thread in Project") {
                                    store.newThreadDefaultProjectId = project.id
                                    store.showNewThreadSheet = true
                                }
                                Button("Rename Project…") {
                                    renameTarget = .project(id: project.id, title: project.title)
                                }
                                Button(project.pinned ? "Unpin Project" : "Pin Project") {
                                    Task { try? await store.updateProject(projectId: project.id, pinned: !project.pinned) }
                                }
                                Divider()
                                Button("Archive Project") {
                                    Task { try? await store.updateProject(projectId: project.id, archived: true) }
                                }
                                Button("Delete Project…", role: .destructive) {
                                    deleteTarget = .project(id: project.id, title: project.title)
                                }
                            }
                        }
                }
            }
            .listStyle(.sidebar)
            .scrollContentBackground(.hidden)
            .background(theme.bgSidebar)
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
                SettingsLink {
                    Image(systemName: "gearshape")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help("Settings (⌘,)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(theme.bgSidebar)
        .tint(theme.accent)
        .sheet(item: $renameTarget) { target in
            RenameSheet(heading: target.heading, initialValue: target.title) { newTitle in
                switch target {
                case .project(let id, _):
                    try await store.updateProject(projectId: id, title: newTitle)
                case .thread(let id, _):
                    try await store.renameThread(id, title: newTitle)
                }
            }
        }
        .alert(
            deleteTarget.map {
                switch $0 {
                case .project(_, let title): return "Delete project \"\(title)\"?"
                case .thread(_, let title): return "Delete thread \"\(title)\"?"
                }
            } ?? "Delete?",
            isPresented: Binding(
                get: { deleteTarget != nil },
                set: { if !$0 { deleteTarget = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) { deleteTarget = nil }
            Button("Delete", role: .destructive) {
                guard let target = deleteTarget else { return }
                deleteTarget = nil
                Task {
                    do {
                        switch target {
                        case .project(let id, _):
                            try await store.deleteProject(projectId: id, force: true)
                        case .thread(let id, _):
                            try await store.deleteThread(id)
                        }
                    } catch {
                        store.errorBanner = error.localizedDescription
                    }
                }
            }
        } message: {
            if case .project = deleteTarget {
                Text("This removes the project from the workspace list (files on disk are not deleted).")
            } else {
                Text("This permanently deletes the thread and its conversation history.")
            }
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
    let isInSecondSession: Bool

    var body: some View {
        HStack(spacing: 6) {
            if thread.pendingRequestId != nil {
                Image(systemName: "exclamationmark.circle.fill")
                    .foregroundStyle(.orange)
                    .font(.caption)
                    .accessibilityLabel("Needs attention")
            } else if thread.isLiveRun {
                ProgressView()
                    .controlSize(.mini)
                    .frame(width: 12, height: 12)
                    .accessibilityLabel("Running")
            } else if thread.isUnread {
                Circle()
                    .fill(.blue)
                    .frame(width: 6, height: 6)
            } else if thread.snoozedUntil != nil {
                Image(systemName: "moon.zzz.fill")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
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
            if isInSecondSession {
                Image(systemName: "rectangle.split.2x1")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Open in second session")
            }
        }
        .padding(.vertical, 3)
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
