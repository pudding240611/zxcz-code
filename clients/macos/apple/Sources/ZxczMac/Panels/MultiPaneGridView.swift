import SwiftUI

/// Multi-Pane Agent Workspace: monitor up to 6 live agent threads side-by-side with
/// real-time transcripts, inline approvals, subagent lineage pinning, cross-thread relay,
/// and multi-pane broadcast.
struct MultiPaneGridView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openWindow) private var openWindow

    @State private var monitor = MultiPaneMonitorController()
    @State private var pinnedSlotIds: [Int: String] = [:]
    @State private var layoutPreset: MultiPaneLayoutPreset = .grid2x2
    @State private var filterMode: MultiPaneFilterMode = .all
    @State private var selectedProjectId: String = ""
    @State private var filterQuery: String = ""
    @State private var expandedSlot: Int? = nil
    @State private var focusedSlot: Int? = nil
    @FocusState private var isGridFocused: Bool

    // Cross-thread Broadcast Bar state
    @State private var showBroadcastBar: Bool = false
    @State private var broadcastTargets: Set<String> = []
    @State private var broadcastInput: String = ""
    @State private var broadcastQueueMode: Bool = true
    @State private var isBroadcasting: Bool = false
    @State private var broadcastNotice: String? = nil

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var allDescriptors: [MultiPaneThreadDescriptor] {
        store.sidebar.threads.map { t in
            let liveSubagentCount = monitor.detailsByThreadId[t.id]?.subagents.count ?? 0
            let hasFamily = (t.parentThreadId != nil) || liveSubagentCount > 0
            return MultiPaneThreadDescriptor(
                id: t.id,
                projectId: t.projectId,
                title: t.title,
                branch: t.branch,
                isLiveRun: t.isLiveRun,
                hasPendingRequest: t.pendingRequestId != nil,
                isUnread: t.isUnread,
                hasFamilyRelation: hasFamily,
                updatedAt: t.updatedAt ?? "",
                archived: t.archived
            )
        }
    }

    private var sortedCandidates: [MultiPaneThreadDescriptor] {
        MultiPaneSlotPlanner.sortCandidates(allDescriptors)
    }

    private var filteredCandidates: [MultiPaneThreadDescriptor] {
        MultiPaneSlotPlanner.filterCandidates(
            sortedCandidates,
            mode: filterMode,
            projectId: selectedProjectId.isEmpty ? nil : selectedProjectId,
            query: filterQuery
        )
    }

    private var activeProjects: [FfiProjectRow] {
        store.sidebar.projects.filter { !$0.archived }
    }

    private var resolvedSlotIds: [String?] {
        let byId = Dictionary(uniqueKeysWithValues: allDescriptors.map { ($0.id, $0) })
        return MultiPaneSlotPlanner.resolveSlots(
            slotCount: layoutPreset.slotCount,
            pinnedSlotIds: pinnedSlotIds,
            allById: byId,
            filteredPool: filteredCandidates
        )
    }

    private var visibleThreadIds: [String] {
        // Keep all resolved grid slots subscribed even while zoomed so in-place zoom never drops streams or state.
        resolvedSlotIds.compactMap { $0 }
    }

    private var allCandidateRows: [FfiThreadRow] {
        sortedCandidates.compactMap { store.threadsById[$0.id] }
    }

    private var conflictsByThreadId: [String: [ConcurrentFileConflict]] {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let isoBasic = ISO8601DateFormatter()
        isoBasic.formatOptions = [.withInternetDateTime]
        let nowTs = Date().timeIntervalSince1970

        var activities: [ThreadFileEditActivity] = []
        for (tid, detail) in monitor.detailsByThreadId {
            guard let root = store.workspaceRoot(for: tid), !root.isEmpty else { continue }
            for row in detail.rows where row.itemType == "file_change" || row.itemType == "file_edit" {
                guard let path = ConcurrentFileConflictDetector.extractFilePath(from: row.title ?? row.detail) else {
                    continue
                }
                let ts: TimeInterval = {
                    if let raw = row.createdAt, let d = iso.date(from: raw) ?? isoBasic.date(from: raw) {
                        return d.timeIntervalSince1970
                    }
                    return nowTs
                }()
                activities.append(ThreadFileEditActivity(
                    threadId: tid,
                    workspaceRoot: root,
                    filePath: path,
                    timestamp: ts
                ))
            }
        }
        let detected = ConcurrentFileConflictDetector.detect(activities: activities, windowSeconds: 300, now: nowTs)
        var byThread: [String: [ConcurrentFileConflict]] = [:]
        for conflict in detected {
            for tid in conflict.threadIds {
                byThread[tid, default: []].append(conflict)
            }
        }
        return byThread
    }

    var body: some View {
        let slots = resolvedSlotIds
        let visibleIds = visibleThreadIds
        let liveCount = sortedCandidates.filter(\.isLiveRun).count
        let pendingCount = sortedCandidates.filter(\.hasPendingRequest).count
        let activeSubagentCount = visibleIds.reduce(0) { acc, tid in
            acc + (monitor.detailsByThreadId[tid]?.subagents.filter(\.isRunning).count ?? 0)
        }
        let visiblePanes: [(slot: Int, thread: FfiThreadRow)] = slots.enumerated().compactMap { idx, tid in
            guard let tid, let row = store.threadsById[tid] else { return nil }
            return (idx, row)
        }
        let conflictsMap = conflictsByThreadId
        let uniqueConflictCount = Set(conflictsMap.values.flatMap { $0 }).count

        VStack(spacing: 0) {
            topToolbar(
                liveCount: liveCount,
                pendingCount: pendingCount,
                activeSubagentCount: activeSubagentCount,
                conflictCount: uniqueConflictCount
            )

            Divider().opacity(0.6)

            filterAndControlsStrip(visiblePanes: visiblePanes)

            if showBroadcastBar {
                Divider().opacity(0.45)
                broadcastBar(visiblePanes: visiblePanes)
            }

            Divider().opacity(0.6)

            GeometryReader { geo in
                let gridSpacing: CGFloat = 12
                let gridPadding: CGFloat = 12
                let cardHeight = layoutPreset.cardHeight(
                    viewportHeight: geo.size.height,
                    spacing: gridSpacing,
                    padding: gridPadding
                )
                let columns = Array(
                    repeating: GridItem(.flexible(), spacing: gridSpacing),
                    count: layoutPreset.columns
                )

                ZStack {
                    // Persistent underlying grid: stays mounted while zoomed so scroll positions and drafts survive.
                    ScrollView {
                        LazyVGrid(columns: columns, spacing: gridSpacing) {
                            ForEach(0..<layoutPreset.slotCount, id: \.self) { slot in
                                let slotTid = slot < slots.count ? slots[slot] : nil
                                let slotThread = slotTid.flatMap { store.threadsById[$0] }
                                let slotConflicts = slotTid.flatMap { conflictsMap[$0] } ?? []
                                GridThreadCard(
                                    slot: slot,
                                    thread: slotThread,
                                    detail: slotTid.flatMap { monitor.detailsByThreadId[$0] },
                                    isLoadingDetail: slotTid.map { monitor.loadingThreadIds.contains($0) } ?? false,
                                    streamError: slotTid.flatMap { monitor.streamErrorsByThreadId[$0] },
                                    isPinned: pinnedSlotIds[slot] != nil,
                                    isExpanded: false,
                                    isFocusedSlot: focusedSlot == slot && expandedSlot == nil,
                                    conflicts: slotConflicts,
                                    allThreads: allCandidateRows,
                                    visiblePanes: visiblePanes,
                                    projectTitle: { pid in store.projectsById[pid]?.title ?? "Project" },
                                    onPickThread: { tid in pinnedSlotIds[slot] = tid },
                                    onUnpin: { pinnedSlotIds.removeValue(forKey: slot) },
                                    onToggleExpand: {
                                        focusedSlot = slot
                                        withAnimation(.easeInOut(duration: 0.16)) {
                                            expandedSlot = slot
                                        }
                                    },
                                    onRetryStream: { tid in monitor.retryStream(threadId: tid, store: store) },
                                    onPinRelatedInAdjacentSlot: { childId in
                                        pinnedSlotIds = MultiPaneSlotPlanner.pinRelatedAdjacent(
                                            relatedId: childId,
                                            fromSlot: slot,
                                            slotCount: layoutPreset.slotCount,
                                            currentPins: pinnedSlotIds
                                        )
                                    },
                                    onLoadFamily: { tid in loadFamilyIntoGrid(rootId: tid) },
                                    onFocusChat: { tid in focusChat(tid) },
                                    onOpenWindow: { t in openThreadWindow(t) }
                                )
                                .frame(height: cardHeight)
                                .id(slotTid ?? "empty-\(slot)")
                                .onTapGesture {
                                    focusedSlot = slot
                                }
                            }
                        }
                        .padding(gridPadding)
                    }
                    .allowsHitTesting(expandedSlot == nil)
                    .opacity(expandedSlot == nil ? 1.0 : 0.22)

                    // In-place Zoom Overlay (non-destructive)
                    if let expandedSlot, expandedSlot < slots.count {
                        let expandedId = slots[expandedSlot]
                        let expandedThread = expandedId.flatMap { store.threadsById[$0] }
                        let expandedConflicts = expandedId.flatMap { conflictsMap[$0] } ?? []
                        let fullHeight = max(360, geo.size.height - gridPadding * 2)

                        Color.black.opacity(colorScheme == .dark ? 0.36 : 0.14)
                            .ignoresSafeArea()
                            .onTapGesture {
                                withAnimation(.easeInOut(duration: 0.14)) {
                                    self.expandedSlot = nil
                                }
                            }

                        GridThreadCard(
                            slot: expandedSlot,
                            thread: expandedThread,
                            detail: expandedId.flatMap { monitor.detailsByThreadId[$0] },
                            isLoadingDetail: expandedId.map { monitor.loadingThreadIds.contains($0) } ?? false,
                            streamError: expandedId.flatMap { monitor.streamErrorsByThreadId[$0] },
                            isPinned: pinnedSlotIds[expandedSlot] != nil,
                            isExpanded: true,
                            isFocusedSlot: false,
                            conflicts: expandedConflicts,
                            allThreads: allCandidateRows,
                            visiblePanes: visiblePanes,
                            projectTitle: { pid in store.projectsById[pid]?.title ?? "Project" },
                            onPickThread: { tid in pinnedSlotIds[expandedSlot] = tid },
                            onUnpin: { pinnedSlotIds.removeValue(forKey: expandedSlot) },
                            onToggleExpand: {
                                withAnimation(.easeInOut(duration: 0.14)) {
                                    self.expandedSlot = nil
                                }
                            },
                            onRetryStream: { tid in monitor.retryStream(threadId: tid, store: store) },
                            onPinRelatedInAdjacentSlot: { childId in
                                self.expandedSlot = nil
                                pinnedSlotIds = MultiPaneSlotPlanner.pinRelatedAdjacent(
                                    relatedId: childId,
                                    fromSlot: expandedSlot,
                                    slotCount: layoutPreset.slotCount,
                                    currentPins: pinnedSlotIds
                                )
                            },
                            onLoadFamily: { tid in loadFamilyIntoGrid(rootId: tid) },
                            onFocusChat: { tid in focusChat(tid) },
                            onOpenWindow: { t in openThreadWindow(t) }
                        )
                        .frame(height: fullHeight)
                        .padding(gridPadding)
                        .shadow(color: .black.opacity(colorScheme == .dark ? 0.45 : 0.18), radius: 20, y: 8)
                        .transition(.opacity.combined(with: .scale(scale: 0.985)))
                    }
                }
            }
            .background(theme.bgApp)
            .focusable()
            .focused($isGridFocused)
            .focusEffectDisabled()
            .onMoveCommand { direction in
                guard expandedSlot == nil else { return }
                let mapped: MultiPaneGridDirection? = switch direction {
                case .up: .up
                case .down: .down
                case .left: .left
                case .right: .right
                @unknown default: nil
                }
                if let mapped,
                   let next = MultiPaneSpatialNavigator.nextSlot(
                    from: focusedSlot,
                    direction: mapped,
                    columns: layoutPreset.columns,
                    slotCount: layoutPreset.slotCount
                   ) {
                    focusedSlot = next
                }
            }
            .onExitCommand {
                if expandedSlot != nil {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        expandedSlot = nil
                    }
                }
            }
        }
        .onAppear {
            monitor.syncSubscriptions(visibleThreadIds: visibleThreadIds, store: store)
        }
        .onDisappear {
            monitor.stopAll(core: store.core)
        }
        .onChange(of: visibleThreadIds) { _, next in
            monitor.syncSubscriptions(visibleThreadIds: next, store: store)
            if showBroadcastBar {
                let validSet = Set(next)
                broadcastTargets = broadcastTargets.intersection(validSet)
                if broadcastTargets.isEmpty {
                    broadcastTargets = validSet
                }
            }
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            monitor.syncSubscriptions(visibleThreadIds: visibleThreadIds, store: store)
        }
        .onChange(of: store.isLiveConnection) { _, _ in
            monitor.syncSubscriptions(visibleThreadIds: visibleThreadIds, store: store)
        }
    }

    // MARK: - Top Toolbar

    private func topToolbar(liveCount: Int, pendingCount: Int, activeSubagentCount: Int, conflictCount: Int) -> some View {
        HStack(spacing: 10) {
            Label("Multi-Pane Workspace", systemImage: "square.grid.2x2")
                .font(.system(size: 13.5, weight: .semibold))

            if liveCount > 0 {
                Label("\(liveCount) running", systemImage: "bolt.fill")
                    .font(AppTypography.captionMedium.monospacedDigit())
                    .foregroundStyle(theme.statusRunningText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(theme.statusRunning.opacity(colorScheme == .dark ? 0.16 : 0.12), in: Capsule())
            }
            if pendingCount > 0 {
                Label("\(pendingCount) needs attention", systemImage: "exclamationmark.triangle.fill")
                    .font(AppTypography.captionMedium.monospacedDigit())
                    .foregroundStyle(theme.statusWarningText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(theme.statusWarning.opacity(colorScheme == .dark ? 0.18 : 0.14), in: Capsule())
            }
            if conflictCount > 0 {
                Label("\(conflictCount) file conflict\(conflictCount == 1 ? "" : "s")", systemImage: "exclamationmark.octagon.fill")
                    .font(AppTypography.captionMedium.monospacedDigit())
                    .foregroundStyle(theme.statusDangerText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(theme.statusDanger.opacity(colorScheme == .dark ? 0.18 : 0.14), in: Capsule())
                    .help("Multiple active panes edited the same file in the same checkout within 5 minutes.")
            }
            if activeSubagentCount > 0 {
                Label("\(activeSubagentCount) subagents", systemImage: "person.2.fill")
                    .font(AppTypography.captionMedium.monospacedDigit())
                    .foregroundStyle(theme.statusInfoText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(theme.folderBlue.opacity(0.13), in: Capsule())
            }

            Spacer(minLength: 8)

            Button {
                showBroadcastBar.toggle()
                if showBroadcastBar {
                    broadcastTargets = Set(visibleThreadIds)
                    broadcastNotice = nil
                }
            } label: {
                Label("Broadcast", systemImage: "megaphone")
            }
            .buttonStyle(.bordered)
            .tint(showBroadcastBar ? theme.accent : nil)
            .controlSize(.small)
            .help("Send one prompt to multiple panes simultaneously")

            Button {
                store.showMultiModelSheet = true
            } label: {
                Label("Multi-Model", systemImage: "sparkles.rectangle.stack")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help("Fan out a prompt to multiple models in parallel worktrees")

            Button {
                store.showNewThreadSheet = true
            } label: {
                Image(systemName: "plus")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help("New Thread")

            Picker("Layout", selection: $layoutPreset) {
                ForEach(MultiPaneLayoutPreset.allCases) { preset in
                    Text(preset.label).tag(preset)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 152)
            .controlSize(.small)
            .onChange(of: layoutPreset) { _, _ in
                expandedSlot = nil
            }

            Button("Reset Auto") {
                pinnedSlotIds.removeAll()
                expandedSlot = nil
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(pinnedSlotIds.isEmpty && expandedSlot == nil)

            Button {
                store.showGridMonitor = false
            } label: {
                Label("Back to Chat", systemImage: "xmark")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(theme.bgSidebar)
    }

    // MARK: - Filter Strip

    private func filterAndControlsStrip(visiblePanes: [(slot: Int, thread: FfiThreadRow)]) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 4) {
                ForEach(MultiPaneFilterMode.allCases) { mode in
                    let active = filterMode == mode
                    Button {
                        filterMode = mode
                    } label: {
                        Text(mode.label)
                            .font(.system(size: 11, weight: active ? .semibold : .medium))
                            .foregroundStyle(active ? Color.primary : Color.secondary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(active ? theme.bgSubtle : Color.clear)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(2)
            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))

            Picker("Project", selection: $selectedProjectId) {
                Text("All Projects").tag("")
                ForEach(activeProjects, id: \.id) { proj in
                    Text(proj.title).tag(proj.id)
                }
            }
            .labelsHidden()
            .controlSize(.small)
            .frame(maxWidth: 165)

            HStack(spacing: 5) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.tertiary)
                TextField("Filter panes…", text: $filterQuery)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                if !filterQuery.isEmpty {
                    Button {
                        filterQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .frame(width: 175)
            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))

            Spacer()

            if let expandedSlot {
                Button {
                    self.expandedSlot = nil
                } label: {
                    Label("Exit Focus (Pane \(expandedSlot + 1))", systemImage: "arrow.down.right.and.arrow.up.left")
                        .font(.system(size: 11, weight: .medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            } else {
                Text("\(visiblePanes.count) of \(filteredCandidates.count) threads shown")
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(theme.bgHeader)
    }

    // MARK: - Cross-Thread Broadcast Bar

    private func broadcastBar(visiblePanes: [(slot: Int, thread: FfiThreadRow)]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "megaphone.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.accent)
                Text("Broadcast to Panes:")
                    .font(.system(size: 11.5, weight: .semibold))

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 5) {
                        ForEach(visiblePanes, id: \.thread.id) { pane in
                            let selected = broadcastTargets.contains(pane.thread.id)
                            Button {
                                if selected {
                                    broadcastTargets.remove(pane.thread.id)
                                } else {
                                    broadcastTargets.insert(pane.thread.id)
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                        .font(.system(size: 10))
                                    Text("P\(pane.slot + 1): \(pane.thread.title)")
                                        .font(.system(size: 11, weight: selected ? .medium : .regular))
                                        .lineLimit(1)
                                        .frame(maxWidth: 160, alignment: .leading)
                                }
                                .foregroundStyle(selected ? theme.accentText : theme.textSecondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(
                                    (selected ? theme.accentSoft : theme.bgSubtle),
                                    in: Capsule()
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Spacer(minLength: 6)

                Toggle("Queue running", isOn: $broadcastQueueMode)
                    .toggleStyle(.checkbox)
                    .font(.system(size: 11))
                    .controlSize(.small)
            }

            HStack(spacing: 8) {
                TextField("Send one coordination prompt to all selected panes…", text: $broadcastInput)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.borderDefault, lineWidth: 0.7))
                    .disabled(isBroadcasting)
                    .onSubmit { sendBroadcast(visiblePanes: visiblePanes) }

                Button {
                    sendBroadcast(visiblePanes: visiblePanes)
                } label: {
                    if isBroadcasting {
                        ProgressView().controlSize(.mini)
                    } else {
                        Label("Send (\(broadcastTargets.count))", systemImage: "paperplane.fill")
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(
                    isBroadcasting
                        || broadcastTargets.isEmpty
                        || broadcastInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )
            }

            if let broadcastNotice {
                Text(broadcastNotice)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(theme.bgSurface.opacity(0.9))
    }

    // MARK: - Actions

    private func focusChat(_ tid: String) {
        store.showGridMonitor = false
        store.mainDestination = .chat
        store.selectThread(tid)
    }

    private func openThreadWindow(_ t: FfiThreadRow) {
        openWindow(
            id: "thread-window",
            value: ThreadWindowRef(
                threadId: t.id,
                title: t.title,
                environmentId: store.activeProfile?.environmentId
            )
        )
    }

    private func loadFamilyIntoGrid(rootId: String) {
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        Task {
            do {
                let members = try await monitor.loadFamily(for: rootId, store: store)
                guard store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env else { return }
                let familyIds = members.map(\.id)
                if familyIds.count > layoutPreset.slotCount && layoutPreset != .grid3x2 {
                    layoutPreset = familyIds.count > 4 ? .grid3x2 : .grid2x2
                }
                expandedSlot = nil
                pinnedSlotIds = MultiPaneSlotPlanner.assignFamilyToSlots(
                    rootId: rootId,
                    familyIds: familyIds,
                    slotCount: layoutPreset.slotCount
                )
            } catch {
                store.errorBanner = "Unable to load thread family: \(error.localizedDescription)"
            }
        }
    }

    private func sendBroadcast(visiblePanes: [(slot: Int, thread: FfiThreadRow)]) {
        guard !isBroadcasting else { return }
        let trimmed = broadcastInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let targets = visiblePanes.map(\.thread).filter { broadcastTargets.contains($0.id) }
        guard !trimmed.isEmpty, !targets.isEmpty else { return }

        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let queueRunning = broadcastQueueMode
        isBroadcasting = true
        broadcastNotice = nil

        Task {
            defer { isBroadcasting = false }
            var sentCount = 0
            var failures: [String] = []
            for target in targets {
                let activeRunId = monitor.detailsByThreadId[target.id]?.activeRunId ?? target.activeRunId
                let modeName: String
                let targetRunId: String?
                if target.isLiveRun {
                    if !queueRunning, let runId = activeRunId, !runId.isEmpty {
                        modeName = "steer_active"
                        targetRunId = runId
                    } else {
                        modeName = "queue_after_active"
                        targetRunId = nil
                    }
                } else {
                    modeName = "start_immediately"
                    targetRunId = nil
                }
                do {
                    try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                        try core.dispatchCustomMessage(
                            environmentId: activeEnv,
                            threadId: target.id,
                            text: trimmed,
                            dispatchMode: modeName,
                            targetRunId: targetRunId,
                            freshContext: false
                        )
                    }
                    sentCount += 1
                } catch {
                    failures.append("\(target.title): \(error.localizedDescription)")
                }
            }
            guard store.connectionGeneration == generation,
                  store.activeProfile?.environmentId == env else { return }
            if failures.isEmpty {
                broadcastInput = ""
                broadcastNotice = "Broadcast sent to \(sentCount)/\(targets.count) panes."
            } else {
                broadcastNotice = "Sent \(sentCount)/\(targets.count). Failed: \(failures.joined(separator: "; "))"
            }
        }
    }
}

// MARK: - GridThreadCard

private struct GridThreadCard: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let slot: Int
    let thread: FfiThreadRow?
    let detail: FfiThreadDetailViewModel?
    let isLoadingDetail: Bool
    let streamError: String?
    let isPinned: Bool
    let isExpanded: Bool
    let isFocusedSlot: Bool
    let conflicts: [ConcurrentFileConflict]
    let allThreads: [FfiThreadRow]
    let visiblePanes: [(slot: Int, thread: FfiThreadRow)]
    let projectTitle: (String) -> String
    let onPickThread: (String) -> Void
    let onUnpin: () -> Void
    let onToggleExpand: () -> Void
    let onRetryStream: (String) -> Void
    let onPinRelatedInAdjacentSlot: (String) -> Void
    let onLoadFamily: (String) -> Void
    let onFocusChat: (String) -> Void
    let onOpenWindow: (FfiThreadRow) -> Void

    @State private var quickInput = ""
    @State private var steerWhenRunning = false
    @State private var isSending = false
    @State private var isStopping = false
    @State private var statusNote: String?
    @State private var expandedRowIds: Set<String> = []
    @State private var showRelayPopover = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var rowInputs: [MultiPaneRowInput] {
        (detail?.rows ?? []).map { row in
            MultiPaneRowInput(
                id: row.itemId,
                itemType: row.itemType,
                title: row.title,
                text: row.text,
                detail: row.detail,
                status: row.status,
                streaming: row.streaming
            )
        }
    }

    private var condensedEntries: [MultiPaneCondensedEntry] {
        MultiPaneTranscriptCondenser.condense(rowInputs, maxEntries: isExpanded ? 36 : 18)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let thread {
                if !thread.isLiveRun && thread.isUnread && !hasAttention {
                    Rectangle()
                        .fill(theme.folderBlue)
                        .frame(height: 2.5)
                }
                cardHeader(thread: thread)
                Divider().opacity(0.5)

                if let banner = pendingBannerInfo(thread: thread) {
                    pendingRequestBar(thread: thread, info: banner)
                    Divider().opacity(0.45)
                }

                if let subagents = detail?.subagents, !subagents.isEmpty {
                    subagentRibbon(subagents: subagents)
                    Divider().opacity(0.4)
                }

                liveTranscriptBody(thread: thread)

                Divider().opacity(0.4)
                statusTelemetryFooter(thread: thread)

                Divider().opacity(0.5)
                quickComposerBar(thread: thread)
            } else {
                emptySlotBody
            }
        }
        .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                .strokeBorder(borderColor, lineWidth: (hasAttention || isFocusedSlot || !conflicts.isEmpty) ? 1.5 : 0.75)
        )
        .clipShape(RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
    }

    private var hasAttention: Bool {
        (detail?.pendingRequests.isEmpty == false) || (thread?.pendingRequestId != nil)
    }

    private var borderColor: Color {
        if !conflicts.isEmpty { return theme.statusDanger.opacity(0.70) }
        if hasAttention { return theme.statusWarning.opacity(0.55) }
        if isFocusedSlot { return theme.accent.opacity(0.85) }
        if thread?.isLiveRun == true { return theme.statusRunning.opacity(0.35) }
        if thread?.isUnread == true { return theme.folderBlue.opacity(0.48) }
        return theme.subtleBorder
    }

    // MARK: - Header

    private func cardHeader(thread: FfiThreadRow) -> some View {
        let activeRunId = detail?.activeRunId ?? thread.activeRunId
        let modelName = shortModelName(detail?.modelLabel ?? thread.modelLabel)
        let subagentsCount = detail?.subagents.count ?? 0
        let hasFamily = (thread.parentThreadId != nil) || subagentsCount > 0

        return HStack(spacing: 7) {
            ZStack {
                if thread.isLiveRun || hasAttention {
                    Circle()
                        .fill(statusColor(for: thread).opacity(0.22))
                        .frame(width: 13, height: 13)
                }
                Circle()
                    .fill(statusColor(for: thread))
                    .frame(width: 7, height: 7)
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text("P\(slot + 1)")
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )

                    Text(thread.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if thread.isRegeneratingTitle {
                        Image(systemName: "sparkles")
                            .font(.system(size: 9.5))
                            .foregroundStyle(theme.accent)
                            .help("Summarizing title…")
                    }

                    if isPinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 9))
                            .foregroundStyle(theme.accent.opacity(0.85))
                            .help("Pinned to this slot")
                    }

                    if !thread.isLiveRun && thread.isUnread && !hasAttention {
                        Text("Done")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(theme.folderBlue)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(theme.folderBlue.opacity(0.14), in: Capsule())
                    }

                    if !conflicts.isEmpty {
                        let summary = conflicts.map(\.filePath).joined(separator: ", ")
                        Label("\(conflicts.count) conflict", systemImage: "exclamationmark.octagon.fill")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(theme.statusDangerText)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(theme.statusDanger.opacity(0.16), in: Capsule())
                            .help("Concurrent edits in same checkout: \(summary)")
                    }
                }

                HStack(spacing: 5) {
                    Text(projectTitle(thread.projectId))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    if let branch = detail?.branch ?? thread.branch, !branch.isEmpty {
                        Text("· \(branch)")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }

                    if let modelName, !modelName.isEmpty {
                        Text(modelName)
                            .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 0.5)
                            .background(theme.bgSubtle, in: Capsule())
                            .lineLimit(1)
                    }

                    if let rel = thread.relationshipToParent, !rel.isEmpty {
                        Text("↳ \(rel)")
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundStyle(theme.folderBlue)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 0.5)
                            .background(theme.folderBlue.opacity(0.12), in: Capsule())
                    }
                }
            }

            Spacer(minLength: 4)

            HStack(spacing: 5) {
                if thread.isLiveRun, let runId = activeRunId, !runId.isEmpty {
                    Button {
                        interruptRun(threadId: thread.id, runId: runId)
                    } label: {
                        if isStopping {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "stop.circle.fill")
                                .font(.system(size: 12))
                                .foregroundStyle(.red.opacity(0.9))
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(isStopping)
                    .help("Stop running turn")
                }

                Button {
                    showRelayPopover.toggle()
                } label: {
                    Image(systemName: "arrow.triangle.swap")
                        .font(.system(size: 11))
                        .foregroundStyle(showRelayPopover ? theme.accent : .secondary)
                }
                .buttonStyle(.plain)
                .help("Relay output or coordinate with another thread")
                .popover(isPresented: $showRelayPopover, arrowEdge: .bottom) {
                    CrossThreadRelayPopover(
                        sourceThread: thread,
                        sourceExcerpt: MultiPaneTranscriptCondenser.latestAssistantSummary(from: rowInputs),
                        visiblePanes: visiblePanes,
                        allThreads: allThreads,
                        onSent: { note in
                            statusNote = note
                            showRelayPopover = false
                        }
                    )
                    .environment(store)
                }

                if hasFamily {
                    Button {
                        onLoadFamily(thread.id)
                    } label: {
                        Image(systemName: "person.2")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.folderBlue)
                    }
                    .buttonStyle(.plain)
                    .help("Load thread family (parent & subagents) into grid")
                }

                Menu {
                    if isPinned {
                        Button {
                            onUnpin()
                        } label: {
                            Label("Unpin Slot (Return to Auto)", systemImage: "pin.slash")
                        }
                        Divider()
                    }
                    let attention = allThreads.filter { $0.pendingRequestId != nil }
                    let running = allThreads.filter { $0.isLiveRun && $0.pendingRequestId == nil }
                    let rest = allThreads.filter { !$0.isLiveRun && $0.pendingRequestId == nil }
                    if !attention.isEmpty {
                        Section("Needs Attention") {
                            ForEach(attention.prefix(8), id: \.id) { cand in
                                Button(cand.title) { onPickThread(cand.id) }
                            }
                        }
                    }
                    if !running.isEmpty {
                        Section("Running") {
                            ForEach(running.prefix(10), id: \.id) { cand in
                                Button(cand.title) { onPickThread(cand.id) }
                            }
                        }
                    }
                    Section("Recent") {
                        ForEach(rest.prefix(15), id: \.id) { cand in
                            Button(cand.title) { onPickThread(cand.id) }
                        }
                    }
                } label: {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("Switch thread in this slot")

                Button {
                    onToggleExpand()
                } label: {
                    Image(systemName: isExpanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help(isExpanded ? "Restore Grid" : "Expand Pane")

                Button {
                    onOpenWindow(thread)
                } label: {
                    Image(systemName: "macwindow.badge.plus")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help("Open in New Window")

                Button {
                    onFocusChat(thread.id)
                } label: {
                    Image(systemName: "arrow.up.forward.app")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.accent)
                }
                .buttonStyle(.plain)
                .help("Open Full Chat View")
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .background(theme.bgSidebar.opacity(0.65))
    }

    // MARK: - Pending Request Banner

    private struct PendingBannerInfo {
        let requestId: String
        let kind: String
        let title: String
        let summary: String?
        let canApproveInline: Bool
        let isInput: Bool
    }

    private func pendingBannerInfo(thread: FfiThreadRow) -> PendingBannerInfo? {
        if let req = detail?.pendingRequests.first {
            let isInput = ["user_input", "user-input", "question"].contains(req.kind)
            let canApprove = !isInput && req.responseCapability == "live"
            let summary = [req.prompt, req.reason]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty }
            return PendingBannerInfo(
                requestId: req.requestId,
                kind: req.kind,
                title: isInput ? "Waiting for your input" : "Approval: \(req.kind)",
                summary: summary,
                canApproveInline: canApprove,
                isInput: isInput
            )
        }
        if let reqId = thread.pendingRequestId {
            let shellReq = thread.pendingRequest
            let kind = shellReq?.kind ?? thread.pendingRequestKind ?? ""
            let isInput = ["user_input", "user-input", "question"].contains(kind)
            let canApprove = !isInput && (shellReq?.responseCapability ?? "live") != "user_only"
            return PendingBannerInfo(
                requestId: reqId,
                kind: kind,
                title: shellReq?.title ?? (isInput ? "Waiting for your input" : "Approval required"),
                summary: shellReq?.summary,
                canApproveInline: canApprove,
                isInput: isInput
            )
        }
        return nil
    }

    private func pendingRequestBar(thread: FfiThreadRow, info: PendingBannerInfo) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                Image(systemName: info.isInput ? "questionmark.bubble.fill" : "hand.raised.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.statusWarning)
                Text(info.title)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(theme.statusWarningText)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if info.canApproveInline {
                    Button("Deny", role: .destructive) {
                        quickDecision(threadId: thread.id, requestId: info.requestId, decision: "deny")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)

                    Button("Approve") {
                        quickDecision(threadId: thread.id, requestId: info.requestId, decision: "approve")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                }
                Button(info.isInput ? "Answer" : "Inspect") {
                    onFocusChat(thread.id)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }

            if let summary = info.summary, !summary.isEmpty {
                Text(summary)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.primary.opacity(0.88))
                    .lineLimit(2)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(theme.bgCodeBlock.opacity(0.85), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .background(Color.orange.opacity(0.10))
    }

    // MARK: - Live Subagent Ribbon

    private func subagentRibbon(subagents: [FfiSubagentSummary]) -> some View {
        let running = subagents.filter(\.isRunning)
        let ordered = running + subagents.filter { !$0.isRunning }

        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Label(
                    running.isEmpty ? "\(subagents.count) subagents" : "\(running.count)/\(subagents.count) active",
                    systemImage: "person.2.fill"
                )
                .font(.system(size: 10, weight: .semibold).monospacedDigit())
                .foregroundStyle(running.isEmpty ? Color.secondary : theme.folderBlue)

                ForEach(ordered.prefix(6), id: \.id) { sub in
                    let isRunning = sub.isRunning
                    let dotColor: Color = isRunning
                        ? theme.folderBlue
                        : (sub.status == "failed" || sub.status == "error" ? .red : theme.doneGreen)

                    Button {
                        if let childId = sub.childThreadId, !childId.isEmpty {
                            onPinRelatedInAdjacentSlot(childId)
                        } else if let tid = thread?.id {
                            onLoadFamily(tid)
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(dotColor)
                                .frame(width: 5.5, height: 5.5)
                            Text(sub.title)
                                .font(.system(size: 10.5, weight: isRunning ? .medium : .regular))
                                .foregroundStyle(.primary.opacity(isRunning ? 0.92 : 0.72))
                                .lineLimit(1)
                                .frame(maxWidth: 150, alignment: .leading)
                            if let model = shortModelName(sub.model), !model.isEmpty {
                                Text(model)
                                    .font(.system(size: 9.5, design: .monospaced))
                                    .foregroundStyle(.tertiary)
                            }
                            if sub.childThreadId != nil {
                                Image(systemName: "arrow.up.right.square")
                                    .font(.system(size: 9))
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            (isRunning ? theme.folderBlue.opacity(0.11) : theme.bgSubtle.opacity(0.8)),
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .help(sub.childThreadId != nil ? "Pin subagent thread to adjacent pane" : sub.title)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
        }
        .background(theme.bgApp.opacity(0.55))
    }

    // MARK: - Live Transcript Body

    private func liveTranscriptBody(thread: FfiThreadRow) -> some View {
        let entries = condensedEntries
        return Group {
            if let streamError, entries.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 16))
                        .foregroundStyle(.orange)
                    Text(streamError)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .lineLimit(3)
                    Button("Reconnect Stream") {
                        onRetryStream(thread.id)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }
                .padding(14)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if isLoadingDetail && entries.isEmpty {
                VStack(spacing: 7) {
                    ProgressView().controlSize(.small)
                    Text("Syncing live transcript…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if entries.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "text.bubble")
                        .font(.system(size: 16))
                        .foregroundStyle(.tertiary)
                    Text(thread.visibleItemCount == 0 ? "Empty thread — send a prompt below to start." : "No visible transcript items yet.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(14)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 7) {
                            ForEach(entries) { entry in
                                transcriptEntryView(entry)
                                    .id(entry.id)
                            }
                            Color.clear
                                .frame(height: 1)
                                .id("__bottom__")
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 9)
                    }
                    .onAppear {
                        proxy.scrollTo("__bottom__", anchor: .bottom)
                    }
                    .onChange(of: entries.last?.id) { _, _ in
                        proxy.scrollTo("__bottom__", anchor: .bottom)
                    }
                    .onChange(of: entries.last?.body.count) { _, _ in
                        if thread.isLiveRun {
                            proxy.scrollTo("__bottom__", anchor: .bottom)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(theme.bgApp.opacity(0.45))
    }

    @ViewBuilder
    private func transcriptEntryView(_ entry: MultiPaneCondensedEntry) -> some View {
        let isExpandedRow = expandedRowIds.contains(entry.id)
        switch entry.kind {
        case .userMessage:
            HStack(alignment: .top, spacing: 6) {
                Spacer(minLength: 24)
                Text(entry.body)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.primary.opacity(0.92))
                    .textSelection(.enabled)
                    .lineLimit(isExpandedRow ? nil : 4)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(theme.userBubbleBg, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(theme.userBubbleBorder, lineWidth: 0.6)
                    )
                    .onTapGesture { toggleRowExpansion(entry.id) }
            }

        case .assistantMessage:
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    Text("Assistant")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.secondary)
                    if entry.streaming {
                        Text("Streaming…")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(theme.doneGreen)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 0.5)
                            .background(theme.doneGreen.opacity(0.14), in: Capsule())
                    }
                }
                Text(entry.body)
                    .font(.system(size: 12))
                    .foregroundStyle(.primary.opacity(0.92))
                    .textSelection(.enabled)
                    .lineLimit(isExpandedRow ? nil : (isExpanded ? 18 : 8))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onTapGesture { toggleRowExpansion(entry.id) }
            }

        case .activity:
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    toggleRowExpansion(entry.id)
                } label: {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(entry.streaming ? theme.doneGreen : Color.secondary.opacity(0.45))
                            .frame(width: 5.5, height: 5.5)
                        Text(entry.title)
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if entry.groupedCount > 1 {
                            Text("+\(entry.groupedCount - 1) steps")
                                .font(.system(size: 9.5, weight: .medium).monospacedDigit())
                                .foregroundStyle(.tertiary)
                                .padding(.horizontal, 4.5)
                                .padding(.vertical, 0.5)
                                .background(theme.bgSubtle, in: Capsule())
                        }
                        Spacer(minLength: 4)
                        if !entry.body.isEmpty || (entry.detail?.isEmpty == false) {
                            Image(systemName: isExpandedRow ? "chevron.down" : "chevron.right")
                                .font(.system(size: 8.5))
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(theme.bgSubtle.opacity(0.65), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)

                if isExpandedRow {
                    let preview = entry.body.isEmpty ? (entry.detail ?? "") : entry.body
                    if !preview.isEmpty {
                        Text(preview)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .padding(7)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                }
            }

        case .subagent:
            HStack(spacing: 6) {
                Image(systemName: "person.2.fill")
                    .font(.system(size: 10))
                    .foregroundStyle(theme.folderBlue)
                Text(entry.title)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.primary.opacity(0.88))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let st = entry.status, !st.isEmpty {
                    Text(st)
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(theme.folderBlue.opacity(0.10), in: RoundedRectangle(cornerRadius: 6, style: .continuous))

        case .error:
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "exclamationmark.octagon.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
                Text(entry.body)
                    .font(.system(size: 11))
                    .foregroundStyle(.red.opacity(0.92))
                    .lineLimit(isExpandedRow ? nil : 3)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.red.opacity(0.10), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .onTapGesture { toggleRowExpansion(entry.id) }

        case .notice:
            HStack(spacing: 5) {
                Image(systemName: "info.circle")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
                Text(entry.body)
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
        }
    }

    // MARK: - Status & Telemetry Footer

    private func statusTelemetryFooter(thread: FfiThreadRow) -> some View {
        let queuedCount = detail?.queuedRuns.count ?? 0
        let contextPct = detail?.telemetry.contextUsedPercent

        let statusBadgeTextColor: Color = {
            if hasAttention { return theme.statusWarningText }
            if thread.isLiveRun { return theme.statusRunningText }
            if thread.status.lowercased() == "error" || thread.status.lowercased() == "failed" {
                return theme.statusDangerText
            }
            return theme.textSecondary
        }()

        return HStack(spacing: 7) {
            Text(thread.isLiveRun ? "Running" : thread.status.capitalized)
                .font(.system(size: 10, weight: .semibold))
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(statusColor(for: thread).opacity(colorScheme == .dark ? 0.16 : 0.12), in: Capsule())
                .foregroundStyle(statusBadgeTextColor)

            Text("\(thread.visibleItemCount) items")
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(theme.textSecondary)

            if queuedCount > 0 {
                Text("+\(queuedCount) queued")
                    .font(.system(size: 10, weight: .medium).monospacedDigit())
                    .foregroundStyle(theme.accentText)
            }

            if let contextPct {
                Text("Ctx \(Int(contextPct.rounded()))%")
                    .font(.system(size: 10).monospacedDigit())
                    .foregroundStyle(contextPct >= 85 ? theme.statusWarningText : theme.textSecondary)
            }

            Spacer(minLength: 4)

            if let statusNote {
                Text(statusNote)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            } else if let updated = thread.updatedAt, let rel = SystemTimeFormatter.formatSidebarTime(updated) {
                Text(rel)
                    .font(.system(size: 10).monospacedDigit())
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 5)
        .background(theme.bgSidebar.opacity(0.35))
    }

    // MARK: - Quick Composer

    private func quickComposerBar(thread: FfiThreadRow) -> some View {
        let activeRunId = detail?.activeRunId ?? thread.activeRunId
        let canSteer = thread.isLiveRun && activeRunId != nil

        return HStack(spacing: 6) {
            if canSteer {
                Button {
                    steerWhenRunning.toggle()
                } label: {
                    Text(steerWhenRunning ? "Steer" : "Queue")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(steerWhenRunning ? theme.accentText : theme.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2.5)
                        .background(
                            (steerWhenRunning ? theme.accentSoft : theme.bgSubtle),
                            in: Capsule()
                        )
                }
                .buttonStyle(.plain)
                .help(steerWhenRunning ? "Redirect active run mid-turn (click for Queue)" : "Queue after active run (click for Steer)")
            }

            TextField(
                thread.isLiveRun
                    ? (steerWhenRunning && canSteer ? "Steer active run…" : "Queue follow-up…")
                    : "Send message…",
                text: $quickInput
            )
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .disabled(isSending)
            .onSubmit { sendQuickFollowUp(thread: thread, activeRunId: activeRunId) }

            Button {
                sendQuickFollowUp(thread: thread, activeRunId: activeRunId)
            } label: {
                if isSending {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 15.5))
                        .foregroundStyle(
                            quickInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                ? Color.secondary.opacity(0.35)
                                : theme.accent
                        )
                }
            }
            .buttonStyle(.plain)
            .disabled(isSending || quickInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .background(theme.bgSidebar.opacity(0.5))
    }

    private var emptySlotBody: some View {
        VStack(spacing: 8) {
            Image(systemName: "plus.rectangle.on.rectangle")
                .font(.system(size: 20))
                .foregroundStyle(.tertiary)
            Text("Empty Slot P\(slot + 1)")
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
            if !allThreads.isEmpty {
                Menu("Assign Thread") {
                    ForEach(allThreads.prefix(18), id: \.id) { cand in
                        Button(cand.title) { onPickThread(cand.id) }
                    }
                }
                .controlSize(.small)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Helpers & RPCs

    private func toggleRowExpansion(_ id: String) {
        if expandedRowIds.contains(id) {
            expandedRowIds.remove(id)
        } else {
            expandedRowIds.insert(id)
        }
    }

    private func statusColor(for thread: FfiThreadRow) -> Color {
        if hasAttention { return .orange }
        if thread.isLiveRun { return theme.doneGreen }
        if thread.status == "error" || thread.status == "failed" { return .red }
        if thread.isUnread { return theme.folderBlue }
        return Color.secondary.opacity(0.65)
    }

    private func shortModelName(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let base = raw.split(separator: "/").last.map(String.init) ?? raw
        return base.replacingOccurrences(of: "-orchestrator", with: "")
    }

    private func quickDecision(threadId: String, requestId: String, decision: String) {
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        Task {
            do {
                try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                    try core.answerPendingRequest(
                        environmentId: activeEnv,
                        threadId: threadId,
                        requestId: requestId,
                        decision: decision,
                        feedback: nil
                    )
                }
                statusNote = decision == "approve" ? "Approved." : "Denied."
            } catch {
                statusNote = error.localizedDescription
            }
        }
    }

    private func interruptRun(threadId: String, runId: String) {
        guard !isStopping else { return }
        isStopping = true
        statusNote = nil
        Task {
            defer { isStopping = false }
            do {
                try await store.interruptThreadRun(threadId: threadId, runId: runId)
                statusNote = "Stop requested."
            } catch {
                statusNote = error.localizedDescription
            }
        }
    }

    private func sendQuickFollowUp(thread: FfiThreadRow, activeRunId: String?) {
        guard !isSending else { return }
        let submittedRaw = quickInput
        let trimmed = submittedRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let targetThreadId = thread.id
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let useSteer = thread.isLiveRun && steerWhenRunning && activeRunId != nil
        let modeName: String
        let targetRun: String?
        if useSteer, let activeRunId {
            modeName = "steer_active"
            targetRun = activeRunId
        } else if thread.isLiveRun {
            modeName = "queue_after_active"
            targetRun = nil
        } else {
            modeName = "start_immediately"
            targetRun = nil
        }

        isSending = true
        statusNote = nil
        Task {
            defer { isSending = false }
            do {
                try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                    try core.dispatchCustomMessage(
                        environmentId: activeEnv,
                        threadId: targetThreadId,
                        text: trimmed,
                        dispatchMode: modeName,
                        targetRunId: targetRun,
                        freshContext: false
                    )
                }
                guard store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env else {
                    return
                }
                if quickInput == submittedRaw {
                    quickInput = ""
                }
                statusNote = useSteer ? "Steered." : (thread.isLiveRun ? "Queued." : "Sent.")
            } catch {
                guard store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env,
                      !(error is CancellationError) else {
                    return
                }
                statusNote = error.localizedDescription
            }
        }
    }
}

// MARK: - Cross-Thread Relay & Coordination Popover

private struct CrossThreadRelayPopover: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    enum RelayMode: String, CaseIterable, Identifiable {
        case relayOutput = "Relay Output"
        case watchCoordinate = "Watch & Coordinate"
        var id: Self { self }
    }

    let sourceThread: FfiThreadRow
    let sourceExcerpt: String?
    let visiblePanes: [(slot: Int, thread: FfiThreadRow)]
    let allThreads: [FfiThreadRow]
    let onSent: (String) -> Void

    @State private var targetThreadId: String = ""
    @State private var mode: RelayMode = .relayOutput
    @State private var customNote: String = ""
    @State private var isSending: Bool = false
    @State private var errorMsg: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var candidateTargets: [(id: String, label: String, isLive: Bool)] {
        var result: [(id: String, label: String, isLive: Bool)] = []
        var seen: Set<String> = [sourceThread.id]
        for pane in visiblePanes where !seen.contains(pane.thread.id) {
            seen.insert(pane.thread.id)
            result.append((pane.thread.id, "P\(pane.slot + 1): \(pane.thread.title)", pane.thread.isLiveRun))
        }
        for t in allThreads.prefix(15) where !seen.contains(t.id) {
            seen.insert(t.id)
            result.append((t.id, t.title, t.isLiveRun))
        }
        return result
    }

    private var composedPreview: String {
        switch mode {
        case .relayOutput:
            return MultiPaneCrossThreadComposer.buildRelayMessage(
                sourceThreadId: sourceThread.id,
                sourceTitle: sourceThread.title,
                sourceBranch: sourceThread.branch,
                excerpt: sourceExcerpt,
                customNote: customNote
            )
        case .watchCoordinate:
            return MultiPaneCrossThreadComposer.buildWatchInstruction(
                sourceThreadId: sourceThread.id,
                sourceTitle: sourceThread.title,
                followUpGoal: customNote
            )
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.triangle.swap")
                    .foregroundStyle(theme.accent)
                Text("Cross-Thread Interaction")
                    .font(.system(size: 13, weight: .semibold))
            }

            Text("From: \(sourceThread.title)")
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)

            Picker("Mode", selection: $mode) {
                ForEach(RelayMode.allCases) { m in
                    Text(m.rawValue).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)

            if candidateTargets.isEmpty {
                Text("No other active threads available as target.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Picker("Target Thread", selection: $targetThreadId) {
                    ForEach(candidateTargets, id: \.id) { cand in
                        Text(cand.label).tag(cand.id)
                    }
                }
                .controlSize(.small)

                TextField(
                    mode == .relayOutput
                        ? "Instruction for target thread (optional)…"
                        : "What should target do once this thread completes?",
                    text: $customNote,
                    axis: .vertical
                )
                .lineLimit(2...4)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 12))

                VStack(alignment: .leading, spacing: 4) {
                    Text("Message Preview")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                    ScrollView {
                        Text(composedPreview)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(height: 82)
                    .padding(7)
                    .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }

                if let errorMsg {
                    Text(errorMsg)
                        .font(.caption2)
                        .foregroundStyle(.red)
                }

                HStack {
                    Spacer()
                    Button {
                        dispatchRelay()
                    } label: {
                        if isSending {
                            ProgressView().controlSize(.mini)
                        } else {
                            Label(
                                mode == .relayOutput ? "Relay to Thread" : "Send Watch Directive",
                                systemImage: "paperplane.fill"
                            )
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(isSending || targetThreadId.isEmpty)
                }
            }
        }
        .padding(14)
        .frame(width: 380)
        .onAppear {
            if targetThreadId.isEmpty {
                targetThreadId = candidateTargets.first?.id ?? ""
            }
        }
    }

    private func dispatchRelay() {
        guard !isSending, !targetThreadId.isEmpty else { return }
        let targetId = targetThreadId
        let targetLive = candidateTargets.first(where: { $0.id == targetId })?.isLive ?? false
        let message = composedPreview
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let modeName = targetLive ? "queue_after_active" : "start_immediately"
        let targetLabel = candidateTargets.first(where: { $0.id == targetId })?.label ?? targetId

        isSending = true
        errorMsg = nil
        Task {
            defer { isSending = false }
            do {
                try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                    try core.dispatchCustomMessage(
                        environmentId: activeEnv,
                        threadId: targetId,
                        text: message,
                        dispatchMode: modeName,
                        targetRunId: nil,
                        freshContext: false
                    )
                }
                guard store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env else { return }
                onSent(mode == .relayOutput ? "Relayed to \(targetLabel)" : "Watch sent to \(targetLabel)")
            } catch {
                errorMsg = error.localizedDescription
            }
        }
    }
}
