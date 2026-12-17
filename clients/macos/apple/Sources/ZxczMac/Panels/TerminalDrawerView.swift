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
                    controller.canWrite
                        ? "Run command in remote terminal… (↩ send)"
                        : (controller.isCheckoutMismatched
                            ? "Input disabled (terminal is in a different checkout)"
                            : "Waiting for terminal checkout verification…"),
                    text: $commandInput
                )
                    .textFieldStyle(.plain)
                    .font(.system(size: 12, design: .monospaced))
                    .disabled(!controller.canWrite)
                    .onSubmit { sendCommandLine() }
                Button("Ctrl+C") {
                    sendRaw("\u{03}")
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
                clearTerminal()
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
            terminalId: "term-1",
            cwd: cwd,
            worktreePath: worktreePath,
            resume: true,
            transport: CoreTerminalStreamTransport(core: store.core)
        )
    }

    private func sendCommandLine() {
        guard controller.canWrite else { return }
        let cmd = commandInput
        commandInput = ""
        sendRaw(cmd + "\n")
    }

    private func sendRaw(_ data: String) {
        guard controller.canWrite,
              let envId = controller.activeEnvironmentId,
              let targetThreadId = controller.activeThreadId else { return }
        let targetTerminalId = controller.terminalId
        let generation = store.connectionGeneration
        Task {
            guard store.connectionGeneration == generation else { return }
            _ = try? await store.callRpc(
                "terminal.write",
                payload: [
                    "threadId": targetThreadId,
                    "terminalId": targetTerminalId,
                    "data": data,
                ],
                environmentId: envId,
                on: generation
            )
        }
    }

    private func clearTerminal() {
        guard controller.canWrite,
              let envId = controller.activeEnvironmentId,
              let targetThreadId = controller.activeThreadId else { return }
        controller.clearBuffer()
        let targetTerminalId = controller.terminalId
        let generation = store.connectionGeneration
        Task {
            guard store.connectionGeneration == generation else { return }
            _ = try? await store.callRpc(
                "terminal.clear",
                payload: [
                    "threadId": targetThreadId,
                    "terminalId": targetTerminalId,
                ],
                environmentId: envId,
                on: generation
            )
        }
    }
}

private final class CoreTerminalStreamTransport: TerminalStreamTransport, @unchecked Sendable {
    private let core: T3ClientCore

    init(core: T3ClientCore) {
        self.core = core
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
