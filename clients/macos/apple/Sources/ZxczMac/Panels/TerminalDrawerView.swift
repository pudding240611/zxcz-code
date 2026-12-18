import AppKit
import SwiftUI

/// Native collapsible remote PTY terminal drawer backed by `terminal.attach` + `terminal.write` over WS RPC.
struct TerminalDrawerView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let threadId: String
    let cwd: String
    let worktreePath: String?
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
    @State private var isExpanded: Bool = false
    @State private var portNotice: String?

    private var controller: TerminalSessionController {
        let safeIdx = min(max(activeTabIndex, 0), max(tabs.count - 1, 0))
        return tabs[safeIdx].controller
    }

    private var detectedPorts: [Int] {
        Self.extractListeningPorts(from: controller.outputBuffer)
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
        VStack(spacing: 0) {
            Divider()
            headerBar
            Divider().opacity(0.45)

            if let warning = controller.checkoutWarning {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(.orange)
                    Text(warning)
                        .font(.system(size: 11))
                        .foregroundStyle(.primary)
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
                .background(Color.orange.opacity(0.14))
                Divider().opacity(0.45)
            }

            if let portNotice {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.accent)
                    Text(portNotice)
                        .font(.system(size: 11))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                    Spacer(minLength: 8)
                    Button {
                        self.portNotice = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(theme.accent.opacity(0.10))
                Divider().opacity(0.45)
            }

            if let actionError = controller.actionError {
                HStack(spacing: 8) {
                    Image(systemName: "xmark.octagon.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(.red)
                    Text(actionError)
                        .font(.system(size: 11))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .textSelection(.enabled)
                    Spacer(minLength: 8)
                    Button {
                        controller.dismissActionError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .buttonStyle(.borderless)
                    .help("Dismiss error")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.red.opacity(0.14))
                Divider().opacity(0.45)
            }

            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal]) {
                    Text(controller.outputBuffer.isEmpty ? " " : controller.outputBuffer)
                        .font(.system(size: max(MacPreferences.shared.codeFontSize - 0.5, 10.5), design: .monospaced))
                        .foregroundStyle(Color(red: 0.88, green: 0.90, blue: 0.93))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .id("__term_bottom__")
                }
                .background(Color(red: 0.055, green: 0.058, blue: 0.068))
                .onChange(of: controller.outputBuffer.count) { _, _ in
                    proxy.scrollTo("__term_bottom__", anchor: .bottom)
                }
            }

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
                    .disabled(!controller.canWrite)
                    .onSubmit { sendCommandLine() }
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
        .frame(height: isExpanded ? 360 : 220)
        .onAppear { syncScopeAndAttach() }
        .onDisappear {
            persistCurrentTabs()
            for idx in tabs.indices {
                tabs[idx].controller.detach()
                tabs[idx].attachedKey = nil
            }
        }
        .onChange(of: attachKey) { _, _ in
            syncScopeAndAttach()
        }
        .onChange(of: activeTabIndex) { _, newIdx in
            guard loadedScopeKey == currentScopeKey else { return }
            let safeIdx = min(max(newIdx, 0), max(tabs.count - 1, 0))
            if tabs.indices.contains(safeIdx), tabs[safeIdx].attachedKey != attachKey {
                attachActiveTab(resume: true)
            }
            persistCurrentTabs()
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
                .fill(controller.canWrite ? Color.green : (controller.isCheckoutMismatched ? Color.orange : Color.secondary))
                .frame(width: 7, height: 7)

            // Multi-tab strip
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
                            }
                        }
                        .buttonStyle(.plain)
                        if tabs.count > 1 {
                            Button {
                                closeTab(at: idx)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 8.5, weight: .bold))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .fill(isSelected ? theme.accent.opacity(0.16) : Color.clear)
                    )
                    .foregroundStyle(isSelected ? .primary : .secondary)
                }

                Button {
                    addNewTab()
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(4)
                }
                .buttonStyle(.plain)
                .help("New terminal tab")
            }

            Text(controller.displayedCheckoutPath)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(controller.isCheckoutMismatched ? Color.orange : Color.secondary)
                .lineLimit(1)
                .truncationMode(.head)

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
                    .background(Color.green.opacity(0.16), in: Capsule())
                    .foregroundStyle(.green)
                }
                .buttonStyle(.plain)
                .help("Open port \(port) via Preview Tunnel")
            }

            Spacer()
            Button {
                controller.clearTerminal()
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 11))
            }
            .buttonStyle(.borderless)
            .disabled(!controller.canWrite)
            .help("Clear terminal")

            Button {
                isExpanded.toggle()
            } label: {
                Image(systemName: isExpanded ? "chevron.down" : "chevron.up")
                    .font(.system(size: 11))
            }
            .buttonStyle(.borderless)
            .help(isExpanded ? "Compact height" : "Expand height")

            Button {
                persistCurrentTabs()
                for tab in tabs { tab.controller.detach() }
                onClose()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
            }
            .buttonStyle(.borderless)
            .help("Hide Terminal")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(theme.bgHeader)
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
            _ = try? await store.callRpc(
                "terminal.close",
                payload: [
                    "threadId": targetThreadId,
                    "terminalId": closedTerminalId,
                    "deleteHistory": true,
                ],
                environmentId: env,
                on: generation
            )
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

    private static func extractListeningPorts(from output: String) -> [Int] {
        guard !output.isEmpty else { return [] }
        let tail = String(output.suffix(4000))
        let pattern = #"(?:https?://)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d{4,5})\b"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return [] }
        let range = NSRange(tail.startIndex..<tail.endIndex, in: tail)
        var seen: [Int] = []
        for match in regex.matches(in: tail, options: [], range: range) {
            guard match.numberOfRanges >= 2,
                  let portRange = Range(match.range(at: 1), in: tail),
                  let port = Int(tail[portRange]),
                  (1024...65535).contains(port),
                  !seen.contains(port) else { continue }
            seen.append(port)
        }
        return seen
    }

    private func sendCommandLine() {
        let cmd = commandInput
        if controller.canWrite {
            commandInput = ""
        }
        controller.sendInput(cmd + "\n")
    }
}

private final class CoreTerminalStreamTransport: TerminalStreamTransport, @unchecked Sendable {
    private let core: T3ClientCore
    private let store: ClientStore
    private let generation: UUID

    init(core: T3ClientCore, store: ClientStore, generation: UUID) {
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

    func callRpc(
        environmentId: String,
        method: String,
        payloadJson: String
    ) async throws -> String {
        let store = self.store
        let generation = self.generation
        let valid = await MainActor.run {
            store.connectionGeneration == generation && store.activeProfile?.environmentId == environmentId
        }
        guard valid else {
            throw CancellationError()
        }
        let core = self.core
        let raw = try await Task.detached(priority: .userInitiated) {
            try core.callRpcJson(
                environmentId: environmentId,
                method: method,
                payloadJson: payloadJson
            )
        }.value
        let stillValid = await MainActor.run {
            store.connectionGeneration == generation && store.activeProfile?.environmentId == environmentId
        }
        guard stillValid else {
            throw CancellationError()
        }
        return raw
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
