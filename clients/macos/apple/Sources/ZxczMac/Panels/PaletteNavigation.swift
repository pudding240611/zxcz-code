enum PaletteResultID: Hashable {
    case command(String, threadID: String? = nil)
    case thread(String)
}

struct PaletteResults: Equatable {
    let query: String
    let ids: [PaletteResultID]
    var environmentID: String? = nil
}

struct PaletteNavigation {
    var selected: PaletteResultID?
    private var activated = false
    private var environmentID: String?

    mutating func reconcile(from old: PaletteResults, to new: PaletteResults) {
        environmentID = new.environmentID
        guard old.environmentID == new.environmentID else { selected = nil; return }
        if let selected, new.ids.contains(selected) { return }
        // Only a deliberate new search or initial presentation may choose a replacement.
        selected = old == new || old.query != new.query ? new.ids.first : nil
    }

    mutating func move(down: Bool, in ids: [PaletteResultID]) {
        guard let selected, let index = ids.firstIndex(of: selected) else {
            self.selected = down ? ids.first : ids.last
            return
        }
        let indexAfterMove = down ? min(index + 1, ids.count - 1) : max(index - 1, 0)
        self.selected = ids[indexAfterMove]
    }

    mutating func take<Row: Identifiable>(_ id: PaletteResultID?, from rows: [Row], environmentID: String?) -> Row?
        where Row.ID == PaletteResultID
    {
        guard self.environmentID == environmentID, !activated, let id,
              let row = rows.first(where: { $0.id == id }) else { return nil }
        activated = true
        return row
    }
}

/// Stable ID-anchored keyboard navigation for Quick Switcher (`⌘P`).
/// Preserves the user's highlighted thread when asynchronous server search results stream in,
/// resets to the top match only when the query changes, and wraps around on Up/Down navigation.
struct QuickSwitcherNavigation: Equatable, Sendable {
    var selectedThreadId: String?
    private var lastQuery: String = ""

    mutating func reconcile(query: String, threadIds: [String]) {
        let queryChanged = query != lastQuery
        lastQuery = query
        guard !threadIds.isEmpty else {
            selectedThreadId = nil
            return
        }
        if !queryChanged, let current = selectedThreadId, threadIds.contains(current) {
            return
        }
        selectedThreadId = threadIds.first
    }

    mutating func move(down: Bool, in threadIds: [String]) {
        guard !threadIds.isEmpty else {
            selectedThreadId = nil
            return
        }
        guard let current = selectedThreadId, let idx = threadIds.firstIndex(of: current) else {
            selectedThreadId = down ? threadIds.first : threadIds.last
            return
        }
        let nextIndex = (idx + (down ? 1 : -1) + threadIds.count) % threadIds.count
        selectedThreadId = threadIds[nextIndex]
    }

    func resolvedSelection(in threadIds: [String]) -> String? {
        guard !threadIds.isEmpty else { return nil }
        if let current = selectedThreadId, threadIds.contains(current) {
            return current
        }
        return threadIds.first
    }
}
