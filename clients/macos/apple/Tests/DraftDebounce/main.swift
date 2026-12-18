import Foundation

private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool { lock.withLock { value } }
    func set() { lock.withLock { value = true } }
}

private final class Gate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let resume = DispatchSemaphore(value: 0)
    func waitUntilStarted() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); resume.wait() }
    func finish() { resume.signal() }
}

private final class VirtualClock: @unchecked Sendable {
    private struct Waiter {
        let id: UUID
        let deadline: UInt64
        let continuation: CheckedContinuation<Void, Error>
    }

    private let lock = NSLock()
    private var currentTime: UInt64 = 0
    private var waiters: [Waiter] = []
    private var cancelledBeforeRegister: Set<UUID> = []

    var now: UInt64 { lock.withLock { currentTime } }
    var activeWaiterCount: Int { lock.withLock { waiters.count } }
    var nextDeadline: UInt64? { lock.withLock { waiters.map(\.deadline).min() } }

    func sleep(nanoseconds delay: UInt64) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                enum Action { case wait, resumeNow, cancelNow }
                let action: Action = lock.withLock {
                    if cancelledBeforeRegister.remove(id) != nil || Task.isCancelled {
                        return .cancelNow
                    }
                    if delay == 0 {
                        return .resumeNow
                    }
                    waiters.append(Waiter(id: id, deadline: currentTime &+ delay, continuation: continuation))
                    return .wait
                }
                switch action {
                case .wait: break
                case .resumeNow: continuation.resume()
                case .cancelNow: continuation.resume(throwing: CancellationError())
                }
            }
        } onCancel: {
            let cancelled: Waiter? = lock.withLock {
                if let idx = waiters.firstIndex(where: { $0.id == id }) {
                    return waiters.remove(at: idx)
                }
                cancelledBeforeRegister.insert(id)
                return nil
            }
            cancelled?.continuation.resume(throwing: CancellationError())
        }
    }

    func advance(by delta: UInt64) {
        let due: [Waiter] = lock.withLock {
            currentTime &+= delta
            let ready = waiters.filter { $0.deadline <= currentTime }
            waiters.removeAll { $0.deadline <= currentTime }
            return ready
        }
        for waiter in due {
            waiter.continuation.resume()
        }
    }

    func waitUntilActiveWaiter(expectedDeadline: UInt64) async {
        while true {
            let ready: Bool = lock.withLock {
                waiters.count == 1 && waiters[0].deadline == expectedDeadline
            }
            if ready { return }
            await Task.yield()
        }
    }
}

private struct RecordedSave: Equatable, Sendable {
    let origin: ComposerDraftState.Origin
    let revision: UInt64
    let text: String
    let onMainThread: Bool
    let recordedAt: UInt64
}

private final class SaveRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private let now: @Sendable () -> UInt64
    private var recorded: [RecordedSave] = []
    private var shouldFail = false
    private var activeGate: Gate?

    init(now: @escaping @Sendable () -> UInt64 = { 0 }) {
        self.now = now
    }

    var entries: [RecordedSave] { lock.withLock { recorded } }
    func setShouldFail(_ fail: Bool) { lock.withLock { shouldFail = fail } }
    func setGate(_ gate: Gate?) { lock.withLock { activeGate = gate } }

    func record(_ save: ComposerDraftState.PendingSave) throws {
        let onMain = Thread.isMainThread
        let timestamp = now()
        let (gate, fail) = lock.withLock { () -> (Gate?, Bool) in
            let current = activeGate
            activeGate = nil
            return (current, shouldFail)
        }
        gate?.hold()
        if fail { throw CocoaError(.fileWriteUnknown) }
        lock.withLock {
            recorded.append(RecordedSave(
                origin: save.visit.origin, revision: save.revision, text: save.text,
                onMainThread: onMain, recordedAt: timestamp
            ))
        }
    }
}

@MainActor private final class DraftBox {
    var state = ComposerDraftState()
    var completions: [(ComposerDraftState.PendingSave, Error?)] = []
    var sawError = false
}

private func drainQueue(_ queue: DispatchQueue) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        queue.async { continuation.resume() }
    }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        DispatchQueue.main.async { continuation.resume() }
    }
}

@MainActor private func checkRapidTypingCoalescesAtExactDeadlineWithin300ms() async {
    precondition(DraftSaveDebouncer.defaultDebounceNanoseconds <= 300_000_000)
    precondition(DraftSaveDebouncer.defaultMaxWaitNanoseconds <= 300_000_000)

    let clock = VirtualClock()
    let queue = DispatchQueue(label: "test.draft.rapid", qos: .utility)
    let origin = ComposerDraftState.Origin(environment: "server-1", thread: "thread-1")
    let box = DraftBox()
    box.state.open(origin, draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder(now: { clock.now })
    let debouncer = DraftSaveDebouncer(
        writerQueue: queue,
        now: { clock.now },
        sleep: { try await clock.sleep(nanoseconds: $0) },
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in
        box.completions.append((save, error))
        if error == nil { box.state.markSaved(save) }
    }

    for text in ["h", "he", "hel", "hell", "hello"] {
        precondition(box.state.edit(text, on: visit))
        debouncer.schedule(box.state.pendingSave()!)
    }
    await clock.waitUntilActiveWaiter(expectedDeadline: DraftSaveDebouncer.defaultDebounceNanoseconds)
    precondition(recorder.entries.isEmpty && box.state.needsSave && debouncer.hasPendingWork)

    // 1 ms before the debounce deadline: must not have written yet.
    clock.advance(by: DraftSaveDebouncer.defaultDebounceNanoseconds - 1_000_000)
    await drainQueue(queue)
    precondition(recorder.entries.isEmpty && box.state.needsSave)

    // At the exact 200 ms deadline (<= 300 ms): coalesced write dispatches off-main.
    clock.advance(by: 1_000_000)
    await debouncer.waitForIdle()
    precondition(recorder.entries.count == 1 && recorder.entries[0].text == "hello")
    precondition(recorder.entries[0].origin == origin && !recorder.entries[0].onMainThread)
    precondition(recorder.entries[0].recordedAt == DraftSaveDebouncer.defaultDebounceNanoseconds)
    precondition(recorder.entries[0].recordedAt <= 300_000_000)
    precondition(box.completions.count == 1 && box.completions[0].1 == nil)
    precondition(!box.state.needsSave && !debouncer.hasPendingWork)
}

@MainActor private func checkContinuousTypingDispatchesAtExactMaxWaitDeadline() async {
    let clock = VirtualClock()
    let queue = DispatchQueue(label: "test.draft.continuous", qos: .utility)
    let box = DraftBox()
    box.state.open(.init(environment: "server-1", thread: "thread-continuous"), draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder(now: { clock.now })
    let debouncer = DraftSaveDebouncer(
        writerQueue: queue,
        now: { clock.now },
        sleep: { try await clock.sleep(nanoseconds: $0) },
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in if error == nil { box.state.markSaved(save) } }

    // Type every 50 ms: without max-wait, the 200 ms debounce would keep resetting indefinitely.
    let stepNs: UInt64 = 50_000_000
    precondition(box.state.edit("step-1", on: visit))
    debouncer.schedule(box.state.pendingSave()!)
    await clock.waitUntilActiveWaiter(expectedDeadline: 200_000_000)

    let expectedDeadlines: [UInt64] = [250_000_000, 280_000_000, 280_000_000, 280_000_000, 280_000_000]
    for (offset, deadline) in expectedDeadlines.enumerated() {
        clock.advance(by: stepNs)
        precondition(box.state.edit("step-\(offset + 2)", on: visit))
        debouncer.schedule(box.state.pendingSave()!)
        await clock.waitUntilActiveWaiter(expectedDeadline: deadline)
        await drainQueue(queue)
        precondition(recorder.entries.isEmpty)
    }

    // At t = 279 ms (1 ms before max-wait), still no write.
    clock.advance(by: 29_000_000)
    await drainQueue(queue)
    precondition(recorder.entries.isEmpty)

    // At exact t = 280 ms (<= 300 ms), first write must dispatch immediately.
    clock.advance(by: 1_000_000)
    await debouncer.waitForIdle()
    precondition(recorder.entries.count == 1 && recorder.entries[0].text == "step-6")
    precondition(recorder.entries[0].recordedAt == DraftSaveDebouncer.defaultMaxWaitNanoseconds)
    precondition(recorder.entries[0].recordedAt <= 300_000_000 && !recorder.entries[0].onMainThread)
    precondition(!box.state.needsSave)

    // Subsequent edit after the max-wait flush starts a fresh debounce window.
    precondition(box.state.edit("step-7", on: visit))
    debouncer.schedule(box.state.pendingSave()!)
    await clock.waitUntilActiveWaiter(expectedDeadline: 480_000_000)
    clock.advance(by: 200_000_000)
    await debouncer.waitForIdle()
    precondition(recorder.entries.map(\.text) == ["step-6", "step-7"])
    precondition(recorder.entries[1].recordedAt == 480_000_000)
    precondition(recorder.entries.allSatisfy { !$0.onMainThread } && !box.state.needsSave)
}

@MainActor private func checkInFlightEditAndAsyncFifoFlushOffMain() async throws {
    let clock = VirtualClock()
    let queue = DispatchQueue(label: "test.draft.inflight", qos: .utility)
    let box = DraftBox()
    box.state.open(.init(environment: "server-1", thread: "thread-inflight"), draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder(now: { clock.now })
    let firstGate = Gate()
    recorder.setGate(firstGate)
    let debouncer = DraftSaveDebouncer(
        writerQueue: queue,
        now: { clock.now },
        sleep: { try await clock.sleep(nanoseconds: $0) },
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in if error == nil { box.state.markSaved(save) } }

    precondition(box.state.edit("first", on: visit))
    let firstSave = box.state.pendingSave()!
    debouncer.schedule(firstSave)
    await clock.waitUntilActiveWaiter(expectedDeadline: DraftSaveDebouncer.defaultDebounceNanoseconds)
    clock.advance(by: DraftSaveDebouncer.defaultDebounceNanoseconds)
    await firstGate.waitUntilStarted()

    // Schedule a second edit while the first write is blocked, then interactively flush asynchronously.
    precondition(box.state.edit("second", on: visit))
    let secondSave = box.state.pendingSave()!
    debouncer.schedule(secondSave)
    let asyncFlush = Task { @MainActor in
        try await debouncer.flush(secondSave)
        box.state.markSaved(secondSave)
    }

    // Main actor stays responsive while firstGate blocks the writer queue.
    await Task.yield()
    precondition(recorder.entries.isEmpty && box.state.needsSave)

    firstGate.finish()
    try await asyncFlush.value
    await debouncer.waitForIdle()
    precondition(recorder.entries.map(\.text) == ["first", "second"])
    precondition(recorder.entries.allSatisfy { !$0.onMainThread })
    precondition(box.state.hasSaved(firstSave) && box.state.hasSaved(secondSave) && !box.state.needsSave)
    // Advancing clock after flush must not emit a duplicate write.
    clock.advance(by: 1_000_000_000)
    await drainQueue(queue)
    precondition(recorder.entries.count == 2)
}

@MainActor private func checkTerminationDrainAndFailureIsolation() async throws {
    let clock = VirtualClock()
    let queue = DispatchQueue(label: "test.draft.termination", qos: .utility)
    let box = DraftBox()
    box.state.open(.init(environment: "server-1", thread: "thread-flush"), draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder(now: { clock.now })
    let debouncer = DraftSaveDebouncer(
        writerQueue: queue,
        now: { clock.now },
        sleep: { try await clock.sleep(nanoseconds: $0) },
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in
        if error != nil { box.sawError = true } else { box.state.markSaved(save) }
    }

    // Unconditional termination drain must wait for externally queued work even when composer is clean.
    let externalGate = Gate()
    let finishedExternal = Flag()
    queue.async {
        externalGate.hold()
        finishedExternal.set()
    }
    await externalGate.waitUntilStarted()
    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(25)) {
        externalGate.finish()
    }
    try debouncer.flushSyncForTermination(nil)
    precondition(finishedExternal.isSet)

    // Failed debounced save stays dirty; async flush recovers off-main and visit switch rejects stale marks.
    recorder.setShouldFail(true)
    precondition(box.state.edit("unsaved", on: visit))
    let failedSave = box.state.pendingSave()!
    debouncer.schedule(failedSave)
    await clock.waitUntilActiveWaiter(expectedDeadline: DraftSaveDebouncer.defaultDebounceNanoseconds)
    clock.advance(by: DraftSaveDebouncer.defaultDebounceNanoseconds)
    await debouncer.waitForIdle()
    precondition(box.sawError && box.state.needsSave && !box.state.hasSaved(failedSave))

    recorder.setShouldFail(false)
    precondition(box.state.edit("recovered", on: visit))
    let recovered = box.state.pendingSave()!
    try await debouncer.flush(recovered)
    box.state.markSaved(recovered)
    precondition(!box.state.needsSave && box.state.hasSaved(failedSave) && box.state.hasSaved(recovered))
    precondition(recorder.entries.last?.onMainThread == false)

    box.state.open(.init(environment: "server-1", thread: "thread-b"), draft: "")
    precondition(box.state.edit("b draft", on: box.state.visit!))
    precondition(!box.state.markSaved(recovered) && box.state.needsSave)

    // DraftVersion strictly orders revisions within a visit and across subsequent visits of the same origin.
    let sameOrigin = ComposerDraftState.Origin(environment: "server-1", thread: "thread-order")
    var orderState = ComposerDraftState()
    orderState.open(sameOrigin, draft: "")
    let firstVisit = orderState.visit!
    precondition(orderState.edit("v1-r1", on: firstVisit))
    let v1r1 = orderState.pendingSave()!
    precondition(orderState.edit("v1-r2", on: firstVisit))
    let v1r2 = orderState.pendingSave()!
    precondition(v1r2.version.isStrictlyNewer(than: v1r1.version))
    precondition(!v1r1.version.isStrictlyNewer(than: v1r2.version))
    precondition(!v1r1.version.isStrictlyNewer(than: v1r1.version))
    precondition(v1r1.version.isAtLeastAsNew(as: v1r1.version))

    orderState.open(nil)
    orderState.open(sameOrigin, draft: "")
    let secondVisit = orderState.visit!
    precondition(orderState.edit("v2-r1", on: secondVisit))
    let v2r1 = orderState.pendingSave()!
    precondition(v2r1.version.isStrictlyNewer(than: v1r2.version))
    precondition(!v1r2.version.isAtLeastAsNew(as: v2r1.version))
}

@MainActor private func checkDelayedMainActorTaskStillMeetsMaxWaitDeadline() async {
    let clock = VirtualClock()
    let queue = DispatchQueue(label: "test.draft.delayed-task", qos: .utility)
    let box = DraftBox()
    box.state.open(.init(environment: "server-1", thread: "thread-delayed"), draft: "")
    let visit = box.state.visit!
    let recorder = SaveRecorder(now: { clock.now })
    let debouncer = DraftSaveDebouncer(
        writerQueue: queue,
        now: { clock.now },
        sleep: { try await clock.sleep(nanoseconds: $0) },
        saveOperation: { try recorder.record($0) }
    )
    debouncer.onComplete = { save, error in if error == nil { box.state.markSaved(save) } }

    // First edit at t=0, second at t=150 ms, third at t=250 ms (absolute max-wait deadline is 280 ms).
    precondition(box.state.edit("at-0", on: visit))
    debouncer.schedule(box.state.pendingSave()!)
    await clock.waitUntilActiveWaiter(expectedDeadline: 200_000_000)

    clock.advance(by: 150_000_000)
    precondition(box.state.edit("at-150", on: visit))
    debouncer.schedule(box.state.pendingSave()!)
    await clock.waitUntilActiveWaiter(expectedDeadline: 280_000_000)

    clock.advance(by: 100_000_000) // t = 250 ms
    precondition(box.state.edit("at-250", on: visit))
    debouncer.schedule(box.state.pendingSave()!)
    // Simulate a busy MainActor: advance 25 ms (to t = 275 ms) BEFORE the scheduled Task starts.
    // Remaining sleep must be recomputed from the absolute 280 ms deadline (5 ms), not 30 ms (305 ms).
    clock.advance(by: 25_000_000)
    await clock.waitUntilActiveWaiter(expectedDeadline: 280_000_000)
    precondition(recorder.entries.isEmpty)

    clock.advance(by: 5_000_000) // exact t = 280 ms
    await debouncer.waitForIdle()
    precondition(recorder.entries.count == 1 && recorder.entries[0].text == "at-250")
    precondition(recorder.entries[0].recordedAt == 280_000_000 && recorder.entries[0].recordedAt <= 300_000_000)
    precondition(!box.state.needsSave)

    // If the MainActor is delayed past the absolute deadline before the Task starts, dispatch immediately.
    precondition(box.state.edit("win2-0", on: visit)) // t = 280 ms -> max-wait deadline = 560 ms
    debouncer.schedule(box.state.pendingSave()!)
    await clock.waitUntilActiveWaiter(expectedDeadline: 480_000_000)

    clock.advance(by: 150_000_000) // t = 430 ms
    precondition(box.state.edit("win2-150", on: visit))
    debouncer.schedule(box.state.pendingSave()!)
    await clock.waitUntilActiveWaiter(expectedDeadline: 560_000_000)

    clock.advance(by: 100_000_000) // t = 530 ms
    precondition(box.state.edit("win2-past", on: visit))
    debouncer.schedule(box.state.pendingSave()!)
    clock.advance(by: 40_000_000) // t = 570 ms, already past 560 ms before Task starts
    await debouncer.waitForIdle()
    precondition(clock.activeWaiterCount == 0)
    precondition(recorder.entries.count == 2 && recorder.entries[1].text == "win2-past")
    precondition(recorder.entries[1].recordedAt == 570_000_000 && !box.state.needsSave)
}

await checkRapidTypingCoalescesAtExactDeadlineWithin300ms()
await checkContinuousTypingDispatchesAtExactMaxWaitDeadline()
await checkDelayedMainActorTaskStillMeetsMaxWaitDeadline()
try await checkInFlightEditAndAsyncFifoFlushOffMain()
try await checkTerminationDrainAndFailureIsolation()
print("Draft save debounce and off-main persistence tests passed")
