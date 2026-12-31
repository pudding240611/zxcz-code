import Foundation

/// Parsed real slash-command actions matching Web's `useComposerSend.ts` and `crossModelAudit.ts`.
enum SlashCommandDispatch: Equatable {
    case sideChat(prompt: String)
    case clearFreshSession
    case compact(text: String)
    case audit(focus: String)
    case model(query: String)
    case setInteractionMode(String)

    static func parse(_ rawText: String) -> SlashCommandDispatch? {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }
        let body = String(trimmed.dropFirst())
        let parts = splitCommandAndRest(body)
        let cmd = parts.command.lowercased()
        let rest = parts.rest.trimmingCharacters(in: .whitespacesAndNewlines)

        switch cmd {
        case "side", "btw":
            return .sideChat(prompt: rest)
        case "clear":
            return rest.isEmpty ? .clearFreshSession : nil
        case "compact":
            return .compact(text: trimmed)
        case "audit":
            return .audit(focus: rest)
        case "model":
            return .model(query: rest)
        case "plan":
            return rest.isEmpty ? .setInteractionMode("plan") : nil
        case "build", "default":
            return rest.isEmpty ? .setInteractionMode("default") : nil
        default:
            return nil
        }
    }

    private static func splitCommandAndRest(_ body: String) -> (command: String, rest: String) {
        if let wsIdx = body.firstIndex(where: { $0.isWhitespace }) {
            return (String(body[..<wsIdx]), String(body[wsIdx...]))
        }
        return (body, "")
    }
}

struct AuditReviewerTarget: Equatable {
    let instanceId: String
    let model: String
    let optionsSummary: String?
}

enum CrossModelAuditPromptBuilder {
    /// Exact parity with `packages/shared/src/crossModelAudit.ts:buildCrossModelAuditPrompt`.
    static func build(
        focus: String,
        scopeDescription: String? = nil,
        currentInstanceId: String? = nil,
        currentModel: String? = nil,
        configuredReviewers: [AuditReviewerTarget] = []
    ) -> String {
        let filteredReviewers = configuredReviewers.filter { candidate in
            guard let curInst = currentInstanceId, let curMod = currentModel else { return true }
            return !(candidate.instanceId == curInst && candidate.model == curMod)
        }
        let scope = scopeDescription?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedScope = (scope?.isEmpty == false ? scope! : "the current repository changes (`git diff`)")
        let trimmedFocus = focus.trimmingCharacters(in: .whitespacesAndNewlines)
        let focusLine = trimmedFocus.isEmpty ? "" : "\nAdditional audit focus: \(trimmedFocus)"

        let reviewerDirective: String
        if !filteredReviewers.isEmpty {
            let bullets = filteredReviewers.map { reviewer -> String in
                let suffix = reviewer.optionsSummary.map { " (\($0))" } ?? ""
                return "- `\(reviewer.instanceId)` / `\(reviewer.model)`\(suffix)"
            }.joined(separator: "\n")
            reviewerDirective = "Launch parallel read-only `delegate_task` reviews (`role: \"review\"`, `mode: \"async\"`) using these configured cross-model reviewers:\n\(bullets)"
        } else {
            reviewerDirective = "Call `orchestrator_capabilities` to inspect available providers/models, then launch 2 parallel read-only `delegate_task` reviews (`role: \"review\"`, `mode: \"async\"`) using distinct ready reviewer models from different providers/families than your own model."
        }

        return [
            "Run a **cross-model code audit** on \(resolvedScope).\(focusLine)",
            "",
            "Protocol:",
            "1. Do not modify files before the audit completes.",
            "2. \(reviewerDirective)",
            "3. Instruct every reviewer to stay strictly read-only, inspect the diff and surrounding code independently, and report ONLY **P0** (crash/data loss), **P1** (security/auth/correctness), and **P2** (edge-case/protocol bugs) with exact `file:line` citations and concrete repro/exploit paths (no style nits).",
            "4. End your turn while delegated reviews run (do not poll); when all reviewers finish, verify each finding against the source to filter false positives, and present a deduplicated summary highlighting consensus findings (flagged by multiple models) vs single-model findings with minimal fix recommendations. Wait for confirmation before editing.",
        ].joinLines()
    }
}

private extension Array where Element == String {
    func joinLines() -> String { joined(separator: "\n") }
}

/// Caret-aware trigger range replacement for `@mention` and `/command` completions.
enum CaretTriggerReplacement {
    static func replace(
        in text: String,
        utf16Range: NSRange,
        with replacement: String
    ) -> (text: String, newCaretUtf16: Int) {
        let ns = text as NSString
        let clampedLoc = max(0, min(utf16Range.location, ns.length))
        let clampedLen = max(0, min(utf16Range.length, ns.length - clampedLoc))
        let safeRange = NSRange(location: clampedLoc, length: clampedLen)
        let updated = ns.replacingCharacters(in: safeRange, with: replacement)
        let newCaret = clampedLoc + (replacement as NSString).length
        return (updated, newCaret)
    }
}

/// Computes `beforeRunId` for `queued-run.reorder` when moving a queued item up (`delta = -1`) or down (`delta = +1`).
enum QueuedRunReorderHelper {
    static func beforeRunId(runIds: [String], fromIndex: Int, delta: Int) -> String?? {
        let targetIndex = fromIndex + delta
        guard fromIndex >= 0, fromIndex < runIds.count,
              targetIndex >= 0, targetIndex < runIds.count,
              delta != 0 else {
            return nil
        }
        if delta < 0 {
            return .some(runIds[targetIndex])
        } else {
            // Moving down past `targetIndex` places it before `targetIndex + 1` (or at the end if `nil`).
            let afterTarget = targetIndex + 1
            return afterTarget < runIds.count ? .some(runIds[afterTarget]) : .some(nil)
        }
    }
}

enum ComposerFollowUpMode: String, Equatable, Sendable {
    case startImmediately = "start_immediately"
    case steerActive = "steer_active"
    case queueAfterActive = "queue_after_active"
}

struct ComposerFollowUpDecision: Equatable, Sendable {
    let mode: ComposerFollowUpMode
    let isInvertedPreview: Bool

    var willSteer: Bool { mode == .steerActive }
    var willQueue: Bool { mode == .queueAfterActive }
}

/// Pure Steer/Queue resolution honoring user default, 150ms modifier-hold inversion,
/// and slash-command mid-turn steering safety.
enum ComposerFollowUpResolver {
    static func resolve(
        hasActiveRun: Bool,
        hasSteerableRun: Bool,
        defaultQueueIfActive: Bool,
        invertModifierHeld: Bool,
        trimmedText: String
    ) -> ComposerFollowUpDecision {
        guard hasActiveRun else {
            return ComposerFollowUpDecision(mode: .startImmediately, isInvertedPreview: false)
        }
        // Never steer mid-turn with a slash command; always queue it safely after the active run.
        if trimmedText.hasPrefix("/") {
            return ComposerFollowUpDecision(mode: .queueAfterActive, isInvertedPreview: false)
        }
        guard hasSteerableRun else {
            return ComposerFollowUpDecision(mode: .queueAfterActive, isInvertedPreview: false)
        }
        let effectiveQueue = invertModifierHeld ? !defaultQueueIfActive : defaultQueueIfActive
        return ComposerFollowUpDecision(
            mode: effectiveQueue ? .queueAfterActive : .steerActive,
            isInvertedPreview: invertModifierHeld
        )
    }

    static func isSteerRejectionError(_ message: String) -> Bool {
        let lower = message.lowercased()
        return lower.contains("steer")
            || lower.contains("not steerable")
            || lower.contains("no active run")
            || lower.contains("run_not_active")
            || lower.contains("already finished")
            || lower.contains("not running")
    }
}
