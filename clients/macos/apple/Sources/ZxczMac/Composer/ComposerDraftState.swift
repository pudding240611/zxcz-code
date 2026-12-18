import Foundation

struct ComposerDraftState {
    struct Origin: Hashable {
        let environment: String
        let thread: String
    }
    struct Visit: Hashable {
        let origin: Origin
        let id = UUID()
    }
    struct Submission: Equatable {
        let visit: Visit
        let id = UUID()
        let text: String
    }

    private(set) var visit: Visit?
    private(set) var text = ""
    private(set) var needsSave = false
    private var sending: [Origin: Submission] = [:]
    var isSending: Bool { visit.map { sending[$0.origin] != nil } ?? false }

    func hasPendingSubmission(for origin: Origin) -> Bool { sending[origin] != nil }

    mutating func open(_ origin: Origin?, draft: String = "") {
        guard visit?.origin != origin else { return }
        visit = origin.map { Visit(origin: $0) }
        text = origin.flatMap { sending[$0]?.text } ?? draft
        needsSave = false
    }

    mutating func edit(_ value: String, on expected: Visit) -> Bool {
        guard visit == expected, !isSending, text != value else { return false }
        text = value
        needsSave = true
        return true
    }

    mutating func saved() { needsSave = false }

    mutating func begin(on expected: Visit, allowEmptyText: Bool = false) -> Submission? {
        guard visit == expected, !needsSave, !isSending else { return nil }
        guard allowEmptyText || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let submission = Submission(visit: expected, text: text)
        sending[expected.origin] = submission
        return submission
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
        needsSave = false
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
