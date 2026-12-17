import SwiftUI

struct ApprovalBannerView: View {
    let request: FfiPendingRequestCard
    let enabled: Bool
    let respondApproval: (String, String?) -> Void
    let respondUserInput: (String) -> Void

    @State private var feedbackText = ""

    private var isApproval: Bool {
        switch request.kind {
        case "command", "file-read", "file-change", "mcp-elicitation", "permission": return true
        default: return false
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(isApproval ? "Approval Required" : "Input Required", systemImage: isApproval ? "hand.raised.fill" : "questionmark.bubble.fill")
                .font(.callout.weight(.semibold))
                .foregroundStyle(.orange)

            if let prompt = request.prompt, !prompt.isEmpty {
                Text(prompt)
                    .font(.callout.monospaced())
                    .textSelection(.enabled)
                    .lineLimit(6)
            }

            if let reason = request.reason, !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if request.responseCapability != "live" {
                Text("This request is no longer live. Check the conversation before retrying.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if !isApproval {
                HStack(spacing: 8) {
                    TextField("Type your answer…", text: $feedbackText)
                        .textFieldStyle(.roundedBorder)
                        .onSubmit { submitUserInput() }
                    Button("Submit Answer") { submitUserInput() }
                        .buttonStyle(.borderedProminent)
                        .disabled(!enabled || feedbackText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .controlSize(.small)
                .disabled(!enabled)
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
        respondApproval(decision, feedback.isEmpty ? nil : feedback)
        feedbackText = ""
    }

    private func submitUserInput() {
        guard enabled, !isApproval, request.responseCapability == "live" else { return }
        let answer = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !answer.isEmpty else { return }
        respondUserInput(answer)
        feedbackText = ""
    }
}
