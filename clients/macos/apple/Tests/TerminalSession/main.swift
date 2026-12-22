import Foundation

private final class Gate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let resume = DispatchSemaphore(value: 0)
    func waitUntilStarted() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); resume.wait() }
    func finish() { resume.signal() }
}

private final class AsyncGate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let release = AsyncStream<Void>.makeStream()

    func waitUntilEntered() async {
        for await _ in entered.stream { return }
    }

    func pause() async {
        entered.continuation.yield(())
        for await _ in release.stream { return }
    }

    func resume() {
        release.continuation.yield(())
        release.continuation.finish()
    }
}

private struct FakeTerminalProcessChangedError: LocalizedError, Sendable {
    var errorDescription: String? { "TerminalProcessChangedError" }
}

private final class FakeTerminalTransport: TerminalStreamTransport, @unchecked Sendable {
    struct OpenedStream {
        let id: UInt64
        let payloadJson: String
        let onEvent: @Sendable (String) -> Void
        let onClosed: @Sendable (String?) -> Void

        func payload() -> [String: Any] {
            (try? JSONSerialization.jsonObject(with: Data(payloadJson.utf8)) as? [String: Any]) ?? [:]
        }
    }

    struct RpcCall: Sendable {
        let environmentId: String
        let method: String
        let payloadJson: String

        func payload() -> [String: Any] {
            (try? JSONSerialization.jsonObject(with: Data(payloadJson.utf8)) as? [String: Any]) ?? [:]
        }
    }

    struct DeliveredWrite: Equatable, Sendable {
        let terminalId: String
        let pid: Int
        let data: String
    }

    private let lock = NSLock()
    private var nextId: UInt64 = 1
    private var blockedGatesByThread: [String: Gate] = [:]
    private var openedStreams: [UInt64: OpenedStream] = [:]
    private var closedStreamIds: [UInt64] = []
    private var closeWaiters: [UInt64: AsyncStream<Void>.Continuation] = [:]
    private var recordedRpcCalls: [RpcCall] = []
    private var deliveredWriteLog: [DeliveredWrite] = []
    private var currentPidByTerminal: [String: Int] = [:]
    private var rpcGateByMethod: [String: AsyncGate] = [:]

    func blockOpen(forThread threadId: String) -> Gate {
        let gate = Gate()
        lock.withLock { blockedGatesByThread[threadId] = gate }
        return gate
    }

    func blockNextRpc(forMethod method: String) -> AsyncGate {
        let gate = AsyncGate()
        lock.withLock { rpcGateByMethod[method] = gate }
        return gate
    }

    func setCurrentPid(_ pid: Int?, forTerminal terminalId: String) {
        lock.withLock {
            if let pid {
                currentPidByTerminal[terminalId] = pid
            } else {
                currentPidByTerminal.removeValue(forKey: terminalId)
            }
        }
    }

    func waitForClose(of id: UInt64) async {
        let stream: AsyncStream<Void>? = lock.withLock {
            if closedStreamIds.contains(id) { return nil }
            let pair = AsyncStream<Void>.makeStream()
            closeWaiters[id] = pair.continuation
            return pair.stream
        }
        if let stream {
            for await _ in stream { return }
        }
    }

    func opened(id: UInt64) -> OpenedStream? {
        lock.withLock { openedStreams[id] }
    }

    var closedIds: [UInt64] {
        lock.withLock { closedStreamIds }
    }

    var rpcCalls: [RpcCall] {
        lock.withLock { recordedRpcCalls }
    }

    var deliveredWrites: [DeliveredWrite] {
        lock.withLock { deliveredWriteLog }
    }

    func openStream(
        environmentId: String,
        method: String,
        payloadJson: String,
        onEvent: @escaping @Sendable (String) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) throws -> UInt64 {
        precondition(method == "terminal.attach")
        let data = Data(payloadJson.utf8)
        let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let threadId = (obj["threadId"] as? String) ?? ""
        let gate: Gate? = lock.withLock { blockedGatesByThread.removeValue(forKey: threadId) }
        gate?.hold()

        let id: UInt64 = lock.withLock {
            let assigned = nextId
            nextId += 1
            openedStreams[assigned] = OpenedStream(
                id: assigned,
                payloadJson: payloadJson,
                onEvent: onEvent,
                onClosed: onClosed
            )
            return assigned
        }
        return id
    }

    func closeStream(streamId: UInt64) {
        let waiter: AsyncStream<Void>.Continuation? = lock.withLock {
            closedStreamIds.append(streamId)
            return closeWaiters.removeValue(forKey: streamId)
        }
        waiter?.yield(())
        waiter?.finish()
    }

    func writeTerminal(
        environmentId: String,
        threadId: String,
        terminalId: String,
        data: String,
        expectedPid: Int
    ) async throws -> Bool {
        let payload: [String: Any] = [
            "threadId": threadId,
            "terminalId": terminalId,
            "data": data,
            "expectedPid": expectedPid,
        ]
        let payloadJson = (try? JSONSerialization.data(withJSONObject: payload))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        let gate: AsyncGate? = lock.withLock {
            recordedRpcCalls.append(
                RpcCall(environmentId: environmentId, method: "terminal.write", payloadJson: payloadJson)
            )
            return rpcGateByMethod.removeValue(forKey: "terminal.write")
        }
        if let gate {
            await gate.pause()
        }

        let accepted: Bool = lock.withLock {
            if let currentPid = currentPidByTerminal[terminalId] {
                guard expectedPid == currentPid else {
                    return false
                }
                deliveredWriteLog.append(
                    DeliveredWrite(terminalId: terminalId, pid: currentPid, data: data)
                )
                return true
            }
            deliveredWriteLog.append(
                DeliveredWrite(terminalId: terminalId, pid: expectedPid, data: data)
            )
            return true
        }
        if !accepted {
            throw FakeTerminalProcessChangedError()
        }
        return true
    }

    func clearTerminal(
        environmentId: String,
        threadId: String,
        terminalId: String
    ) async throws {
        let payload: [String: Any] = [
            "threadId": threadId,
            "terminalId": terminalId,
        ]
        let payloadJson = (try? JSONSerialization.data(withJSONObject: payload))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        let gate: AsyncGate? = lock.withLock {
            recordedRpcCalls.append(
                RpcCall(environmentId: environmentId, method: "terminal.clear", payloadJson: payloadJson)
            )
            return rpcGateByMethod.removeValue(forKey: "terminal.clear")
        }
        if let gate {
            await gate.pause()
        }
    }
}

@MainActor private func drainMain() async {
    await withCheckedContinuation { done in
        DispatchQueue.main.async { done.resume() }
    }
}

@MainActor private func waitForStream(_ transport: FakeTerminalTransport, id: UInt64) async {
    while transport.opened(id: id) == nil {
        await Task.yield()
    }
}

@MainActor private func checkSnapshotHistoryAndStatus() async {
    let transport = FakeTerminalTransport()
    let controller = TerminalSessionController(selectionStore: TerminalSelectionStore())
    controller.attach(
        environmentId: "env-1",
        threadId: "thread-quiet",
        cwd: "/repo/.worktrees/quiet",
        transport: transport
    )
    await waitForStream(transport, id: 1)
    let stream = transport.opened(id: 1)!
    // Before the snapshot arrives, input must stay disabled.
    precondition(!controller.canWrite)
    precondition(controller.verifiedPid == nil)
    precondition(controller.checkoutVerification == .pending)
    precondition(controller.displayedCheckoutPath == "Verifying checkout…")

    // Running snapshot without a positive PID must keep input disabled.
    for badPid in ["null", "0", "-5", "true"] {
        stream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-quiet","terminalId":"term-1","cwd":"/repo/.worktrees/quiet","worktreePath":"/repo/.worktrees/quiet","status":"running","pid":\#(badPid),"history":"nopid\n"}}"#)
        await drainMain()
        precondition(!controller.canWrite, "non-positive or invalid pid (\(badPid)) must keep input disabled")
        precondition(controller.verifiedPid == nil)
    }

    // Initial attach emits only a "snapshot" event with no subsequent "output" events.
    stream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-quiet","terminalId":"term-1","cwd":"/repo/.worktrees/quiet","worktreePath":"/repo/.worktrees/quiet","status":"running","pid":123,"history":"\u001b[32mready>\u001b[0m \r\n","exitCode":null,"exitSignal":null,"label":"zsh","updatedAt":"2026-12-17T00:00:00Z"}}"#)
    await drainMain()
    precondition(controller.outputBuffer == "ready> \n", "expected decoded snapshot history, got: \(controller.outputBuffer)")
    precondition(controller.isRunning == true)
    precondition(controller.canWrite == true)
    precondition(controller.verifiedPid == 123)
    precondition(controller.checkoutVerification == .verified(actualPath: "/repo/.worktrees/quiet"))
    precondition(controller.displayedCheckoutPath == "/repo/.worktrees/quiet")
    precondition(controller.statusText == "Running", "expected Running status, got: \(controller.statusText)")

    // Also verify exited and error snapshots disable writes and clear verifiedPid.
    stream.onEvent(#"{"type":"snapshot","snapshot":{"cwd":"/repo/.worktrees/quiet","worktreePath":"/repo/.worktrees/quiet","status":"exited","history":"done\n","exitCode":2}}"#)
    await drainMain()
    precondition(controller.outputBuffer == "done\n")
    precondition(controller.isRunning == false)
    precondition(controller.canWrite == false)
    precondition(controller.verifiedPid == nil)
    precondition(controller.statusText == "Exited (2)")

    stream.onEvent(#"{"type":"snapshot","snapshot":{"cwd":"/repo/.worktrees/quiet","worktreePath":"/repo/.worktrees/quiet","status":"error","history":"","error":"spawn failed"}}"#)
    await drainMain()
    precondition(controller.isRunning == false)
    precondition(controller.canWrite == false)
    precondition(controller.verifiedPid == nil)
    precondition(controller.statusText == "spawn failed")

    controller.detach()
    await transport.waitForClose(of: 1)
    precondition(transport.closedIds == [1])
}

@MainActor private func checkCloseBeforeOpenReturnsCancelsLateStream() async {
    let transport = FakeTerminalTransport()
    let slowGate = transport.blockOpen(forThread: "thread-slow-close")
    let controller = TerminalSessionController(selectionStore: TerminalSelectionStore())
    controller.attach(
        environmentId: "env-1",
        threadId: "thread-slow-close",
        cwd: "/repo",
        transport: transport
    )
    await slowGate.waitUntilStarted()

    // User closes the terminal drawer before openStream returns its stream ID.
    controller.detach()
    // Now the detached openStream finishes and yields stream ID 1.
    slowGate.finish()
    await transport.waitForClose(of: 1)
    precondition(transport.closedIds == [1])

    // Even if a late event or close arrives from the cancelled stream, it must be ignored.
    let stale = transport.opened(id: 1)!
    stale.onEvent(#"{"type":"output","data":"leaked output"}"#)
    stale.onClosed("stale error")
    await drainMain()
    precondition(controller.outputBuffer.isEmpty)
    precondition(!controller.isRunning)
}

@MainActor private func checkSwitchThreadRejectsStaleCallbacksAndClosesLateId() async {
    let transport = FakeTerminalTransport()
    let slowA = transport.blockOpen(forThread: "thread-A")
    let controller = TerminalSessionController(selectionStore: TerminalSelectionStore())

    controller.attach(
        environmentId: "env-1",
        threadId: "thread-A",
        cwd: "/repo/.worktrees/a",
        transport: transport
    )
    await slowA.waitUntilStarted()

    // Switch to thread B while A's openStream is still pending.
    controller.attach(
        environmentId: "env-1",
        threadId: "thread-B",
        cwd: "/repo/.worktrees/b",
        transport: transport
    )
    await waitForStream(transport, id: 1)
    let streamB = transport.opened(id: 1)!
    streamB.onEvent(#"{"type":"snapshot","snapshot":{"cwd":"/repo/.worktrees/b","worktreePath":"/repo/.worktrees/b","status":"running","pid":201,"history":"from-B\n"}}"#)
    await drainMain()
    precondition(controller.outputBuffer == "from-B\n")
    precondition(controller.isRunning && controller.canWrite && controller.verifiedPid == 201 && controller.statusText == "Running")

    // Now thread A's delayed openStream finishes (gets ID 2): it must be closed immediately.
    slowA.finish()
    await transport.waitForClose(of: 2)
    precondition(transport.closedIds == [2])

    // Stale callbacks from stream A (ID 2) must not overwrite thread B's buffer or status.
    let streamA = transport.opened(id: 2)!
    streamA.onEvent(#"{"type":"snapshot","snapshot":{"status":"exited","history":"from-A\n","exitCode":1}}"#)
    streamA.onEvent(#"{"type":"output","data":"stale-A"}"#)
    streamA.onClosed("stale disconnect")
    await drainMain()
    precondition(controller.outputBuffer == "from-B\n")
    precondition(controller.isRunning && controller.verifiedPid == 201 && controller.statusText == "Running")

    controller.detach()
    await transport.waitForClose(of: 1)
    precondition(transport.closedIds == [2, 1])
}

@MainActor private func checkDelayedSnapshotKeepsInputDisabledUntilVerified() async {
    let transport = FakeTerminalTransport()
    let controller = TerminalSessionController(selectionStore: TerminalSelectionStore())
    controller.attach(
        environmentId: "env-1",
        threadId: "thread-delayed",
        cwd: "/repo/.worktrees/wt/",
        worktreePath: "/repo/.worktrees/wt",
        transport: transport
    )
    await waitForStream(transport, id: 1)
    let stream = transport.opened(id: 1)!

    // Output or activity arriving before the snapshot must not enable writes.
    stream.onEvent(#"{"type":"output","data":"early output\n"}"#)
    stream.onEvent(#"{"type":"activity","label":"zsh"}"#)
    await drainMain()
    precondition(controller.outputBuffer == "early output\n")
    precondition(controller.checkoutVerification == .pending)
    precondition(!controller.canWrite, "input must remain disabled until snapshot verifies checkout")
    precondition(controller.displayedCheckoutPath == "Verifying checkout…")

    // Once the matching snapshot arrives (trailing slash normalized), input is enabled.
    stream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-delayed","terminalId":"term-1","cwd":"/repo/.worktrees/wt","worktreePath":"/repo/.worktrees/wt","status":"running","pid":301,"history":"verified\n"}}"#)
    await drainMain()
    precondition(controller.checkoutVerification == .verified(actualPath: "/repo/.worktrees/wt"))
    precondition(controller.canWrite, "matching snapshot should enable input")
    precondition(controller.verifiedPid == 301)
    precondition(controller.displayedCheckoutPath == "/repo/.worktrees/wt")
    precondition(controller.checkoutWarning == nil)

    controller.detach()
    await transport.waitForClose(of: 1)
}

@MainActor private func checkMismatchedSnapshotDisablesInputAndOpensSeparateTerminal() async {
    let transport = FakeTerminalTransport()
    let controller = TerminalSessionController(selectionStore: TerminalSelectionStore())
    controller.attach(
        environmentId: "env-1",
        threadId: "thread-wt",
        cwd: "/repo/.worktrees/feat",
        worktreePath: "/repo/.worktrees/feat",
        transport: transport
    )
    await waitForStream(transport, id: 1)
    let reusedStream = transport.opened(id: 1)!

    // Server reused term-1 from the main checkout instead of the requested worktree.
    reusedStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-wt","terminalId":"term-1","cwd":"/repo/main","worktreePath":null,"status":"running","pid":350,"history":"main$\n"}}"#)
    await drainMain()
    precondition(!controller.canWrite, "mismatched cwd must keep input disabled")
    precondition(controller.verifiedPid == nil)
    precondition(controller.isCheckoutMismatched)
    precondition(controller.actualCheckoutPath == "/repo/main")
    precondition(controller.displayedCheckoutPath == "/repo/main")
    precondition(controller.checkoutVerification == .mismatched(requestedPath: "/repo/.worktrees/feat", actualPath: "/repo/main"))
    precondition(controller.checkoutWarning?.contains("/repo/main") == true)
    precondition(controller.checkoutWarning?.contains("/repo/.worktrees/feat") == true)

    // Subsequent output/activity on the mismatched terminal must not unlock writes.
    reusedStream.onEvent(#"{"type":"output","data":"still-main\n"}"#)
    reusedStream.onEvent(#"{"type":"activity","label":"git"}"#)
    await drainMain()
    precondition(!controller.canWrite)
    precondition(controller.isCheckoutMismatched)

    // Snapshot with matching cwd but mismatched worktreePath must also keep input disabled.
    reusedStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-wt","terminalId":"term-1","cwd":"/repo/.worktrees/feat","worktreePath":"/repo/.worktrees/other","status":"running","pid":351,"history":"other$\n"}}"#)
    await drainMain()
    precondition(!controller.canWrite)
    precondition(controller.verifiedPid == nil)
    precondition(controller.checkoutVerification == .mismatched(requestedPath: "/repo/.worktrees/feat", actualPath: "/repo/.worktrees/other"))

    // Snapshot omitting both cwd and worktreePath cannot verify checkout and keeps input disabled.
    reusedStream.onEvent(#"{"type":"snapshot","snapshot":{"status":"running","pid":352,"history":"unknown$\n"}}"#)
    await drainMain()
    precondition(!controller.canWrite)
    precondition(controller.verifiedPid == nil)
    precondition(controller.checkoutVerification == .unverified(requestedPath: "/repo/.worktrees/feat"))

    // Offering a separate terminal attaches with a new terminalId, resume=false, and requested checkout.
    let freshId = controller.openSeparateTerminal()
    precondition(freshId != nil && freshId != "term-1")
    precondition(!controller.canWrite, "new terminal must stay disabled until its own snapshot arrives")
    await transport.waitForClose(of: 1)
    await waitForStream(transport, id: 2)
    let freshStream = transport.opened(id: 2)!
    let freshPayload = freshStream.payload()
    precondition((freshPayload["terminalId"] as? String) == freshId)
    precondition((freshPayload["cwd"] as? String) == "/repo/.worktrees/feat")
    precondition((freshPayload["worktreePath"] as? String) == "/repo/.worktrees/feat")
    precondition((freshPayload["resume"] as? Bool) == false)

    freshStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-wt","terminalId":"\#(freshId!)","cwd":"/repo/.worktrees/feat","worktreePath":"/repo/.worktrees/feat","status":"running","pid":401,"history":"feat$\n"}}"#)
    await drainMain()
    precondition(controller.canWrite)
    precondition(controller.verifiedPid == 401)
    precondition(!controller.isCheckoutMismatched)
    precondition(controller.displayedCheckoutPath == "/repo/.worktrees/feat")
    precondition(controller.checkoutWarning == nil)

    controller.detach()
    await transport.waitForClose(of: 2)
}

@MainActor private func checkProcessReplacementBeforeDispatchBlocksWriteCtrlCAndClear() async {
    let transport = FakeTerminalTransport()
    transport.setCurrentPid(1001, forTerminal: "term-1")
    let controller = TerminalSessionController(selectionStore: TerminalSelectionStore())
    controller.attach(
        environmentId: "env-1",
        threadId: "thread-replace-before",
        cwd: "/repo/A",
        transport: transport
    )
    await waitForStream(transport, id: 1)
    let stream = transport.opened(id: 1)!

    stream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-replace-before","terminalId":"term-1","cwd":"/repo/A","worktreePath":null,"status":"running","pid":1001,"history":"A$\n"}}"#)
    await drainMain()
    precondition(controller.canWrite && controller.verifiedPid == 1001)

    // Verified write binds expectedPid=1001 and reaches process 1001.
    await controller.sendInput("echo ok\n")?.value
    precondition(controller.actionError == nil)
    precondition(transport.rpcCalls.count == 1)
    precondition(transport.rpcCalls[0].method == "terminal.write")
    precondition(TerminalSessionController.parsePositivePid(transport.rpcCalls[0].payload()["expectedPid"]) == 1001)
    precondition(transport.deliveredWrites == [FakeTerminalTransport.DeliveredWrite(terminalId: "term-1", pid: 1001, data: "echo ok\n")])

    // Queue a command, then replace the process in checkout B before the queued task dispatches.
    transport.setCurrentPid(2002, forTerminal: "term-1")
    let blockedWrite = controller.sendInput("rm -rf wrong-checkout\n")!
    controller.handleTerminalEvent(#"{"type":"restarted","snapshot":{"threadId":"thread-replace-before","terminalId":"term-1","cwd":"/repo/B","worktreePath":null,"status":"running","pid":2002,"history":"B$\n"}}"#)
    await blockedWrite.value
    precondition(transport.rpcCalls.count == 1, "replaced process before dispatch must send zero RPCs")
    precondition(!transport.deliveredWrites.contains(where: { $0.pid == 2002 }), "no write may reach the new process")
    precondition(controller.actionError != nil, "blocked write must surface a visible error")
    precondition(!controller.canWrite && controller.isCheckoutMismatched && controller.verifiedPid == nil)

    // Restore verified checkout A via a "started" snapshot with PID 1002.
    transport.setCurrentPid(1002, forTerminal: "term-1")
    controller.handleTerminalEvent(#"{"type":"started","snapshot":{"threadId":"thread-replace-before","terminalId":"term-1","cwd":"/repo/A","worktreePath":null,"status":"running","pid":1002,"history":"A2$\n"}}"#)
    precondition(controller.canWrite && controller.verifiedPid == 1002)

    // Queue Ctrl+C and clear, then replace PID 1002 -> 1003 in checkout A before dispatch.
    transport.setCurrentPid(1003, forTerminal: "term-1")
    let blockedCtrlC = controller.sendInterrupt()!
    let blockedClear = controller.clearTerminal()!
    controller.handleTerminalEvent(#"{"type":"restarted","snapshot":{"threadId":"thread-replace-before","terminalId":"term-1","cwd":"/repo/A","worktreePath":null,"status":"running","pid":1003,"history":"A3$\n"}}"#)
    await blockedCtrlC.value
    await blockedClear.value
    precondition(transport.rpcCalls.count == 1, "PID change before dispatch must block queued Ctrl+C and clear")
    precondition(!transport.deliveredWrites.contains(where: { $0.pid == 1003 }), "no write may reach PID 1003")
    precondition(controller.outputBuffer == "A3$\n", "blocked clear must not wipe the new process buffer")
    precondition(controller.actionError != nil, "blocked Ctrl+C/clear must surface a visible error")

    // A fresh write after the restarted snapshot uses the updated PID 1003 and succeeds.
    await controller.sendInput("pwd\n")?.value
    precondition(controller.actionError == nil)
    precondition(transport.rpcCalls.count == 2)
    precondition(TerminalSessionController.parsePositivePid(transport.rpcCalls[1].payload()["expectedPid"]) == 1003)
    precondition(transport.deliveredWrites.last == FakeTerminalTransport.DeliveredWrite(terminalId: "term-1", pid: 1003, data: "pwd\n"))

    // Detaching before a queued write dispatches must block dispatch and report a visible error.
    let detachedWrite = controller.sendInput("echo late\n")!
    controller.detach()
    await detachedWrite.value
    precondition(transport.rpcCalls.count == 2, "detached queued write must not dispatch")
    precondition(controller.actionError != nil, "detached queued write must not drop silently")
    await transport.waitForClose(of: 1)
}

@MainActor private func checkProcessReplacementInTransitRejectsWriteAndShowsError() async {
    let transport = FakeTerminalTransport()
    transport.setCurrentPid(5001, forTerminal: "term-1")
    let controller = TerminalSessionController(selectionStore: TerminalSelectionStore())
    controller.attach(
        environmentId: "env-1",
        threadId: "thread-replace-inflight",
        cwd: "/repo/A",
        transport: transport
    )
    await waitForStream(transport, id: 1)
    let stream = transport.opened(id: 1)!

    stream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-replace-inflight","terminalId":"term-1","cwd":"/repo/A","worktreePath":null,"status":"running","pid":5001,"history":"A$\n"}}"#)
    await drainMain()
    precondition(controller.canWrite && controller.verifiedPid == 5001)

    // Hold the write in transit; another device replaces term-1 with PID 6002 in checkout B before it lands.
    let writeGate = transport.blockNextRpc(forMethod: "terminal.write")
    let inFlightWrite = controller.sendInput("rm -rf build\n")!
    await writeGate.waitUntilEntered()

    transport.setCurrentPid(6002, forTerminal: "term-1")
    writeGate.resume()
    await inFlightWrite.value

    precondition(transport.rpcCalls.count == 1)
    let firstPayload = transport.rpcCalls[0].payload()
    precondition((firstPayload["data"] as? String) == "rm -rf build\n")
    precondition(TerminalSessionController.parsePositivePid(firstPayload["expectedPid"]) == 5001)
    precondition(transport.deliveredWrites.isEmpty, "rejected write must never reach replacement process 6002")
    precondition(controller.actionError != nil, "server rejection must surface a visible error")
    precondition(!controller.canWrite && controller.verifiedPid == nil, "process-changed rejection must immediately disable writes")

    // When the replacement snapshot arrives afterward, checkout mismatch is shown and the error stays visible.
    stream.onEvent(#"{"type":"restarted","snapshot":{"threadId":"thread-replace-inflight","terminalId":"term-1","cwd":"/repo/B","worktreePath":null,"status":"running","pid":6002,"history":"B$\n"}}"#)
    await drainMain()
    precondition(!controller.canWrite && controller.isCheckoutMismatched && controller.verifiedPid == nil)
    precondition(controller.actionError != nil, "arriving replacement snapshot must not clear the visible write rejection")

    // Also test Ctrl+C rejected in transit when the replacement "started" snapshot arrives before the RPC error returns.
    transport.setCurrentPid(7001, forTerminal: "term-1")
    stream.onEvent(#"{"type":"started","snapshot":{"threadId":"thread-replace-inflight","terminalId":"term-1","cwd":"/repo/A","worktreePath":null,"status":"running","pid":7001,"history":"A$\n"}}"#)
    await drainMain()
    precondition(controller.canWrite && controller.verifiedPid == 7001)

    let ctrlCGate = transport.blockNextRpc(forMethod: "terminal.write")
    let inFlightCtrlC = controller.sendInterrupt()!
    await ctrlCGate.waitUntilEntered()

    transport.setCurrentPid(8002, forTerminal: "term-1")
    stream.onEvent(#"{"type":"started","snapshot":{"threadId":"thread-replace-inflight","terminalId":"term-1","cwd":"/repo/B","worktreePath":null,"status":"running","pid":8002,"history":"B2$\n"}}"#)
    await drainMain()
    ctrlCGate.resume()
    await inFlightCtrlC.value

    precondition(transport.rpcCalls.count == 2)
    let ctrlCPayload = transport.rpcCalls[1].payload()
    precondition((ctrlCPayload["data"] as? String) == "\u{03}")
    precondition(TerminalSessionController.parsePositivePid(ctrlCPayload["expectedPid"]) == 7001)
    precondition(transport.deliveredWrites.isEmpty, "rejected Ctrl+C must never reach replacement process 8002")
    precondition(controller.actionError != nil, "Ctrl+C rejection must surface a visible error")
    precondition(!controller.canWrite && controller.isCheckoutMismatched)

    controller.detach()
    await transport.waitForClose(of: 1)
}

@MainActor private func checkSeparateTerminalReusedAcrossDetachAndReattach() async {
    let transport = FakeTerminalTransport()
    let selectionStore = TerminalSelectionStore()

    let controller1 = TerminalSessionController(selectionStore: selectionStore)
    controller1.attach(
        environmentId: "env-1",
        threadId: "thread-reuse",
        cwd: "/repo/.worktrees/feat",
        worktreePath: "/repo/.worktrees/feat",
        transport: transport
    )
    await waitForStream(transport, id: 1)
    let initialStream = transport.opened(id: 1)!
    precondition((initialStream.payload()["terminalId"] as? String) == "term-1")

    // Default term-1 is in the wrong checkout, so user opens a separate shell.
    initialStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-reuse","terminalId":"term-1","cwd":"/repo/main","worktreePath":null,"status":"running","pid":111,"history":"main$\n"}}"#)
    await drainMain()
    precondition(!controller1.canWrite && controller1.isCheckoutMismatched)

    let separateId = controller1.openSeparateTerminal()
    precondition(separateId != nil && separateId != "term-1")
    await transport.waitForClose(of: 1)
    await waitForStream(transport, id: 2)
    let separateStream = transport.opened(id: 2)!
    precondition((separateStream.payload()["terminalId"] as? String) == separateId)
    precondition((separateStream.payload()["resume"] as? Bool) == false)

    separateStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-reuse","terminalId":"\#(separateId!)","cwd":"/repo/.worktrees/feat","worktreePath":"/repo/.worktrees/feat","status":"running","pid":222,"history":"feat$ sleep 600\n"}}"#)
    await drainMain()
    precondition(controller1.canWrite && controller1.verifiedPid == 222)

    // Hide the drawer: detach stream only, never call terminal.close.
    controller1.detach()
    await transport.waitForClose(of: 2)
    precondition(!transport.rpcCalls.contains(where: { $0.method == "terminal.close" }), "hiding the drawer must not close the user's running shell")

    // Reopen the drawer with a new controller sharing selectionStore: same separate ID is reused and reverified.
    let controller2 = TerminalSessionController(selectionStore: selectionStore)
    controller2.attach(
        environmentId: "env-1",
        threadId: "thread-reuse",
        cwd: "/repo/.worktrees/feat/",
        worktreePath: "/repo/.worktrees/feat/",
        resume: true,
        transport: transport
    )
    await waitForStream(transport, id: 3)
    let reopenedStream = transport.opened(id: 3)!
    precondition((reopenedStream.payload()["terminalId"] as? String) == separateId, "reopening drawer must reuse separate terminal ID \(separateId!), got: \(String(describing: reopenedStream.payload()["terminalId"]))")
    precondition((reopenedStream.payload()["resume"] as? Bool) == true)
    precondition(controller2.terminalId == separateId)
    precondition(!controller2.canWrite && controller2.checkoutVerification == .pending && controller2.verifiedPid == nil, "reattached terminal must reverify before enabling input")

    reopenedStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-reuse","terminalId":"\#(separateId!)","cwd":"/repo/.worktrees/feat","worktreePath":"/repo/.worktrees/feat","status":"running","pid":222,"history":"feat$ sleep 600\n"}}"#)
    await drainMain()
    precondition(controller2.canWrite && controller2.verifiedPid == 222)

    // Different checkout, thread, or environment must not inherit this separate ID.
    let otherCheckout = TerminalSessionController(selectionStore: selectionStore)
    otherCheckout.attach(environmentId: "env-1", threadId: "thread-reuse", cwd: "/repo/other", transport: transport)
    await waitForStream(transport, id: 4)
    precondition((transport.opened(id: 4)!.payload()["terminalId"] as? String) == "term-1")

    let otherThread = TerminalSessionController(selectionStore: selectionStore)
    otherThread.attach(environmentId: "env-1", threadId: "thread-other", cwd: "/repo/.worktrees/feat", worktreePath: "/repo/.worktrees/feat", transport: transport)
    await waitForStream(transport, id: 5)
    precondition((transport.opened(id: 5)!.payload()["terminalId"] as? String) == "term-1")

    let otherEnv = TerminalSessionController(selectionStore: selectionStore)
    otherEnv.attach(environmentId: "env-2", threadId: "thread-reuse", cwd: "/repo/.worktrees/feat", worktreePath: "/repo/.worktrees/feat", transport: transport)
    await waitForStream(transport, id: 6)
    precondition((transport.opened(id: 6)!.payload()["terminalId"] as? String) == "term-1")

    controller2.detach()
    otherCheckout.detach()
    otherThread.detach()
    otherEnv.detach()
    await transport.waitForClose(of: 3)
    await transport.waitForClose(of: 4)
    await transport.waitForClose(of: 5)
    await transport.waitForClose(of: 6)
}

await checkSnapshotHistoryAndStatus()
await checkCloseBeforeOpenReturnsCancelsLateStream()
await checkSwitchThreadRejectsStaleCallbacksAndClosesLateId()
await checkDelayedSnapshotKeepsInputDisabledUntilVerified()
await checkMismatchedSnapshotDisablesInputAndOpensSeparateTerminal()
await checkProcessReplacementBeforeDispatchBlocksWriteCtrlCAndClear()
await checkProcessReplacementInTransitRejectsWriteAndShowsError()
await checkSeparateTerminalReusedAcrossDetachAndReattach()
print("Terminal session snapshot, PID binding, checkout verification, separate shell reuse, and cancellation tests passed.")
