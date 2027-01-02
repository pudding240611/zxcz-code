import SwiftUI

struct ThreadFamilyNode: Identifiable, Hashable {
    let id: String
    let title: String
    let status: String
    let relationship: String?
    let model: String?
    let isCurrent: Bool
}

struct ThreadFamilySheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    let threadId: String
    var isSecondary: Bool = false

    @State private var nodes: [ThreadFamilyNode] = []
    @State private var isLoading = true
    @State private var errorMsg: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                        .fill(theme.bgSubtle)
                        .frame(width: 26, height: 26)
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                    Image(systemName: "person.2")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                Text("Subagents & Thread Family")
                    .font(AppTypography.windowTitle)
                    .foregroundStyle(theme.textPrimary)
                if !nodes.isEmpty {
                    Text("\(nodes.count)")
                        .font(AppTypography.micro.monospacedDigit())
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(theme.bgSubtle, in: Capsule())
                }
                Spacer()
                Button {
                    loadFamily()
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 26, cornerRadius: AppRadius.sm))
                .disabled(isLoading)
                .help("Refresh thread family")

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

            Group {
                if isLoading {
                    ProgressView("Loading thread family…")
                        .controlSize(.small)
                        .foregroundStyle(theme.textSecondary)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let errorMsg {
                    ContentUnavailableView("Unable to Load Family", systemImage: "exclamationmark.triangle", description: Text(errorMsg))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if nodes.isEmpty {
                    ContentUnavailableView("No Subagents", systemImage: "person.2", description: Text("This thread has no parent or child subagent threads yet."))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 4) {
                            ForEach(nodes) { node in
                                HStack(spacing: 10) {
                                    Circle()
                                        .fill(statusColor(node.status))
                                        .frame(width: 7, height: 7)
                                    VStack(alignment: .leading, spacing: 2.5) {
                                        HStack(spacing: 6) {
                                            Text(node.title)
                                                .font(node.isCurrent ? AppTypography.rowTitleActive : AppTypography.rowTitle)
                                                .foregroundStyle(theme.textPrimary)
                                                .lineLimit(1)
                                            if node.isCurrent {
                                                Text("Current")
                                                    .font(AppTypography.microSemibold)
                                                    .foregroundStyle(theme.accentText)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1.5)
                                                    .background(theme.accentSoft, in: Capsule())
                                            }
                                            if let rel = node.relationship, !rel.isEmpty {
                                                Text(rel)
                                                    .font(AppTypography.micro)
                                                    .foregroundStyle(theme.textTertiary)
                                            }
                                        }
                                        HStack(spacing: 6) {
                                            Text(node.status)
                                                .font(AppTypography.caption)
                                                .foregroundStyle(theme.textSecondary)
                                            if let model = node.model {
                                                Text("· \(model)")
                                                    .font(AppTypography.monoCaption)
                                                    .foregroundStyle(theme.textTertiary)
                                                    .lineLimit(1)
                                            }
                                        }
                                    }
                                    Spacer(minLength: 8)
                                    if !node.isCurrent {
                                        let isParentNode = node.relationship?.lowercased() == "parent"
                                        if isParentNode {
                                            Button("Back to Main") {
                                                store.returnToParentThread(
                                                    parentThreadId: node.id,
                                                    currentChildId: threadId,
                                                    keepChildOnRight: true
                                                )
                                                dismiss()
                                            }
                                            .buttonStyle(.borderedProminent)
                                            .controlSize(.small)
                                        } else {
                                            Button("Right Pane") {
                                                store.openChildThread(node.id)
                                                dismiss()
                                            }
                                            .buttonStyle(.borderedProminent)
                                            .controlSize(.small)
                                            Button("Main") {
                                                store.openRelatedThread(node.id, secondary: false)
                                                dismiss()
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                        }
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .interactiveRowBackground(isSelected: node.isCurrent, cornerRadius: AppRadius.md)
                            }
                        }
                        .padding(10)
                    }
                    .borderlessOverlayScrollbars()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.canvas)
        }
        .frame(width: 560, height: 390)
        .background(theme.canvas)
        .tint(theme.accent)
        .onAppear { loadFamily() }
    }

    private func statusColor(_ status: String) -> Color {
        switch status.lowercased() {
        case "running", "starting", "preparing", "queued": return theme.statusWarning
        case "error", "failed": return theme.statusDanger
        default: return theme.statusSuccess
        }
    }

    private func loadFamily() {
        isLoading = true
        errorMsg = nil
        Task {
            do {
                let targetThreadId = threadId
                let members = try await store.runTypedCore { core, env in
                    try core.getThreadFamily(environmentId: env, threadId: targetThreadId)
                }
                nodes = members.map { m in
                    ThreadFamilyNode(
                        id: m.id,
                        title: m.title,
                        status: m.status,
                        relationship: m.relationship,
                        model: m.model,
                        isCurrent: m.id == targetThreadId
                    )
                }
            } catch {
                errorMsg = error.localizedDescription
            }
            isLoading = false
        }
    }
}
