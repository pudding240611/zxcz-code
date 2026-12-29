import Foundation

enum UserInputAnswerValue: Equatable, Sendable {
    case text(String)
    case choices([String])

    var jsonValue: Any {
        switch self {
        case .text(let value): return value
        case .choices(let values): return values
        }
    }
}

struct UserInputOptionSpec: Equatable, Sendable {
    let label: String
    let description: String
    let value: String?

    var wireValue: String {
        value ?? label
    }
}

struct UserInputQuestionSpec: Identifiable, Equatable, Sendable {
    let id: String
    let header: String
    let question: String
    let options: [UserInputOptionSpec]
    let multiSelect: Bool
    let allowCustomAnswer: Bool
    let initialAnswer: String?
    let required: Bool
}

struct UserInputQuestionDraft: Equatable, Sendable {
    var selectedValues: [String] = []
    var customAnswer: String = ""
}

enum UserInputAnswerBuilder {
    static func initialDrafts(for questions: [UserInputQuestionSpec]) -> [String: UserInputQuestionDraft] {
        var result: [String: UserInputQuestionDraft] = [:]
        for question in questions {
            result[question.id] = UserInputQuestionDraft(
                selectedValues: [],
                customAnswer: question.initialAnswer ?? ""
            )
        }
        return result
    }

    static func toggleOption(
        _ optionValue: String,
        for question: UserInputQuestionSpec,
        in draft: UserInputQuestionDraft?
    ) -> UserInputQuestionDraft {
        guard let resolved = resolveOptionValue(optionValue, in: question) else {
            return draft ?? UserInputQuestionDraft()
        }
        if question.multiSelect {
            var selected = normalizeSelectedValues(draft?.selectedValues ?? [], for: question)
            if let existingIndex = selected.firstIndex(of: resolved) {
                selected.remove(at: existingIndex)
            } else {
                selected.append(resolved)
            }
            return UserInputQuestionDraft(selectedValues: selected, customAnswer: "")
        }
        return UserInputQuestionDraft(selectedValues: [resolved], customAnswer: "")
    }

    static func setCustomAnswer(
        _ text: String,
        for question: UserInputQuestionSpec,
        in draft: UserInputQuestionDraft?
    ) -> UserInputQuestionDraft {
        guard question.allowCustomAnswer else {
            return draft ?? UserInputQuestionDraft()
        }
        let keepSelection = question.initialAnswer == nil && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let selected = keepSelection ? normalizeSelectedValues(draft?.selectedValues ?? [], for: question) : []
        return UserInputQuestionDraft(selectedValues: selected, customAnswer: text)
    }

    static func isOptionSelected(
        _ optionValue: String,
        for question: UserInputQuestionSpec,
        in draft: UserInputQuestionDraft?
    ) -> Bool {
        if question.allowCustomAnswer,
           let custom = draft?.customAnswer,
           !custom.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        guard let resolved = resolveOptionValue(optionValue, in: question) else { return false }
        return normalizeSelectedValues(draft?.selectedValues ?? [], for: question).contains(resolved)
    }

    /// Resolves one question's typed answer matching `pendingUserInput.ts` and `Orchestrator.ts`.
    static func resolveAnswer(
        for question: UserInputQuestionSpec,
        draft: UserInputQuestionDraft?
    ) -> UserInputAnswerValue? {
        let customAnswer: String?
        if !question.allowCustomAnswer {
            customAnswer = nil
        } else if question.initialAnswer != nil {
            customAnswer = draft?.customAnswer
        } else {
            let trimmed = draft?.customAnswer.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            customAnswer = trimmed.isEmpty ? nil : trimmed
        }

        if let customAnswer, !customAnswer.isEmpty {
            return .text(customAnswer)
        }
        if !question.required && question.options.isEmpty {
            return .text("")
        }

        let selected = normalizeSelectedValues(draft?.selectedValues ?? [], for: question)
        if question.multiSelect {
            if !selected.isEmpty {
                return .choices(selected)
            }
            if let customAnswer {
                return .text(customAnswer)
            }
            return question.required ? nil : .choices([])
        }
        if let first = selected.first {
            return .text(first)
        }
        if let customAnswer {
            return .text(customAnswer)
        }
        return nil
    }

    /// Builds the server `answers` dictionary keyed by each question's `id`,
    /// matching `buildPendingUserInputAnswers` in `packages/client-runtime`.
    static func buildAnswers(
        questions: [UserInputQuestionSpec],
        drafts: [String: UserInputQuestionDraft],
        fallbackFreeText: String = ""
    ) -> [String: UserInputAnswerValue]? {
        if questions.isEmpty {
            let trimmed = fallbackFreeText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            return ["answer": .text(trimmed)]
        }

        var answers: [String: UserInputAnswerValue] = [:]
        for question in questions {
            let answer = resolveAnswer(for: question, draft: drafts[question.id])
            guard let answer else {
                if !question.required {
                    continue
                }
                return nil
            }
            answers[question.id] = answer
        }
        return answers
    }

    static func encodeAnswersJson(_ answers: [String: UserInputAnswerValue]) throws -> String {
        let jsonObject = answers.mapValues { $0.jsonValue }
        let data = try JSONSerialization.data(withJSONObject: jsonObject, options: [.sortedKeys])
        return String(data: data, encoding: .utf8) ?? "{}"
    }

    private static func resolveOptionValue(_ value: String, in question: UserInputQuestionSpec) -> String? {
        if question.options.contains(where: { $0.value == value }) {
            return value
        }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              question.options.contains(where: {
                  $0.value == nil && $0.label.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed
              }) else {
            return nil
        }
        return trimmed
    }

    private static func normalizeSelectedValues(
        _ values: [String],
        for question: UserInputQuestionSpec
    ) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for entry in values {
            if let resolved = resolveOptionValue(entry, in: question), seen.insert(resolved).inserted {
                result.append(resolved)
            }
        }
        return result
    }
}

struct UserInputFormState: Equatable, Sendable {
    var questions: [UserInputQuestionSpec]
    var drafts: [String: UserInputQuestionDraft]
    var activeIndex: Int
    var fallbackFreeText: String

    init(questions: [UserInputQuestionSpec], fallbackFreeText: String = "") {
        self.questions = questions
        self.drafts = UserInputAnswerBuilder.initialDrafts(for: questions)
        self.activeIndex = 0
        self.fallbackFreeText = fallbackFreeText
    }

    static func canRespond(responseCapability: String) -> Bool {
        responseCapability == "live" || responseCapability == "message"
    }

    var normalizedIndex: Int {
        guard !questions.isEmpty else { return 0 }
        return max(0, min(activeIndex, questions.count - 1))
    }

    var activeQuestion: UserInputQuestionSpec? {
        guard !questions.isEmpty else { return nil }
        return questions[normalizedIndex]
    }

    var isFirstQuestion: Bool { normalizedIndex <= 0 }
    var isLastQuestion: Bool { questions.isEmpty || normalizedIndex >= questions.count - 1 }
    var canGoPrevious: Bool { !questions.isEmpty && normalizedIndex > 0 }

    var canAdvanceActiveQuestion: Bool {
        guard let active = activeQuestion else { return false }
        return UserInputAnswerBuilder.buildAnswers(questions: [active], drafts: drafts) != nil
    }

    var canGoNext: Bool {
        !isLastQuestion && canAdvanceActiveQuestion
    }

    var answeredCount: Int {
        questions.reduce(0) { count, question in
            UserInputAnswerBuilder.resolveAnswer(for: question, draft: drafts[question.id]) != nil ? count + 1 : count
        }
    }

    var builtAnswers: [String: UserInputAnswerValue]? {
        UserInputAnswerBuilder.buildAnswers(
            questions: questions,
            drafts: drafts,
            fallbackFreeText: fallbackFreeText
        )
    }

    var canSubmit: Bool { builtAnswers != nil }

    mutating func goPrevious() {
        guard canGoPrevious else { return }
        activeIndex = normalizedIndex - 1
    }

    mutating func goNext() {
        guard canGoNext else { return }
        activeIndex = normalizedIndex + 1
    }

    mutating func selectQuestion(at index: Int) {
        guard !questions.isEmpty else { return }
        activeIndex = max(0, min(index, questions.count - 1))
    }

    enum OptionSelectionOutcome: Equatable, Sendable {
        case stayed
        case advancedToNextQuestion
    }

    mutating func toggleOption(_ optionValue: String, for questionId: String) {
        guard let question = questions.first(where: { $0.id == questionId }) else { return }
        drafts[questionId] = UserInputAnswerBuilder.toggleOption(optionValue, for: question, in: drafts[questionId])
    }

    /// Selects/toggles an option and automatically advances to the next question when
    /// a single-select choice is made on a non-last active question.
    @discardableResult
    mutating func selectOptionAndAdvanceIfAppropriate(_ optionValue: String, for questionId: String) -> OptionSelectionOutcome {
        guard let question = questions.first(where: { $0.id == questionId }) else {
            return .stayed
        }
        drafts[questionId] = UserInputAnswerBuilder.toggleOption(optionValue, for: question, in: drafts[questionId])
        if !question.multiSelect,
           activeQuestion?.id == questionId,
           !isLastQuestion,
           canGoNext {
            activeIndex = normalizedIndex + 1
            return .advancedToNextQuestion
        }
        return .stayed
    }

    mutating func setCustomAnswer(_ text: String, for questionId: String) {
        guard let question = questions.first(where: { $0.id == questionId }) else { return }
        drafts[questionId] = UserInputAnswerBuilder.setCustomAnswer(text, for: question, in: drafts[questionId])
    }

    mutating func syncQuestions(_ nextQuestions: [UserInputQuestionSpec]) {
        guard nextQuestions != questions else { return }
        questions = nextQuestions
        for question in nextQuestions where drafts[question.id] == nil {
            drafts[question.id] = UserInputQuestionDraft(
                selectedValues: [],
                customAnswer: question.initialAnswer ?? ""
            )
        }
        activeIndex = normalizedIndex
    }

    mutating func reset(questions nextQuestions: [UserInputQuestionSpec]) {
        questions = nextQuestions
        drafts = UserInputAnswerBuilder.initialDrafts(for: nextQuestions)
        activeIndex = 0
        fallbackFreeText = ""
    }
}

/// Sendable key-event snapshot extracted on the AppKit event loop before entering `@MainActor`,
/// avoiding non-`Sendable` `NSEvent` captures across Swift 6 actor boundaries.
struct PromptKeyInput: Equatable, Sendable {
    let keyCode: UInt16
    let hasModifiers: Bool
    let charactersIgnoringModifiers: String?
    let isHostWindowKey: Bool
    let hasModalOrPopoverOverlay: Bool
    let isCardFocused: Bool

    init(
        keyCode: UInt16,
        hasModifiers: Bool,
        charactersIgnoringModifiers: String?,
        isHostWindowKey: Bool = true,
        hasModalOrPopoverOverlay: Bool = false,
        isCardFocused: Bool = true
    ) {
        self.keyCode = keyCode
        self.hasModifiers = hasModifiers
        self.charactersIgnoringModifiers = charactersIgnoringModifiers
        self.isHostWindowKey = isHostWindowKey
        self.hasModalOrPopoverOverlay = hasModalOrPopoverOverlay
        self.isCardFocused = isCardFocused
    }
}

enum PromptKeyAction: Equatable, Sendable {
    case none
    case goNext
    case submit
    case selectOption(index: Int)
}

extension UserInputFormState {
    func resolvePromptKey(
        _ input: PromptKeyInput,
        isApproval: Bool,
        canRespond: Bool,
        controlsEnabled: Bool,
        isEditingText: Bool
    ) -> PromptKeyAction {
        guard !isApproval,
              canRespond,
              controlsEnabled,
              input.isHostWindowKey,
              !input.hasModalOrPopoverOverlay,
              input.isCardFocused,
              !input.hasModifiers,
              !isEditingText else {
            return .none
        }

        // Return / Numpad Enter: advance to next step or confirm/submit.
        if input.keyCode == 36 || input.keyCode == 76 {
            if !isLastQuestion && canGoNext {
                return .goNext
            }
            if canSubmit {
                return .submit
            }
            return .none
        }

        // Number keys 1..9 quick-select an option on the active question.
        if let chars = input.charactersIgnoringModifiers,
           chars.count == 1,
           let digit = Int(chars),
           digit >= 1, digit <= 9,
           let active = activeQuestion,
           digit <= active.options.count {
            return .selectOption(index: digit - 1)
        }

        return .none
    }
}

/// Pure focus tracker for one or more prompt cards in a window:
/// - focusing a card clears focus from any sibling card in the same window;
/// - any pointer down outside the focused card's bounds (including empty transcript space)
///   or in another window immediately clears card focus so Return / digit shortcuts never fire.
struct PromptCardFocusState: Equatable, Sendable {
    private(set) var focusedCardId: String?

    init(focusedCardId: String? = nil) {
        self.focusedCardId = focusedCardId
    }

    func isFocused(_ cardId: String) -> Bool {
        focusedCardId == cardId
    }

    mutating func focus(cardId: String) {
        focusedCardId = cardId
    }

    mutating func clearFocus(cardId: String? = nil) {
        if let cardId {
            if focusedCardId == cardId {
                focusedCardId = nil
            }
        } else {
            focusedCardId = nil
        }
    }

    /// Evaluates a local mouse-down event (left/right/other) against a specific card.
    /// A card scrolled out of its clip viewport (`!cardVisibleInViewport`) must always defocus
    /// even if its unclipped frame overlaps the clicked point in window coordinates.
    @discardableResult
    mutating func handlePointerDown(
        forCardId cardId: String,
        inHostWindow: Bool,
        cardVisibleInViewport: Bool = true,
        insideCardBounds: Bool
    ) -> Bool {
        guard focusedCardId == cardId else { return false }
        if !inHostWindow || !cardVisibleInViewport || !insideCardBounds {
            focusedCardId = nil
            return true
        }
        return false
    }
}
