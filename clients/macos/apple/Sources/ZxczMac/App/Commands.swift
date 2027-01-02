import Observation
import SwiftUI

/// Lightweight per-window signal bridge connecting menu bar commands to the focused workbench pane.
@MainActor
@Observable
final class WorkbenchCommandBridge {
    var toggleTerminalSignal: Int = 0
    var toggleModelPickerSignal: Int = 0
    var cycleEffortSignal: Int = 0
    var focusFindFieldSignal: Int = 0
    var findStepSignal: Int = 0
    var findStepDirection: Int = 1
    var surfaceRequestSignal: Int = 0
    var requestedSurface: String = "conversation"

    var canToggleTerminal: Bool = false
    var canToggleModelPicker: Bool = false
    var canCycleEffort: Bool = false
    var canNavigateFindMatches: Bool = false

    func requestToggleTerminal() {
        toggleTerminalSignal &+= 1
    }

    func requestToggleModelPicker() {
        toggleModelPickerSignal &+= 1
    }

    func requestCycleEffort() {
        cycleEffortSignal &+= 1
    }

    func requestFocusFindField() {
        focusFindFieldSignal &+= 1
    }

    func requestFindStep(_ direction: Int) {
        findStepDirection = direction >= 0 ? 1 : -1
        findStepSignal &+= 1
    }

    func requestSurface(_ rawSurface: String) {
        requestedSurface = rawSurface
        surfaceRequestSignal &+= 1
    }
}

/// Focused scene actions exposed by the active main or dedicated thread window to `ZxczMenuCommands`.
struct WorkbenchFocusedActions {
    var toggleSidebar: (() -> Void)?
    var toggleTerminal: (() -> Void)?
    var canToggleTerminal: Bool = false

    var openFind: (() -> Void)?
    var findNext: (() -> Void)?
    var findPrevious: (() -> Void)?
    var canFind: Bool = false
    var canNavigateFindMatches: Bool = false

    var toggleModelPicker: (() -> Void)?
    var canToggleModelPicker: Bool = false
    var cycleReasoningEffort: (() -> Void)?
    var canCycleReasoningEffort: Bool = false
    var togglePlanMode: (() -> Void)?
    var isPlanMode: Bool = false
    var canTogglePlanMode: Bool = false

    var openConversationSurface: (() -> Void)?
    var openChangesSurface: (() -> Void)?
    var openFilesSurface: (() -> Void)?
    var canSwitchSurface: Bool = false

    var goBack: (() -> Void)?
    var canGoBack: Bool = false
    var goForward: (() -> Void)?
    var canGoForward: Bool = false
    var selectPreviousThread: (() -> Void)?
    var selectNextThread: (() -> Void)?
    var selectNextAttentionThread: (() -> Void)?
    var selectPreviousAttentionThread: (() -> Void)?
    var hasAttentionThreads: Bool = false
    var jumpToThread: ((Int) -> Void)?
    var jumpThreadTitles: [String] = []

    var toggleSettleThread: (() -> Void)?
    var isActiveThreadSettled: Bool = false
    var togglePinThread: (() -> Void)?
    var isActiveThreadPinned: Bool = false
    var archiveActiveThread: (() -> Void)?
    var stopActiveRun: (() -> Void)?
    var hasActiveRun: Bool = false
    var hasActionableThread: Bool = false
    var openThreadInNewWindow: (() -> Void)?
}

private struct WorkbenchFocusedActionsKey: FocusedValueKey {
    typealias Value = WorkbenchFocusedActions
}

extension FocusedValues {
    var workbenchActions: WorkbenchFocusedActions? {
        get { self[WorkbenchFocusedActionsKey.self] }
        set { self[WorkbenchFocusedActionsKey.self] = newValue }
    }
}

private extension View {
    @ViewBuilder
    func optionalKeyboardShortcut(_ shortcut: KeyboardShortcut?) -> some View {
        if let shortcut {
            self.keyboardShortcut(shortcut)
        } else {
            self
        }
    }
}

private extension ResolvedMenuBinding {
    var swiftUIShortcut: KeyboardShortcut? {
        guard let activeKey else { return nil }
        guard let equivalent = Self.keyEquivalent(for: activeKey) else { return nil }
        var eventModifiers: EventModifiers = []
        if activeModifiers.contains(.command) { eventModifiers.insert(.command) }
        if activeModifiers.contains(.shift) { eventModifiers.insert(.shift) }
        if activeModifiers.contains(.option) { eventModifiers.insert(.option) }
        if activeModifiers.contains(.control) { eventModifiers.insert(.control) }
        return KeyboardShortcut(equivalent, modifiers: eventModifiers)
    }

    private static func keyEquivalent(for key: String) -> KeyEquivalent? {
        switch key.lowercased() {
        case " ", "space": return .space
        case "escape": return .escape
        case "return", "enter": return .return
        case "tab": return .tab
        case "delete", "backspace": return .delete
        case "arrowup": return .upArrow
        case "arrowdown": return .downArrow
        case "arrowleft": return .leftArrow
        case "arrowright": return .rightArrow
        default:
            guard key.count == 1, let ch = key.first else { return nil }
            return KeyEquivalent(ch)
        }
    }
}

/// Complete macOS menu bar (`App / File / Edit / View / Thread / Go / Window / Help`)
/// with Web-aligned, conflict-free shortcuts synced from server keybindings.
struct ZxczMenuCommands: Commands {
    let store: ClientStore?
    @FocusedValue(\.workbenchActions) private var actions

    private static let fallbackBindingsById = MenuShortcutResolver.resolveById(serverRules: [])
    private var hasStore: Bool { store != nil }

    private func menuShortcut(for id: String) -> KeyboardShortcut? {
        let binding = store?.resolvedMenuBindingsById[id] ?? Self.fallbackBindingsById[id]
        return binding?.swiftUIShortcut
    }

    var body: some Commands {
        // MARK: - App Menu
        CommandGroup(after: .appInfo) {
            Button("Check for Updates…") {
                AppUpdater.shared.checkForUpdates(interactive: true)
            }
        }

        CommandGroup(after: .appSettings) {
            Button("Connect / Pair Server…") {
                store?.showPairingSheet = true
            }
            .optionalKeyboardShortcut(menuShortcut(for: "app.pair"))
            .disabled(!hasStore)

            Button("Reconnect Now") {
                store?.reconnectNow()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "app.reconnect"))
            .disabled(!hasStore)
        }

        // MARK: - File Menu
        CommandGroup(replacing: .newItem) {
            Button("New Thread") {
                store?.quickCreateThread()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "file.newThread"))
            .disabled(!hasStore)

            Button("New Worktree / Custom Thread…") {
                store?.showNewThreadSheet = true
            }
            .optionalKeyboardShortcut(menuShortcut(for: "file.newCustomThread"))
            .disabled(!hasStore)

            Button("New Project…") {
                store?.showNewProjectSheet = true
            }
            .optionalKeyboardShortcut(menuShortcut(for: "file.newProject"))
            .disabled(!hasStore)

            Divider()

            Button("Multi-Model Broadcast…") {
                store?.showMultiModelSheet = true
            }
            .optionalKeyboardShortcut(menuShortcut(for: "file.multiModel"))
            .disabled(!hasStore)

            Button("Quick Prompt Panel…") {
                if let store {
                    QuickPromptPanelController.shared.toggle(store: store)
                }
            }
            .optionalKeyboardShortcut(menuShortcut(for: "file.quickPrompt"))
            .disabled(!hasStore)

            Divider()

            Button("Open Primary Thread in Browser") {
                store?.openSelectedThreadInBrowser()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "file.openInBrowser"))
            .disabled(store?.actionableSelectedThreadId == nil)

            Button("Export Thread as Markdown…") {
                guard let store, let thread = store.activeThread else { return }
                ThreadShareExporter.saveMarkdownWithPanel(
                    title: thread.title,
                    branch: store.threadBranch(for: store.selectedThreadId),
                    rows: store.activeThreadRows.rows.map(\.row)
                )
            }
            .disabled(store?.activeThread == nil)
        }

        // MARK: - Edit Menu
        CommandGroup(after: .textEditing) {
            Divider()

            Button("Find in Conversation…") {
                if let openFind = actions?.openFind {
                    openFind()
                } else {
                    store?.showGridMonitor = false
                    store?.mainDestination = .chat
                    store?.showTranscriptFind = true
                }
            }
            .optionalKeyboardShortcut(menuShortcut(for: "edit.find"))
            .disabled(!(actions?.canFind ?? (store?.selectedThreadId != nil)))

            Button("Find Next") {
                actions?.findNext?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "edit.findNext"))
            .disabled(!(actions?.canNavigateFindMatches ?? false))

            Button("Find Previous") {
                actions?.findPrevious?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "edit.findPrevious"))
            .disabled(!(actions?.canNavigateFindMatches ?? false))
        }

        // MARK: - View Menu
        CommandGroup(after: .sidebar) {
            Button("Toggle Sidebar") {
                actions?.toggleSidebar?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "view.toggleSidebar"))
            .disabled(actions?.toggleSidebar == nil)

            Button("Toggle Terminal Drawer") {
                actions?.toggleTerminal?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "view.toggleTerminal"))
            .disabled(!(actions?.canToggleTerminal ?? false))

            Button("Inspect Primary Thread Diff") {
                store?.openDiffInspector()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "view.inspectDiff"))
            .disabled(store?.actionableSelectedThreadId == nil)

            Divider()

            Button("Conversation Surface") {
                actions?.openConversationSurface?()
            }
            .disabled(!(actions?.canSwitchSurface ?? false))

            Button("Changes Surface") {
                actions?.openChangesSurface?()
            }
            .disabled(!(actions?.canSwitchSurface ?? false))

            Button("Files Surface") {
                actions?.openFilesSurface?()
            }
            .disabled(!(actions?.canSwitchSurface ?? false))

            Divider()

            Button("Toggle 2×2 Grid Monitor") {
                store?.showGridMonitor.toggle()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "view.gridMonitor"))
            .disabled(!hasStore)

            Button("Command Palette…") {
                store?.showCommandPalette = true
            }
            .optionalKeyboardShortcut(menuShortcut(for: "view.commandPalette"))
            .disabled(!hasStore)

            Button("Personal Command Center…") {
                store?.openControlCenter(.quota)
            }
            .optionalKeyboardShortcut(menuShortcut(for: "view.controlCenter"))
            .disabled(!hasStore)

            Button("Approvals & Input Inbox…") {
                store?.showApprovalsInbox = true
            }
            .optionalKeyboardShortcut(menuShortcut(for: "view.approvalsInbox"))
            .disabled(!hasStore)
        }

        // MARK: - Thread Menu
        CommandMenu("Thread") {
            Button("Select Model…") {
                actions?.toggleModelPicker?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "thread.selectModel"))
            .disabled(!(actions?.canToggleModelPicker ?? false))

            Button("Cycle Reasoning Effort") {
                actions?.cycleReasoningEffort?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "thread.cycleEffort"))
            .disabled(!(actions?.canCycleReasoningEffort ?? false))

            Button(actions?.isPlanMode == true ? "Switch to Build Mode" : "Switch to Plan Mode") {
                actions?.togglePlanMode?()
            }
            .disabled(!(actions?.canTogglePlanMode ?? false))

            Divider()

            Button(actions?.isActiveThreadSettled == true ? "Unsettle Thread" : "Settle Thread") {
                actions?.toggleSettleThread?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "thread.toggleSettle"))
            .disabled(!(actions?.hasActionableThread ?? false))

            Button(actions?.isActiveThreadPinned == true ? "Unpin Thread" : "Pin Thread") {
                actions?.togglePinThread?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "thread.togglePin"))
            .disabled(!(actions?.hasActionableThread ?? false))

            Button("Archive Thread") {
                actions?.archiveActiveThread?()
            }
            .disabled(!(actions?.hasActionableThread ?? false))

            Button("Archived Threads…") {
                store?.openThreadArchive()
            }
            .disabled(!hasStore)

            Divider()

            Button("Stop Active Run") {
                actions?.stopActiveRun?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "thread.stopRun"))
            .disabled(!(actions?.hasActiveRun ?? false))
        }

        // MARK: - Go Menu
        CommandMenu("Go") {
            Button("Quick Switcher (Search Threads)…") {
                store?.showQuickSwitcher = true
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.quickSwitcher"))
            .disabled(!hasStore)

            Button("Next Thread Needing Attention") {
                actions?.selectNextAttentionThread?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.nextAttention"))
            .disabled(actions?.selectNextAttentionThread == nil)

            Button("Previous Thread Needing Attention") {
                actions?.selectPreviousAttentionThread?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.previousAttention"))
            .disabled(actions?.selectPreviousAttentionThread == nil)

            Divider()

            Button("Back") {
                actions?.goBack?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.back"))
            .disabled(!(actions?.canGoBack ?? false))

            Button("Forward") {
                actions?.goForward?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.forward"))
            .disabled(!(actions?.canGoForward ?? false))

            Button("Previous Thread") {
                actions?.selectPreviousThread?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.previousThread"))
            .disabled((actions?.jumpThreadTitles.isEmpty ?? true))

            Button("Next Thread") {
                actions?.selectNextThread?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.nextThread"))
            .disabled((actions?.jumpThreadTitles.isEmpty ?? true))

            Divider()

            ForEach(1...9, id: \.self) { index in
                let titles = actions?.jumpThreadTitles ?? []
                let hasThread = index <= titles.count
                let label = hasThread ? "\(index). \(titles[index - 1])" : "Thread \(index)"
                Button(label) {
                    actions?.jumpToThread?(index)
                }
                .optionalKeyboardShortcut(menuShortcut(for: "go.thread\(index)"))
                .disabled(!hasThread)
            }

            Divider()

            Button("Chat") {
                store?.showGridMonitor = false
                store?.mainDestination = .chat
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.section.chat"))
            .disabled(!hasStore)

            Button("Usage & Quotas") {
                store?.showGridMonitor = false
                store?.mainDestination = .usage
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.section.usage"))
            .disabled(!hasStore)

            Button("Pull Requests") {
                store?.showGridMonitor = false
                store?.mainDestination = .pullRequests
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.section.pullRequests"))
            .disabled(!hasStore)

            Button("Issues") {
                store?.showGridMonitor = false
                store?.mainDestination = .issues
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.section.issues"))
            .disabled(!hasStore)

            Button("Workflows") {
                store?.showGridMonitor = false
                store?.mainDestination = .workflows
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.section.workflows"))
            .disabled(!hasStore)

            Button("Scheduled Tasks") {
                store?.showGridMonitor = false
                store?.mainDestination = .scheduledTasks
            }
            .optionalKeyboardShortcut(menuShortcut(for: "go.section.scheduledTasks"))
            .disabled(!hasStore)
        }

        // MARK: - Window Menu
        CommandGroup(after: .windowArrangement) {
            Divider()

            Button("Open Primary Thread in New Window / Tab") {
                actions?.openThreadInNewWindow?()
            }
            .optionalKeyboardShortcut(menuShortcut(for: "window.openThreadWindow"))
            .disabled(actions?.openThreadInNewWindow == nil || store?.selectedThreadId == nil)

            Button("Close Second Session") {
                store?.selectSecondaryThread(nil)
            }
            .disabled(store?.secondaryThreadId == nil)

            Button("Show Personal Command Center") {
                store?.openControlCenter(.quota)
            }
            .disabled(!hasStore)

            Button("Show Approvals & Input Inbox") {
                store?.showApprovalsInbox = true
            }
            .disabled(!hasStore)
        }

        // MARK: - Help Menu
        CommandGroup(replacing: .help) {
            Button("View Releases…") {
                store?.openReleases()
            }
            .disabled(!hasStore)

            Button("Open Server Settings in Browser") {
                store?.openServerWebSettingsInBrowser()
            }
            .disabled(store?.activeProfile == nil)

            Divider()

            Button("Check for Updates…") {
                AppUpdater.shared.checkForUpdates(interactive: true)
            }
        }
    }
}
