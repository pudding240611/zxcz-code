import Foundation

private final class Gate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let resume = DispatchSemaphore(value: 0)
    func waitUntilStarted() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); resume.wait() }
    func finish() { resume.signal() }
}

private struct RecordedSave: Equatable, Sendable {
    let origin: ComposerDraftState.Origin
    let revision: UInt64
    let text: String
    let onMainThread: Bool
}

private final class SaveRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [RecordedSave] = []
    private var shouldFail = false
    private var activeGate: Gate?
    var entries: [RecordedSave] { lock.withLock { recorded } }
    func setShouldFail(_ fail: Bool) { lock.withLock { shouldFail = fail } }
    func setGate(_ gate: Gate?) { lock.withLock { activeGate = gate } }

    func record(_ save: ComposerDraftState.PendingSave) throws {
        let onMain = Thread.isMainThread
        let (gate, fail) = lock.withLock { () -> (Gate?, Bool) in
            let current = activeGate
            activeGate = nil
            return (current, shouldFail)
        }
        gate?.hold()
        if fail { throw CocoaError(.fileWriteUnknown) }
        lock.withLock {
            recorded.append(RecordedSave(
                origin: save.visit.origin, revision: save.revision, text: save.text, onMainThread: onMain
            ))
        }
    }
}

@MainActor private final class DraftBox {
    var state = ComposerDraftState()
    var completions: [(ComposerDraftState.PendingSave, Error?)] = []
    var sawError = false
}

@MainActor private func checkRapidTypingCoalescesOffMainWithin300ms() async {
    precondition(DraftSaveDebouncer.defaultDebounceNanoseconds <= 300_000_000)
    precondition(DraftSaveDebouncer.defaultMaxWaitNanoseconds <= 300_000_000)

    let origin = ComposerDraftState.Origin(environment: "server-1", thread: "thread-1")
    let box = DraftBox()
    box.state.open(origin, draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder()
    let debouncer = DraftSaveDebouncer(saveOperation: { try recorder.record($0) })
    debouncer.onComplete = { save, error in
        box.completions.append((save, error))
        if error == nil { box.state.markSaved(save) }
    }

    let start = DispatchTime.now().uptimeNanoseconds
    for text in ["h", "he", "hel", "hell", "hello"] {
        precondition(box.state.edit(text, on: visit))
        debouncer.schedule(box.state.pendingSave()!)
    }
    precondition(recorder.entries.isEmpty && box.state.needsSave && debouncer.hasPendingWork)

    await debouncer.waitForIdle()
    let elapsedMs = (DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
    precondition(recorder.entries.count == 1 && recorder.entries[0].text == "hello")
    precondition(recorder.entries[0].origin == origin && !recorder.entries[0].onMainThread)
    precondition(box.completions.count == 1 && box.completions[0].1 == nil)
    precondition(!box.state.needsSave && !debouncer.hasPendingWork && elapsedMs >= 150)
}

@MainActor private func checkContinuousTypingSavesWithinMaxWaitOffMain() async throws {
    let box = DraftBox()
    box.state.open(.init(environment: "server-1", thread: "thread-continuous"), draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder()
    let debouncer = DraftSaveDebouncer(
        debounceNanoseconds: 60_000_000, maxWaitNanoseconds: 120_000_000,
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in if error == nil { box.state.markSaved(save) } }

    var observedMidBurstSave = false
    for idx in 1...7 {
        precondition(box.state.edit("step-\(idx)", on: visit))
        debouncer.schedule(box.state.pendingSave()!)
        try await Task.sleep(nanoseconds: 35_000_000)
        if !recorder.entries.isEmpty { observedMidBurstSave = true }
    }
    await debouncer.waitForIdle()
    precondition(observedMidBurstSave && recorder.entries.last?.text == "step-7")
    precondition(recorder.entries.allSatisfy { !$0.onMainThread } && !box.state.needsSave)
}

@MainActor private func checkInFlightEditPreservesNeedsSaveAndFifoOrder() async {
    let box = DraftBox()
    box.state.open(.init(environment: "server-1", thread: "thread-inflight"), draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder()
    let firstGate = Gate()
    recorder.setGate(firstGate)
    let debouncer = DraftSaveDebouncer(
        debounceNanoseconds: 25_000_000, maxWaitNanoseconds: 50_000_000,
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in if error == nil { box.state.markSaved(save) } }

    precondition(box.state.edit("first", on: visit))
    let firstSave = box.state.pendingSave()!
    debouncer.schedule(firstSave)
    await firstGate.waitUntilStarted()

    precondition(box.state.edit("second", on: visit))
    let secondSave = box.state.pendingSave()!
    debouncer.schedule(secondSave)

    firstGate.finish()
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        DispatchQueue.main.async { continuation.resume() }
    }
    if box.state.hasSaved(firstSave) && !box.state.hasSaved(secondSave) { precondition(box.state.needsSave) }

    await debouncer.waitForIdle()
    precondition(recorder.entries.map(\.text) == ["first", "second"])
    precondition(recorder.entries.allSatisfy { !$0.onMainThread })
    precondition(box.state.hasSaved(firstSave) && box.state.hasSaved(secondSave) && !box.state.needsSave)
}

@MainActor private func checkFlushSyncAndFailureIsolation() async throws {
    let box = DraftBox()
    box.state.open(.init(environment: "server-1", thread: "thread-flush"), draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder()
    let debouncer = DraftSaveDebouncer(
        debounceNanoseconds: 5_000_000_000, maxWaitNanoseconds: 5_000_000_000,
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in if error == nil { box.state.markSaved(save) } }

    precondition(box.state.edit("flush on switch", on: visit))
    let pending = box.state.pendingSave()!
    debouncer.schedule(pending)
    precondition(recorder.entries.isEmpty && box.state.needsSave)
    try debouncer.flushSync(pending)
    box.state.markSaved(pending)
    precondition(recorder.entries.map(\.text) == ["flush on switch"] && !box.state.needsSave && !debouncer.hasPendingWork)
    try await Task.sleep(nanoseconds: 50_000_000)
    precondition(recorder.entries.count == 1)

    // Failed debounced save stays dirty; a later flush recovers and visit switch rejects stale marks.
    recorder.setShouldFail(true)
    let failingDebouncer = DraftSaveDebouncer(
        debounceNanoseconds: 25_000_000, maxWaitNanoseconds: 50_000_000,
        saveOperation: { try recorder.record($0) }
    )
    failingDebouncer.onComplete = { save, error in
        if error != nil { box.sawError = true } else { box.state.markSaved(save) }
    }
    precondition(box.state.edit("unsaved", on: visit))
    let failedSave = box.state.pendingSave()!
    failingDebouncer.schedule(failedSave)
    await failingDebouncer.waitForIdle()
    precondition(box.sawError && box.state.needsSave && !box.state.hasSaved(failedSave))

    recorder.setShouldFail(false)
    precondition(box.state.edit("recovered", on: visit))
    let recovered = box.state.pendingSave()!
    try failingDebouncer.flushSync(recovered)
    box.state.markSaved(recovered)
    precondition(!box.state.needsSave && box.state.hasSaved(failedSave) && box.state.hasSaved(recovered))

    box.state.open(.init(environment: "server-1", thread: "thread-b"), draft: "")
    precondition(box.state.edit("b draft", on: box.state.visit!))
    precondition(!box.state.markSaved(recovered) && box.state.needsSave)
}

await checkRapidTypingCoalescesOffMainWithin300ms()
try await checkContinuousTypingSavesWithinMaxWaitOffMain()
await checkInFlightEditPreservesNeedsSaveAndFifoOrder()
try await checkFlushSyncAndFailureIsolation()
print("Draft save debounce and off-main persistence tests passed")
