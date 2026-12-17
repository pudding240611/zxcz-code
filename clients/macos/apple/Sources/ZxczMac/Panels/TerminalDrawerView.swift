import AppKit
import SwiftUI

/// Native collapsible remote PTY terminal drawer backed by `terminal.attach` + `terminal.write` over WS RPC.
struct TerminalDrawerView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let threadId: String
    let cwd: String
    let onClose: () -> Void

    @State private var outputBuffer: String = ""
    @State private var commandInput: String = ""
    @State private var statusText: String = "Connecting…"
    @State private var isRunning: Bool = false
    @State private var isExpanded: Bool = false
    @State private var streamId: UInt64?
    @State private var terminalId: String = "term-1"

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(spacing: 0) {
            Divider()
            headerBar
            Divider().opacity(0.45)

            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal]) {
                    Text(outputBuffer.isEmpty ? " " : outputBuffer)
                        .font(.system(size: max(MacPreferences.shared.codeFontSize - 0.5, 10.5), design: .monospaced))
                        .foregroundStyle(Color(red: 0.88, green: 0.90, blue: 0.93))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .id("__term_bottom__")
                }
                .background(Color(red: 0.055, green: 0.058, blue: 0.068))
                .onChange(of: outputBuffer.count) { _, _ in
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
                .disabled(commandInput.isEmpty && !isRunning)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(theme.bgHeader)
        }
        .frame(height: isExpanded ? 360 : 220)
        .onAppear { attachTerminal() }
        .onDisappear { detachTerminal() }
        .onChange(of: threadId) { _, _ in
            detachTerminal()
            outputBuffer = ""
            attachTerminal()
        }
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(isRunning ? Color.green : Color.secondary)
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
            Text("· \(statusText)")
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

            Button(action: onClose) {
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
        guard let env = store.activeProfile?.environmentId else {
            statusText = "Not connected"
            return
        }
        statusText = "Attaching…"
        let payload: [String: Any] = [
            "threadId": threadId,
            "terminalId": terminalId,
            "cwd": cwd,
            "cols": 110,
            "rows": 28,
            "restartIfNotRunning": true,
            "resume": true,
            "maxHistoryBytes": 131072,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let payloadJson = String(data: data, encoding: .utf8) else { return }

        let core = store.core
        let bridge = TerminalStreamBridge(
            onEvent: { json in
                DispatchQueue.main.async {
                    handleTerminalEvent(json)
                }
            },
            onClosed: { reason in
                DispatchQueue.main.async {
                    isRunning = false
                    statusText = reason ?? "Disconnected"
                }
            }
        )
        Task.detached(priority: .userInitiated) {
            do {
                let id = try core.openStreamJson(
                    environmentId: env,
                    method: "terminal.attach",
                    payloadJson: payloadJson,
                    callback: bridge
                )
                await MainActor.run {
                    streamId = id
                }
            } catch {
                await MainActor.run {
                    statusText = "Error: \(error.localizedDescription)"
                }
            }
        }
    }

    private func detachTerminal() {
        if let id = streamId {
            streamId = nil
            store.core.closeStream(streamId: id)
        }
    }

    private func handleTerminalEvent(_ rawJson: String) {
        guard let data = rawJson.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else { return }
        switch type {
        case "started", "restarted":
            if let snap = obj["snapshot"] as? [String: Any] {
                let hist = (snap["history"] as? String) ?? ""
                outputBuffer = stripAnsi(hist)
                let status = (snap["status"] as? String) ?? "running"
                isRunning = (status == "running" || status == "starting")
                statusText = status.capitalized
            }
        case "output":
            if let chunk = obj["data"] as? String {
                appendOutput(stripAnsi(chunk))
                isRunning = true
                statusText = "Running"
            }
        case "cleared":
            outputBuffer = ""
        case "exited":
            isRunning = false
            let code = obj["exitCode"] as? Int
            statusText = code.map { "Exited (\($0))" } ?? "Exited"
        case "closed":
            isRunning = false
            statusText = "Closed"
        case "error":
            isRunning = false
            statusText = (obj["message"] as? String) ?? "Terminal error"
        default:
            break
        }
    }

    private func appendOutput(_ text: String) {
        outputBuffer += text
        if outputBuffer.count > 120_000 {
            outputBuffer = String(outputBuffer.suffix(96_000))
        }
    }

    private func sendCommandLine() {
        let cmd = commandInput
        commandInput = ""
        sendRaw(cmd + "\n")
    }

    private func sendRaw(_ data: String) {
        Task {
            _ = try? await store.callRpc("terminal.write", payload: [
                "threadId": threadId,
                "terminalId": terminalId,
                "data": data,
            ])
        }
    }

    private func clearTerminal() {
        outputBuffer = ""
        Task {
            _ = try? await store.callRpc("terminal.clear", payload: [
                "threadId": threadId,
                "terminalId": terminalId,
            ])
        }
    }

    /// Strips common ANSI CSI/OSC escape sequences so PTY output renders cleanly in monospace.
    private func stripAnsi(_ input: String) -> String {
        let normalized = input.replacingOccurrences(of: "\r\n", with: "\n")
        // Strip OSC sequences (\x1b]...\x07 or \x1b]...\x1b\\) and CSI sequences (\x1b\[[0-?]*[ -/]*[@-~])
        guard let regex = try? NSRegularExpression(
            pattern: "\\u{001B}\\][^\\u{0007}\\u{001B}]*(?:\\u{0007}|\\u{001B}\\\\)|\\u{001B}\\[[0-9;?]*[ -/]*[@-~]|\\u{001B}[()][AB012]"
        ) else {
            return normalized
        }
        let range = NSRange(normalized.startIndex..<normalized.endIndex, in: normalized)
        return regex.stringByReplacingMatches(in: normalized, options: [], range: range, withTemplate: "")
            .replacingOccurrences(of: "\r", with: "")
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
