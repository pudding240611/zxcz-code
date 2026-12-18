import Foundation
import Observation

/// Byte-exact UTF-8 key matching Rust `String` equality and hashing so Swift Unicode canonical
/// equivalence cannot merge distinct item IDs (for example U+00E9 vs U+0065 U+0301).
struct ExactItemID: Hashable, Sendable {
    let utf8: [UInt8]
    init(_ string: String) { self.utf8 = Array(string.utf8) }
}

protocol TranscriptRowPatchable {
    var position: UInt64 { get set }
    var itemId: String { get }
    var text: String? { get set }
    var detail: String? { get set }
    var status: String? { get set }
    var streaming: Bool { get set }
    var updatedAt: String? { get set }
    mutating func didApplyTextAppend()
}

extension TranscriptRowPatchable {
    mutating func didApplyTextAppend() {}
}

protocol TranscriptRowTextAppendable {
    var position: UInt64 { get }
    var itemId: String { get }
    var textAppend: String? { get }
    var detailAppend: String? { get }
    var status: String? { get }
    var streaming: Bool { get }
    var updatedAt: String? { get }
}

/// Stable reference-backed observable row so in-place streaming appends and row updates
/// mutate only this row without triggering copy-on-write on the surrounding row array.
@Observable
final class ObservableTranscriptRow<Row: TranscriptRowPatchable>: Identifiable {
    let exactId: ExactItemID
    let itemId: String
    var row: Row
    @ObservationIgnored private(set) var contentVersion: UInt64 = 0
    var id: ExactItemID { exactId }

    init(_ row: Row) {
        self.exactId = ExactItemID(row.itemId)
        self.itemId = row.itemId
        self.row = row
    }

    func replace(with next: Row) {
        row = next
        contentVersion &+= 1
    }

    func setPosition(_ position: UInt64) {
        if row.position != position {
            row.position = position
        }
    }

    func applyTextAppend<Append: TranscriptRowTextAppendable>(_ append: Append) {
        if let suffix = append.textAppend {
            if row.text == nil { row.text = suffix } else { row.text?.append(suffix) }
        }
        if let suffix = append.detailAppend {
            if row.detail == nil { row.detail = suffix } else { row.detail?.append(suffix) }
        }
        row.status = append.status
        row.streaming = append.streaming
        row.updatedAt = append.updatedAt
        row.didApplyTextAppend()
        contentVersion &+= 1
    }
}

/// Reference-backed transcript row collection holding stable `ObservableTranscriptRow` objects
/// and a byte-exact `itemId` -> array index map so incremental `FfiThreadDelta` updates stay
/// O(1) on streaming ticks even while views retain displayed row references.
@Observable
final class ThreadRowStore<Row: TranscriptRowPatchable> {
    private(set) var rows: [ObservableTranscriptRow<Row>] = []
    private(set) var mutationRevision: UInt64 = 0
    @ObservationIgnored private var indexByItemId: [ExactItemID: Int] = [:]
    /// Monotonically incremented only when `rows` membership or ordering changes (not on in-place streaming appends).
    @ObservationIgnored private(set) var structureVersion: UInt64 = 0

    var count: Int { rows.count }
    var indexCount: Int { indexByItemId.count }

    func index(for itemId: String) -> Int? { indexByItemId[ExactItemID(itemId)] }

    func row(for itemId: String) -> Row? {
        let key = ExactItemID(itemId)
        guard let idx = indexByItemId[key], idx < rows.count, rows[idx].exactId == key else { return nil }
        return rows[idx].row
    }

    func clear() {
        indexByItemId.removeAll(keepingCapacity: false)
        if !rows.isEmpty {
            rows = []
            mutationRevision &+= 1
            structureVersion &+= 1
        }
    }

    func replaceAll(with newRows: [Row]) {
        indexByItemId.removeAll(keepingCapacity: true)
        if indexByItemId.capacity < newRows.count { indexByItemId.reserveCapacity(newRows.count) }
        var next: [ObservableTranscriptRow<Row>] = []
        next.reserveCapacity(newRows.count)
        for i in newRows.indices {
            let model = ObservableTranscriptRow(newRows[i])
            next.append(model)
            indexByItemId[model.exactId] = i
        }
        rows = next
        mutationRevision &+= 1
        structureVersion &+= 1
    }

    func apply<Append: TranscriptRowTextAppendable>(
        removedItemIds: [String],
        upserts: [Row],
        textAppends: [Append]
    ) {
        if !removedItemIds.isEmpty { applyRemovals(removedItemIds) }
        if !upserts.isEmpty { applyUpserts(upserts) }
        if !textAppends.isEmpty { applyTextAppends(textAppends) }
        if !removedItemIds.isEmpty || !upserts.isEmpty || !textAppends.isEmpty {
            mutationRevision &+= 1
        }
    }

    private func earliestExistingIndex(for ids: Set<ExactItemID>) -> Int? {
        var earliest: Int?
        for id in ids {
            if let idx = indexByItemId[id], idx < rows.count, rows[idx].exactId == id {
                earliest = earliest.map { min($0, idx) } ?? idx
            }
        }
        return earliest
    }

    private func compact(
        from start: Int,
        removing ids: Set<ExactItemID>,
        updatePositions: Bool,
        onRemove: (ObservableTranscriptRow<Row>) -> Void = { _ in }
    ) {
        var write = start
        for read in start..<rows.count {
            let model = rows[read]
            if ids.contains(model.exactId) {
                indexByItemId.removeValue(forKey: model.exactId)
                onRemove(model)
            } else {
                if write != read { rows[write] = model }
                if updatePositions {
                    model.setPosition(UInt64(write))
                    indexByItemId[model.exactId] = write
                }
                write += 1
            }
        }
        rows.removeLast(rows.count - write)
    }

    private func applyRemovals(_ removedItemIds: [String]) {
        if removedItemIds.count == 1 {
            let key = ExactItemID(removedItemIds[0])
            guard let idx = indexByItemId[key], idx < rows.count, rows[idx].exactId == key else { return }
            indexByItemId.removeValue(forKey: key)
            if idx == rows.count - 1 {
                rows.removeLast()
                structureVersion &+= 1
                return
            }
            rows.remove(at: idx)
            reindex(from: idx)
            structureVersion &+= 1
            return
        }
        let removed = Set(removedItemIds.map(ExactItemID.init))
        guard let start = earliestExistingIndex(for: removed) else { return }
        compact(from: start, removing: removed, updatePositions: true)
        structureVersion &+= 1
    }

    private func applyUpserts(_ upserts: [Row]) {
        if upserts.count == 1 {
            let row = upserts[0]
            let key = ExactItemID(row.itemId)
            let pos = Int(clamping: row.position)
            if let existing = indexByItemId[key], existing < rows.count, rows[existing].exactId == key {
                if existing == pos {
                    // Mutate the existing row box without touching `rows` (zero array CoW).
                    rows[pos].replace(with: row)
                    return
                }
            } else if pos == rows.count {
                rows.append(ObservableTranscriptRow(row))
                indexByItemId[key] = pos
                structureVersion &+= 1
                return
            }
            applyGeneralUpserts(upserts)
            return
        }

        let initialCount = rows.count
        var simulatedCount = initialCount
        var seenIds = Set<ExactItemID>(minimumCapacity: upserts.count)
        var canApplyInPlace = true
        for row in upserts {
            let key = ExactItemID(row.itemId)
            guard seenIds.insert(key).inserted else { canApplyInPlace = false; break }
            let pos = Int(clamping: row.position)
            if let existing = indexByItemId[key], existing < initialCount, rows[existing].exactId == key {
                if existing != pos { canApplyInPlace = false; break }
            } else if pos == simulatedCount {
                simulatedCount += 1
            } else {
                canApplyInPlace = false
                break
            }
        }
        if canApplyInPlace {
            if simulatedCount > initialCount {
                rows.reserveCapacity(simulatedCount)
                structureVersion &+= 1
            }
            for row in upserts {
                let pos = Int(clamping: row.position)
                if pos < initialCount {
                    rows[pos].replace(with: row)
                } else {
                    let appendedIndex = rows.count
                    let model = ObservableTranscriptRow(row)
                    rows.append(model)
                    indexByItemId[model.exactId] = appendedIndex
                }
            }
            return
        }
        applyGeneralUpserts(upserts)
    }

    private func applyGeneralUpserts(_ upserts: [Row]) {
        let upsertIds = Set(upserts.map { ExactItemID($0.itemId) })
        var earliestShifted = earliestExistingIndex(for: upsertIds)
        var reused: [ExactItemID: ObservableTranscriptRow<Row>] = [:]
        if let start = earliestShifted {
            compact(from: start, removing: upsertIds, updatePositions: false) { reused[$0.exactId] = $0 }
        }
        let sorted = upserts.enumerated().sorted {
            $0.element.position != $1.element.position ? $0.element.position < $1.element.position : $0.offset < $1.offset
        }
        for (_, row) in sorted {
            let pos = min(Int(clamping: row.position), rows.count)
            let key = ExactItemID(row.itemId)
            let model: ObservableTranscriptRow<Row>
            if let existing = reused.removeValue(forKey: key) {
                existing.replace(with: row)
                model = existing
            } else {
                model = ObservableTranscriptRow(row)
            }
            rows.insert(model, at: pos)
            earliestShifted = earliestShifted.map { min($0, pos) } ?? pos
        }
        if let start = earliestShifted { reindex(from: start) }
        structureVersion &+= 1
    }

    private func applyTextAppends<Append: TranscriptRowTextAppendable>(_ textAppends: [Append]) {
        for append in textAppends {
            let key = ExactItemID(append.itemId)
            let hint = Int(clamping: append.position)
            let model: ObservableTranscriptRow<Row>?
            if hint < rows.count && rows[hint].exactId == key {
                model = rows[hint]
            } else if let mapped = indexByItemId[key], mapped < rows.count, rows[mapped].exactId == key {
                model = rows[mapped]
            } else {
                model = nil
            }
            model?.applyTextAppend(append)
        }
    }

    private func reindex(from start: Int) {
        for i in start..<rows.count {
            rows[i].setPosition(UInt64(i))
            indexByItemId[rows[i].exactId] = i
        }
    }
}
