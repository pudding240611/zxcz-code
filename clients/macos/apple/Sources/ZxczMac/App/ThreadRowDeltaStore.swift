import Foundation
import Observation

protocol TranscriptRowPatchable {
    var position: UInt64 { get set }
    var itemId: String { get }
    var text: String? { get set }
    var detail: String? { get set }
    var status: String? { get set }
    var streaming: Bool { get set }
    var updatedAt: String? { get set }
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
    let itemId: String
    var row: Row
    var id: String { itemId }

    init(_ row: Row) {
        self.itemId = row.itemId
        self.row = row
    }

    func replace(with next: Row) {
        row = next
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
    }
}

/// Reference-backed transcript row collection holding stable `ObservableTranscriptRow` objects
/// and an `itemId` -> array index map so incremental `FfiThreadDelta` updates stay O(1) on
/// streaming ticks even while views retain displayed row references.
@Observable
final class ThreadRowStore<Row: TranscriptRowPatchable> {
    private(set) var rows: [ObservableTranscriptRow<Row>] = []
    @ObservationIgnored private var indexByItemId: [String: Int] = [:]

    var count: Int { rows.count }
    var indexCount: Int { indexByItemId.count }

    func index(for itemId: String) -> Int? { indexByItemId[itemId] }

    func row(for itemId: String) -> Row? {
        guard let idx = indexByItemId[itemId], idx < rows.count, rows[idx].itemId == itemId else { return nil }
        return rows[idx].row
    }

    func clear() {
        indexByItemId.removeAll(keepingCapacity: false)
        if !rows.isEmpty { rows = [] }
    }

    func replaceAll(with newRows: [Row]) {
        indexByItemId.removeAll(keepingCapacity: true)
        if indexByItemId.capacity < newRows.count { indexByItemId.reserveCapacity(newRows.count) }
        var next: [ObservableTranscriptRow<Row>] = []
        next.reserveCapacity(newRows.count)
        for i in newRows.indices {
            let model = ObservableTranscriptRow(newRows[i])
            next.append(model)
            indexByItemId[model.itemId] = i
        }
        rows = next
    }

    func apply<Append: TranscriptRowTextAppendable>(
        removedItemIds: [String],
        upserts: [Row],
        textAppends: [Append]
    ) {
        if !removedItemIds.isEmpty { applyRemovals(removedItemIds) }
        if !upserts.isEmpty { applyUpserts(upserts) }
        if !textAppends.isEmpty { applyTextAppends(textAppends) }
    }

    private func earliestExistingIndex(for ids: Set<String>) -> Int? {
        var earliest: Int?
        for id in ids {
            if let idx = indexByItemId[id], idx < rows.count, rows[idx].itemId == id {
                earliest = earliest.map { min($0, idx) } ?? idx
            }
        }
        return earliest
    }

    private func compact(
        from start: Int,
        removing ids: Set<String>,
        updatePositions: Bool,
        onRemove: (ObservableTranscriptRow<Row>) -> Void = { _ in }
    ) {
        var write = start
        for read in start..<rows.count {
            let model = rows[read]
            if ids.contains(model.itemId) {
                indexByItemId.removeValue(forKey: model.itemId)
                onRemove(model)
            } else {
                if write != read { rows[write] = model }
                if updatePositions {
                    model.setPosition(UInt64(write))
                    indexByItemId[model.itemId] = write
                }
                write += 1
            }
        }
        rows.removeLast(rows.count - write)
    }

    private func applyRemovals(_ removedItemIds: [String]) {
        if removedItemIds.count == 1 {
            let id = removedItemIds[0]
            guard let idx = indexByItemId[id], idx < rows.count, rows[idx].itemId == id else { return }
            indexByItemId.removeValue(forKey: id)
            if idx == rows.count - 1 {
                rows.removeLast()
                return
            }
            rows.remove(at: idx)
            reindex(from: idx)
            return
        }
        let removed = Set(removedItemIds)
        guard let start = earliestExistingIndex(for: removed) else { return }
        compact(from: start, removing: removed, updatePositions: true)
    }

    private func applyUpserts(_ upserts: [Row]) {
        if upserts.count == 1 {
            let row = upserts[0]
            let pos = Int(clamping: row.position)
            if let existing = indexByItemId[row.itemId], existing < rows.count, rows[existing].itemId == row.itemId {
                if existing == pos {
                    // Mutate the existing row box without touching `rows` (zero array CoW).
                    rows[pos].replace(with: row)
                    return
                }
            } else if pos == rows.count {
                rows.append(ObservableTranscriptRow(row))
                indexByItemId[row.itemId] = pos
                return
            }
            applyGeneralUpserts(upserts)
            return
        }

        let initialCount = rows.count
        var simulatedCount = initialCount
        var seenIds = Set<String>(minimumCapacity: upserts.count)
        var canApplyInPlace = true
        for row in upserts {
            guard seenIds.insert(row.itemId).inserted else { canApplyInPlace = false; break }
            let pos = Int(clamping: row.position)
            if let existing = indexByItemId[row.itemId], existing < initialCount, rows[existing].itemId == row.itemId {
                if existing != pos { canApplyInPlace = false; break }
            } else if pos == simulatedCount {
                simulatedCount += 1
            } else {
                canApplyInPlace = false
                break
            }
        }
        if canApplyInPlace {
            if simulatedCount > initialCount { rows.reserveCapacity(simulatedCount) }
            for row in upserts {
                let pos = Int(clamping: row.position)
                if pos < initialCount {
                    rows[pos].replace(with: row)
                } else {
                    let appendedIndex = rows.count
                    rows.append(ObservableTranscriptRow(row))
                    indexByItemId[row.itemId] = appendedIndex
                }
            }
            return
        }
        applyGeneralUpserts(upserts)
    }

    private func applyGeneralUpserts(_ upserts: [Row]) {
        let upsertIds = Set(upserts.map(\.itemId))
        var earliestShifted = earliestExistingIndex(for: upsertIds)
        var reused: [String: ObservableTranscriptRow<Row>] = [:]
        if let start = earliestShifted {
            compact(from: start, removing: upsertIds, updatePositions: false) { reused[$0.itemId] = $0 }
        }
        let sorted = upserts.enumerated().sorted {
            $0.element.position != $1.element.position ? $0.element.position < $1.element.position : $0.offset < $1.offset
        }
        for (_, row) in sorted {
            let pos = min(Int(clamping: row.position), rows.count)
            let model: ObservableTranscriptRow<Row>
            if let existing = reused.removeValue(forKey: row.itemId) {
                existing.replace(with: row)
                model = existing
            } else {
                model = ObservableTranscriptRow(row)
            }
            rows.insert(model, at: pos)
            earliestShifted = earliestShifted.map { min($0, pos) } ?? pos
        }
        if let start = earliestShifted { reindex(from: start) }
    }

    private func applyTextAppends<Append: TranscriptRowTextAppendable>(_ textAppends: [Append]) {
        for append in textAppends {
            let hint = Int(clamping: append.position)
            let model: ObservableTranscriptRow<Row>?
            if hint < rows.count && rows[hint].itemId == append.itemId {
                model = rows[hint]
            } else if let mapped = indexByItemId[append.itemId], mapped < rows.count, rows[mapped].itemId == append.itemId {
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
            indexByItemId[rows[i].itemId] = i
        }
    }
}
