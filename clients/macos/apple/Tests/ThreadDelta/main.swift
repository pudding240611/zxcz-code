import CoreFoundation
import Foundation

private struct FixtureRow: Equatable, TranscriptRowPatchable {
    var position: UInt64
    var itemId: String
    var title: String?
    var text: String?
    var detail: String?
    var status: String?
    var streaming: Bool
    var updatedAt: String?
}

private struct FixtureTextAppend: TranscriptRowTextAppendable {
    var position: UInt64
    var itemId: String
    var textAppend: String?
    var detailAppend: String?
    var status: String?
    var streaming: Bool
    var updatedAt: String?
}

private func makeRow(_ pos: UInt64, _ id: String, title: String? = nil, text: String? = nil, detail: String? = nil,
                     status: String? = "completed", streaming: Bool = false, updatedAt: String? = "t0") -> FixtureRow {
    FixtureRow(position: pos, itemId: id, title: title, text: text, detail: detail, status: status, streaming: streaming, updatedAt: updatedAt)
}

private func referenceApply(rows: inout [FixtureRow], removed: [String], upserts: [FixtureRow], appends: [FixtureTextAppend]) {
    if !removed.isEmpty { let s = Set(removed); rows.removeAll { s.contains($0.itemId) } }
    if !upserts.isEmpty {
        let s = Set(upserts.map(\.itemId)); rows.removeAll { s.contains($0.itemId) }
        let sorted = upserts.enumerated().sorted {
            $0.element.position != $1.element.position ? $0.element.position < $1.element.position : $0.offset < $1.offset
        }
        for (_, row) in sorted { rows.insert(row, at: min(Int(clamping: row.position), rows.count)) }
    }
    for i in rows.indices { rows[i].position = UInt64(i) }
    for append in appends {
        let hint = Int(clamping: append.position)
        let idx = (hint < rows.count && rows[hint].itemId == append.itemId) ? hint : rows.lastIndex { $0.itemId == append.itemId }
        guard let i = idx else { continue }
        if let s = append.textAppend { rows[i].text = (rows[i].text ?? "") + s }
        if let s = append.detailAppend { rows[i].detail = (rows[i].detail ?? "") + s }
        rows[i].status = append.status; rows[i].streaming = append.streaming; rows[i].updatedAt = append.updatedAt
    }
}

private func assertInvariant(_ rows: [FixtureRow], _ index: ThreadRowIndex, _ label: String) {
    precondition(index.count == rows.count, "\(label): count mismatch")
    for i in rows.indices {
        precondition(rows[i].position == UInt64(i) && index.index(for: rows[i].itemId) == i, "\(label): index mismatch at \(i)")
    }
}

private func checkParityAndEdgeCases() {
    var rows: [FixtureRow] = [], expected: [FixtureRow] = [], index = ThreadRowIndex()
    func step(_ label: String, removed: [String] = [], upserts: [FixtureRow] = [], appends: [FixtureTextAppend] = []) {
        index.apply(rows: &rows, removedItemIds: removed, upserts: upserts, textAppends: appends)
        referenceApply(rows: &expected, removed: removed, upserts: upserts, appends: appends)
        precondition(rows == expected, "\(label): parity mismatch")
        assertInvariant(rows, index, label)
    }

    step("first-row", upserts: [makeRow(0, "r0", status: "streaming", streaming: true)])
    step("append-nil-to-empty", appends: [.init(position: 0, itemId: "r0", textAppend: "", detailAppend: nil, status: "streaming", streaming: true, updatedAt: "t1")])
    precondition(rows[0].text == "" && rows[0].detail == nil)
    step("append-text-detail", appends: [.init(position: 0, itemId: "r0", textAppend: "Hello", detailAppend: "out:", status: "streaming", streaming: true, updatedAt: "t2")])
    step("append-more", appends: [.init(position: 0, itemId: "r0", textAppend: " world", detailAppend: " ok", status: "completed", streaming: false, updatedAt: "t3")])
    precondition(rows[0].text == "Hello world" && rows[0].detail == "out: ok" && !rows[0].streaming)

    step("multi-fast-path", upserts: [
        makeRow(0, "r0", text: "Hello world!"),
        makeRow(1, "r1", title: "ls", detail: "a\n", status: "running", streaming: true),
        makeRow(2, "r2", text: "thinking", status: "streaming", streaming: true),
    ])
    step("stale-hint-and-missing", appends: [
        .init(position: 99, itemId: "r1", textAppend: nil, detailAppend: "b\n", status: "completed", streaming: false, updatedAt: "t4"),
        .init(position: 0, itemId: "missing", textAppend: "x", detailAppend: nil, status: nil, streaming: false, updatedAt: nil),
    ])
    precondition(rows[1].detail == "a\nb\n")

    step("single-inplace", upserts: [makeRow(1, "r1", title: "ls -la", detail: "a\nb\n")])
    step("tail-removal", removed: ["r2"])
    step("unknown-removal", removed: ["ghost"])
    step("insert-head-mid-clamped", upserts: [makeRow(0, "r-head", text: "h"), makeRow(2, "r-mid", text: "m"), makeRow(500, "r-tail", text: "t")])
    step("relocate-backward", upserts: [makeRow(1, "r-tail", text: "moved")])
    step("relocate-swap", upserts: [makeRow(0, "r1", text: "first"), makeRow(4, "r-head", text: "last")])
    step("combined", removed: ["r-mid", "r0", "ghost"], upserts: [
        makeRow(1, "r0", text: "reborn", status: "streaming", streaming: true),
        makeRow(3, "r-new", text: "fresh", status: "streaming", streaming: true),
    ], appends: [
        .init(position: 1, itemId: "r0", textAppend: "+delta", detailAppend: nil, status: "completed", streaming: false, updatedAt: "t5"),
        .init(position: 99, itemId: "r-new", textAppend: "!", detailAppend: nil, status: "completed", streaming: false, updatedAt: "t5"),
    ])
    precondition(index.index(for: "r-mid") == nil && rows[index.index(for: "r0")!].text == "reborn+delta")

    rows = [makeRow(0, "s0", text: "snap-0"), makeRow(1, "s1", text: "snap-1")]
    index.rebuild(from: rows)
    assertInvariant(rows, index, "rebuild")
    precondition(index.index(for: "r0") == nil && index.index(for: "s1") == 1)
    index.clear()
    precondition(index.count == 0 && index.index(for: "s0") == nil)
}

private func check2000RowTickBudget() {
    let initialCount = 2_000
    var rows: [FixtureRow] = (0..<initialCount).map { (i: Int) -> FixtureRow in
        let isLast = i == initialCount - 1
        let status = isLast ? "streaming" : "completed"
        return makeRow(UInt64(i), "item-\(i)", text: "Row \(i) body prose.", status: status, streaming: isLast)
    }
    var index = ThreadRowIndex()
    index.rebuild(from: rows)
    let tickCount = 200
    var durationsMs: [Double] = []
    durationsMs.reserveCapacity(tickCount)
    var streamId = "item-\(initialCount - 1)", streamPos = UInt64(initialCount - 1)

    for tick in 0..<tickCount {
        let upserts: [FixtureRow]
        let appends: [FixtureTextAppend]
        if tick > 0 && tick % 25 == 0 {
            let nextPos = UInt64(rows.count), nextId = "item-stream-\(tick)"
            upserts = [
                makeRow(streamPos, streamId, text: rows[Int(streamPos)].text, updatedAt: "tick-\(tick)"),
                makeRow(nextPos, nextId, text: "Chunk ", status: "streaming", streaming: true, updatedAt: "tick-\(tick)"),
            ]
            appends = []; streamId = nextId; streamPos = nextPos
        } else {
            upserts = []
            appends = [.init(position: streamPos, itemId: streamId, textAppend: "tok\(tick) ", detailAppend: nil, status: "streaming", streaming: true, updatedAt: "tick-\(tick)")]
        }
        let start = CFAbsoluteTimeGetCurrent()
        index.apply(rows: &rows, removedItemIds: [], upserts: upserts, textAppends: appends)
        durationsMs.append((CFAbsoluteTimeGetCurrent() - start) * 1_000.0)
    }
    assertInvariant(rows, index, "bench-final")
    let sorted = durationsMs.sorted()
    let avgMs = durationsMs.reduce(0.0, +) / Double(tickCount)
    let p95Ms = sorted[Int(Double(tickCount - 1) * 0.95)]
    print(String(format: "ThreadDelta 2,000-row benchmark (%d ticks): avg=%.4f ms, p95=%.4f ms, max=%.4f ms", tickCount, avgMs, p95Ms, sorted.last ?? 0.0))
    precondition(avgMs < 2.0 && p95Ms < 2.0, "Tick exceeded 2.0 ms budget: avg=\(avgMs) p95=\(p95Ms)")
}

checkParityAndEdgeCases()
check2000RowTickBudget()
print("ThreadDelta parity and 2,000-row performance tests passed.")
