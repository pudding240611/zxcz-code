import AppKit
import SwiftUI

/// Native collapsible remote PTY terminal drawer backed by `terminal.attach` + `terminal.write` over WS RPC.
struct TerminalDrawerView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let threadId: String
    let cwd: String
    let onClose: () -> Void

    @State private var controller = TerminalSessionController()
    @State private var commandInput: String = ""
    @State private var isExpanded: Bool = false
    @State private var terminalId: String = "term-1"

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var attachKey: String { "\(store.connectionGeneration.uuidString):\(threadId):\(cwd)" }

    var body: some View {
        VStack(spacing: 0) {
            Divider()
            headerBar
            Divider().opacity(0.45)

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
                    .foregroundStyle(theme.accent)
                TextField("Run command in remote terminal… (↩ send)", text: $commandInput)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12, design: .monospaced))
                    .onSubmit { sendCommandLine() }
                Button("Ctrl+C") {
                    sendRaw("\u{03}")
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .help("Send SIGINT (Ctrl+C)")
                Button("Send") {
                    sendCommandLine()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .disabled(commandInput.isEmpty && !controller.isRunning)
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
                .fill(controller.isRunning ? Color.green : Color.secondary)
                .frame(width: 7, height: 7)
            Image(systemName: "terminal")
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
            Text("Terminal")
                .font(.system(size: 12, weight: .semibold))
            Text(cwd)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.tertiary)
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
            terminalId: terminalId,
            cwd: cwd,
            transport: CoreTerminalStreamTransport(core: store.core)
        )
    }

    private func sendCommandLine() {
        let cmd = commandInput
        commandInput = ""
        sendRaw(cmd + "\n")
    }

    private func sendRaw(_ data: String) {
        let targetThreadId = threadId
        let targetTerminalId = terminalId
        Task {
            _ = try? await store.callRpc("terminal.write", payload: [
                "threadId": targetThreadId,
                "terminalId": targetTerminalId,
                "data": data,
            ])
        }
    }

    private func clearTerminal() {
        controller.clearBuffer()
        let targetThreadId = threadId
        let targetTerminalId = terminalId
        Task {
            _ = try? await store.callRpc("terminal.clear", payload: [
                "threadId": targetThreadId,
                "terminalId": targetTerminalId,
            ])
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
