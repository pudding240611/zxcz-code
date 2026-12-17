import Foundation

let regionQuestion = UserInputQuestionSpec(
    id: "region",
    header: "Region",
    question: "Which region should we deploy to?",
    options: [
        UserInputOptionSpec(label: "US East", description: "Virginia", value: "us-east-1"),
        UserInputOptionSpec(label: "EU West", description: "Ireland", value: "eu-west-1"),
    ],
    multiSelect: false,
    allowCustomAnswer: false,
    initialAnswer: nil,
    required: true
)

let featuresQuestion = UserInputQuestionSpec(
    id: "features",
    header: "Features",
    question: "Enable optional modules",
    options: [
        UserInputOptionSpec(label: "Metrics", description: "Prometheus", value: nil),
        UserInputOptionSpec(label: "Tracing", description: "OTLP", value: "otlp-tracing"),
    ],
    multiSelect: true,
    allowCustomAnswer: true,
    initialAnswer: nil,
    required: false
)

let notesQuestion = UserInputQuestionSpec(
    id: "notes",
    header: "Notes",
    question: "Extra instructions",
    options: [],
    multiSelect: false,
    allowCustomAnswer: true,
    initialAnswer: "default note",
    required: true
)

let questions = [regionQuestion, featuresQuestion, notesQuestion]
var drafts = UserInputAnswerBuilder.initialDrafts(for: questions)

// Required question "region" unanswered -> must refuse to build answers.
precondition(UserInputAnswerBuilder.buildAnswers(questions: questions, drafts: drafts) == nil)

// Custom text on a question with allowCustomAnswer == false must be ignored.
drafts["region"] = UserInputAnswerBuilder.setCustomAnswer("custom-region", for: regionQuestion, in: drafts["region"])
precondition(UserInputAnswerBuilder.buildAnswers(questions: questions, drafts: drafts) == nil)

// Selecting US East uses wire value "us-east-1" keyed by "region", never "answer".
drafts["region"] = UserInputAnswerBuilder.toggleOption("us-east-1", for: regionQuestion, in: drafts["region"])
let firstAnswers = UserInputAnswerBuilder.buildAnswers(questions: questions, drafts: drafts)!
precondition(firstAnswers["answer"] == nil)
precondition(firstAnswers["region"] == .text("us-east-1"))
precondition(firstAnswers["features"] == .choices([]))
precondition(firstAnswers["notes"] == .text("default note"))

// Selecting multiple options on multiSelect produces an array in selection order.
drafts["features"] = UserInputAnswerBuilder.toggleOption("Metrics", for: featuresQuestion, in: drafts["features"])
drafts["features"] = UserInputAnswerBuilder.toggleOption("otlp-tracing", for: featuresQuestion, in: drafts["features"])
let secondAnswers = UserInputAnswerBuilder.buildAnswers(questions: questions, drafts: drafts)!
precondition(secondAnswers["features"] == .choices(["Metrics", "otlp-tracing"]))

let encoded = try UserInputAnswerBuilder.encodeAnswersJson(secondAnswers)
let decoded = try JSONSerialization.jsonObject(with: Data(encoded.utf8)) as! [String: Any]
precondition(decoded["region"] as? String == "us-east-1")
precondition(decoded["features"] as? [String] == ["Metrics", "otlp-tracing"])
precondition(decoded["notes"] as? String == "default note")
precondition(decoded["answer"] == nil)

// Typing a custom answer on features overrides multi-select choices.
drafts["features"] = UserInputAnswerBuilder.setCustomAnswer("all modules", for: featuresQuestion, in: drafts["features"])
let thirdAnswers = UserInputAnswerBuilder.buildAnswers(questions: questions, drafts: drafts)!
precondition(thirdAnswers["features"] == .text("all modules"))
precondition(!UserInputAnswerBuilder.isOptionSelected("Metrics", for: featuresQuestion, in: drafts["features"]))

print("User input answer state tests passed.")
