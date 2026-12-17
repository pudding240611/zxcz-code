import AppKit
import SwiftUI

enum TranscriptLayoutMetrics {
    static let maxColumnWidth: CGFloat = 780, horizontalMargin: CGFloat = 28
    static let topContentInset: CGFloat = 18, bottomContentInset: CGFloat = 16, intercellSpacing: CGFloat = 12
    static let userBubbleMaxWidth: CGFloat = 580, userBubbleMinLeadingGap: CGFloat = 72
    static let userBubblePaddingH: CGFloat = 14, userBubblePaddingV: CGFloat = 9, userBubbleTopPadding: CGFloat = 6
    static let planCardPadding: CGFloat = 14, assistantPaddingV: CGFloat = 2
    static let assistantHeaderHeight: CGFloat = 18, assistantHeaderGap: CGFloat = 8, assistantSegmentSpacing: CGFloat = 9
    static let quoteRailWidth: CGFloat = 2.5, quoteRailGap: CGFloat = 10, quotePaddingV: CGFloat = 2, thematicBreakHeight: CGFloat = 9
    static let codeHeaderHeight: CGFloat = 30, codeSeparatorHeight: CGFloat = 1
    static let codePaddingH: CGFloat = 12, codePaddingV: CGFloat = 10, codeGutterPaddingH: CGFloat = 10, codeDrawerMaxHeight: CGFloat = 280
    static let thinkingHeaderHeight: CGFloat = 22, thinkingExpandedGap: CGFloat = 6, thinkingExpandedBottomPad: CGFloat = 4
    static let thinkingRailLeading: CGFloat = 4, thinkingRailWidth: CGFloat = 2, thinkingRailGap: CGFloat = 10
    static let toolHeaderHeight: CGFloat = 28, toolDrawerLeading: CGFloat = 18, toolDrawerGap: CGFloat = 6
    static let checkpointHeight: CGFloat = 20
    static let errorCardPadding: CGFloat = 11, errorIconColumnWidth: CGFloat = 24, errorTitleHeight: CGFloat = 17, errorBodyGap: CGFloat = 4

    static func contentWidth(forTableWidth tableWidth: CGFloat) -> CGFloat {
        let usable = tableWidth > 1 ? tableWidth : (maxColumnWidth + horizontalMargin * 2)
        return min(maxColumnWidth, max(200, usable - horizontalMargin * 2))
    }

    static func contentX(forCellWidth cellWidth: CGFloat, contentWidth: CGFloat) -> CGFloat {
        max(horizontalMargin, floor((cellWidth - contentWidth) / 2))
    }

    static func codeLineHeight(fontSize: CGFloat) -> CGFloat { ceil(fontSize * 1.45) }

    static func codeCardHeight(lineCount: Int, codeFontSize: CGFloat) -> CGFloat {
        codeHeaderHeight + codeSeparatorHeight + CGFloat(max(1, lineCount)) * codeLineHeight(fontSize: codeFontSize) + codePaddingV * 2
    }

    static func toolDrawerHeight(lineCount: Int, codeFontSize: CGFloat) -> CGFloat {
        let fontSize = max(codeFontSize - 0.5, 10)
        return min(codeDrawerMaxHeight, max(36, CGFloat(max(1, lineCount)) * codeLineHeight(fontSize: fontSize) + codePaddingV * 2))
    }
}

struct TranscriptFontScale: Hashable {
    let proseTenths: Int
    let codeTenths: Int
    let showCodeLineNumbers: Bool

    init(proseFontSize: Double, codeFontSize: Double, showCodeLineNumbers: Bool) {
        self.proseTenths = Int((proseFontSize * 10).rounded())
        self.codeTenths = Int((codeFontSize * 10).rounded())
        self.showCodeLineNumbers = showCodeLineNumbers
    }
}

struct TranscriptRenderStyle: Equatable {
    let isDark: Bool
    let accentPreset: MacAccentPreset
    let proseFontSize: Double
    let codeFontSize: Double
    let expandThinkingByDefault: Bool
    let showCodeLineNumbers: Bool

    var colorScheme: ColorScheme { isDark ? .dark : .light }
    var theme: AppTheme { AppTheme(scheme: colorScheme) }
    var accentNSColor: NSColor { NSColor(accentPreset.color(for: colorScheme)) }
    var fontScale: TranscriptFontScale {
        TranscriptFontScale(proseFontSize: proseFontSize, codeFontSize: codeFontSize, showCodeLineNumbers: showCodeLineNumbers)
    }

    @MainActor
    static func current(colorScheme: ColorScheme, prefs: MacPreferences = .shared) -> TranscriptRenderStyle {
        TranscriptRenderStyle(
            isDark: colorScheme == .dark,
            accentPreset: prefs.accentPreset,
            proseFontSize: prefs.proseFontSize,
            codeFontSize: prefs.codeFontSize,
            expandThinkingByDefault: prefs.expandThinkingByDefault,
            showCodeLineNumbers: prefs.showCodeLineNumbers
        )
    }
}

struct TranscriptHeightCacheKey: Hashable {
    let itemId: String
    let contentHash: UInt64
    let width: Int
    let fontScale: TranscriptFontScale
    let expanded: Bool
}

/// Bounded O(1) height cache indexed by `(itemId, contentHash, width, fontScale, expanded)`.
/// Persists across thread visits and evicts oldest entries incrementally instead of wiping on cap.
final class TranscriptHeightCache {
    @MainActor static let shared = TranscriptHeightCache(maxEntries: 16_384)

    private var storage: [TranscriptHeightCacheKey: CGFloat] = [:]
    private var keysByItemId: [String: Set<TranscriptHeightCacheKey>] = [:]
    private var order: [TranscriptHeightCacheKey] = []
    private var orderHead = 0
    private let maxEntries: Int
    private(set) var hits = 0
    private(set) var misses = 0

    init(maxEntries: Int = 16_384) { self.maxEntries = max(64, maxEntries) }
    var count: Int { storage.count }

    func peek(for key: TranscriptHeightCacheKey) -> CGFloat? { storage[key] }

    func height(for key: TranscriptHeightCacheKey) -> CGFloat? {
        if let cached = storage[key] { hits += 1; return cached }
        misses += 1
        return nil
    }

    func store(_ height: CGFloat, for key: TranscriptHeightCacheKey) {
        if storage[key] == nil {
            evictIfNeeded()
            order.append(key)
            keysByItemId[key.itemId, default: []].insert(key)
        }
        storage[key] = height
    }

    func invalidate(itemId: String) {
        guard let keys = keysByItemId.removeValue(forKey: itemId) else { return }
        for key in keys { storage.removeValue(forKey: key) }
    }

    private func evictIfNeeded() {
        while storage.count >= maxEntries && orderHead < order.count {
            let oldest = order[orderHead]
            orderHead += 1
            if storage.removeValue(forKey: oldest) != nil {
                if var set = keysByItemId[oldest.itemId] {
                    set.remove(oldest)
                    if set.isEmpty { keysByItemId.removeValue(forKey: oldest.itemId) }
                    else { keysByItemId[oldest.itemId] = set }
                }
            }
        }
        if orderHead > 1024 && orderHead * 2 >= order.count {
            order.removeFirst(orderHead)
            orderHead = 0
        }
    }
}

struct TranscriptPreparedCodeBlock {
    let language: String?
    let code: String
    let lineCount: Int
    let attributed: NSAttributedString
    let measuredWidth: CGFloat
}

enum TranscriptAssistantSegment {
    case prose(NSAttributedString)
    case quote(NSAttributedString)
    case codeBlock(TranscriptPreparedCodeBlock)
    case thematicBreak
}

/// Bounded O(1) cache for built assistant segments and highlighted code blocks so `heightOfRow`,
/// `viewFor`, and streaming updates share rendered output without re-parsing or re-highlighting.
final class TranscriptRenderCache {
    @MainActor static let shared = TranscriptRenderCache()

    private struct RowKey: Hashable {
        let itemId: String, contentHash: UInt64, fontScale: TranscriptFontScale, isDark: Bool, accent: MacAccentPreset
    }
    private struct CodeKey: Hashable {
        let language: String?, codeHash: UInt64, fontTenths: Int, isDark: Bool
    }

    private var rowCache: [RowKey: [TranscriptAssistantSegment]] = [:]
    private var rowOrder: [RowKey] = []
    private var rowHead = 0
    private var codeCache: [CodeKey: (NSAttributedString, CGFloat)] = [:]
    private var codeOrder: [CodeKey] = []
    private var codeHead = 0
    private let maxRows: Int
    private let maxCodeBlocks: Int

    init(maxRows: Int = 256, maxCodeBlocks: Int = 256) {
        self.maxRows = max(32, maxRows)
        self.maxCodeBlocks = max(32, maxCodeBlocks)
    }

    func segments(
        for entry: TranscriptRowEntry,
        style: TranscriptRenderStyle,
        build: () -> [TranscriptAssistantSegment]
    ) -> [TranscriptAssistantSegment] {
        let key = RowKey(itemId: entry.itemId, contentHash: entry.contentHash, fontScale: style.fontScale, isDark: style.isDark, accent: style.accentPreset)
        if let cached = rowCache[key] { return cached }
        let built = build()
        while rowCache.count >= maxRows && rowHead < rowOrder.count {
            rowCache.removeValue(forKey: rowOrder[rowHead]); rowHead += 1
        }
        if rowHead > 128 && rowHead * 2 >= rowOrder.count { rowOrder.removeFirst(rowHead); rowHead = 0 }
        rowOrder.append(key)
        rowCache[key] = built
        return built
    }

    func highlightedCode(
        _ code: String,
        language: String?,
        fontSize: CGFloat,
        style: TranscriptRenderStyle
    ) -> (attributed: NSAttributedString, measuredWidth: CGFloat) {
        let key = CodeKey(
            language: language,
            codeHash: TranscriptRowDiff.hashString(code),
            fontTenths: Int((fontSize * 10).rounded()),
            isDark: style.isDark
        )
        if let cached = codeCache[key] { return cached }
        let attr = TranscriptRowRenderer.buildHighlightedCode(code, language: language, fontSize: fontSize, style: style)
        let width = TranscriptRowRenderer.measureSingleLineMaxWidth(attr)
        while codeCache.count >= maxCodeBlocks && codeHead < codeOrder.count {
            codeCache.removeValue(forKey: codeOrder[codeHead]); codeHead += 1
        }
        if codeHead > 128 && codeHead * 2 >= codeOrder.count { codeOrder.removeFirst(codeHead); codeHead = 0 }
        codeOrder.append(key)
        codeCache[key] = (attr, width)
        return (attr, width)
    }
}

struct TranscriptRowEntry {
    let row: FfiTranscriptRow
    let contentHash: UInt64
    var itemId: String { row.itemId }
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
        var h: UInt64 = 0xcbf29ce484222325
        func mix(_ bytes: String.UTF8View) {
            for b in bytes { h ^= UInt64(b); h &*= 0x100000001b3 }
            h ^= 0xff; h &*= 0x100000001b3
        }
        func mixOpt(_ v: String?) {
            h ^= (v == nil ? 0 : 1); h &*= 0x100000001b3
            if let v { mix(v.utf8) }
        }
        mix(row.itemType.utf8); mixOpt(row.status)
        h ^= row.streaming ? 0x55 : 0xaa; h &*= 0x100000001b3
        mixOpt(row.title); mixOpt(row.text); mixOpt(row.detail)
        return h
    }

    static func visuallyEqual(_ a: FfiTranscriptRow, _ b: FfiTranscriptRow) -> Bool {
        a.itemId == b.itemId && a.itemType == b.itemType && a.streaming == b.streaming
            && a.status == b.status && a.title == b.title && a.text == b.text && a.detail == b.detail
    }

    static func diff(
        from old: [TranscriptRowEntry],
        to new: [FfiTranscriptRow]
    ) -> (entries: [TranscriptRowEntry], changes: TranscriptRowChangeSet) {
        if old.isEmpty && new.isEmpty { return ([], .noChange) }
        if old.isEmpty || new.isEmpty {
            return (new.map { TranscriptRowEntry(row: $0, contentHash: contentHash(for: $0)) }, .reloadAll)
        }

        if new.count >= old.count, (0..<old.count).allSatisfy({ old[$0].itemId == new[$0].itemId }) {
            var updated = IndexSet(), next: [TranscriptRowEntry] = []
            next.reserveCapacity(new.count)
            for i in 0..<old.count {
                if visuallyEqual(old[i].row, new[i]) { next.append(old[i]) }
                else { updated.insert(i); next.append(TranscriptRowEntry(row: new[i], contentHash: contentHash(for: new[i]))) }
            }
            for i in old.count..<new.count { next.append(TranscriptRowEntry(row: new[i], contentHash: contentHash(for: new[i]))) }
            let inserted = new.count > old.count ? IndexSet(integersIn: old.count..<new.count) : IndexSet()
            return (next, inserted.isEmpty && updated.isEmpty ? .noChange : .incremental(removed: IndexSet(), inserted: inserted, updated: updated))
        }

        let oldIds = old.map(\.itemId), newIds = new.map(\.itemId)
        if Set(oldIds).count != oldIds.count || Set(newIds).count != newIds.count {
            return (new.map { TranscriptRowEntry(row: $0, contentHash: contentHash(for: $0)) }, .reloadAll)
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
                if let prev = oldById[row.itemId], visuallyEqual(prev.row, row) { return prev }
                return TranscriptRowEntry(row: row, contentHash: contentHash(for: row))
            }
            return (next, .reloadAll)
        }

        var next: [TranscriptRowEntry] = [], updated = IndexSet(), oldIdx = 0
        next.reserveCapacity(new.count)
        for newIdx in 0..<new.count {
            if inserted.contains(newIdx) {
                next.append(TranscriptRowEntry(row: new[newIdx], contentHash: contentHash(for: new[newIdx])))
                continue
            }
            while oldIdx < old.count && removed.contains(oldIdx) { oldIdx += 1 }
            if oldIdx < old.count, visuallyEqual(old[oldIdx].row, new[newIdx]) { next.append(old[oldIdx]) }
            else { updated.insert(newIdx); next.append(TranscriptRowEntry(row: new[newIdx], contentHash: contentHash(for: new[newIdx]))) }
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
    mutating func observeScroll(visibleMaxY: CGFloat, documentHeight: CGFloat, viewportHeight: CGFloat, bottomInset: CGFloat = 0, isProgrammaticScroll: Bool) -> Bool {
        guard !isProgrammaticScroll else { return false }
        let near = Self.isNearBottom(visibleMaxY: visibleMaxY, documentHeight: documentHeight, viewportHeight: viewportHeight, bottomInset: bottomInset)
        guard near != isPinnedToBottom else { return false }
        isPinnedToBottom = near
        return true
    }

    @discardableResult mutating func pinToBottom() -> Bool { let c = !isPinnedToBottom; isPinnedToBottom = true; return c }
    mutating func markInitialScrollDone() { hasInitializedScroll = true }
    mutating func resetForThreadSwitch() { isPinnedToBottom = true; hasInitializedScroll = false }
}

enum TranscriptRowKind: String {
    case user = "TranscriptUserCell", assistant = "TranscriptAssistantCell", thinking = "TranscriptThinkingCell"
    case tool = "TranscriptToolCell", checkpoint = "TranscriptCheckpointCell", error = "TranscriptErrorCell"

    var identifier: NSUserInterfaceItemIdentifier { NSUserInterfaceItemIdentifier(rawValue) }

    static func classify(_ row: FfiTranscriptRow) -> TranscriptRowKind {
        switch row.itemType {
        case "user_message": return .user
        case "assistant_message", "proposed_plan": return .assistant
        case "reasoning": return .thinking
        case "command_execution", "file_change", "subagent": return .tool
        case "checkpoint": return .checkpoint
        case "error": return .error
        default: return TranscriptRowRenderer.combinedBody(for: row).isEmpty ? .checkpoint : .tool
        }
    }
}

struct TranscriptToolAppearance {
    let symbol: String, iconColor: NSColor, label: String, fileStyle: FileTypeStyle?, highlightLanguage: String?
}

enum TranscriptRowRenderer {
    static func combinedBody(for row: FfiTranscriptRow) -> String {
        var combined = row.text ?? ""
        if let detail = row.detail, !detail.isEmpty {
            if !combined.isEmpty { combined += "\n\n" }
            combined += detail
        }
        return combined
    }

    static func firstNonEmptyLine(of text: String) -> String? {
        text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.first(where: { !$0.isEmpty })
    }

    static func lineCount(of text: String) -> Int {
        text.isEmpty ? 1 : max(1, text.split(separator: "\n", omittingEmptySubsequences: false).count)
    }

    static func toolAppearance(for row: FfiTranscriptRow) -> TranscriptToolAppearance {
        switch row.itemType {
        case "command_execution":
            return TranscriptToolAppearance(symbol: "terminal", iconColor: NSColor(Color(red: 0.54, green: 0.84, blue: 0.48)), label: row.title?.isEmpty == false ? row.title! : "Shell", fileStyle: nil, highlightLanguage: "bash")
        case "file_change":
            let path = row.title?.isEmpty == false ? row.title! : "File edit"
            let fs = FileTypeStyle.forPath(path)
            return TranscriptToolAppearance(symbol: fs.symbol, iconColor: NSColor(fs.color), label: path, fileStyle: fs, highlightLanguage: "diff")
        case "subagent":
            return TranscriptToolAppearance(symbol: "person.2", iconColor: NSColor(Color(red: 0.75, green: 0.58, blue: 0.97)), label: row.title?.isEmpty == false ? row.title! : "Subagent", fileStyle: nil, highlightLanguage: nil)
        default:
            return TranscriptToolAppearance(symbol: "wrench.and.screwdriver", iconColor: .secondaryLabelColor, label: row.title?.isEmpty == false ? row.title! : row.itemType, fileStyle: nil, highlightLanguage: nil)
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
        return ceil(attr.boundingRect(with: NSSize(width: max(40, width), height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading]).height) + 2
    }

    static func measureSingleLineMaxWidth(_ attr: NSAttributedString) -> CGFloat {
        guard attr.length > 0 else { return 0 }
        return ceil(attr.boundingRect(with: NSSize(width: .greatestFiniteMagnitude, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading]).width)
    }

    /// O(1) main-thread height estimate for far-offscreen rows without FFI markdown parsing or CoreText.
    static func estimateHeight(row: FfiTranscriptRow, contentWidth: CGFloat, style: TranscriptRenderStyle, expanded: Bool) -> CGFloat {
        let M = TranscriptLayoutMetrics.self
        switch TranscriptRowKind.classify(row) {
        case .checkpoint: return M.checkpointHeight
        case .thinking:
            let body = combinedBody(for: row)
            guard expanded, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return M.thinkingHeaderHeight }
            return M.thinkingHeaderHeight + M.thinkingExpandedGap + estimateProseHeight(body, width: max(80, contentWidth - 16), fontSize: max(CGFloat(style.proseFontSize) - 1, 11), lineSpacing: 4) + M.thinkingExpandedBottomPad
        case .tool:
            let body = combinedBody(for: row)
            guard expanded, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return M.toolHeaderHeight }
            return M.toolHeaderHeight + M.toolDrawerGap + M.toolDrawerHeight(lineCount: lineCount(of: body), codeFontSize: CGFloat(style.codeFontSize))
        case .user:
            let body = combinedBody(for: row)
            let maxW = max(80, min(M.userBubbleMaxWidth, max(140, contentWidth - M.userBubbleMinLeadingGap)) - M.userBubblePaddingH * 2)
            return M.userBubbleTopPadding + M.userBubblePaddingV * 2 + estimateProseHeight(body, width: maxW, fontSize: CGFloat(style.proseFontSize), lineSpacing: 3.5)
        case .error:
            let body = combinedBody(for: row)
            let w = max(80, contentWidth - M.errorCardPadding * 2 - M.errorIconColumnWidth)
            return M.errorCardPadding * 2 + M.errorTitleHeight + (body.isEmpty ? 0 : M.errorBodyGap + estimateProseHeight(body, width: w, fontSize: 12, lineSpacing: 3))
        case .assistant:
            let body = combinedBody(for: row)
            let isPlan = row.itemType == "proposed_plan"
            let inset: CGFloat = isPlan ? M.planCardPadding : 2
            let extraHeader: CGFloat = (isPlan || row.streaming) ? (M.assistantHeaderHeight + M.assistantHeaderGap) : 0
            return max(26, M.assistantPaddingV * 2 + inset * 2 + extraHeader + estimateProseHeight(body, width: max(80, contentWidth - inset * 2), fontSize: CGFloat(style.proseFontSize), lineSpacing: 4.5))
        }
    }

    private static func estimateProseHeight(_ text: String, width: CGFloat, fontSize: CGFloat, lineSpacing: CGFloat) -> CGFloat {
        let charsPerLine = max(12.0, Double(width) / max(5.5, Double(fontSize) * 0.56))
        var lines = 0
        for raw in text.split(separator: "\n", omittingEmptySubsequences: false) {
            lines += max(1, Int(ceil(Double(raw.count) / charsPerLine)))
        }
        return CGFloat(max(1, lines)) * (ceil(fontSize * 1.32) + lineSpacing)
    }

    static func cacheKey(for entry: TranscriptRowEntry, contentWidth: CGFloat, style: TranscriptRenderStyle, expanded: Bool) -> TranscriptHeightCacheKey {
        TranscriptHeightCacheKey(itemId: entry.itemId, contentHash: entry.contentHash, width: Int(contentWidth.rounded()), fontScale: style.fontScale, expanded: expanded)
    }

    static func measureHeight(
        for entry: TranscriptRowEntry,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        expanded: Bool,
        renderMarkdown: (String, String) -> [FfiRenderedBlock],
        heightCache: TranscriptHeightCache,
        renderCache: TranscriptRenderCache
    ) -> CGFloat {
        let key = cacheKey(for: entry, contentWidth: contentWidth, style: style, expanded: expanded)
        if let cached = heightCache.height(for: key) { return cached }
        let h = computeExactHeight(entry: entry, contentWidth: CGFloat(key.width), style: style, expanded: expanded, renderMarkdown: renderMarkdown, renderCache: renderCache)
        heightCache.store(h, for: key)
        return h
    }

    static func computeExactHeight(
        entry: TranscriptRowEntry,
        contentWidth: CGFloat,
        style: TranscriptRenderStyle,
        expanded: Bool,
        renderMarkdown: (String, String) -> [FfiRenderedBlock],
        renderCache: TranscriptRenderCache
    ) -> CGFloat {
        let M = TranscriptLayoutMetrics.self
        let row = entry.row
        switch TranscriptRowKind.classify(row) {
        case .checkpoint:
            return M.checkpointHeight
        case .thinking:
            let body = combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines)
            guard expanded, !body.isEmpty else { return M.thinkingHeaderHeight }
            let w = max(80, contentWidth - M.thinkingRailLeading - M.thinkingRailWidth - M.thinkingRailGap)
            let attr = styledText(body, font: .systemFont(ofSize: max(CGFloat(style.proseFontSize) - 1, 11)), color: .secondaryLabelColor, lineSpacing: 4)
            return M.thinkingHeaderHeight + M.thinkingExpandedGap + measureAttributedHeight(attr, width: w) + M.thinkingExpandedBottomPad
        case .tool:
            let body = combinedBody(for: row)
            guard expanded, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return M.toolHeaderHeight }
            return M.toolHeaderHeight + M.toolDrawerGap + M.toolDrawerHeight(lineCount: lineCount(of: body), codeFontSize: CGFloat(style.codeFontSize))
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
                switch seg {
                case .prose(let attr): total += measureAttributedHeight(attr, width: innerW)
                case .quote(let attr): total += measureAttributedHeight(attr, width: max(60, innerW - M.quoteRailWidth - M.quoteRailGap)) + M.quotePaddingV * 2
                case .codeBlock(let cb): total += M.codeCardHeight(lineCount: cb.lineCount, codeFontSize: CGFloat(style.codeFontSize))
                case .thematicBreak: total += M.thematicBreakHeight
                }
            }
            return max(26, total)
        }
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
            let blocks = renderMarkdown(row.itemId, body)
            if blocks.isEmpty {
                return [.prose(styledText(body, font: .systemFont(ofSize: CGFloat(style.proseFontSize)), color: .labelColor, lineSpacing: 4.5))]
            }

            var segments: [TranscriptAssistantSegment] = []
            var pendingProse = NSMutableAttributedString()
            func flushProse() {
                if pendingProse.length > 0 { segments.append(.prose(pendingProse)); pendingProse = NSMutableAttributedString() }
            }
            let base = CGFloat(style.proseFontSize), code = CGFloat(style.codeFontSize)

            for block in blocks {
                switch block {
                case .heading(let level, let spans):
                    let hadPrior = pendingProse.length > 0
                    if hadPrior { pendingProse.append(NSAttributedString(string: "\n")) }
                    let para = NSMutableParagraphStyle()
                    para.paragraphSpacingBefore = hadPrior ? (level <= 2 ? 12 : 8) : (level <= 2 ? 4 : 2)
                    para.paragraphSpacing = 4; para.lineSpacing = 3
                    let size: CGFloat = level <= 1 ? base + 4 : (level == 2 ? base + 1.5 : base + 0.3)
                    appendSpans(spans, to: pendingProse, baseSize: size, codeSize: code, forceBold: true, muted: false, paragraphStyle: para, style: style)
                case .paragraph(let spans):
                    let hadPrior = pendingProse.length > 0
                    if hadPrior { pendingProse.append(NSAttributedString(string: "\n")) }
                    let para = NSMutableParagraphStyle()
                    para.paragraphSpacingBefore = hadPrior ? 7 : 0; para.lineSpacing = 4.5
                    appendSpans(spans, to: pendingProse, baseSize: base, codeSize: code, forceBold: false, muted: false, paragraphStyle: para, style: style)
                case .listItem(let orderedIndex, let spans):
                    let hadPrior = pendingProse.length > 0
                    if hadPrior { pendingProse.append(NSAttributedString(string: "\n")) }
                    let para = NSMutableParagraphStyle()
                    para.paragraphSpacingBefore = hadPrior ? 5 : 0; para.firstLineHeadIndent = 4; para.headIndent = 20; para.lineSpacing = 4
                    pendingProse.append(NSAttributedString(string: orderedIndex.map { "\($0). " } ?? "•  ", attributes: [
                        .font: NSFont.systemFont(ofSize: max(base - 0.5, 11.5), weight: .medium),
                        .foregroundColor: NSColor.secondaryLabelColor,
                        .paragraphStyle: para,
                    ]))
                    appendSpans(spans, to: pendingProse, baseSize: base, codeSize: code, forceBold: false, muted: false, paragraphStyle: para, style: style)
                case .quote(let spans):
                    flushProse()
                    let out = NSMutableAttributedString(), para = NSMutableParagraphStyle(); para.lineSpacing = 4
                    appendSpans(spans, to: out, baseSize: max(base - 0.5, 11.5), codeSize: code, forceBold: false, muted: true, paragraphStyle: para, style: style)
                    segments.append(.quote(out))
                case .codeBlock(let language, let codeText):
                    flushProse()
                    let prepared = renderCache.highlightedCode(codeText, language: language, fontSize: code, style: style)
                    segments.append(.codeBlock(TranscriptPreparedCodeBlock(
                        language: language,
                        code: codeText,
                        lineCount: lineCount(of: codeText),
                        attributed: prepared.attributed,
                        measuredWidth: prepared.measuredWidth
                    )))
                case .thematicBreak:
                    flushProse()
                    segments.append(.thematicBreak)
                }
            }
            flushProse()
            return segments
        }
    }

    static func buildHighlightedCode(_ code: String, language: String?, fontSize: CGFloat, style: TranscriptRenderStyle) -> NSAttributedString {
        let lineH = TranscriptLayoutMetrics.codeLineHeight(fontSize: fontSize)
        let para = NSMutableParagraphStyle(); para.minimumLineHeight = lineH; para.maximumLineHeight = lineH
        let baseFont = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let italicFont = NSFontManager.shared.convert(baseFont, toHaveTrait: .italicFontMask)
        let fallback = NSColor(style.isDark ? Color(red: 0.85, green: 0.87, blue: 0.92) : Color(red: 0.14, green: 0.16, blue: 0.20))

        let highlighted = CodeSyntaxHighlighter.highlight(code, language: language, colorScheme: style.colorScheme)
        let out = NSMutableAttributedString()
        for run in highlighted.runs {
            let chunk = String(highlighted[run.range].characters)
            let fg = run[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self].map { NSColor($0) } ?? fallback
            let font = run[AttributeScopes.SwiftUIAttributes.FontAttribute.self] != nil ? italicFont : baseFont
            out.append(NSAttributedString(string: chunk, attributes: [.font: font, .foregroundColor: fg, .paragraphStyle: para]))
        }
        return out
    }

    private static func appendSpans(
        _ spans: [FfiStyledSpan], to out: NSMutableAttributedString, baseSize: CGFloat, codeSize: CGFloat,
        forceBold: Bool, muted: Bool, paragraphStyle: NSParagraphStyle, style: TranscriptRenderStyle
    ) {
        let theme = style.theme
        for span in spans {
            var attrs: [NSAttributedString.Key: Any] = [
                .paragraphStyle: paragraphStyle,
                .foregroundColor: muted ? NSColor.secondaryLabelColor : NSColor.labelColor,
            ]
            if span.code {
                attrs[.font] = NSFont.monospacedSystemFont(ofSize: max(codeSize, 10.5), weight: .regular)
                if FileTypeStyle.looksLikeFilePath(span.text) {
                    let fs = FileTypeStyle.forPath(span.text)
                    attrs[.foregroundColor] = NSColor(fs.color)
                    attrs[.backgroundColor] = NSColor(fs.color.opacity(style.isDark ? 0.14 : 0.10))
                } else {
                    attrs[.foregroundColor] = NSColor(theme.codeInlineFg)
                    attrs[.backgroundColor] = NSColor(theme.codeInlineBg)
                }
            } else {
                var font = NSFont.systemFont(ofSize: baseSize, weight: (forceBold || span.bold) ? .semibold : .regular)
                if span.italic { font = NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask) }
                attrs[.font] = font
            }
            if span.strikethrough { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = span.linkUrl, let url = URL(string: link) {
                attrs[.link] = url
                attrs[.foregroundColor] = style.accentNSColor
            }
            out.append(NSAttributedString(string: span.text, attributes: attrs))
        }
    }
}
