import Foundation

private final class OpenGate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let release = DispatchSemaphore(value: 0)
    func waitUntilEntered() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); release.wait() }
    func finish() { release.signal() }
}

private final class FakeStreamTransport: ManagedStreamTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var nextId: UInt64 = 100
    private var pendingGate: OpenGate?

    private(set) var reservedIds: [UInt64] = []
    private(set) var openedIds: [UInt64] = []
    private(set) var closedIds: [UInt64] = []
    private var callbacks: [UInt64: (@Sendable (String) -> Void, @Sendable (String?) -> Void)] = [:]
    private let openedStream = AsyncStream<UInt64>.makeStream()

    func waitUntilOpened(_ id: UInt64) async {
        let alreadyOpened = lock.withLock { openedIds.contains(id) }
        if alreadyOpened { return }
        for await openedId in openedStream.stream {
            if openedId == id { return }
        }
    }

    func blockNextOpen() -> OpenGate {
        let gate = OpenGate()
        lock.withLock { pendingGate = gate }
        return gate
    }

    func reserveStreamId() throws -> UInt64 {
        lock.withLock {
            let id = nextId
            nextId += 1
            reservedIds.append(id)
            return id
        }
    }

    func openStreamWithId(
        streamId: UInt64,
        environmentId: String,
        method: String,
        payloadJson: String,
        onEvent: @escaping @Sendable (String) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) throws {
        let gate: OpenGate? = lock.withLock {
            let g = pendingGate
            pendingGate = nil
            return g
        }
        gate?.hold()
        lock.withLock {
            openedIds.append(streamId)
            callbacks[streamId] = (onEvent, onClosed)
        }
        openedStream.continuation.yield(streamId)
    }

    func closeStream(streamId: UInt64) {
        lock.withLock {
            closedIds.append(streamId)
        }
    }

    func emit(_ id: UInt64, json: String) {
        let cb = lock.withLock { callbacks[id]?.0 }
        cb?(json)
    }

    func close(_ id: UInt64, reason: String?) {
        let cb = lock.withLock { callbacks[id]?.1 }
        cb?(reason)
    }
}

@MainActor
private func runTests() async {
    // 1. Synchronous stream ID reservation & in-flight cancellation on stop()
    do {
        let transport = FakeStreamTransport()
        let controller = ManagedStreamController()
        let gate = transport.blockNextOpen()
        var received: [String] = []

        controller.start(
            transport: transport,
            environmentId: "env-1",
            method: "workflows.subscribe"
        ) { json in
            received.append(json)
        }

        // Stream ID must be reserved synchronously before openStreamWithId finishes.
        precondition(controller.activeStreamId == 100, "expected synchronous stream ID 100")
        precondition(transport.reservedIds == [100])

        // Wait until openStreamWithId is actually in flight, then stop() before it returns.
        await gate.waitUntilEntered()
        controller.stop()
        precondition(controller.activeStreamId == nil)
        precondition(transport.closedIds == [100], "stop() must close reserved stream ID immediately")

        // Unblock the in-flight open; late events for stream 100 must be ignored.
        gate.finish()
        try? await Task.sleep(nanoseconds: 50_000_000)
        transport.emit(100, json: "{\"runs\":[]}")
        try? await Task.sleep(nanoseconds: 50_000_000)
        precondition(received.isEmpty, "stale events from cancelled stream must be ignored")
    }

    // 2. Re-attaches cleanly after disconnect -> live reconnect
    do {
        let transport = FakeStreamTransport()
        let controller = ManagedStreamController()
        var received: [String] = []

        controller.start(
            transport: transport,
            environmentId: "env-1",
            method: "scheduledTasks.subscribe"
        ) { json in
            received.append(json)
        }
        controller.handleConnectionStateChanged(isLive: true)
        try? await Task.sleep(nanoseconds: 50_000_000)
        precondition(controller.activeStreamId == 100)

        // Disconnect closes active stream
        controller.handleConnectionStateChanged(isLive: false)
        precondition(controller.activeStreamId == nil)
        precondition(transport.closedIds == [100])

        // Reconnect re-attaches with a fresh reserved stream ID
        controller.handleConnectionStateChanged(isLive: true)
        try? await Task.sleep(nanoseconds: 50_000_000)
        precondition(controller.activeStreamId == 101, "expected fresh stream ID 101 after reconnect")
        transport.emit(101, json: "{\"tasks\":[]}")
        try? await Task.sleep(nanoseconds: 50_000_000)
        precondition(received == ["{\"tasks\":[]}"])
    }

    // 3. Closing a stream without a reason before the first snapshot sets a fallback error so UI can retry.
    do {
        let transport = FakeStreamTransport()
        let controller = ManagedStreamController()
        let closedSignal = AsyncStream<Void>.makeStream()
        controller.start(
            transport: transport,
            environmentId: "env-1",
            method: "provider.auth.subscribe",
            onClosed: { _ in closedSignal.continuation.yield(()) }
        ) { _ in }
        precondition(controller.activeStreamId == 100)
        await transport.waitUntilOpened(100)
        transport.close(100, reason: nil)
        for await _ in closedSignal.stream { break }
        precondition(controller.activeStreamId == nil)
        precondition(!controller.isLiveReady)
        precondition(controller.errorMsg == "Stream closed before receiving initial status.", "expected default error on pre-snapshot reasonless close, got \(controller.errorMsg ?? "nil")")
    }

    // 4. Unexpected stream close AFTER the initial snapshot invalidates live readiness,
    //    surfaces the disconnect error (reason or fallback), and recovers cleanly on retry.
    do {
        let transport = FakeStreamTransport()
        let controller = ManagedStreamController()
        let eventSignal = AsyncStream<String>.makeStream()
        let closedSignal = AsyncStream<String?>.makeStream()
        var received: [String] = []

        controller.start(
            transport: transport,
            environmentId: "env-1",
            method: "provider.auth.subscribe",
            onClosed: { reason in closedSignal.continuation.yield(reason) }
        ) { json in
            received.append(json)
            eventSignal.continuation.yield(json)
        }
        precondition(controller.activeStreamId == 100)
        precondition(!controller.isLiveReady, "stream must not be live-ready before first snapshot")
        await transport.waitUntilOpened(100)

        transport.emit(100, json: "{\"phase\":\"idle\",\"methods\":[\"chatgpt\"]}")
        for await _ in eventSignal.stream { break }
        precondition(controller.isLiveReady, "stream should become live-ready once initial snapshot arrives")
        precondition(controller.errorMsg == nil)

        // Close without reason after receiving a snapshot -> must invalidate readiness and expose fallback error.
        transport.close(100, reason: nil)
        for await _ in closedSignal.stream { break }
        precondition(controller.activeStreamId == nil)
        precondition(!controller.isLiveReady, "post-snapshot close must clear live readiness")
        precondition(controller.errorMsg == "Subscription closed unexpectedly.", "expected fallback disconnect error, got \(controller.errorMsg ?? "nil")")

        // Retry opens a fresh stream: error clears immediately, readiness stays false until fresh snapshot arrives.
        let retryEventSignal = AsyncStream<String>.makeStream()
        let retryClosedSignal = AsyncStream<String?>.makeStream()
        controller.start(
            transport: transport,
            environmentId: "env-1",
            method: "provider.auth.subscribe",
            onClosed: { reason in retryClosedSignal.continuation.yield(reason) }
        ) { json in
            received.append(json)
            retryEventSignal.continuation.yield(json)
        }
        precondition(controller.activeStreamId == 101)
        precondition(controller.errorMsg == nil)
        precondition(!controller.isLiveReady, "retried stream must wait for a fresh snapshot before becoming ready")
        await transport.waitUntilOpened(101)

        transport.emit(101, json: "{\"phase\":\"idle\",\"methods\":[\"chatgpt\",\"chatgpt-change-account\"]}")
        for await _ in retryEventSignal.stream { break }
        precondition(controller.isLiveReady, "fresh snapshot after retry must restore live readiness")
        precondition(controller.errorMsg == nil)
        precondition(received.count == 2)

        // Post-snapshot close WITH an explicit server reason surfaces that exact reason.
        transport.close(101, reason: "Provider instance removed")
        for await _ in retryClosedSignal.stream { break }
        precondition(!controller.isLiveReady)
        precondition(controller.errorMsg == "Provider instance removed", "expected explicit server close reason, got \(controller.errorMsg ?? "nil")")
    }

    // 5. Finite action streams (reconnectOnLive: false) closing cleanly after emitting events must not set an error.
    do {
        let transport = FakeStreamTransport()
        let controller = ManagedStreamController()
        let eventSignal = AsyncStream<Void>.makeStream()
        let closedSignal = AsyncStream<Void>.makeStream()
        controller.start(
            transport: transport,
            environmentId: "env-1",
            method: "git.runStackedAction",
            reconnectOnLive: false,
            onClosed: { _ in closedSignal.continuation.yield(()) }
        ) { _ in
            eventSignal.continuation.yield(())
        }
        await transport.waitUntilOpened(100)
        transport.emit(100, json: "{\"phase\":\"done\"}")
        for await _ in eventSignal.stream { break }
        transport.close(100, reason: nil)
        for await _ in closedSignal.stream { break }
        precondition(controller.activeStreamId == nil)
        precondition(controller.errorMsg == nil, "clean completion of finite action stream should not set errorMsg, got \(controller.errorMsg ?? "nil")")
    }

    print("ManagedStream tests passed.")
}

await runTests()
