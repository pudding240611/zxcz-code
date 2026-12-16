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

    mutating func begin(on expected: Visit) -> Submission? {
        guard visit == expected, !needsSave, !isSending,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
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
