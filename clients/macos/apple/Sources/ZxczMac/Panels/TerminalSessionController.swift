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

enum TerminalCheckoutVerification: Equatable, Sendable {
    case pending
    case verified(actualPath: String)
    case mismatched(requestedPath: String, actualPath: String)
    case unverified(requestedPath: String)
}

@Observable
@MainActor
final class TerminalSessionController {
    static let maxOutputChars = 120_000
    static let trimmedOutputChars = 96_000

    // ICU syntax (\x{..}); the \u{..} form is not valid ICU and made this regex nil.
    private static let ansiRegex = try! NSRegularExpression(
        pattern: #"\x{1B}\][^\x{07}\x{1B}]*(?:\x{07}|\x{1B}\\)|\x{1B}\[[0-9;?]*[ -/]*[@-~]|\x{1B}[()][AB012]"#
    )

    var outputBuffer: String = ""
    var statusText: String = "Connecting…"
    var isRunning: Bool = false
    var checkoutVerification: TerminalCheckoutVerification = .pending
    private(set) var requestedCheckoutPath: String?
    private(set) var actualCheckoutPath: String?
    private(set) var activeEnvironmentId: String?
    private(set) var activeThreadId: String?
    private(set) var terminalId: String = "term-1"

    private var requestedWorktreePath: String?
    private var activeToken: UUID?
    private var activeGate: TerminalAttachGate?
    private var activeTransport: (any TerminalStreamTransport)?
    private var pendingOpenTask: Task<Void, Never>?

    var canWrite: Bool {
        guard isRunning else { return false }
        if case .verified = checkoutVerification {
            return true
        }
        return false
    }

    var isCheckoutMismatched: Bool {
        if case .mismatched = checkoutVerification {
            return true
        }
        return false
    }

    var checkoutWarning: String? {
        switch checkoutVerification {
        case .mismatched(let requested, let actual):
            return "Terminal \(terminalId) is running in \(actual) instead of \(requested). Input is disabled to avoid mutating the wrong checkout."
        case .unverified(let requested):
            return "Terminal snapshot did not confirm checkout \(requested). Input remains disabled."
        case .pending, .verified:
            return nil
        }
    }

    var displayedCheckoutPath: String {
        if let actual = actualCheckoutPath {
            return actual
        }
        return "Verifying checkout…"
    }

    static func normalizePath(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        var normalized = trimmed
        while normalized.count > 1 && normalized.hasSuffix("/") {
            normalized.removeLast()
        }
        return normalized
    }

    static func makeFreshTerminalId(excluding current: String? = nil) -> String {
        while true {
            let candidate = "term-\(UUID().uuidString.prefix(8).lowercased())"
            if candidate != current {
                return candidate
            }
        }
    }

    func attach(
        environmentId: String?,
        threadId: String,
        terminalId: String = "term-1",
        cwd: String,
        worktreePath: String? = nil,
        resume: Bool = true,
        transport: any TerminalStreamTransport
    ) {
        detach()
        outputBuffer = ""
        isRunning = false
        checkoutVerification = .pending
        actualCheckoutPath = nil

        let normalizedCwd = Self.normalizePath(cwd)
        let normalizedWorktree = Self.normalizePath(worktreePath)
        requestedCheckoutPath = normalizedCwd
        requestedWorktreePath = normalizedWorktree
        activeEnvironmentId = environmentId
        activeThreadId = threadId
        self.terminalId = terminalId

        guard let env = environmentId, !env.isEmpty else {
            statusText = "Not connected"
            return
        }
        guard let targetCwd = normalizedCwd else {
            statusText = "Checkout unavailable"
            return
        }

        statusText = "Attaching…"
        var payload: [String: Any] = [
            "threadId": threadId,
            "terminalId": terminalId,
            "cwd": targetCwd,
            "cols": 110,
            "rows": 28,
            "restartIfNotRunning": true,
            "resume": resume,
            "maxHistoryBytes": 131072,
        ]
        if let wt = normalizedWorktree {
            payload["worktreePath"] = wt
        }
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

    @discardableResult
    func openSeparateTerminal() -> String? {
        guard let env = activeEnvironmentId,
              let tid = activeThreadId,
              let cwd = requestedCheckoutPath,
              let transport = activeTransport else {
            return nil
        }
        let wt = requestedWorktreePath
        let nextId = Self.makeFreshTerminalId(excluding: terminalId)
        attach(
            environmentId: env,
            threadId: tid,
            terminalId: nextId,
            cwd: cwd,
            worktreePath: wt,
            resume: false,
            transport: transport
        )
        return nextId
    }

    func detach() {
        activeToken = nil
        pendingOpenTask?.cancel()
        pendingOpenTask = nil
        let gate = activeGate
        let transport = activeTransport
        activeGate = nil
        activeTransport = nil
        isRunning = false
        checkoutVerification = .pending
        actualCheckoutPath = nil
        requestedCheckoutPath = nil
        requestedWorktreePath = nil
        activeEnvironmentId = nil
        activeThreadId = nil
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
                if case .verified = checkoutVerification {
                    statusText = "Running"
                }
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
                if case .verified = checkoutVerification {
                    statusText = label
                }
            }
        default:
            break
        }
    }

    private func applySnapshot(_ snap: [String: Any]) {
        let snapCwd = Self.normalizePath(snap["cwd"] as? String)
        let snapWorktree = Self.normalizePath(snap["worktreePath"] as? String)
        let reportedPaths = [snapCwd, snapWorktree].compactMap { $0 }

        if let requested = requestedCheckoutPath, !reportedPaths.isEmpty {
            if let mismatchedPath = reportedPaths.first(where: { $0 != requested }) {
                actualCheckoutPath = mismatchedPath
                checkoutVerification = .mismatched(requestedPath: requested, actualPath: mismatchedPath)
            } else {
                let confirmed = snapCwd ?? snapWorktree ?? requested
                actualCheckoutPath = confirmed
                checkoutVerification = .verified(actualPath: confirmed)
            }
        } else {
            actualCheckoutPath = snapCwd ?? snapWorktree
            checkoutVerification = .unverified(requestedPath: requestedCheckoutPath ?? "")
        }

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
            switch checkoutVerification {
            case .verified:
                statusText = "Running"
            case .mismatched:
                statusText = "Wrong checkout"
            case .unverified:
                statusText = "Unverified checkout"
            case .pending:
                statusText = "Verifying checkout…"
            }
        case "starting":
            isRunning = true
            switch checkoutVerification {
            case .verified:
                statusText = "Starting"
            case .mismatched:
                statusText = "Wrong checkout"
            case .unverified:
                statusText = "Unverified checkout"
            case .pending:
                statusText = "Verifying checkout…"
            }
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
        let regex = ansiRegex
        let range = NSRange(normalized.startIndex..<normalized.endIndex, in: normalized)
        return regex.stringByReplacingMatches(in: normalized, options: [], range: range, withTemplate: "")
            .replacingOccurrences(of: "\r", with: "")
    }
}
