import SwiftUI

struct ApprovalBannerView: View {
    @Environment(ClientStore.self) private var store
    let request: FfiPendingRequestCard

    @State private var feedbackText: String = ""

    var body: some View {
        let generation = store.connectionGeneration
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "hand.raised.fill")
                    .foregroundStyle(.orange)
                Text("Approval Required · \(request.kind)")
                    .font(.callout.weight(.semibold))
                Spacer()
            }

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

            HStack(spacing: 8) {
                TextField("Optional feedback...", text: $feedbackText)
                    .textFieldStyle(.roundedBorder)

                Button("Deny", role: .destructive) {
                    respond("decline", on: generation)
                }

                Button("Approve Once") {
                    respond("accept", on: generation)
                }
                .buttonStyle(.borderedProminent)

                Button("Always Allow") {
                    respond("acceptForSession", on: generation)
                }
            }
        }
        .padding(12)
        .background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(.orange.opacity(0.4), lineWidth: 1)
        )
    }

    private func respond(_ decision: String, on generation: UUID) {
        let fb = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
        store.respondApproval(
            threadId: request.threadId,
            requestId: request.requestId,
            decision: decision,
            feedback: fb.isEmpty ? nil : fb, on: generation
        )
        feedbackText = ""
    }
}
