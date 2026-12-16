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
        print("Composer draft ownership tests passed")
    }
}
