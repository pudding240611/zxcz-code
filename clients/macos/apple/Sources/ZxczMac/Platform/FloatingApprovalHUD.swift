import AppKit
import SwiftUI

private final class NonActivatingApprovalPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    // Block accidental Escape / Cmd+W from silently dismissing an active approval HUD.
    override func cancelOperation(_ sender: Any?) {}
    override func performClose(_ sender: Any?) {}
}

/// Space-spanning floating approval HUD (`NSPanel` with `.nonactivatingPanel` + `.canJoinAllSpaces`)
/// toggled via `MacPreferences.shared.enableFloatingApprovalHud`.
/// Uses FIFO pinning so background approvals never jump under the cursor mid-click.
@MainActor
final class FloatingApprovalHUDController {
    static let shared = FloatingApprovalHUDController()

    private var panel: NonActivatingApprovalPanel?
    private var snoozedRequestIds: Set<String> = []
    private var pinnedRequestId: String?
    private weak var boundStore: ClientStore?

    func sync(store: ClientStore) {
        boundStore = store
        guard MacPreferences.shared.enableFloatingApprovalHud else {
            hide()
            return
        }

        let pending = Self.orderedPendingThreads(in: store)
        let activeRequestIds = Set(pending.compactMap { $0.pendingRequest?.id ?? $0.pendingRequestId })
        snoozedRequestIds = snoozedRequestIds.intersection(activeRequestIds)

        let visible = pending.filter { thread in
            guard let reqId = thread.pendingRequest?.id ?? thread.pendingRequestId else { return false }
            if snoozedRequestIds.contains(reqId) { return false }
            // Hide HUD when the user is already actively viewing this exact thread in a focused zxcz Code window.
            if NSApp.isActive,
               !store.showGridMonitor,
               store.mainDestination == .chat,
               (store.selectedThreadId == thread.id || store.secondaryThreadId == thread.id) {
                return false
            }
            return true
        }

        guard !visible.isEmpty else {
            pinnedRequestId = nil
            hide()
            return
        }

        if let pinned = pinnedRequestId,
           !visible.contains(where: { ($0.pendingRequest?.id ?? $0.pendingRequestId) == pinned }) {
            pinnedRequestId = nil
        }
        if pinnedRequestId == nil {
            pinnedRequestId = visible.first.flatMap { $0.pendingRequest?.id ?? $0.pendingRequestId }
        }

        showOrUpdate(store: store, visibleThreads: visible)
    }

    func hide() {
        panel?.orderOut(nil)
    }

    private func snoozeCurrent(requestId: String) {
        snoozedRequestIds.insert(requestId)
        if pinnedRequestId == requestId {
            pinnedRequestId = nil
        }
        if let store = boundStore {
            sync(store: store)
        }
    }

    private func stepSelection(delta: Int) {
        guard let store = boundStore else { return }
        let visible = Self.orderedPendingThreads(in: store).filter { thread in
            guard let reqId = thread.pendingRequest?.id ?? thread.pendingRequestId else { return false }
            return !snoozedRequestIds.contains(reqId)
        }
        guard visible.count > 1 else { return }
        let ids = visible.compactMap { $0.pendingRequest?.id ?? $0.pendingRequestId }
        let currentIdx = pinnedRequestId.flatMap { ids.firstIndex(of: $0) } ?? 0
        let nextIdx = (currentIdx + delta + ids.count) % ids.count
        pinnedRequestId = ids[nextIdx]
        sync(store: store)
    }

    private func showOrUpdate(store: ClientStore, visibleThreads: [FfiThreadRow]) {
        let currentIndex = pinnedRequestId.flatMap { pid in
            visibleThreads.firstIndex(where: { ($0.pendingRequest?.id ?? $0.pendingRequestId) == pid })
        } ?? 0
        let thread = visibleThreads[min(currentIndex, visibleThreads.count - 1)]
        let projectTitle = store.projectsById[thread.projectId]?.title

        let rootView = FloatingApprovalHUDView(
            thread: thread,
            projectTitle: projectTitle,
            currentIndex: currentIndex,
            totalCount: visibleThreads.count,
            onStep: { [weak self] delta in
                self?.stepSelection(delta: delta)
            },
            onAnswer: { [weak self, weak store] decision in
                guard let store,
                      let reqId = thread.pendingRequest?.id ?? thread.pendingRequestId else { return }
                store.answerPendingRequest(threadId: thread.id, requestId: reqId, decision: decision)
                self?.pinnedRequestId = nil
                self?.sync(store: store)
            },
            onOpenThread: { [weak self, weak store] in
                guard let store else { return }
                NSApp.activate(ignoringOtherApps: true)
                store.showGridMonitor = false
                store.mainDestination = .chat
                _ = store.selectThread(thread.id)
                self?.hide()
            },
            onSnooze: { [weak self] in
                guard let reqId = thread.pendingRequest?.id ?? thread.pendingRequestId else { return }
                self?.snoozeCurrent(requestId: reqId)
            }
        )

        if let existing = panel {
            existing.contentViewController = NSHostingController(rootView: rootView)
            if !existing.isVisible {
                positionTopRight(existing)
                existing.orderFrontRegardless()
            }
            return
        }

        let newPanel = NonActivatingApprovalPanel(
            contentRect: NSRect(x: 0, y: 0, width: 390, height: 158),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        newPanel.isFloatingPanel = true
        newPanel.becomesKeyOnlyIfNeeded = true
        newPanel.hidesOnDeactivate = false
        newPanel.level = .floating
        newPanel.backgroundColor = .clear
        newPanel.isOpaque = false
        newPanel.hasShadow = true
        newPanel.isMovableByWindowBackground = true
        newPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        newPanel.contentViewController = NSHostingController(rootView: rootView)
        positionTopRight(newPanel)
        newPanel.orderFrontRegardless()
        panel = newPanel
    }

    private func positionTopRight(_ panel: NSPanel) {
        let screen = NSScreen.main ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else { return }
        let size = panel.frame.size
        let x = visible.maxX - size.width - 18
        let y = visible.maxY - size.height - 18
        panel.setFrameOrigin(NSPoint(x: x, y: y))
    }

    private static func orderedPendingThreads(in store: ClientStore) -> [FfiThreadRow] {
        store.sidebar.threads
            .filter { !$0.archived && ($0.pendingRequest != nil || $0.pendingRequestId != nil) }
            .sorted { a, b in
                // FIFO: oldest waiting request stays pinned first so newer background ones never steal clicks.
                let aTime = a.updatedAt ?? ""
                let bTime = b.updatedAt ?? ""
                if aTime != bTime { return aTime < bTime }
                return a.id < b.id
            }
    }
}

private struct FloatingApprovalHUDView: View {
    @Environment(\.colorScheme) private var colorScheme
    let thread: FfiThreadRow
    let projectTitle: String?
    let currentIndex: Int
    let totalCount: Int
    let onStep: (Int) -> Void
    let onAnswer: (String) -> Void
    let onOpenThread: () -> Void
    let onSnooze: () -> Void

    @State private var latchedRequestId: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var requestId: String { thread.pendingRequest?.id ?? thread.pendingRequestId ?? thread.id }
    private var kind: String { thread.pendingRequest?.kind ?? thread.pendingRequestKind ?? "" }
    private var isInput: Bool { ["user_input", "user-input", "question"].contains(kind) }
    private var canAnswerInline: Bool {
        !isInput && (thread.pendingRequest?.responseCapability ?? "live") != "user_only" && (thread.pendingRequest?.id ?? thread.pendingRequestId) != nil
    }
    private var isLatched: Bool { latchedRequestId == requestId }

    var body: some View {
        let req = thread.pendingRequest
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: isInput ? "questionmark.bubble.fill" : "hand.raised.fill")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(theme.statusWarning)
                Text(req?.title ?? (isInput ? "Input Needed" : "Approval Needed"))
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(1)

                if totalCount > 1 {
                    HStack(spacing: 3) {
                        Button { onStep(-1) } label: {
                            Image(systemName: "chevron.left").font(.system(size: 9, weight: .semibold))
                        }
                        .buttonStyle(.plain)
                        Text("\(currentIndex + 1)/\(totalCount)")
                            .font(AppTypography.microSemibold.monospacedDigit())
                        Button { onStep(1) } label: {
                            Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                        }
                        .buttonStyle(.plain)
                    }
                    .foregroundStyle(theme.statusWarningText)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(theme.statusWarning.opacity(0.16), in: Capsule())
                }

                Spacer(minLength: 4)

                Button {
                    onSnooze()
                } label: {
                    Image(systemName: "eye.slash")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(theme.textTertiary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                .help("Hide HUD for this request (remains in Approvals Inbox)")
            }

            HStack(spacing: 5) {
                Text(thread.title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(1)
                if let projectTitle, !projectTitle.isEmpty {
                    Text("· \(projectTitle)")
                        .font(AppTypography.caption)
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(1)
                }
            }

            if let summary = req?.summary ?? thread.latestMessagePreview, !summary.isEmpty {
                ScrollView(.vertical, showsIndicators: true) {
                    Text(summary)
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 48)
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                        .strokeBorder(theme.hairlineBorder, lineWidth: 0.7)
                )
            }

            HStack(spacing: 6) {
                Button("Open Thread") {
                    onOpenThread()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Spacer()

                if canAnswerInline {
                    Button("Deny", role: .destructive) {
                        guard !isLatched else { return }
                        latchedRequestId = requestId
                        onAnswer("deny")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isLatched)

                    Button("Approve") {
                        guard !isLatched else { return }
                        latchedRequestId = requestId
                        onAnswer("approve")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(isLatched)
                }
            }
        }
        .padding(12)
        .frame(width: 390)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(theme.elevated.opacity(0.97))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(theme.statusWarning.opacity(0.45), lineWidth: 1.0)
        )
        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.50 : 0.20), radius: 18, y: 8)
        .onChange(of: requestId) { _, _ in
            latchedRequestId = nil
        }
    }
}
