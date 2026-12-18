import Foundation
import Observation

/// Abstraction over `T3ClientCore`'s synchronous stream reservation + async open/close lifecycle.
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

    private var activeToken: UUID?
    private var activeTransport: (any ManagedStreamTransport)?
    private var lastConfig: (environmentId: String, method: String, payloadJson: String)?
    private var wasLive = false
    private var onEventHandler: (@MainActor (String) -> Void)?

    func start(
        transport: any ManagedStreamTransport,
        environmentId: String?,
        method: String,
        payloadJson: String = "{}",
        onEvent: @escaping @MainActor (String) -> Void
    ) {
        stop()
        onEventHandler = onEvent
        guard let env = environmentId else {
            isLoading = false
            lastConfig = nil
            return
        }
        lastConfig = (env, method, payloadJson)
        activeTransport = transport
        isLoading = true
        errorMsg = nil

        let reservedId: UInt64
        do {
            reservedId = try transport.reserveStreamId()
        } catch {
            isLoading = false
            errorMsg = error.localizedDescription
            return
        }

        let token = UUID()
        activeToken = token
        activeStreamId = reservedId

        Task.detached(priority: .userInitiated) { [weak self] in
            let weakSelf = self
            do {
                try transport.openStreamWithId(
                    streamId: reservedId,
                    environmentId: env,
                    method: method,
                    payloadJson: payloadJson,
                    onEvent: { [weak weakSelf] json in
                        Task { @MainActor in
                            guard let controller = weakSelf, controller.activeToken == token else { return }
                            controller.isLoading = false
                            controller.errorMsg = nil
                            controller.onEventHandler?(json)
                        }
                    },
                    onClosed: { [weak weakSelf] reason in
                        Task { @MainActor in
                            guard let controller = weakSelf, controller.activeToken == token else { return }
                            controller.isLoading = false
                            if controller.activeStreamId == reservedId {
                                controller.activeStreamId = nil
                            }
                            if let reason {
                                controller.errorMsg = reason
                            }
                        }
                    }
                )
            } catch {
                await MainActor.run {
                    guard let controller = weakSelf, controller.activeToken == token else { return }
                    controller.isLoading = false
                    if controller.activeStreamId == reservedId {
                        controller.activeStreamId = nil
                    }
                    controller.errorMsg = error.localizedDescription
                }
            }
        }
    }

    func stop() {
        activeToken = nil
        if let id = activeStreamId, let transport = activeTransport {
            activeStreamId = nil
            transport.closeStream(streamId: id)
        }
        isLoading = false
    }

    func handleConnectionStateChanged(isLive: Bool) {
        let becameLive = isLive && !wasLive
        wasLive = isLive
        if !isLive {
            stop()
            return
        }
        if becameLive, let transport = activeTransport, let cfg = lastConfig, let handler = onEventHandler, activeStreamId == nil {
            start(
                transport: transport,
                environmentId: cfg.environmentId,
                method: cfg.method,
                payloadJson: cfg.payloadJson,
                onEvent: handler
            )
        }
    }
}
