import AppKit
import Foundation
import Network

/// Watches macOS system wake (`NSWorkspace.didWakeNotification`) and network interface /
/// route transitions (`NWPathMonitor`, including Wi-Fi switches and TUN/VPN restarts) so
/// dead half-open WebSocket connections are proactively torn down and reconnected before
/// the user hits `Broken pipe (os error 32)` on their next action.
@MainActor
final class NetworkWakeMonitor {
    static let shared = NetworkWakeMonitor()

    private var wakeObserver: NSObjectProtocol?
    private var pathMonitor: NWPathMonitor?
    private let monitorQueue = DispatchQueue(label: "com.zxcz.code.network-wake-monitor", qos: .utility)
    private var pendingReconnectTask: Task<Void, Never>?
    private var onShouldReconnect: (@MainActor () -> Void)?
    private var isStarted = false

    private struct PathSnapshot: Equatable {
        let status: NWPath.Status
        let interfaceSignature: String
    }

    private var lastPathSnapshot: PathSnapshot?

    private init() {}

    func start(onShouldReconnect: @escaping @MainActor () -> Void) {
        self.onShouldReconnect = onShouldReconnect
        guard !isStarted else { return }
        isStarted = true

        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                // Give Wi-Fi / TUN interfaces ~800ms to settle after wake before redialing.
                self?.scheduleReconnect(delayNanoseconds: 800_000_000)
            }
        }

        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let ifaceNames = path.availableInterfaces
                .map { "\($0.name):\($0.type)" }
                .sorted()
                .joined(separator: ",")
            let snapshot = PathSnapshot(status: path.status, interfaceSignature: ifaceNames)
            Task { @MainActor [weak self] in
                self?.handlePathUpdate(snapshot)
            }
        }
        monitor.start(queue: monitorQueue)
        pathMonitor = monitor
    }

    private func handlePathUpdate(_ next: PathSnapshot) {
        guard let previous = lastPathSnapshot else {
            // Baseline snapshot on app launch — do not trigger a spurious reconnect.
            lastPathSnapshot = next
            return
        }
        guard previous != next else { return }
        lastPathSnapshot = next

        guard next.status == .satisfied else { return }
        // Trigger reconnect when connectivity returns or active interfaces (Wi-Fi/VPN/TUN) changed.
        if previous.status != .satisfied || previous.interfaceSignature != next.interfaceSignature {
            scheduleReconnect(delayNanoseconds: 1_000_000_000)
        }
    }

    private func scheduleReconnect(delayNanoseconds: UInt64) {
        pendingReconnectTask?.cancel()
        pendingReconnectTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delayNanoseconds)
            guard !Task.isCancelled else { return }
            self?.onShouldReconnect?()
        }
    }
}
