import SwiftUI

/// Compact `"N queued"` control displayed above the composer whenever the thread has
/// user-queued runs (`queued-run.*` and `queued-message.promote-to-steer`, #266).
struct QueuedRunsControlView: View {
    let queuedRuns: [FfiQueuedRunSummary]
    let activeRunId: String?
    let editingRunId: String?
    let canAct: Bool
    let onSteerOrStart: (FfiQueuedRunSummary) -> Void
    let onEdit: (FfiQueuedRunSummary) -> Void
    let onCancelEdit: () -> Void
    let onReorder: (FfiQueuedRunSummary, Int) -> Void
    let onCancel: (FfiQueuedRunSummary) -> Void
    let onResumeQueue: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var showAll = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isHeld: Bool { queuedRuns.contains(where: \.queueHeld) }
    private var visibleRuns: [FfiQueuedRunSummary] {
        if showAll || queuedRuns.count <= 3 { return queuedRuns }
        return Array(queuedRuns.prefix(3))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: AppSpacing.sm) {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isHeld ? theme.statusWarning : theme.accent)
                Text("\(queuedRuns.count) queued")
                    .font(AppTypography.captionMedium)
                    .foregroundStyle(theme.textPrimary)
                if isHeld {
                    Text("Paused")
                        .font(AppTypography.microSemibold)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(theme.statusWarning.opacity(colorScheme == .dark ? 0.18 : 0.14), in: Capsule())
                        .foregroundStyle(theme.statusWarningText)
                    Button("Resume") { onResumeQueue() }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(!canAct)
                }
                Spacer(minLength: 6)
                Text("⌥↑ Edit · ⌘⇧↩ Steer")
                    .font(AppTypography.micro)
                    .foregroundStyle(theme.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(-1)
                if queuedRuns.count > 3 {
                    Button {
                        withAnimation(.easeOut(duration: 0.14)) { showAll.toggle() }
                    } label: {
                        Text(showAll ? "Show fewer" : "+\(queuedRuns.count - 3) more")
                            .font(AppTypography.captionMedium)
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(.plain)
                }
            }

            VStack(spacing: AppSpacing.xs) {
                ForEach(Array(visibleRuns.enumerated()), id: \.element.runId) { idx, item in
                    let isEditing = editingRunId == item.runId
                    let fullIndex = queuedRuns.firstIndex(where: { $0.runId == item.runId }) ?? idx
                    HStack(spacing: 6) {
                        Text("\(fullIndex + 1).")
                            .font(AppTypography.monoCaption)
                            .foregroundStyle(theme.textSecondary)
                            .frame(width: 16, alignment: .trailing)

                        if item.freshContext {
                            Text("New")
                                .font(AppTypography.microSemibold)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(theme.accentSoft, in: Capsule())
                                .foregroundStyle(theme.accentText)
                        }

                        Text(item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "(attachment)" : item.text.replacingOccurrences(of: "\n", with: " "))
                            .font(AppTypography.callout)
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        Spacer(minLength: 4)

                        if canAct {
                            HStack(spacing: AppSpacing.xxs) {
                                if !item.freshContext || activeRunId == nil {
                                    Button {
                                        onSteerOrStart(item)
                                    } label: {
                                        Image(systemName: "arrow.up.circle.fill")
                                            .font(.system(size: 12))
                                            .foregroundStyle(theme.accent)
                                    }
                                    .buttonStyle(QuietIconButtonStyle(size: 22, cornerRadius: AppRadius.xs))
                                    .accessibilityLabel(activeRunId != nil ? "Steer queued message now" : "Start queued message now")
                                    .help(activeRunId != nil ? "Steer now (⌘⇧↩)" : "Start now")
                                }

                                if queuedRuns.count > 1 {
                                    Button {
                                        onReorder(item, -1)
                                    } label: {
                                        Image(systemName: "chevron.up")
                                            .font(.system(size: 9.5, weight: .semibold))
                                            .foregroundStyle(fullIndex > 0 ? theme.textSecondary : theme.textQuaternary)
                                    }
                                    .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                                    .disabled(fullIndex == 0)
                                    .accessibilityLabel("Move queued message earlier")
                                    .help("Move earlier in queue")

                                    Button {
                                        onReorder(item, 1)
                                    } label: {
                                        Image(systemName: "chevron.down")
                                            .font(.system(size: 9.5, weight: .semibold))
                                            .foregroundStyle(fullIndex < queuedRuns.count - 1 ? theme.textSecondary : theme.textQuaternary)
                                    }
                                    .buttonStyle(QuietIconButtonStyle(size: 20, cornerRadius: AppRadius.xs))
                                    .disabled(fullIndex >= queuedRuns.count - 1)
                                    .accessibilityLabel("Move queued message later")
                                    .help("Move later in queue")
                                }

                                if item.editable {
                                    Button {
                                        if isEditing { onCancelEdit() } else { onEdit(item) }
                                    } label: {
                                        Image(systemName: isEditing ? "checkmark.circle" : "pencil")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(isEditing ? theme.accent : theme.textSecondary)
                                    }
                                    .buttonStyle(QuietIconButtonStyle(isActive: isEditing, size: 22, cornerRadius: AppRadius.xs))
                                    .accessibilityLabel(isEditing ? "Stop editing queued message" : "Edit queued message")
                                    .help(isEditing ? "Stop editing" : "Edit queued message (⌥↑)")
                                }

                                Button {
                                    onCancel(item)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(theme.textSecondary)
                                }
                                .buttonStyle(QuietIconButtonStyle(size: 22, cornerRadius: AppRadius.xs))
                                .accessibilityLabel("Cancel queued message")
                                .help("Cancel queued message")
                            }
                        }
                    }
                    .padding(.horizontal, AppSpacing.sm)
                    .padding(.vertical, 4)
                    .background(
                        isEditing ? theme.accentSoft : theme.bgSubtle.opacity(0.65),
                        in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                            .strokeBorder(isEditing ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.75)
                    )
                }
            }
        }
        .padding(.horizontal, AppSpacing.md)
        .padding(.vertical, AppSpacing.sm)
        .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
        )
    }
}
