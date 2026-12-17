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

    func callRpc(
        environmentId: String,
        method: String,
        payloadJson: String
    ) async throws -> String
}

struct TerminalSelectionKey: Hashable, Sendable {
    let environmentId: String
    let threadId: String
    let cwd: String
    let worktreePath: String?

    init?(environmentId: String?, threadId: String, cwd: String, worktreePath: String? = nil) {
        guard let env = environmentId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !env.isEmpty,
              let normalizedCwd = TerminalSessionController.normalizePath(cwd) else {
            return nil
        }
        let trimmedThread = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedThread.isEmpty else {
            return nil
        }
        self.environmentId = env
        self.threadId = trimmedThread
        self.cwd = normalizedCwd
        self.worktreePath = TerminalSessionController.normalizePath(worktreePath)
    }
}

@MainActor
final class TerminalSelectionStore {
    static let shared = TerminalSelectionStore()
    nonisolated static let defaultTerminalId = "term-1"

    private var selectedTerminalIds: [TerminalSelectionKey: String] = [:]

    init() {}

    func terminalId(
        environmentId: String?,
        threadId: String,
        cwd: String,
        worktreePath: String? = nil
    ) -> String {
        guard let key = TerminalSelectionKey(
            environmentId: environmentId,
            threadId: threadId,
            cwd: cwd,
            worktreePath: worktreePath
        ) else {
            return Self.defaultTerminalId
        }
        return selectedTerminalIds[key] ?? Self.defaultTerminalId
    }

    func setTerminalId(
        _ terminalId: String,
        environmentId: String?,
        threadId: String,
        cwd: String,
        worktreePath: String? = nil
    ) {
        guard let key = TerminalSelectionKey(
            environmentId: environmentId,
            threadId: threadId,
            cwd: cwd,
            worktreePath: worktreePath
        ) else {
            return
        }
        selectedTerminalIds[key] = terminalId
    }

    func clear(
        environmentId: String?,
        threadId: String,
        cwd: String,
        worktreePath: String? = nil
    ) {
        guard let key = TerminalSelectionKey(
            environmentId: environmentId,
            threadId: threadId,
            cwd: cwd,
            worktreePath: worktreePath
        ) else {
            return
        }
        selectedTerminalIds.removeValue(forKey: key)
    }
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
    var actionError: String?
    private(set) var verifiedPid: Int?
    private(set) var requestedCheckoutPath: String?
    private(set) var actualCheckoutPath: String?
    private(set) var activeEnvironmentId: String?
    private(set) var activeThreadId: String?
    private(set) var terminalId: String = TerminalSelectionStore.defaultTerminalId

    private let selectionStore: TerminalSelectionStore
    private var requestedWorktreePath: String?
    private var activeToken: UUID?
    private var activeGate: TerminalAttachGate?
    private var activeTransport: (any TerminalStreamTransport)?
    private var pendingOpenTask: Task<Void, Never>?

    init(selectionStore: TerminalSelectionStore? = nil) {
        self.selectionStore = selectionStore ?? TerminalSelectionStore.shared
    }

    var canWrite: Bool {
        guard isRunning, verifiedPid != nil else { return false }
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

    var inputPlaceholder: String {
        if canWrite {
            return "Run command in remote terminal… (↩ send)"
        }
        if isCheckoutMismatched {
            return "Input disabled (terminal is in a different checkout)"
        }
        if statusText == "Starting" {
            return "Terminal is starting…"
        }
        if isRunning && verifiedPid == nil {
            return "Waiting for verified terminal process…"
        }
        if case .verified = checkoutVerification, !isRunning {
            return "Terminal is not running"
        }
        return "Waiting for terminal checkout verification…"
    }

    var displayedCheckoutPath: String {
        if let actual = actualCheckoutPath {
            return actual
        }
        return "Verifying checkout…"
    }

    nonisolated static func normalizePath(_ raw: String?) -> String? {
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

    nonisolated static func parsePositivePid(_ raw: Any?) -> Int? {
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else {
            return nil
        }
        let value = number.intValue
        guard value > 0, number.doubleValue == Double(value) else {
            return nil
        }
        return value
    }

    nonisolated static func makeFreshTerminalId(excluding current: String? = nil) -> String {
        while true {
            let candidate = "term-\(UUID().uuidString.prefix(8).lowercased())"
            if candidate != current {
                return candidate
            }
        }
    }

    nonisolated static func isProcessChangedError(_ error: Error) -> Bool {
        let text = "\(error) \(error.localizedDescription)".lowercased()
        return text.contains("terminalprocesschangederror") || text.contains("process changed")
    }

    func attach(
        environmentId: String?,
        threadId: String,
        terminalId explicitTerminalId: String? = nil,
        cwd: String,
        worktreePath: String? = nil,
        resume: Bool = true,
        transport: any TerminalStreamTransport
    ) {
        detach()
        outputBuffer = ""
        isRunning = false
        verifiedPid = nil
        checkoutVerification = .pending
        actualCheckoutPath = nil
        actionError = nil

        let normalizedCwd = Self.normalizePath(cwd)
        let normalizedWorktree = Self.normalizePath(worktreePath)
        let resolvedTerminalId = explicitTerminalId ?? selectionStore.terminalId(
            environmentId: environmentId,
            threadId: threadId,
            cwd: cwd,
            worktreePath: worktreePath
        )
        requestedCheckoutPath = normalizedCwd
        requestedWorktreePath = normalizedWorktree
        activeEnvironmentId = environmentId
        activeThreadId = threadId
        self.terminalId = resolvedTerminalId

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
            "terminalId": resolvedTerminalId,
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
                self.verifiedPid = nil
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
                self.verifiedPid = nil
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
        selectionStore.setTerminalId(
            nextId,
            environmentId: env,
            threadId: tid,
            cwd: cwd,
            worktreePath: wt
        )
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
        verifiedPid = nil
        checkoutVerification = .pending
        actualCheckoutPath = nil
        requestedCheckoutPath = nil
        requestedWorktreePath = nil
        activeEnvironmentId = nil
        activeThreadId = nil
        actionError = nil
        if let id = gate?.cancel(), let transport {
            transport.closeStream(streamId: id)
        }
    }

    func dismissActionError() {
        actionError = nil
    }

    func clearBuffer() {
        outputBuffer = ""
    }

    @discardableResult
    func sendInput(_ data: String) -> Task<Void, Never>? {
        dispatchWrite(data: data, actionLabel: "Input")
    }

    @discardableResult
    func sendInterrupt() -> Task<Void, Never>? {
        dispatchWrite(data: "\u{03}", actionLabel: "Ctrl+C")
    }

    @discardableResult
    func clearTerminal() -> Task<Void, Never>? {
        guard canWrite,
              let capturedToken = activeToken,
              let capturedEnvId = activeEnvironmentId,
              let capturedThreadId = activeThreadId,
              let capturedPid = verifiedPid,
              let capturedTransport = activeTransport else {
            actionError = unavailableActionMessage(actionLabel: "Clear")
            return nil
        }
        let capturedTerminalId = terminalId
        let payload: [String: Any] = [
            "threadId": capturedThreadId,
            "terminalId": capturedTerminalId,
        ]
        guard let encoded = try? JSONSerialization.data(withJSONObject: payload),
              let payloadJson = String(data: encoded, encoding: .utf8) else {
            actionError = "Clear failed: could not encode terminal request."
            return nil
        }
        actionError = nil

        return Task { @MainActor [weak self] in
            guard let self else { return }
            guard self.activeToken == capturedToken,
                  self.activeEnvironmentId == capturedEnvId,
                  self.activeThreadId == capturedThreadId,
                  self.terminalId == capturedTerminalId,
                  self.canWrite,
                  self.verifiedPid == capturedPid else {
                self.actionError = self.preDispatchGuardFailureMessage(
                    actionLabel: "Clear",
                    expectedPid: capturedPid,
                    tokenMatched: self.activeToken == capturedToken
                )
                return
            }

            do {
                _ = try await capturedTransport.callRpc(
                    environmentId: capturedEnvId,
                    method: "terminal.clear",
                    payloadJson: payloadJson
                )
                if self.activeToken == capturedToken,
                   self.verifiedPid == capturedPid {
                    self.outputBuffer = ""
                }
            } catch {
                let processChanged = Self.isProcessChangedError(error)
                if processChanged,
                   self.activeToken == capturedToken,
                   self.verifiedPid == capturedPid {
                    self.verifiedPid = nil
                    self.statusText = "Process changed"
                }
                self.actionError = self.rpcFailureMessage(
                    actionLabel: "Clear",
                    error: error,
                    isProcessChanged: processChanged
                )
            }
        }
    }

    private func dispatchWrite(data: String, actionLabel: String) -> Task<Void, Never>? {
        guard canWrite,
              let capturedToken = activeToken,
              let capturedEnvId = activeEnvironmentId,
              let capturedThreadId = activeThreadId,
              let capturedPid = verifiedPid,
              let capturedTransport = activeTransport else {
            actionError = unavailableActionMessage(actionLabel: actionLabel)
            return nil
        }
        let capturedTerminalId = terminalId
        let payload: [String: Any] = [
            "threadId": capturedThreadId,
            "terminalId": capturedTerminalId,
            "data": data,
            "expectedPid": capturedPid,
        ]
        guard let encoded = try? JSONSerialization.data(withJSONObject: payload),
              let payloadJson = String(data: encoded, encoding: .utf8) else {
            actionError = "\(actionLabel) failed: could not encode terminal request."
            return nil
        }
        actionError = nil

        return Task { @MainActor [weak self] in
            guard let self else { return }
            guard self.activeToken == capturedToken,
                  self.activeEnvironmentId == capturedEnvId,
                  self.activeThreadId == capturedThreadId,
                  self.terminalId == capturedTerminalId,
                  self.canWrite,
                  self.verifiedPid == capturedPid else {
                self.actionError = self.preDispatchGuardFailureMessage(
                    actionLabel: actionLabel,
                    expectedPid: capturedPid,
                    tokenMatched: self.activeToken == capturedToken
                )
                return
            }

            do {
                let response = try await capturedTransport.callRpc(
                    environmentId: capturedEnvId,
                    method: "terminal.write",
                    payloadJson: payloadJson
                )
                if response.trimmingCharacters(in: .whitespacesAndNewlines) == "false" {
                    self.actionError = "\(actionLabel) was not delivered because the terminal process is no longer running."
                }
            } catch {
                let processChanged = Self.isProcessChangedError(error)
                if processChanged,
                   self.activeToken == capturedToken,
                   self.verifiedPid == capturedPid {
                    self.verifiedPid = nil
                    self.statusText = "Process changed"
                }
                self.actionError = self.rpcFailureMessage(
                    actionLabel: actionLabel,
                    error: error,
                    isProcessChanged: processChanged
                )
            }
        }
    }

    private func unavailableActionMessage(actionLabel: String) -> String {
        if isCheckoutMismatched {
            return "\(actionLabel) blocked: terminal is running in a different checkout."
        }
        if isRunning && verifiedPid == nil {
            return "\(actionLabel) blocked: terminal process PID is not verified."
        }
        return "\(actionLabel) blocked: terminal is not verified and running."
    }

    private func preDispatchGuardFailureMessage(
        actionLabel: String,
        expectedPid: Int,
        tokenMatched: Bool
    ) -> String {
        if !tokenMatched {
            return "\(actionLabel) not sent: terminal attachment changed before dispatch."
        }
        if isCheckoutMismatched {
            return "\(actionLabel) not sent: terminal process was replaced in a different checkout."
        }
        if verifiedPid != expectedPid {
            return "\(actionLabel) not sent: terminal process changed before dispatch (expected PID \(expectedPid))."
        }
        return "\(actionLabel) not sent: terminal is no longer verified and running."
    }

    private func rpcFailureMessage(
        actionLabel: String,
        error: Error,
        isProcessChanged: Bool
    ) -> String {
        if isProcessChanged {
            if isCheckoutMismatched {
                return "\(actionLabel) rejected: terminal process was replaced in a different checkout."
            }
            return "\(actionLabel) rejected: terminal process was replaced before the command could run."
        }
        if error is CancellationError {
            return "\(actionLabel) cancelled: connection changed before the request completed."
        }
        return "\(actionLabel) failed: \(error.localizedDescription)"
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
            } else {
                isRunning = false
                verifiedPid = nil
                checkoutVerification = .unverified(requestedPath: requestedCheckoutPath ?? "")
                statusText = "Unverified snapshot"
            }
        case "output":
            if let chunk = obj["data"] as? String {
                appendOutput(Self.stripAnsi(chunk))
                if verifiedPid != nil, case .verified = checkoutVerification {
                    isRunning = true
                    statusText = "Running"
                }
            }
        case "cleared":
            outputBuffer = ""
        case "exited":
            isRunning = false
            verifiedPid = nil
            let code = obj["exitCode"] as? Int
            statusText = code.map { "Exited (\($0))" } ?? "Exited"
        case "closed":
            isRunning = false
            verifiedPid = nil
            statusText = "Closed"
        case "error":
            isRunning = false
            verifiedPid = nil
            statusText = (obj["message"] as? String) ?? "Terminal error"
        case "activity":
            if let label = obj["label"] as? String, !label.isEmpty {
                if verifiedPid != nil, case .verified = checkoutVerification {
                    isRunning = true
                    statusText = label
                }
            }
        default:
            break
        }
    }

    private func applySnapshot(_ snap: [String: Any]) {
        if let snapThreadId = snap["threadId"] as? String,
           let expectedThreadId = activeThreadId,
           snapThreadId != expectedThreadId {
            verifiedPid = nil
            checkoutVerification = .unverified(requestedPath: requestedCheckoutPath ?? "")
            isRunning = false
            statusText = "Mismatched terminal session"
            return
        }
        if let snapTerminalId = snap["terminalId"] as? String,
           snapTerminalId != terminalId {
            verifiedPid = nil
            checkoutVerification = .unverified(requestedPath: requestedCheckoutPath ?? "")
            isRunning = false
            statusText = "Mismatched terminal session"
            return
        }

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
        let parsedPid = Self.parsePositivePid(snap["pid"])
        let status = (snap["status"] as? String) ?? "running"
        switch status {
        case "running":
            isRunning = true
            switch checkoutVerification {
            case .verified:
                if let pid = parsedPid {
                    verifiedPid = pid
                    statusText = "Running"
                } else {
                    verifiedPid = nil
                    statusText = "Unverified process"
                }
            case .mismatched:
                verifiedPid = nil
                statusText = "Wrong checkout"
            case .unverified:
                verifiedPid = nil
                statusText = "Unverified checkout"
            case .pending:
                verifiedPid = nil
                statusText = "Verifying checkout…"
            }
        case "starting":
            isRunning = false
            verifiedPid = nil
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
            verifiedPid = nil
            let code = snap["exitCode"] as? Int
            statusText = code.map { "Exited (\($0))" } ?? "Exited"
        case "error":
            isRunning = false
            verifiedPid = nil
            statusText = (snap["error"] as? String) ?? "Terminal error"
        default:
            isRunning = false
            verifiedPid = nil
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
