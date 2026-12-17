import Foundation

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

/// Maintains an `itemId` -> array index map alongside transcript rows so incremental
/// `FfiThreadDelta` updates patch rows in place in O(1) on streaming ticks.
struct ThreadRowIndex {
    private(set) var indexByItemId: [String: Int] = [:]

    var count: Int { indexByItemId.count }
    func index(for itemId: String) -> Int? { indexByItemId[itemId] }
    mutating func clear() { indexByItemId.removeAll(keepingCapacity: false) }

    mutating func rebuild<Row: TranscriptRowPatchable>(from rows: [Row]) {
        indexByItemId.removeAll(keepingCapacity: true)
        if indexByItemId.capacity < rows.count { indexByItemId.reserveCapacity(rows.count) }
        for i in rows.indices { indexByItemId[rows[i].itemId] = i }
    }

    mutating func apply<Row: TranscriptRowPatchable, Append: TranscriptRowTextAppendable>(
        rows: inout [Row],
        removedItemIds: [String],
        upserts: [Row],
        textAppends: [Append]
    ) {
        if !removedItemIds.isEmpty { applyRemovals(removedItemIds, to: &rows) }
        if !upserts.isEmpty { applyUpserts(upserts, to: &rows) }
        if !textAppends.isEmpty { applyTextAppends(textAppends, to: &rows) }
    }

    private func earliestExistingIndex<Row: TranscriptRowPatchable>(
        for ids: Set<String>,
        in rows: [Row]
    ) -> Int? {
        var earliest: Int?
        for id in ids {
            if let idx = indexByItemId[id], idx < rows.count, rows[idx].itemId == id {
                earliest = earliest.map { min($0, idx) } ?? idx
            }
        }
        return earliest
    }

    private mutating func compact<Row: TranscriptRowPatchable>(
        rows: inout [Row],
        from start: Int,
        removing ids: Set<String>,
        updatePositions: Bool
    ) {
        var write = start
        for read in start..<rows.count {
            let row = rows[read]
            if ids.contains(row.itemId) {
                indexByItemId.removeValue(forKey: row.itemId)
            } else {
                if write != read { rows[write] = row }
                if updatePositions {
                    rows[write].position = UInt64(write)
                    indexByItemId[row.itemId] = write
                }
                write += 1
            }
        }
        rows.removeLast(rows.count - write)
    }

    private mutating func applyRemovals<Row: TranscriptRowPatchable>(
        _ removedItemIds: [String],
        to rows: inout [Row]
    ) {
        if removedItemIds.count == 1 {
            let id = removedItemIds[0]
            guard let idx = indexByItemId[id], idx < rows.count, rows[idx].itemId == id else { return }
            indexByItemId.removeValue(forKey: id)
            if idx == rows.count - 1 {
                rows.removeLast()
                return
            }
            rows.remove(at: idx)
            reindex(rows: &rows, from: idx)
            return
        }
        let removed = Set(removedItemIds)
        guard let start = earliestExistingIndex(for: removed, in: rows) else { return }
        compact(rows: &rows, from: start, removing: removed, updatePositions: true)
    }

    private mutating func applyUpserts<Row: TranscriptRowPatchable>(
        _ upserts: [Row],
        to rows: inout [Row]
    ) {
        if upserts.count == 1 {
            let row = upserts[0]
            let pos = Int(clamping: row.position)
            if let existing = indexByItemId[row.itemId], existing < rows.count, rows[existing].itemId == row.itemId {
                if existing == pos { rows[pos] = row; return }
            } else if pos == rows.count {
                rows.append(row)
                indexByItemId[row.itemId] = pos
                return
            }
            applyGeneralUpserts(upserts, to: &rows)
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
            if simulatedCount > rows.count { rows.reserveCapacity(simulatedCount) }
            for row in upserts {
                let pos = Int(clamping: row.position)
                if pos < initialCount {
                    rows[pos] = row
                } else {
                    let appendedIndex = rows.count
                    rows.append(row)
                    indexByItemId[row.itemId] = appendedIndex
                }
            }
            return
        }
        applyGeneralUpserts(upserts, to: &rows)
    }

    private mutating func applyGeneralUpserts<Row: TranscriptRowPatchable>(
        _ upserts: [Row],
        to rows: inout [Row]
    ) {
        let upsertIds = Set(upserts.map(\.itemId))
        var earliestShifted = earliestExistingIndex(for: upsertIds, in: rows)
        if let start = earliestShifted {
            compact(rows: &rows, from: start, removing: upsertIds, updatePositions: false)
        }
        let sorted = upserts.enumerated().sorted {
            $0.element.position != $1.element.position ? $0.element.position < $1.element.position : $0.offset < $1.offset
        }
        for (_, row) in sorted {
            let pos = min(Int(clamping: row.position), rows.count)
            rows.insert(row, at: pos)
            earliestShifted = earliestShifted.map { min($0, pos) } ?? pos
        }
        if let start = earliestShifted { reindex(rows: &rows, from: start) }
    }

    private mutating func applyTextAppends<Row: TranscriptRowPatchable, Append: TranscriptRowTextAppendable>(
        _ textAppends: [Append],
        to rows: inout [Row]
    ) {
        for append in textAppends {
            let hint = Int(clamping: append.position)
            let idx: Int?
            if hint < rows.count && rows[hint].itemId == append.itemId {
                idx = hint
            } else if let mapped = indexByItemId[append.itemId], mapped < rows.count, rows[mapped].itemId == append.itemId {
                idx = mapped
            } else {
                idx = nil
            }
            guard let i = idx else { continue }
            if let suffix = append.textAppend {
                if rows[i].text == nil { rows[i].text = suffix } else { rows[i].text?.append(suffix) }
            }
            if let suffix = append.detailAppend {
                if rows[i].detail == nil { rows[i].detail = suffix } else { rows[i].detail?.append(suffix) }
            }
            rows[i].status = append.status
            rows[i].streaming = append.streaming
            rows[i].updatedAt = append.updatedAt
        }
    }

    private mutating func reindex<Row: TranscriptRowPatchable>(rows: inout [Row], from start: Int) {
        for i in start..<rows.count {
            rows[i].position = UInt64(i)
            indexByItemId[rows[i].itemId] = i
        }
    }
}
