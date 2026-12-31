import AppKit
import SwiftUI

struct PaletteSearchField: NSViewRepresentable {
    @Binding var text: String
    var placeholder: String = "Jump to thread or run command..."
    var fontSize: CGFloat? = nil
    var move: (Bool) -> Void
    var submit: () -> Void
    var onCommandSubmit: (() -> Void)? = nil
    var cancel: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> PaletteNSTextField {
        let field = PaletteNSTextField()
        field.isBezeled = false
        field.isBordered = false
        field.drawsBackground = false
        if let fontSize {
            field.font = .systemFont(ofSize: fontSize)
        } else {
            field.font = .preferredFont(forTextStyle: .title3, options: [:])
        }
        field.placeholderString = placeholder
        field.setAccessibilityLabel("Search commands and threads")
        field.setAccessibilityHelp("Use the Up and Down arrows or Control-P / Control-N to choose a result, then press Return.")
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.onCommandSubmit = onCommandSubmit
        field.delegate = context.coordinator
        return field
    }

    func updateNSView(_ field: PaletteNSTextField, context: Context) {
        context.coordinator.parent = self
        field.onCommandSubmit = onCommandSubmit
        if field.placeholderString != placeholder {
            field.placeholderString = placeholder
        }
        let editor = field.currentEditor() as? NSTextView
        if editor?.hasMarkedText() != true, (editor?.string ?? field.stringValue) != text {
            field.stringValue = text
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: PaletteSearchField
        private var wasComposing = false
        private var compositionKeyTime: TimeInterval?
        init(_ parent: PaletteSearchField) { self.parent = parent }

        func controlTextDidChange(_ notification: Notification) {
            guard let field = notification.object as? NSTextField else { return }
            let editor = field.currentEditor() as? NSTextView
            updateQuery(editor?.string ?? field.stringValue, marked: editor?.hasMarkedText() == true,
                        event: NSApp?.currentEvent)
        }

        func updateQuery(_ value: String, marked: Bool, event: NSEvent?) {
            if marked {
                wasComposing = true
                return
            }
            if wasComposing {
                compositionKeyTime = event?.type == .keyDown ? event?.timestamp : nil
                wasComposing = false
            }
            parent.text = value
        }

        func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            handle(selector, in: textView, event: NSApp?.currentEvent)
        }

        func handle(_ selector: Selector, in textView: NSTextView, event key: NSEvent?) -> Bool {
            // Preserve the field editor's composition, selection and modified editing commands.
            guard !textView.hasMarkedText() else { return false }
            if let key, key.type == .keyDown {
                if key.timestamp == compositionKeyTime { return false }
                let mods = key.modifierFlags.intersection([.command, .control, .option, .shift])
                if !mods.isEmpty {
                    if selector == #selector(NSStandardKeyBindingResponding.insertNewline(_:)),
                       mods == .command,
                       let onCommandSubmit = parent.onCommandSubmit {
                        if key.isARepeat != true { onCommandSubmit() }
                        return true
                    }
                    // Support Emacs-style ⌃N / ⌃P navigation in palettes.
                    if mods == .control {
                        if selector == #selector(NSStandardKeyBindingResponding.moveDown(_:)) {
                            parent.move(true)
                            return true
                        }
                        if selector == #selector(NSStandardKeyBindingResponding.moveUp(_:)) {
                            parent.move(false)
                            return true
                        }
                    }
                    return false
                }
            }
            switch selector {
            case #selector(NSStandardKeyBindingResponding.moveUp(_:)): parent.move(false)
            case #selector(NSStandardKeyBindingResponding.moveDown(_:)): parent.move(true)
            case #selector(NSStandardKeyBindingResponding.insertNewline(_:)):
                if key?.type != .keyDown || key?.isARepeat != true { parent.submit() }
            case #selector(NSResponder.cancelOperation(_:)): parent.cancel()
            default: return false
            }
            return true
        }
    }

    final class PaletteNSTextField: NSTextField {
        var onCommandSubmit: (() -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            window?.makeFirstResponder(self)
        }

        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            guard let onCommandSubmit,
                  let editor = currentEditor() as? NSTextView,
                  window?.firstResponder === editor,
                  event.type == .keyDown,
                  event.keyCode == 36 || event.keyCode == 76,
                  event.modifierFlags.intersection([.command, .shift, .option, .control]) == .command,
                  !editor.hasMarkedText()
            else {
                return super.performKeyEquivalent(with: event)
            }
            if !event.isARepeat {
                onCommandSubmit()
            }
            return true
        }
    }
}
