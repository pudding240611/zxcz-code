#if canImport(AppKit)
import AppKit
import SwiftUI
#endif

struct Row: Identifiable { let id: PaletteResultID }
let action = PaletteResultID.command("alpha")
let thread = PaletteResultID.thread("alpha")
let recent = PaletteResultID.thread("recent")
let modeA = PaletteResultID.command("mode:plan", threadID: "A")
let modeB = PaletteResultID.command("mode:plan", threadID: "B")
let all = PaletteResults(query: "", ids: [action, thread, recent])
var selection = PaletteNavigation()
selection.reconcile(from: all, to: all)
precondition(selection.selected == action)
selection.move(down: false, in: all.ids)
precondition(selection.selected == action)
selection.move(down: true, in: all.ids)
precondition(selection.selected == thread)
let reordered = PaletteResults(query: "", ids: [recent, thread, action])
selection.reconcile(from: all, to: reordered)
precondition(selection.selected == thread)
let filtered = PaletteResults(query: "recent", ids: [recent])
selection.reconcile(from: reordered, to: filtered)
precondition(selection.selected == recent)
selection.move(down: true, in: filtered.ids)
precondition(selection.selected == recent)
let empty = PaletteResults(query: "no match", ids: [])
selection.reconcile(from: filtered, to: empty)
selection.move(down: false, in: empty.ids)
precondition(selection.selected == nil)
let two = PaletteResults(query: "", ids: [modeA, action])
selection.reconcile(from: empty, to: two)
precondition(selection.selected == modeA)
let switchedThread = PaletteResults(query: "", ids: [modeB, action])
let rows = switchedThread.ids.map(Row.init)
precondition(selection.take(modeA, from: rows, environmentID: nil) == nil)
selection.reconcile(from: two, to: switchedThread)
precondition(selection.selected == nil && selection.take(nil, from: rows, environmentID: nil) == nil)
selection.move(down: true, in: switchedThread.ids)
precondition(selection.selected == modeB)
precondition(selection.take(modeB, from: rows, environmentID: "another") == nil)
let switchedEnvironment = PaletteResults(query: "", ids: switchedThread.ids, environmentID: "another")
selection.reconcile(from: switchedThread, to: switchedEnvironment)
precondition(selection.selected == nil)
selection.move(down: true, in: switchedEnvironment.ids)
precondition(selection.take(modeB, from: rows, environmentID: "another")?.id == modeB)
precondition(selection.take(modeB, from: rows, environmentID: "another") == nil)
print("Palette selection checks passed")

#if canImport(AppKit)
MainActor.assumeIsolated {
    _ = NSApplication.shared
    var moves: [Bool] = []
    var activated = 0
    var cancelled = 0
    var query = ""
    let field = PaletteSearchField(text: Binding(get: { query }, set: { query = $0 }),
                                   move: { moves.append($0) },
                                   submit: { activated += 1 }, cancel: { cancelled += 1 })
    let delegate = field.makeCoordinator()
    let editor = NSTextView()
    let up = #selector(NSStandardKeyBindingResponding.moveUp(_:))
    let down = #selector(NSStandardKeyBindingResponding.moveDown(_:))
    let enter = #selector(NSStandardKeyBindingResponding.insertNewline(_:))
    let escape = #selector(NSResponder.cancelOperation(_:))
    func key(_ flags: NSEvent.ModifierFlags = [], repeated: Bool = false, time: TimeInterval = 1) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: time,
                         windowNumber: 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r",
                         isARepeat: repeated, keyCode: 36)!
    }
    precondition(delegate.handle(up, in: editor, event: nil))
    precondition(delegate.handle(down, in: editor, event: nil))
    precondition(delegate.handle(enter, in: editor, event: key([.numericPad, .capsLock])))
    precondition(delegate.handle(enter, in: editor, event: key(repeated: true)))
    precondition(delegate.handle(escape, in: editor, event: nil))
    precondition(!delegate.handle(#selector(NSStandardKeyBindingResponding.moveLeft(_:)),
                                  in: editor, event: nil))
    for modifier in [NSEvent.ModifierFlags.option, .shift, .control, .command] {
        precondition(!delegate.handle(enter, in: editor, event: key(modifier)))
    }
    editor.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0),
                         replacementRange: NSRange(location: NSNotFound, length: 0))
    precondition(editor.hasMarkedText())
    for command in [up, down, enter, escape] {
        precondition(!delegate.handle(command, in: editor, event: nil))
    }
    editor.unmarkText()
    let candidateKey = key(time: 2)
    delegate.updateQuery("ni", marked: true, event: nil)
    precondition(query.isEmpty)
    delegate.updateQuery("你", marked: false, event: candidateKey)
    precondition(query == "你" && !delegate.handle(enter, in: editor, event: candidateKey))
    precondition(delegate.handle(enter, in: editor, event: key(time: 3)))
    precondition(moves == [false, true] && activated == 2 && cancelled == 1)

    // Verify optional ⌘↩ command-submit callback respects repeats, extra modifiers, and IME composition.
    var cmdActivated = 0
    let splitField = PaletteSearchField(
        text: Binding(get: { query }, set: { query = $0 }),
        move: { _ in },
        submit: { activated += 1 },
        onCommandSubmit: { cmdActivated += 1 },
        cancel: { cancelled += 1 }
    )
    let splitDelegate = splitField.makeCoordinator()
    precondition(splitDelegate.handle(enter, in: editor, event: key(.command, time: 10)))
    precondition(splitDelegate.handle(enter, in: editor, event: key(.command, repeated: true, time: 11)))
    precondition(!splitDelegate.handle(enter, in: editor, event: key([.command, .shift], time: 12)))
    precondition(!splitDelegate.handle(enter, in: editor, event: key(.option, time: 13)))
    editor.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0),
                         replacementRange: NSRange(location: NSNotFound, length: 0))
    precondition(!splitDelegate.handle(enter, in: editor, event: key(.command, time: 14)))
    editor.unmarkText()
    let splitCandidateKey = key(.command, time: 15)
    splitDelegate.updateQuery("ni", marked: true, event: nil)
    splitDelegate.updateQuery("你", marked: false, event: splitCandidateKey)
    precondition(!splitDelegate.handle(enter, in: editor, event: splitCandidateKey))
    precondition(cmdActivated == 1 && activated == 2)
}
print("AppKit field-editor checks passed")
#endif
