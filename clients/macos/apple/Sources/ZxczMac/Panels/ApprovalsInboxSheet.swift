import SwiftUI

/// ⌘⇧A Cross-Thread Approvals & Input Inbox across all active projects.
struct ApprovalsInboxSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var pendingThreads: [FfiThreadRow] {
        store.sidebar.threads.filter { !$0.archived && $0.pendingRequestId != nil }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "tray.full.fill")
                    .font(.system(size: 13))
                    .foregroundStyle(theme.statusWarning)
                Text("Approvals & Input Inbox")
                    .font(AppTypography.windowTitle)
                    .foregroundStyle(theme.textPrimary)
                if !pendingThreads.isEmpty {
                    Text("\(pendingThreads.count)")
                        .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                        .foregroundStyle(theme.attentionBadgeFg)
                        .padding(.horizontal, 6.5)
                        .padding(.vertical, 1.5)
                        .background(theme.attentionBadgeBg, in: Capsule())
                }
                Spacer()
                Text("⌘⇧A")
                    .font(AppTypography.monoCaption)
                    .foregroundStyle(theme.textTertiary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                Button {
                    dismiss()
                } label: {
                    Text("Esc")
                        .font(AppTypography.monoCaption)
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.xs, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if pendingThreads.isEmpty {
                ContentUnavailableView(
                    "All Caught Up",
                    systemImage: "checkmark.seal.fill",
                    description: Text("No threads are waiting for approval or user input right now.")
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(pendingThreads, id: \.id) { thread in
                            let req = thread.pendingRequest
                            let kind = req?.kind ?? thread.pendingRequestKind ?? ""
                            let isInput = ["user_input", "user-input", "question"].contains(kind)
                            let canAnswerInline = !isInput
                                && (req?.responseCapability ?? "live") != "user_only"
                                && (req?.id ?? thread.pendingRequestId) != nil
                            HStack(alignment: .top, spacing: 12) {
                                Image(systemName: isInput ? "questionmark.bubble.fill" : "hand.raised.fill")
                                    .font(.system(size: 14))
                                    .foregroundStyle(.orange)
                                    .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text(thread.title)
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .lineLimit(1)
                                        Text(req?.title ?? (isInput ? "Input" : "Approval"))
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(.orange)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1)
                                            .background(Color.orange.opacity(0.14), in: Capsule())
                                    }
                                    HStack(spacing: 6) {
                                        if let proj = store.projectsById[thread.projectId]?.title, !proj.isEmpty {
                                            Text(proj)
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                        }
                                        if let branch = thread.branch, !branch.isEmpty {
                                            Text("· \(branch)")
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(.tertiary)
                                        }
                                    }
                                    if let summary = req?.summary ?? thread.latestMessagePreview, !summary.isEmpty {
                                        Text(summary.replacingOccurrences(of: "\n", with: " "))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }

                                Spacer(minLength: 8)

                                HStack(spacing: 6) {
                                    if canAnswerInline, let reqId = req?.id ?? thread.pendingRequestId {
                                        Button("Deny", role: .destructive) {
                                            store.answerPendingRequest(threadId: thread.id, requestId: reqId, decision: "deny")
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)

                                        Button("Approve") {
                                            store.answerPendingRequest(threadId: thread.id, requestId: reqId, decision: "approve")
                                        }
                                        .buttonStyle(.borderedProminent)
                                        .controlSize(.small)
                                    } else {
                                        Button("Split") {
                                            store.showGridMonitor = false
                                            store.mainDestination = .chat
                                            store.selectSecondaryThread(thread.id)
                                            dismiss()
                                        }
                                        .controlSize(.small)

                                        Button("Jump & Resolve") {
                                            store.showGridMonitor = false
                                            store.mainDestination = .chat
                                            store.selectThread(thread.id)
                                            dismiss()
                                        }
                                        .buttonStyle(.borderedProminent)
                                        .controlSize(.small)
                                    }
                                }
                            }
                            .padding(12)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(Color.orange.opacity(0.28), lineWidth: 0.8)
                            )
                        }
                    }
                    .padding(16)
                }
            }
        }
        .frame(width: 580, height: 420)
        .background(theme.canvas)
        .tint(theme.accent)
    }
}
