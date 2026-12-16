import AppKit
import SwiftUI

/// High-performance AppKit `NSTableView` + TextKit 2 `NSTextView` transcript renderer.
/// Uses `t3-render` Markdown blocks to style headings, bold/italic, inline code, links,
/// quotes, lists, and fenced code blocks inside native selectable `NSAttributedString`s.
struct TranscriptTableView: NSViewRepresentable {
    let rows: [FfiTranscriptRow]
    let renderMarkdown: (String, String) -> [FfiRenderedBlock]

    func makeCoordinator() -> Coordinator {
        Coordinator(renderMarkdown: renderMarkdown)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false

        let tableView = NSTableView()
        tableView.headerView = nil
        tableView.backgroundColor = .clear
        tableView.selectionHighlightStyle = .none
        tableView.intercellSpacing = NSSize(width: 0, height: 10)
        tableView.usesAutomaticRowHeights = true
        tableView.columnAutoresizingStyle = .uniformColumnAutoresizingStyle

        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("TranscriptColumn"))
        column.resizingMask = .autoresizingMask
        tableView.addTableColumn(column)

        tableView.delegate = context.coordinator
        tableView.dataSource = context.coordinator

        scrollView.documentView = tableView
        context.coordinator.tableView = tableView
        context.coordinator.scrollView = scrollView
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.renderMarkdown = renderMarkdown
        context.coordinator.apply(rows: rows)
    }

    final class Coordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
        weak var tableView: NSTableView?
        weak var scrollView: NSScrollView?
        var renderMarkdown: (String, String) -> [FfiRenderedBlock]
        private var rows: [FfiTranscriptRow] = []

        init(renderMarkdown: @escaping (String, String) -> [FfiRenderedBlock]) {
            self.renderMarkdown = renderMarkdown
        }

        private func isPinnedNearBottom() -> Bool {
            guard let scrollView, let docView = scrollView.documentView else { return true }
            let visibleBottom = scrollView.contentView.bounds.maxY
            return docView.bounds.height - visibleBottom < 90
        }

        private func scrollToBottomIfNeeded(wasPinned: Bool) {
            guard wasPinned, let tableView, !rows.isEmpty else { return }
            tableView.scrollRowToVisible(rows.count - 1)
        }

        func apply(rows next: [FfiTranscriptRow]) {
            guard let tableView else {
                self.rows = next
                return
            }
            let wasPinned = isPinnedNearBottom()
            let prev = self.rows

            if prev.count == next.count, !prev.isEmpty {
                var changedIndexes = IndexSet()
                for i in 0..<prev.count where prev[i] != next[i] {
                    changedIndexes.insert(i)
                }
                self.rows = next
                if changedIndexes.isEmpty { return }
                if changedIndexes.count <= 4 {
                    tableView.reloadData(forRowIndexes: changedIndexes, columnIndexes: IndexSet(integer: 0))
                    tableView.noteHeightOfRows(withIndexesChanged: changedIndexes)
                    scrollToBottomIfNeeded(wasPinned: wasPinned)
                    return
                }
            }

            self.rows = next
            tableView.reloadData()
            scrollToBottomIfNeeded(wasPinned: wasPinned)
        }

        func numberOfRows(in tableView: NSTableView) -> Int {
            rows.count
        }

        func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
            let item = rows[row]
            let cellId = NSUserInterfaceItemIdentifier("TranscriptCell")
            let cell = (tableView.makeView(withIdentifier: cellId, owner: self) as? TranscriptCellView)
                ?? TranscriptCellView(identifier: cellId)
            cell.configure(with: item, renderMarkdown: renderMarkdown)
            return cell
        }
    }
}

private final class TranscriptCellView: NSTableCellView {
    private let card = NSView()
    private let headerLabel = NSTextField(labelWithString: "")
    private let bodyTextView = NSTextView()

    init(identifier: NSUserInterfaceItemIdentifier) {
        super.init(frame: .zero)
        self.identifier = identifier
        wantsLayer = true

        card.wantsLayer = true
        card.layer?.cornerRadius = 10
        card.translatesAutoresizingMaskIntoConstraints = false
        addSubview(card)

        headerLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        headerLabel.textColor = .secondaryLabelColor
        headerLabel.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(headerLabel)

        bodyTextView.isEditable = false
        bodyTextView.isSelectable = true
        bodyTextView.drawsBackground = false
        bodyTextView.isVerticallyResizable = false
        bodyTextView.isHorizontallyResizable = false
        bodyTextView.textContainerInset = .zero
        bodyTextView.textContainer?.lineFragmentPadding = 0
        bodyTextView.textContainer?.widthTracksTextView = true
        bodyTextView.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(bodyTextView)

        NSLayoutConstraint.activate([
            card.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            card.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2),
            card.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            card.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),

            headerLabel.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
            headerLabel.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            headerLabel.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),

            bodyTextView.topAnchor.constraint(equalTo: headerLabel.bottomAnchor, constant: 6),
            bodyTextView.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            bodyTextView.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            bodyTextView.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func configure(
        with row: FfiTranscriptRow,
        renderMarkdown: (String, String) -> [FfiRenderedBlock]
    ) {
        let isUser = row.itemType == "user_message"
        let isCodeLike = row.itemType == "command_execution" || row.itemType == "file_change"
        let isMarkdown = row.itemType == "assistant_message" || row.itemType == "proposed_plan"
        let isError = row.itemType == "error"

        let badge: String
        switch row.itemType {
        case "user_message": badge = "You"
        case "assistant_message": badge = row.streaming ? "Assistant · streaming..." : "Assistant"
        case "reasoning": badge = row.streaming ? "Thinking..." : "Thinking"
        case "command_execution": badge = row.title ?? "Shell Command"
        case "file_change": badge = "File · \(row.title ?? "")"
        case "proposed_plan": badge = "Proposed Plan"
        case "subagent": badge = "Subagent"
        case "error": badge = "Error"
        default: badge = row.title ?? row.itemType
        }
        headerLabel.stringValue = badge

        if isUser {
            card.layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.14).cgColor
        } else if isError {
            card.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(0.14).cgColor
        } else if isCodeLike || row.itemType == "reasoning" {
            card.layer?.backgroundColor = NSColor.textBackgroundColor.withAlphaComponent(0.55).cgColor
        } else {
            card.layer?.backgroundColor = NSColor.controlBackgroundColor.withAlphaComponent(0.5).cgColor
        }

        var combined = row.text ?? ""
        if let detail = row.detail, !detail.isEmpty {
            if !combined.isEmpty { combined += "\n\n" }
            combined += detail
        }
        if combined.isEmpty {
            combined = row.status ?? ""
        }

        if isMarkdown, !combined.isEmpty {
            let blocks = renderMarkdown(row.itemId, combined)
            bodyTextView.textStorage?.setAttributedString(buildAttributedMarkdown(blocks))
        } else {
            let font: NSFont = isCodeLike
                ? NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
                : (row.itemType == "reasoning"
                    ? NSFont.systemFont(ofSize: 12.5, weight: .regular)
                    : NSFont.systemFont(ofSize: 13.5, weight: .regular))
            let color: NSColor = row.itemType == "reasoning" ? .secondaryLabelColor : .labelColor
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: color,
            ]
            bodyTextView.textStorage?.setAttributedString(NSAttributedString(string: combined, attributes: attrs))
        }
        bodyTextView.invalidateIntrinsicContentSize()
    }

    private func buildAttributedMarkdown(_ blocks: [FfiRenderedBlock]) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for (idx, block) in blocks.enumerated() {
            if idx > 0 {
                out.append(NSAttributedString(string: "\n\n"))
            }
            switch block {
            case .heading(let level, let spans):
                let size: CGFloat = level <= 1 ? 18 : (level == 2 ? 15.5 : 14)
                appendSpans(spans, to: out, baseSize: size, forceBold: true, baseColor: .labelColor)
            case .paragraph(let spans):
                appendSpans(spans, to: out, baseSize: 13.5, forceBold: false, baseColor: .labelColor)
            case .quote(let spans):
                out.append(NSAttributedString(string: "▎ ", attributes: [
                    .font: NSFont.systemFont(ofSize: 13.5),
                    .foregroundColor: NSColor.tertiaryLabelColor,
                ]))
                appendSpans(spans, to: out, baseSize: 13, forceBold: false, baseColor: .secondaryLabelColor)
            case .listItem(let orderedIndex, let spans):
                let prefix = orderedIndex.map { "\($0). " } ?? "• "
                out.append(NSAttributedString(string: prefix, attributes: [
                    .font: NSFont.systemFont(ofSize: 13.5, weight: .medium),
                    .foregroundColor: NSColor.secondaryLabelColor,
                ]))
                appendSpans(spans, to: out, baseSize: 13.5, forceBold: false, baseColor: .labelColor)
            case .codeBlock(let language, let code):
                if let lang = language, !lang.isEmpty {
                    out.append(NSAttributedString(string: "\(lang)\n", attributes: [
                        .font: NSFont.monospacedSystemFont(ofSize: 10.5, weight: .semibold),
                        .foregroundColor: NSColor.secondaryLabelColor,
                    ]))
                }
                out.append(NSAttributedString(string: code, attributes: [
                    .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .regular),
                    .foregroundColor: NSColor.labelColor,
                    .backgroundColor: NSColor.textBackgroundColor.withAlphaComponent(0.85),
                ]))
            case .thematicBreak:
                out.append(NSAttributedString(string: "──────────", attributes: [
                    .font: NSFont.systemFont(ofSize: 11),
                    .foregroundColor: NSColor.separatorColor,
                ]))
            }
        }
        return out
    }

    private func appendSpans(
        _ spans: [FfiStyledSpan],
        to out: NSMutableAttributedString,
        baseSize: CGFloat,
        forceBold: Bool,
        baseColor: NSColor
    ) {
        for span in spans {
            var attrs: [NSAttributedString.Key: Any] = [
                .foregroundColor: baseColor,
            ]
            if span.code {
                attrs[.font] = NSFont.monospacedSystemFont(ofSize: max(11.5, baseSize - 1), weight: .regular)
                attrs[.backgroundColor] = NSColor.quaternaryLabelColor.withAlphaComponent(0.35)
            } else {
                let weight: NSFont.Weight = (forceBold || span.bold) ? .semibold : .regular
                var font = NSFont.systemFont(ofSize: baseSize, weight: weight)
                if span.italic {
                    font = NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask)
                }
                attrs[.font] = font
            }
            if span.strikethrough {
                attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            }
            if let urlStr = span.linkUrl, let url = URL(string: urlStr) {
                attrs[.link] = url
                attrs[.foregroundColor] = NSColor.linkColor
            }
            out.append(NSAttributedString(string: span.text, attributes: attrs))
        }
    }
}
