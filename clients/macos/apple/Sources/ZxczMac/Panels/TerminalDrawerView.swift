import AppKit
import SwiftUI

/// Native collapsible remote PTY terminal drawer backed by `terminal.attach` + `terminal.write` over WS RPC.
struct TerminalDrawerView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let threadId: String
    let cwd: String
    let worktreePath: String?
    var isCollapsed: Bool = false
    let onClose: () -> Void

    private struct DrawerScopeKey: Hashable {
        let environmentId: String
        let threadId: String
        let cwd: String
        let worktreePath: String?

        init(environmentId: String?, threadId: String, cwd: String, worktreePath: String?) {
            self.environmentId = (environmentId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            self.threadId = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
            self.cwd = TerminalSessionController.normalizePath(cwd) ?? cwd
            self.worktreePath = TerminalSessionController.normalizePath(worktreePath)
        }
    }

    private struct TerminalTab: Identifiable {
        let id = UUID()
        let title: String
        var explicitTerminalId: String?
        let controller: TerminalSessionController
        var attachedKey: String? = nil
    }

    @State private var tabs: [TerminalTab] = [
        TerminalTab(title: "Term 1", explicitTerminalId: nil, controller: TerminalSessionController())
    ]
    @State private var activeTabIndex: Int = 0
    @State private var nextTabNumber: Int = 2
    @State private var loadedScopeKey: DrawerScopeKey? = nil
    @State private var commandInput: String = ""
    @State private var isMaximized: Bool = false
    @State private var liveDragHeight: Double? = nil
    @State private var dragStartHeight: Double? = nil
    @State private var prefs = MacPreferences.shared
    @State private var portNotice: String?
    @State private var pendingFocusTabId: UUID? = nil
    @State private var windowBox = TerminalWindowBox()
    @FocusState private var isCommandInputFocused: Bool

    private var activeTab: TerminalTab? {
        let safeIdx = min(max(activeTabIndex, 0), max(tabs.count - 1, 0))
        return tabs.indices.contains(safeIdx) ? tabs[safeIdx] : nil
    }

    private var activeTabId: UUID? { activeTab?.id }

    private var controller: TerminalSessionController {
        let safeIdx = min(max(activeTabIndex, 0), max(tabs.count - 1, 0))
        return tabs[safeIdx].controller
    }

    private var detectedPorts: [Int] {
        controller.detectedListeningPorts
    }

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var currentScopeKey: DrawerScopeKey {
        DrawerScopeKey(
            environmentId: store.activeProfile?.environmentId,
            threadId: threadId,
            cwd: cwd,
            worktreePath: worktreePath
        )
    }
    private var attachKey: String {
        "\(store.connectionGeneration.uuidString):\(currentScopeKey.environmentId):\(currentScopeKey.threadId):\(currentScopeKey.cwd):\(currentScopeKey.worktreePath ?? "")"
    }

    var body: some View {
        let effectiveHeight: CGFloat = isCollapsed
            ? 0
            : (isMaximized ? 540 : CGFloat(liveDragHeight ?? prefs.terminalDrawerHeight))

        VStack(spacing: 0) {
            if !isCollapsed {
                // Freely draggable top resize handle (double-click resets to 240pt).
                Rectangle()
                    .fill(theme.hairlineBorder)
                    .frame(height: 1)
                    .overlay {
                        Color.clear
                            .frame(height: 8)
                            .contentShape(Rectangle())
                            .onHover { hovering in
                                if hovering { NSCursor.resizeUpDown.push() } else { NSCursor.pop() }
                            }
                            .gesture(
                                DragGesture(minimumDistance: 1)
                                    .onChanged { value in
                                        if isMaximized { isMaximized = false }
                                        let base = dragStartHeight ?? prefs.terminalDrawerHeight
                                        if dragStartHeight == nil { dragStartHeight = base }
                                        // Dragging upward (negative translation.height) increases drawer height.
                                        liveDragHeight = min(max(base - Double(value.translation.height), 140), 620)
                                    }
                                    .onEnded { value in
                                        let base = dragStartHeight ?? prefs.terminalDrawerHeight
                                        let finalH = min(max(base - Double(value.translation.height), 140), 620)
                                        prefs.terminalDrawerHeight = finalH
                                        liveDragHeight = nil
                                        dragStartHeight = nil
                                    }
                            )
                            .onTapGesture(count: 2) {
                                withAnimation(.easeInOut(duration: 0.14)) {
                                    isMaximized = false
                                    liveDragHeight = nil
                                    prefs.terminalDrawerHeight = 240
                                }
                            }
                    }
                    .zIndex(2)

                headerBar
                Divider().opacity(0.45)

            if let warning = controller.checkoutWarning {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.statusWarning)
                    Text(warning)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.statusWarningText)
                        .lineLimit(2)
                        .textSelection(.enabled)
                    Spacer(minLength: 8)
                    Button("Open Separate Terminal") {
                        let safeIdx = min(max(activeTabIndex, 0), max(tabs.count - 1, 0))
                        if let newId = controller.openSeparateTerminal(), tabs.indices.contains(safeIdx) {
                            tabs[safeIdx].explicitTerminalId = newId
                            tabs[safeIdx].attachedKey = attachKey
                            persistCurrentTabs()
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(theme.statusWarning.opacity(colorScheme == .dark ? 0.16 : 0.11))
                Divider().opacity(0.45)
            }

            if let portNotice {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.accent)
                    Text(portNotice)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(2)
                    Spacer(minLength: 8)
                    Button {
                        self.portNotice = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss port notice")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(theme.accentSoft)
                Divider().opacity(0.45)
            }

            if let actionError = controller.actionError {
                HStack(spacing: 8) {
                    Image(systemName: "xmark.octagon.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.statusDanger)
                    Text(actionError)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.statusDangerText)
                        .lineLimit(2)
                        .textSelection(.enabled)
                    Spacer(minLength: 8)
                    Button {
                        controller.dismissActionError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Dismiss terminal error")
                    .help("Dismiss error")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(theme.statusDanger.opacity(colorScheme == .dark ? 0.16 : 0.10))
                Divider().opacity(0.45)
            }

            TerminalOutputTextView(
                text: controller.outputBuffer,
                fontSize: max(MacPreferences.shared.codeFontSize - 0.5, 10.5)
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(red: 0.055, green: 0.058, blue: 0.068))

            Divider().opacity(0.45)

            HStack(spacing: 8) {
                Text("$")
                    .font(.system(size: 12, weight: .bold, design: .monospaced))
                    .foregroundStyle(controller.canWrite ? theme.accent : Color.secondary)
                TextField(
                    controller.inputPlaceholder,
                    text: $commandInput
                )
                    .textFieldStyle(.plain)
                    .font(.system(size: 12, design: .monospaced))
                    .focused($isCommandInputFocused)
                    .disabled(!controller.canWrite)
                    .onSubmit { sendCommandLine() }
                    .onExitCommand { handleEscapeKey() }
                Button("Ctrl+C") {
                    controller.sendInterrupt()
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(!controller.canWrite)
                .help("Send SIGINT (Ctrl+C)")
                Button("Send") {
                    sendCommandLine()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .disabled(!controller.canWrite)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(theme.bgHeader)
            }
        }
        .frame(height: effectiveHeight)
        .clipped()
        .opacity(isCollapsed ? 0 : 1)
        .allowsHitTesting(!isCollapsed)
        .background(
            TerminalDrawerWindowAnchor(box: windowBox)
                .frame(width: 0, height: 0)
                .allowsHitTesting(false)
        )
        .onExitCommand { handleEscapeKey() }
        .onAppear {
            syncScopeAndAttach()
            if !isCollapsed {
                requestCommandInputFocusForActiveTab()
            }
        }
        .onChange(of: isCollapsed) { _, collapsed in
            if collapsed {
                pendingFocusTabId = nil
                isCommandInputFocused = false
            } else {
                requestCommandInputFocusForActiveTab()
            }
        }
        .onDisappear {
            pendingFocusTabId = nil
            persistCurrentTabs()
            for idx in tabs.indices {
                tabs[idx].controller.detach()
                tabs[idx].attachedKey = nil
            }
        }
        .onChange(of: attachKey) { _, _ in
            syncScopeAndAttach()
            requestCommandInputFocusForActiveTab()
        }
        .onChange(of: activeTabId) { _, _ in
            guard loadedScopeKey == currentScopeKey else { return }
            let safeIdx = min(max(activeTabIndex, 0), max(tabs.count - 1, 0))
            if tabs.indices.contains(safeIdx), tabs[safeIdx].attachedKey != attachKey {
                attachActiveTab(resume: true)
            }
            persistCurrentTabs()
            requestCommandInputFocusForActiveTab()
        }
        .onChange(of: controller.canWrite) { _, canWrite in
            if canWrite {
                fulfillPendingCommandInputFocusIfReady(deferred: true)
            }
        }
        .onChange(of: store.connectionState) { oldState, newState in
            if case .live = newState {
                if case .live = oldState { return }
                syncScopeAndAttach()
            } else {
                for idx in tabs.indices {
                    tabs[idx].controller.detach()
                    tabs[idx].attachedKey = nil
                }
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(controller.canWrite ? theme.statusSuccess : (controller.isCheckoutMismatched ? theme.statusWarning : theme.textTertiary))
                .frame(width: 7, height: 7)

            // Horizontally scrollable multi-tab strip prevents crowding trailing controls in narrow windows.
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(Array(tabs.enumerated()), id: \.element.id) { idx, tab in
                        let isSelected = idx == activeTabIndex
                        HStack(spacing: 4) {
                            Button {
                                activeTabIndex = idx
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "terminal")
                                        .font(.system(size: 10))
                                    Text(tab.title)
                                        .font(.system(size: 11, weight: isSelected ? .semibold : .regular))
                                        .lineLimit(1)
                                }
                            }
                            .buttonStyle(.plain)
                            if tabs.count > 1 {
                                Button {
                                    closeTab(at: idx)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 8.5, weight: .bold))
                                        .foregroundStyle(theme.textSecondary)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Close \(tab.title)")
                            }
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .fill(isSelected ? theme.accentSoft : Color.clear)
                        )
                        .foregroundStyle(isSelected ? theme.textPrimary : theme.textSecondary)
                    }

                    Button {
                        addNewTab()
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("New terminal tab")
                    .help("New terminal tab")
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .layoutPriority(1)

            Text(controller.displayedCheckoutPath)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(controller.isCheckoutMismatched ? theme.statusWarningText : theme.textSecondary)
                .lineLimit(1)
                .truncationMode(.head)
                .layoutPriority(-1)

            // Detected listening ports -> one-click Preview Tunnel chips
            ForEach(detectedPorts.prefix(3), id: \.self) { port in
                Button {
                    openPreviewTunnel(port: port)
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "globe")
                            .font(.system(size: 9.5))
                        Text(":\(port)")
                            .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(theme.statusSuccess.opacity(colorScheme == .dark ? 0.18 : 0.13), in: Capsule())
                    .foregroundStyle(theme.statusSuccessText)
                }
                .buttonStyle(.plain)
                .help("Open port \(port) via Preview Tunnel")
            }

            Spacer(minLength: 4)
            Button {
                controller.clearTerminal()
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 11))
            }
            .buttonStyle(.borderless)
            .disabled(!controller.canWrite)
            .accessibilityLabel("Clear terminal")
            .help("Clear terminal")

            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    isMaximized.toggle()
                }
            } label: {
                Image(systemName: isMaximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                    .font(.system(size: 10.5))
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(isMaximized ? "Restore terminal height" : "Maximize terminal drawer")
            .help(isMaximized ? "Restore terminal height" : "Maximize terminal drawer")

            Button {
                collapseDrawer()
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Hide Terminal")
            .help("Collapse Terminal (Esc — keeps PTY session running)")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(theme.bgHeader)
    }

    private func requestCommandInputFocusForActiveTab() {
        guard let tabId = activeTabId else { return }
        pendingFocusTabId = tabId
        fulfillPendingCommandInputFocusIfReady(deferred: false)
    }

    private func fulfillPendingCommandInputFocusIfReady(deferred: Bool) {
        guard let tabId = activeTabId,
              pendingFocusTabId == tabId,
              controller.canWrite else {
            return
        }
        pendingFocusTabId = nil
        if deferred, !Self.canClaimDeferredTerminalFocus(
            hostWindow: windowBox.window,
            isAlreadyFocused: isCommandInputFocused
        ) {
            return
        }
        isCommandInputFocused = true
    }

    @MainActor
    private static func canClaimDeferredTerminalFocus(
        hostWindow: NSWindow?,
        isAlreadyFocused: Bool
    ) -> Bool {
        if isAlreadyFocused { return true }
        guard let hostWindow,
              let keyWindow = NSApp?.keyWindow,
              keyWindow === hostWindow else { return false }
        if keyWindow.attachedSheet != nil { return false }
        if let responder = keyWindow.firstResponder {
            if let textView = responder as? NSTextView, textView.isEditable {
                return false
            }
            if let textField = responder as? NSTextField, textField.isEditable {
                return false
            }
            if responder is NSSearchField || responder is NSComboBox {
                return false
            }
        }
        return true
    }

    private func handleEscapeKey() {
        guard !isCollapsed else { return }
        if !commandInput.isEmpty {
            commandInput = ""
            return
        }
        collapseDrawer()
    }

    private func collapseDrawer() {
        persistCurrentTabs()
        pendingFocusTabId = nil
        isCommandInputFocused = false
        onClose()
    }

    private func syncScopeAndAttach() {
        let targetScope = currentScopeKey
        if loadedScopeKey != targetScope {
            persistCurrentTabs()
            for idx in tabs.indices {
                tabs[idx].controller.detach()
                tabs[idx].attachedKey = nil
            }
            let saved = TerminalDrawerTabRegistry.shared.state(for: targetScope)
            let restoredTabs = saved.tabs.map { entry in
                TerminalTab(
                    title: entry.title,
                    explicitTerminalId: entry.explicitTerminalId,
                    controller: TerminalSessionController()
                )
            }
            tabs = restoredTabs.isEmpty
                ? [TerminalTab(title: "Term 1", explicitTerminalId: nil, controller: TerminalSessionController())]
                : restoredTabs
            activeTabIndex = min(max(saved.activeTabIndex, 0), max(tabs.count - 1, 0))
            nextTabNumber = max(saved.nextTabNumber, tabs.count + 1)
            loadedScopeKey = targetScope
        } else {
            for idx in tabs.indices {
                tabs[idx].attachedKey = nil
            }
        }
        attachActiveTab(resume: true)
    }

    private func persistCurrentTabs() {
        guard let scopeKey = loadedScopeKey else { return }
        let savedTabs = tabs.map {
            TerminalDrawerTabRegistry.SavedTab(title: $0.title, explicitTerminalId: $0.explicitTerminalId)
        }
        let safeIdx = min(max(activeTabIndex, 0), max(savedTabs.count - 1, 0))
        TerminalDrawerTabRegistry.shared.save(
            TerminalDrawerTabRegistry.ScopeState(
                tabs: savedTabs,
                activeTabIndex: safeIdx,
                nextTabNumber: max(nextTabNumber, savedTabs.count + 1)
            ),
            for: scopeKey
        )
    }

    private func addNewTab() {
        let existingIds = Set(tabs.map { $0.explicitTerminalId ?? $0.controller.terminalId })
        var freshId = TerminalSessionController.makeFreshTerminalId(excluding: controller.terminalId)
        while existingIds.contains(freshId) {
            freshId = TerminalSessionController.makeFreshTerminalId(excluding: controller.terminalId)
        }
        let newCtrl = TerminalSessionController()
        let tab = TerminalTab(title: "Term \(nextTabNumber)", explicitTerminalId: freshId, controller: newCtrl)
        nextTabNumber += 1
        tabs.append(tab)
        let newIdx = tabs.count - 1
        activeTabIndex = newIdx
        attachTerminal(newCtrl, terminalId: freshId, resume: false)
        tabs[newIdx].attachedKey = attachKey
        persistCurrentTabs()
    }

    private func closeTab(at index: Int) {
        guard tabs.count > 1, tabs.indices.contains(index) else { return }
        let removed = tabs[index]
        let closedTerminalId = removed.explicitTerminalId ?? removed.controller.terminalId
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let targetThreadId = threadId
        removed.controller.detach()
        if TerminalSelectionStore.shared.terminalId(
            environmentId: env,
            threadId: targetThreadId,
            cwd: cwd,
            worktreePath: worktreePath
        ) == closedTerminalId {
            TerminalSelectionStore.shared.clear(
                environmentId: env,
                threadId: targetThreadId,
                cwd: cwd,
                worktreePath: worktreePath
            )
        }
        tabs.remove(at: index)
        let nextIndex: Int
        if index < activeTabIndex {
            nextIndex = activeTabIndex - 1
        } else {
            nextIndex = min(activeTabIndex, tabs.count - 1)
        }
        activeTabIndex = nextIndex
        if tabs.indices.contains(nextIndex), tabs[nextIndex].attachedKey != attachKey {
            attachActiveTab(resume: true)
        }
        persistCurrentTabs()
        Task {
            do {
                try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                    try core.closeTerminal(
                        environmentId: activeEnv,
                        threadId: targetThreadId,
                        terminalId: closedTerminalId,
                        deleteHistory: true
                    )
                }
            } catch is CancellationError {
                return
            } catch {
                store.errorBanner = "Failed to close terminal: \(ClientStore.friendlyError(error))"
            }
        }
    }

    private func attachActiveTab(resume: Bool = true) {
        let safeIdx = min(max(activeTabIndex, 0), max(tabs.count - 1, 0))
        guard tabs.indices.contains(safeIdx) else { return }
        attachTerminal(
            tabs[safeIdx].controller,
            terminalId: tabs[safeIdx].explicitTerminalId,
            resume: resume
        )
        tabs[safeIdx].attachedKey = attachKey
    }

    private func attachTerminal(
        _ target: TerminalSessionController,
        terminalId: String? = nil,
        resume: Bool = true
    ) {
        target.attach(
            environmentId: store.activeProfile?.environmentId,
            threadId: threadId,
            terminalId: terminalId,
            cwd: cwd,
            worktreePath: worktreePath,
            resume: resume,
            transport: CoreTerminalStreamTransport(
                core: store.core,
                store: store,
                generation: store.connectionGeneration
            )
        )
    }

    private func openPreviewTunnel(port: Int) {
        portNotice = nil
        let host = store.activeProfile.flatMap { URLComponents(string: $0.url)?.host?.lowercased() }
        let isLocalHost = host == "localhost" || host == "127.0.0.1" || host == "::1"
        let localUrlString = "http://localhost:\(port)/"
        if isLocalHost, let url = URL(string: localUrlString) {
            NSWorkspace.shared.open(url)
            return
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(localUrlString, forType: .string)
        portNotice = "Copied \(localUrlString) — forward port \(port) from this remote server to open it locally."
    }

    private func sendCommandLine() {
        let cmd = commandInput
        if controller.canWrite {
            commandInput = ""
        }
        controller.sendInput(cmd + "\n")
    }
}

@MainActor
private struct TerminalOutputTextView: NSViewRepresentable {
    let text: String
    let fontSize: Double

    final class Coordinator {
        var lastText: String = ""
        var lastUtf8Count: Int = 0
        var lastFontSize: Double = 0
        weak var textView: NSTextView?
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.drawsBackground = true
        scrollView.backgroundColor = NSColor(red: 0.055, green: 0.058, blue: 0.068, alpha: 1)

        let textView = NSTextView(usingTextLayoutManager: false)
        textView.frame = .zero
        textView.isEditable = false
        textView.isSelectable = true
        textView.usesFindBar = true
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = false
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.isAutomaticSpellingCorrectionEnabled = false
        textView.drawsBackground = true
        textView.backgroundColor = NSColor(red: 0.055, green: 0.058, blue: 0.068, alpha: 1)
        textView.textContainerInset = NSSize(width: 12, height: 8)
        textView.minSize = NSSize(width: 0, height: 0)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = true
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = false
        textView.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.layoutManager?.allowsNonContiguousLayout = true

        scrollView.documentView = textView
        context.coordinator.textView = textView
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        guard let textView = context.coordinator.textView ?? (scrollView.documentView as? NSTextView) else { return }
        let coord = context.coordinator
        let fontChanged = abs(coord.lastFontSize - fontSize) > 0.05
        guard fontChanged || coord.lastText != text else { return }

        let visibleMaxY = scrollView.contentView.bounds.maxY
        let docHeight = textView.bounds.height
        let wasNearBottom = docHeight <= 1 || (docHeight - visibleMaxY) <= 28

        let font = NSFont.monospacedSystemFont(ofSize: CGFloat(fontSize), weight: .regular)
        let fg = NSColor(red: 0.88, green: 0.90, blue: 0.93, alpha: 1)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: fg]
        textView.font = font
        textView.textColor = fg

        let nextUtf8 = text.utf8.count
        if !fontChanged,
           !coord.lastText.isEmpty,
           nextUtf8 > coord.lastUtf8Count,
           text.hasPrefix(coord.lastText),
           let storage = textView.textStorage {
            let startIdx = text.utf8.index(text.utf8.startIndex, offsetBy: coord.lastUtf8Count)
            let suffix = String(decoding: text.utf8[startIdx...], as: UTF8.self)
            storage.beginEditing()
            storage.append(NSAttributedString(string: suffix, attributes: attrs))
            storage.endEditing()
        } else if let storage = textView.textStorage {
            storage.beginEditing()
            storage.setAttributedString(NSAttributedString(string: text, attributes: attrs))
            storage.endEditing()
        }

        coord.lastText = text
        coord.lastUtf8Count = nextUtf8
        coord.lastFontSize = fontSize

        if wasNearBottom, let storage = textView.textStorage, storage.length > 0 {
            textView.scrollRangeToVisible(NSRange(location: storage.length, length: 0))
        }
    }
}

private final class CoreTerminalStreamTransport: TerminalStreamTransport, @unchecked Sendable {
    private let core: ZxczClientCore
    private let store: ClientStore
    private let generation: UUID

    init(core: ZxczClientCore, store: ClientStore, generation: UUID) {
        self.core = core
        self.store = store
        self.generation = generation
    }

    func openStream(
        environmentId: String,
        method: String,
        payloadJson: String,
        onEvent: @escaping @Sendable (String) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) throws -> UInt64 {
        let bridge = TerminalStreamBridge(onEvent: onEvent, onClosed: onClosed)
        return try core.openStreamJson(
            environmentId: environmentId,
            method: method,
            payloadJson: payloadJson,
            callback: bridge
        )
    }

    func closeStream(streamId: UInt64) {
        core.closeStream(streamId: streamId)
    }

    func writeTerminal(
        environmentId: String,
        threadId: String,
        terminalId: String,
        data: String,
        expectedPid: Int
    ) async throws -> Bool {
        let store = self.store
        let generation = self.generation
        let valid = await MainActor.run {
            store.connectionGeneration == generation && store.activeProfile?.environmentId == environmentId
        }
        guard valid else {
            throw CancellationError()
        }
        let core = self.core
        let delivered = try await Task.detached(priority: .userInitiated) {
            try core.writeTerminal(
                environmentId: environmentId,
                threadId: threadId,
                terminalId: terminalId,
                data: data,
                expectedPid: Int64(expectedPid)
            )
        }.value
        let stillValid = await MainActor.run {
            store.connectionGeneration == generation && store.activeProfile?.environmentId == environmentId
        }
        guard stillValid else {
            throw CancellationError()
        }
        return delivered
    }

    func clearTerminal(
        environmentId: String,
        threadId: String,
        terminalId: String
    ) async throws {
        let store = self.store
        let generation = self.generation
        let valid = await MainActor.run {
            store.connectionGeneration == generation && store.activeProfile?.environmentId == environmentId
        }
        guard valid else {
            throw CancellationError()
        }
        let core = self.core
        try await Task.detached(priority: .userInitiated) {
            try core.clearTerminal(
                environmentId: environmentId,
                threadId: threadId,
                terminalId: terminalId
            )
        }.value
        let stillValid = await MainActor.run {
            store.connectionGeneration == generation && store.activeProfile?.environmentId == environmentId
        }
        guard stillValid else {
            throw CancellationError()
        }
    }
}

private final class TerminalStreamBridge: StreamEventCallback, @unchecked Sendable {
    let onEvent: @Sendable (String) -> Void
    let onClosedCallback: @Sendable (String?) -> Void

    init(onEvent: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String?) -> Void) {
        self.onEvent = onEvent
        self.onClosedCallback = onClosed
    }

    func onEventJson(eventJson: String) {
        onEvent(eventJson)
    }

    func onClosed(reason: String?) {
        onClosedCallback(reason)
    }
}

@MainActor
private final class TerminalDrawerTabRegistry {
    static let shared = TerminalDrawerTabRegistry()

    struct SavedTab {
        let title: String
        let explicitTerminalId: String?
    }

    struct ScopeState {
        var tabs: [SavedTab]
        var activeTabIndex: Int
        var nextTabNumber: Int
    }

    private var entries: [AnyHashable: ScopeState] = [:]
    private var order: [AnyHashable] = []
    private let maxEntries = 128

    func state<K: Hashable>(for key: K) -> ScopeState {
        let boxed = AnyHashable(key)
        if let existing = entries[boxed] {
            touch(boxed)
            return existing
        }
        return ScopeState(
            tabs: [SavedTab(title: "Term 1", explicitTerminalId: nil)],
            activeTabIndex: 0,
            nextTabNumber: 2
        )
    }

    func save<K: Hashable>(_ state: ScopeState, for key: K) {
        let boxed = AnyHashable(key)
        entries[boxed] = state
        touch(boxed)
        while order.count > maxEntries, let evicted = order.first {
            order.removeFirst()
            entries.removeValue(forKey: evicted)
        }
    }

    private func touch(_ key: AnyHashable) {
        order.removeAll { $0 == key }
        order.append(key)
    }
}

@MainActor
private final class TerminalWindowBox {
    weak var window: NSWindow?
}

private struct TerminalDrawerWindowAnchor: NSViewRepresentable {
    let box: TerminalWindowBox

    final class AnchorView: NSView {
        weak var box: TerminalWindowBox?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            box?.window = window
        }
    }

    func makeNSView(context: Context) -> AnchorView {
        let view = AnchorView(frame: .zero)
        view.box = box
        box.window = view.window
        return view
    }

    func updateNSView(_ nsView: AnchorView, context: Context) {
        nsView.box = box
        box.window = nsView.window
    }
}
