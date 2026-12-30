import Foundation
import Observation

/// Abstraction over `ZxczClientCore`'s synchronous stream reservation + async open/close lifecycle.
protocol ManagedStreamTransport: Sendable {
    func reserveStreamId() throws -> UInt64
    func openStreamWithId(
        streamId: UInt64,
        environmentId: String,
        method: String,
        payloadJson: String,
        onEvent: @escaping @Sendable (String) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) throws
    func closeStream(streamId: UInt64)
}

/// Race-free lifecycle controller for WS stream subscriptions (`workflows.subscribe`, `scheduledTasks.subscribe`, etc.):
/// - Reserves the stream ID synchronously before spawning the async open call.
/// - Cancels and ignores stale callbacks on `stop()`, target/connection change, or disappear.
/// - Re-attaches automatically when `handleConnectionStateChanged(isLive:)` transitions back to live.
@Observable
@MainActor
final class ManagedStreamController {
    private(set) var isLoading = false
    private(set) var errorMsg: String?
    private(set) var activeStreamId: UInt64?
    private(set) var didReceiveEvent = false

    /// True only while an active subscription has received at least one live snapshot and has not closed/errored.
    var isLiveReady: Bool {
        activeStreamId != nil && didReceiveEvent && errorMsg == nil
    }

    private var activeToken: UUID?
    private var activeTransport: (any ManagedStreamTransport)?
    private var lastConfig: (environmentId: String, method: String, payloadJson: String)?
    private var reconnectOnLive = true
    private var wasLive = false
    private var onEventHandler: (@MainActor (String) -> Void)?
    private var onClosedHandler: (@MainActor (String?) -> Void)?

    func start(
        transport: any ManagedStreamTransport,
        environmentId: String?,
        method: String,
        payloadJson: String = "{}",
        reconnectOnLive: Bool = true,
        onClosed: (@MainActor (String?) -> Void)? = nil,
        onEvent: @escaping @MainActor (String) -> Void
    ) {
        suspendActiveStream()
        self.reconnectOnLive = reconnectOnLive
        onEventHandler = onEvent
        onClosedHandler = onClosed
        guard let env = environmentId else {
            isLoading = false
            lastConfig = nil
            onClosed?(nil)
            return
        }
        lastConfig = (env, method, payloadJson)
        activeTransport = transport
        isLoading = true
        errorMsg = nil
        didReceiveEvent = false

        let reservedId: UInt64
        do {
            reservedId = try transport.reserveStreamId()
        } catch {
            isLoading = false
            errorMsg = error.localizedDescription
            onClosed?(error.localizedDescription)
            return
        }

        let token = UUID()
        activeToken = token
        activeStreamId = reservedId

        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try transport.openStreamWithId(
                    streamId: reservedId,
                    environmentId: env,
                    method: method,
                    payloadJson: payloadJson,
                    onEvent: { [weak self] json in
                        Task { @MainActor in
                            guard let controller = self, controller.activeToken == token else { return }
                            controller.isLoading = false
                            controller.errorMsg = nil
                            controller.didReceiveEvent = true
                            controller.onEventHandler?(json)
                        }
                    },
                    onClosed: { [weak self] reason in
                        Task { @MainActor in
                            guard let controller = self, controller.activeToken == token else { return }
                            let receivedEventBeforeClose = controller.didReceiveEvent
                            controller.isLoading = false
                            controller.didReceiveEvent = false
                            if controller.activeStreamId == reservedId {
                                controller.activeStreamId = nil
                            }
                            let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
                            if let trimmedReason, !trimmedReason.isEmpty {
                                controller.errorMsg = trimmedReason
                            } else if !receivedEventBeforeClose {
                                controller.errorMsg = "Stream closed before receiving initial status."
                            } else if controller.reconnectOnLive {
                                controller.errorMsg = "Subscription closed unexpectedly."
                            }
                            let closedHandler = controller.onClosedHandler
                            if !controller.reconnectOnLive {
                                controller.lastConfig = nil
                                controller.onEventHandler = nil
                                controller.onClosedHandler = nil
                            }
                            closedHandler?(reason)
                        }
                    }
                )
            } catch {
                await MainActor.run { [weak self] in
                    guard let controller = self, controller.activeToken == token else { return }
                    controller.isLoading = false
                    controller.didReceiveEvent = false
                    if controller.activeStreamId == reservedId {
                        controller.activeStreamId = nil
                    }
                    controller.errorMsg = error.localizedDescription
                    let closedHandler = controller.onClosedHandler
                    if !controller.reconnectOnLive {
                        controller.lastConfig = nil
                        controller.onEventHandler = nil
                        controller.onClosedHandler = nil
                    }
                    closedHandler?(error.localizedDescription)
                }
            }
        }
    }

    private func suspendActiveStream() {
        activeToken = nil
        didReceiveEvent = false
        if let id = activeStreamId, let transport = activeTransport {
            activeStreamId = nil
            transport.closeStream(streamId: id)
        }
        isLoading = false
    }

    func stop() {
        suspendActiveStream()
        errorMsg = nil
        lastConfig = nil
        onEventHandler = nil
        onClosedHandler = nil
        reconnectOnLive = true
    }

    func handleConnectionStateChanged(isLive: Bool) {
        let becameLive = isLive && !wasLive
        wasLive = isLive
        if !isLive {
            suspendActiveStream()
            return
        }
        if becameLive, reconnectOnLive, let transport = activeTransport, let cfg = lastConfig,
           let handler = onEventHandler, activeStreamId == nil {
            start(
                transport: transport,
                environmentId: cfg.environmentId,
                method: cfg.method,
                payloadJson: cfg.payloadJson,
                reconnectOnLive: reconnectOnLive,
                onClosed: onClosedHandler,
                onEvent: handler
            )
        }
    }
}
