import Foundation
import Observation

protocol TerminalStreamTransport: Sendable {
    func openStream(
        environmentId: String,
        method: String,
        payloadJson: String,
        onEvent: @escaping @Sendable (String) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) throws -> UInt64

    func closeStream(streamId: UInt64)
}

private final class TerminalAttachGate: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    private var streamId: UInt64?

    var isCancelled: Bool {
        lock.withLock { cancelled }
    }

    /// Registers a newly opened stream ID. Returns `false` if this attach was already cancelled,
    /// in which case the caller must immediately close `id`.
    func accept(streamId id: UInt64) -> Bool {
        lock.withLock {
            if cancelled {
                return false
            }
            streamId = id
            return true
        }
    }

    /// Marks this attach cancelled and returns any already-registered stream ID to close.
    func cancel() -> UInt64? {
        lock.withLock {
            cancelled = true
            let id = streamId
            streamId = nil
            return id
        }
    }
}

@Observable
@MainActor
final class TerminalSessionController {
    static let maxOutputChars = 120_000
    static let trimmedOutputChars = 96_000

    private static let ansiRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: "\\u{001B}\\][^\\u{0007}\\u{001B}]*(?:\\u{0007}|\\u{001B}\\\\)|\\u{001B}\\[[0-9;?]*[ -/]*[@-~]|\\u{001B}[()][AB012]"
    )

    var outputBuffer: String = ""
    var statusText: String = "Connecting…"
    var isRunning: Bool = false

    private var activeToken: UUID?
    private var activeGate: TerminalAttachGate?
    private var activeTransport: (any TerminalStreamTransport)?
    private var pendingOpenTask: Task<Void, Never>?

    func attach(
        environmentId: String?,
        threadId: String,
        terminalId: String = "term-1",
        cwd: String,
        transport: any TerminalStreamTransport
    ) {
        detach()
        outputBuffer = ""
        isRunning = false

        guard let env = environmentId, !env.isEmpty else {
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
              let payloadJson = String(data: data, encoding: .utf8) else {
            statusText = "Failed to encode terminal request"
            return
        }

        let token = UUID()
        let gate = TerminalAttachGate()
        activeToken = token
        activeGate = gate
        activeTransport = transport

        let onEvent: @Sendable (String) -> Void = { [weak self] json in
            guard !gate.isCancelled else { return }
            DispatchQueue.main.async {
                guard let self, self.activeToken == token else { return }
                self.handleTerminalEvent(json)
            }
        }
        let onClosed: @Sendable (String?) -> Void = { [weak self] reason in
            guard !gate.isCancelled else { return }
            DispatchQueue.main.async {
                guard let self, self.activeToken == token else { return }
                self.isRunning = false
                self.statusText = reason ?? "Disconnected"
            }
        }

        pendingOpenTask = Task { [weak self] in
            let result: Result<UInt64, Error> = await Task.detached(priority: .userInitiated) {
                do {
                    let id = try transport.openStream(
                        environmentId: env,
                        method: "terminal.attach",
                        payloadJson: payloadJson,
                        onEvent: onEvent,
                        onClosed: onClosed
                    )
                    if !gate.accept(streamId: id) {
                        transport.closeStream(streamId: id)
                        return .failure(CancellationError())
                    }
                    return .success(id)
                } catch {
                    return .failure(error)
                }
            }.value

            guard let self else {
                if let toClose = gate.cancel() {
                    transport.closeStream(streamId: toClose)
                }
                return
            }

            guard self.activeToken == token else {
                if let toClose = gate.cancel() {
                    transport.closeStream(streamId: toClose)
                }
                return
            }

            if case .failure(let error) = result, !(error is CancellationError) {
                self.isRunning = false
                self.statusText = "Error: \(error.localizedDescription)"
            }
        }
    }

    func detach() {
        activeToken = nil
        pendingOpenTask?.cancel()
        pendingOpenTask = nil
        let gate = activeGate
        let transport = activeTransport
        activeGate = nil
        activeTransport = nil
        if let id = gate?.cancel(), let transport {
            transport.closeStream(streamId: id)
        }
    }

    func clearBuffer() {
        outputBuffer = ""
    }

    func handleTerminalEvent(_ rawJson: String) {
        guard let data = rawJson.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else {
            return
        }
        switch type {
        case "snapshot", "started", "restarted":
            if let snap = obj["snapshot"] as? [String: Any] {
                applySnapshot(snap)
            }
        case "output":
            if let chunk = obj["data"] as? String {
                appendOutput(Self.stripAnsi(chunk))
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
        case "activity":
            if let label = obj["label"] as? String, !label.isEmpty {
                isRunning = true
                statusText = label
            }
        default:
            break
        }
    }

    private func applySnapshot(_ snap: [String: Any]) {
        let hist = (snap["history"] as? String) ?? ""
        let cleaned = Self.stripAnsi(hist)
        if cleaned.count > Self.maxOutputChars {
            outputBuffer = String(cleaned.suffix(Self.trimmedOutputChars))
        } else {
            outputBuffer = cleaned
        }
        let status = (snap["status"] as? String) ?? "running"
        switch status {
        case "running":
            isRunning = true
            statusText = "Running"
        case "starting":
            isRunning = true
            statusText = "Starting"
        case "exited":
            isRunning = false
            let code = snap["exitCode"] as? Int
            statusText = code.map { "Exited (\($0))" } ?? "Exited"
        case "error":
            isRunning = false
            statusText = (snap["error"] as? String) ?? "Terminal error"
        default:
            isRunning = false
            statusText = status.capitalized
        }
    }

    private func appendOutput(_ text: String) {
        outputBuffer += text
        if outputBuffer.count > Self.maxOutputChars {
            outputBuffer = String(outputBuffer.suffix(Self.trimmedOutputChars))
        }
    }

    static func stripAnsi(_ input: String) -> String {
        let normalized = input.replacingOccurrences(of: "\r\n", with: "\n")
        guard let regex = ansiRegex else {
            return normalized.replacingOccurrences(of: "\r", with: "")
        }
        let range = NSRange(normalized.startIndex..<normalized.endIndex, in: normalized)
        return regex.stringByReplacingMatches(in: normalized, options: [], range: range, withTemplate: "")
            .replacingOccurrences(of: "\r", with: "")
    }
}
