import Foundation

private final class Gate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let resume = DispatchSemaphore(value: 0)
    func waitUntilStarted() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); resume.wait() }
    func finish() { resume.signal() }
}

private final class FakeTerminalTransport: TerminalStreamTransport, @unchecked Sendable {
    struct OpenedStream {
        let id: UInt64
        let payloadJson: String
        let onEvent: @Sendable (String) -> Void
        let onClosed: @Sendable (String?) -> Void
    }

    private let lock = NSLock()
    private var nextId: UInt64 = 1
    private var blockedGatesByThread: [String: Gate] = [:]
    private var openedStreams: [UInt64: OpenedStream] = [:]
    private var closedStreamIds: [UInt64] = []
    private var closeWaiters: [UInt64: AsyncStream<Void>.Continuation] = [:]

    func blockOpen(forThread threadId: String) -> Gate {
        let gate = Gate()
        lock.withLock { blockedGatesByThread[threadId] = gate }
        return gate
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
    let controller = TerminalSessionController()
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
    precondition(controller.checkoutVerification == .pending)
    precondition(controller.displayedCheckoutPath == "Verifying checkout…")

    // Initial attach emits only a "snapshot" event with no subsequent "output" events.
    stream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-quiet","terminalId":"term-1","cwd":"/repo/.worktrees/quiet","worktreePath":"/repo/.worktrees/quiet","status":"running","pid":123,"history":"\u001b[32mready>\u001b[0m \r\n","exitCode":null,"exitSignal":null,"label":"zsh","updatedAt":"2026-12-17T00:00:00Z"}}"#)
    await drainMain()
    precondition(controller.outputBuffer == "ready> \n", "expected decoded snapshot history, got: \(controller.outputBuffer)")
    precondition(controller.isRunning == true)
    precondition(controller.canWrite == true)
    precondition(controller.checkoutVerification == .verified(actualPath: "/repo/.worktrees/quiet"))
    precondition(controller.displayedCheckoutPath == "/repo/.worktrees/quiet")
    precondition(controller.statusText == "Running", "expected Running status, got: \(controller.statusText)")

    // Also verify exited and error snapshots disable writes.
    stream.onEvent(#"{"type":"snapshot","snapshot":{"cwd":"/repo/.worktrees/quiet","worktreePath":"/repo/.worktrees/quiet","status":"exited","history":"done\n","exitCode":2}}"#)
    await drainMain()
    precondition(controller.outputBuffer == "done\n")
    precondition(controller.isRunning == false)
    precondition(controller.canWrite == false)
    precondition(controller.statusText == "Exited (2)")

    stream.onEvent(#"{"type":"snapshot","snapshot":{"cwd":"/repo/.worktrees/quiet","worktreePath":"/repo/.worktrees/quiet","status":"error","history":"","error":"spawn failed"}}"#)
    await drainMain()
    precondition(controller.isRunning == false)
    precondition(controller.canWrite == false)
    precondition(controller.statusText == "spawn failed")

    controller.detach()
    await transport.waitForClose(of: 1)
    precondition(transport.closedIds == [1])
}

@MainActor private func checkCloseBeforeOpenReturnsCancelsLateStream() async {
    let transport = FakeTerminalTransport()
    let slowGate = transport.blockOpen(forThread: "thread-slow-close")
    let controller = TerminalSessionController()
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
    let controller = TerminalSessionController()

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
    streamB.onEvent(#"{"type":"snapshot","snapshot":{"cwd":"/repo/.worktrees/b","worktreePath":"/repo/.worktrees/b","status":"running","history":"from-B\n"}}"#)
    await drainMain()
    precondition(controller.outputBuffer == "from-B\n")
    precondition(controller.isRunning && controller.canWrite && controller.statusText == "Running")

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
    precondition(controller.isRunning && controller.statusText == "Running")

    controller.detach()
    await transport.waitForClose(of: 1)
    precondition(transport.closedIds == [2, 1])
}

@MainActor private func checkDelayedSnapshotKeepsInputDisabledUntilVerified() async {
    let transport = FakeTerminalTransport()
    let controller = TerminalSessionController()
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
    stream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-delayed","terminalId":"term-1","cwd":"/repo/.worktrees/wt","worktreePath":"/repo/.worktrees/wt","status":"running","history":"verified\n"}}"#)
    await drainMain()
    precondition(controller.checkoutVerification == .verified(actualPath: "/repo/.worktrees/wt"))
    precondition(controller.canWrite, "matching snapshot should enable input")
    precondition(controller.displayedCheckoutPath == "/repo/.worktrees/wt")
    precondition(controller.checkoutWarning == nil)

    controller.detach()
    await transport.waitForClose(of: 1)
}

@MainActor private func checkMismatchedSnapshotDisablesInputAndOpensSeparateTerminal() async {
    let transport = FakeTerminalTransport()
    let controller = TerminalSessionController()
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
    reusedStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-wt","terminalId":"term-1","cwd":"/repo/main","worktreePath":null,"status":"running","history":"main$\n"}}"#)
    await drainMain()
    precondition(!controller.canWrite, "mismatched cwd must keep input disabled")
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
    reusedStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-wt","terminalId":"term-1","cwd":"/repo/.worktrees/feat","worktreePath":"/repo/.worktrees/other","status":"running","history":"other$\n"}}"#)
    await drainMain()
    precondition(!controller.canWrite)
    precondition(controller.checkoutVerification == .mismatched(requestedPath: "/repo/.worktrees/feat", actualPath: "/repo/.worktrees/other"))

    // Snapshot omitting both cwd and worktreePath cannot verify checkout and keeps input disabled.
    reusedStream.onEvent(#"{"type":"snapshot","snapshot":{"status":"running","history":"unknown$\n"}}"#)
    await drainMain()
    precondition(!controller.canWrite)
    precondition(controller.checkoutVerification == .unverified(requestedPath: "/repo/.worktrees/feat"))

    // Offering a separate terminal attaches with a new terminalId, resume=false, and requested checkout.
    let freshId = controller.openSeparateTerminal()
    precondition(freshId != nil && freshId != "term-1")
    precondition(!controller.canWrite, "new terminal must stay disabled until its own snapshot arrives")
    await transport.waitForClose(of: 1)
    await waitForStream(transport, id: 2)
    let freshStream = transport.opened(id: 2)!
    let freshPayload = (try? JSONSerialization.jsonObject(with: Data(freshStream.payloadJson.utf8)) as? [String: Any]) ?? [:]
    precondition((freshPayload["terminalId"] as? String) == freshId)
    precondition((freshPayload["cwd"] as? String) == "/repo/.worktrees/feat")
    precondition((freshPayload["worktreePath"] as? String) == "/repo/.worktrees/feat")
    precondition((freshPayload["resume"] as? Bool) == false)

    freshStream.onEvent(#"{"type":"snapshot","snapshot":{"threadId":"thread-wt","terminalId":"\#(freshId!)","cwd":"/repo/.worktrees/feat","worktreePath":"/repo/.worktrees/feat","status":"running","history":"feat$\n"}}"#)
    await drainMain()
    precondition(controller.canWrite)
    precondition(!controller.isCheckoutMismatched)
    precondition(controller.displayedCheckoutPath == "/repo/.worktrees/feat")
    precondition(controller.checkoutWarning == nil)

    controller.detach()
    await transport.waitForClose(of: 2)
}

await checkSnapshotHistoryAndStatus()
await checkCloseBeforeOpenReturnsCancelsLateStream()
await checkSwitchThreadRejectsStaleCallbacksAndClosesLateId()
await checkDelayedSnapshotKeepsInputDisabledUntilVerified()
await checkMismatchedSnapshotDisablesInputAndOpensSeparateTerminal()
print("Terminal session snapshot, checkout verification, and late-subscription cancellation tests passed.")
