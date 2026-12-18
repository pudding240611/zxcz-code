import SwiftUI

struct ApprovalBannerView: View {
    let request: FfiPendingRequestCard
    let enabled: Bool
    let respondApproval: (String, String?) -> Void
    let respondUserInput: ([String: UserInputAnswerValue], @escaping () -> Void) -> Void
    let dismissUserInput: (@escaping () -> Void) -> Void

    @State private var feedbackText = ""
    @State private var form: UserInputFormState
    @State private var isSubmitting = false

    init(
        request: FfiPendingRequestCard,
        enabled: Bool,
        respondApproval: @escaping (String, String?) -> Void,
        respondUserInput: @escaping ([String: UserInputAnswerValue], @escaping () -> Void) -> Void,
        dismissUserInput: @escaping (@escaping () -> Void) -> Void
    ) {
        self.request = request
        self.enabled = enabled
        self.respondApproval = respondApproval
        self.respondUserInput = respondUserInput
        self.dismissUserInput = dismissUserInput
        _form = State(initialValue: UserInputFormState(questions: Self.questionSpecs(for: request)))
    }

    private var isApproval: Bool {
        switch request.kind {
        case "command", "file-read", "file-change", "mcp-elicitation", "permission": return true
        default: return false
        }
    }

    private static func questionSpecs(for request: FfiPendingRequestCard) -> [UserInputQuestionSpec] {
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

    private var canRespond: Bool {
        isApproval
            ? request.responseCapability == "live"
            : UserInputFormState.canRespond(responseCapability: request.responseCapability)
    }

    private var controlsEnabled: Bool {
        enabled && !isSubmitting
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Label(isApproval ? "Approval Required" : "Input Required", systemImage: isApproval ? "hand.raised.fill" : "questionmark.bubble.fill")
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(.orange)
                if !isApproval && form.questions.count > 1 {
                    Text("\(form.normalizedIndex + 1) / \(form.questions.count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if !isApproval && request.dismissible {
                    Button("Dismiss") { dismiss() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(!controlsEnabled)
                        .help("Dismiss question without answering")
                }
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

            if !canRespond {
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
        .onChange(of: request.requestId) { _, _ in
            feedbackText = ""
            isSubmitting = false
            form.reset(questions: Self.questionSpecs(for: request))
        }
        .onChange(of: request.questions) { _, _ in
            form.syncQuestions(Self.questionSpecs(for: request))
        }
    }

    @ViewBuilder
    private var userInputForm: some View {
        if form.questions.isEmpty {
            HStack(spacing: 8) {
                TextField("Type your answer…", text: $form.fallbackFreeText)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { submitUserInput() }
                Button("Submit") { submitUserInput() }
                    .buttonStyle(.borderedProminent)
                    .disabled(!controlsEnabled || !form.canSubmit)
            }
            .controlSize(.small)
            .disabled(!controlsEnabled)
        } else if let active = form.activeQuestion {
            VStack(alignment: .leading, spacing: 10) {
                questionSection(active)
                HStack(spacing: 8) {
                    if form.questions.count > 1 {
                        Button("Previous") { form.goPrevious() }
                            .buttonStyle(.bordered)
                            .disabled(!controlsEnabled || !form.canGoPrevious)
                        Button("Next") { form.goNext() }
                            .buttonStyle(.bordered)
                            .disabled(!controlsEnabled || !form.canGoNext)
                    }
                    Spacer()
                    Button("Submit") { submitUserInput() }
                        .buttonStyle(.borderedProminent)
                        .disabled(!controlsEnabled || !form.canSubmit)
                }
                .controlSize(.small)
            }
            .disabled(!controlsEnabled)
        }
    }

    private func questionSection(_ q: UserInputQuestionSpec) -> some View {
        let draft = form.drafts[q.id]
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
                            form.toggleOption(wireValue, for: q.id)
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
                        get: { form.drafts[q.id]?.customAnswer ?? "" },
                        set: { value in form.setCustomAnswer(value, for: q.id) }
                    )
                )
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .onSubmit { handleTextFieldSubmit() }
            }
        }
    }

    private func handleTextFieldSubmit() {
        guard controlsEnabled else { return }
        if !form.isLastQuestion {
            form.goNext()
        } else {
            submitUserInput()
        }
    }

    private func reply(_ decision: String) {
        guard enabled, isApproval, request.responseCapability == "live" else { return }
        let feedback = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
        respondApproval(decision, feedback.isEmpty ? nil : feedback)
        feedbackText = ""
    }

    private func submitUserInput() {
        guard controlsEnabled, !isApproval, canRespond, let answers = form.builtAnswers else { return }
        isSubmitting = true
        respondUserInput(answers) { isSubmitting = false }
    }

    private func dismiss() {
        guard controlsEnabled, !isApproval, request.dismissible else { return }
        isSubmitting = true
        dismissUserInput { isSubmitting = false }
    }
}
