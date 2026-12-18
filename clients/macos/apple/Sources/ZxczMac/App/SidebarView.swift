import SwiftUI

struct SidebarView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openWindow) private var openWindow
    let onSelectSecondSession: () -> Void
    var onToggleSidebar: (() -> Void)? = nil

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
    @State private var collapsedProjectIds: Set<String> = []
    @State private var showInlineFilter: Bool = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var pinnedThreads: [FfiThreadRow] {
        store.sidebarSections.flatMap(\.threads).filter(\.pinned)
    }

    private var attentionCount: Int {
        Int(store.sidebar.hud.pendingApprovalCount) + Int(store.sidebar.hud.pendingInputCount)
    }

    private var serverInitials: String {
        let label = store.activeProfile?.label ?? "ZX"
        let parts = label.split { !$0.isLetter && !$0.isNumber }
        if parts.count >= 2 {
            return String((parts[0].prefix(1) + parts[1].prefix(1))).uppercased()
        }
        return String(label.prefix(2)).uppercased()
    }

    var body: some View {
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            // 1. Traffic-light aligned top utility icon strip
            HStack(spacing: 10) {
                Spacer().frame(width: 66)
                if let onToggleSidebar {
                    sidebarIconButton("sidebar.left", help: "Hide Sidebar", action: onToggleSidebar)
                }
                sidebarIconButton("magnifyingglass", help: "Filter Threads / Quick Switcher (⌘P)") {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        showInlineFilter.toggle()
                        if !showInlineFilter { store.searchQuery = "" }
                    }
                }
                sidebarIconButton("command", help: "Command Palette (⌘K)") {
                    store.showCommandPalette = true
                }
                sidebarIconButton("sparkles.rectangle.stack", help: "Multi-Model Broadcast (⌘⇧M)") {
                    store.showMultiModelSheet = true
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            .padding(.bottom, 10)

            // 2. Primary clean navigation rail
            VStack(spacing: 2) {
                navRow(
                    title: "New thread",
                    icon: "square.and.pencil",
                    isActive: false,
                    trailingText: "⌘N"
                ) {
                    store.showNewThreadSheet = true
                }

                navRow(
                    title: "Overview",
                    icon: "square.grid.2x2",
                    isActive: store.showGridMonitor,
                    badgeCount: attentionCount
                ) {
                    store.showGridMonitor.toggle()
                }

                navRow(
                    title: "Pull Requests",
                    icon: "arrow.triangle.pull",
                    isActive: !store.showGridMonitor && store.mainDestination == .pullRequests
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .pullRequests
                }

                navRow(
                    title: "Issues",
                    icon: "exclamationmark.circle",
                    isActive: !store.showGridMonitor && store.mainDestination == .issues
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .issues
                }

                navRow(
                    title: "Workflows",
                    icon: "flowchart",
                    isActive: !store.showGridMonitor && store.mainDestination == .workflows
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .workflows
                }

                navRow(
                    title: "Routines",
                    icon: "clock",
                    isActive: !store.showGridMonitor && store.mainDestination == .scheduledTasks
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .scheduledTasks
                }

                navRow(
                    title: "Usage",
                    icon: "chart.pie",
                    isActive: !store.showGridMonitor && store.mainDestination == .usage,
                    trailingText: compactQuotaHint
                ) {
                    store.showGridMonitor = false
                    store.mainDestination = .usage
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)

            if showInlineFilter {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11))
                        .foregroundStyle(.tertiary)
                    TextField("Filter threads…", text: Binding(
                        get: { store.connectionGeneration == generation ? store.searchQuery : "" },
                        set: { if store.connectionGeneration == generation { store.searchQuery = $0 } }
                    ))
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                    if !store.searchQuery.isEmpty {
                        Button {
                            store.searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
            }

            // 3. Pinned + Projects Scroll Area
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 14) {
                    if !pinnedThreads.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Pinned")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(.tertiary)
                                .padding(.horizontal, 10)
                                .padding(.bottom, 2)
                            ForEach(pinnedThreads, id: \.id) { thread in
                                threadRowButton(thread, generation: generation, indented: false)
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("Projects")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(.tertiary)
                            Spacer()
                            Button {
                                store.showNewProjectSheet = true
                            } label: {
                                Image(systemName: "folder.badge.plus")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .disabled(store.activeProfile == nil)
                            .help("Add Project")
                        }
                        .padding(.horizontal, 10)
                        .padding(.bottom, 2)

                        ForEach(store.sidebarSections) { section in
                            let project = section.project
                            let isCollapsed = collapsedProjectIds.contains(project.id)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 7) {
                                    Button {
                                        withAnimation(.easeInOut(duration: 0.14)) {
                                            if isCollapsed {
                                                collapsedProjectIds.remove(project.id)
                                            } else {
                                                collapsedProjectIds.insert(project.id)
                                            }
                                        }
                                    } label: {
                                        HStack(spacing: 7) {
                                            Image(systemName: "folder.fill")
                                                .font(.system(size: 12))
                                                .foregroundStyle(theme.folderBlue)
                                            Text(project.title)
                                                .font(.system(size: 12.5, weight: .medium))
                                                .foregroundStyle(.primary.opacity(0.92))
                                                .lineLimit(1)
                                            Spacer(minLength: 4)
                                        }
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)

                                    Button {
                                        store.newThreadDefaultProjectId = project.id
                                        store.showNewThreadSheet = true
                                    } label: {
                                        Image(systemName: "plus")
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .foregroundStyle(.tertiary)
                                            .frame(width: 18, height: 18)
                                    }
                                    .buttonStyle(.plain)
                                    .help("New thread in \(project.title)")
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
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

                                if !isCollapsed {
                                    ForEach(section.threads, id: \.id) { thread in
                                        threadRowButton(thread, generation: generation, indented: true)
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 12)
            }

            // 3b. Web-parity Live Telemetry Card (Live speed, First token, Cache hit, Turn cost, Context window)
            if let activeTelemetry = store.activeThread?.telemetry, activeTelemetry.hasData {
                ThreadTelemetryCard(telemetry: activeTelemetry, compact: true)
                    .padding(.horizontal, 10)
                    .padding(.top, 6)
                    .padding(.bottom, 4)
            }

            // 4. Bottom Docked Profile / Server Utility Bar
            HStack(spacing: 8) {
                Button {
                    store.showPairingSheet = true
                } label: {
                    HStack(spacing: 8) {
                        ZStack {
                            Circle()
                                .fill(theme.bgSubtle)
                                .frame(width: 24, height: 24)
                            Text(serverInitials)
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(.secondary)
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(verbatim: store.activeProfile?.label ?? "Connect Server")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.primary.opacity(0.9))
                                .lineLimit(1)
                            HStack(spacing: 4) {
                                ConnectionDotView(state: store.connectionState)
                                Text(connectionLabel)
                                    .font(.system(size: 10))
                                    .foregroundStyle(.tertiary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Manage Server Connection")

                Spacer(minLength: 4)

                Button {
                    if store.connectionGeneration == generation { store.openThreadArchive() }
                } label: {
                    Image(systemName: "archivebox")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .disabled(store.activeProfile == nil)
                .help("Archived Threads")
                .sheet(item: Binding(
                    get: { store.connectionGeneration == generation ? store.threadArchive : nil },
                    set: { if store.connectionGeneration == generation { store.threadArchive = $0 } }
                )) { browser in
                    ArchivedThreadsSheet(browser: browser)
                }

                Button {
                    store.showApprovalsInbox = true
                } label: {
                    ZStack(alignment: .topTrailing) {
                        Image(systemName: "tray")
                            .font(.system(size: 12.5))
                            .foregroundStyle(attentionCount > 0 ? Color.orange : Color.secondary)
                            .frame(width: 24, height: 24)
                        if attentionCount > 0 {
                            Circle()
                                .fill(Color.orange)
                                .frame(width: 6, height: 6)
                                .offset(x: -1, y: 2)
                        }
                    }
                }
                .buttonStyle(.plain)
                .help("Approvals Inbox (⌘⇧A)")

                SettingsLink {
                    Image(systemName: "gearshape")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .help("Settings (⌘,)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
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

    // MARK: - Subcomponents

    private func sidebarIconButton(_ systemImage: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(width: 24, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
    }

    private func navRow(
        title: String,
        icon: String,
        isActive: Bool,
        badgeCount: Int = 0,
        trailingText: String? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Image(systemName: icon)
                    .font(.system(size: 13))
                    .foregroundStyle(isActive ? Color.primary : Color.secondary)
                    .frame(width: 17)
                Text(title)
                    .font(.system(size: 12.5, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(isActive ? Color.primary : Color.primary.opacity(0.80))
                Spacer(minLength: 4)
                if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(AppTheme.foxAccent, in: Capsule())
                } else if let trailingText, !trailingText.isEmpty {
                    Text(trailingText)
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6.5)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(isActive ? theme.bgSubtle : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func threadRowButton(_ thread: FfiThreadRow, generation: UUID, indented: Bool) -> some View {
        let isSelected = !store.showGridMonitor && store.mainDestination == .chat && store.selectedThreadId == thread.id
        return Button {
            guard store.connectionGeneration == generation else { return }
            store.showGridMonitor = false
            store.mainDestination = .chat
            if thread.id == store.secondaryThreadId {
                onSelectSecondSession()
            } else {
                store.selectThread(thread.id)
            }
        } label: {
            ThreadSidebarRowView(
                thread: thread,
                isSelected: isSelected,
                isInSecondSession: store.secondaryThreadId == thread.id,
                accent: theme.accent,
                doneGreen: theme.doneGreen
            )
            .padding(.leading, indented ? 20 : 10)
            .padding(.trailing, 10)
            .padding(.vertical, 5.5)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(isSelected ? theme.bgSubtle : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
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

    private var compactQuotaHint: String? {
        if let first = store.quotaAccounts.first, let w = first.windows.first {
            return "\(Int(w.usedPercent.rounded()))%"
        }
        return nil
    }

    private var connectionLabel: String {
        switch store.connectionState {
        case .live(_, let version):
            return "v\(version)"
        case .connecting:
            return "Connecting"
        case .handshaking:
            return "Handshaking"
        case .reconnecting(let attempt, _, _):
            return "Retry #\(attempt)"
        case .cfAccessBlocked(let status):
            return "CF \(status)"
        case .authRequired:
            return "Sign in"
        case .disconnected:
            return "Offline"
        }
    }
}

private struct ThreadSidebarRowView: View {
    let thread: FfiThreadRow
    let isSelected: Bool
    let isInSecondSession: Bool
    let accent: Color
    let doneGreen: Color

    var body: some View {
        HStack(spacing: 8) {
            leadingBadge
                .frame(width: 14, height: 14)

            Text(thread.title)
                .font(.system(size: 12.5, weight: (isSelected || thread.isUnread) ? .medium : .regular))
                .foregroundStyle(isSelected ? Color.primary : Color.primary.opacity(thread.isUnread ? 0.92 : 0.72))
                .lineLimit(1)

            Spacer(minLength: 4)

            if isInSecondSession {
                Image(systemName: "rectangle.split.2x1")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
            }
            if thread.pendingRequestId != nil {
                Circle()
                    .fill(AppTheme.foxAccent)
                    .frame(width: 7, height: 7)
                    .shadow(color: AppTheme.foxAccent.opacity(0.6), radius: 3)
            } else if thread.isLiveRun {
                Circle()
                    .fill(doneGreen)
                    .frame(width: 6, height: 6)
            } else if thread.isUnread {
                Circle()
                    .fill(Color.blue)
                    .frame(width: 6, height: 6)
            }
        }
    }

    @ViewBuilder
    private var leadingBadge: some View {
        if thread.isLiveRun {
            ProgressView()
                .controlSize(.mini)
                .scaleEffect(0.72)
        } else if thread.snoozedUntil != nil {
            Image(systemName: "moon.zzz.fill")
                .font(.system(size: 10))
                .foregroundStyle(.tertiary)
        } else if thread.pendingRequestId != nil {
            Image(systemName: "sparkle")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(AppTheme.foxAccent)
        } else {
            Image(systemName: "asterisk")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(isSelected ? accent : Color.secondary.opacity(0.65))
        }
    }
}

struct ConnectionDotView: View {
    let state: FfiConnectionState

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 6, height: 6)
    }

    private var color: Color {
        switch state {
        case .live: return Color(hex: 0x34D399)
        case .connecting, .handshaking, .reconnecting: return .orange
        case .cfAccessBlocked, .authRequired: return .red
        case .disconnected: return .gray
        }
    }
}
