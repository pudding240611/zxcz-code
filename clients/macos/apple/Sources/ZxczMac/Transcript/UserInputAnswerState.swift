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
    /// or `nil` while any required question is unanswered or no answer would be sent.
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
        var hasSubstantiveReply = false
        for question in questions {
            let answer = resolveAnswer(for: question, draft: drafts[question.id])
            guard let answer else {
                if !question.required {
                    continue
                }
                return nil
            }
            switch answer {
            case .text(let value):
                if !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    hasSubstantiveReply = true
                }
            case .choices(let values):
                if !values.isEmpty || (question.multiSelect && !question.required) {
                    hasSubstantiveReply = true
                }
            }
            answers[question.id] = answer
        }
        guard !answers.isEmpty, hasSubstantiveReply else { return nil }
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
