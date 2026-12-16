import Foundation
import Observation

enum ArchiveWork: Equatable {
    case idle, loading, restoring(String)
}

@MainActor @Observable
final class ThreadArchiveBrowser<Row: Identifiable>: Identifiable where Row.ID == String {
    let id = UUID()
    let serverLabel: String
    private(set) var rows: [Row]?
    private(set) var work: ArchiveWork = .idle
    private(set) var error: String?
    private var closed = false
    private let fetch: () async throws -> [Row]
    private let unarchive: (String) async throws -> Void

    init(serverLabel: String, fetch: @escaping () async throws -> [Row],
         unarchive: @escaping (String) async throws -> Void) {
        self.serverLabel = serverLabel
        self.fetch = fetch
        self.unarchive = unarchive
    }

    func close() {
        closed = true
        rows = nil
        error = nil
        work = .idle
    }

    func refresh() async { await load(afterRestore: false) }

    private func load(afterRestore: Bool) async {
        guard !closed, work == .idle else { return }
        work = .loading
        error = nil
        rows = nil
        do {
            let fresh = try await fetch()
            guard !closed else { return }
            rows = fresh
        } catch {
            guard !closed else { return }
            self.error = afterRestore
                ? "Thread restored. Couldn’t refresh the archive: \(error.localizedDescription)"
                : error.localizedDescription
        }
        work = .idle
    }

    func restore(_ id: String) async {
        guard !closed, work == .idle, rows?.contains(where: { $0.id == id }) == true else { return }
        work = .restoring(id)
        error = nil
        do {
            try await unarchive(id)
            guard !closed else { return }
            work = .idle
            // Restoring a parent can restore its archived side chats in the same server command.
            await load(afterRestore: true)
        } catch {
            guard !closed else { return }
            self.error = error.localizedDescription
            work = .idle
        }
    }
}
