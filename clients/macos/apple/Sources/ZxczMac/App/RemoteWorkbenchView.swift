import SwiftUI

enum WorkbenchSession: String, CaseIterable, Identifiable {
    case primary, secondary
    var id: Self { self }
    var label: LocalizedStringKey { self == .primary ? "Session 1" : "Session 2" }
}

private enum SessionSurface: String, CaseIterable, Identifiable {
    case conversation, changes
    var id: Self { self }
    var label: LocalizedStringKey { self == .conversation ? "Conversation" : "Changes" }
}

struct RemoteWorkbenchView: View {
    @Environment(ClientStore.self) private var store
    @Binding var compactSession: WorkbenchSession
    @State private var primarySurface: SessionSurface = .conversation
    @State private var secondarySurface: SessionSurface = .conversation
    @State private var primaryFileID: DiffFileID?
    @State private var secondaryFileID: DiffFileID?

    var body: some View {
        VStack(spacing: 0) {
            if let message = store.errorBanner {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                    Text(message).font(.callout).lineLimit(2)
                    Spacer()
                    Button("Reconnect") { store.reconnectNow() }
                        .controlSize(.small)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 9)
                .background(.orange.opacity(0.1))
            }

            GeometryReader { geometry in
                if store.secondaryThreadId == nil {
                    pane(.primary)
                } else if geometry.size.width >= 840 {
                    HStack(spacing: 0) {
                        pane(.primary)
                        Divider()
                        pane(.secondary)
                    }
                } else {
                    VStack(spacing: 0) {
                        Picker("Visible session", selection: $compactSession) {
                            ForEach(WorkbenchSession.allCases) { lane in
                                Text(lane.label).tag(lane)
                            }
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .frame(maxWidth: 260)
                        .padding(10)
                        .frame(maxWidth: .infinity)
                        .background(.bar)
                        Divider()
                        pane(compactSession)
                    }
                }
            }
        }
        .onChange(of: store.selectedThreadId) { _, _ in
            primarySurface = .conversation
            primaryFileID = nil
            compactSession = .primary
        }
        .onChange(of: store.secondaryThreadId) { _, value in
            secondarySurface = .conversation
            secondaryFileID = nil
            compactSession = value == nil ? .primary : .secondary
        }
    }

    private func pane(_ lane: WorkbenchSession) -> some View {
        WorkspaceSessionPane(
            lane: lane,
            surface: lane == .primary ? $primarySurface : $secondarySurface,
            selectedFileID: lane == .primary ? $primaryFileID : $secondaryFileID
        )
            .id(lane)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct WorkspaceSessionPane: View {
    @Environment(ClientStore.self) private var store
    let lane: WorkbenchSession
    @Binding var surface: SessionSurface
    @Binding var selectedFileID: DiffFileID?

    private var isPrimary: Bool { lane == .primary }
    private var thread: FfiThreadDetailViewModel? { isPrimary ? store.activeThread : store.secondaryThread }
    private var threadId: String? { isPrimary ? store.selectedThreadId : store.secondaryThreadId }
    private var draft: ComposerDraftState { isPrimary ? store.composer : store.secondaryComposer }
    private var diff: FfiParsedDiff? { isPrimary ? store.activeDiff : store.secondaryDiff }
    private var isLoadingDiff: Bool { isPrimary ? store.isLoadingDiff : store.isLoadingSecondaryDiff }

    private var canAct: Bool {
        guard case .live = store.connectionState, let thread, case .live = thread.status,
              let origin = draft.visit?.origin, origin.thread == thread.threadId,
              origin.thread == threadId, origin.environment == store.activeProfile?.environmentId else { return false }
        return true
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            if !isPrimary, let error = store.secondaryError {
                Label(error, systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
            }
            if let thread, let visit = draft.visit {
                sessionBody(thread, visit: visit)
            } else if threadId != nil {
                if case .live = store.connectionState {
                    ProgressView("Loading conversation…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView("Conversation Unavailable", systemImage: "wifi.slash",
                                           description: Text("Waiting for the paired server."))
                }
            } else {
                ContentUnavailableView("Select a Conversation", systemImage: "bubble.left.and.bubble.right",
                                       description: Text("Open a conversation from the sidebar."))
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .onChange(of: surface, initial: true) { _, value in
            if value == .changes, canAct, diff == nil, !isLoadingDiff { refreshDiff() }
        }
        .onChange(of: canAct) { _, value in
            if value, surface == .changes, diff == nil, !isLoadingDiff { refreshDiff() }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                Image(systemName: "server.rack").foregroundStyle(.secondary)
                Text(verbatim: store.activeProfile?.label ?? "—")
                    .lineLimit(1)
                Text(lane.label).foregroundStyle(.secondary)
                Spacer(minLength: 4)
                if !isPrimary {
                    let generation = store.connectionGeneration
                    let expectedThreadId = threadId
                    Button {
                        guard store.connectionGeneration == generation,
                              store.secondaryThreadId == expectedThreadId else { return }
                        store.selectSecondaryThread(nil)
                    } label: {
                        Label("Close Second Session", systemImage: "xmark")
                            .labelStyle(.iconOnly)
                    }
                    .buttonStyle(.borderless)
                    .help("Close Second Session")
                }
            }
            .font(.caption)

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let title = thread?.title, !title.isEmpty {
                    Text(verbatim: title)
                        .font(.title3.weight(.semibold))
                        .lineLimit(1)
                        .accessibilityAddTraits(.isHeader)
                } else {
                    Text("Conversation")
                        .font(.title3.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                }
                Spacer(minLength: 6)
                status
            }

            HStack(spacing: 8) {
                modelLabel
                Spacer(minLength: 3)
                Picker("Session view", selection: $surface) {
                    ForEach(SessionSurface.allCases) { item in
                        Text(item.label).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .controlSize(.small)
                .fixedSize()
                .disabled(thread == nil)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(.bar)
    }

    @ViewBuilder
    private var status: some View {
        Group {
            if !canAct {
                Label(thread == nil ? "Waiting" : "Not Live", systemImage: "clock")
                    .foregroundStyle(.secondary)
            } else if !(thread?.pendingRequests.isEmpty ?? true) {
                Label("Needs Attention", systemImage: "hand.raised")
                    .foregroundStyle(.orange)
            } else if thread?.activeRunId != nil {
                Label("Active Run", systemImage: "bolt")
                    .foregroundStyle(Color.accentColor)
            } else {
                Label("Ready", systemImage: "circle")
                    .foregroundStyle(.secondary)
            }
        }
        .font(.caption)
        .lineLimit(1)
    }

    @ViewBuilder
    private var modelLabel: some View {
        let visit = draft.visit
        if isPrimary, let thread, let visit {
            Menu {
                ForEach(store.providers.filter { $0.enabled && !$0.models.isEmpty }, id: \.instanceId) { provider in
                    Section(provider.displayName) {
                        ForEach(provider.models, id: \.slug) { model in
                            Button(model.name) {
                                guard owns(visit), canAct else { return }
                                store.setActiveThreadModel(providerInstanceId: provider.instanceId, driver: provider.driver, model: model.slug)
                            }
                        }
                    }
                }
                Divider()
                Button(thread.interactionMode == "plan" ? "Use Default Mode" : "Use Plan Mode") {
                    guard owns(visit), canAct else { return }
                    store.setActiveThreadInteractionMode(thread.interactionMode == "plan" ? "default" : "plan")
                }
            } label: {
                Text(thread.modelLabel ?? "Select Model").font(.caption).lineLimit(1)
            }
            .menuStyle(.borderlessButton)
            .disabled(!canAct)
        } else if let model = thread?.modelLabel {
            Text(verbatim: model)
                .font(.caption)
                .lineLimit(1)
                .foregroundStyle(.secondary)
        }
    }

    private func sessionBody(_ thread: FfiThreadDetailViewModel, visit: ComposerDraftState.Visit) -> some View {
        let generation = store.connectionGeneration
        return VStack(spacing: 0) {
            if !canAct || (surface == .conversation && thread.hasMoreHistory) {
                HStack {
                    if !canAct { Text("Not live. Actions are paused.") }
                    Spacer()
                    if surface == .conversation && thread.hasMoreHistory { Text("Recent messages") }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
            }

            switch surface {
            case .conversation:
                TranscriptTableView(rows: thread.rows, renderMarkdown: { id, text in
                    store.renderMarkdown(itemId: id, text: text)
                })
                .id(visit)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .changes:
                InlineThreadChanges(
                    diff: diff, isLoading: isLoadingDiff, canRefresh: canAct,
                    refresh: { if owns(visit) { refreshDiff() } },
                    selectedFileID: $selectedFileID
                )
                .id(visit)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            if thread.pendingRequests.count > 1 {
                ScrollView {
                    VStack(spacing: 8) {
                        ForEach(thread.pendingRequests, id: \.requestId) { request in
                            approval(request, visit: visit, generation: generation)
                        }
                    }
                }
                .frame(maxHeight: 150)
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
            } else if let request = thread.pendingRequests.first {
                approval(request, visit: visit, generation: generation)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
            }

            composer(visit, runId: thread.activeRunId)
        }
    }

    private func approval(_ request: FfiPendingRequestCard, visit: ComposerDraftState.Visit, generation: UUID) -> some View {
        ApprovalBannerView(request: request, enabled: canAct) { decision, feedback in
            guard owns(visit), canAct, store.connectionGeneration == generation else { return }
            if isPrimary {
                store.respondApproval(threadId: request.threadId, requestId: request.requestId,
                                      decision: decision, feedback: feedback, on: generation)
            } else {
                store.respondSecondaryApproval(threadId: request.threadId, requestId: request.requestId,
                                               decision: decision, feedback: feedback, on: generation)
            }
        }
        .id(request.requestId)
    }

    private func composer(_ visit: ComposerDraftState.Visit, runId: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            ComposerTextView(
                text: Binding(
                    get: { owns(visit) ? draft.text : "" },
                    set: { text in
                        guard owns(visit) else { return }
                        if isPrimary { store.editDraft(text, on: visit) }
                        else { store.editSecondaryDraft(text, on: visit) }
                    }
                ),
                isEditable: !draft.isSending,
                onSubmit: { send(visit) }
            )
            .id(visit)
            .frame(minHeight: 44, maxHeight: 102)
            HStack {
                Text(draft.isSending ? "Waiting for confirmation" : "↩ Send · ⇧↩ New line")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                if let runId {
                    Button(role: .destructive) {
                        guard owns(visit), canAct, thread?.activeRunId == runId else { return }
                        if isPrimary { store.interruptActiveRun() }
                        else { store.interruptSecondaryRun(on: visit, runId: runId) }
                    } label: {
                        Label("Stop", systemImage: "stop.fill")
                    }
                    .disabled(!canAct)
                }
                Button {
                    send(visit)
                } label: {
                    Label(runId == nil ? "Send" : "Steer", systemImage: "arrow.up")
                }
                .buttonStyle(.borderedProminent)
                .disabled(!canAct || draft.isSending || draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .controlSize(.small)
            .padding(.horizontal, 5)
        }
        .padding(8)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor), lineWidth: 1))
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func owns(_ visit: ComposerDraftState.Visit) -> Bool {
        draft.visit == visit && threadId == visit.origin.thread &&
            store.activeProfile?.environmentId == visit.origin.environment
    }

    private func send(_ visit: ComposerDraftState.Visit) {
        guard owns(visit), canAct else { return }
        if isPrimary { store.sendCurrentMessage(on: visit) }
        else { store.sendSecondaryMessage(on: visit) }
    }

    private func refreshDiff() {
        if isPrimary { store.refreshActiveDiff() }
        else { store.refreshSecondaryDiff() }
    }
}
