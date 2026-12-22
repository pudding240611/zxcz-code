import Foundation

var diff = ThreadDiffState<String>()
let firstA = diff.begin()
diff.reset() // A → B
precondition(diff.finish(firstA, .success("stale A")) == nil)
precondition(diff.value == nil && !diff.isLoading)
let visitB = diff.begin()
diff.reset() // B → A, including the same thread ID in a different environment
let secondA = diff.begin()
let failure = NSError(domain: "diff-test", code: 1)
precondition(diff.finish(firstA, .success("stale A")) == nil)
precondition(diff.finish(visitB, .failure(failure)) == nil)
precondition(diff.value == nil && diff.isLoading)
precondition(diff.finish(secondA, .success("current A")) == nil)
precondition(diff.value == "current A" && !diff.isLoading)

let olderRefresh = diff.begin()
let newerRefresh = diff.begin()
precondition(diff.finish(olderRefresh, .failure(failure)) == nil && diff.isLoading)
precondition(diff.finish(newerRefresh, .success(nil)) == nil)
precondition(diff.value == nil && !diff.isLoading)
let failed = diff.begin()
precondition(diff.finish(failed, .failure(failure)) == failure.localizedDescription)
precondition(!diff.isLoading)

// DiffNoticeMetadata coverage (#208)
precondition(!DiffNoticeMetadata.none.hasNotice && !DiffNoticeMetadata.none.hasWarning)
precondition(DiffNoticeMetadata.none.badgeLabel == nil && DiffNoticeMetadata.none.bannerMessage == nil)

let truncatedOnly = DiffNoticeMetadata(truncated: true, incomplete: false, fallbackPreviewTitle: nil)
precondition(truncatedOnly.hasWarning && truncatedOnly.badgeLabel == "Truncated")
precondition(truncatedOnly.bannerMessage?.contains("truncated") == true)
precondition(truncatedOnly.emptyStateMessage?.contains("truncation") == true)

let incompleteOnly = DiffNoticeMetadata(truncated: false, incomplete: true, fallbackPreviewTitle: nil)
precondition(incompleteOnly.hasWarning && incompleteOnly.badgeLabel == "Incomplete")
precondition(incompleteOnly.bannerMessage?.contains("incomplete") == true)
precondition(incompleteOnly.emptyStateMessage?.contains("incomplete") == true)

let bothFallback = DiffNoticeMetadata(truncated: true, incomplete: true, fallbackPreviewTitle: "Working Tree")
precondition(bothFallback.hasWarning && bothFallback.badgeLabel == "Partial & Incomplete")
precondition(bothFallback.bannerMessage?.contains("Working Tree") == true)
precondition(bothFallback.bannerMessage?.contains("incomplete and truncated") == true)

// CheckpointDiffFallback classification (#208)
precondition(CheckpointDiffFallback.isEligible(errorMessage: "OrchestrationGetFullThreadDiffError: remote workspace unsupported"))
precondition(CheckpointDiffFallback.isEligible(errorMessage: "VcsProcessExitError: checkpoint ref not found"))
precondition(!CheckpointDiffFallback.isEligible(errorMessage: "Not connected to server"))
precondition(!CheckpointDiffFallback.isEligible(errorMessage: "websocket transport error: broken pipe"))
precondition(!CheckpointDiffFallback.isEligible(errorMessage: "Cloudflare Access blocked the request"))
print("ThreadDiffState tests passed.")
