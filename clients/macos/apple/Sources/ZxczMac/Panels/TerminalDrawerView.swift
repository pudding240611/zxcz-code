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

    @State private var controller = TerminalSessionController()
    @State private var commandInput: String = ""
    @State private var isExpanded: Bool = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var attachKey: String { "\(store.connectionGeneration.uuidString):\(threadId):\(cwd):\(worktreePath ?? "")" }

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
                        controller.openSeparateTerminal()
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.14))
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
        .onAppear { attachTerminal() }
        .onDisappear { controller.detach() }
        .onChange(of: attachKey) { _, _ in
            attachTerminal()
        }
        .onChange(of: store.connectionState) { oldState, newState in
            if case .live = newState {
                if case .live = oldState { return }
                attachTerminal()
            } else {
                controller.detach()
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(controller.canWrite ? Color.green : (controller.isCheckoutMismatched ? Color.orange : Color.secondary))
                .frame(width: 7, height: 7)
            Image(systemName: "terminal")
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
            Text("Terminal")
                .font(.system(size: 12, weight: .semibold))
            Text(controller.displayedCheckoutPath)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(controller.isCheckoutMismatched ? Color.orange : Color.secondary)
                .lineLimit(1)
                .truncationMode(.head)
            Text("· \(controller.statusText)")
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
                .lineLimit(1)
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
                controller.detach()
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

    private func attachTerminal() {
        controller.attach(
            environmentId: store.activeProfile?.environmentId,
            threadId: threadId,
            cwd: cwd,
            worktreePath: worktreePath,
            resume: true,
            transport: CoreTerminalStreamTransport(
                core: store.core,
                store: store,
                generation: store.connectionGeneration
            )
        )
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
