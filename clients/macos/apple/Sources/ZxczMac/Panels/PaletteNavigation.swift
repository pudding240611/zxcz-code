import Foundation

enum PaletteResultID: Hashable {
    case command(String, threadID: String? = nil)
    case thread(String)

    var frecencyKey: String {
        switch self {
        case .command(let id, _): return "cmd:\(id)"
        case .thread(let id): return "thr:\(id)"
        }
    }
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

/// Pre-folded UTF-16 fuzzy matcher with CamelCase / word-boundary weighting & contiguous-run bonus.
enum PaletteFuzzyMatcher {
    /// Returns a positive relevance score if `query` matches `candidate`, or `nil` if not a match.
    static func score(query: String, candidate: String, secondary: String = "") -> Double? {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        let primaryScore = scoreSingle(query: trimmed, target: candidate)
        if secondary.isEmpty {
            return primaryScore
        }
        let secondaryScore = scoreSingle(query: trimmed, target: secondary).map { $0 * 0.65 }
        switch (primaryScore, secondaryScore) {
        case let (p?, s?): return max(p, s)
        case let (p?, nil): return p
        case let (nil, s?): return s
        case (nil, nil): return nil
        }
    }

    private static func scoreSingle(query: String, target: String) -> Double? {
        guard !target.isEmpty else { return nil }
        let qUnits = Array(query.lowercased().utf16)
        let rawUnits = Array(target.utf16)
        let tUnits = Array(target.lowercased().utf16)
        guard !qUnits.isEmpty, qUnits.count <= tUnits.count else { return nil }

        // Fast exact substring / prefix check boosts direct hits cleanly.
        let lowerTarget = target.lowercased()
        let lowerQuery = query.lowercased()
        var bonus: Double = 0
        if lowerTarget == lowerQuery {
            return 1000
        } else if lowerTarget.hasPrefix(lowerQuery) {
            bonus += 180
        } else if lowerTarget.contains(lowerQuery) {
            bonus += 90
        }

        // Greedy subsequence scan preferring word-boundary & CamelCase positions.
        var qi = 0
        var prevMatchIdx = -2
        var score: Double = bonus

        for ti in 0..<tUnits.count {
            guard qi < qUnits.count else { break }
            if tUnits[ti] == qUnits[qi] {
                var charScore: Double = 10
                if ti == 0 {
                    charScore += 32 // Start of string
                } else {
                    let prev = rawUnits[ti - 1]
                    let curr = rawUnits[ti]
                    let isSeparator = prev == 32 || prev == 45 || prev == 95 || prev == 47 || prev == 46 || prev == 58 // space - _ / . :
                    let isCamel = (curr >= 65 && curr <= 90) && !(prev >= 65 && prev <= 90)
                    if isSeparator || isCamel {
                        charScore += 28
                    }
                }
                if ti == prevMatchIdx + 1 {
                    charScore += 18 // Contiguous match run
                }
                score += charScore
                prevMatchIdx = ti
                qi += 1
            }
        }

        guard qi == qUnits.count else { return nil }
        // Slight preference for tighter / shorter targets.
        score -= Double(tUnits.count - qUnits.count) * 0.25
        return max(1, score)
    }
}

/// Time-decaying Frecency ranking store (half-life 72h), persisted in UserDefaults.
struct PaletteFrecencyStore {
    struct Entry: Codable, Equatable {
        var count: Double
        var lastUsedAt: TimeInterval
    }

    private let defaults: UserDefaults
    private let storageKey: String
    private static let halfLifeSeconds: TimeInterval = 72 * 3600

    init(defaults: UserDefaults = .standard, storageKey: String = "mac.palette.frecency.v1") {
        self.defaults = defaults
        self.storageKey = storageKey
    }

    func recordUse(key: String, now: TimeInterval = Date().timeIntervalSince1970) {
        var entries = loadAll()
        if var existing = entries[key] {
            let elapsed = max(0, now - existing.lastUsedAt)
            let decayed = existing.count * pow(0.5, elapsed / Self.halfLifeSeconds)
            existing.count = decayed + 1.0
            existing.lastUsedAt = now
            entries[key] = existing
        } else {
            entries[key] = Entry(count: 1.0, lastUsedAt: now)
        }
        // Bound to 256 most recent entries.
        if entries.count > 256 {
            let keep = entries.sorted { $0.value.lastUsedAt > $1.value.lastUsedAt }.prefix(256)
            entries = Dictionary(uniqueKeysWithValues: keep.map { ($0.key, $0.value) })
        }
        if let data = try? JSONEncoder().encode(entries) {
            defaults.set(data, forKey: storageKey)
        }
    }

    func score(for key: String, now: TimeInterval = Date().timeIntervalSince1970) -> Double {
        guard let entry = loadAll()[key] else { return 0 }
        let elapsed = max(0, now - entry.lastUsedAt)
        let decayed = entry.count * pow(0.5, elapsed / Self.halfLifeSeconds)
        return min(decayed * 24.0, 140.0)
    }

    private func loadAll() -> [String: Entry] {
        guard let data = defaults.data(forKey: storageKey),
              let decoded = try? JSONDecoder().decode([String: Entry].self, from: data) else {
            return [:]
        }
        return decoded
    }
}

/// Suppresses pointer hover stealing keyboard selection until the user intentionally moves the mouse.
struct PaletteArmedHover: Equatable {
    private(set) var isArmed: Bool = true
    private var lastIgnoredHoverId: String? = nil

    mutating func disarmForKeyboardNavigation(currentHoverId: String? = nil) {
        isArmed = false
        lastIgnoredHoverId = currentHoverId
    }

    /// Returns true if hover onto `id` should update selection.
    mutating func handleHover(id: String) -> Bool {
        if !isArmed {
            if lastIgnoredHoverId == nil {
                lastIgnoredHoverId = id
                return false
            }
            if lastIgnoredHoverId == id {
                return false
            }
            // Mouse moved to a genuinely new row — re-arm hover.
            isArmed = true
            lastIgnoredHoverId = nil
        }
        return true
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
