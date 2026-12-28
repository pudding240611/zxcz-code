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

    let threadId: String
    var isSecondary: Bool = false

    @State private var nodes: [ThreadFamilyNode] = []
    @State private var isLoading = true
    @State private var errorMsg: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Subagents & Thread Family", systemImage: "person.2")
                    .font(.headline)
                Spacer()
                Button {
                    loadFamily()
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
                }
                .buttonStyle(.borderless)
                .disabled(isLoading)
                Button("Done") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }

            Divider()

            if isLoading {
                ProgressView("Loading thread family…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg {
                ContentUnavailableView("Unable to Load Family", systemImage: "exclamationmark.triangle", description: Text(errorMsg))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if nodes.isEmpty {
                ContentUnavailableView("No Subagents", systemImage: "person.2", description: Text("This thread has no parent or child subagent threads yet."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(nodes) { node in
                    HStack(spacing: 10) {
                        Circle()
                            .fill(statusColor(node.status))
                            .frame(width: 8, height: 8)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(node.title)
                                    .font(.system(size: 13, weight: node.isCurrent ? .semibold : .medium))
                                    .lineLimit(1)
                                if node.isCurrent {
                                    Text("Current")
                                        .font(.caption2.weight(.semibold))
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Color.accentColor.opacity(0.18), in: Capsule())
                                }
                                if let rel = node.relationship, !rel.isEmpty {
                                    Text(rel)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            HStack(spacing: 6) {
                                Text(node.status)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                if let model = node.model {
                                    Text("· \(model)")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.tertiary)
                                }
                            }
                        }
                        Spacer()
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
                                .controlSize(.small)
                            }
                        }
                    }
                    .padding(.vertical, 3)
                }
            }
        }
        .padding(16)
        .frame(width: 540, height: 380)
        .onAppear { loadFamily() }
    }

    private func statusColor(_ status: String) -> Color {
        switch status.lowercased() {
        case "running", "starting", "preparing", "queued": return .orange
        case "error", "failed": return .red
        default: return .green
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
