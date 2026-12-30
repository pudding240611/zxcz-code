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
        case project(id: String, title: String, expectedThreadIds: [String], snapshotSequence: UInt64, environmentId: String?, connectionGeneration: UUID)
        case thread(id: String, title: String)
        var id: String {
            switch self {
            case .project(let id, _, _, _, _, _): return "proj:\(id)"
            case .thread(let id, _): return "thread:\(id)"
            }
        }
        var title: String {
            switch self {
            case .project(_, let t, _, _, _, _), .thread(_, let t): return t
            }
        }
    }

    private struct DeleteProjectTarget: Identifiable {
        let project: FfiProjectRow
        let expectedThreadIds: [String]
        let snapshotSequence: UInt64
        let environmentId: String?
        let connectionGeneration: UUID
        var id: String { project.id }
    }

    @State private var renameTarget: RenameTarget?
    @State private var deleteTarget: DeleteTarget?
    @State private var projectToDelete: DeleteProjectTarget?
    @State private var collapsedProjectIds: Set<String> = []
    @State private var showInlineFilter: Bool = false
    @State private var showEnvironmentPopover: Bool = false
    @FocusState private var isInlineFilterFocused: Bool

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var visibleProjectSections: [SidebarProjectSection<FfiProjectRow, FfiThreadRow>] {
        store.sidebarSections.filter { section in
            let isScratch = section.project.title.lowercased() == "no project"
                || section.project.workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            // Hide empty "No project" scratch container to keep the sidebar clean.
            return !isScratch || !section.threads.isEmpty
        }
    }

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
            HStack(spacing: AppSpacing.xs) {
                Spacer().frame(width: 68)
                if let onToggleSidebar {
                    sidebarIconButton("sidebar.left", help: "Hide Sidebar", action: onToggleSidebar)
                }
                Spacer(minLength: 0)
                sidebarIconButton(
                    "magnifyingglass",
                    isActive: showInlineFilter,
                    accessibilityLabel: "Filter Threads",
                    help: "Filter Threads / Quick Switcher (⌘P)"
                ) {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        showInlineFilter.toggle()
                        if showInlineFilter {
                            isInlineFilterFocused = true
                        } else {
                            isInlineFilterFocused = false
                            store.searchQuery = ""
                        }
                    }
                }
                sidebarIconButton("command", help: "Command Palette (⌘K)") {
                    store.showCommandPalette = true
                }
                sidebarIconButton("sparkles.rectangle.stack", help: "Multi-Model Broadcast (⌥⌘M)") {
                    store.showMultiModelSheet = true
                }
            }
            .padding(.horizontal, AppSpacing.md)
            .padding(.top, 11)
            .padding(.bottom, AppSpacing.sm)

            // 2. Primary action + clean navigation rail
            VStack(spacing: AppSpacing.sm) {
                NewThreadSidebarButton(
                    theme: theme,
                    shortcutHint: store.resolvedMenuBindingsById["file.newThread"]?.displayShortcut
                ) {
                    store.quickCreateThread()
                }

                VStack(spacing: AppSpacing.xxs) {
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
            }
            .padding(.horizontal, 10)
            .padding(.bottom, AppSpacing.sm)

            if showInlineFilter {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(theme.textTertiary)
                    TextField("Filter threads…", text: Binding(
                        get: { store.connectionGeneration == generation ? store.searchQuery : "" },
                        set: { if store.connectionGeneration == generation { store.searchQuery = $0 } }
                    ))
                    .textFieldStyle(.plain)
                    .font(AppTypography.callout)
                    .focused($isInlineFilterFocused)
                    .onExitCommand {
                        withAnimation(.easeInOut(duration: 0.14)) {
                            store.searchQuery = ""
                            showInlineFilter = false
                            isInlineFilterFocused = false
                        }
                    }
                    if !store.searchQuery.isEmpty {
                        Button {
                            store.searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(theme.textTertiary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear thread filter")
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                        .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
                )
                .padding(.horizontal, 10)
                .padding(.bottom, AppSpacing.sm)
            }

            Rectangle()
                .fill(theme.hairlineBorder)
                .frame(height: 0.75)
                .padding(.horizontal, AppSpacing.md)
                .padding(.bottom, AppSpacing.sm)

            // 3. Pinned + Projects Scroll Area
            ScrollView(.vertical, showsIndicators: false) {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if !pinnedThreads.isEmpty {
                        LazyVStack(alignment: .leading, spacing: AppSpacing.xxs) {
                            Text("Pinned")
                                .font(AppTypography.sectionLabel)
                                .foregroundStyle(theme.textTertiary)
                                .padding(.horizontal, AppSpacing.sm)
                                .padding(.bottom, AppSpacing.xxs)
                            ForEach(pinnedThreads, id: \.id) { thread in
                                threadRowButton(thread, generation: generation, indented: false)
                            }
                        }
                    }

                    LazyVStack(alignment: .leading, spacing: AppSpacing.xs) {
                        projectsHeaderRow

                        ForEach(visibleProjectSections) { section in
                            let project = section.project
                            let isCollapsed = collapsedProjectIds.contains(project.id)
                            let isScratch = project.title.lowercased() == "no project" || project.workspaceRoot.isEmpty
                            LazyVStack(alignment: .leading, spacing: AppSpacing.xxs) {
                                ProjectSectionHeaderRow(
                                    title: isScratch ? "Scratch" : project.title,
                                    threadCount: section.threads.count,
                                    isScratch: isScratch,
                                    isCollapsed: isCollapsed,
                                    theme: theme,
                                    onToggleCollapse: {
                                        withAnimation(.easeInOut(duration: 0.14)) {
                                            if isCollapsed {
                                                collapsedProjectIds.remove(project.id)
                                            } else {
                                                collapsedProjectIds.insert(project.id)
                                            }
                                        }
                                    },
                                    onQuickNewThread: {
                                        store.quickCreateThread(projectId: project.id)
                                    }
                                )
                                .contextMenu {
                                    Button("New Thread (Instant)") {
                                        store.quickCreateThread(projectId: project.id)
                                    }
                                    Button("New Worktree / Custom Thread…") {
                                        store.newThreadDefaultProjectId = project.id
                                        store.showNewThreadSheet = true
                                    }
                                    Divider()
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
                                        guard let snapshotSequence = store.sidebar.snapshotSequence else {
                                            store.errorBanner = "Waiting for live project snapshot before deleting."
                                            return
                                        }
                                        projectToDelete = DeleteProjectTarget(
                                            project: project,
                                            expectedThreadIds: store.sidebar.threads.filter { $0.projectId == project.id }.map(\.id),
                                            snapshotSequence: snapshotSequence,
                                            environmentId: store.activeProfile?.environmentId,
                                            connectionGeneration: store.connectionGeneration
                                        )
                                    }
                                    .disabled(store.sidebar.snapshotSequence == nil)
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

            if let release = AppUpdater.shared.availableRelease {
                Button {
                    AppUpdater.shared.showUpdateSheet = true
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.down.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.accent)
                        Text("Update \(release.displayVersion)")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(theme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(theme.accent.opacity(0.32), lineWidth: 0.7)
                    )
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 10)
                .padding(.bottom, 4)
            }

            // 4. Bottom Docked Profile / Server Utility Bar
            Rectangle()
                .fill(theme.hairlineBorder)
                .frame(height: 0.75)

            HStack(spacing: AppSpacing.xs) {
                EnvironmentProfileButton(
                    label: store.activeProfile?.label ?? "No Environment",
                    initials: serverInitials,
                    connectionState: store.connectionState,
                    connectionLabel: connectionLabel,
                    environmentKind: environmentKind,
                    theme: theme
                ) {
                    showEnvironmentPopover.toggle()
                }
                .help("Environment Status & Reconnect")
                .popover(isPresented: $showEnvironmentPopover, arrowEdge: .top) {
                    environmentPopover
                }

                Spacer(minLength: 2)

                Button {
                    if store.connectionGeneration == generation { store.openThreadArchive() }
                } label: {
                    Image(systemName: "archivebox")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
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
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(attentionCount > 0 ? theme.statusWarning : theme.textSecondary)
                        if attentionCount > 0 {
                            Circle()
                                .fill(theme.statusWarning)
                                .frame(width: 5.5, height: 5.5)
                                .offset(x: 2, y: -2)
                        }
                    }
                }
                .buttonStyle(QuietIconButtonStyle(isActive: attentionCount > 0, size: 26, cornerRadius: AppRadius.sm))
                .help("Approvals Inbox (⌘⇧A)")

                SettingsLink {
                    Image(systemName: "gearshape")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                .help("Settings (⌘,)")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
        }
        .background(theme.bgSidebar)
        .tint(theme.accent)
        .sheet(item: $projectToDelete) { wrapper in
            let proj = wrapper.project
            DeleteProjectSheet(project: proj, threadCount: wrapper.expectedThreadIds.count) { runCleanup in
                try await store.deleteProjectCompletely(
                    project: proj,
                    runStorageCleanup: runCleanup,
                    expectedThreadIds: wrapper.expectedThreadIds,
                    snapshotSequence: wrapper.snapshotSequence,
                    environmentId: wrapper.environmentId,
                    on: wrapper.connectionGeneration
                )
            }
        }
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
                case .project(_, let title, _, _, _, _): return "Delete project \"\(title)\"?"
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
                        case .project(let id, _, let expectedThreadIds, let snapshotSequence, let envId, let gen):
                            try await store.deleteProject(
                                projectId: id,
                                force: true,
                                expectedThreadIds: expectedThreadIds,
                                snapshotSequence: snapshotSequence,
                                environmentId: envId,
                                on: gen
                            )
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
                Text("This removes the project and its threads from zxcz Code (files on disk are not deleted).")
            } else {
                Text("This permanently deletes the thread and its conversation history.")
            }
        }
    }

    // MARK: - Subcomponents

    private var projectsHeaderRow: some View {
        let settledCount = store.settledActiveThreadCount
        let settledLabel = settledCount > 0 ? "Settled \(settledCount)" : "Settled"
        let settledForeground: Color = store.showSettledThreads ? theme.accent : theme.textTertiary
        return HStack(spacing: 6) {
            Text("Projects")
                .font(AppTypography.sectionLabel)
                .foregroundStyle(theme.textTertiary)
            Spacer()
            if settledCount > 0 || store.showSettledThreads {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        store.showSettledThreads.toggle()
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: store.showSettledThreads ? "checkmark.circle.fill" : "checkmark.circle")
                            .font(.system(size: 9.5))
                        Text(settledLabel)
                            .font(AppTypography.micro.monospacedDigit())
                    }
                    .foregroundStyle(settledForeground)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        store.showSettledThreads ? theme.accentSoft : Color.clear,
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .help(store.showSettledThreads ? "Hide settled threads" : "Show settled threads")
            }
            Button {
                store.showNewProjectSheet = true
            } label: {
                Image(systemName: "folder.badge.plus")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(theme.textSecondary)
            }
            .buttonStyle(QuietIconButtonStyle(size: 22, cornerRadius: AppRadius.sm))
            .disabled(store.activeProfile == nil)
            .help("Add Project")
        }
        .padding(.horizontal, AppSpacing.sm)
        .padding(.bottom, AppSpacing.xxs)
    }

    private func sidebarIconButton(
        _ systemImage: String,
        isActive: Bool = false,
        accessibilityLabel: String? = nil,
        help: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(isActive ? theme.accent : theme.textSecondary)
        }
        .buttonStyle(QuietIconButtonStyle(isActive: isActive, size: 24, cornerRadius: AppRadius.sm))
        .accessibilityLabel(accessibilityLabel ?? help)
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
                    .font(.system(size: 12.5, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(isActive ? theme.textPrimary : theme.textSecondary)
                    .frame(width: 16)
                Text(title)
                    .font(isActive ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                    .foregroundStyle(isActive ? theme.textPrimary : theme.textSecondary)
                Spacer(minLength: 4)
                if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .foregroundStyle(theme.attentionBadgeFg)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(theme.attentionBadgeBg, in: Capsule())
                } else if let trailingText, !trailingText.isEmpty {
                    Text(trailingText)
                        .font(AppTypography.micro.monospacedDigit())
                        .foregroundStyle(theme.textTertiary)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5.5)
            .interactiveRowBackground(isSelected: isActive, cornerRadius: AppRadius.md)
        }
        .buttonStyle(.plain)
    }

    private func threadRowButton(_ thread: FfiThreadRow, generation: UUID, indented: Bool) -> some View {
        let isSelected = !store.showGridMonitor && store.mainDestination == .chat && store.displayedSelectedThreadId == thread.id
        return Button {
            guard store.connectionGeneration == generation else { return }
            store.showGridMonitor = false
            store.selectSidebarThread(thread.id, onSelectSecondSession: onSelectSecondSession)
        } label: {
            ThreadSidebarRowView(
                thread: thread,
                isSelected: isSelected,
                isInSecondSession: store.secondaryThreadId == thread.id,
                activeModelLabel: isSelected ? store.liveTelemetry.activeDisplayModelLabel : nil,
                theme: theme
            )
            .padding(.leading, indented ? 18 : 9)
            .padding(.trailing, 8)
            .padding(.vertical, 5.5)
            .interactiveRowBackground(isSelected: isSelected, cornerRadius: AppRadius.md)
        }
        .buttonStyle(.plain)
        .onDrag {
            NSItemProvider(object: ThreadDragTransfer.encode(threadId: thread.id) as NSString)
        }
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
                          store.displayedSelectedThreadId != thread.id,
                          store.sidebar.threads.contains(where: { $0.id == thread.id && !$0.archived }) else { return }
                    store.selectSecondaryThread(thread.id)
                    if store.secondaryThreadId == thread.id { onSelectSecondSession() }
                }
                .disabled(store.selectedThreadId == thread.id || store.displayedSelectedThreadId == thread.id)
            }
            Button("Open in New Window") {
                openWindow(
                    id: "thread-window",
                    value: ThreadWindowRef(
                        threadId: thread.id,
                        title: thread.title,
                        environmentId: store.activeProfile?.environmentId
                    )
                )
            }
            Divider()
            Button("Rename…") {
                renameTarget = .thread(id: thread.id, title: thread.title)
            }
            Button(thread.isRegeneratingTitle ? "Summarizing Title…" : "Regenerate Title") {
                Task {
                    do {
                        try await store.regenerateThreadTitle(thread.id)
                    } catch {
                        store.errorBanner = error.localizedDescription
                    }
                }
            }
            .disabled(thread.isRegeneratingTitle || thread.visibleItemCount == 0)
            Button(thread.pinned ? "Unpin" : "Pin") {
                guard store.connectionGeneration == generation else { return }
                store.setThreadPinned(thread.id, pinned: !thread.pinned)
            }
            Button(thread.settled ? "Reopen" : "Settle") {
                guard store.connectionGeneration == generation else { return }
                store.setThreadSettled(thread.id, settled: !thread.settled)
            }
            Button("Mark as Unread") {
                Task {
                    do {
                        try await store.markThreadUnread(thread.id)
                    } catch {
                        store.errorBanner = error.localizedDescription
                    }
                }
            }
            if thread.snoozedUntil != nil {
                Button("Wake Up (Unsnooze)") {
                    Task {
                        do {
                            try await store.unsnoozeThread(thread.id)
                        } catch {
                            store.errorBanner = error.localizedDescription
                        }
                    }
                }
            } else {
                Menu("Snooze") {
                    Button("For 1 Hour") {
                        Task {
                            do {
                                try await store.snoozeThread(thread.id, until: Date().addingTimeInterval(3600))
                            } catch {
                                store.errorBanner = error.localizedDescription
                            }
                        }
                    }
                    Button("For 3 Hours") {
                        Task {
                            do {
                                try await store.snoozeThread(thread.id, until: Date().addingTimeInterval(3 * 3600))
                            } catch {
                                store.errorBanner = error.localizedDescription
                            }
                        }
                    }
                    Button("Until Tomorrow Morning") {
                        let cal = Calendar.current
                        let nextDay = cal.date(byAdding: .day, value: 1, to: Date()) ?? Date().addingTimeInterval(86400)
                        let morning = cal.date(bySettingHour: 9, minute: 0, second: 0, of: nextDay) ?? nextDay
                        Task {
                            do {
                                try await store.snoozeThread(thread.id, until: morning)
                            } catch {
                                store.errorBanner = error.localizedDescription
                            }
                        }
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

    private var environmentKind: SidebarEnvironmentKind {
        SidebarEnvironmentKind.classify(urlString: store.activeProfile?.url)
    }

    private var environmentPopover: some View {
        VStack(alignment: .leading, spacing: AppSpacing.md) {
            HStack(spacing: AppSpacing.sm) {
                ConnectionDotView(state: store.connectionState)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(store.activeProfile?.label ?? "Not Connected")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                        if store.activeProfile != nil {
                            EnvironmentKindBadge(kind: environmentKind, theme: theme)
                        }
                    }
                    if let url = store.activeProfile?.url {
                        Text(url)
                            .font(AppTypography.monoCaption)
                            .foregroundStyle(theme.textTertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer(minLength: 6)
                Text(connectionLabel)
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(theme.bgSubtle, in: Capsule())
            }

            if let detail = connectionDiagnosticDetail {
                Text(detail)
                    .font(AppTypography.monoCaption)
                    .foregroundStyle(theme.statusWarningText)
                    .lineLimit(4)
                    .textSelection(.enabled)
                    .padding(AppSpacing.sm)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        theme.statusWarning.opacity(0.10),
                        in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                            .strokeBorder(theme.statusWarning.opacity(0.24), lineWidth: 0.75)
                    )
            }

            HStack(spacing: 8) {
                Button {
                    store.reconnectNow()
                    showEnvironmentPopover = false
                } label: {
                    Label("Reconnect Now", systemImage: "arrow.clockwise")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(store.activeProfile == nil)

                if store.activeProfile != nil {
                    Button("Disconnect") {
                        store.disconnect()
                        showEnvironmentPopover = false
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            if store.profiles.count > 1 {
                Divider().opacity(0.5)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Switch Environment")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                    ForEach(store.profiles, id: \.environmentId) { profile in
                        let isCurrent = profile.environmentId == store.activeProfile?.environmentId
                        Button {
                            if !isCurrent {
                                store.connectProfile(profile)
                            }
                            showEnvironmentPopover = false
                        } label: {
                            HStack(spacing: 7) {
                                Image(systemName: isCurrent ? "checkmark.circle.fill" : "circle")
                                    .font(.system(size: 11))
                                    .foregroundStyle(isCurrent ? theme.doneGreen : .secondary)
                                Text(profile.label)
                                    .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                    .lineLimit(1)
                                Spacer()
                            }
                            .padding(.vertical, 3)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Divider().opacity(0.5)

            HStack(spacing: 10) {
                SettingsLink {
                    Label("Environments…", systemImage: "network")
                        .font(.system(size: 11.5))
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .simultaneousGesture(TapGesture().onEnded {
                    showEnvironmentPopover = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        NotificationCenter.default.post(
                            name: Notification.Name("zxcz.openSettingsSection"),
                            object: SettingsSection.serverEnvironments.rawValue
                        )
                    }
                })

                Spacer()

                Button {
                    showEnvironmentPopover = false
                    store.showPairingSheet = true
                } label: {
                    Label("Pair New…", systemImage: "plus")
                        .font(.system(size: 11.5))
                }
                .buttonStyle(.plain)
                .foregroundStyle(theme.accent)
            }
        }
        .padding(14)
        .frame(width: 290)
        .background(theme.bgApp)
    }

    private var connectionDiagnosticDetail: String? {
        switch store.connectionState {
        case .reconnecting(_, _, let reason) where !reason.isEmpty:
            return ClientStore.friendlyTransportSummary(reason)
        case .authRequired(let reason) where !reason.isEmpty:
            return reason
        case .cfAccessBlocked(let status):
            return "Cloudflare Access blocked WebSocket upgrade (HTTP \(status)). Check CF Access token or re-pair."
        default:
            return nil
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

private enum SidebarEnvironmentKind {
    case loopback
    case remote
    case none

    /// Classifies only the observable transport endpoint (exact loopback vs remote host)
    /// without assuming mDNS `.local` hosts or tunneled endpoints run on this Mac.
    static func classify(urlString: String?) -> SidebarEnvironmentKind {
        guard let urlString, !urlString.isEmpty,
              let rawHost = URL(string: urlString)?.host?.lowercased(),
              !rawHost.isEmpty else {
            return .none
        }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if host == "localhost" || host == "127.0.0.1" || host == "::1" {
            return .loopback
        }
        if host == "0.0.0.0" || host == "::" {
            return .none
        }
        return .remote
    }
}

private struct EnvironmentKindBadge: View {
    let kind: SidebarEnvironmentKind
    let theme: AppTheme

    var body: some View {
        switch kind {
        case .loopback:
            Text("Loopback")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(theme.statusSuccessText)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(theme.statusSuccess.opacity(theme.scheme == .dark ? 0.16 : 0.12), in: Capsule())
        case .remote:
            Text("Remote")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(theme.statusInfoText)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(theme.statusInfo.opacity(theme.scheme == .dark ? 0.16 : 0.12), in: Capsule())
        case .none:
            EmptyView()
        }
    }
}

private struct NewThreadSidebarButton: View {
    let theme: AppTheme
    var shortcutHint: String? = nil
    let action: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: "square.and.pencil")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(theme.textPrimary)
                Text("New thread")
                    .font(AppTypography.rowTitleActive)
                    .foregroundStyle(theme.textPrimary)
                Spacer(minLength: 4)
                if let shortcutHint, !shortcutHint.isEmpty {
                    Text(shortcutHint)
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6.5)
            .background(
                RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                    .fill(isHovered ? theme.selected : theme.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                    .strokeBorder(isHovered ? theme.strongBorder : theme.subtleBorder, lineWidth: 0.75)
            )
            .contentShape(RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
    }
}

private struct ProjectSectionHeaderRow: View {
    let title: String
    let threadCount: Int
    let isScratch: Bool
    let isCollapsed: Bool
    let theme: AppTheme
    let onToggleCollapse: () -> Void
    let onQuickNewThread: () -> Void
    @State private var isHovered = false

    var body: some View {
        HStack(spacing: 5) {
            Button(action: onToggleCollapse) {
                HStack(spacing: 5.5) {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(theme.textTertiary)
                        .frame(width: 9)
                    Image(systemName: isScratch ? "tray" : (isCollapsed ? "folder" : "folder.fill"))
                        .font(.system(size: 11))
                        .foregroundStyle(isScratch ? theme.textTertiary : theme.folderBlue.opacity(0.88))
                    Text(title)
                        .font(AppTypography.rowTitleActive)
                        .foregroundStyle(theme.textPrimary.opacity(0.92))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if threadCount > 0 {
                        Text("\(threadCount)")
                            .font(AppTypography.micro.monospacedDigit())
                            .foregroundStyle(theme.textSecondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button(action: onQuickNewThread) {
                Image(systemName: "plus")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(isHovered ? theme.textPrimary : theme.textSecondary)
            }
            .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
            .opacity(isHovered ? 1.0 : 0.75)
            .accessibilityLabel("New thread in \(title)")
            .help("New thread in \(title) (instant)")
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 4.5)
        .background(
            RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                .fill(isHovered ? theme.hover : Color.clear)
        )
        .onHover { isHovered = $0 }
    }
}

private struct EnvironmentProfileButton: View {
    let label: String
    let initials: String
    let connectionState: FfiConnectionState
    let connectionLabel: String
    let environmentKind: SidebarEnvironmentKind
    let theme: AppTheme
    let action: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                ZStack {
                    RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                        .fill(theme.bgSubtle)
                        .frame(width: 24, height: 24)
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                    Text(initials)
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                }
                VStack(alignment: .leading, spacing: 1.5) {
                    HStack(spacing: 4) {
                        Text(verbatim: label)
                            .font(AppTypography.calloutMedium)
                            .foregroundStyle(theme.textPrimary.opacity(0.92))
                            .lineLimit(1)
                        EnvironmentKindBadge(kind: environmentKind, theme: theme)
                    }
                    HStack(spacing: 4) {
                        ConnectionDotView(state: connectionState)
                        Text(connectionLabel)
                            .font(AppTypography.micro)
                            .foregroundStyle(theme.textTertiary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 5)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                    .fill(isHovered ? theme.hover : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
    }
}

private struct ThreadSidebarRowView: View {
    let thread: FfiThreadRow
    let isSelected: Bool
    let isInSecondSession: Bool
    let activeModelLabel: String?
    let theme: AppTheme

    private var relativeTime: String? {
        guard let raw = thread.updatedAt, !raw.isEmpty else { return nil }
        return Self.formatRelativeTime(raw)
    }

    private var hasUnconfirmedRemoteStop: Bool {
        thread.remoteStopStatus?.state == "remote_state_unknown"
    }

    private var hasMetadataRow: Bool {
        thread.isLiveRun
            || thread.pendingRequestId != nil
            || hasUnconfirmedRemoteStop
            || (thread.branch?.isEmpty == false)
            || (activeModelLabel?.isEmpty == false)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 7.5) {
            leadingBadge
                .frame(width: 14, height: 14)
                .padding(.top, 1.5)

            VStack(alignment: .leading, spacing: 2.5) {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(thread.title)
                        .font((isSelected || thread.isUnread || thread.isLiveRun) ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                        .foregroundStyle(
                            isSelected
                                ? theme.textPrimary
                                : (thread.isUnread || thread.isLiveRun
                                    ? theme.textPrimary.opacity(0.94)
                                    : theme.textSecondary)
                        )
                        .lineLimit(1)

                    if thread.isRegeneratingTitle {
                        Image(systemName: "sparkles")
                            .font(.system(size: 9))
                            .foregroundStyle(theme.accent.opacity(0.85))
                            .help("Summarizing title…")
                    }

                    Spacer(minLength: 4)

                    if isInSecondSession {
                        Image(systemName: "rectangle.split.2x1")
                            .font(.system(size: 9.5))
                            .foregroundStyle(theme.textTertiary)
                    }

                    if let rel = relativeTime {
                        Text(rel)
                            .font(AppTypography.micro.monospacedDigit())
                            .foregroundStyle(thread.isLiveRun ? theme.statusRunningText : theme.textTertiary)
                            .fixedSize()
                    }
                }

                if hasMetadataRow {
                    HStack(spacing: 5) {
                        if hasUnconfirmedRemoteStop {
                            Text("Stop unconfirmed")
                                .font(AppTypography.microSemibold)
                                .foregroundStyle(theme.statusDangerText)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 0.5)
                                .background(
                                    theme.statusDanger.opacity(theme.scheme == .dark ? 0.18 : 0.12),
                                    in: Capsule()
                                )
                        } else if thread.pendingRequestId != nil {
                            let isInput = ["user_input", "user-input", "question"].contains(thread.pendingRequestKind ?? "")
                            Text(isInput ? "Input" : "Approval")
                                .font(AppTypography.microSemibold)
                                .foregroundStyle(theme.statusWarningText)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 0.5)
                                .background(
                                    theme.statusWarning.opacity(theme.scheme == .dark ? 0.18 : 0.14),
                                    in: Capsule()
                                )
                        } else if thread.isLiveRun {
                            Text("Running")
                                .font(AppTypography.microSemibold)
                                .foregroundStyle(theme.statusRunningText)
                        }

                        if let branch = thread.branch, !branch.isEmpty {
                            HStack(spacing: 2) {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 8.5))
                                Text(branch)
                                    .font(AppTypography.monoCaption)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(theme.textTertiary)
                        }

                        if let model = activeModelLabel, !model.isEmpty {
                            Text("· \(Self.shortModelName(model))")
                                .font(AppTypography.micro)
                                .foregroundStyle(isSelected ? theme.textSecondary : theme.textTertiary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var leadingBadge: some View {
        if hasUnconfirmedRemoteStop {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10))
                .foregroundStyle(theme.statusDanger)
        } else if thread.isLiveRun {
            LiveRunningPulseDot(color: theme.statusRunning)
        } else if thread.pendingRequestId != nil {
            LiveRunningPulseDot(color: theme.statusWarning)
        } else if thread.snoozedUntil != nil {
            Image(systemName: "moon.zzz.fill")
                .font(.system(size: 9.5))
                .foregroundStyle(theme.textTertiary)
        } else if thread.isUnread {
            Circle()
                .fill(theme.statusInfo)
                .frame(width: 6, height: 6)
        } else {
            Circle()
                .fill(isSelected ? theme.accent.opacity(0.9) : theme.textQuaternary.opacity(0.65))
                .frame(width: isSelected ? 5.5 : 4.5, height: isSelected ? 5.5 : 4.5)
        }
    }

    private static func shortModelName(_ raw: String) -> String {
        let base = raw.split(separator: "/").last.map(String.init) ?? raw
        return base.replacingOccurrences(of: "-orchestrator", with: "")
    }

    private static func formatRelativeTime(_ raw: String) -> String? {
        SystemTimeFormatter.formatSidebarTime(raw)
    }
}

/// Static halo dot indicator for running / pending-attention threads (avoids GPU repaints).
private struct LiveRunningPulseDot: View {
    let color: Color

    var body: some View {
        ZStack {
            Circle()
                .fill(color.opacity(0.20))
                .frame(width: 11, height: 11)
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
        }
    }
}

struct ConnectionDotView: View {
    @Environment(\.colorScheme) private var colorScheme
    let state: FfiConnectionState

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 6, height: 6)
    }

    private var color: Color {
        let theme = AppTheme(scheme: colorScheme)
        switch state {
        case .live: return theme.statusSuccess
        case .connecting, .handshaking, .reconnecting: return theme.statusWarning
        case .cfAccessBlocked, .authRequired: return theme.statusDanger
        case .disconnected: return theme.textQuaternary
        }
    }
}
