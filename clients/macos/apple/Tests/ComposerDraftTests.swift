import Foundation

@main
struct ComposerDraftTests {
    static func main() {
        let a = ComposerDraftState.Origin(environment: "server-1", thread: "same")
        let b = ComposerDraftState.Origin(environment: "server-2", thread: "same")
        var state = ComposerDraftState()
        state.open(a, draft: "你好")
        let a1 = state.visit!
        precondition(state.edit("未发送", on: a1) && state.begin(on: a1) == nil)
        state.saved()
        let first = state.begin(on: a1)!
        precondition(state.isSending && state.text == "未发送")
        precondition(!state.edit("late event", on: a1) && state.begin(on: a1) == nil)
        state.open(b, draft: "b")
        let b1 = state.visit!
        precondition(!state.edit("stale a input", on: a1) && state.begin(on: a1) == nil)
        precondition(state.edit("b unsent", on: b1))
        state.saved()
        precondition(!state.finish(first, cleared: false))
        precondition(state.text == "b unsent" && !state.isSending)
        let sendB = state.begin(on: b1)!
        state.open(a, draft: "未发送")
        let a2 = state.visit!
        precondition(a1 != a2 && state.text == "未发送")
        let retried = state.begin(on: a2)!
        precondition(retried.id != first.id)
        precondition(!state.finish(first, cleared: true) && state.isSending)
        state.open(b)
        precondition(state.isSending && state.text == "b unsent")
        precondition(!state.finish(retried, cleared: true))
        precondition(state.text == "b unsent" && state.isSending)
        precondition(state.finish(sendB, cleared: true) && state.text.isEmpty && !state.isSending)
        state.open(a, draft: "identical")
        let a3 = state.visit!
        let beforeEdit = state.begin(on: a3)!
        precondition(state.finish(beforeEdit, cleared: false))
        precondition(!state.edit("identical", on: a3) && !state.needsSave)
        precondition(state.edit("new", on: a3))
        state.saved()
        precondition(state.edit("identical", on: a3))
        state.saved()
        let replacement = state.begin(on: a3)!
        precondition(!state.finish(beforeEdit, cleared: true) && state.text == "identical")
        precondition(state.finish(replacement, cleared: false))
        state.reloadSaved("newer saved copy")
        precondition(state.text == "newer saved copy")
        state.open(nil)
        precondition(state.visit == nil && state.text.isEmpty && state.begin(on: a3) == nil)

        // Empty-text submissions are rejected by default, but allowed when images are attached.
        state.open(a, draft: "")
        let emptyVisit = state.visit!
        precondition(state.begin(on: emptyVisit) == nil)
        let imageOnly = state.begin(on: emptyVisit, allowEmptyText: true)!
        precondition(state.isSending && state.hasPendingSubmission(for: a) && imageOnly.text.isEmpty)
        precondition(!state.edit("blocked while sending", on: emptyVisit))
        precondition(state.begin(on: emptyVisit, allowEmptyText: true) == nil)
        state.open(b, draft: "other")
        precondition(!state.isSending && state.text == "other")
        state.open(a, draft: "")
        precondition(state.isSending && state.text.isEmpty)
        precondition(state.finish(imageOnly, cleared: true) && !state.isSending && !state.hasPendingSubmission(for: a))

        // Verify attachments are strictly per-thread and visit-scoped.
        struct FakeAttachment: Identifiable, Equatable {
            let id: String
            let label: String
        }
        let threadA = ComposerDraftState.Origin(environment: "server-1", thread: "thread-A")
        let threadB = ComposerDraftState.Origin(environment: "server-1", thread: "thread-B")
        var attachments = ComposerAttachmentStore<FakeAttachment>()
        state.open(threadA, draft: "")
        let visitA1 = state.visit!
        attachments.open(visitA1)
        let privateShot = FakeAttachment(id: "img_a1", label: "private.png")
        precondition(attachments.append([privateShot], on: visitA1))
        precondition(attachments.items(for: visitA1) == [privateShot])

        // Switching the same pane to thread B must never expose A's screenshot.
        state.open(threadB, draft: "")
        let visitB1 = state.visit!
        attachments.open(visitB1)
        precondition(attachments.items(for: visitB1).isEmpty)
        precondition(attachments.items(for: visitA1).isEmpty)
        // Late drop/upload callback from visitA1 must be rejected while viewing B.
        precondition(!attachments.append([FakeAttachment(id: "img_late", label: "late.png")], on: visitA1))
        precondition(attachments.items(for: visitB1).isEmpty)

        // Returning to A creates visitA2: A's own attachment is preserved, but visitA1 is still stale.
        state.open(threadA, draft: "")
        let visitA2 = state.visit!
        attachments.open(visitA2)
        precondition(attachments.items(for: visitA2) == [privateShot])
        precondition(!attachments.append([FakeAttachment(id: "img_stale", label: "stale.png")], on: visitA1))

        // Starting a rich send on A locks only A; switching to B allows B to attach and send independently.
        let startedA = attachments.beginSend(on: visitA2)!
        precondition(startedA.items == [privateShot] && attachments.isSending)
        state.open(threadB, draft: "")
        let visitB2 = state.visit!
        attachments.open(visitB2)
        let shotB = FakeAttachment(id: "img_b1", label: "b.png")
        precondition(!attachments.isSending)
        precondition(attachments.append([shotB], on: visitB2))
        // Completing A's send while viewing B clears only A's items and preserves B's.
        precondition(!attachments.finishSend(startedA.submission, cleared: true))
        precondition(attachments.items(for: visitB2) == [shotB])
        state.open(threadA, draft: "")
        let visitA3 = state.visit!
        attachments.open(visitA3)
        precondition(attachments.items(for: visitA3).isEmpty)

        // Server switch resets all attachments.
        attachments.reset()
        precondition(attachments.currentVisit == nil && attachments.items(for: visitB2).isEmpty)
        print("Composer draft and attachment ownership tests passed")
    }
}
