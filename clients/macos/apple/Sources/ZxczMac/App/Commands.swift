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

/// Complete macOS menu bar (`App / File / Edit / View / Thread / Go / Window / Help`)
/// with Web-aligned, conflict-free shortcuts.
struct ZxczMenuCommands: Commands {
    let store: ClientStore?
    @FocusedValue(\.workbenchActions) private var actions

    private var hasStore: Bool { store != nil }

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
            .keyboardShortcut(",", modifiers: [.command, .shift])
            .disabled(!hasStore)

            Button("Reconnect Now") {
                store?.reconnectNow()
            }
            .keyboardShortcut("r", modifiers: .command)
            .disabled(!hasStore)
        }

        // MARK: - File Menu
        CommandGroup(replacing: .newItem) {
            Button("New Thread") {
                store?.quickCreateThread()
            }
            .keyboardShortcut("n", modifiers: .command)
            .disabled(!hasStore)

            Button("New Worktree / Custom Thread…") {
                store?.showNewThreadSheet = true
            }
            .keyboardShortcut("n", modifiers: [.command, .shift])
            .disabled(!hasStore)

            Button("New Project…") {
                store?.showNewProjectSheet = true
            }
            .keyboardShortcut("n", modifiers: [.command, .option])
            .disabled(!hasStore)

            Divider()

            Button("Multi-Model Broadcast…") {
                store?.showMultiModelSheet = true
            }
            .keyboardShortcut("m", modifiers: [.command, .option])
            .disabled(!hasStore)

            Button("Quick Prompt Panel…") {
                if let store {
                    QuickPromptPanelController.shared.toggle(store: store)
                }
            }
            .keyboardShortcut("j", modifiers: [.command, .shift])
            .disabled(!hasStore)

            Divider()

            Button("Open Primary Thread in Browser") {
                store?.openSelectedThreadInBrowser()
            }
            .keyboardShortcut("o", modifiers: [.command, .shift])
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
            .keyboardShortcut("f", modifiers: .command)
            .disabled(!(actions?.canFind ?? (store?.selectedThreadId != nil)))

            Button("Find Next") {
                actions?.findNext?()
            }
            .keyboardShortcut("g", modifiers: .command)
            .disabled(!(actions?.canNavigateFindMatches ?? false))

            Button("Find Previous") {
                actions?.findPrevious?()
            }
            .keyboardShortcut("g", modifiers: [.command, .shift])
            .disabled(!(actions?.canNavigateFindMatches ?? false))
        }

        // MARK: - View Menu
        CommandGroup(after: .sidebar) {
            Button("Toggle Sidebar") {
                actions?.toggleSidebar?()
            }
            .keyboardShortcut("b", modifiers: .command)
            .disabled(actions?.toggleSidebar == nil)

            Button("Toggle Terminal Drawer") {
                actions?.toggleTerminal?()
            }
            .keyboardShortcut("j", modifiers: .command)
            .disabled(!(actions?.canToggleTerminal ?? false))

            Button("Inspect Primary Thread Diff") {
                store?.openDiffInspector()
            }
            .keyboardShortcut("d", modifiers: .command)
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
            .keyboardShortcut("g", modifiers: [.command, .option])
            .disabled(!hasStore)

            Button("Command Palette…") {
                store?.showCommandPalette = true
            }
            .keyboardShortcut("k", modifiers: .command)
            .disabled(!hasStore)

            Button("Personal Command Center…") {
                store?.openControlCenter(.quota)
            }
            .keyboardShortcut("d", modifiers: [.command, .shift])
            .disabled(!hasStore)

            Button("Approvals & Input Inbox…") {
                store?.showApprovalsInbox = true
            }
            .keyboardShortcut("a", modifiers: [.command, .shift])
            .disabled(!hasStore)
        }

        // MARK: - Thread Menu
        CommandMenu("Thread") {
            Button("Select Model…") {
                actions?.toggleModelPicker?()
            }
            .keyboardShortcut("m", modifiers: [.command, .shift])
            .disabled(!(actions?.canToggleModelPicker ?? false))

            Button("Cycle Reasoning Effort") {
                actions?.cycleReasoningEffort?()
            }
            .keyboardShortcut("e", modifiers: [.command, .shift])
            .disabled(!(actions?.canCycleReasoningEffort ?? false))

            Button(actions?.isPlanMode == true ? "Switch to Build Mode" : "Switch to Plan Mode") {
                actions?.togglePlanMode?()
            }
            .disabled(!(actions?.canTogglePlanMode ?? false))

            Divider()

            Button(actions?.isActiveThreadSettled == true ? "Unsettle Thread" : "Settle Thread") {
                actions?.toggleSettleThread?()
            }
            .keyboardShortcut("s", modifiers: [.command, .shift])
            .disabled(!(actions?.hasActionableThread ?? false))

            Button(actions?.isActiveThreadPinned == true ? "Unpin Thread" : "Pin Thread") {
                actions?.togglePinThread?()
            }
            .keyboardShortcut("p", modifiers: [.command, .shift])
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
            .keyboardShortcut(".", modifiers: .command)
            .disabled(!(actions?.hasActiveRun ?? false))
        }

        // MARK: - Go Menu
        CommandMenu("Go") {
            Button("Quick Switcher (Search Threads)…") {
                store?.showQuickSwitcher = true
            }
            .keyboardShortcut("p", modifiers: .command)
            .disabled(!hasStore)

            Divider()

            Button("Back") {
                actions?.goBack?()
            }
            .keyboardShortcut("[", modifiers: .command)
            .disabled(!(actions?.canGoBack ?? false))

            Button("Forward") {
                actions?.goForward?()
            }
            .keyboardShortcut("]", modifiers: .command)
            .disabled(!(actions?.canGoForward ?? false))

            Button("Previous Thread") {
                actions?.selectPreviousThread?()
            }
            .keyboardShortcut("[", modifiers: [.command, .shift])
            .disabled((actions?.jumpThreadTitles.isEmpty ?? true))

            Button("Next Thread") {
                actions?.selectNextThread?()
            }
            .keyboardShortcut("]", modifiers: [.command, .shift])
            .disabled((actions?.jumpThreadTitles.isEmpty ?? true))

            Divider()

            ForEach(1...9, id: \.self) { index in
                let titles = actions?.jumpThreadTitles ?? []
                let hasThread = index <= titles.count
                let label = hasThread ? "\(index). \(titles[index - 1])" : "Thread \(index)"
                Button(label) {
                    actions?.jumpToThread?(index)
                }
                .keyboardShortcut(KeyEquivalent(Character("\(index)")), modifiers: .command)
                .disabled(!hasThread)
            }

            Divider()

            Button("Chat") {
                store?.showGridMonitor = false
                store?.mainDestination = .chat
            }
            .keyboardShortcut("1", modifiers: [.command, .control])
            .disabled(!hasStore)

            Button("Usage & Quotas") {
                store?.showGridMonitor = false
                store?.mainDestination = .usage
            }
            .keyboardShortcut("2", modifiers: [.command, .control])
            .disabled(!hasStore)

            Button("Pull Requests") {
                store?.showGridMonitor = false
                store?.mainDestination = .pullRequests
            }
            .keyboardShortcut("3", modifiers: [.command, .control])
            .disabled(!hasStore)

            Button("Issues") {
                store?.showGridMonitor = false
                store?.mainDestination = .issues
            }
            .keyboardShortcut("4", modifiers: [.command, .control])
            .disabled(!hasStore)

            Button("Workflows") {
                store?.showGridMonitor = false
                store?.mainDestination = .workflows
            }
            .keyboardShortcut("5", modifiers: [.command, .control])
            .disabled(!hasStore)

            Button("Scheduled Tasks") {
                store?.showGridMonitor = false
                store?.mainDestination = .scheduledTasks
            }
            .keyboardShortcut("6", modifiers: [.command, .control])
            .disabled(!hasStore)
        }

        // MARK: - Window Menu
        CommandGroup(after: .windowArrangement) {
            Divider()

            Button("Open Primary Thread in New Window / Tab") {
                actions?.openThreadInNewWindow?()
            }
            .keyboardShortcut("t", modifiers: [.command, .shift])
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
