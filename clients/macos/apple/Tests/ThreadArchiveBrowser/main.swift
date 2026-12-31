import Foundation

private struct Row: Identifiable, Equatable {
    let id: String
    var title: String = ""
    var projectTitle: String? = nil
}

private enum Failure: LocalizedError {
    case offline
    var errorDescription: String? { "Offline" }
}

@MainActor private final class Gate<Value> {
    private var started: CheckedContinuation<Void, Never>?
    private var reply: CheckedContinuation<Value, Error>?

    func waitUntilStarted() async {
        if reply != nil { return }
        await withCheckedContinuation { started = $0 }
    }

    func call() async throws -> Value {
        try await withCheckedThrowingContinuation {
            reply = $0
            started?.resume()
            started = nil
        }
    }

    func finish(_ result: Result<Value, Error>) {
        reply!.resume(with: result)
        reply = nil
    }
}

@MainActor private func checkRecovery() async {
    let parent = Row(id: "parent"), side = Row(id: "side"), other = Row(id: "other")
    var available = [parent, side, other]
    var failing = true, reads = 0, restored: [String] = []
    let ack = Gate<Void>()
    let browser = ThreadArchiveBrowser(serverLabel: "A", fetch: {
        reads += 1
        if failing { throw Failure.offline }
        return available
    }, unarchive: { id in
        restored.append(id)
        try await ack.call()
    })

    precondition(reads == 0 && restored.isEmpty)
    await browser.refresh()
    precondition(browser.rows == nil && browser.error == "Offline" && browser.work == .idle)
    failing = false
    await browser.refresh()
    precondition(browser.rows == available && browser.error == nil)
    await browser.restore("normal")
    precondition(restored.isEmpty)

    let denied = Task { await browser.restore(parent.id) }
    await ack.waitUntilStarted()
    await browser.restore(parent.id)
    precondition(browser.work == .restoring(parent.id) && restored == ["parent"])
    ack.finish(.failure(Failure.offline))
    await denied.value
    precondition(browser.rows == available && browser.error == "Offline")

    let accepted = Task { await browser.restore(parent.id) }
    await ack.waitUntilStarted()
    available = [other] // The one command also restored the parent's side chat.
    ack.finish(.success(()))
    await accepted.value
    precondition(restored == ["parent", "parent"] && reads == 3 && browser.rows == [other])
    precondition(browser.error == nil && browser.work == .idle)
    let last = Task { await browser.restore(other.id) }
    await ack.waitUntilStarted()
    available = []
    failing = true // The write succeeded; only the subsequent read failed.
    ack.finish(.success(()))
    await last.value
    precondition(browser.rows == nil && browser.error?.hasPrefix("Thread restored.") == true)
    await browser.restore(other.id)
    precondition(restored == ["parent", "parent", "other"])

    failing = false
    await browser.refresh()
    precondition(browser.rows == [] && browser.error == nil)
}

@MainActor private func checkDiscardedVisits() async {
    let result = Gate<[Row]>()
    let oldA = ThreadArchiveBrowser(serverLabel: "A", fetch: { try await result.call() },
                                    unarchive: { _ in preconditionFailure() })
    let staleLoad = Task { await oldA.refresh() }
    await result.waitUntilStarted()
    oldA.close()

    let ack = Gate<Void>()
    var bReads = 0
    let b = ThreadArchiveBrowser(serverLabel: "B", fetch: {
        bReads += 1
        return [Row(id: "same")]
    }, unarchive: { _ in try await ack.call() })
    await b.refresh()
    let staleRestore = Task { await b.restore("same") }
    await ack.waitUntilStarted()
    b.close()

    let newA = ThreadArchiveBrowser(serverLabel: "A", fetch: { [Row(id: "new")] },
                                    unarchive: { _ in preconditionFailure() })
    await newA.refresh()
    result.finish(.failure(Failure.offline))
    ack.finish(.success(()))
    await staleLoad.value
    await staleRestore.value
    await b.restore("same")
    precondition(oldA.id != newA.id && bReads == 1)
    precondition(oldA.rows == nil && b.rows == nil && oldA.error == nil && b.error == nil)
    precondition(newA.rows == [Row(id: "new")] && newA.error == nil)
}

private func checkArchiveFilter() {
    let rows = [
        Row(id: "1", title: "审计 #209: A+ 远程 Git 适配器与任务桥", projectTitle: "zxcz Code"),
        Row(id: "2", title: "减配 B+C1: Connect 默认值与 provider 策略", projectTitle: "zxcz Code"),
        Row(id: "3", title: "Fix daemon reconnect backoff", projectTitle: "zxcz-runner"),
        Row(id: "4", title: "Scratch draft", projectTitle: nil),
    ]

    precondition(ThreadArchiveFilter.availableProjects(in: rows, projectTitle: \.projectTitle) == ["zxcz Code", "zxcz-runner"])

    // Multi-token search matches across title + project case-insensitively.
    let multi = ThreadArchiveFilter.filter(rows, query: "  zxcz  git  ", projectFilter: nil, title: \.title, projectTitle: \.projectTitle)
    precondition(multi.map(\.id) == ["1"])

    // Project filter narrows scope independently of query.
    let byProject = ThreadArchiveFilter.filter(rows, query: "", projectFilter: "zxcz-runner", title: \.title, projectTitle: \.projectTitle)
    precondition(byProject.map(\.id) == ["3"])

    // Combining project filter and query intersects both.
    let combined = ThreadArchiveFilter.filter(rows, query: "209", projectFilter: "zxcz-runner", title: \.title, projectTitle: \.projectTitle)
    precondition(combined.isEmpty)

    // Empty query + nil project preserves all rows in original order.
    let all = ThreadArchiveFilter.filter(rows, query: "   ", projectFilter: nil, title: \.title, projectTitle: \.projectTitle)
    precondition(all.map(\.id) == ["1", "2", "3", "4"])
}

await checkRecovery()
await checkDiscardedVisits()
checkArchiveFilter()
print("ThreadArchiveBrowser tests (recovery, discarded visits, search/project filter) passed.")
