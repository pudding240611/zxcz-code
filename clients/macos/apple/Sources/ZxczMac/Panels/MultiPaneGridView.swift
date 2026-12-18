import SwiftUI

/// 2x2 Multi-Pane Grid Monitor: watch up to 4 concurrent agent threads side-by-side,
/// handle approvals, send quick follow-ups, and jump straight into any thread.
struct MultiPaneGridView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openWindow) private var openWindow

    @State private var pinnedSlotIds: [Int: String] = [:]
    @State private var gridColumns: Int = 2

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var candidateThreads: [FfiThreadRow] {
        let nonArchived = store.sidebar.threads.filter { !$0.archived }
        // Priority: pending approvals/input -> live runs -> unread -> most recently updated
        return nonArchived.sorted { a, b in
            let scoreA = (a.pendingRequestId != nil ? 4 : 0) + (a.isLiveRun ? 2 : 0) + (a.isUnread ? 1 : 0)
            let scoreB = (b.pendingRequestId != nil ? 4 : 0) + (b.isLiveRun ? 2 : 0) + (b.isUnread ? 1 : 0)
            if scoreA != scoreB { return scoreA > scoreB }
            return (a.updatedAt ?? "") > (b.updatedAt ?? "")
        }
    }

    private func resolvedThread(
        for slot: Int,
        autoPool: [FfiThreadRow]
    ) -> FfiThreadRow? {
        if let pinnedId = pinnedSlotIds[slot],
           let found = store.threadsById[pinnedId],
           !found.archived {
            return found
        }
        let autoIndex = (0..<slot).filter { pinnedSlotIds[$0] == nil }.count
        return autoIndex < autoPool.count ? autoPool[autoIndex] : nil
    }

    var body: some View {
        let candidates = candidateThreads
        let usedPinnedIds = Set(pinnedSlotIds.values)
        let autoPool = candidates.filter { !usedPinnedIds.contains($0.id) }
        let counts = candidates.reduce(into: (live: 0, pending: 0)) { acc, t in
            if t.isLiveRun { acc.live += 1 }
            if t.pendingRequestId != nil { acc.pending += 1 }
        }
        let liveCount = counts.live
        let pendingCount = counts.pending
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Label("Multi-Pane Monitor", systemImage: "square.grid.2x2")
                    .font(.system(size: 14, weight: .semibold))
                if liveCount > 0 {
                    Label("\(liveCount) running", systemImage: "bolt.fill")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(theme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(theme.accent.opacity(0.12), in: Capsule())
                }
                if pendingCount > 0 {
                    Label("\(pendingCount) needs attention", systemImage: "exclamationmark.triangle.fill")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.orange)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.orange.opacity(0.12), in: Capsule())
                }
                Spacer()
                Picker("Layout", selection: $gridColumns) {
                    Text("2×2").tag(2)
                    Text("3-Col").tag(3)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 110)
                .controlSize(.small)

                Button("Reset Auto") {
                    pinnedSlotIds.removeAll()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(pinnedSlotIds.isEmpty)

                Button {
                    store.showGridMonitor = false
                } label: {
                    Label("Back to Chat", systemImage: "xmark")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(theme.bgSidebar)

            Divider().opacity(0.6)

            let slotCount = gridColumns == 3 ? 6 : 4
            let columns = Array(repeating: GridItem(.flexible(), spacing: 12), count: gridColumns)

            ScrollView {
                LazyVGrid(columns: columns, spacing: 12) {
                    ForEach(0..<slotCount, id: \.self) { slot in
                        let slotThread = resolvedThread(for: slot, autoPool: autoPool)
                        GridThreadCard(
                            slot: slot,
                            thread: slotThread,
                            allThreads: candidates,
                            projectTitle: { pid in
                                store.projectsById[pid]?.title ?? "Project"
                            },
                            onPickThread: { tid in
                                pinnedSlotIds[slot] = tid
                            },
                            onFocusChat: { tid in
                                store.showGridMonitor = false
                                store.mainDestination = .chat
                                store.selectThread(tid)
                            },
                            onOpenWindow: { t in
                                openWindow(
                                    id: "thread-window",
                                    value: ThreadWindowRef(
                                        threadId: t.id,
                                        title: t.title,
                                        environmentId: store.activeProfile?.environmentId
                                    )
                                )
                            }
                        )
                        .id(slotThread?.id ?? "empty-\(slot)")
                    }
                }
                .padding(14)
            }
            .background(theme.bgApp)
        }
    }
}

private struct GridThreadCard: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let slot: Int
    let thread: FfiThreadRow?
    let allThreads: [FfiThreadRow]
    let projectTitle: (String) -> String
    let onPickThread: (String) -> Void
    let onFocusChat: (String) -> Void
    let onOpenWindow: (FfiThreadRow) -> Void

    @State private var quickInput = ""
    @State private var isSending = false
    @State private var statusNote: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let thread {
                // Header
                HStack(spacing: 8) {
                    Circle()
                        .fill(statusColor(for: thread))
                        .frame(width: 8, height: 8)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(thread.title)
                            .font(.system(size: 13, weight: .semibold))
                            .lineLimit(1)
                        HStack(spacing: 6) {
                            Text(projectTitle(thread.projectId))
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(.secondary)
                            if let branch = thread.branch, !branch.isEmpty {
                                Text("· \(branch)")
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundStyle(.tertiary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    Spacer(minLength: 4)

                    Menu {
                        ForEach(allThreads.prefix(20), id: \.id) { cand in
                            Button(cand.title) {
                                onPickThread(cand.id)
                            }
                        }
                    } label: {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .help("Switch thread in this slot")

                    Button {
                        onOpenWindow(thread)
                    } label: {
                        Image(systemName: "macwindow.badge.plus")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Open in New Window")

                    Button {
                        onFocusChat(thread.id)
                    } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.accent)
                    }
                    .buttonStyle(.plain)
                    .help("Focus in Chat")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(theme.bgSidebar.opacity(0.7))

                Divider().opacity(0.5)

                // Pending approval / input alert bar
                if let reqId = thread.pendingRequestId {
                    let kind = thread.pendingRequestKind ?? ""
                    let isInput = ["user_input", "user-input", "question"].contains(kind)
                    let canQuickApprove = ["command", "file-read", "file-change", "permission"].contains(kind)
                    HStack(spacing: 8) {
                        Image(systemName: isInput ? "questionmark.bubble.fill" : "hand.raised.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.orange)
                        Text(isInput ? "Waiting for input" : "Approval required")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.orange)
                        Spacer()
                        if canQuickApprove {
                            Button("Approve") {
                                quickApprove(threadId: thread.id, requestId: reqId)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.mini)
                        }
                        Button("Open") {
                            onFocusChat(thread.id)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Color.orange.opacity(0.10))
                    Divider().opacity(0.4)
                }

                // Body preview
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Text(thread.isLiveRun ? "Running…" : thread.status.capitalized)
                            .font(.system(size: 10.5, weight: .semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(statusColor(for: thread).opacity(0.14), in: Capsule())
                            .foregroundStyle(statusColor(for: thread))
                        Text("\(thread.visibleItemCount) items")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.tertiary)
                        Spacer()
                        if thread.isLiveRun {
                            Circle()
                                .fill(theme.doneGreen)
                                .frame(width: 6.5, height: 6.5)
                        }
                    }

                    Text(thread.latestMessagePreview ?? "No recent messages yet.")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .lineLimit(6)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

                    if let statusNote {
                        Text(statusNote)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(12)
                .frame(minHeight: 135, alignment: .topLeading)

                Divider().opacity(0.5)

                // Quick follow-up composer
                HStack(spacing: 6) {
                    TextField(thread.isLiveRun ? "Steer / follow-up…" : "Send message…", text: $quickInput)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .disabled(isSending)
                        .onSubmit { sendQuickFollowUp(thread: thread) }
                    Button {
                        sendQuickFollowUp(thread: thread)
                    } label: {
                        if isSending {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.up.circle.fill")
                                .font(.system(size: 15))
                                .foregroundStyle(quickInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color.secondary.opacity(0.4) : theme.accent)
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(isSending || quickInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(theme.bgSidebar.opacity(0.4))
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "plus.rectangle.on.rectangle")
                        .font(.system(size: 20))
                        .foregroundStyle(.tertiary)
                    Text("Empty Monitor Slot")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if !allThreads.isEmpty {
                        Menu("Assign Thread") {
                            ForEach(allThreads.prefix(15), id: \.id) { cand in
                                Button(cand.title) { onPickThread(cand.id) }
                            }
                        }
                        .controlSize(.small)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 230)
            }
        }
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(thread?.pendingRequestId != nil ? Color.orange.opacity(0.55) : theme.borderSubtle, lineWidth: thread?.pendingRequestId != nil ? 1.2 : 0.7)
        )
    }

    private func statusColor(for thread: FfiThreadRow) -> Color {
        if thread.pendingRequestId != nil { return .orange }
        if thread.isLiveRun { return theme.accent }
        if thread.isUnread { return .blue }
        return theme.doneGreen
    }

    private func quickApprove(threadId: String, requestId: String) {
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        Task {
            do {
                _ = try await store.callRpc(
                    "orchestration.dispatchCommand",
                    payload: [
                        "type": "runtime-request.respond",
                        "commandId": "cmd:\(UUID().uuidString.lowercased())",
                        "threadId": threadId,
                        "requestId": requestId,
                        "decision": "accept",
                    ],
                    environmentId: env,
                    on: generation
                )
                statusNote = "Approved."
            } catch {
                statusNote = error.localizedDescription
            }
        }
    }

    private func sendQuickFollowUp(thread: FfiThreadRow) {
        guard !isSending else { return }
        let submittedRaw = quickInput
        let trimmed = submittedRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let targetThreadId = thread.id
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let dispatchMode: [String: Any] = thread.isLiveRun
            ? ["type": "queue_after_active"]
            : ["type": "start_immediately"]
        isSending = true
        statusNote = nil
        Task {
            defer { isSending = false }
            do {
                _ = try await store.callRpc(
                    "orchestration.dispatchCommand",
                    payload: [
                        "type": "message.dispatch",
                        "createdBy": "user",
                        "creationSource": "web",
                        "commandId": "cmd:\(UUID().uuidString.lowercased())",
                        "threadId": targetThreadId,
                        "messageId": "msg:\(UUID().uuidString.lowercased())",
                        "text": trimmed,
                        "attachments": [],
                        "dispatchMode": dispatchMode,
                    ],
                    environmentId: env,
                    on: generation
                )
                guard store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env else {
                    return
                }
                if quickInput == submittedRaw {
                    quickInput = ""
                }
                statusNote = "Sent."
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
