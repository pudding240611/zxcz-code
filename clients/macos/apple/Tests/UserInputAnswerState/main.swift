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

// Parity with buildPendingUserInputAnswers: all-optional single-choice prompts return `{}` when unselected
// and preserve explicit empty-string option values, optional free text, cleared initialAnswer, and required multiSelect.
let optionalBool = UserInputQuestionSpec(
    id: "extras", header: "Extras", question: "Enable extras?",
    options: [.init(label: "true", description: "", value: "true"), .init(label: "false", description: "", value: "false")],
    multiSelect: false, allowCustomAnswer: false, initialAnswer: nil, required: false
)
let optionalMode = UserInputQuestionSpec(
    id: "mode", header: "Mode", question: "Select mode",
    options: [.init(label: "\"\"", description: "", value: ""), .init(label: "fast", description: "", value: "fast")],
    multiSelect: false, allowCustomAnswer: false, initialAnswer: nil, required: false
)
precondition(UserInputAnswerBuilder.buildAnswers(questions: [optionalBool, optionalMode], drafts: [:]) == [:])
let emptyOptionSelected = UserInputAnswerBuilder.toggleOption("", for: optionalMode, in: nil)
precondition(UserInputAnswerBuilder.buildAnswers(questions: [optionalBool, optionalMode], drafts: ["mode": emptyOptionSelected]) == ["mode": .text("")])

let optionalFreeText = UserInputQuestionSpec(
    id: "comment", header: "Comment", question: "Any notes?",
    options: [], multiSelect: false, allowCustomAnswer: true, initialAnswer: nil, required: false
)
precondition(UserInputAnswerBuilder.buildAnswers(questions: [optionalFreeText], drafts: [:]) == ["comment": .text("")])

var clearedNotesDrafts = UserInputAnswerBuilder.initialDrafts(for: [notesQuestion])
clearedNotesDrafts["notes"] = UserInputAnswerBuilder.setCustomAnswer("", for: notesQuestion, in: clearedNotesDrafts["notes"])
precondition(UserInputAnswerBuilder.buildAnswers(questions: [notesQuestion], drafts: clearedNotesDrafts) == ["notes": .text("")])

let requiredMulti = UserInputQuestionSpec(
    id: "targets", header: "Targets", question: "Pick targets",
    options: [.init(label: "macOS", description: "", value: "macos"), .init(label: "iOS", description: "", value: "ios")],
    multiSelect: true, allowCustomAnswer: false, initialAnswer: nil, required: true
)
precondition(UserInputAnswerBuilder.buildAnswers(questions: [requiredMulti], drafts: [:]) == nil)

// Multi-question form navigation (Next / Previous), draft preservation, and capability checks.
precondition(UserInputFormState.canRespond(responseCapability: "live"))
precondition(UserInputFormState.canRespond(responseCapability: "message"))
precondition(!UserInputFormState.canRespond(responseCapability: "not_resumable"))

var form = UserInputFormState(questions: questions)
precondition(form.normalizedIndex == 0 && form.isFirstQuestion && !form.isLastQuestion && !form.canGoPrevious && !form.canGoNext && !form.canSubmit)
form.goNext()
precondition(form.normalizedIndex == 0)

form.toggleOption("eu-west-1", for: "region")
precondition(form.canGoNext && form.canSubmit)
form.goNext()
precondition(form.normalizedIndex == 1 && form.activeQuestion?.id == "features" && form.canGoPrevious && form.canGoNext)

form.toggleOption("Metrics", for: "features")
form.goNext()
precondition(form.normalizedIndex == 2 && form.activeQuestion?.id == "notes" && form.isLastQuestion && !form.canGoNext && form.canGoPrevious)

form.setCustomAnswer("ship it", for: "notes")
form.goPrevious()
precondition(form.normalizedIndex == 1 && form.activeQuestion?.id == "features")
form.goPrevious()
precondition(form.normalizedIndex == 0 && form.activeQuestion?.id == "region")

let steppedAnswers = form.builtAnswers!
precondition(steppedAnswers["region"] == .text("eu-west-1") && steppedAnswers["features"] == .choices(["Metrics"]) && steppedAnswers["notes"] == .text("ship it"))

form.selectQuestion(at: 2)
form.syncQuestions([regionQuestion, featuresQuestion])
precondition(form.normalizedIndex == 1 && form.drafts["region"]?.selectedValues == ["eu-west-1"] && form.drafts["features"]?.selectedValues == ["Metrics"])

// Auto-advance on single-select non-last question; stay on multi-select and last/single question.
var autoForm = UserInputFormState(questions: questions)
precondition(autoForm.selectOptionAndAdvanceIfAppropriate("us-east-1", for: "region") == .advancedToNextQuestion)
precondition(autoForm.normalizedIndex == 1 && autoForm.activeQuestion?.id == "features")
precondition(autoForm.selectOptionAndAdvanceIfAppropriate("Metrics", for: "features") == .stayed)
precondition(autoForm.normalizedIndex == 1)

var singleForm = UserInputFormState(questions: [regionQuestion])
precondition(singleForm.selectOptionAndAdvanceIfAppropriate("eu-west-1", for: "region") == .stayed)
precondition(singleForm.canSubmit && singleForm.builtAnswers?["region"] == .text("eu-west-1"))

// Sendable prompt key resolution (number selection, Enter next/submit, modifier/editor guards).
let key1 = PromptKeyInput(keyCode: 18, hasModifiers: false, charactersIgnoringModifiers: "1")
let key2 = PromptKeyInput(keyCode: 19, hasModifiers: false, charactersIgnoringModifiers: "2")
let key9 = PromptKeyInput(keyCode: 25, hasModifiers: false, charactersIgnoringModifiers: "9")
let enterKey = PromptKeyInput(keyCode: 36, hasModifiers: false, charactersIgnoringModifiers: "\r")
let numpadEnter = PromptKeyInput(keyCode: 76, hasModifiers: false, charactersIgnoringModifiers: "\r")
let cmd1 = PromptKeyInput(keyCode: 18, hasModifiers: true, charactersIgnoringModifiers: "1")

var keyForm = UserInputFormState(questions: questions)
precondition(keyForm.resolvePromptKey(key1, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .selectOption(index: 0))
precondition(keyForm.resolvePromptKey(key2, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .selectOption(index: 1))
precondition(keyForm.resolvePromptKey(key9, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(cmd1, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(key1, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: true) == .none)
precondition(keyForm.resolvePromptKey(key1, isApproval: true, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(key1, isApproval: false, canRespond: false, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(enterKey, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)

// Background/other window, modal sheet/popover occlusion, and unfocused card must never consume keys.
let otherWindowKey = PromptKeyInput(
    keyCode: 18, hasModifiers: false, charactersIgnoringModifiers: "1",
    isHostWindowKey: false, hasModalOrPopoverOverlay: false, isCardFocused: true
)
let overlayOccludedEnter = PromptKeyInput(
    keyCode: 36, hasModifiers: false, charactersIgnoringModifiers: "\r",
    isHostWindowKey: true, hasModalOrPopoverOverlay: true, isCardFocused: true
)
let unfocusedCardKey = PromptKeyInput(
    keyCode: 18, hasModifiers: false, charactersIgnoringModifiers: "1",
    isHostWindowKey: true, hasModalOrPopoverOverlay: false, isCardFocused: false
)
let unfocusedCardEnter = PromptKeyInput(
    keyCode: 36, hasModifiers: false, charactersIgnoringModifiers: "\r",
    isHostWindowKey: true, hasModalOrPopoverOverlay: false, isCardFocused: false
)
precondition(keyForm.resolvePromptKey(otherWindowKey, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(overlayOccludedEnter, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(unfocusedCardKey, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(unfocusedCardEnter, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)

keyForm.toggleOption("us-east-1", for: "region")
precondition(keyForm.resolvePromptKey(enterKey, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .goNext)
precondition(keyForm.resolvePromptKey(numpadEnter, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .goNext)
keyForm.selectQuestion(at: 2)
precondition(keyForm.resolvePromptKey(enterKey, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .submit)
precondition(keyForm.resolvePromptKey(overlayOccludedEnter, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)
precondition(keyForm.resolvePromptKey(unfocusedCardEnter, isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false) == .none)

// Two cards in the same window, clicking empty transcript space, and modal/popover overlay suppression.
var focusTracker = PromptCardFocusState()
precondition(!focusTracker.isFocused("card-A") && !focusTracker.isFocused("card-B"))

// Focus card A -> only card A responds; focusing card B immediately defocuses card A.
focusTracker.focus(cardId: "card-A")
precondition(focusTracker.isFocused("card-A") && !focusTracker.isFocused("card-B"))
precondition(
    keyForm.resolvePromptKey(
        PromptKeyInput(keyCode: 36, hasModifiers: false, charactersIgnoringModifiers: "\r", isHostWindowKey: true, hasModalOrPopoverOverlay: false, isCardFocused: focusTracker.isFocused("card-A")),
        isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false
    ) == .submit
)
precondition(
    keyForm.resolvePromptKey(
        PromptKeyInput(keyCode: 36, hasModifiers: false, charactersIgnoringModifiers: "\r", isHostWindowKey: true, hasModalOrPopoverOverlay: false, isCardFocused: focusTracker.isFocused("card-B")),
        isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false
    ) == .none
)

focusTracker.focus(cardId: "card-B")
precondition(!focusTracker.isFocused("card-A") && focusTracker.isFocused("card-B"))

// Clicking empty transcript space (same host window, outside card B's bounds) clears focus immediately.
let clearedOnTranscriptClick = focusTracker.handlePointerDown(forCardId: "card-B", inHostWindow: true, insideCardBounds: false)
precondition(clearedOnTranscriptClick && !focusTracker.isFocused("card-B"))
precondition(
    keyForm.resolvePromptKey(
        PromptKeyInput(keyCode: 36, hasModifiers: false, charactersIgnoringModifiers: "\r", isHostWindowKey: true, hasModalOrPopoverOverlay: false, isCardFocused: focusTracker.isFocused("card-B")),
        isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false
    ) == .none
)

// Clicking inside card B preserves focus; opening a modal sheet or popover still suppresses shortcuts.
focusTracker.focus(cardId: "card-B")
precondition(!focusTracker.handlePointerDown(forCardId: "card-B", inHostWindow: true, insideCardBounds: true))
precondition(focusTracker.isFocused("card-B"))
precondition(
    keyForm.resolvePromptKey(
        PromptKeyInput(keyCode: 18, hasModifiers: false, charactersIgnoringModifiers: "1", isHostWindowKey: true, hasModalOrPopoverOverlay: true, isCardFocused: focusTracker.isFocused("card-B")),
        isApproval: false, canRespond: true, controlsEnabled: true, isEditingText: false
    ) == .none
)

// Clicking another window also clears card focus.
precondition(focusTracker.handlePointerDown(forCardId: "card-B", inHostWindow: false, insideCardBounds: false))
precondition(!focusTracker.isFocused("card-B"))

// Card scrolled out of a clipped scroll viewport must defocus even if its unclipped bounds overlap the click point.
focusTracker.focus(cardId: "card-A")
let clearedScrolledOut = focusTracker.handlePointerDown(
    forCardId: "card-A",
    inHostWindow: true,
    cardVisibleInViewport: false,
    insideCardBounds: true
)
precondition(clearedScrolledOut && !focusTracker.isFocused("card-A"))

print("User input answer state tests passed.")
