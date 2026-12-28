import AppKit
import SwiftUI

enum TranscriptLayoutMetrics {
    static let maxColumnWidth: CGFloat = 780, horizontalMargin: CGFloat = 28
    static let topContentInset: CGFloat = 18, bottomContentInset: CGFloat = 16, intercellSpacing: CGFloat = 12
    static let userBubbleMaxWidth: CGFloat = 580, userBubbleMinLeadingGap: CGFloat = 72
    static let userBubblePaddingH: CGFloat = 14, userBubblePaddingV: CGFloat = 9, userBubbleTopPadding: CGFloat = 6
    static let planCardPadding: CGFloat = 14, assistantPaddingV: CGFloat = 2
    static let assistantHeaderHeight: CGFloat = 18, assistantHeaderGap: CGFloat = 8, assistantSegmentSpacing: CGFloat = 9
    static let assistantActionBarHeight: CGFloat = 24, assistantActionBarGap: CGFloat = 6
    static let quoteRailWidth: CGFloat = 2.5, quoteRailGap: CGFloat = 10, quotePaddingV: CGFloat = 2, thematicBreakHeight: CGFloat = 9
    static let codeHeaderHeight: CGFloat = 30, codeSeparatorHeight: CGFloat = 1
    static let codePaddingH: CGFloat = 12, codePaddingV: CGFloat = 10, codeGutterPaddingH: CGFloat = 10, codeDrawerMaxHeight: CGFloat = 280
    static let thinkingHeaderHeight: CGFloat = 22, thinkingExpandedGap: CGFloat = 6, thinkingExpandedBottomPad: CGFloat = 4
    static let thinkingRailLeading: CGFloat = 4, thinkingRailWidth: CGFloat = 2, thinkingRailGap: CGFloat = 10
    static let toolHeaderHeight: CGFloat = 28, toolDrawerLeading: CGFloat = 18, toolDrawerGap: CGFloat = 6
    static let subagentCollapsedHeight: CGFloat = 46, subagentDrawerLeading: CGFloat = 34, subagentDrawerGap: CGFloat = 6
    static let subagentDrawerPaddingH: CGFloat = 12, subagentDrawerPaddingV: CGFloat = 10, subagentDrawerMaxHeight: CGFloat = 260, subagentOpenButtonHeight: CGFloat = 26
    static let noticeCollapsedHeight: CGFloat = 26, noticeCardPaddingH: CGFloat = 10, noticeCardPaddingV: CGFloat = 7
    static let workGroupHeaderHeight: CGFloat = 28, workGroupLivePreviewHeight: CGFloat = 22, workGroupDrawerGap: CGFloat = 4
    static let workGroupStepRowHeight: CGFloat = 26, workGroupExpandedMaxHeight: CGFloat = 320, workGroupExpandedWithDetailMaxHeight: CGFloat = 440, workGroupExpandedPaddingV: CGFloat = 4
    static let workGroupStepBodyLeading: CGFloat = 24, workGroupStepBodyPaddingH: CGFloat = 10, workGroupStepBodyPaddingV: CGFloat = 7, workGroupStepBodyGap: CGFloat = 4, workGroupStepBodyBottomPad: CGFloat = 6
    static let checkpointHeight: CGFloat = 20
    static let errorCardPadding: CGFloat = 11, errorIconColumnWidth: CGFloat = 24, errorTitleHeight: CGFloat = 17, errorBodyGap: CGFloat = 4

    static func workGroupExpandedBodyHeight(stepCount: Int) -> CGFloat {
        let natural = CGFloat(max(1, stepCount)) * workGroupStepRowHeight + workGroupExpandedPaddingV * 2
        return min(workGroupExpandedMaxHeight, max(workGroupStepRowHeight + workGroupExpandedPaddingV * 2, natural))
    }

    static func contentWidth(forTableWidth tableWidth: CGFloat) -> CGFloat {
        let usable = tableWidth > 1 ? tableWidth : (maxColumnWidth + horizontalMargin * 2)
        return min(maxColumnWidth, max(200, usable - horizontalMargin * 2))
    }

    static func contentX(forCellWidth cellWidth: CGFloat, contentWidth: CGFloat) -> CGFloat {
        max(horizontalMargin, floor((cellWidth - contentWidth) / 2))
    }

    static func codeLineHeight(fontSize: CGFloat) -> CGFloat { ceil(fontSize * 1.45) }

    static func legacyHorizontalScrollerReserve(_ legacyScroller: Bool) -> CGFloat {
        legacyScroller ? NSScroller.scrollerWidth(for: .regular, scrollerStyle: .legacy) : 0
    }

    static func codeCardHeight(lineCount: Int, codeFontSize: CGFloat, legacyScroller: Bool = false) -> CGFloat {
        codeHeaderHeight + codeSeparatorHeight + CGFloat(max(1, lineCount)) * codeLineHeight(fontSize: codeFontSize) + codePaddingV * 2 + legacyHorizontalScrollerReserve(legacyScroller)
    }

    static func toolDrawerHeight(lineCount: Int, codeFontSize: CGFloat, legacyScroller: Bool = false) -> CGFloat {
        let fontSize = max(codeFontSize - 0.5, 10)
        let natural = CGFloat(max(1, lineCount)) * codeLineHeight(fontSize: fontSize) + codePaddingV * 2 + legacyHorizontalScrollerReserve(legacyScroller)
        return min(codeDrawerMaxHeight, max(36, natural))
    }
}

struct TranscriptFontScale: Hashable, Sendable {
    let proseTenths: Int
    let codeTenths: Int
    let showCodeLineNumbers: Bool
    let legacyScrollers: Bool

    init(proseFontSize: Double, codeFontSize: Double, showCodeLineNumbers: Bool, legacyScrollers: Bool = false) {
        self.proseTenths = Int((proseFontSize * 10).rounded())
        self.codeTenths = Int((codeFontSize * 10).rounded())
        self.showCodeLineNumbers = showCodeLineNumbers
        self.legacyScrollers = legacyScrollers
    }
}

struct TranscriptRenderStyle: Equatable, Hashable, Sendable {
    let isDark: Bool
    let accentPreset: MacAccentPreset
    let proseFontSize: Double
    let codeFontSize: Double
    let expandThinkingByDefault: Bool
    let showCodeLineNumbers: Bool
    let legacyScrollers: Bool

    init(
        isDark: Bool,
        accentPreset: MacAccentPreset,
        proseFontSize: Double,
        codeFontSize: Double,
        expandThinkingByDefault: Bool,
        showCodeLineNumbers: Bool,
        legacyScrollers: Bool = false
    ) {
        self.isDark = isDark
        self.accentPreset = accentPreset
        self.proseFontSize = proseFontSize
        self.codeFontSize = codeFontSize
        self.expandThinkingByDefault = expandThinkingByDefault
        self.showCodeLineNumbers = showCodeLineNumbers
        self.legacyScrollers = legacyScrollers
    }

    var colorScheme: ColorScheme { isDark ? .dark : .light }
    var theme: AppTheme { AppTheme(scheme: colorScheme) }
    nonisolated var accentNSColor: NSColor { accentPreset.nsColor(isDark: isDark) }
    var fontScale: TranscriptFontScale {
        TranscriptFontScale(
            proseFontSize: proseFontSize,
            codeFontSize: codeFontSize,
            showCodeLineNumbers: showCodeLineNumbers,
            legacyScrollers: legacyScrollers
        )
    }

    @MainActor
    static func current(colorScheme: ColorScheme, prefs: MacPreferences? = nil) -> TranscriptRenderStyle {
        let p = prefs ?? .shared
        return TranscriptRenderStyle(
            isDark: colorScheme == .dark,
            accentPreset: p.accentPreset,
            proseFontSize: p.proseFontSize,
            codeFontSize: p.codeFontSize,
            expandThinkingByDefault: p.expandThinkingByDefault,
            showCodeLineNumbers: p.showCodeLineNumbers,
            legacyScrollers: NSScroller.preferredScrollerStyle == .legacy
        )
    }
}

/// O(1) doubly-linked LRU store with zero leaked bookkeeping on removal or overwrite.
final class TranscriptLRUCache<Key: Hashable, Value> {
    private final class Node {
        let key: Key
        var value: Value
        weak var prev: Node?
        var next: Node?
        init(key: Key, value: Value) { self.key = key; self.value = value }
    }

    private var map: [Key: Node] = [:]
    private var head: Node?
    private var tail: Node?
    private let capacity: Int

    init(capacity: Int) { self.capacity = max(16, capacity) }

    deinit {
        var cur = head
        head = nil
        tail = nil
        while let node = cur {
            let next = node.next
            node.next = nil
            cur = next
        }
    }

    var count: Int { map.count }

    var linkedNodeCount: Int {
        var n = 0, cur = head
        while let node = cur { n += 1; cur = node.next }
        return n
    }

    func peek(_ key: Key) -> Value? { map[key]?.value }

    func get(_ key: Key) -> Value? {
        guard let node = map[key] else { return nil }
        moveToHead(node)
        return node.value
    }

    @discardableResult
    func set(_ value: Value, for key: Key) -> Key? {
        if let existing = map[key] {
            existing.value = value
            moveToHead(existing)
            return nil
        }
        let node = Node(key: key, value: value)
        map[key] = node
        insertAtHead(node)
        if map.count > capacity, let victim = tail {
            unlink(victim)
            map.removeValue(forKey: victim.key)
            return victim.key
        }
        return nil
    }

    @discardableResult
    func remove(_ key: Key) -> Value? {
        guard let node = map.removeValue(forKey: key) else { return nil }
        unlink(node)
        return node.value
    }

    private func insertAtHead(_ node: Node) {
        node.prev = nil
        node.next = head
        head?.prev = node
        head = node
        if tail == nil { tail = node }
    }

    private func unlink(_ node: Node) {
        let prev = node.prev
        let next = node.next
        if let prev { prev.next = next } else { head = next }
        if let next { next.prev = prev } else { tail = prev }
        node.prev = nil
        node.next = nil
    }

    private func moveToHead(_ node: Node) {
        guard head !== node else { return }
        unlink(node)
        insertAtHead(node)
    }
}

struct TranscriptHeightCacheKey: Hashable {
    let itemId: String
    let contentHash: UInt64
    let width: Int
    let fontScale: TranscriptFontScale
    let expanded: Bool
    let showActionBar: Bool

    init(
        itemId: String,
        contentHash: UInt64,
        width: Int,
        fontScale: TranscriptFontScale,
        expanded: Bool,
        showActionBar: Bool = false
    ) {
        self.itemId = itemId
        self.contentHash = contentHash
        self.width = width
        self.fontScale = fontScale
        self.expanded = expanded
        self.showActionBar = showActionBar
    }
}

/// Bounded O(1) LRU height cache indexed by `(itemId, contentHash, width, fontScale, expanded)`.
final class TranscriptHeightCache {
    @MainActor static let shared = TranscriptHeightCache(maxEntries: 16_384)

    private let lru: TranscriptLRUCache<TranscriptHeightCacheKey, CGFloat>
    private var keysByItemId: [String: Set<TranscriptHeightCacheKey>] = [:]
    private(set) var hits = 0
    private(set) var misses = 0

    init(maxEntries: Int = 16_384) { self.lru = TranscriptLRUCache(capacity: max(64, maxEntries)) }
    var count: Int { lru.count }
    var linkedNodeCount: Int { lru.linkedNodeCount }

    func peek(for key: TranscriptHeightCacheKey) -> CGFloat? { lru.peek(key) }

    func height(for key: TranscriptHeightCacheKey) -> CGFloat? {
        if let cached = lru.get(key) { hits += 1; return cached }
        misses += 1
        return nil
    }

    func store(_ height: CGFloat, for key: TranscriptHeightCacheKey) {
        keysByItemId[key.itemId, default: []].insert(key)
        if let evicted = lru.set(height, for: key) {
            removeIndex(evicted)
        }
    }

    func invalidate(itemId: String) {
        guard let keys = keysByItemId.removeValue(forKey: itemId) else { return }
        for key in keys { _ = lru.remove(key) }
    }

    private func removeIndex(_ key: TranscriptHeightCacheKey) {
        guard var set = keysByItemId[key.itemId] else { return }
        set.remove(key)
        if set.isEmpty { keysByItemId.removeValue(forKey: key.itemId) }
        else { keysByItemId[key.itemId] = set }
    }
}

enum TranscriptAssistantSegment {
    case prose(NSAttributedString, digest: UInt64)
    case quote(NSAttributedString, digest: UInt64)
    case codeBlock(language: String?, code: String, lineCount: Int, digest: UInt64)
    case thematicBreak

    var digest: UInt64 {
        switch self {
        case .prose(_, let d), .quote(_, let d), .codeBlock(_, _, _, let d): return d
        case .thematicBreak: return 0x7468_656d_6174_6963
        }
    }
}

struct TranscriptCodeHighlightKey: Hashable, Sendable {
    let language: String?
    let codeHash: UInt64
    let isDark: Bool
}

struct TranscriptCodeBlockKey: Hashable, Sendable {
    let language: String?
    let codeHash: UInt64
    let fontTenths: Int
    let isDark: Bool
}

/// Thread-safe lock-protected LRU cache of off-main syntax highlight outputs shared with background preparation.
final class TranscriptRawHighlightStore: @unchecked Sendable {
    private let lock = NSLock()
    private let lru: TranscriptLRUCache<TranscriptCodeHighlightKey, AttributedString>

    init(capacity: Int) {
        self.lru = TranscriptLRUCache(capacity: capacity)
    }

    func get(for key: TranscriptCodeHighlightKey) -> AttributedString? {
        lock.lock()
        defer { lock.unlock() }
        return lru.get(key)
    }

    func peek(for key: TranscriptCodeHighlightKey) -> AttributedString? {
        lock.lock()
        defer { lock.unlock() }
        return lru.peek(key)
    }

    func store(_ value: AttributedString, for key: TranscriptCodeHighlightKey) {
        lock.lock()
        _ = lru.set(value, for: key)
        lock.unlock()
    }

    func remove(_ key: TranscriptCodeHighlightKey) {
        lock.lock()
        _ = lru.remove(key)
        lock.unlock()
    }
}

/// Thread-safe lock-protected LRU cache of prebuilt attributed prose/heading/list/quote segments shared with `prepQueue`.
final class TranscriptSegmentAttributedStore: @unchecked Sendable {
    private let lock = NSLock()
    private let lru: TranscriptLRUCache<UInt64, NSAttributedString>
    private(set) var hits = 0

    init(capacity: Int) {
        self.lru = TranscriptLRUCache(capacity: capacity)
    }

    func get(for digest: UInt64) -> NSAttributedString? {
        lock.lock()
        defer { lock.unlock() }
        if let cached = lru.get(digest) {
            hits += 1
            return cached
        }
        return nil
    }

    func store(_ attr: NSAttributedString, for digest: UInt64) {
        lock.lock()
        _ = lru.set(attr, for: digest)
        lock.unlock()
    }

    var hitCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return hits
    }
}

/// Thread-safe lock-protected LRU cache of preformatted `NSAttributedString` code blocks shared with `prepQueue`.
final class TranscriptPreformattedCodeStore: @unchecked Sendable {
    private let lock = NSLock()
    private let lru: TranscriptLRUCache<TranscriptCodeBlockKey, NSAttributedString>

    init(capacity: Int) {
        self.lru = TranscriptLRUCache(capacity: capacity)
    }

    func get(for key: TranscriptCodeBlockKey) -> NSAttributedString? {
        lock.lock()
        defer { lock.unlock() }
        return lru.get(key)
    }

    func peek(for key: TranscriptCodeBlockKey) -> NSAttributedString? {
        lock.lock()
        defer { lock.unlock() }
        return lru.peek(key)
    }

    func store(_ attr: NSAttributedString, for key: TranscriptCodeBlockKey) {
        lock.lock()
        _ = lru.set(attr, for: key)
        lock.unlock()
    }

    func remove(_ key: TranscriptCodeBlockKey) {
        lock.lock()
        _ = lru.remove(key)
        lock.unlock()
    }
}

/// Bounded O(1) LRU cache for built assistant segments, per-segment heights, off-main parsed blocks, and highlighted code blocks.
/// Streaming updates replace the previous revision for the same `itemId` rather than filling slots with dead snapshots.
final class TranscriptRenderCache {
    @MainActor static let shared = TranscriptRenderCache()

    private struct RowKey: Hashable {
        let itemId: String, contentHash: UInt64, fontScale: TranscriptFontScale, isDark: Bool, accent: MacAccentPreset
    }
    private struct BlocksKey: Hashable {
        let itemId: String, contentHash: UInt64
    }
    private struct SegmentHeightKey: Hashable {
        let digest: UInt64, widthHalfPt: Int, fontScale: TranscriptFontScale
    }
    private struct ThinkingLayoutKey: Hashable {
        let itemId: String, widthHalfPt: Int, fontTenths: Int
    }
    private final class IncrementalThinkingMeasurer {
        var text: String
        var lastHeight: CGFloat
        let storage: NSTextStorage
        let layoutManager: NSLayoutManager
        let container: NSTextContainer

        init(width: CGFloat) {
            self.text = ""
            self.lastHeight = 0
            self.storage = NSTextStorage()
            self.layoutManager = NSLayoutManager()
            self.container = NSTextContainer(size: NSSize(width: max(40, width), height: CGFloat.greatestFiniteMagnitude))
            self.container.lineFragmentPadding = 0
            self.container.widthTracksTextView = false
            self.container.heightTracksTextView = false
            self.layoutManager.addTextContainer(self.container)
            self.storage.addLayoutManager(self.layoutManager)
        }
    }
    private let rowLRU: TranscriptLRUCache<RowKey, [TranscriptAssistantSegment]>
    private var activeRowKeyByItemId: [String: RowKey] = [:]
    private let parsedBlocksLRU: TranscriptLRUCache<BlocksKey, [FfiRenderedBlock]>
    private var activeBlocksKeyByItemId: [String: BlocksKey] = [:]
    private let codeLRU: TranscriptLRUCache<TranscriptCodeBlockKey, (NSAttributedString, CGFloat)>
    let preformattedCodeStore: TranscriptPreformattedCodeStore
    private var streamingCodeKeysByItemId: [String: Set<TranscriptCodeBlockKey>] = [:]
    let rawHighlights: TranscriptRawHighlightStore
    private let segmentHeightLRU: TranscriptLRUCache<SegmentHeightKey, CGFloat>
    let segmentAttributedStore: TranscriptSegmentAttributedStore
    private let thinkingLayoutLRU: TranscriptLRUCache<ThinkingLayoutKey, IncrementalThinkingMeasurer>
    private var thinkingKeysByItemId: [String: Set<ThinkingLayoutKey>] = [:]
    private(set) var segmentBoundingMeasureCount = 0
    var proseAttributedCacheHits: Int { segmentAttributedStore.hitCount }
    private(set) var incrementalThinkingMeasureAppendCount = 0

    init(maxRows: Int = 256, maxCodeBlocks: Int = 256) {
        self.rowLRU = TranscriptLRUCache(capacity: max(32, maxRows))
        self.parsedBlocksLRU = TranscriptLRUCache(capacity: max(32, maxRows))
        self.codeLRU = TranscriptLRUCache(capacity: max(32, maxCodeBlocks))
        self.preformattedCodeStore = TranscriptPreformattedCodeStore(capacity: max(32, maxCodeBlocks))
        self.rawHighlights = TranscriptRawHighlightStore(capacity: max(32, maxCodeBlocks))
        self.segmentHeightLRU = TranscriptLRUCache(capacity: max(128, maxRows * 4))
        self.segmentAttributedStore = TranscriptSegmentAttributedStore(capacity: max(256, maxRows * 4))
        self.thinkingLayoutLRU = TranscriptLRUCache(capacity: 16)
    }

    func cachedSegmentAttributed(for digest: UInt64) -> NSAttributedString? {
        segmentAttributedStore.get(for: digest)
    }

    func storeSegmentAttributed(_ attr: NSAttributedString, for digest: UInt64) {
        segmentAttributedStore.store(attr, for: digest)
    }

    func measureThinkingBodyHeight(
        itemId: String,
        body: String,
        width: CGFloat,
        fontSize: CGFloat,
        lineSpacing: CGFloat
    ) -> CGFloat {
        guard !body.isEmpty else { return 0 }
        let clampedW = max(40, width)
        let key = ThinkingLayoutKey(
            itemId: itemId,
            widthHalfPt: Int((clampedW * 2).rounded()),
            fontTenths: Int((fontSize * 10).rounded())
        )
        let font = NSFont.systemFont(ofSize: fontSize)
        if let measurer = thinkingLayoutLRU.get(key) {
            if measurer.text == body {
                return measurer.lastHeight
            }
            if !measurer.text.isEmpty && body.count > measurer.text.count && body.hasPrefix(measurer.text) {
                let suffix = String(body.dropFirst(measurer.text.count))
                measurer.storage.append(TranscriptRowRenderer.styledText(suffix, font: font, color: .secondaryLabelColor, lineSpacing: lineSpacing))
                measurer.text = body
                measurer.layoutManager.ensureLayout(for: measurer.container)
                let h = ceil(measurer.layoutManager.usedRect(for: measurer.container).height) + 2
                measurer.lastHeight = h
                incrementalThinkingMeasureAppendCount += 1
                return h
            }
            measurer.storage.setAttributedString(TranscriptRowRenderer.styledText(body, font: font, color: .secondaryLabelColor, lineSpacing: lineSpacing))
            measurer.text = body
            measurer.layoutManager.ensureLayout(for: measurer.container)
            let h = ceil(measurer.layoutManager.usedRect(for: measurer.container).height) + 2
            measurer.lastHeight = h
            return h
        }
        let measurer = IncrementalThinkingMeasurer(width: clampedW)
        measurer.storage.setAttributedString(TranscriptRowRenderer.styledText(body, font: font, color: .secondaryLabelColor, lineSpacing: lineSpacing))
        measurer.text = body
        measurer.layoutManager.ensureLayout(for: measurer.container)
        let h = ceil(measurer.layoutManager.usedRect(for: measurer.container).height) + 2
        measurer.lastHeight = h
        thinkingKeysByItemId[itemId, default: []].insert(key)
        if let evicted = thinkingLayoutLRU.set(measurer, for: key) {
            if var set = thinkingKeysByItemId[evicted.itemId] {
                set.remove(evicted)
                if set.isEmpty { thinkingKeysByItemId.removeValue(forKey: evicted.itemId) }
                else { thinkingKeysByItemId[evicted.itemId] = set }
            }
        }
        return h
    }

    var rowCount: Int { rowLRU.count }
    var codeCount: Int { codeLRU.count }
    var streamingMetadataCount: Int { streamingCodeKeysByItemId.count }

    func cachedRawHighlight(for key: TranscriptCodeHighlightKey) -> AttributedString? {
        rawHighlights.get(for: key)
    }

    func peekRawHighlight(for key: TranscriptCodeHighlightKey) -> AttributedString? {
        rawHighlights.peek(for: key)
    }

    func storeRawHighlight(_ value: AttributedString, for key: TranscriptCodeHighlightKey) {
        rawHighlights.store(value, for: key)
    }

    private func removeRawHighlight(_ key: TranscriptCodeHighlightKey) {
        rawHighlights.remove(key)
    }

    func seedPreparedContent(
        itemId: String,
        contentHash: UInt64,
        style: TranscriptRenderStyle? = nil,
        blocks: [FfiRenderedBlock]?,
        segments: [TranscriptAssistantSegment]? = nil,
        highlights: [TranscriptCodeHighlightKey: AttributedString],
        preformattedCode: [TranscriptCodeBlockKey: NSAttributedString] = [:],
        isStreaming: Bool = false
    ) {
        for (k, v) in highlights { storeRawHighlight(v, for: k) }
        for (k, v) in preformattedCode { preformattedCodeStore.store(v, for: k) }
        if let blocks {
            let bk = BlocksKey(itemId: itemId, contentHash: contentHash)
            if let prev = activeBlocksKeyByItemId[itemId], prev != bk {
                _ = parsedBlocksLRU.remove(prev)
            }
            if let evicted = parsedBlocksLRU.set(blocks, for: bk), activeBlocksKeyByItemId[evicted.itemId] == evicted {
                activeBlocksKeyByItemId.removeValue(forKey: evicted.itemId)
            }
            activeBlocksKeyByItemId[itemId] = bk
        }
        if let segments, let style {
            let rk = RowKey(itemId: itemId, contentHash: contentHash, fontScale: style.fontScale, isDark: style.isDark, accent: style.accentPreset)
            storeRowSegments(segments, for: rk, isStreaming: isStreaming)
        }
    }

    func parsedBlocks(itemId: String, contentHash: UInt64) -> [FfiRenderedBlock]? {
        parsedBlocksLRU.get(BlocksKey(itemId: itemId, contentHash: contentHash))
    }

    func hasCachedCodeHighlight(language: String?, normalizedCode: String, fontTenths: Int, isDark: Bool) -> Bool {
        let h = TranscriptRowDiff.hashString(normalizedCode)
        let ck = TranscriptCodeBlockKey(language: language, codeHash: h, fontTenths: fontTenths, isDark: isDark)
        if codeLRU.peek(ck) != nil || preformattedCodeStore.peek(for: ck) != nil {
            return true
        }
        return peekRawHighlight(for: TranscriptCodeHighlightKey(language: language, codeHash: h, isDark: isDark)) != nil
    }

    func hasPreparedContent(for entry: TranscriptRowEntry, style: TranscriptRenderStyle, expanded: Bool) -> Bool {
        switch TranscriptRowKind.classify(entry.row) {
        case .checkpoint, .user, .error, .thinking, .subagent, .notice, .workGroup:
            return true
        case .tool:
            guard expanded, entry.hasNonEmptyBody else { return true }
            let app = TranscriptRowRenderer.toolAppearance(for: entry.row)
            let norm = TranscriptRowRenderer.normalizeCodeLineEndings(TranscriptRowRenderer.combinedBody(for: entry.row))
            let tenths = Int((max(CGFloat(style.codeFontSize) - 0.5, 10) * 10).rounded())
            return hasCachedCodeHighlight(language: app.highlightLanguage, normalizedCode: norm, fontTenths: tenths, isDark: style.isDark)
        case .assistant:
            guard entry.hasNonEmptyBody else { return true }
            let tenths = Int((CGFloat(style.codeFontSize) * 10).rounded())
            let rk = RowKey(itemId: entry.itemId, contentHash: entry.contentHash, fontScale: style.fontScale, isDark: style.isDark, accent: style.accentPreset)
            if let segs = rowLRU.peek(rk) {
                for seg in segs {
                    if case .codeBlock(let lang, let code, _, _) = seg,
                       !hasCachedCodeHighlight(language: lang, normalizedCode: TranscriptRowRenderer.normalizeCodeLineEndings(code), fontTenths: tenths, isDark: style.isDark) {
                        return false
                    }
                }
                return true
            }
            return false
        }
    }

    func segmentHeight(for segment: TranscriptAssistantSegment, innerWidth: CGFloat, style: TranscriptRenderStyle) -> CGFloat {
        let M = TranscriptLayoutMetrics.self
        switch segment {
        case .codeBlock(_, _, let lines, _):
            return M.codeCardHeight(lineCount: lines, codeFontSize: CGFloat(style.codeFontSize), legacyScroller: style.legacyScrollers)
        case .thematicBreak:
            return M.thematicBreakHeight
        case .prose(let attr, let digest):
            let key = SegmentHeightKey(digest: digest, widthHalfPt: Int((innerWidth * 2).rounded()), fontScale: style.fontScale)
            if let cached = segmentHeightLRU.get(key) { return cached }
            segmentBoundingMeasureCount += 1
            let h = TranscriptRowRenderer.measureAttributedHeight(attr, width: innerWidth)
            _ = segmentHeightLRU.set(h, for: key)
            return h
        case .quote(let attr, let digest):
            let key = SegmentHeightKey(digest: digest, widthHalfPt: Int((innerWidth * 2).rounded()), fontScale: style.fontScale)
            if let cached = segmentHeightLRU.get(key) { return cached }
            segmentBoundingMeasureCount += 1
            let h = TranscriptRowRenderer.measureAttributedHeight(attr, width: max(60, innerWidth - M.quoteRailWidth - M.quoteRailGap)) + M.quotePaddingV * 2
            _ = segmentHeightLRU.set(h, for: key)
            return h
        }
    }

    func segments(
        for entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        build: () -> [TranscriptAssistantSegment]
    ) -> [TranscriptAssistantSegment] {
        let key = RowKey(itemId: entry.itemId, contentHash: entry.contentHash, fontScale: style.fontScale, isDark: style.isDark, accent: style.accentPreset)
        if let cached = rowLRU.get(key) { return cached }

        if Thread.isMainThread {
            TranscriptRowRenderer.mainThreadSegmentBuildCount += 1
        }
        let built = build()
        storeRowSegments(built, for: key, isStreaming: entry.row.streaming)
        return built
    }

    private func storeRowSegments(_ built: [TranscriptAssistantSegment], for key: RowKey, isStreaming: Bool) {
        if let prevKey = activeRowKeyByItemId[key.itemId], prevKey != key {
            _ = rowLRU.remove(prevKey)
        }
        let prevStreamingCodeKeys = streamingCodeKeysByItemId.removeValue(forKey: key.itemId)

        if let evicted = rowLRU.set(built, for: key), activeRowKeyByItemId[evicted.itemId] == evicted {
            activeRowKeyByItemId.removeValue(forKey: evicted.itemId)
            streamingCodeKeysByItemId.removeValue(forKey: evicted.itemId)
        }
        activeRowKeyByItemId[key.itemId] = key

        var currentCodeKeys = Set<TranscriptCodeBlockKey>()
        let fontTenths = key.fontScale.codeTenths
        for seg in built {
            if case .codeBlock(let lang, let code, _, _) = seg {
                let norm = TranscriptRowRenderer.normalizeCodeLineEndings(code)
                currentCodeKeys.insert(TranscriptCodeBlockKey(language: lang, codeHash: TranscriptRowDiff.hashString(norm), fontTenths: fontTenths, isDark: key.isDark))
            }
        }
        if let prevStreamingCodeKeys {
            for dead in prevStreamingCodeKeys where !currentCodeKeys.contains(dead) {
                _ = codeLRU.remove(dead)
                preformattedCodeStore.remove(dead)
                removeRawHighlight(TranscriptCodeHighlightKey(language: dead.language, codeHash: dead.codeHash, isDark: dead.isDark))
            }
        }
        if isStreaming && !currentCodeKeys.isEmpty {
            streamingCodeKeysByItemId[key.itemId] = currentCodeKeys
        }
    }

    func invalidate(itemId: String) {
        if let key = activeRowKeyByItemId.removeValue(forKey: itemId) {
            _ = rowLRU.remove(key)
        }
        if let bk = activeBlocksKeyByItemId.removeValue(forKey: itemId) {
            _ = parsedBlocksLRU.remove(bk)
        }
        if let codeKeys = streamingCodeKeysByItemId.removeValue(forKey: itemId) {
            for k in codeKeys {
                _ = codeLRU.remove(k)
                preformattedCodeStore.remove(k)
                removeRawHighlight(TranscriptCodeHighlightKey(language: k.language, codeHash: k.codeHash, isDark: k.isDark))
            }
        }
        if let tKeys = thinkingKeysByItemId.removeValue(forKey: itemId) {
            for k in tKeys { _ = thinkingLayoutLRU.remove(k) }
        }
    }

    func highlightedCode(
        _ code: String,
        language: String?,
        fontSize: CGFloat,
        style: TranscriptRenderStyle
    ) -> (attributed: NSAttributedString, measuredWidth: CGFloat) {
        let result = cachedOrPlaceholderCode(code, language: language, fontSize: fontSize, style: style, allowSyncHighlight: true)
        return (result.attributed, result.measuredWidth)
    }

    func cachedOrPlaceholderCode(
        _ code: String,
        language: String?,
        fontSize: CGFloat,
        style: TranscriptRenderStyle,
        allowSyncHighlight: Bool
    ) -> (attributed: NSAttributedString, measuredWidth: CGFloat, isPlaceholder: Bool) {
        let normalized = TranscriptRowRenderer.normalizeCodeLineEndings(code)
        let codeHash = TranscriptRowDiff.hashString(normalized)
        let key = TranscriptCodeBlockKey(
            language: language,
            codeHash: codeHash,
            fontTenths: Int((fontSize * 10).rounded()),
            isDark: style.isDark
        )
        if let cached = codeLRU.get(key) { return (cached.0, cached.1, false) }
        if let preformatted = preformattedCodeStore.get(for: key) {
            let width = TranscriptRowRenderer.measureSingleLineMaxWidth(preformatted)
            _ = codeLRU.set((preformatted, width), for: key)
            return (preformatted, width, false)
        }
        if let preHighlighted = cachedRawHighlight(for: TranscriptCodeHighlightKey(language: language, codeHash: codeHash, isDark: style.isDark)) {
            let attr = TranscriptRowRenderer.buildHighlightedCode(normalized, language: language, fontSize: fontSize, style: style, preHighlighted: preHighlighted)
            let width = TranscriptRowRenderer.measureSingleLineMaxWidth(attr)
            _ = codeLRU.set((attr, width), for: key)
            return (attr, width, false)
        }
        guard allowSyncHighlight else {
            let lineH = TranscriptLayoutMetrics.codeLineHeight(fontSize: fontSize)
            let para = NSMutableParagraphStyle(); para.minimumLineHeight = lineH; para.maximumLineHeight = lineH
            let fallbackColor = style.isDark
                ? NSColor(srgbRed: 0.85, green: 0.87, blue: 0.92, alpha: 1.0)
                : NSColor(srgbRed: 0.14, green: 0.16, blue: 0.20, alpha: 1.0)
            let preview = normalized.utf8.count > 16_384 ? String(normalized.prefix(16_384)) : normalized
            let plain = NSAttributedString(
                string: preview,
                attributes: [
                    .font: NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular),
                    .foregroundColor: fallbackColor,
                    .paragraphStyle: para,
                ]
            )
            return (plain, max(160, CGFloat(min(120, preview.count)) * fontSize * 0.62), true)
        }
        let attr = TranscriptRowRenderer.buildHighlightedCode(normalized, language: language, fontSize: fontSize, style: style, preHighlighted: nil)
        let width = TranscriptRowRenderer.measureSingleLineMaxWidth(attr)
        _ = codeLRU.set((attr, width), for: key)
        return (attr, width, false)
    }
}

/// O(1) bounded prefix-sampled metrics stored lazily on `TranscriptRowEntry` so cold thread opens never scan full bodies on the main thread.
struct TranscriptRowEstimateMetrics {
    static let maxTextSampleBytes = 512
    static let maxDetailSampleBytes = 256
    static var sampleCallCount = 0
    static var totalSampledBytes = 0
    static var maxBytesScannedSingleRow = 0

    let utf8Length: Int
    let displayColumns: Int
    let newlineCount: Int
    let codeBlockCount: Int
    let hasNonEmptyBody: Bool

    static func containsNonWhitespace(_ row: FfiTranscriptRow) -> Bool {
        func check(_ text: String?) -> Bool {
            guard let text else { return false }
            var inspected = 0
            for b in text.utf8 {
                if b != 0x20 && b != 0x09 && b != 0x0a && b != 0x0d {
                    return true
                }
                inspected += 1
                if inspected >= maxTextSampleBytes {
                    return text.utf8.count > inspected
                }
            }
            return false
        }
        return check(row.text) || check(row.detail)
    }

    static func compute(for row: FfiTranscriptRow) -> TranscriptRowEstimateMetrics {
        sampleCallCount += 1
        var totalBytes = 0, sampledBytes = 0, totalCols = 0, totalNewlines = 0, totalFences = 0
        var nonEmpty = false

        func sample(_ text: String?, limit: Int) {
            guard let text else { return }
            let len = text.utf8.count
            guard len > 0 else { return }
            totalBytes += len
            var seen = 0, cols = 0, newlines = 0, fences = 0
            var atLineStart = true
            var leadingBackticks = 0
            for b in text.utf8 {
                seen += 1
                if b == 0x0a {
                    newlines += 1
                    atLineStart = true
                    leadingBackticks = 0
                } else if b != 0x0d {
                    if b != 0x20 && b != 0x09 { nonEmpty = true }
                    if atLineStart {
                        if b == 0x20 || b == 0x09 {
                            if leadingBackticks > 0 { atLineStart = false }
                        } else if b == 0x60 {
                            leadingBackticks += 1
                            if leadingBackticks == 3 {
                                fences += 1
                                atLineStart = false
                            }
                        } else {
                            atLineStart = false
                        }
                    }
                    if b < 0x80 {
                        cols += 1
                    } else if (b & 0xc0) != 0x80 {
                        cols += b >= 0xe0 ? 2 : 1
                    }
                }
                if seen >= limit { break }
            }
            sampledBytes += seen
            if len <= seen {
                totalCols += cols
                totalNewlines += newlines
                totalFences += fences
            } else {
                let scale = Double(len) / Double(max(1, seen))
                totalCols += Int((Double(cols) * scale).rounded())
                totalNewlines += Int((Double(newlines) * scale).rounded())
                let scaledFences = Int((Double(fences) * scale).rounded())
                totalFences += min(16, max(fences, scaledFences))
            }
        }

        sample(row.text, limit: maxTextSampleBytes)
        if let detail = row.detail, !detail.isEmpty {
            if totalBytes > 0 { totalBytes += 2; totalCols += 2; totalNewlines += 2 }
            sample(detail, limit: maxDetailSampleBytes)
        }
        totalSampledBytes += sampledBytes
        if sampledBytes > maxBytesScannedSingleRow { maxBytesScannedSingleRow = sampledBytes }

        return TranscriptRowEstimateMetrics(
            utf8Length: totalBytes,
            displayColumns: totalCols,
            newlineCount: totalNewlines,
            codeBlockCount: totalFences / 2,
            hasNonEmptyBody: nonEmpty
        )
    }
}

struct TranscriptSubagentMeta: Equatable {
    let driver: String
    let childThreadId: String?
    let outcome: String
    let extraBody: String?
}

struct TranscriptWorkGroupInfo {
    struct MemberRef {
        weak var model: ObservableTranscriptRow<FfiTranscriptRow>?
        let version: UInt64
    }

    static var makeCallCount = 0

    let groupId: String
    let rows: [FfiTranscriptRow]
    let rowExactIds: Set<ExactItemID>
    let isTrailingLiveRun: Bool
    let isWorking: Bool
    let summaryText: String
    let durationLabel: String?
    let latestPreview: String?
    let isReasoningOnly: Bool
    let contentHash: UInt64
    let memberRefs: [MemberRef]?

    func matches(
        models: [ObservableTranscriptRow<FfiTranscriptRow>],
        isTrailingLiveRun: Bool
    ) -> Bool {
        guard self.isTrailingLiveRun == isTrailingLiveRun,
              let memberRefs,
              memberRefs.count == models.count else {
            return false
        }
        for i in 0..<models.count {
            let ref = memberRefs[i]
            let model = models[i]
            guard let existing = ref.model, existing === model, ref.version == model.contentVersion else {
                return false
            }
        }
        return true
    }

    /// Internal timeline items that Web skips in `deriveTimelineEntriesFromVisibleTurnItems`
    /// (`apps/web/src/session-logic.ts`), such as git checkpoints captured after a completed turn.
    static func isHiddenTimelineItemType(_ itemType: String) -> Bool {
        itemType == "checkpoint"
    }

    static func isWorkItemType(_ itemType: String) -> Bool {
        switch itemType {
        case "user_message",
             "assistant_message",
             "proposed_plan",
             "subagent",
             "notification",
             "thread_created",
             "fork",
             "error",
             "system_notice",
             "checkpoint",
             "__work_group__":
            return false
        default:
            return true
        }
    }

    static func make(rows: [FfiTranscriptRow], isTrailingLiveRun: Bool) -> TranscriptWorkGroupInfo {
        let hashes = rows.map { TranscriptRowDiff.contentHash(for: $0) }
        return makeInternal(rows: rows, rowHashes: hashes, memberRefs: nil, isTrailingLiveRun: isTrailingLiveRun)
    }

    static func make(
        models: [ObservableTranscriptRow<FfiTranscriptRow>],
        isTrailingLiveRun: Bool
    ) -> TranscriptWorkGroupInfo {
        var rows: [FfiTranscriptRow] = []
        var hashes: [UInt64] = []
        var refs: [MemberRef] = []
        rows.reserveCapacity(models.count)
        hashes.reserveCapacity(models.count)
        refs.reserveCapacity(models.count)
        for model in models {
            rows.append(model.row)
            hashes.append(TranscriptRowDiff.fastContentHash(for: model))
            refs.append(MemberRef(model: model, version: model.contentVersion))
        }
        return makeInternal(rows: rows, rowHashes: hashes, memberRefs: refs, isTrailingLiveRun: isTrailingLiveRun)
    }

    static func makeEntry(
        models: [ObservableTranscriptRow<FfiTranscriptRow>],
        isTrailingLiveRun: Bool
    ) -> TranscriptRowEntry {
        let info = TranscriptWorkGroupInfo.make(models: models, isTrailingLiveRun: isTrailingLiveRun)
        return makeSyntheticEntry(from: info)
    }

    private static func makeSyntheticEntry(from info: TranscriptWorkGroupInfo) -> TranscriptRowEntry {
        let first = info.rows[0]
        let synthetic = FfiTranscriptRow(
            position: first.position,
            itemId: info.groupId,
            itemType: "__work_group__",
            ordinal: first.ordinal,
            runId: first.runId,
            status: info.isWorking ? "running" : "completed",
            streaming: info.isWorking,
            title: info.summaryText,
            text: info.latestPreview,
            detail: info.durationLabel,
            createdAt: first.createdAt,
            updatedAt: info.rows.last?.updatedAt ?? first.updatedAt,
            contentDigest: info.contentHash
        )
        return TranscriptRowEntry(row: synthetic, contentHash: info.contentHash, workGroup: info)
    }

    private static func makeInternal(
        rows: [FfiTranscriptRow],
        rowHashes: [UInt64],
        memberRefs: [MemberRef]?,
        isTrailingLiveRun: Bool
    ) -> TranscriptWorkGroupInfo {
        makeCallCount += 1
        let first = rows[0]
        let groupId = "__wg__:\(first.itemId)"
        var exactIds = Set<ExactItemID>(minimumCapacity: rows.count)
        var isWorking = isTrailingLiveRun
        var toolCount = 0
        var commands = 0, edits = 0, reads = 0, searches = 0, others = 0
        var latestReasoningPreview: String?
        var latestToolLabel: String?
        var startDate: Date?
        var endDate: Date?

        var h: UInt64 = 0xcbf2_9ce4_8422_2325
        let prime: UInt64 = 0x0000_0100_0000_01b3
        h ^= isTrailingLiveRun ? 0x33 : 0x66; h &*= prime

        for (index, r) in rows.enumerated() {
            exactIds.insert(ExactItemID(r.itemId))
            let rowHash = rowHashes[index]
            var v = rowHash.littleEndian
            withUnsafeBytes(of: &v) { raw in for b in raw { h ^= UInt64(b); h &*= prime } }
            for b in r.itemId.utf8 { h ^= UInt64(b); h &*= prime }
            h ^= 0xfe; h &*= prime

            if !isWorking {
                if r.streaming {
                    isWorking = true
                } else {
                    let st = (r.status ?? "").lowercased()
                    if st == "running" || st == "pending" || st == "in_progress" || st == "inprogress" || st == "waiting" {
                        isWorking = true
                    }
                }
            }
            if startDate == nil, let iso = r.createdAt ?? r.updatedAt {
                startDate = TranscriptRowRenderer.parseISODate(iso)
            }
            if let iso = r.updatedAt ?? r.createdAt, let d = TranscriptRowRenderer.parseISODate(iso) {
                endDate = d
            }
            if r.itemType == "reasoning" {
                if let p = TranscriptRowRenderer.previewLine(for: r, maxCharacters: 160) {
                    latestReasoningPreview = p
                }
            } else if r.itemType != "checkpoint" {
                toolCount += 1
                let lower = (r.title ?? "").lowercased()
                if r.itemType == "command_execution" || lower.hasPrefix("ran ") {
                    commands += 1
                } else if r.itemType == "file_change" || lower.hasPrefix("edited ") || lower.hasPrefix("changed ") {
                    edits += 1
                } else if lower.hasPrefix("read ") || lower.hasPrefix("viewed ") {
                    reads += 1
                } else if r.itemType == "file_search" || r.itemType == "web_search" || lower.hasPrefix("searched ") {
                    searches += 1
                } else {
                    others += 1
                }
                latestToolLabel = TranscriptRowRenderer.toolAppearance(for: r).label
            }
        }

        h ^= h >> 30; h &*= 0xbf58_476d_1ce4_e5b9
        h ^= h >> 27; h &*= 0x94d0_49bb_1331_11eb
        h ^= h >> 31
        let digest = h == 0 ? 1 : h

        let durationSecs: Int? = {
            guard let startDate, let endDate else { return nil }
            return max(0, Int(endDate.timeIntervalSince(startDate)))
        }()
        let durationLabel: String? = durationSecs.flatMap { $0 >= 10 ? TranscriptRowRenderer.formatCompactDuration($0) : nil }

        let summaryText: String
        if isWorking {
            summaryText = rows.count > 1 ? "Working · \(rows.count) steps" : "Working"
        } else if toolCount == 0 {
            if let secs = durationSecs, secs >= 3 {
                summaryText = "Thought for \(TranscriptRowRenderer.formatCompactDuration(secs))"
            } else {
                summaryText = "Thought"
            }
        } else {
            var clauses: [String] = []
            if commands > 0 { clauses.append(commands == 1 ? "Ran 1 command" : "Ran \(commands) commands") }
            if edits > 0 {
                let verb = clauses.isEmpty ? "Changed" : "changed"
                clauses.append(edits == 1 ? "\(verb) 1 file" : "\(verb) \(edits) files")
            }
            if reads > 0 {
                let verb = clauses.isEmpty ? "Read" : "read"
                clauses.append(reads == 1 ? "\(verb) 1 file" : "\(verb) \(reads) files")
            }
            if searches > 0 {
                let verb = clauses.isEmpty ? "Ran" : "ran"
                clauses.append(searches == 1 ? "\(verb) 1 search" : "\(verb) \(searches) searches")
            }
            if others > 0 {
                if clauses.isEmpty { clauses.append(others == 1 ? "Used 1 tool" : "Used \(others) tools") }
                else if others == 1 { clauses.append("used 1 tool") }
                else { clauses.append("performed \(others) other actions") }
            }
            switch clauses.count {
            case 0: summaryText = "Worked"
            case 1: summaryText = clauses[0]
            case 2: summaryText = "\(clauses[0]) and \(clauses[1])"
            default: summaryText = "\(clauses.dropLast().joined(separator: ", ")), and \(clauses.last!)"
            }
        }

        let latestPreview = latestToolLabel ?? latestReasoningPreview
        return TranscriptWorkGroupInfo(
            groupId: groupId,
            rows: rows,
            rowExactIds: exactIds,
            isTrailingLiveRun: isTrailingLiveRun,
            isWorking: isWorking,
            summaryText: summaryText,
            durationLabel: durationLabel,
            latestPreview: latestPreview,
            isReasoningOnly: toolCount == 0,
            contentHash: digest,
            memberRefs: memberRefs
        )
    }

    static func buildEntries(from rawRows: [FfiTranscriptRow], isThreadRunLive: Bool) -> [TranscriptRowEntry] {
        var result: [TranscriptRowEntry] = []
        result.reserveCapacity(rawRows.count)
        var pending: [FfiTranscriptRow] = []

        func flushPending(isTrailing: Bool) {
            guard !pending.isEmpty else { return }
            let info = TranscriptWorkGroupInfo.make(rows: pending, isTrailingLiveRun: isTrailing && isThreadRunLive)
            result.append(makeSyntheticEntry(from: info))
            pending.removeAll(keepingCapacity: true)
        }

        for row in rawRows {
            if isHiddenTimelineItemType(row.itemType) {
                continue
            }
            if isWorkItemType(row.itemType) {
                pending.append(row)
            } else {
                flushPending(isTrailing: false)
                result.append(TranscriptRowEntry(row: row))
            }
        }
        flushPending(isTrailing: true)
        return result
    }

    static func buildEntries(
        from models: [ObservableTranscriptRow<FfiTranscriptRow>],
        reusing previousEntries: [TranscriptRowEntry] = [],
        isThreadRunLive: Bool
    ) -> [TranscriptRowEntry] {
        buildEntriesWithMapping(
            from: models,
            reusing: previousEntries,
            groupWorkItems: true,
            isThreadRunLive: isThreadRunLive
        ).entries
    }

    static func buildEntriesWithMapping(
        from models: [ObservableTranscriptRow<FfiTranscriptRow>],
        reusing previousEntries: [TranscriptRowEntry],
        groupWorkItems: Bool,
        isThreadRunLive: Bool
    ) -> (entries: [TranscriptRowEntry], entryIndexByRawIndex: [Int], rawRangeByEntryIndex: [Range<Int>]) {
        var result: [TranscriptRowEntry] = []
        result.reserveCapacity(models.count)
        var entryIndexByRawIndex = [Int](repeating: -1, count: models.count)
        var rawRangeByEntryIndex: [Range<Int>] = []
        rawRangeByEntryIndex.reserveCapacity(models.count)

        var prevCursor = 0
        var prevById: [String: TranscriptRowEntry]?

        func lookupPrevious(itemId: String) -> TranscriptRowEntry? {
            if prevCursor < previousEntries.count, previousEntries[prevCursor].itemId == itemId {
                let entry = previousEntries[prevCursor]
                prevCursor += 1
                return entry
            }
            if previousEntries.isEmpty { return nil }
            if prevById == nil {
                var map: [String: TranscriptRowEntry] = [:]
                map.reserveCapacity(previousEntries.count)
                for entry in previousEntries {
                    map[entry.itemId] = entry
                }
                prevById = map
            }
            return prevById?[itemId]
        }

        if !groupWorkItems {
            for (rawIdx, model) in models.enumerated() {
                let entryIdx = result.count
                if let prev = lookupPrevious(itemId: model.itemId),
                   prev.workGroup == nil,
                   TranscriptRowDiff.isUnchanged(prev, model) {
                    result.append(prev)
                } else {
                    result.append(TranscriptRowEntry(model: model))
                }
                entryIndexByRawIndex[rawIdx] = entryIdx
                rawRangeByEntryIndex.append(rawIdx..<(rawIdx + 1))
            }
            return (result, entryIndexByRawIndex, rawRangeByEntryIndex)
        }

        var pendingModels: [ObservableTranscriptRow<FfiTranscriptRow>] = []
        var pendingRawIndices: [Int] = []

        func flushPending(isTrailing: Bool) {
            guard !pendingModels.isEmpty else { return }
            let entryIdx = result.count
            let groupId = "__wg__:\(pendingModels[0].itemId)"
            let trailingLive = isTrailing && isThreadRunLive
            if let prev = lookupPrevious(itemId: groupId),
               let wg = prev.workGroup,
               wg.matches(models: pendingModels, isTrailingLiveRun: trailingLive) {
                result.append(prev)
            } else {
                result.append(makeEntry(models: pendingModels, isTrailingLiveRun: trailingLive))
            }
            let startRaw = pendingRawIndices[0]
            let endRaw = pendingRawIndices[pendingRawIndices.count - 1] + 1
            for rawIdx in pendingRawIndices {
                entryIndexByRawIndex[rawIdx] = entryIdx
            }
            rawRangeByEntryIndex.append(startRaw..<endRaw)
            pendingModels.removeAll(keepingCapacity: true)
            pendingRawIndices.removeAll(keepingCapacity: true)
        }

        for (rawIdx, model) in models.enumerated() {
            let itemType = model.row.itemType
            if isHiddenTimelineItemType(itemType) {
                continue
            }
            if isWorkItemType(itemType) {
                pendingModels.append(model)
                pendingRawIndices.append(rawIdx)
            } else {
                flushPending(isTrailing: false)
                let entryIdx = result.count
                if let prev = lookupPrevious(itemId: model.itemId),
                   prev.workGroup == nil,
                   TranscriptRowDiff.isUnchanged(prev, model) {
                    result.append(prev)
                } else {
                    result.append(TranscriptRowEntry(model: model))
                }
                entryIndexByRawIndex[rawIdx] = entryIdx
                rawRangeByEntryIndex.append(rawIdx..<(rawIdx + 1))
            }
        }
        flushPending(isTrailing: true)
        return (result, entryIndexByRawIndex, rawRangeByEntryIndex)
    }
}

final class TranscriptRowEntry {
    let row: FfiTranscriptRow
    let contentHash: UInt64
    let hasNonEmptyBody: Bool
    let workGroup: TranscriptWorkGroupInfo?
    weak var observableRow: ObservableTranscriptRow<FfiTranscriptRow>?
    let observableVersion: UInt64
    private var cachedMetrics: TranscriptRowEstimateMetrics?
    var itemId: String { row.itemId }

    var metrics: TranscriptRowEstimateMetrics {
        if let cachedMetrics { return cachedMetrics }
        let computed = TranscriptRowEstimateMetrics.compute(for: row)
        cachedMetrics = computed
        return computed
    }

    init(
        row: FfiTranscriptRow,
        contentHash: UInt64? = nil,
        metrics: TranscriptRowEstimateMetrics? = nil,
        observableRow: ObservableTranscriptRow<FfiTranscriptRow>? = nil,
        observableVersion: UInt64 = 0,
        workGroup: TranscriptWorkGroupInfo? = nil
    ) {
        self.row = row
        self.workGroup = workGroup
        if let contentHash {
            self.contentHash = contentHash
        } else if row.contentDigest != 0 {
            self.contentHash = row.contentDigest
        } else {
            self.contentHash = TranscriptRowDiff.contentHash(for: row)
        }
        self.observableRow = observableRow
        self.observableVersion = observableVersion
        self.cachedMetrics = metrics
        self.hasNonEmptyBody = workGroup != nil || (metrics?.hasNonEmptyBody ?? TranscriptRowEstimateMetrics.containsNonWhitespace(row))
    }

    convenience init(model: ObservableTranscriptRow<FfiTranscriptRow>) {
        let fastHash: UInt64? =
            model.row.contentDigest != 0
            ? model.row.contentDigest
            : (model.ephemeralContentHash != 0 ? model.ephemeralContentHash : nil)
        self.init(
            row: model.row,
            contentHash: fastHash,
            observableRow: model,
            observableVersion: model.contentVersion
        )
    }

    func contains(exactId: ExactItemID) -> Bool {
        if ExactItemID(row.itemId) == exactId { return true }
        return workGroup?.rowExactIds.contains(exactId) == true
    }
}

enum TranscriptRowChangeSet: Equatable {
    case noChange
    case reloadAll
    case incremental(removed: IndexSet, inserted: IndexSet, updated: IndexSet)
}

enum TranscriptRowDiff {
    static func hashString(_ s: String) -> UInt64 {
        var h: UInt64 = 0xcbf29ce484222325
        for b in s.utf8 { h ^= UInt64(b); h &*= 0x100000001b3 }
        return h
    }

    static func contentHash(for row: FfiTranscriptRow) -> UInt64 {
        if row.contentDigest != 0 { return row.contentDigest }
        return computeContentDigest(
            itemType: row.itemType,
            status: row.status,
            streaming: row.streaming,
            title: row.title,
            text: row.text,
            detail: row.detail
        )
    }

    static func fastContentHash(for model: ObservableTranscriptRow<FfiTranscriptRow>) -> UInt64 {
        if model.row.contentDigest != 0 { return model.row.contentDigest }
        if model.ephemeralContentHash != 0 { return model.ephemeralContentHash }
        return contentHash(for: model.row)
    }

    static var computeContentDigestCallCount = 0

    static func computeContentDigest(
        itemType: String,
        status: String?,
        streaming: Bool,
        title: String?,
        text: String?,
        detail: String?
    ) -> UInt64 {
        computeContentDigestCallCount += 1
        var h: UInt64 = 0xcbf2_9ce4_8422_2325
        let prime: UInt64 = 0x0000_0100_0000_01b3
        func mix(_ bytes: String.UTF8View) {
            var len = UInt64(bytes.count).littleEndian
            withUnsafeBytes(of: &len) { raw in
                for b in raw { h ^= UInt64(b); h &*= prime }
            }
            for b in bytes { h ^= UInt64(b); h &*= prime }
            h ^= 0xff; h &*= prime
        }
        func mixOpt(_ v: String?) {
            if let v {
                h ^= 1; h &*= prime
                mix(v.utf8)
            } else {
                h ^= 0; h &*= prime
            }
        }
        mix(itemType.utf8)
        mixOpt(status)
        h ^= streaming ? 0x55 : 0xaa; h &*= prime
        mixOpt(title)
        mixOpt(text)
        mixOpt(detail)
        h ^= h >> 30; h &*= 0xbf58_476d_1ce4_e5b9
        h ^= h >> 27; h &*= 0x94d0_49bb_1331_11eb
        h ^= h >> 31
        return h == 0 ? 1 : h
    }

    static var visualFallbackCompareCount = 0

    static func visuallyEqual(_ a: FfiTranscriptRow, _ b: FfiTranscriptRow) -> Bool {
        visualFallbackCompareCount += 1
        return a.itemId == b.itemId && a.itemType == b.itemType && a.streaming == b.streaming
            && a.status == b.status && a.title == b.title && a.text == b.text && a.detail == b.detail
    }

    static func isUnchanged(_ old: TranscriptRowEntry, _ new: FfiTranscriptRow) -> Bool {
        guard old.itemId == new.itemId else { return false }
        if new.contentDigest != 0 {
            return old.contentHash == new.contentDigest
        }
        return visuallyEqual(old.row, new)
    }

    static func isUnchanged(_ old: TranscriptRowEntry, _ model: ObservableTranscriptRow<FfiTranscriptRow>) -> Bool {
        if let oldModel = old.observableRow, oldModel === model {
            if old.observableVersion == model.contentVersion {
                return true
            }
            if model.row.contentDigest == 0 && model.ephemeralContentHash != 0 {
                return old.contentHash == model.ephemeralContentHash
            }
        }
        return isUnchanged(old, model.row)
    }

    static func diff(
        from old: [TranscriptRowEntry],
        to models: [ObservableTranscriptRow<FfiTranscriptRow>]
    ) -> (entries: [TranscriptRowEntry], changes: TranscriptRowChangeSet) {
        if old.isEmpty && models.isEmpty { return ([], .noChange) }
        if old.isEmpty || models.isEmpty {
            return (models.map { TranscriptRowEntry(model: $0) }, .reloadAll)
        }
        if models.count >= old.count {
            var updated = IndexSet()
            var next: [TranscriptRowEntry] = []
            next.reserveCapacity(models.count)
            var prefixIdsMatch = true
            for i in 0..<old.count {
                if old[i].itemId != models[i].itemId {
                    prefixIdsMatch = false
                    break
                }
                if isUnchanged(old[i], models[i]) {
                    next.append(old[i])
                } else {
                    updated.insert(i)
                    next.append(TranscriptRowEntry(model: models[i]))
                }
            }
            if prefixIdsMatch {
                for i in old.count..<models.count { next.append(TranscriptRowEntry(model: models[i])) }
                let inserted = models.count > old.count ? IndexSet(integersIn: old.count..<models.count) : IndexSet()
                return (next, inserted.isEmpty && updated.isEmpty ? .noChange : .incremental(removed: IndexSet(), inserted: inserted, updated: updated))
            }
        }
        let oldIds = old.map(\.itemId), newIds = models.map(\.itemId)
        if Set(oldIds).count != oldIds.count || Set(newIds).count != newIds.count {
            return (models.map { TranscriptRowEntry(model: $0) }, .reloadAll)
        }
        var removed = IndexSet(), inserted = IndexSet()
        for change in newIds.difference(from: oldIds) {
            switch change {
            case .remove(let offset, _, _): removed.insert(offset)
            case .insert(let offset, _, _): inserted.insert(offset)
            }
        }
        if removed.count + inserted.count > max(64, max(old.count, models.count) / 2) {
            let oldById = Dictionary(uniqueKeysWithValues: old.map { ($0.itemId, $0) })
            let next = models.map { model -> TranscriptRowEntry in
                if let prev = oldById[model.itemId], isUnchanged(prev, model) { return prev }
                return TranscriptRowEntry(model: model)
            }
            return (next, .reloadAll)
        }
        var next: [TranscriptRowEntry] = [], updated = IndexSet(), oldIdx = 0
        next.reserveCapacity(models.count)
        for newIdx in 0..<models.count {
            if inserted.contains(newIdx) { next.append(TranscriptRowEntry(model: models[newIdx])); continue }
            while oldIdx < old.count && removed.contains(oldIdx) { oldIdx += 1 }
            if oldIdx < old.count, isUnchanged(old[oldIdx], models[newIdx]) { next.append(old[oldIdx]) }
            else { updated.insert(newIdx); next.append(TranscriptRowEntry(model: models[newIdx])) }
            oldIdx += 1
        }
        return (next, removed.isEmpty && inserted.isEmpty && updated.isEmpty ? .noChange : .incremental(removed: removed, inserted: inserted, updated: updated))
    }

    static func diff(
        from old: [TranscriptRowEntry],
        to new: [FfiTranscriptRow]
    ) -> (entries: [TranscriptRowEntry], changes: TranscriptRowChangeSet) {
        if old.isEmpty && new.isEmpty { return ([], .noChange) }
        if old.isEmpty || new.isEmpty {
            return (new.map { TranscriptRowEntry(row: $0) }, .reloadAll)
        }

        if new.count >= old.count {
            var updated = IndexSet()
            var next: [TranscriptRowEntry] = []
            next.reserveCapacity(new.count)
            var prefixIdsMatch = true
            for i in 0..<old.count {
                if old[i].itemId != new[i].itemId {
                    prefixIdsMatch = false
                    break
                }
                if isUnchanged(old[i], new[i]) {
                    next.append(old[i])
                } else {
                    updated.insert(i)
                    next.append(TranscriptRowEntry(row: new[i]))
                }
            }
            if prefixIdsMatch {
                for i in old.count..<new.count { next.append(TranscriptRowEntry(row: new[i])) }
                let inserted = new.count > old.count ? IndexSet(integersIn: old.count..<new.count) : IndexSet()
                return (next, inserted.isEmpty && updated.isEmpty ? .noChange : .incremental(removed: IndexSet(), inserted: inserted, updated: updated))
            }
        }

        let oldIds = old.map(\.itemId), newIds = new.map(\.itemId)
        if Set(oldIds).count != oldIds.count || Set(newIds).count != newIds.count {
            return (new.map { TranscriptRowEntry(row: $0) }, .reloadAll)
        }

        var removed = IndexSet(), inserted = IndexSet()
        for change in newIds.difference(from: oldIds) {
            switch change {
            case .remove(let offset, _, _): removed.insert(offset)
            case .insert(let offset, _, _): inserted.insert(offset)
            }
        }
        if removed.count + inserted.count > max(64, max(old.count, new.count) / 2) {
            let oldById = Dictionary(uniqueKeysWithValues: old.map { ($0.itemId, $0) })
            let next = new.map { row -> TranscriptRowEntry in
                if let prev = oldById[row.itemId], isUnchanged(prev, row) { return prev }
                return TranscriptRowEntry(row: row)
            }
            return (next, .reloadAll)
        }

        var next: [TranscriptRowEntry] = [], updated = IndexSet(), oldIdx = 0
        next.reserveCapacity(new.count)
        for newIdx in 0..<new.count {
            if inserted.contains(newIdx) { next.append(TranscriptRowEntry(row: new[newIdx])); continue }
            while oldIdx < old.count && removed.contains(oldIdx) { oldIdx += 1 }
            if oldIdx < old.count, isUnchanged(old[oldIdx], new[newIdx]) { next.append(old[oldIdx]) }
            else { updated.insert(newIdx); next.append(TranscriptRowEntry(row: new[newIdx])) }
            oldIdx += 1
        }
        return (next, removed.isEmpty && inserted.isEmpty && updated.isEmpty ? .noChange : .incremental(removed: removed, inserted: inserted, updated: updated))
    }

    static func diffEntries(
        from old: [TranscriptRowEntry],
        to proposed: [TranscriptRowEntry]
    ) -> (entries: [TranscriptRowEntry], changes: TranscriptRowChangeSet) {
        if old.isEmpty && proposed.isEmpty { return ([], .noChange) }
        if old.isEmpty || proposed.isEmpty {
            return (proposed, .reloadAll)
        }

        func entriesEqual(_ a: TranscriptRowEntry, _ b: TranscriptRowEntry) -> Bool {
            guard a.itemId == b.itemId else { return false }
            if let om = a.observableRow, let nm = b.observableRow, om === nm, a.observableVersion == b.observableVersion {
                return true
            }
            if a.workGroup != nil || b.workGroup != nil {
                return a.contentHash == b.contentHash
            }
            return isUnchanged(a, b.row)
        }

        if proposed.count >= old.count {
            var updated = IndexSet()
            var next: [TranscriptRowEntry] = []
            next.reserveCapacity(proposed.count)
            var prefixIdsMatch = true
            for i in 0..<old.count {
                if old[i].itemId != proposed[i].itemId {
                    prefixIdsMatch = false
                    break
                }
                if entriesEqual(old[i], proposed[i]) {
                    next.append(old[i])
                } else {
                    updated.insert(i)
                    next.append(proposed[i])
                }
            }
            if prefixIdsMatch {
                for i in old.count..<proposed.count { next.append(proposed[i]) }
                let inserted = proposed.count > old.count ? IndexSet(integersIn: old.count..<proposed.count) : IndexSet()
                return (next, inserted.isEmpty && updated.isEmpty ? .noChange : .incremental(removed: IndexSet(), inserted: inserted, updated: updated))
            }
        }

        let oldIds = old.map(\.itemId), newIds = proposed.map(\.itemId)
        if Set(oldIds).count != oldIds.count || Set(newIds).count != newIds.count {
            return (proposed, .reloadAll)
        }
        var removed = IndexSet(), inserted = IndexSet()
        for change in newIds.difference(from: oldIds) {
            switch change {
            case .remove(let offset, _, _): removed.insert(offset)
            case .insert(let offset, _, _): inserted.insert(offset)
            }
        }
        if removed.count + inserted.count > max(64, max(old.count, proposed.count) / 2) {
            let oldById = Dictionary(uniqueKeysWithValues: old.map { ($0.itemId, $0) })
            let next = proposed.map { cand -> TranscriptRowEntry in
                if let prev = oldById[cand.itemId], entriesEqual(prev, cand) { return prev }
                return cand
            }
            return (next, .reloadAll)
        }

        var next: [TranscriptRowEntry] = [], updated = IndexSet(), oldIdx = 0
        next.reserveCapacity(proposed.count)
        for newIdx in 0..<proposed.count {
            if inserted.contains(newIdx) { next.append(proposed[newIdx]); continue }
            while oldIdx < old.count && removed.contains(oldIdx) { oldIdx += 1 }
            if oldIdx < old.count, entriesEqual(old[oldIdx], proposed[newIdx]) { next.append(old[oldIdx]) }
            else { updated.insert(newIdx); next.append(proposed[newIdx]) }
            oldIdx += 1
        }
        return (next, removed.isEmpty && inserted.isEmpty && updated.isEmpty ? .noChange : .incremental(removed: removed, inserted: inserted, updated: updated))
    }
}

struct TranscriptTailFollowState: Equatable {
    static let bottomThreshold: CGFloat = 48
    private(set) var isPinnedToBottom = true
    private(set) var hasInitializedScroll = false

    static func isNearBottom(visibleMaxY: CGFloat, documentHeight: CGFloat, viewportHeight: CGFloat, bottomInset: CGFloat = 0) -> Bool {
        let effectiveBottom = documentHeight + bottomInset
        return effectiveBottom <= viewportHeight + 1 || (effectiveBottom - visibleMaxY) <= bottomThreshold
    }

    @discardableResult
    mutating func observeScroll(
        visibleMaxY: CGFloat,
        documentHeight: CGFloat,
        viewportHeight: CGFloat,
        bottomInset: CGFloat = 0,
        isProgrammaticScroll: Bool,
        movedUp: Bool = false,
        movedDown: Bool = false
    ) -> Bool {
        guard !isProgrammaticScroll else { return false }
        let effectiveBottom = documentHeight + bottomInset
        let distanceFromBottom = effectiveBottom - visibleMaxY
        let fitsInViewport = effectiveBottom <= viewportHeight + 1
        let nextPinned: Bool
        if fitsInViewport || distanceFromBottom <= 1.5 {
            nextPinned = true
        } else if movedUp {
            nextPinned = false
        } else if isPinnedToBottom || movedDown {
            nextPinned = distanceFromBottom <= Self.bottomThreshold
        } else {
            nextPinned = false
        }
        guard nextPinned != isPinnedToBottom else { return false }
        isPinnedToBottom = nextPinned
        return true
    }

    @discardableResult mutating func pinToBottom() -> Bool { let c = !isPinnedToBottom; isPinnedToBottom = true; return c }
    mutating func unpinForRestoredAnchor() { isPinnedToBottom = false; hasInitializedScroll = true }
    mutating func markInitialScrollDone() { hasInitializedScroll = true }
    mutating func resetForThreadSwitch() { isPinnedToBottom = true; hasInitializedScroll = false }
}

enum TranscriptRowKind: String {
    case user = "TranscriptUserCell", assistant = "TranscriptAssistantCell", thinking = "TranscriptThinkingCell"
    case tool = "TranscriptToolCell", checkpoint = "TranscriptCheckpointCell", error = "TranscriptErrorCell"
    case subagent = "TranscriptSubagentCell", notice = "TranscriptNoticeCell", workGroup = "TranscriptWorkGroupCell"

    var identifier: NSUserInterfaceItemIdentifier { NSUserInterfaceItemIdentifier(rawValue) }

    static func classify(_ row: FfiTranscriptRow) -> TranscriptRowKind {
        switch row.itemType {
        case "__work_group__": return .workGroup
        case "user_message": return .user
        case "assistant_message", "proposed_plan": return .assistant
        case "reasoning": return .thinking
        case "subagent": return .subagent
        case "notification":
            return (row.detail ?? "").hasPrefix("__subagent__:") ? .subagent : .notice
        case "thread_created", "fork", "system_notice":
            return .notice
        case "command_execution", "file_change": return .tool
        case "checkpoint": return .checkpoint
        case "error": return .error
        default: return ((row.text?.isEmpty == false) || (row.detail?.isEmpty == false)) ? .tool : .checkpoint
        }
    }
}

struct TranscriptToolAppearance {
    let symbol: String, iconColor: NSColor, label: String, fileStyle: FileTypeStyle?, highlightLanguage: String?
}

enum TranscriptRowRenderer {
    nonisolated(unsafe) static var mainThreadSyntaxHighlightCount = 0
    nonisolated(unsafe) static var mainThreadSegmentBuildCount = 0
    static var lastPreviewScanChars = 0

    nonisolated static func italicFont(from base: NSFont) -> NSFont {
        let desc = base.fontDescriptor.withSymbolicTraits(base.fontDescriptor.symbolicTraits.union(.italic))
        return NSFont(descriptor: desc, size: base.pointSize) ?? base
    }

    nonisolated static func normalizeCodeLineEndings(_ code: String) -> String {
        code.contains("\r")
            ? code.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            : code
    }

    static func combinedBody(for row: FfiTranscriptRow) -> String {
        var combined = row.text ?? ""
        if let detail = row.detail, !detail.isEmpty {
            if !combined.isEmpty { combined += "\n\n" }
            combined += detail
        }
        return combined
    }

    static func firstNonEmptyLine(of text: String, maxCharacters: Int = 240) -> String? {
        var idx = text.startIndex
        let end = text.endIndex
        var scanned = 0
        while idx < end {
            while idx < end, text[idx].isWhitespace || text[idx].isNewline {
                text.formIndex(after: &idx)
                scanned += 1
            }
            guard idx < end else { lastPreviewScanChars = scanned; return nil }
            let lineStart = idx
            var lastNonSpace = idx
            var count = 0
            while idx < end, !text[idx].isNewline {
                if !text[idx].isWhitespace {
                    lastNonSpace = text.index(after: idx)
                }
                text.formIndex(after: &idx)
                scanned += 1
                count += 1
                if count >= maxCharacters {
                    lastPreviewScanChars = scanned
                    return String(text[lineStart..<idx])
                }
            }
            if lastNonSpace > lineStart {
                lastPreviewScanChars = scanned
                return String(text[lineStart..<lastNonSpace])
            }
        }
        lastPreviewScanChars = scanned
        return nil
    }

    static func previewLine(for row: FfiTranscriptRow, maxCharacters: Int = 240) -> String? {
        if let text = row.text, let first = meaningfulPreviewLine(of: text, maxCharacters: maxCharacters) {
            return first
        }
        if let detail = row.detail, let first = meaningfulPreviewLine(of: detail, maxCharacters: maxCharacters) {
            return first
        }
        return nil
    }

    private static func meaningfulPreviewLine(of text: String, maxCharacters: Int) -> String? {
        guard let first = firstNonEmptyLine(of: text, maxCharacters: maxCharacters) else { return nil }
        if first != "{" && first != "[" { return first }
        // Legacy cached dynamic_tool rows may still hold pretty-printed JSON starting with `{`.
        // Skip the opening brace line so inline previews never render a lone `{`.
        var idx = text.startIndex
        let end = text.endIndex
        var scanned = 0
        while idx < end, scanned < 512 {
            while idx < end, text[idx].isWhitespace || text[idx].isNewline {
                text.formIndex(after: &idx)
                scanned += 1
            }
            guard idx < end else { return nil }
            let lineStart = idx
            var lastNonSpace = idx
            var count = 0
            while idx < end, !text[idx].isNewline {
                if !text[idx].isWhitespace {
                    lastNonSpace = text.index(after: idx)
                }
                text.formIndex(after: &idx)
                scanned += 1
                count += 1
                if count >= maxCharacters { break }
            }
            if lastNonSpace > lineStart {
                let candidate = String(text[lineStart..<lastNonSpace])
                if candidate != "{" && candidate != "[" && candidate != "}" && candidate != "]" {
                    let cleaned = candidate
                        .trimmingCharacters(in: CharacterSet(charactersIn: ","))
                        .replacingOccurrences(of: "\"", with: "")
                    if !cleaned.isEmpty { return cleaned }
                }
            }
        }
        return nil
    }

    static func workStepCanExpand(_ row: FfiTranscriptRow) -> Bool {
        if let t = row.text, !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        if let d = row.detail, !d.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        return row.itemType == "dynamic_tool" || row.itemType == "command_execution"
    }

    static func workStepNeedsHydration(_ row: FfiTranscriptRow) -> Bool {
        row.itemType == "dynamic_tool" || row.itemType == "command_execution"
    }

    private static let workStepOutputMarker = "\n\n── Output ──\n"

    static func workStepBodyText(
        for row: FfiTranscriptRow,
        hydrated: FfiTurnItemDetail?,
        isLoading: Bool
    ) -> String {
        let rawText = (hydrated?.text ?? row.text)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawDetail = (hydrated?.detail ?? row.detail)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var combined: String
        if !rawText.isEmpty && !rawDetail.isEmpty && rawText != rawDetail {
            combined = "\(rawText)\(workStepOutputMarker)\(rawDetail)"
        } else if !rawText.isEmpty {
            combined = rawText
        } else {
            combined = rawDetail
        }
        if isLoading {
            if combined.isEmpty {
                return "Loading…"
            } else if rawDetail.isEmpty && workStepNeedsHydration(row) {
                combined += "\(workStepOutputMarker)Loading output…"
            }
        }
        if combined.count > 12_000 {
            combined = String(combined.prefix(12_000)) + "\n… (truncated)"
        }
        return combined
    }

    private static func inferCodeLanguage(fromPath path: String) -> String? {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "json", "jsonc", "jsonl": return "json"
        case "ts", "tsx", "js", "jsx", "mjs", "cjs": return "typescript"
        case "swift": return "swift"
        case "rs": return "rust"
        case "py": return "python"
        case "sh", "bash", "zsh", "fish": return "bash"
        case "yml", "yaml", "toml": return "yaml"
        case "sql": return "sql"
        case "diff", "patch": return "diff"
        case "go", "c", "h", "cpp", "hpp", "java", "kt", "css": return ext
        default: return nil
        }
    }

    private static func applyParagraphStyle(_ attr: NSMutableAttributedString, lineSpacing: CGFloat) {
        let para = NSMutableParagraphStyle()
        para.lineSpacing = lineSpacing
        para.lineBreakMode = .byWordWrapping
        attr.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: attr.length))
    }

    private static func highlightCodeChunk(
        _ code: String,
        language: String?,
        style: TranscriptRenderStyle,
        fontSize: CGFloat,
        lineSpacing: CGFloat
    ) -> NSAttributedString {
        let scheme: ColorScheme = style.isDark ? .dark : .light
        let highlighted = NSMutableAttributedString(
            attributedString: CodeSyntaxHighlighter.highlightNSAttributed(
                code,
                language: language,
                colorScheme: scheme,
                fontSize: fontSize,
                lineHeight: nil,
                cacheable: false
            )
        )
        applyParagraphStyle(highlighted, lineSpacing: lineSpacing)
        return highlighted
    }

    private static func parseFileChangeHeader(_ line: String) -> (verb: String, path: String)? {
        for verb in ["CREATE", "EDIT", "UPDATE", "OVERWRITE", "REPLACE", "WRITE", "DELETE"] {
            let prefix = verb + " "
            if line.hasPrefix(prefix) {
                let path = String(line.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
                if !path.isEmpty { return (verb, path) }
            }
        }
        return nil
    }

    private static func highlightStructuredToolSection(
        _ section: String,
        style: TranscriptRenderStyle,
        fontSize: CGFloat,
        lineSpacing: CGFloat
    ) -> NSAttributedString {
        let trimmed = section.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("{") || trimmed.hasPrefix("[") {
            return highlightCodeChunk(section, language: "json", style: style, fontSize: fontSize, lineSpacing: lineSpacing)
        }

        let lines = section.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
        let hasFileHeaders = lines.contains { parseFileChangeHeader($0) != nil }
        if hasFileHeaders {
            let result = NSMutableAttributedString()
            let boldMono = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .semibold)
            var idx = 0
            while idx < lines.count {
                if let header = parseFileChangeHeader(lines[idx]) {
                    if result.length > 0 {
                        result.append(NSAttributedString(string: "\n"))
                    }
                    let badgeColor: NSColor = switch header.verb {
                    case "CREATE", "WRITE": .systemGreen
                    case "DELETE": .systemRed
                    default: style.accentNSColor
                    }
                    result.append(NSAttributedString(
                        string: header.verb + " ",
                        attributes: [.font: boldMono, .foregroundColor: badgeColor]
                    ))
                    result.append(NSAttributedString(
                        string: header.path,
                        attributes: [.font: boldMono, .foregroundColor: NSColor.labelColor]
                    ))
                    idx += 1
                    var bodyLines: [String] = []
                    while idx < lines.count, parseFileChangeHeader(lines[idx]) == nil {
                        bodyLines.append(lines[idx])
                        idx += 1
                    }
                    while bodyLines.last?.trimmingCharacters(in: .whitespaces).isEmpty == true {
                        bodyLines.removeLast()
                    }
                    if !bodyLines.isEmpty {
                        let bodyStr = bodyLines.joined(separator: "\n")
                        let looksLikeDiff = bodyLines.contains { $0.hasPrefix("+ ") || $0.hasPrefix("- ") || $0.hasPrefix("@@ ") }
                        let lang = looksLikeDiff ? "diff" : inferCodeLanguage(fromPath: header.path)
                        result.append(NSAttributedString(string: "\n"))
                        result.append(highlightCodeChunk(bodyStr, language: lang, style: style, fontSize: fontSize, lineSpacing: lineSpacing))
                    }
                } else {
                    if result.length > 0 { result.append(NSAttributedString(string: "\n")) }
                    result.append(highlightCodeChunk(lines[idx], language: nil, style: style, fontSize: fontSize, lineSpacing: lineSpacing))
                    idx += 1
                }
            }
            applyParagraphStyle(result, lineSpacing: lineSpacing)
            return result
        }

        // Key-value argument lines (e.g. `command pnpm ...`, `path src/app.ts`, or `key\n{...}`).
        let monoFont = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let result = NSMutableAttributedString()
        var idx = 0
        while idx < lines.count {
            let line = lines[idx]
            if result.length > 0 { result.append(NSAttributedString(string: "\n")) }
            let trimmedLine = line.trimmingCharacters(in: .whitespaces)
            if trimmedLine.hasPrefix("{") || trimmedLine.hasPrefix("[") {
                let rest = lines[idx...].joined(separator: "\n")
                result.append(highlightCodeChunk(rest, language: "json", style: style, fontSize: fontSize, lineSpacing: lineSpacing))
                break
            }
            if let spIdx = line.firstIndex(of: " "), spIdx > line.startIndex {
                let key = String(line[..<spIdx])
                let isSimpleKey = key.count <= 32 && key.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
                if isSimpleKey {
                    let val = String(line[line.index(after: spIdx)...])
                    result.append(NSAttributedString(
                        string: key + " ",
                        attributes: [.font: monoFont, .foregroundColor: NSColor.secondaryLabelColor]
                    ))
                    let valLang: String? = (key == "command" || key == "cmd" || key == "script")
                        ? "bash"
                        : ((val.hasPrefix("{") || val.hasPrefix("[")) ? "json" : nil)
                    if let valLang {
                        result.append(highlightCodeChunk(val, language: valLang, style: style, fontSize: fontSize, lineSpacing: lineSpacing))
                    } else {
                        result.append(NSAttributedString(
                            string: val,
                            attributes: [.font: monoFont, .foregroundColor: NSColor.labelColor]
                        ))
                    }
                    idx += 1
                    continue
                }
            }
            result.append(NSAttributedString(
                string: line,
                attributes: [.font: monoFont, .foregroundColor: NSColor.labelColor]
            ))
            idx += 1
        }
        applyParagraphStyle(result, lineSpacing: lineSpacing)
        return result
    }

    static func workStepAttributedBody(
        for row: FfiTranscriptRow,
        bodyText: String,
        style: TranscriptRenderStyle
    ) -> NSAttributedString {
        let lineSpacing: CGFloat = 3
        if row.itemType == "reasoning" {
            let font = NSFont.systemFont(ofSize: max(CGFloat(style.proseFontSize) - 1.5, 11), weight: .regular)
            return styledText(bodyText, font: font, color: .secondaryLabelColor, lineSpacing: lineSpacing)
        }

        let monoSize = max(CGFloat(style.codeFontSize) - 0.5, 10.5)
        let monoFont = NSFont.monospacedSystemFont(ofSize: monoSize, weight: .regular)

        if row.itemType == "todo_list" {
            let out = NSMutableAttributedString()
            let lines = bodyText.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
            for (idx, line) in lines.enumerated() {
                if idx > 0 { out.append(NSAttributedString(string: "\n")) }
                if line.hasPrefix("[x] ") {
                    out.append(NSAttributedString(string: "✓ ", attributes: [.font: monoFont, .foregroundColor: NSColor.systemGreen]))
                    out.append(NSAttributedString(string: String(line.dropFirst(4)), attributes: [.font: monoFont, .foregroundColor: NSColor.secondaryLabelColor]))
                } else if line.hasPrefix("[~] ") {
                    out.append(NSAttributedString(string: "◉ ", attributes: [.font: monoFont, .foregroundColor: style.accentNSColor]))
                    out.append(NSAttributedString(string: String(line.dropFirst(4)), attributes: [.font: monoFont, .foregroundColor: NSColor.labelColor]))
                } else if line.hasPrefix("[ ] ") {
                    out.append(NSAttributedString(string: "○ ", attributes: [.font: monoFont, .foregroundColor: NSColor.tertiaryLabelColor]))
                    out.append(NSAttributedString(string: String(line.dropFirst(4)), attributes: [.font: monoFont, .foregroundColor: NSColor.labelColor]))
                } else {
                    out.append(NSAttributedString(string: line, attributes: [.font: monoFont, .foregroundColor: NSColor.labelColor]))
                }
            }
            applyParagraphStyle(out, lineSpacing: lineSpacing)
            return out
        }

        if row.itemType == "file_change" {
            return highlightCodeChunk(bodyText, language: "diff", style: style, fontSize: monoSize, lineSpacing: lineSpacing)
        }

        let parts = bodyText.components(separatedBy: workStepOutputMarker)
        let primary = parts[0]
        let output = parts.count > 1 ? parts.dropFirst().joined(separator: "\n\n") : nil

        let out = NSMutableAttributedString()
        if row.itemType == "command_execution" {
            out.append(highlightCodeChunk(primary, language: "bash", style: style, fontSize: monoSize, lineSpacing: lineSpacing))
        } else if row.itemType == "dynamic_tool" || row.itemType == "mcp_tool" {
            out.append(highlightStructuredToolSection(primary, style: style, fontSize: monoSize, lineSpacing: lineSpacing))
        } else {
            out.append(NSAttributedString(string: primary, attributes: [.font: monoFont, .foregroundColor: NSColor.labelColor]))
        }

        if let output, !output.isEmpty {
            let labelFont = NSFont.systemFont(ofSize: max(monoSize - 1, 9.5), weight: .semibold)
            out.append(NSAttributedString(string: "\n\n", attributes: [.font: monoFont]))
            out.append(NSAttributedString(string: "OUTPUT\n", attributes: [.font: labelFont, .foregroundColor: NSColor.tertiaryLabelColor]))
            let trimmedOut = output.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedOut.hasPrefix("{") || trimmedOut.hasPrefix("[") {
                out.append(highlightCodeChunk(output, language: "json", style: style, fontSize: monoSize, lineSpacing: lineSpacing))
            } else {
                out.append(NSAttributedString(string: output, attributes: [.font: monoFont, .foregroundColor: NSColor.secondaryLabelColor]))
            }
        }
        applyParagraphStyle(out, lineSpacing: lineSpacing)
        return out
    }

    static func workStepRowHeight(
        for row: FfiTranscriptRow,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        isExpanded: Bool,
        hydrated: FfiTurnItemDetail?,
        isLoading: Bool
    ) -> CGFloat {
        let M = TranscriptLayoutMetrics.self
        guard isExpanded else { return M.workGroupStepRowHeight }
        let body = workStepBodyText(for: row, hydrated: hydrated, isLoading: isLoading)
        guard !body.isEmpty else { return M.workGroupStepRowHeight }
        let scrollW = max(80, contentWidth - 18)
        let stepW = max(40, scrollW - 10)
        let textW = max(60, stepW - M.workGroupStepBodyLeading - M.workGroupStepBodyPaddingH * 2 - 22)
        let attr = workStepAttributedBody(for: row, bodyText: body, style: style)
        let textH = measureAttributedHeight(attr, width: textW)
        let cardH = max(28, textH + M.workGroupStepBodyPaddingV * 2)
        return M.workGroupStepRowHeight + M.workGroupStepBodyGap + cardH + M.workGroupStepBodyBottomPad
    }

    static func workGroupExactHeight(
        entry: TranscriptRowEntry,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        expanded: Bool,
        expandedStepIds: Set<String>,
        hydratedDetails: [String: FfiTurnItemDetail],
        loadingStepIds: Set<String>
    ) -> CGFloat {
        let M = TranscriptLayoutMetrics.self
        let wg = entry.workGroup
        let headerH = (wg?.isWorking == true && wg?.latestPreview != nil && !expanded)
            ? (M.workGroupHeaderHeight + M.workGroupLivePreviewHeight)
            : M.workGroupHeaderHeight
        guard expanded, let wg else { return headerH }
        var hasExpandedStep = false
        var totalStepsH: CGFloat = 0
        for step in wg.rows {
            let stepExp = expandedStepIds.contains(step.itemId)
            if stepExp { hasExpandedStep = true }
            totalStepsH += workStepRowHeight(
                for: step,
                contentWidth: contentWidth,
                style: style,
                isExpanded: stepExp,
                hydrated: hydratedDetails[step.itemId],
                isLoading: loadingStepIds.contains(step.itemId)
            )
        }
        let natural = totalStepsH + M.workGroupExpandedPaddingV * 2
        let maxH = hasExpandedStep ? M.workGroupExpandedWithDetailMaxHeight : M.workGroupExpandedMaxHeight
        let bodyH = min(maxH, max(M.workGroupStepRowHeight + M.workGroupExpandedPaddingV * 2, natural))
        return headerH + M.workGroupDrawerGap + bodyH
    }

    static func lineCount(of text: String) -> Int {
        text.isEmpty ? 1 : max(1, text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count)
    }

    private static let isoFractionalFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoStandardFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parseISODate(_ raw: String?) -> Date? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        return isoFractionalFormatter.date(from: raw) ?? isoStandardFormatter.date(from: raw)
    }

    static func formatCompactDuration(_ seconds: Int) -> String {
        let s = max(0, seconds)
        if s < 60 { return "\(s)s" }
        let m = s / 60
        let rem = s % 60
        if m < 60 { return rem == 0 ? "\(m)m" : "\(m)m \(rem)s" }
        let h = m / 60
        let remM = m % 60
        return remM == 0 ? "\(h)h" : "\(h)h \(remM)m"
    }

    static func parseSubagentMeta(_ detail: String?) -> TranscriptSubagentMeta {
        guard let detail, detail.hasPrefix("__subagent__:") else {
            let trimmed = detail?.trimmingCharacters(in: .whitespacesAndNewlines)
            return TranscriptSubagentMeta(driver: "", childThreadId: nil, outcome: "", extraBody: trimmed?.isEmpty == false ? trimmed : nil)
        }
        let lines = detail.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        let header = String(lines[0].dropFirst("__subagent__:".count))
        let parts = header.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        let driver = parts.count > 0 ? parts[0] : ""
        let childTid = parts.count > 1 && !parts[1].isEmpty ? parts[1] : nil
        let outcome = parts.count > 2 ? parts[2] : ""
        let extra = lines.count > 1 ? String(lines[1]).trimmingCharacters(in: .whitespacesAndNewlines) : nil
        return TranscriptSubagentMeta(
            driver: driver,
            childThreadId: childTid,
            outcome: outcome,
            extraBody: extra?.isEmpty == false ? extra : nil
        )
    }

    static func toolAppearance(for row: FfiTranscriptRow) -> TranscriptToolAppearance {
        let title = row.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let lowerTitle = title.lowercased()
        switch row.itemType {
        case "command_execution":
            return TranscriptToolAppearance(symbol: "terminal", iconColor: NSColor(srgbRed: 0.54, green: 0.84, blue: 0.48, alpha: 1.0), label: !title.isEmpty ? title : "Shell", fileStyle: nil, highlightLanguage: "bash")
        case "file_change":
            let path = !title.isEmpty ? title : "File edit"
            let fs = FileTypeStyle.forPath(path)
            return TranscriptToolAppearance(symbol: fs.symbol, iconColor: fs.nsColor, label: path, fileStyle: fs, highlightLanguage: "diff")
        case "file_search":
            return TranscriptToolAppearance(symbol: "magnifyingglass", iconColor: NSColor(srgbRed: 0.45, green: 0.72, blue: 0.98, alpha: 1.0), label: !title.isEmpty ? title : "File search", fileStyle: nil, highlightLanguage: nil)
        case "web_search":
            return TranscriptToolAppearance(symbol: "globe", iconColor: NSColor(srgbRed: 0.45, green: 0.72, blue: 0.98, alpha: 1.0), label: !title.isEmpty ? title : "Web search", fileStyle: nil, highlightLanguage: nil)
        case "mcp_tool":
            return TranscriptToolAppearance(symbol: "puzzlepiece.extension", iconColor: NSColor(srgbRed: 0.65, green: 0.55, blue: 0.95, alpha: 1.0), label: !title.isEmpty ? title : "MCP tool", fileStyle: nil, highlightLanguage: "json")
        case "subagent":
            return TranscriptToolAppearance(symbol: "person.2", iconColor: NSColor(srgbRed: 0.75, green: 0.58, blue: 0.97, alpha: 1.0), label: !title.isEmpty ? title : "Subagent", fileStyle: nil, highlightLanguage: nil)
        default:
            if lowerTitle.hasPrefix("read ") || lowerTitle.hasPrefix("viewed ") {
                let path = String(title.drop(while: { $0 != " " })).trimmingCharacters(in: .whitespaces)
                if !path.isEmpty {
                    let fs = FileTypeStyle.forPath(path)
                    return TranscriptToolAppearance(symbol: fs.symbol, iconColor: fs.nsColor, label: title, fileStyle: nil, highlightLanguage: nil)
                }
            } else if lowerTitle.hasPrefix("searched ") || lowerTitle.hasPrefix("grep") {
                return TranscriptToolAppearance(symbol: "magnifyingglass", iconColor: NSColor(srgbRed: 0.45, green: 0.72, blue: 0.98, alpha: 1.0), label: title, fileStyle: nil, highlightLanguage: nil)
            }
            return TranscriptToolAppearance(symbol: "wrench.and.screwdriver", iconColor: .secondaryLabelColor, label: !title.isEmpty ? title : row.itemType, fileStyle: nil, highlightLanguage: nil)
        }
    }

    static func resolvedCGColor(_ color: NSColor, isDark: Bool) -> CGColor {
        var out = color.cgColor
        NSAppearance(named: isDark ? .darkAqua : .aqua)?.performAsCurrentDrawingAppearance { out = color.cgColor }
        return out
    }

    static func styledText(_ text: String, font: NSFont, color: NSColor, lineSpacing: CGFloat) -> NSAttributedString {
        let para = NSMutableParagraphStyle(); para.lineSpacing = lineSpacing
        return NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: para])
    }

    static func measureAttributedHeight(_ attr: NSAttributedString, width: CGFloat) -> CGFloat {
        guard attr.length > 0 else { return 0 }
        return ceil(attr.boundingRect(with: NSSize(width: max(40, width), height: CGFloat.greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading]).height) + 2
    }

    static func measureSingleLineMaxWidth(_ attr: NSAttributedString) -> CGFloat {
        guard attr.length > 0 else { return 0 }
        return ceil(attr.boundingRect(with: NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading]).width)
    }

    /// True O(1) zero-allocation height estimate; fixed-height collapsed disclosures avoid scanning body text.
    static func estimateHeight(
        entry: TranscriptRowEntry,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        expanded: Bool,
        showAssistantActionBar: Bool = false
    ) -> CGFloat {
        let M = TranscriptLayoutMetrics.self
        switch TranscriptRowKind.classify(entry.row) {
        case .checkpoint: return M.checkpointHeight
        case .subagent:
            guard expanded else { return M.subagentCollapsedHeight }
            return M.subagentCollapsedHeight + M.subagentDrawerGap + min(M.subagentDrawerMaxHeight, 120)
        case .notice:
            if entry.row.itemType == "system_notice" {
                let m = entry.metrics
                let w = max(80, contentWidth - M.noticeCardPaddingH * 2 - 22)
                return max(M.noticeCollapsedHeight, M.noticeCardPaddingV * 2 + estimateLinesHeight(m, width: w, fontSize: 12, lineSpacing: 3))
            }
            guard expanded, entry.hasNonEmptyBody else { return M.noticeCollapsedHeight }
            let m = entry.metrics
            return M.noticeCollapsedHeight + 4 + estimateLinesHeight(m, width: max(80, contentWidth - 32), fontSize: 12, lineSpacing: 3)
        case .workGroup:
            let wg = entry.workGroup
            let headerH = (wg?.isWorking == true && wg?.latestPreview != nil && !expanded)
                ? (M.workGroupHeaderHeight + M.workGroupLivePreviewHeight)
                : M.workGroupHeaderHeight
            guard expanded, let wg else { return headerH }
            return headerH + M.workGroupDrawerGap + M.workGroupExpandedBodyHeight(stepCount: wg.rows.count)
        case .thinking:
            guard expanded, entry.hasNonEmptyBody else { return M.thinkingHeaderHeight }
            let m = entry.metrics
            return M.thinkingHeaderHeight + M.thinkingExpandedGap + estimateLinesHeight(m, width: max(80, contentWidth - 16), fontSize: max(CGFloat(style.proseFontSize) - 1, 11), lineSpacing: 4) + M.thinkingExpandedBottomPad
        case .tool:
            guard expanded, entry.hasNonEmptyBody else { return M.toolHeaderHeight }
            let m = entry.metrics
            return M.toolHeaderHeight + M.toolDrawerGap + M.toolDrawerHeight(lineCount: m.newlineCount + 1, codeFontSize: CGFloat(style.codeFontSize), legacyScroller: style.legacyScrollers)
        case .user:
            let m = entry.metrics
            let maxW = max(80, min(M.userBubbleMaxWidth, max(140, contentWidth - M.userBubbleMinLeadingGap)) - M.userBubblePaddingH * 2)
            return M.userBubbleTopPadding + M.userBubblePaddingV * 2 + estimateLinesHeight(m, width: maxW, fontSize: CGFloat(style.proseFontSize), lineSpacing: 3.5)
        case .error:
            guard entry.hasNonEmptyBody else { return M.errorCardPadding * 2 + M.errorTitleHeight }
            let m = entry.metrics
            let w = max(80, contentWidth - M.errorCardPadding * 2 - M.errorIconColumnWidth)
            return M.errorCardPadding * 2 + M.errorTitleHeight + M.errorBodyGap + estimateLinesHeight(m, width: w, fontSize: 12, lineSpacing: 3)
        case .assistant:
            let m = entry.metrics
            let isPlan = entry.row.itemType == "proposed_plan"
            let inset: CGFloat = isPlan ? M.planCardPadding : 2
            let extraHeader: CGFloat = (isPlan || entry.row.streaming) ? (M.assistantHeaderHeight + M.assistantHeaderGap) : 0
            let actionBar: CGFloat = (showAssistantActionBar && !entry.row.streaming && entry.hasNonEmptyBody) ? (M.assistantActionBarGap + M.assistantActionBarHeight) : 0
            let perCardChrome = M.codeHeaderHeight + M.codeSeparatorHeight + M.codePaddingV * 2 + M.legacyHorizontalScrollerReserve(style.legacyScrollers)
            let codeChrome = CGFloat(m.codeBlockCount) * perCardChrome
            return max(26, M.assistantPaddingV * 2 + inset * 2 + extraHeader + actionBar + codeChrome + estimateLinesHeight(m, width: max(80, contentWidth - inset * 2), fontSize: CGFloat(style.proseFontSize), lineSpacing: 4.5))
        }
    }

    private static func estimateLinesHeight(_ m: TranscriptRowEstimateMetrics, width: CGFloat, fontSize: CGFloat, lineSpacing: CGFloat) -> CGFloat {
        let colsPerLine = max(12.0, Double(width) / max(5.5, Double(fontSize) * 0.56))
        let wrapped = Int(ceil(Double(max(1, m.displayColumns)) / colsPerLine))
        let lines = max(m.newlineCount + 1, wrapped)
        return CGFloat(lines) * (ceil(fontSize * 1.32) + lineSpacing)
    }

    static func cacheKey(
        for entry: TranscriptRowEntry,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        expanded: Bool,
        showAssistantActionBar: Bool = false
    ) -> TranscriptHeightCacheKey {
        let isAssistant = TranscriptRowKind.classify(entry.row) == .assistant
        return TranscriptHeightCacheKey(
            itemId: entry.itemId,
            contentHash: entry.contentHash,
            width: Int(contentWidth.rounded()),
            fontScale: style.fontScale,
            expanded: expanded,
            showActionBar: isAssistant && showAssistantActionBar
        )
    }

    static func measureHeight(
        for entry: TranscriptRowEntry,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        expanded: Bool,
        showAssistantActionBar: Bool = false,
        renderMarkdown: (String, String) -> [FfiRenderedBlock],
        heightCache: TranscriptHeightCache,
        renderCache: TranscriptRenderCache
    ) -> CGFloat {
        let key = cacheKey(for: entry, contentWidth: contentWidth, style: style, expanded: expanded, showAssistantActionBar: showAssistantActionBar)
        if let cached = heightCache.height(for: key) { return cached }
        let h = computeExactHeight(
            entry: entry,
            contentWidth: CGFloat(key.width),
            style: style,
            expanded: expanded,
            showAssistantActionBar: showAssistantActionBar,
            renderMarkdown: renderMarkdown,
            renderCache: renderCache
        )
        heightCache.store(h, for: key)
        return h
    }

    static func computeExactHeight(
        entry: TranscriptRowEntry,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        expanded: Bool,
        showAssistantActionBar: Bool = false,
        renderMarkdown: (String, String) -> [FfiRenderedBlock],
        renderCache: TranscriptRenderCache
    ) -> CGFloat {
        let M = TranscriptLayoutMetrics.self
        let row = entry.row
        switch TranscriptRowKind.classify(row) {
        case .checkpoint:
            return M.checkpointHeight
        case .subagent:
            guard expanded else { return M.subagentCollapsedHeight }
            let meta = parseSubagentMeta(row.detail)
            let primary = (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let drawerW = max(80, contentWidth - M.subagentDrawerLeading - M.subagentDrawerPaddingH * 2)
            var innerH: CGFloat = M.subagentDrawerPaddingV * 2
            var hasText = false
            if !primary.isEmpty {
                hasText = true
                innerH += measureAttributedHeight(styledText(primary, font: .systemFont(ofSize: 12.5), color: .labelColor, lineSpacing: 3.5), width: drawerW)
            }
            if let extra = meta.extraBody, !extra.isEmpty {
                if hasText { innerH += 10 }
                innerH += 16 + measureAttributedHeight(styledText(extra, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lineSpacing: 3), width: drawerW)
            }
            let bodyH = min(M.subagentDrawerMaxHeight, max(36, innerH))
            let buttonExtra: CGFloat = meta.childThreadId != nil ? (M.subagentOpenButtonHeight + 8) : 0
            return M.subagentCollapsedHeight + M.subagentDrawerGap + bodyH + buttonExtra
        case .notice:
            if row.itemType == "system_notice" {
                let text = combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { return M.noticeCollapsedHeight }
                let w = max(80, contentWidth - M.noticeCardPaddingH * 2 - 22)
                let bodyH = measureAttributedHeight(styledText(text, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lineSpacing: 3), width: w)
                return max(M.noticeCollapsedHeight, M.noticeCardPaddingV * 2 + bodyH)
            }
            let body = (row.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard expanded, !body.isEmpty, body != title else { return M.noticeCollapsedHeight }
            let w = max(80, contentWidth - 32)
            let bodyH = measureAttributedHeight(styledText(body, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lineSpacing: 3), width: w)
            return M.noticeCollapsedHeight + 6 + bodyH + 4
        case .workGroup:
            let wg = entry.workGroup
            let headerH = (wg?.isWorking == true && wg?.latestPreview != nil && !expanded)
                ? (M.workGroupHeaderHeight + M.workGroupLivePreviewHeight)
                : M.workGroupHeaderHeight
            guard expanded, let wg else { return headerH }
            return headerH + M.workGroupDrawerGap + M.workGroupExpandedBodyHeight(stepCount: wg.rows.count)
        case .thinking:
            guard expanded, entry.hasNonEmptyBody else { return M.thinkingHeaderHeight }
            let body = combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !body.isEmpty else { return M.thinkingHeaderHeight }
            let w = max(80, contentWidth - M.thinkingRailLeading - M.thinkingRailWidth - M.thinkingRailGap)
            let bodyH = renderCache.measureThinkingBodyHeight(
                itemId: row.itemId,
                body: body,
                width: w,
                fontSize: max(CGFloat(style.proseFontSize) - 1, 11),
                lineSpacing: 4
            )
            return M.thinkingHeaderHeight + M.thinkingExpandedGap + bodyH + M.thinkingExpandedBottomPad
        case .tool:
            guard expanded, entry.hasNonEmptyBody else { return M.toolHeaderHeight }
            let body = combinedBody(for: row)
            return M.toolHeaderHeight + M.toolDrawerGap + M.toolDrawerHeight(lineCount: lineCount(of: body), codeFontSize: CGFloat(style.codeFontSize), legacyScroller: style.legacyScrollers)
        case .user:
            let body = combinedBody(for: row)
            let maxBubbleW = min(M.userBubbleMaxWidth, max(140, contentWidth - M.userBubbleMinLeadingGap))
            let attr = styledText(body.isEmpty ? " " : body, font: .systemFont(ofSize: CGFloat(style.proseFontSize)), color: .labelColor, lineSpacing: 3.5)
            let textH = max(ceil(CGFloat(style.proseFontSize) * 1.4), measureAttributedHeight(attr, width: max(80, maxBubbleW - M.userBubblePaddingH * 2)))
            return M.userBubbleTopPadding + M.userBubblePaddingV * 2 + textH
        case .error:
            let body = combinedBody(for: row)
            let w = max(80, contentWidth - M.errorCardPadding * 2 - M.errorIconColumnWidth)
            var inner = M.errorTitleHeight
            if !body.isEmpty {
                inner += M.errorBodyGap + measureAttributedHeight(styledText(body, font: .monospacedSystemFont(ofSize: 12, weight: .regular), color: .labelColor, lineSpacing: 3), width: w)
            }
            return M.errorCardPadding * 2 + inner
        case .assistant:
            let isPlan = row.itemType == "proposed_plan"
            let inset: CGFloat = isPlan ? M.planCardPadding : 2
            let innerW = max(80, contentWidth - inset * 2)
            let segments = buildAssistantSegments(entry: entry, style: style, renderMarkdown: renderMarkdown, renderCache: renderCache)
            var total = M.assistantPaddingV * 2 + inset * 2
            if isPlan || row.streaming { total += M.assistantHeaderHeight + (segments.isEmpty ? 0 : M.assistantHeaderGap) }
            for (idx, seg) in segments.enumerated() {
                if idx > 0 { total += M.assistantSegmentSpacing }
                total += renderCache.segmentHeight(for: seg, innerWidth: innerW, style: style)
            }
            if showAssistantActionBar && !row.streaming && entry.hasNonEmptyBody {
                total += M.assistantActionBarGap + M.assistantActionBarHeight
            }
            return max(26, total)
        }
    }

    private static func spansDigest(
        kind: UInt8,
        aux: UInt64 = 0,
        hadPrior: Bool = false,
        spans: [FfiStyledSpan],
        style: TranscriptRenderStyle
    ) -> UInt64 {
        var h: UInt64 = 0xcbf2_9ce4_8422_2325
        let prime: UInt64 = 0x0000_0100_0000_01b3
        func mixU64(_ value: UInt64) {
            var le = value.littleEndian
            withUnsafeBytes(of: &le) { raw in
                for b in raw { h ^= UInt64(b); h &*= prime }
            }
        }
        h ^= UInt64(kind); h &*= prime
        h ^= hadPrior ? 0x55 : 0xaa; h &*= prime
        mixU64(aux)
        h ^= style.isDark ? 0x11 : 0x22; h &*= prime
        for b in style.accentPreset.rawValue.utf8 { h ^= UInt64(b); h &*= prime }
        mixU64(UInt64(bitPattern: Int64(style.fontScale.proseTenths)))
        mixU64(UInt64(bitPattern: Int64(style.fontScale.codeTenths)))
        for s in spans {
            mixU64(UInt64(s.text.utf8.count))
            for b in s.text.utf8 { h ^= UInt64(b); h &*= prime }
            var flags: UInt64 = (s.bold ? 1 : 0) | (s.italic ? 2 : 0) | (s.code ? 4 : 0) | (s.strikethrough ? 8 : 0)
            if let link = s.linkUrl {
                flags |= 16
                mixU64(UInt64(link.utf8.count))
                for b in link.utf8 { h ^= UInt64(b); h &*= prime }
            }
            h ^= flags; h &*= prime
        }
        h ^= h >> 30; h &*= 0xbf58_476d_1ce4_e5b9
        h ^= h >> 27; h &*= 0x94d0_49bb_1331_11eb
        h ^= h >> 31
        return h == 0 ? 1 : h
    }

    static func buildAssistantSegments(
        entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        renderMarkdown: (String, String) -> [FfiRenderedBlock],
        renderCache: TranscriptRenderCache
    ) -> [TranscriptAssistantSegment] {
        renderCache.segments(for: entry, style: style) {
            let row = entry.row
            let body = combinedBody(for: row)
            guard !body.isEmpty else { return [] }
            let blocks = renderCache.parsedBlocks(itemId: row.itemId, contentHash: entry.contentHash) ?? renderMarkdown(row.itemId, body)
            return buildSegmentsFromBlocks(
                body: body,
                blocks: blocks,
                style: style,
                segmentStore: renderCache.segmentAttributedStore
            )
        }
    }

    private nonisolated static func freezeAttributed(_ mutable: NSMutableAttributedString) -> NSAttributedString {
        (mutable.copy() as? NSAttributedString) ?? NSAttributedString(attributedString: mutable)
    }

    nonisolated static func buildSegmentsFromBlocks(
        body: String,
        blocks: [FfiRenderedBlock],
        style: TranscriptRenderStyle,
        segmentStore: TranscriptSegmentAttributedStore
    ) -> [TranscriptAssistantSegment] {
        if blocks.isEmpty {
            let d = TranscriptRowDiff.hashString(body) ^ (style.isDark ? 1 : 2)
            return [.prose(styledText(body, font: .systemFont(ofSize: CGFloat(style.proseFontSize)), color: .labelColor, lineSpacing: 4.5), digest: d == 0 ? 1 : d)]
        }

        var segments: [TranscriptAssistantSegment] = []
        segments.reserveCapacity(blocks.count)
        let base = CGFloat(style.proseFontSize), code = CGFloat(style.codeFontSize)

        for block in blocks {
            switch block {
            case .heading(let level, let spans):
                let digest = spansDigest(kind: 1, aux: UInt64(level), hadPrior: false, spans: spans, style: style)
                if let cached = segmentStore.get(for: digest) {
                    segments.append(.prose(cached, digest: digest))
                } else {
                    let out = NSMutableAttributedString()
                    let para = NSMutableParagraphStyle()
                    para.paragraphSpacingBefore = level <= 2 ? 5 : 2
                    para.lineSpacing = 3
                    let size: CGFloat = level <= 1 ? base + 4 : (level == 2 ? base + 1.5 : base + 0.3)
                    appendSpans(spans, to: out, baseSize: size, codeSize: code, forceBold: true, muted: false, paragraphStyle: para, style: style)
                    let frozen = freezeAttributed(out)
                    segmentStore.store(frozen, for: digest)
                    segments.append(.prose(frozen, digest: digest))
                }
            case .paragraph(let spans):
                let digest = spansDigest(kind: 2, hadPrior: false, spans: spans, style: style)
                if let cached = segmentStore.get(for: digest) {
                    segments.append(.prose(cached, digest: digest))
                } else {
                    let out = NSMutableAttributedString()
                    let para = NSMutableParagraphStyle()
                    para.lineSpacing = 4.5
                    appendSpans(spans, to: out, baseSize: base, codeSize: code, forceBold: false, muted: false, paragraphStyle: para, style: style)
                    let frozen = freezeAttributed(out)
                    segmentStore.store(frozen, for: digest)
                    segments.append(.prose(frozen, digest: digest))
                }
            case .listItem(let orderedIndex, let spans):
                let digest = spansDigest(
                    kind: orderedIndex == nil ? 3 : 4,
                    aux: orderedIndex.map(UInt64.init) ?? 0,
                    hadPrior: false,
                    spans: spans,
                    style: style
                )
                if let cached = segmentStore.get(for: digest) {
                    segments.append(.prose(cached, digest: digest))
                } else {
                    let out = NSMutableAttributedString()
                    let para = NSMutableParagraphStyle()
                    para.firstLineHeadIndent = 4; para.headIndent = 20; para.lineSpacing = 4
                    out.append(NSAttributedString(string: orderedIndex.map { "\($0). " } ?? "•  ", attributes: [
                        .font: NSFont.systemFont(ofSize: max(base - 0.5, 11.5), weight: .medium),
                        .foregroundColor: NSColor.secondaryLabelColor,
                        .paragraphStyle: para,
                    ]))
                    appendSpans(spans, to: out, baseSize: base, codeSize: code, forceBold: false, muted: false, paragraphStyle: para, style: style)
                    let frozen = freezeAttributed(out)
                    segmentStore.store(frozen, for: digest)
                    segments.append(.prose(frozen, digest: digest))
                }
            case .quote(let spans):
                let digest = spansDigest(kind: 5, spans: spans, style: style)
                if let cached = segmentStore.get(for: digest) {
                    segments.append(.quote(cached, digest: digest))
                } else {
                    let out = NSMutableAttributedString(), para = NSMutableParagraphStyle(); para.lineSpacing = 4
                    appendSpans(spans, to: out, baseSize: max(base - 0.5, 11.5), codeSize: code, forceBold: false, muted: true, paragraphStyle: para, style: style)
                    let frozen = freezeAttributed(out)
                    segmentStore.store(frozen, for: digest)
                    segments.append(.quote(frozen, digest: digest))
                }
            case .codeBlock(let language, let codeText):
                var codeDigest = TranscriptRowDiff.hashString(codeText) ^ (language.map(TranscriptRowDiff.hashString) ?? 0x99)
                codeDigest ^= style.isDark ? 0x31 : 0x62
                codeDigest ^= UInt64(bitPattern: Int64(style.fontScale.codeTenths))
                if style.showCodeLineNumbers { codeDigest ^= 0x5050 }
                if style.legacyScrollers { codeDigest ^= 0xa0a0 }
                segments.append(.codeBlock(language: language, code: codeText, lineCount: lineCount(of: codeText), digest: codeDigest == 0 ? 1 : codeDigest))
            case .thematicBreak:
                segments.append(.thematicBreak)
            }
        }
        return segments
    }

    nonisolated static func buildHighlightedCode(
        _ code: String,
        language: String?,
        fontSize: CGFloat,
        style: TranscriptRenderStyle,
        preHighlighted: AttributedString? = nil
    ) -> NSAttributedString {
        let normalized = normalizeCodeLineEndings(code)
        let lineH = TranscriptLayoutMetrics.codeLineHeight(fontSize: fontSize)
        guard let highlighted = preHighlighted else {
            if Thread.isMainThread { mainThreadSyntaxHighlightCount += 1 }
            return CodeSyntaxHighlighter.highlightNSAttributed(
                normalized,
                language: language,
                colorScheme: style.colorScheme,
                fontSize: fontSize,
                lineHeight: lineH
            )
        }
        let para = NSMutableParagraphStyle(); para.minimumLineHeight = lineH; para.maximumLineHeight = lineH
        let baseFont = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let italicFont = Self.italicFont(from: baseFont)
        let fallback = style.isDark
            ? NSColor(srgbRed: 0.85, green: 0.87, blue: 0.92, alpha: 1.0)
            : NSColor(srgbRed: 0.14, green: 0.16, blue: 0.20, alpha: 1.0)
        let out = NSMutableAttributedString()
        out.beginEditing()
        for run in highlighted.runs {
            let chunk = String(highlighted[run.range].characters)
            let fg = run[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self].map { NSColor($0) } ?? fallback
            let font = run[AttributeScopes.SwiftUIAttributes.FontAttribute.self] != nil ? italicFont : baseFont
            out.append(NSAttributedString(string: chunk, attributes: [.font: font, .foregroundColor: fg, .paragraphStyle: para]))
        }
        out.endEditing()
        return freezeAttributed(out)
    }

    private nonisolated static func appendSpans(
        _ spans: [FfiStyledSpan], to out: NSMutableAttributedString, baseSize: CGFloat, codeSize: CGFloat,
        forceBold: Bool, muted: Bool, paragraphStyle: NSParagraphStyle, style: TranscriptRenderStyle
    ) {
        let inlineFg = style.isDark
            ? NSColor(srgbRed: CGFloat(0xE2) / 255.0, green: CGFloat(0xE5) / 255.0, blue: CGFloat(0xEC) / 255.0, alpha: 1.0)
            : NSColor(srgbRed: CGFloat(0x1F) / 255.0, green: CGFloat(0x29) / 255.0, blue: CGFloat(0x37) / 255.0, alpha: 1.0)
        let inlineBg = style.isDark
            ? NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.065)
            : NSColor(srgbRed: 0.0, green: 0.0, blue: 0.0, alpha: 0.05)
        for span in spans {
            var attrs: [NSAttributedString.Key: Any] = [
                .paragraphStyle: paragraphStyle,
                .foregroundColor: muted ? NSColor.secondaryLabelColor : NSColor.labelColor,
            ]
            if span.code {
                attrs[.font] = NSFont.monospacedSystemFont(ofSize: max(codeSize, 10.5), weight: .regular)
                if FileTypeStyle.looksLikeFilePath(span.text) {
                    let fsColor = FileTypeStyle.forPath(span.text).nsColor
                    attrs[.foregroundColor] = fsColor
                    attrs[.backgroundColor] = fsColor.withAlphaComponent(style.isDark ? 0.14 : 0.10)
                } else {
                    attrs[.foregroundColor] = inlineFg
                    attrs[.backgroundColor] = inlineBg
                }
            } else {
                var font = NSFont.systemFont(ofSize: baseSize, weight: (forceBold || span.bold) ? .semibold : .regular)
                if span.italic { font = Self.italicFont(from: font) }
                attrs[.font] = font
            }
            if span.strikethrough { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = span.linkUrl {
                if let url = URL(string: link) {
                    attrs[.link] = url
                    attrs[.foregroundColor] = style.accentNSColor
                } else if !link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    attrs[.link] = link
                    attrs[.foregroundColor] = style.accentNSColor
                }
            }
            out.append(NSAttributedString(string: span.text, attributes: attrs))
        }
    }
}
