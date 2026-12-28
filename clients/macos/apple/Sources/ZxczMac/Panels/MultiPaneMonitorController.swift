import Foundation
import Observation

private final class MonitorThreadCallbackBridge: MonitorThreadCallback, @unchecked Sendable {
    let onSnapshotHandler: @Sendable (FfiThreadDetailViewModel) -> Void
    let onClosedHandler: @Sendable (String?) -> Void

    init(
        onSnapshot: @escaping @Sendable (FfiThreadDetailViewModel) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) {
        self.onSnapshotHandler = onSnapshot
        self.onClosedHandler = onClosed
    }

    func onSnapshot(detail: FfiThreadDetailViewModel) {
        onSnapshotHandler(detail)
    }

    func onClosed(reason: String?) {
        onClosedHandler(reason)
    }
}

/// Manages live `orchestration.subscribeThread` streams for all currently visible Multi-Pane Monitor slots.
@Observable
@MainActor
final class MultiPaneMonitorController {
    private(set) var detailsByThreadId: [String: FfiThreadDetailViewModel] = [:]
    private(set) var loadingThreadIds: Set<String> = []
    private(set) var streamErrorsByThreadId: [String: String] = [:]
    private(set) var familiesByThreadId: [String: [FfiThreadFamilyMember]] = [:]

    private struct ActiveSlotStream {
        let streamId: UInt64
        let token: UUID
    }

    private var activeStreams: [String: ActiveSlotStream] = [:]
    private var boundEnvironmentId: String?
    private var boundGeneration: UUID?
    private var lastCore: ZxczClientCore?

    func syncSubscriptions(visibleThreadIds: [String], store: ClientStore) {
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let isLive = store.isLiveConnection
        let core = store.core
        lastCore = core

        if boundEnvironmentId != env || boundGeneration != generation {
            stopAll(core: core)
            detailsByThreadId.removeAll()
            streamErrorsByThreadId.removeAll()
            familiesByThreadId.removeAll()
            boundEnvironmentId = env
            boundGeneration = generation
        }

        guard isLive, let env else {
            stopAll(core: core)
            return
        }

        let desired = Set(visibleThreadIds.filter { !$0.isEmpty })

        // Close streams for threads no longer visible in the grid.
        for (tid, slot) in activeStreams where !desired.contains(tid) {
            core.closeStream(streamId: slot.streamId)
            activeStreams.removeValue(forKey: tid)
            loadingThreadIds.remove(tid)
        }

        // Open streams for newly visible threads.
        for tid in desired where activeStreams[tid] == nil {
            startStream(threadId: tid, environmentId: env, generation: generation, core: core)
        }
    }

    func retryStream(threadId: String, store: ClientStore) {
        guard store.isLiveConnection, let env = store.activeProfile?.environmentId else { return }
        let core = store.core
        lastCore = core
        if let existing = activeStreams.removeValue(forKey: threadId) {
            core.closeStream(streamId: existing.streamId)
        }
        streamErrorsByThreadId.removeValue(forKey: threadId)
        startStream(threadId: threadId, environmentId: env, generation: store.connectionGeneration, core: core)
    }

    func stopAll(core explicitCore: ZxczClientCore? = nil) {
        let core = explicitCore ?? lastCore
        for (_, slot) in activeStreams {
            core?.closeStream(streamId: slot.streamId)
        }
        activeStreams.removeAll()
        loadingThreadIds.removeAll()
    }

    func loadFamily(for threadId: String, store: ClientStore) async throws -> [FfiThreadFamilyMember] {
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let members = try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
            try core.getThreadFamily(environmentId: activeEnv, threadId: threadId)
        }
        if boundEnvironmentId == env && boundGeneration == generation {
            familiesByThreadId[threadId] = members
        }
        return members
    }

    private func startStream(
        threadId: String,
        environmentId: String,
        generation: UUID,
        core: ZxczClientCore
    ) {
        let reservedId: UInt64
        do {
            reservedId = try core.reserveStreamId()
        } catch {
            streamErrorsByThreadId[threadId] = error.localizedDescription
            return
        }

        let token = UUID()
        activeStreams[threadId] = ActiveSlotStream(streamId: reservedId, token: token)
        if detailsByThreadId[threadId] == nil {
            loadingThreadIds.insert(threadId)
        }
        streamErrorsByThreadId.removeValue(forKey: threadId)

        let bridge = MonitorThreadCallbackBridge(
            onSnapshot: { [weak self] detail in
                Task { @MainActor in
                    guard let self,
                          self.boundEnvironmentId == environmentId,
                          self.boundGeneration == generation,
                          self.activeStreams[threadId]?.token == token else { return }
                    self.detailsByThreadId[threadId] = detail
                    self.loadingThreadIds.remove(threadId)
                    self.streamErrorsByThreadId.removeValue(forKey: threadId)
                }
            },
            onClosed: { [weak self] reason in
                Task { @MainActor in
                    guard let self,
                          self.boundEnvironmentId == environmentId,
                          self.boundGeneration == generation,
                          self.activeStreams[threadId]?.token == token else { return }
                    self.activeStreams.removeValue(forKey: threadId)
                    self.loadingThreadIds.remove(threadId)
                    if let reason, !reason.isEmpty {
                        self.streamErrorsByThreadId[threadId] = reason
                    }
                }
            }
        )

        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try core.subscribeMonitorThreadWithId(
                    streamId: reservedId,
                    environmentId: environmentId,
                    threadId: threadId,
                    maxRows: 40,
                    callback: bridge
                )
            } catch {
                await MainActor.run { [weak self] in
                    guard let self,
                          self.boundEnvironmentId == environmentId,
                          self.boundGeneration == generation,
                          self.activeStreams[threadId]?.token == token else { return }
                    self.activeStreams.removeValue(forKey: threadId)
                    self.loadingThreadIds.remove(threadId)
                    self.streamErrorsByThreadId[threadId] = error.localizedDescription
                }
            }
        }
    }
}
