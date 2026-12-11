import SwiftUI

struct ApprovalBannerView: View {
    let request: FfiPendingRequestCard
    let enabled: Bool
    let respond: (String, String?) -> Void

    @State private var feedbackText = ""

    private var isApproval: Bool {
        switch request.kind {
        case "command", "file-read", "file-change", "mcp-elicitation", "permission": return true
        default: return false
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(isApproval ? "Approval Required" : "Input Required", systemImage: "hand.raised.fill")
                .font(.callout.weight(.semibold))
                .foregroundStyle(.orange)

            if let prompt = request.prompt, !prompt.isEmpty {
                Text(prompt)
                    .font(.callout.monospaced())
                    .textSelection(.enabled)
                    .lineLimit(4)
            }

            if let reason = request.reason, !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if !isApproval {
                Text("This request can’t be answered from the native app yet. Open the conversation in the web client.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if request.responseCapability != "live" {
                Text("This approval is no longer available here. Check the conversation before retrying.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                HStack(spacing: 8) {
                    TextField("Optional feedback", text: $feedbackText)
                        .textFieldStyle(.roundedBorder)
                    Menu {
                        Button("Approve for Session") { reply("acceptForSession") }
                        Button("Deny", role: .destructive) { reply("decline") }
                    } label: {
                        Label("More approval choices", systemImage: "ellipsis.circle")
                            .labelStyle(.iconOnly)
                    }
                    .fixedSize()
                    Button("Approve Once") { reply("accept") }
                        .buttonStyle(.borderedProminent)
                }
                .controlSize(.small)
                .disabled(!enabled)
            }
        }
        .padding(10)
        .background(.orange.opacity(0.09), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(.orange.opacity(0.27), lineWidth: 1))
    }

    private func reply(_ decision: String) {
        guard enabled, isApproval, request.responseCapability == "live" else { return }
        let feedback = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
        respond(decision, feedback.isEmpty ? nil : feedback)
        feedbackText = ""
    }
}
