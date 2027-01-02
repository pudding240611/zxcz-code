import AppKit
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
    @State private var loadedCollapsedEnvId: String? = nil
    @State private var expandedLimitsByProjectId: [String: Int] = [:]
    @State private var showInlineFilter: Bool = false
    @State private var showEnvironmentPopover: Bool = false
    @State private var showCommandJumpHints: Bool = false
    @State private var commandHintMonitor = SidebarCommandHintMonitor()
    @FocusState private var isFilterFieldFocused: Bool

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var prefs: MacPreferences { MacPreferences.shared }

    private var visibleProjectSections: [SidebarProjectSection<FfiProjectRow, FfiThreadRow>] {
        store.sidebarSections.filter { section in
            let isScratch = section.project.title.lowercased() == "no project"
                || section.project.workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            return !isScratch || !section.threads.isEmpty
        }
    }

    private var activeProjectSections: [SidebarProjectSection<FfiProjectRow, FfiThreadRow>] {
        visibleProjectSections.filter { !$0.threads.isEmpty }
    }

    private var emptyProjectSections: [SidebarProjectSection<FfiProjectRow, FfiThreadRow>] {
        visibleProjectSections.filter { $0.threads.isEmpty }
    }

    private var displayedProjectSections: [SidebarProjectSection<FfiProjectRow, FfiThreadRow>] {
        if isSearchOrFilterActive || prefs.showEmptyProjects || activeProjectSections.isEmpty {
            return visibleProjectSections
        }
        return activeProjectSections
    }

    private var pinnedThreads: [FfiThreadRow] {
        store.sidebarSections.flatMap(\.threads).filter(\.pinned)
    }

    private var urgentAttentionThreads: [FfiThreadRow] {
        let candidates = store.sidebar.threads
            .filter { !$0.archived }
            .map { thread in
                AttentionTriageQueue.Candidate(
                    threadId: thread.id,
                    hasDanger: thread.remoteStopStatus?.state == "remote_state_unknown",
                    hasPendingRequest: thread.pendingRequestId != nil,
                    updatedAt: thread.updatedAt ?? ""
                )
            }
        let rankedIds = AttentionTriageQueue.rankedThreadIds(from: candidates)
        return rankedIds.compactMap { store.threadsById[$0] }
    }

    private var commandShortcutIndexByThreadId: [String: Int] {
        let pinnedIds = pinnedThreads.map(\.id)
        let sectionIds = store.sidebarSections.flatMap(\.threads).map(\.id)
        let ordered = ThreadSidebarNavigation.orderedThreadIds(pinnedIds: pinnedIds, sectionThreadIds: sectionIds)
        var map: [String: Int] = [:]
        for (idx, tid) in ordered.prefix(9).enumerated() {
            map[tid] = idx + 1
        }
        return map
    }

    private var attentionCount: Int {
        Int(store.sidebar.hud.pendingApprovalCount) + Int(store.sidebar.hud.pendingInputCount)
    }

    private var isSearchOrFilterActive: Bool {
        !store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || store.sidebarFilter != .all
    }

    private var showActivityFilterStrip: Bool {
        store.sidebarFilter != .all
            || !store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || showInlineFilter
    }

    private var activeSecondaryDestinationTitle: String? {
        if store.showGridMonitor { return "Overview" }
        switch store.mainDestination {
        case .chat: return nil
        case .usage: return "Usage"
        case .pullRequests: return "PRs"
        case .issues: return "Issues"
        case .workflows: return "Workflows"
        case .scheduledTasks: return "Routines"
        }
    }

    private var collapsibleProjectIds: [String] {
        visibleProjectSections
            .filter { !$0.threads.isEmpty }
            .map(\.project.id)
    }

    private var areAllProjectsCollapsed: Bool {
        let ids = collapsibleProjectIds
        guard !ids.isEmpty else { return false }
        return ids.allSatisfy { collapsedProjectIds.contains($0) }
    }

    private var alwaysVisibleThreadIds: Set<String> {
        var ids: Set<String> = []
        if let selected = store.displayedSelectedThreadId { ids.insert(selected) }
        if let secondary = store.secondaryThreadId { ids.insert(secondary) }
        return ids
    }

    var body: some View {
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            // 1. Continuous 38pt VS Code Modern top header aligned with right workbench titlebar
            HStack(spacing: 5) {
                Spacer().frame(width: 68)
                if let onToggleSidebar {
                    sidebarIconButton("sidebar.left", help: "Hide Sidebar (⌘B)", action: onToggleSidebar)
                }
                Spacer(minLength: 0)
                Button {
                    store.showCommandPalette = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 10, weight: .medium))
                        Text("⌘K")
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                    }
                    .foregroundStyle(theme.textSecondary)
                    .padding(.horizontal, 6)
                    .frame(height: 22)
                    .background(theme.canvas, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Command Palette and Search")
                .help("Command Palette & Search (⌘K)")

                Button {
                    store.quickCreateThread()
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(theme.textPrimary)
                        .frame(width: 22, height: 22)
                        .background(theme.canvas, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(theme.hairlineBorder, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New Agent Thread")
                .help("New Agent Thread (⌘N)")
                .contextMenu {
                    Button("New Thread (Instant)") { store.quickCreateThread() }
                    Button("New Worktree / Custom Thread…") { store.showNewThreadSheet = true }
                    Button("Multi-Model Broadcast…") { store.showMultiModelSheet = true }
                    Divider()
                    Button("Filter Threads…") { toggleInlineFilter() }
                    Button("New Project…") { store.showNewProjectSheet = true }
                        .disabled(store.activeProfile == nil)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 38)

            Rectangle()
                .fill(theme.hairlineBorder)
                .frame(height: 0.75)

            // 2. Top-surfaced NEEDS APPROVAL strip (only shown when attention is needed)
            if !urgentAttentionThreads.isEmpty {
                needsYouTray(generation: generation)
                    .padding(.horizontal, 8)
                    .padding(.top, 8)
                    .padding(.bottom, 2)
            }

            if showInlineFilter || !store.searchQuery.isEmpty {
                inlineFilterBar(generation: generation)
                    .padding(.top, 8)
            }

            // 3. Pinned + Projects Scroll Area (starts immediately at top of sidebar!)
            ScrollView(.vertical, showsIndicators: false) {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if !pinnedThreads.isEmpty {
                        LazyVStack(alignment: .leading, spacing: AppSpacing.xxs) {
                            Text("PINNED")
                                .font(.system(size: 10.5, weight: .semibold))
                                .tracking(0.6)
                                .foregroundStyle(theme.textTertiary)
                                .padding(.horizontal, 8)
                                .padding(.bottom, 2)
                            ForEach(pinnedThreads, id: \.id) { thread in
                                threadRow(thread, generation: generation, indented: false)
                            }
                        }
                    }

                    LazyVStack(alignment: .leading, spacing: 4) {
                        projectsHeaderRow

                        if showActivityFilterStrip {
                            activityFilterStrip
                        }

                        if displayedProjectSections.isEmpty && isSearchOrFilterActive {
                            emptyFilterNotice
                        } else {
                            ForEach(displayedProjectSections) { section in
                                projectSectionView(section, generation: generation)
                            }
                            if !isSearchOrFilterActive && !emptyProjectSections.isEmpty && !activeProjectSections.isEmpty {
                                Button {
                                    withAnimation(.easeInOut(duration: 0.14)) {
                                        prefs.showEmptyProjects.toggle()
                                    }
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: prefs.showEmptyProjects ? "chevron.down" : "chevron.right")
                                            .font(.system(size: 8.5, weight: .semibold))
                                        Text(
                                            prefs.showEmptyProjects
                                                ? "Hide \(emptyProjectSections.count) empty \(emptyProjectSections.count == 1 ? "project" : "projects")"
                                                : "\(emptyProjectSections.count) empty \(emptyProjectSections.count == 1 ? "project" : "projects")"
                                        )
                                        .font(.system(size: 11))
                                        Spacer()
                                    }
                                    .foregroundStyle(theme.textTertiary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .help(prefs.showEmptyProjects ? "Hide projects with no active threads" : "Show projects with no active threads")
                            }
                        }
                    }
                }
                .padding(.horizontal, 8)
                .padding(.top, 8)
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

            // 4. Minimal VS Code Modern Footer — secondary workspace views tucked inside one quiet menu
            Rectangle()
                .fill(theme.hairlineBorder)
                .frame(height: 0.75)

            HStack(spacing: 4) {
                Menu {
                    if store.showGridMonitor || store.mainDestination != .chat {
                        Button {
                            store.showGridMonitor = false
                            store.mainDestination = .chat
                        } label: {
                            Label("Back to Chat", systemImage: "bubble.left.and.bubble.right")
                        }
                        Divider()
                    }

                    Button {
                        store.showGridMonitor.toggle()
                    } label: {
                        Label(
                            store.showGridMonitor ? "Exit Multi-Pane Overview" : "Multi-Pane Overview",
                            systemImage: "square.grid.2x2"
                        )
                    }

                    Button {
                        store.showApprovalsInbox = true
                    } label: {
                        let inboxTitle = attentionCount > 0 ? "Approvals Inbox (\(attentionCount))" : "Approvals Inbox"
                        Label(inboxTitle, systemImage: "tray")
                    }

                    Divider()

                    workspaceMenuButton("Pull Requests", icon: "arrow.triangle.pull", destination: .pullRequests)
                    workspaceMenuButton("Issues", icon: "exclamationmark.circle", destination: .issues)
                    workspaceMenuButton("Workflows", icon: "flowchart", destination: .workflows)
                    workspaceMenuButton("Routines", icon: "clock", destination: .scheduledTasks)
                    workspaceMenuButton(
                        compactQuotaHint.map { "Usage & Quotas (\($0))" } ?? "Usage & Quotas",
                        icon: "chart.pie",
                        destination: .usage
                    )

                    Divider()

                    Button {
                        if store.connectionGeneration == generation { store.openThreadArchive() }
                    } label: {
                        Label("Archived Threads", systemImage: "archivebox")
                    }
                    .disabled(store.activeProfile == nil)

                    if store.settledActiveThreadCount > 0 || store.showSettledThreads {
                        Button {
                            withAnimation(.easeInOut(duration: 0.14)) {
                                store.showSettledThreads.toggle()
                            }
                        } label: {
                            let label = store.showSettledThreads
                                ? "Hide Settled Threads"
                                : "Show Settled Threads (\(store.settledActiveThreadCount))"
                            Label(label, systemImage: store.showSettledThreads ? "checkmark.circle.fill" : "checkmark.circle")
                        }
                    }

                    if !emptyProjectSections.isEmpty {
                        Button {
                            withAnimation(.easeInOut(duration: 0.14)) {
                                prefs.showEmptyProjects.toggle()
                            }
                        } label: {
                            let label = prefs.showEmptyProjects
                                ? "Hide Empty Projects"
                                : "Show Empty Projects (\(emptyProjectSections.count))"
                            Label(label, systemImage: prefs.showEmptyProjects ? "folder.fill" : "folder")
                        }
                    }

                    Button {
                        toggleInlineFilter()
                    } label: {
                        Label(showInlineFilter ? "Hide Thread Filter" : "Filter Threads…", systemImage: "line.3.horizontal.decrease")
                    }

                    Button {
                        store.showMultiModelSheet = true
                    } label: {
                        Label("Multi-Model Broadcast…", systemImage: "sparkles.rectangle.stack")
                    }
                    .disabled(store.activeProfile == nil)
                } label: {
                    HStack(spacing: 5) {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: "square.grid.2x2")
                                .font(.system(size: 11, weight: .medium))
                            if attentionCount > 0 {
                                Circle()
                                    .fill(theme.statusWarning)
                                    .frame(width: 5, height: 5)
                                    .offset(x: 2.5, y: -2)
                            }
                        }
                        Text(activeSecondaryDestinationTitle ?? "Workspace")
                            .font(.system(size: 11.5, weight: activeSecondaryDestinationTitle != nil ? .medium : .regular))
                            .lineLimit(1)
                    }
                    .foregroundStyle(activeSecondaryDestinationTitle != nil ? theme.accentText : theme.textSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
                    .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("Workspace views, approvals, usage, and archives")

                Spacer(minLength: 4)

                SettingsLink {
                    HStack(spacing: 4) {
                        Image(systemName: "gearshape")
                            .font(.system(size: 11.5, weight: .medium))
                        Text("Settings")
                            .font(.system(size: 11.5))
                    }
                    .foregroundStyle(theme.textSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
                    .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .buttonStyle(.plain)
                .help("Settings (⌘,)")
            }
            .padding(.horizontal, 8)
            .frame(height: 32)
            .sheet(item: Binding(
                get: { store.connectionGeneration == generation ? store.threadArchive : nil },
                set: { if store.connectionGeneration == generation { store.threadArchive = $0 } }
            )) { browser in
                ArchivedThreadsSheet(browser: browser)
            }
        }
        .background(theme.bgSidebar)
        .tint(theme.accent)
        .onAppear {
            syncCollapsedProjectsFromPreferences(force: true)
            commandHintMonitor.start { active in
                if showCommandJumpHints != active {
                    withAnimation(.easeOut(duration: 0.12)) {
                        showCommandJumpHints = active
                    }
                }
            }
        }
        .onDisappear {
            commandHintMonitor.stop()
            showCommandJumpHints = false
        }
        .onChange(of: store.activeProfile?.environmentId) { _, _ in
            expandedLimitsByProjectId.removeAll()
            syncCollapsedProjectsFromPreferences(force: true)
        }
        .onChange(of: store.displayedSelectedThreadId) { _, newThreadId in
            guard let newThreadId,
                  let projectId = store.threadsById[newThreadId]?.projectId,
                  collapsedProjectIds.contains(projectId) else { return }
            var next = collapsedProjectIds
            next.remove(projectId)
            setCollapsedProjects(next)
        }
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

    private func toggleInlineFilter() {
        withAnimation(.easeInOut(duration: 0.14)) {
            if showInlineFilter {
                showInlineFilter = false
                store.searchQuery = ""
                isFilterFieldFocused = false
            } else {
                showInlineFilter = true
                DispatchQueue.main.async {
                    isFilterFieldFocused = true
                }
            }
        }
    }

    private func inlineFilterBar(generation: UUID) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(isFilterFieldFocused ? theme.accent : theme.textTertiary)
            TextField("Filter projects, threads, branches…", text: Binding(
                get: { store.connectionGeneration == generation ? store.searchQuery : "" },
                set: { if store.connectionGeneration == generation { store.searchQuery = $0 } }
            ))
            .textFieldStyle(.plain)
            .font(AppTypography.callout)
            .focused($isFilterFieldFocused)
            .onKeyPress(.escape) {
                withAnimation(.easeInOut(duration: 0.14)) {
                    store.searchQuery = ""
                    showInlineFilter = false
                    isFilterFieldFocused = false
                }
                return .handled
            }
            if !store.searchQuery.isEmpty {
                Button {
                    store.searchQuery = ""
                    isFilterFieldFocused = true
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.textTertiary)
                }
                .buttonStyle(.plain)
                .help("Clear search")
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                .strokeBorder(isFilterFieldFocused ? theme.accentBorder : theme.subtleBorder, lineWidth: 0.75)
        )
        .padding(.horizontal, 10)
        .padding(.bottom, AppSpacing.sm)
    }

    private var activityFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                filterPill(
                    filter: .all,
                    label: "All",
                    count: nil,
                    dotColor: nil
                )
                if store.liveActiveThreadCount > 0 || store.sidebarFilter == .active {
                    filterPill(
                        filter: .active,
                        label: "Active",
                        count: store.liveActiveThreadCount,
                        dotColor: theme.statusRunning
                    )
                }
                if store.attentionActiveThreadCount > 0 || store.sidebarFilter == .attention {
                    filterPill(
                        filter: .attention,
                        label: "Attention",
                        count: store.attentionActiveThreadCount,
                        dotColor: theme.statusWarning
                    )
                }
                if store.unreadActiveThreadCount > 0 || store.sidebarFilter == .unread {
                    filterPill(
                        filter: .unread,
                        label: "Unread",
                        count: store.unreadActiveThreadCount,
                        dotColor: theme.statusInfo
                    )
                }
            }
            .padding(.horizontal, AppSpacing.xs)
        }
        .padding(.bottom, 2)
    }

    private func filterPill(
        filter: SidebarThreadFilter,
        label: String,
        count: Int?,
        dotColor: Color?
    ) -> some View {
        let isSelected = store.sidebarFilter == filter
        return Button {
            withAnimation(.easeInOut(duration: 0.14)) {
                store.sidebarFilter = (isSelected && filter != .all) ? .all : filter
            }
        } label: {
            HStack(spacing: 4) {
                if let dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 5.5, height: 5.5)
                }
                Text(label)
                    .font(.system(size: 10.5, weight: isSelected ? .semibold : .medium))
                    .lineLimit(1)
                if let count, count > 0 {
                    Text("\(count)")
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .foregroundStyle(isSelected ? theme.textPrimary : theme.textTertiary)
                }
            }
            .foregroundStyle(isSelected ? theme.textPrimary : theme.textSecondary)
            .padding(.horizontal, 7.5)
            .padding(.vertical, 3)
            .background(
                isSelected ? theme.selected : theme.surface.opacity(0.75),
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .strokeBorder(isSelected ? theme.selectedBorder : theme.hairlineBorder, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .fixedSize()
    }

    private var emptyFilterNotice: some View {
        VStack(spacing: 6) {
            Text("No matching threads")
                .font(AppTypography.calloutMedium)
                .foregroundStyle(theme.textSecondary)
            Button("Clear filter") {
                withAnimation(.easeInOut(duration: 0.14)) {
                    store.searchQuery = ""
                    store.sidebarFilter = .all
                    showInlineFilter = false
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 18)
    }

    @ViewBuilder
    private func projectSectionView(
        _ section: SidebarProjectSection<FfiProjectRow, FfiThreadRow>,
        generation: UUID
    ) -> some View {
        let project = section.project
        let hasThreads = !section.threads.isEmpty
        let userCollapsed = collapsedProjectIds.contains(project.id)
        let isCollapsed = !isSearchOrFilterActive && userCollapsed
        let isScratch = project.title.lowercased() == "no project" || project.workspaceRoot.isEmpty
        let statusSummary = SidebarProjectStatusSummary.summarize(
            threads: section.threads,
            isRunning: \.isLiveRun,
            hasPendingAttention: { $0.pendingRequestId != nil },
            hasUnconfirmedStop: { $0.remoteStopStatus?.state == "remote_state_unknown" },
            isUnread: \.isUnread
        )

        LazyVStack(alignment: .leading, spacing: AppSpacing.xxs) {
            ProjectSectionHeaderRow(
                title: isScratch ? "Scratch" : project.title,
                threadCount: section.threads.count,
                isScratch: isScratch,
                isCollapsed: isCollapsed,
                statusSummary: statusSummary,
                theme: theme,
                onToggleCollapse: {
                    guard hasThreads else { return }
                    withAnimation(.easeInOut(duration: 0.14)) {
                        toggleProjectCollapsed(project.id)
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
                if hasThreads {
                    Divider()
                    Button(userCollapsed ? "Expand Project" : "Collapse Project") {
                        withAnimation(.easeInOut(duration: 0.14)) {
                            toggleProjectCollapsed(project.id)
                        }
                    }
                    Button("Collapse Other Projects") {
                        withAnimation(.easeInOut(duration: 0.14)) {
                            let others = Set(collapsibleProjectIds.filter { $0 != project.id })
                            setCollapsedProjects(others)
                        }
                    }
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

            if !isCollapsed && hasThreads {
                let slice = SidebarProjectVisibility.slice(
                    threads: section.threads,
                    customLimit: expandedLimitsByProjectId[project.id],
                    isFiltering: isSearchOrFilterActive,
                    threadId: \.id,
                    alwaysVisibleIds: alwaysVisibleThreadIds,
                    isAlwaysSurfaced: { thread in
                        thread.isLiveRun
                            || thread.pendingRequestId != nil
                            || thread.remoteStopStatus?.state == "remote_state_unknown"
                    }
                )
                ForEach(slice.visible, id: \.id) { thread in
                    threadRow(thread, generation: generation, indented: true)
                }

                if slice.hiddenCount > 0 || slice.isExpandedBeyondDefault {
                    projectPaginationRow(
                        projectId: project.id,
                        totalCount: section.threads.count,
                        hiddenCount: slice.hiddenCount,
                        isExpandedBeyondDefault: slice.isExpandedBeyondDefault
                    )
                }
            }
        }
    }

    private func projectPaginationRow(
        projectId: String,
        totalCount: Int,
        hiddenCount: Int,
        isExpandedBeyondDefault: Bool
    ) -> some View {
        HStack(spacing: 6) {
            if hiddenCount > 0 {
                let step = min(hiddenCount, SidebarProjectVisibility.pageIncrement)
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        expandedLimitsByProjectId[projectId] = SidebarProjectVisibility.nextLimit(
                            currentLimit: expandedLimitsByProjectId[projectId],
                            totalCount: totalCount,
                            isFiltering: isSearchOrFilterActive
                        )
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 9, weight: .semibold))
                        Text(hiddenCount <= SidebarProjectVisibility.pageIncrement
                            ? "Show \(hiddenCount) more"
                            : "Show \(step) more (\(hiddenCount) hidden)")
                            .font(AppTypography.micro)
                            .lineLimit(1)
                    }
                    .foregroundStyle(theme.textTertiary)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            Spacer(minLength: 4)

            if hiddenCount > SidebarProjectVisibility.pageIncrement {
                Button("All") {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        expandedLimitsByProjectId[projectId] = totalCount
                    }
                }
                .buttonStyle(.plain)
                .font(AppTypography.micro)
                .foregroundStyle(theme.textSecondary)
                .help("Show all \(totalCount) threads in this project")
            }

            if isExpandedBeyondDefault {
                Button("Less") {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        _ = expandedLimitsByProjectId.removeValue(forKey: projectId)
                    }
                }
                .buttonStyle(.plain)
                .font(AppTypography.micro)
                .foregroundStyle(theme.textTertiary)
                .help("Collapse back to recent \(SidebarProjectVisibility.defaultVisibleLimit)")
            }
        }
        .padding(.leading, 22)
        .padding(.trailing, 8)
        .padding(.vertical, 2)
    }

    private func syncCollapsedProjectsFromPreferences(force: Bool) {
        let envId = store.activeProfile?.environmentId ?? "default"
        if force || loadedCollapsedEnvId != envId {
            loadedCollapsedEnvId = envId
            collapsedProjectIds = MacPreferences.shared.collapsedProjectIds(for: envId)
        }
    }

    private func setCollapsedProjects(_ next: Set<String>) {
        collapsedProjectIds = next
        MacPreferences.shared.setCollapsedProjectIds(next, for: store.activeProfile?.environmentId)
    }

    private func toggleProjectCollapsed(_ projectId: String) {
        var next = collapsedProjectIds
        if next.contains(projectId) {
            next.remove(projectId)
        } else {
            next.insert(projectId)
        }
        setCollapsedProjects(next)
    }

    private var projectsHeaderRow: some View {
        let settledCount = store.settledActiveThreadCount
        let settledLabel = settledCount > 0 ? "Settled \(settledCount)" : "Settled"
        return HStack(spacing: 4) {
            Text("PROJECTS")
                .font(.system(size: 10.5, weight: .semibold))
                .tracking(0.6)
                .foregroundStyle(theme.textTertiary)
            Spacer()
            if store.showSettledThreads {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        store.showSettledThreads = false
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 9.5))
                        Text(settledLabel)
                            .font(AppTypography.micro.monospacedDigit())
                    }
                    .foregroundStyle(theme.accentText)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(theme.accentSoft, in: Capsule())
                }
                .buttonStyle(.plain)
                .help("Hide settled threads")
            }
            if collapsibleProjectIds.count >= 2 && !isSearchOrFilterActive {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        if areAllProjectsCollapsed {
                            setCollapsedProjects([])
                        } else {
                            setCollapsedProjects(Set(collapsibleProjectIds))
                        }
                    }
                } label: {
                    Image(systemName: areAllProjectsCollapsed ? "rectangle.expand.vertical" : "rectangle.compress.vertical")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(theme.textTertiary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                .help(areAllProjectsCollapsed ? "Expand All Projects" : "Collapse All Projects")
            }
            Button {
                store.showNewProjectSheet = true
            } label: {
                Image(systemName: "folder.badge.plus")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(theme.textTertiary)
            }
            .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
            .disabled(store.activeProfile == nil)
            .help("Add Project (⌥⌘N)")
        }
        .padding(.horizontal, AppSpacing.sm)
        .padding(.bottom, AppSpacing.xxs)
    }

    @ViewBuilder
    private func workspaceMenuButton(_ title: String, icon: String, destination: MainDestination) -> some View {
        let isActive = !store.showGridMonitor && store.mainDestination == destination
        Button {
            if isActive {
                store.mainDestination = .chat
            } else {
                store.showGridMonitor = false
                store.mainDestination = destination
            }
        } label: {
            Label(isActive ? "\(title) ✓" : title, systemImage: icon)
        }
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
        runningCount: Int = 0,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(isActive ? theme.textPrimary : theme.textSecondary)
                    .frame(width: 16)
                Text(title)
                    .font(isActive ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                    .foregroundStyle(isActive ? theme.textPrimary : theme.textSecondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                        .foregroundStyle(theme.attentionBadgeFg)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(theme.attentionBadgeBg, in: Capsule())
                        .fixedSize()
                } else if runningCount > 0 {
                    HStack(spacing: 3.5) {
                        Circle()
                            .fill(theme.statusRunning)
                            .frame(width: 5.5, height: 5.5)
                        Text("\(runningCount)")
                            .font(AppTypography.micro.monospacedDigit())
                            .foregroundStyle(theme.statusRunningText)
                    }
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 1.5)
                    .background(theme.statusRunning.opacity(theme.scheme == .dark ? 0.14 : 0.11), in: Capsule())
                    .fixedSize()
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5.5)
            .interactiveRowBackground(isSelected: isActive, cornerRadius: AppRadius.md)
        }
        .buttonStyle(.plain)
        .help("Multi-Pane Grid Monitor (⌥⌘G)")
    }

    @ViewBuilder
    private func needsYouTray(generation: UUID) -> some View {
        let urgent = urgentAttentionThreads
        let topThree = Array(urgent.prefix(3))
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                Image(systemName: "bell.badge.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(theme.statusWarning)
                Text("Needs You")
                    .font(AppTypography.sectionLabel)
                    .foregroundStyle(theme.statusWarningText)
                Text("\(urgent.count)")
                    .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(theme.attentionBadgeFg)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(theme.attentionBadgeBg, in: Capsule())
                Spacer(minLength: 4)
                Text("⌃⇥")
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textTertiary)
                    .padding(.horizontal, 4.5)
                    .padding(.vertical, 1)
                    .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            }

            ForEach(topThree, id: \.id) { thread in
                let isDanger = thread.remoteStopStatus?.state == "remote_state_unknown"
                let isInput = ["user_input", "user-input", "question"].contains(thread.pendingRequestKind ?? "")
                let isSelected = !store.showGridMonitor && store.mainDestination == .chat && store.displayedSelectedThreadId == thread.id
                Button {
                    guard store.connectionGeneration == generation else { return }
                    store.showGridMonitor = false
                    store.selectSidebarThread(thread.id, onSelectSecondSession: onSelectSecondSession)
                } label: {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(isDanger ? theme.statusDanger : theme.statusWarning)
                            .frame(width: 6, height: 6)
                        Text(thread.title)
                            .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        Text(isDanger ? "Stop?" : (isInput ? "Input" : "Approve"))
                            .font(AppTypography.microSemibold)
                            .foregroundStyle(isDanger ? theme.statusDangerText : theme.statusWarningText)
                            .fixedSize()
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 4)
                    .background(
                        isSelected ? theme.selected : theme.bgSubtle.opacity(0.65),
                        in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            if urgent.count > 3 {
                Button {
                    store.showGridMonitor.toggle()
                } label: {
                    Image(systemName: "square.grid.2x2")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(store.showGridMonitor ? theme.accentText : theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(isActive: store.showGridMonitor, size: 24, cornerRadius: AppRadius.xs))
                .help("Multi-Pane Overview")

                Button {
                    store.showApprovalsInbox = true
                } label: {
                    Text("+\(urgent.count - 3) more in Approvals Inbox…")
                        .font(AppTypography.micro)
                        .foregroundStyle(theme.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 4)
                        .padding(.top, 1)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(7)
        .background(
            theme.statusWarning.opacity(colorScheme == .dark ? 0.08 : 0.06),
            in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                .strokeBorder(theme.statusWarning.opacity(0.28), lineWidth: 0.75)
        )
    }

    private func threadRow(_ thread: FfiThreadRow, generation: UUID, indented: Bool) -> some View {
        let isSelected = !store.showGridMonitor && store.mainDestination == .chat && store.displayedSelectedThreadId == thread.id
        let isUrgent = thread.pendingRequestId != nil || thread.remoteStopStatus?.state == "remote_state_unknown"
        let hasAnyUrgent = !urgentAttentionThreads.isEmpty
        let isQuietDimmed = hasAnyUrgent && !isSelected && !isUrgent && !thread.isLiveRun
        let shortcutNum = showCommandJumpHints ? commandShortcutIndexByThreadId[thread.id] : nil
        return ThreadSidebarRowContainer(
            thread: thread,
            isSelected: isSelected,
            isInSecondSession: store.secondaryThreadId == thread.id,
            activeModelLabel: isSelected ? store.liveTelemetry.activeDisplayModelLabel : nil,
            indented: indented,
            shortcutBadgeNumber: shortcutNum,
            isQuietDimmed: isQuietDimmed,
            theme: theme,
            onSelect: {
                guard store.connectionGeneration == generation else { return }
                store.showGridMonitor = false
                store.selectSidebarThread(thread.id, onSelectSecondSession: onSelectSecondSession)
            },
            onTogglePin: {
                guard store.connectionGeneration == generation else { return }
                store.setThreadPinned(thread.id, pinned: !thread.pinned)
            },
            onToggleSettle: {
                guard store.connectionGeneration == generation else { return }
                store.setThreadSettled(thread.id, settled: !thread.settled)
            }
        )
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

    private var environmentButtonTooltip: String {
        guard let profile = store.activeProfile else {
            return "Environment Status & Pair Server"
        }
        return "\(profile.label) · \(profile.url) (\(connectionLabel))"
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
                            .lineLimit(1)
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
                    .lineLimit(1)
                    .fixedSize()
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
        .frame(width: 300)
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

private struct EnvironmentKindBadge: View {
    let kind: SidebarEnvironmentKind
    let theme: AppTheme

    var body: some View {
        switch kind {
        case .loopback:
            Text("Loopback")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(theme.statusSuccessText)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(theme.statusSuccess.opacity(theme.scheme == .dark ? 0.16 : 0.12), in: Capsule())
        case .remote:
            Text("Remote")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(theme.statusInfoText)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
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
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let shortcutHint, !shortcutHint.isEmpty {
                    Text(shortcutHint)
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(theme.textSecondary)
                        .fixedSize()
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
    let statusSummary: SidebarProjectStatusSummary
    let theme: AppTheme
    let onToggleCollapse: () -> Void
    let onQuickNewThread: () -> Void
    @State private var isHovered = false

    private var hasThreads: Bool { threadCount > 0 }

    private var collapsedDotColor: Color? {
        guard isCollapsed else { return nil }
        switch statusSummary.tone {
        case .danger: return theme.statusDanger
        case .attention: return theme.statusWarning
        case .running: return theme.statusRunning
        case .unread: return theme.statusInfo
        case .none: return nil
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            Button(action: onToggleCollapse) {
                HStack(spacing: 5.5) {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(hasThreads ? theme.textTertiary : Color.clear)
                        .frame(width: 9)
                    Image(systemName: isScratch ? "tray" : (!hasThreads || isCollapsed ? "folder" : "folder.fill"))
                        .font(.system(size: 11))
                        .foregroundStyle(
                            isScratch || !hasThreads
                                ? theme.textTertiary
                                : theme.folderBlue.opacity(0.88)
                        )
                    Text(title)
                        .font(AppTypography.rowTitleActive)
                        .foregroundStyle(hasThreads ? theme.textPrimary.opacity(0.92) : theme.textTertiary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    if let dotColor = collapsedDotColor {
                        Circle()
                            .fill(dotColor)
                            .frame(width: 6, height: 6)
                    }
                    if threadCount > 0 {
                        Text("\(threadCount)")
                            .font(AppTypography.micro.monospacedDigit())
                            .foregroundStyle(theme.textTertiary)
                            .fixedSize()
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
    let connectionState: FfiConnectionState
    let connectionLabel: String
    let environmentKind: SidebarEnvironmentKind
    let theme: AppTheme
    let action: () -> Void
    @State private var isHovered = false

    private var iconName: String {
        switch environmentKind {
        case .loopback: return "laptopcomputer"
        case .remote: return "globe"
        case .none: return "network.slash"
        }
    }

    private var iconTint: Color {
        switch connectionState {
        case .live: return theme.textSecondary
        case .connecting, .handshaking, .reconnecting: return theme.statusWarning
        case .cfAccessBlocked, .authRequired: return theme.statusDanger
        case .disconnected: return theme.textTertiary
        }
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                ZStack {
                    RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                        .fill(theme.bgSubtle)
                        .frame(width: 22, height: 22)
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                    Image(systemName: iconName)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(iconTint)
                }
                .fixedSize()

                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: label)
                        .font(AppTypography.calloutMedium)
                        .foregroundStyle(theme.textPrimary.opacity(0.92))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    HStack(spacing: 4) {
                        ConnectionDotView(state: connectionState)
                        Text(connectionLabel)
                            .font(AppTypography.micro)
                            .foregroundStyle(theme.textTertiary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        EnvironmentKindBadge(kind: environmentKind, theme: theme)
                            .layoutPriority(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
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

private struct ThreadSidebarRowContainer: View {
    let thread: FfiThreadRow
    let isSelected: Bool
    let isInSecondSession: Bool
    let activeModelLabel: String?
    let indented: Bool
    var shortcutBadgeNumber: Int? = nil
    var isQuietDimmed: Bool = false
    let theme: AppTheme
    let onSelect: () -> Void
    let onTogglePin: () -> Void
    let onToggleSettle: () -> Void
    @State private var isHovered = false

    var body: some View {
        ZStack(alignment: .trailing) {
            Button(action: onSelect) {
                ThreadSidebarRowView(
                    thread: thread,
                    isSelected: isSelected,
                    isInSecondSession: isInSecondSession,
                    activeModelLabel: activeModelLabel,
                    hideTrailingTimestamp: isHovered || shortcutBadgeNumber != nil,
                    shortcutBadgeNumber: shortcutBadgeNumber,
                    theme: theme
                )
                .opacity(isQuietDimmed && !isHovered ? 0.74 : 1.0)
                .padding(.leading, indented ? 18 : 9)
                .padding(.trailing, isHovered ? 48 : 8)
                .padding(.vertical, 5.5)
                .overlay(alignment: .leading) {
                    if isSelected {
                        RoundedRectangle(cornerRadius: 1, style: .continuous)
                            .fill(theme.accentText)
                            .frame(width: 2, height: 18)
                    }
                }
                .background(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(isSelected ? theme.selectedStrong : (isHovered ? theme.hover : Color.clear))
                )
                .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
            }
            .buttonStyle(.plain)

            if isHovered {
                HStack(spacing: 2) {
                    Button(action: onTogglePin) {
                        Image(systemName: thread.pinned ? "pin.slash" : "pin")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(thread.pinned ? theme.accent : theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                    .help(thread.pinned ? "Unpin Thread" : "Pin Thread")

                    Button(action: onToggleSettle) {
                        Image(systemName: thread.settled ? "arrow.uturn.backward.circle" : "checkmark.circle")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                    .help(thread.settled ? "Reopen Thread" : "Settle Thread")
                }
                .padding(.trailing, 5)
            }
        }
        .onHover { isHovered = $0 }
    }
}

private struct ThreadSidebarRowView: View {
    let thread: FfiThreadRow
    let isSelected: Bool
    let isInSecondSession: Bool
    let activeModelLabel: String?
    let hideTrailingTimestamp: Bool
    var shortcutBadgeNumber: Int? = nil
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
                        .truncationMode(.tail)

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

                    if let shortcutBadgeNumber {
                        Text("⌘\(shortcutBadgeNumber)")
                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(theme.accentText)
                            .padding(.horizontal, 4.5)
                            .padding(.vertical, 1)
                            .background(theme.accentSoft, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .strokeBorder(theme.accentBorder, lineWidth: 0.6)
                            )
                            .fixedSize()
                    }

                    if !hideTrailingTimestamp, let rel = relativeTime {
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
                                .lineLimit(1)
                                .fixedSize()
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
                                .lineLimit(1)
                                .fixedSize()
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
                                .lineLimit(1)
                                .fixedSize()
                        }

                        if let branch = thread.branch, !branch.isEmpty {
                            HStack(spacing: 2) {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 8.5))
                                Text(branch)
                                    .font(AppTypography.monoCaption)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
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

/// Debounced hold-⌘ monitor (150ms) so fast ⌘K / ⌘B shortcuts never flash sidebar jump keycaps.
@MainActor
private final class SidebarCommandHintMonitor {
    nonisolated(unsafe) private var monitor: Any?
    private var debounceWork: DispatchWorkItem?

    func start(onChange: @escaping @MainActor (Bool) -> Void) {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let isBareCommand = flags == [.command]
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.debounceWork?.cancel()
                    self.debounceWork = nil
                    if isBareCommand {
                        let work = DispatchWorkItem { [weak self] in
                            guard self != nil else { return }
                            let live = NSEvent.modifierFlags.intersection(.deviceIndependentFlagsMask)
                            onChange(live == [.command] && NSApp.isActive)
                        }
                        self.debounceWork = work
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.16, execute: work)
                    } else {
                        onChange(false)
                    }
                }
            }
            return event
        }
    }

    func stop() {
        debounceWork?.cancel()
        debounceWork = nil
        if let monitor {
            NSEvent.removeMonitor(monitor)
            self.monitor = nil
        }
    }

    deinit {
        if let monitor {
            NSEvent.removeMonitor(monitor)
        }
    }
}

/// Interactive drag handle on the right edge of the sidebar for resizing (`224–420pt`, double-click to reset).
struct SidebarResizeHandle: View {
    let theme: AppTheme
    let isDragging: Bool
    let onDragChanged: (Double) -> Void
    let onDragEnded: (Double) -> Void
    let onResetWidth: () -> Void
    @State private var isHovered = false
    @State private var didPushResizeCursor = false

    var body: some View {
        ZStack {
            Color.clear
            if isHovered || isDragging {
                Capsule()
                    .fill(isDragging ? theme.accent.opacity(0.75) : theme.strongBorder)
                    .frame(width: 2)
                    .padding(.vertical, 14)
            }
        }
        .frame(width: 6)
        .contentShape(Rectangle())
        .onHover { hovering in
            isHovered = hovering
            if hovering && !didPushResizeCursor {
                NSCursor.resizeLeftRight.push()
                didPushResizeCursor = true
            } else if !hovering && didPushResizeCursor {
                NSCursor.pop()
                didPushResizeCursor = false
            }
        }
        .onDisappear {
            if didPushResizeCursor {
                NSCursor.pop()
                didPushResizeCursor = false
            }
        }
        .gesture(
            DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged { value in
                    onDragChanged(Double(value.translation.width))
                }
                .onEnded { value in
                    onDragEnded(Double(value.translation.width))
                }
        )
        .onTapGesture(count: 2) {
            onResetWidth()
        }
        .help("Drag to resize sidebar · Double-click to reset")
    }
}
