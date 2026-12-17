import SwiftUI

struct ApprovalBannerView: View {
    let request: FfiPendingRequestCard
    let enabled: Bool
    let respondApproval: (String, String?) -> Void
    let respondUserInput: ([String: UserInputAnswerValue]) -> Void

    @State private var feedbackText = ""
    @State private var questionDrafts: [String: UserInputQuestionDraft] = [:]

    private var isApproval: Bool {
        switch request.kind {
        case "command", "file-read", "file-change", "mcp-elicitation", "permission": return true
        default: return false
        }
    }

    private var questionSpecs: [UserInputQuestionSpec] {
        request.questions.map { q in
            UserInputQuestionSpec(
                id: q.id,
                header: q.header,
                question: q.question,
                options: q.options.map {
                    UserInputOptionSpec(label: $0.label, description: $0.description, value: $0.value)
                },
                multiSelect: q.multiSelect,
                allowCustomAnswer: q.allowCustomAnswer,
                initialAnswer: q.initialAnswer,
                required: q.required
            )
        }
    }

    private var builtAnswers: [String: UserInputAnswerValue]? {
        UserInputAnswerBuilder.buildAnswers(
            questions: questionSpecs,
            drafts: questionDrafts,
            fallbackFreeText: feedbackText
        )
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
                userInputForm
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
        .onAppear {
            seedDraftsIfNeeded()
        }
        .onChange(of: request.requestId) { _, _ in
            feedbackText = ""
            questionDrafts = UserInputAnswerBuilder.initialDrafts(for: questionSpecs)
        }
    }

    @ViewBuilder
    private var userInputForm: some View {
        if questionSpecs.isEmpty {
            HStack(spacing: 8) {
                TextField("Type your answer…", text: $feedbackText)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { submitUserInput() }
                Button("Submit Answer") { submitUserInput() }
                    .buttonStyle(.borderedProminent)
                    .disabled(!enabled || builtAnswers == nil)
            }
            .controlSize(.small)
            .disabled(!enabled)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(questionSpecs) { q in
                    questionSection(q)
                }
                HStack {
                    Spacer()
                    Button("Submit Answer") { submitUserInput() }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(!enabled || builtAnswers == nil)
                }
            }
            .disabled(!enabled)
        }
    }

    private func questionSection(_ q: UserInputQuestionSpec) -> some View {
        let draft = questionDrafts[q.id]
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if !q.header.isEmpty {
                    Text(q.header)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.orange.opacity(0.18), in: Capsule())
                }
                if !q.required {
                    Text("Optional")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                if q.multiSelect {
                    Text("Select one or more")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            if !q.question.isEmpty {
                Text(q.question)
                    .font(.callout)
                    .textSelection(.enabled)
            }
            if !q.options.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(q.options.enumerated()), id: \.offset) { _, opt in
                        let wireValue = opt.wireValue
                        let selected = UserInputAnswerBuilder.isOptionSelected(wireValue, for: q, in: draft)
                        Button {
                            questionDrafts[q.id] = UserInputAnswerBuilder.toggleOption(wireValue, for: q, in: questionDrafts[q.id])
                        } label: {
                            HStack(alignment: .top, spacing: 7) {
                                Image(systemName: q.multiSelect
                                      ? (selected ? "checkmark.square.fill" : "square")
                                      : (selected ? "largecircle.fill.circle" : "circle"))
                                    .font(.system(size: 12))
                                    .foregroundStyle(selected ? Color.accentColor : Color.secondary)
                                    .padding(.top, 1)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(opt.label)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(.primary)
                                    if !opt.description.isEmpty {
                                        Text(opt.description)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(selected ? Color.accentColor.opacity(0.14) : Color.primary.opacity(0.04))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(selected ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.1), lineWidth: 0.7)
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if q.allowCustomAnswer {
                TextField(
                    q.options.isEmpty ? "Type your answer…" : "Or type a custom answer…",
                    text: Binding(
                        get: { questionDrafts[q.id]?.customAnswer ?? "" },
                        set: { value in
                            questionDrafts[q.id] = UserInputAnswerBuilder.setCustomAnswer(value, for: q, in: questionDrafts[q.id])
                        }
                    )
                )
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .onSubmit { submitUserInput() }
            }
        }
    }

    private func seedDraftsIfNeeded() {
        if questionDrafts.isEmpty && !questionSpecs.isEmpty {
            questionDrafts = UserInputAnswerBuilder.initialDrafts(for: questionSpecs)
        }
    }

    private func reply(_ decision: String) {
        guard enabled, isApproval, request.responseCapability == "live" else { return }
        let feedback = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
        respondApproval(decision, feedback.isEmpty ? nil : feedback)
        feedbackText = ""
    }

    private func submitUserInput() {
        guard enabled, !isApproval, request.responseCapability == "live",
              let answers = builtAnswers else { return }
        respondUserInput(answers)
        feedbackText = ""
        questionDrafts = UserInputAnswerBuilder.initialDrafts(for: questionSpecs)
    }
}
