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
    @State private var hoveredRunId: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var isHeld: Bool { queuedRuns.contains(where: \.queueHeld) }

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
            }

            Group {
                if queuedRuns.count > 3 {
                    ScrollView(.vertical, showsIndicators: true) {
                        queuedRowsList
                    }
                    .frame(maxHeight: 112)
                } else {
                    queuedRowsList
                }
            }
        }
        .padding(.horizontal, AppSpacing.sm)
        .padding(.vertical, 6)
        .background(theme.bgSubtle.opacity(0.45), in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
        )
    }

    private var queuedRowsList: some View {
        VStack(spacing: AppSpacing.xs) {
            ForEach(Array(queuedRuns.enumerated()), id: \.element.runId) { fullIndex, item in
                queuedRowView(item: item, fullIndex: fullIndex)
            }
        }
    }

    @ViewBuilder
    private func queuedRowView(item: FfiQueuedRunSummary, fullIndex: Int) -> some View {
        let isEditing = editingRunId == item.runId
        let showActions = isEditing || hoveredRunId == item.runId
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

            Text(Self.previewText(for: item.text))
                .font(AppTypography.callout)
                .foregroundStyle(theme.textPrimary)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 4)

            if canAct {
                queuedRowActions(item: item, fullIndex: fullIndex, isEditing: isEditing, showActions: showActions)
            }
        }
        .padding(.horizontal, AppSpacing.sm)
        .padding(.vertical, 4)
        .background(
            isEditing ? theme.accentSoft : (showActions ? theme.hover : theme.bgSubtle.opacity(0.65)),
            in: RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                .strokeBorder(isEditing ? theme.accentBorder : theme.hairlineBorder, lineWidth: 0.75)
        )
        .onHover { hovering in
            hoveredRunId = hovering ? item.runId : (hoveredRunId == item.runId ? nil : hoveredRunId)
        }
    }

    @ViewBuilder
    private func queuedRowActions(
        item: FfiQueuedRunSummary,
        fullIndex: Int,
        isEditing: Bool,
        showActions: Bool
    ) -> some View {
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

            if showActions {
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
        .opacity(showActions || fullIndex == 0 ? 1.0 : 0.45)
    }

    private static func previewText(for raw: String) -> String {
        let collapsed = raw
            .replacingOccurrences(of: "`", with: "")
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        return collapsed.isEmpty ? "(attachment)" : collapsed
    }
}
