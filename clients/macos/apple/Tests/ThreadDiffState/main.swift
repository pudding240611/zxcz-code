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
