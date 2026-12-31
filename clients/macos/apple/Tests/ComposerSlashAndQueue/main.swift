import Foundation

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

// 1. Real slash command parsing
expect(SlashCommandDispatch.parse("/side explain this diff") == .sideChat(prompt: "explain this diff"), "/side with prompt")
expect(SlashCommandDispatch.parse("/btw") == .sideChat(prompt: ""), "/btw without prompt")
expect(SlashCommandDispatch.parse("/clear") == .clearFreshSession, "/clear must arm fresh session")
expect(SlashCommandDispatch.parse("/clear extra") == nil, "/clear with args must not match")
expect(SlashCommandDispatch.parse("/compact keep api notes") == .compact(text: "/compact keep api notes"), "/compact preserves text")
expect(SlashCommandDispatch.parse("/audit auth edge cases") == .audit(focus: "auth edge cases"), "/audit extracts focus")
expect(SlashCommandDispatch.parse("/model gpt-5") == .model(query: "gpt-5"), "/model extracts query")
expect(SlashCommandDispatch.parse("/model") == .model(query: ""), "/model empty query opens picker")
expect(SlashCommandDispatch.parse("/plan") == .setInteractionMode("plan"), "/plan mode toggle")
expect(SlashCommandDispatch.parse("/build") == .setInteractionMode("default"), "/build mode toggle")
expect(SlashCommandDispatch.parse("regular text /side") == nil, "non-leading slash must not parse as slash command")

// 2. Cross-model audit prompt builder filters out current model
let auditPrompt = CrossModelAuditPromptBuilder.build(
    focus: "token refresh",
    currentInstanceId: "codex",
    currentModel: "gpt-5",
    configuredReviewers: [
        AuditReviewerTarget(instanceId: "codex", model: "gpt-5", optionsSummary: nil),
        AuditReviewerTarget(instanceId: "claude", model: "claude-opus", optionsSummary: "effort=high"),
    ]
)
expect(auditPrompt.contains("Additional audit focus: token refresh"), "focus line must be present")
expect(auditPrompt.contains("`claude` / `claude-opus` (effort=high)"), "distinct reviewer must be included")
expect(!auditPrompt.contains("`codex` / `gpt-5`"), "current model must be excluded from reviewers")

// 3. Caret-aware mention trigger & replacement in the middle of text
var popup = ComposerPopupState()
let visit = ComposerDraftState.Visit(
    origin: .init(environment: "env-1", thread: "t-1"),
    sequence: 1
)
let text = "Please check @src/ma and verify tests"
let caretAfterMa = ("Please check @src/ma" as NSString).length
let action = popup.updateTriggers(
    for: text,
    on: visit,
    hasWorkspaceRoot: true,
    caretUtf16Offset: caretAfterMa
)
expect(action.mentionSearchQuery == "src/ma", "expected mention query src/ma at caret, got \(action.mentionSearchQuery ?? "nil")")
expect(popup.triggerRangeUtf16 == NSRange(location: 13, length: 7), "unexpected trigger range \(String(describing: popup.triggerRangeUtf16))")

let replaced = CaretTriggerReplacement.replace(
    in: text,
    utf16Range: popup.triggerRangeUtf16!,
    with: "@src/main.swift "
)
expect(replaced.text == "Please check @src/main.swift  and verify tests", "mention must insert at caret preserving trailing text, got '\(replaced.text)'")
expect(replaced.newCaretUtf16 == 13 + ("@src/main.swift " as NSString).length, "new caret offset mismatch")

// 4. Queued run reorder beforeRunId calculation
let runIds = ["r1", "r2", "r3"]
expect(QueuedRunReorderHelper.beforeRunId(runIds: runIds, fromIndex: 0, delta: -1) == nil, "moving first item up is out of bounds")
expect(QueuedRunReorderHelper.beforeRunId(runIds: runIds, fromIndex: 2, delta: 1) == nil, "moving last item down is out of bounds")
expect(QueuedRunReorderHelper.beforeRunId(runIds: runIds, fromIndex: 1, delta: -1) == .some("r1"), "moving r2 up places before r1")
expect(QueuedRunReorderHelper.beforeRunId(runIds: runIds, fromIndex: 0, delta: 1) == .some("r3"), "moving r1 down places before r3")
expect(QueuedRunReorderHelper.beforeRunId(runIds: runIds, fromIndex: 1, delta: 1) == .some(nil), "moving r2 down places at end (nil)")

// 5. Steer/Queue follow-up resolver + modifier-hold inversion + slash-command mid-turn guard
let steerDefault = ComposerFollowUpResolver.resolve(
    hasActiveRun: true, hasSteerableRun: true, defaultQueueIfActive: false, invertModifierHeld: false, trimmedText: "fix tests"
)
expect(steerDefault.mode == .steerActive && !steerDefault.isInvertedPreview, "default steer with steerable run")

let steerInverted = ComposerFollowUpResolver.resolve(
    hasActiveRun: true, hasSteerableRun: true, defaultQueueIfActive: false, invertModifierHeld: true, trimmedText: "fix tests"
)
expect(steerInverted.mode == .queueAfterActive && steerInverted.isInvertedPreview, "holding Option must invert Steer -> Queue")

let queueInverted = ComposerFollowUpResolver.resolve(
    hasActiveRun: true, hasSteerableRun: true, defaultQueueIfActive: true, invertModifierHeld: true, trimmedText: "fix tests"
)
expect(queueInverted.mode == .steerActive && queueInverted.isInvertedPreview, "holding Option must invert Queue -> Steer")

let slashMidTurn = ComposerFollowUpResolver.resolve(
    hasActiveRun: true, hasSteerableRun: true, defaultQueueIfActive: false, invertModifierHeld: false, trimmedText: "/review"
)
expect(slashMidTurn.mode == .queueAfterActive && !slashMidTurn.isInvertedPreview, "slash commands must never steer mid-turn")

expect(ComposerFollowUpResolver.isSteerRejectionError("run_not_active: cannot steer finished turn"), "steer rejection detector")

print("ComposerSlashAndQueue slash parsing, audit builder, caret mention replacement, reorder, and follow-up resolver checks passed.")
