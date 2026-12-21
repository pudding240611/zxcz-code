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
            HStack(spacing: 8) {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isHeld ? .orange : theme.accent)
                Text("\(queuedRuns.count) queued")
                    .font(.system(size: 11.5, weight: .semibold))
                if isHeld {
                    Text("Paused")
                        .font(.system(size: 10, weight: .medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Color.orange.opacity(0.16), in: Capsule())
                        .foregroundStyle(.orange)
                    Button("Resume") { onResumeQueue() }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(!canAct)
                }
                Spacer()
                Text("⌥↑ Edit · ⌘⇧↩ Steer")
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
                if queuedRuns.count > 3 {
                    Button {
                        withAnimation(.easeOut(duration: 0.14)) { showAll.toggle() }
                    } label: {
                        Text(showAll ? "Show fewer" : "+\(queuedRuns.count - 3) more")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }

            VStack(spacing: 4) {
                ForEach(Array(visibleRuns.enumerated()), id: \.element.runId) { idx, item in
                    let isEditing = editingRunId == item.runId
                    let fullIndex = queuedRuns.firstIndex(where: { $0.runId == item.runId }) ?? idx
                    HStack(spacing: 6) {
                        Text("\(fullIndex + 1).")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.tertiary)
                            .frame(width: 16, alignment: .trailing)

                        if item.freshContext {
                            Text("New")
                                .font(.system(size: 9.5, weight: .semibold))
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(theme.accent.opacity(0.16), in: Capsule())
                                .foregroundStyle(theme.accent)
                        }

                        Text(item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "(attachment)" : item.text.replacingOccurrences(of: "\n", with: " "))
                            .font(.system(size: 11.5))
                            .foregroundStyle(isEditing ? theme.accent : .primary)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        Spacer(minLength: 4)

                        if canAct {
                            if !item.freshContext || activeRunId == nil {
                                Button {
                                    onSteerOrStart(item)
                                } label: {
                                    Image(systemName: "arrow.up.circle.fill")
                                        .font(.system(size: 12))
                                        .foregroundStyle(theme.accent)
                                }
                                .buttonStyle(.plain)
                                .help(activeRunId != nil ? "Steer now (⌘⇧↩)" : "Start now")
                            }

                            if queuedRuns.count > 1 {
                                Button {
                                    onReorder(item, -1)
                                } label: {
                                    Image(systemName: "chevron.up")
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(fullIndex > 0 ? .secondary : .quaternary)
                                }
                                .buttonStyle(.plain)
                                .disabled(fullIndex == 0)
                                .help("Move earlier in queue")

                                Button {
                                    onReorder(item, 1)
                                } label: {
                                    Image(systemName: "chevron.down")
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(fullIndex < queuedRuns.count - 1 ? .secondary : .quaternary)
                                }
                                .buttonStyle(.plain)
                                .disabled(fullIndex >= queuedRuns.count - 1)
                                .help("Move later in queue")
                            }

                            if item.editable {
                                Button {
                                    if isEditing { onCancelEdit() } else { onEdit(item) }
                                } label: {
                                    Image(systemName: isEditing ? "checkmark.circle" : "pencil")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(isEditing ? theme.accent : .secondary)
                                }
                                .buttonStyle(.plain)
                                .help(isEditing ? "Stop editing" : "Edit queued message (⌥↑)")
                            }

                            Button {
                                onCancel(item)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .help("Cancel queued message")
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(
                        isEditing ? theme.accent.opacity(0.10) : theme.bgSubtle.opacity(0.75),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(isEditing ? theme.accent.opacity(0.45) : theme.borderSubtle, lineWidth: 0.7)
                    )
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(colorScheme == .dark ? Color(hex: 0x191A20) : theme.bgSurface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(theme.borderDefault, lineWidth: 0.75))
    }
}
