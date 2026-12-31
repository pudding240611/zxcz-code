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

    // Verify real AppKit window.performKeyEquivalent dispatch on PaletteNSTextField.
    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 320, height: 80),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )
    let textField = PaletteSearchField.PaletteNSTextField(frame: NSRect(x: 8, y: 8, width: 300, height: 32))
    textField.delegate = splitDelegate
    window.contentView?.addSubview(textField)
    precondition(window.makeFirstResponder(textField))
    guard let liveEditor = textField.currentEditor() as? NSTextView else {
        preconditionFailure("Expected PaletteNSTextField field editor to be active")
    }

    var liveCmdCount = 0
    textField.onCommandSubmit = { liveCmdCount += 1 }
    let cmdReturn = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 20,
        windowNumber: window.windowNumber, context: nil, characters: "\r",
        charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36
    )!
    let cmdReturnRepeat = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 21,
        windowNumber: window.windowNumber, context: nil, characters: "\r",
        charactersIgnoringModifiers: "\r", isARepeat: true, keyCode: 36
    )!
    let cmdKeypadEnter = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [.command, .numericPad], timestamp: 22,
        windowNumber: window.windowNumber, context: nil, characters: "\u{3}",
        charactersIgnoringModifiers: "\u{3}", isARepeat: false, keyCode: 76
    )!
    let cmdShiftReturn = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [.command, .shift], timestamp: 23,
        windowNumber: window.windowNumber, context: nil, characters: "\r",
        charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36
    )!
    let cmdOptionReturn = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [.command, .option], timestamp: 24,
        windowNumber: window.windowNumber, context: nil, characters: "\r",
        charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36
    )!
    let cmdControlReturn = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [.command, .control], timestamp: 25,
        windowNumber: window.windowNumber, context: nil, characters: "\r",
        charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36
    )!

    // (a) QuickSwitcher with onCommandSubmit handles ⌘↩ and ⌘KeypadEnter, ignores repeats and extra modifiers.
    precondition(window.performKeyEquivalent(with: cmdReturn))
    precondition(window.performKeyEquivalent(with: cmdReturnRepeat))
    precondition(window.performKeyEquivalent(with: cmdKeypadEnter))
    precondition(!window.performKeyEquivalent(with: cmdShiftReturn))
    precondition(!window.performKeyEquivalent(with: cmdOptionReturn))
    precondition(!window.performKeyEquivalent(with: cmdControlReturn))
    precondition(liveCmdCount == 2)

    // (b) IME composition (hasMarkedText) must return false and not trigger onCommandSubmit or plain submit.
    let activatedBeforeIme = activated
    liveEditor.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0),
                             replacementRange: NSRange(location: NSNotFound, length: 0))
    precondition(liveEditor.hasMarkedText())
    precondition(!textField.performKeyEquivalent(with: cmdReturn))
    precondition(!window.performKeyEquivalent(with: cmdReturn))
    precondition(liveCmdCount == 2 && activated == activatedBeforeIme)
    liveEditor.unmarkText()

    // (c) CommandPalette without onCommandSubmit must not trigger plain submit.
    textField.onCommandSubmit = nil
    textField.delegate = delegate
    let prevActivated = activated
    _ = window.performKeyEquivalent(with: cmdReturn)
    precondition(activated == prevActivated)

    // (d) ⌃N / ⌃P move selection when not composing.
    let movesBeforeCtrl = moves.count
    precondition(delegate.handle(down, in: editor, event: key(.control, time: 30)))
    precondition(delegate.handle(up, in: editor, event: key(.control, time: 31)))
    precondition(moves.suffix(2) == [true, false] && moves.count == movesBeforeCtrl + 2)
}
print("AppKit field-editor checks passed")
#endif

// Verify CamelCase fuzzy matcher, time-decaying Frecency store, and ArmedHover.
do {
    let camel = PaletteFuzzyMatcher.score(query: "itd", candidate: "Inspect Thread Diff")
    let miss = PaletteFuzzyMatcher.score(query: "xyz", candidate: "Inspect Thread Diff")
    precondition(camel != nil && miss == nil, "CamelCase acronym 'itd' must match 'Inspect Thread Diff'")
    let prefix = PaletteFuzzyMatcher.score(query: "new", candidate: "New Thread")!
    let inner = PaletteFuzzyMatcher.score(query: "new", candidate: "Open New Window")!
    precondition(prefix > inner, "Prefix match should outrank inner match")

    let suiteName = "dev.zxcz.palette.frecency.test.\(UUID().uuidString)"
    let testDefaults = UserDefaults(suiteName: suiteName)!
    let frecency = PaletteFrecencyStore(defaults: testDefaults, storageKey: "test")
    frecency.recordUse(key: "cmd:diff", now: 1_000)
    let fresh = frecency.score(for: "cmd:diff", now: 1_000)
    let decayed = frecency.score(for: "cmd:diff", now: 1_000 + 72 * 3600)
    precondition(fresh > 0 && abs(decayed - fresh * 0.5) < 0.01, "Frecency should halve after 72h half-life")
    testDefaults.removePersistentDomain(forName: suiteName)

    var hover = PaletteArmedHover()
    precondition(hover.handleHover(id: "row-1"))
    hover.disarmForKeyboardNavigation(currentHoverId: "row-1")
    precondition(!hover.handleHover(id: "row-1"), "Disarmed hover must ignore stationary pointer on same row")
    precondition(hover.handleHover(id: "row-2"), "Moving pointer to a different row re-arms hover")
    print("Fuzzy, Frecency & ArmedHover checks passed")
}

// Verify QuickSwitcherNavigation keeps stable selection across async server match insertion,
// wraps around on Up/Down, resets on query change, and falls back cleanly on removal.
do {
    var qs = QuickSwitcherNavigation()
    qs.reconcile(query: "", threadIds: [])
    precondition(qs.selectedThreadId == nil && qs.resolvedSelection(in: []) == nil)

    qs.reconcile(query: "auth", threadIds: ["t1", "t2", "t3"])
    precondition(qs.selectedThreadId == "t1")
    qs.move(down: true, in: ["t1", "t2", "t3"])
    precondition(qs.selectedThreadId == "t2")

    // Async server search inserts "t0" at the top under the same query -> selection stays anchored on "t2".
    qs.reconcile(query: "auth", threadIds: ["t0", "t1", "t2", "t3"])
    precondition(qs.selectedThreadId == "t2")

    // Wrap around from last -> first and first -> last.
    qs.move(down: true, in: ["t0", "t1", "t2", "t3"])
    precondition(qs.selectedThreadId == "t3")
    qs.move(down: true, in: ["t0", "t1", "t2", "t3"])
    precondition(qs.selectedThreadId == "t0")
    qs.move(down: false, in: ["t0", "t1", "t2", "t3"])
    precondition(qs.selectedThreadId == "t3")

    // Query change resets selection to the top match.
    qs.reconcile(query: "auth2", threadIds: ["t0", "t1", "t3"])
    precondition(qs.selectedThreadId == "t0")

    // Removing the currently selected item under the same query falls back to first remaining item.
    qs.reconcile(query: "auth2", threadIds: ["t1", "t3"])
    precondition(qs.selectedThreadId == "t1")
}
print("QuickSwitcher navigation checks passed")
