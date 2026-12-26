import CoreFoundation
import Foundation
import Observation

private final class Flag: @unchecked Sendable {
    var tripped = false
}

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
    if !removed.isEmpty {
        let s = Set(removed.map(ExactItemID.init))
        rows.removeAll { s.contains(ExactItemID($0.itemId)) }
    }
    if !upserts.isEmpty {
        let s = Set(upserts.map { ExactItemID($0.itemId) })
        rows.removeAll { s.contains(ExactItemID($0.itemId)) }
        let sorted = upserts.enumerated().sorted {
            $0.element.position != $1.element.position ? $0.element.position < $1.element.position : $0.offset < $1.offset
        }
        for (_, row) in sorted { rows.insert(row, at: min(Int(clamping: row.position), rows.count)) }
    }
    for i in rows.indices { rows[i].position = UInt64(i) }
    for append in appends {
        let key = ExactItemID(append.itemId)
        let hint = Int(clamping: append.position)
        let idx = (hint < rows.count && ExactItemID(rows[hint].itemId) == key)
            ? hint : rows.lastIndex { ExactItemID($0.itemId) == key }
        guard let i = idx else { continue }
        if let s = append.textAppend { rows[i].text = (rows[i].text ?? "") + s }
        if let s = append.detailAppend { rows[i].detail = (rows[i].detail ?? "") + s }
        rows[i].status = append.status; rows[i].streaming = append.streaming; rows[i].updatedAt = append.updatedAt
    }
}

private func assertInvariant(_ store: ThreadRowStore<FixtureRow>, _ label: String) {
    precondition(store.indexCount == store.count, "\(label): count mismatch")
    for i in store.rows.indices {
        let model = store.rows[i]
        precondition(model.row.position == UInt64(i) && model.exactId == ExactItemID(model.row.itemId) && store.index(for: model.itemId) == i,
                     "\(label): index mismatch at \(i)")
    }
}

private func checkParityAndEdgeCases() {
    let store = ThreadRowStore<FixtureRow>()
    var expected: [FixtureRow] = []
    func step(_ label: String, removed: [String] = [], upserts: [FixtureRow] = [], appends: [FixtureTextAppend] = []) {
        store.apply(removedItemIds: removed, upserts: upserts, textAppends: appends)
        referenceApply(rows: &expected, removed: removed, upserts: upserts, appends: appends)
        let actual = store.rows.map(\.row)
        precondition(actual == expected, "\(label): parity mismatch")
        assertInvariant(store, label)
    }

    step("first-row", upserts: [makeRow(0, "r0", status: "streaming", streaming: true)])
    let r0Box = store.rows[0]
    step("append-nil-to-empty", appends: [.init(position: 0, itemId: "r0", textAppend: "", detailAppend: nil, status: "streaming", streaming: true, updatedAt: "t1")])
    precondition(store.rows[0] === r0Box && r0Box.row.text == "" && r0Box.row.detail == nil)
    step("append-text-detail", appends: [.init(position: 0, itemId: "r0", textAppend: "Hello", detailAppend: "out:", status: "streaming", streaming: true, updatedAt: "t2")])
    step("append-more", appends: [.init(position: 0, itemId: "r0", textAppend: " world", detailAppend: " ok", status: "completed", streaming: false, updatedAt: "t3")])
    precondition(store.rows[0] === r0Box && r0Box.row.text == "Hello world" && r0Box.row.detail == "out: ok" && !r0Box.row.streaming)

    step("multi-fast-path", upserts: [
        makeRow(0, "r0", text: "Hello world!"),
        makeRow(1, "r1", title: "ls", detail: "a\n", status: "running", streaming: true),
        makeRow(2, "r2", text: "thinking", status: "streaming", streaming: true),
    ])
    precondition(store.rows[0] === r0Box)
    let r1Box = store.rows[1]
    step("stale-hint-and-missing", appends: [
        .init(position: 99, itemId: "r1", textAppend: nil, detailAppend: "b\n", status: "completed", streaming: false, updatedAt: "t4"),
        .init(position: 0, itemId: "missing", textAppend: "x", detailAppend: nil, status: nil, streaming: false, updatedAt: nil),
    ])
    precondition(store.rows[1] === r1Box && r1Box.row.detail == "a\nb\n")

    step("single-inplace", upserts: [makeRow(1, "r1", title: "ls -la", detail: "a\nb\n")])
    precondition(store.rows[1] === r1Box)
    step("tail-removal", removed: ["r2"])
    step("unknown-removal", removed: ["ghost"])
    step("insert-head-mid-clamped", upserts: [makeRow(0, "r-head", text: "h"), makeRow(2, "r-mid", text: "m"), makeRow(500, "r-tail", text: "t")])
    let rTailBox = store.rows[store.index(for: "r-tail")!]
    step("relocate-backward", upserts: [makeRow(1, "r-tail", text: "moved")])
    precondition(store.rows[1] === rTailBox)
    step("relocate-swap", upserts: [makeRow(0, "r1", text: "first"), makeRow(4, "r-head", text: "last")])
    step("combined", removed: ["r-mid", "r0", "ghost"], upserts: [
        makeRow(1, "r0", text: "reborn", status: "streaming", streaming: true),
        makeRow(3, "r-new", text: "fresh", status: "streaming", streaming: true),
    ], appends: [
        .init(position: 1, itemId: "r0", textAppend: "+delta", detailAppend: nil, status: "completed", streaming: false, updatedAt: "t5"),
        .init(position: 99, itemId: "r-new", textAppend: "!", detailAppend: nil, status: "completed", streaming: false, updatedAt: "t5"),
    ])
    precondition(store.index(for: "r-mid") == nil && store.row(for: "r0")?.text == "reborn+delta")

    store.replaceAll(with: [makeRow(0, "s0", text: "snap-0"), makeRow(1, "s1", text: "snap-1")])
    assertInvariant(store, "replaceAll")
    precondition(store.index(for: "r0") == nil && store.index(for: "s1") == 1)
    store.clear()
    precondition(store.count == 0 && store.indexCount == 0 && store.index(for: "s0") == nil)
}

private func checkCanonicallyEquivalentItemIds() {
    let composed = "\u{00E9}" // U+00E9
    let decomposed = "e\u{0301}" // U+0065 U+0301
    precondition(composed == decomposed && ExactItemID(composed) != ExactItemID(decomposed))

    let store = ThreadRowStore<FixtureRow>()
    let initial = [makeRow(0, composed, text: "c"), makeRow(1, decomposed, text: "d")]
    var expected = initial
    store.replaceAll(with: initial)
    assertInvariant(store, "unicode-replaceAll")
    precondition(store.index(for: composed) == 0 && store.index(for: decomposed) == 1)
    precondition(store.rows[0].id != store.rows[1].id)

    // Append with stale position hint 0 targeting decomposed must patch row 1, not row 0.
    let appends = [
        FixtureTextAppend(position: 0, itemId: composed, textAppend: "1", detailAppend: nil, status: "completed", streaming: false, updatedAt: "t1"),
        FixtureTextAppend(position: 0, itemId: decomposed, textAppend: "1", detailAppend: nil, status: "completed", streaming: false, updatedAt: "t1"),
    ]
    store.apply(removedItemIds: [], upserts: [], textAppends: appends)
    referenceApply(rows: &expected, removed: [], upserts: [], appends: appends)
    precondition(store.rows.map(\.row) == expected && store.rows[0].row.text == "c1" && store.rows[1].row.text == "d1")
    assertInvariant(store, "unicode-append")

    // Upsert replacing decomposed must not touch composed.
    let upserts = [makeRow(1, decomposed, text: "d2")]
    store.apply(removedItemIds: [], upserts: upserts, textAppends: [FixtureTextAppend]())
    referenceApply(rows: &expected, removed: [], upserts: upserts, appends: [])
    precondition(store.rows.map(\.row) == expected && store.rows[0].row.text == "c1" && store.rows[1].row.text == "d2")
    assertInvariant(store, "unicode-upsert")

    // Removing composed must delete row 0 and keep decomposed indexed at 0.
    store.apply(removedItemIds: [composed], upserts: [], textAppends: [FixtureTextAppend]())
    referenceApply(rows: &expected, removed: [composed], upserts: [], appends: [])
    precondition(store.rows.map(\.row) == expected && store.count == 1)
    precondition(store.index(for: composed) == nil && store.index(for: decomposed) == 0)
    precondition(store.rows[0].exactId == ExactItemID(decomposed) && store.rows[0].row.text == "d2")
    assertInvariant(store, "unicode-remove")
}

private func check2000RowTickBudget() {
    let initialCount = 2_000
    let seedRows: [FixtureRow] = (0..<initialCount).map { (i: Int) -> FixtureRow in
        let isLast = i == initialCount - 1
        let status = isLast ? "streaming" : "completed"
        return makeRow(UInt64(i), "item-\(i)", text: "Row \(i) body prose.", status: status, streaming: isLast)
    }
    let store = ThreadRowStore<FixtureRow>()
    store.replaceAll(with: seedRows)
    let tickCount = 200
    var durationsMs: [Double] = []
    durationsMs.reserveCapacity(tickCount)
    var streamId = "item-\(initialCount - 1)", streamPos = UInt64(initialCount - 1)
    var retainedDisplayedRows: [ObservableTranscriptRow<FixtureRow>] = store.rows
    var retainedDisplayedTailRow: FixtureRow? = store.rows.last?.row
    let firstBox = store.rows[0]

    for tick in 0..<tickCount {
        retainedDisplayedRows = store.rows
        retainedDisplayedTailRow = store.rows.last?.row
        let previousBox = store.rows[Int(streamPos)]

        let upserts: [FixtureRow]
        let appends: [FixtureTextAppend]
        let isAppendNewRow = tick > 0 && tick % 25 == 0
        if isAppendNewRow {
            let nextPos = UInt64(store.count), nextId = "item-stream-\(tick)"
            upserts = [
                makeRow(streamPos, streamId, text: previousBox.row.text, updatedAt: "tick-\(tick)"),
                makeRow(nextPos, nextId, text: "Chunk ", status: "streaming", streaming: true, updatedAt: "tick-\(tick)"),
            ]
            appends = []; streamId = nextId; streamPos = nextPos
        } else {
            upserts = []
            appends = [.init(position: streamPos, itemId: streamId, textAppend: "tok\(tick) ", detailAppend: nil, status: "streaming", streaming: true, updatedAt: "tick-\(tick)")]
        }

        let rowsInvalidated = Flag(), firstInvalidated = Flag(), tailInvalidated = Flag()
        if !isAppendNewRow {
            withObservationTracking { _ = store.rows } onChange: { rowsInvalidated.tripped = true }
            withObservationTracking { _ = firstBox.row } onChange: { firstInvalidated.tripped = true }
            withObservationTracking { _ = previousBox.row } onChange: { tailInvalidated.tripped = true }
        }

        let start = CFAbsoluteTimeGetCurrent()
        store.apply(removedItemIds: [], upserts: upserts, textAppends: appends)
        durationsMs.append((CFAbsoluteTimeGetCurrent() - start) * 1_000.0)

        if !isAppendNewRow {
            precondition(store.rows[Int(streamPos)] === previousBox)
            precondition(!rowsInvalidated.tripped && !firstInvalidated.tripped && tailInvalidated.tripped,
                         "Streaming tick must invalidate only the streaming row")
        }
        precondition(retainedDisplayedRows.count >= initialCount && retainedDisplayedTailRow != nil)
    }
    assertInvariant(store, "bench-final")
    let sorted = durationsMs.sorted()
    let avgMs = durationsMs.reduce(0.0, +) / Double(tickCount)
    let p95Ms = sorted[Int(Double(tickCount - 1) * 0.95)]
    print(String(format: "ThreadDelta 2,000-row retained-view benchmark (%d ticks): avg=%.4f ms, p95=%.4f ms, max=%.4f ms", tickCount, avgMs, p95Ms, sorted.last ?? 0.0))
    precondition(avgMs < 2.0 && p95Ms < 2.0, "Tick exceeded 2.0 ms budget: avg=\(avgMs) p95=\(p95Ms)")
}

func checkInPlaceTrackingAndEphemeralHash() {
    let store = ThreadRowStore<FixtureRow>()
    store.replaceAll(with: [
        makeRow(0, "a", text: "zero"),
        makeRow(1, "b", text: "one"),
        makeRow(2, "c", text: "two", status: "streaming", streaming: true),
    ])
    let baseStructure = store.structureVersion
    var lastRev = store.mutationRevision
    precondition(store.rows[2].ephemeralContentHash == 0, "Initial row must not have ephemeralContentHash")

    var seenHashes = Set<UInt64>()
    for tick in 1...80 {
        let appends: [FixtureTextAppend] = [
            FixtureTextAppend(position: 2, itemId: "c", textAppend: " t\(tick)", detailAppend: nil, status: "streaming", streaming: true, updatedAt: "u-\(tick)")
        ]
        store.apply(
            removedItemIds: [],
            upserts: [],
            textAppends: appends
        )
        let hash = store.rows[2].ephemeralContentHash
        precondition(hash != 0 && seenHashes.insert(hash).inserted,
                     "Each textAppend must assign a fresh non-zero ephemeralContentHash")
        let dirty = store.inPlaceMutatedIndices(sinceRevision: lastRev, expectedStructureVersion: baseStructure)
        precondition(dirty == IndexSet(integer: 2),
                     "Active consumer must stay on in-place fast path across >64 ticks (tick \(tick), got \(String(describing: dirty)))")
        lastRev = store.mutationRevision
    }

    // Stale consumer behind the 64-entry ring buffer must fall back (nil).
    precondition(store.inPlaceMutatedIndices(sinceRevision: 1, expectedStructureVersion: baseStructure) == nil,
                 "Consumer behind evicted ring-buffer floor must receive nil fallback")

    // Full upsert replaces the row and clears ephemeralContentHash while staying tracked in-place.
    let noAppends: [FixtureTextAppend] = []
    store.apply(
        removedItemIds: [],
        upserts: [makeRow(2, "c", text: "final", status: "completed", streaming: false)],
        textAppends: noAppends
    )
    precondition(store.rows[2].ephemeralContentHash == 0, "replace(with:) must clear ephemeralContentHash")
    precondition(store.inPlaceMutatedIndices(sinceRevision: lastRev, expectedStructureVersion: baseStructure) == IndexSet(integer: 2),
                 "In-place upsert must report mutated index")

    // Structural append bumps structureVersion and forces fallback for stale structureVersion.
    store.apply(
        removedItemIds: [],
        upserts: [makeRow(3, "d", text: "new")],
        textAppends: noAppends
    )
    precondition(store.inPlaceMutatedIndices(sinceRevision: lastRev, expectedStructureVersion: baseStructure) == nil,
                 "Structural change must invalidate fast-path query")
}

checkParityAndEdgeCases()
checkCanonicallyEquivalentItemIds()
check2000RowTickBudget()
checkInPlaceTrackingAndEphemeralHash()
print("ThreadDelta parity, byte-exact Unicode ID, observation isolation, and 2,000-row performance tests passed.")
