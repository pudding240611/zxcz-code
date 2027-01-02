import Foundation

private final class DraftVisitCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var nextValue: UInt64 = 0

    func next() -> UInt64 {
        lock.withLock {
            nextValue &+= 1
            return nextValue
        }
    }
}

struct ComposerDraftState {
    private static let visitCounter = DraftVisitCounter()

    struct Origin: Hashable, Sendable {
        let environment: String
        let thread: String
    }
    struct Visit: Hashable, Sendable {
        let origin: Origin
        let id: UUID
        let sequence: UInt64

        init(origin: Origin, id: UUID = UUID(), sequence: UInt64 = ComposerDraftState.visitCounter.next()) {
            self.origin = origin
            self.id = id
            self.sequence = sequence
        }
    }
    struct DraftVersion: Hashable, Sendable {
        let visit: Visit
        let revision: UInt64

        func isStrictlyNewer(than other: DraftVersion) -> Bool {
            if visit == other.visit {
                return revision > other.revision
            }
            return visit.sequence > other.visit.sequence
        }

        func isAtLeastAsNew(as other: DraftVersion) -> Bool {
            if visit == other.visit {
                return revision >= other.revision
            }
            return visit.sequence > other.visit.sequence
        }
    }
    struct Submission: Equatable, Sendable {
        let visit: Visit
        let id = UUID()
        let text: String
    }
    struct PendingSave: Equatable, Sendable {
        let visit: Visit
        let revision: UInt64
        let text: String

        var version: DraftVersion {
            DraftVersion(visit: visit, revision: revision)
        }
    }

    private(set) var visit: Visit?
    private(set) var text = ""
    private(set) var editRevision: UInt64 = 0
    private(set) var savedRevision: UInt64 = 0
    var needsSave: Bool { visit != nil && editRevision != savedRevision }
    private var sending: [Origin: Submission] = [:]
    var isSending: Bool { visit.map { sending[$0.origin] != nil } ?? false }

    func hasPendingSubmission(for origin: Origin) -> Bool { sending[origin] != nil }

    mutating func open(_ origin: Origin?, draft: String = "") {
        guard visit?.origin != origin else { return }
        visit = origin.map { Visit(origin: $0) }
        text = origin.flatMap { sending[$0]?.text } ?? draft
        editRevision = 0
        savedRevision = 0
    }

    /// Opens `origin` with an unpersisted in-memory draft (e.g. after a failed SQLite save
    /// on disconnect/switch) and keeps `needsSave == true` so persistence is retried.
    mutating func openUnpersisted(_ origin: Origin, draft: String) {
        open(origin, draft: draft)
        guard !isSending else { return }
        editRevision &+= 1
        if editRevision == savedRevision { editRevision &+= 1 }
    }

    mutating func edit(_ value: String, on expected: Visit) -> Bool {
        guard visit == expected, !isSending, text != value else { return false }
        text = value
        editRevision &+= 1
        if editRevision == savedRevision { editRevision &+= 1 }
        return true
    }

    func pendingSave() -> PendingSave? {
        guard needsSave, let visit else { return nil }
        return PendingSave(visit: visit, revision: editRevision, text: text)
    }

    mutating func saved() { savedRevision = editRevision }

    @discardableResult
    mutating func markSaved(_ save: PendingSave) -> Bool {
        guard visit == save.visit else { return false }
        if save.revision > savedRevision && save.revision <= editRevision {
            savedRevision = save.revision
        }
        return !needsSave
    }

    func hasSaved(_ save: PendingSave) -> Bool {
        visit == save.visit && savedRevision >= save.revision
    }

    mutating func begin(on expected: Visit, allowEmptyText: Bool = false) -> Submission? {
        guard visit == expected, !needsSave, !isSending else { return nil }
        guard allowEmptyText || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let submission = Submission(visit: expected, text: text)
        sending[expected.origin] = submission
        return submission
    }

    /// Reserves a submission immediately on Return so edits stay locked (`isSending == true`)
    /// while any pending draft flushes asynchronously off the main thread.
    mutating func beginPendingFlush(
        on expected: Visit,
        allowEmptyText: Bool = false
    ) -> (submission: Submission, pendingSave: PendingSave?)? {
        guard visit == expected, !isSending,
              allowEmptyText || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let pending = pendingSave()
        let submission = Submission(visit: expected, text: text)
        sending[expected.origin] = submission
        return (submission, pending)
    }

    // A return visit to the same origin remains locked to this submission until its ACK.
    @discardableResult
    mutating func finish(_ submission: Submission, cleared: Bool) -> Bool {
        let origin = submission.visit.origin
        guard sending[origin]?.id == submission.id else { return false }
        sending[origin] = nil
        guard visit?.origin == origin else { return false }
        if cleared { text = "" }
        return true
    }

    mutating func reloadSaved(_ draft: String) {
        text = draft
        editRevision &+= 1
        savedRevision = editRevision
    }
}

/// Coalesces rapid typing edits off the main thread onto a serial background queue,
/// saving within the configured max-wait bound (<= 300 ms). Interactive flushes run
/// asynchronously in FIFO order; synchronous draining is reserved for app termination.
@MainActor
final class DraftSaveDebouncer {
    typealias SaveOperation = @Sendable (ComposerDraftState.PendingSave) throws -> Void
    typealias CompletionHandler = @MainActor (ComposerDraftState.PendingSave, Error?) -> Void
    typealias ClockNow = @Sendable () -> UInt64
    typealias SleepOperation = @Sendable (UInt64) async throws -> Void

    nonisolated static let defaultDebounceNanoseconds: UInt64 = 200_000_000
    nonisolated static let defaultMaxWaitNanoseconds: UInt64 = 280_000_000

    private let debounceNanoseconds: UInt64
    private let maxWaitNanoseconds: UInt64
    private let writerQueue: DispatchQueue
    private let now: ClockNow
    private let sleep: SleepOperation
    private let saveOperation: SaveOperation
    var onComplete: CompletionHandler

    private var timerTask: Task<Void, Never>?
    private var pending: ComposerDraftState.PendingSave?
    private var firstPendingUptime: UInt64?
    private var inFlightCount = 0

    init(
        debounceNanoseconds: UInt64 = defaultDebounceNanoseconds,
        maxWaitNanoseconds: UInt64 = defaultMaxWaitNanoseconds,
        writerQueue: DispatchQueue = DispatchQueue(label: "dev.zxcz.code.draft-save", qos: .utility),
        now: @escaping ClockNow = { DispatchTime.now().uptimeNanoseconds },
        sleep: @escaping SleepOperation = { try await Task.sleep(nanoseconds: $0) },
        saveOperation: @escaping SaveOperation,
        onComplete: @escaping CompletionHandler = { _, _ in }
    ) {
        self.debounceNanoseconds = debounceNanoseconds
        self.maxWaitNanoseconds = max(debounceNanoseconds, maxWaitNanoseconds)
        self.writerQueue = writerQueue
        self.now = now
        self.sleep = sleep
        self.saveOperation = saveOperation
        self.onComplete = onComplete
    }

    var hasPendingWork: Bool {
        pending != nil || inFlightCount > 0
    }

    func schedule(_ save: ComposerDraftState.PendingSave) {
        let current = now()
        if pending?.visit != save.visit || firstPendingUptime == nil {
            firstPendingUptime = current
        }
        pending = save
        timerTask?.cancel()

        let start = firstPendingUptime ?? current
        let (debounceSum, debounceOverflow) = current.addingReportingOverflow(debounceNanoseconds)
        let debounceDeadline = debounceOverflow ? UInt64.max : debounceSum
        let (maxSum, maxOverflow) = start.addingReportingOverflow(maxWaitNanoseconds)
        let maxDeadline = maxOverflow ? UInt64.max : maxSum
        let deadline = min(debounceDeadline, maxDeadline)
        let now = self.now
        let sleep = self.sleep

        timerTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                let currentNow = now()
                guard deadline > currentNow else { break }
                do {
                    try await sleep(deadline - currentNow)
                } catch {
                    return
                }
            }
            guard !Task.isCancelled, let self else { return }
            self.dispatchPendingAsync()
        }
    }

    func cancel() {
        timerTask?.cancel()
        timerTask = nil
        pending = nil
        firstPendingUptime = nil
    }

    /// Cancels any pending debounce timer and immediately dispatches `save` asynchronously
    /// onto `writerQueue` in FIFO order without blocking the main actor.
    func enqueueImmediateFlush(_ save: ComposerDraftState.PendingSave) {
        timerTask?.cancel()
        timerTask = nil
        pending = save
        firstPendingUptime = nil
        dispatchPendingAsync()
    }

    /// Asynchronous FIFO flush for interactive actions (thread switch, send, pairing).
    /// Runs `saveOperation` off the main thread on `writerQueue` without blocking the UI.
    func flush(_ latest: ComposerDraftState.PendingSave?) async throws {
        timerTask?.cancel()
        timerTask = nil
        let target = latest ?? pending
        pending = nil
        firstPendingUptime = nil

        guard target != nil || inFlightCount > 0 else { return }
        if target != nil {
            inFlightCount += 1
        }
        let saveOperation = self.saveOperation
        do {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                writerQueue.async {
                    do {
                        if let target {
                            try saveOperation(target)
                        }
                        continuation.resume()
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
            }
            if target != nil {
                inFlightCount = max(0, inFlightCount - 1)
            }
        } catch {
            if target != nil {
                inFlightCount = max(0, inFlightCount - 1)
            }
            throw error
        }
    }

    /// Synchronous drain reserved strictly for app termination. Unconditionally drains
    /// `writerQueue` so any prior async writes finish before the process exits.
    func flushSyncForTermination(_ latest: ComposerDraftState.PendingSave?) throws {
        timerTask?.cancel()
        timerTask = nil
        let target = latest ?? pending
        pending = nil
        firstPendingUptime = nil

        let saveOperation = self.saveOperation
        try writerQueue.sync {
            if let target {
                try saveOperation(target)
            }
        }
    }

    func waitForIdle() async {
        while true {
            if let task = timerTask {
                await task.value
                continue
            }
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                writerQueue.async {
                    continuation.resume()
                }
            }
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                DispatchQueue.main.async {
                    continuation.resume()
                }
            }
            if timerTask == nil && pending == nil && inFlightCount == 0 {
                return
            }
        }
    }

    private func dispatchPendingAsync() {
        timerTask = nil
        guard let save = pending else {
            firstPendingUptime = nil
            return
        }
        pending = nil
        firstPendingUptime = nil
        inFlightCount += 1

        let saveOperation = self.saveOperation
        writerQueue.async { [weak self] in
            let saveError: Error?
            do {
                try saveOperation(save)
                saveError = nil
            } catch {
                saveError = error
            }
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.inFlightCount = max(0, self.inFlightCount - 1)
                    self.onComplete(save, saveError)
                }
            }
        }
    }
}

/// Visit- and origin-scoped pending attachments and rich-send state.
/// Prevents attachments pasted/dropped in thread A from leaking into thread B in the same pane,
/// and rejects late async drop/picker callbacks after navigating away from a visit.
struct ComposerAttachmentStore<Item: Identifiable & Equatable> {
    struct Submission: Equatable {
        let visit: ComposerDraftState.Visit
        let id = UUID()
        let itemIDs: [Item.ID]
    }

    private var activeVisit: ComposerDraftState.Visit?
    private var byOrigin: [ComposerDraftState.Origin: [Item]] = [:]
    private var sending: [ComposerDraftState.Origin: Submission] = [:]

    var currentVisit: ComposerDraftState.Visit? { activeVisit }

    var isSending: Bool {
        activeVisit.map { sending[$0.origin] != nil } ?? false
    }

    func isSending(for origin: ComposerDraftState.Origin) -> Bool {
        sending[origin] != nil
    }

    func items(for visit: ComposerDraftState.Visit?) -> [Item] {
        guard let visit, activeVisit == visit else { return [] }
        return byOrigin[visit.origin] ?? []
    }

    mutating func open(_ visit: ComposerDraftState.Visit?) {
        activeVisit = visit
    }

    mutating func discard(origin: ComposerDraftState.Origin) {
        byOrigin.removeValue(forKey: origin)
        sending.removeValue(forKey: origin)
        if activeVisit?.origin == origin {
            activeVisit = nil
        }
    }

    mutating func reset() {
        activeVisit = nil
        byOrigin.removeAll()
        sending.removeAll()
    }

    @discardableResult
    mutating func append(_ newItems: [Item], on expected: ComposerDraftState.Visit) -> Bool {
        guard !newItems.isEmpty, activeVisit == expected, sending[expected.origin] == nil else {
            return false
        }
        byOrigin[expected.origin, default: []].append(contentsOf: newItems)
        return true
    }

    @discardableResult
    mutating func remove(id: Item.ID, on expected: ComposerDraftState.Visit) -> Bool {
        guard activeVisit == expected, sending[expected.origin] == nil else { return false }
        guard var list = byOrigin[expected.origin] else { return false }
        let before = list.count
        list.removeAll { $0.id == id }
        if list.isEmpty {
            byOrigin.removeValue(forKey: expected.origin)
        } else {
            byOrigin[expected.origin] = list
        }
        return list.count != before
    }

    mutating func beginSend(on expected: ComposerDraftState.Visit) -> (submission: Submission, items: [Item])? {
        guard activeVisit == expected, sending[expected.origin] == nil else { return nil }
        let items = byOrigin[expected.origin] ?? []
        let submission = Submission(visit: expected, itemIDs: items.map(\.id))
        sending[expected.origin] = submission
        return (submission, items)
    }

    @discardableResult
    mutating func finishSend(_ submission: Submission, cleared: Bool) -> Bool {
        let origin = submission.visit.origin
        guard sending[origin]?.id == submission.id else { return false }
        sending.removeValue(forKey: origin)
        if cleared {
            let submitted = Set(submission.itemIDs)
            if var remaining = byOrigin[origin] {
                remaining.removeAll { submitted.contains($0.id) }
                if remaining.isEmpty {
                    byOrigin.removeValue(forKey: origin)
                } else {
                    byOrigin[origin] = remaining
                }
            }
        }
        return activeVisit?.origin == origin
    }
}

/// Preserves prompts that failed to send during transient network/server drops so they are never lost.
struct ComposerOutboxEntry: Identifiable, Equatable, Sendable {
    let id: UUID
    let environmentId: String
    let threadId: String
    let text: String
    let dispatchMode: String
    let targetRunId: String?
    let failureReason: String
    let createdAt: Date

    init(
        id: UUID = UUID(),
        environmentId: String,
        threadId: String,
        text: String,
        dispatchMode: String,
        targetRunId: String? = nil,
        failureReason: String,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.environmentId = environmentId
        self.threadId = threadId
        self.text = text
        self.dispatchMode = dispatchMode
        self.targetRunId = targetRunId
        self.failureReason = failureReason
        self.createdAt = createdAt
    }
}
