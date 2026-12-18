import AppKit
import SwiftUI

/// Kettu-inspired native macOS conversation transcript view.
/// - Clean borderless editorial prose for Assistant responses
/// - Quiet borderless inline disclosure with left rail & full word-wrapping for Thinking
/// - Compact timeline rows for Shell / File / Subagent tool calls (expanding cleanly on demand)
/// - Crisp right-aligned bubbles for User messages
struct TranscriptTableView: View, Equatable {
    let rowStore: ThreadRowStore<FfiTranscriptRow>
    let core: T3ClientCore
    var highlightedRowId: ExactItemID? = nil

    @State private var pinnedToBottom = true
    @State private var lastScrolledRowId: ExactItemID?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.rowStore === rhs.rowStore
            && lhs.core === rhs.core
            && lhs.highlightedRowId == rhs.highlightedRowId
    }

    var body: some View {
        ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                ScrollView(.vertical) {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(rowStore.rows) { model in
                            let isHighlighted = highlightedRowId == model.exactId
                            TranscriptRowView(model: model, core: core)
                                .equatable()
                                .padding(isHighlighted ? 4 : 0)
                                .background(
                                    isHighlighted
                                        ? RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .fill(Color.accentColor.opacity(0.10))
                                        : nil
                                )
                                .overlay(
                                    isHighlighted
                                        ? RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .strokeBorder(Color.accentColor.opacity(0.65), lineWidth: 1.2)
                                        : nil
                                )
                                .id(model.exactId)
                        }
                        TailScrollObserver(lastRow: rowStore.rows.last) {
                            if pinnedToBottom {
                                scrollToBottom(proxy: proxy, animated: false)
                            }
                        }
                        Color.clear
                            .frame(height: 1)
                            .id("__transcript_bottom__")
                            .onAppear { pinnedToBottom = true }
                            .onDisappear { pinnedToBottom = false }
                    }
                    .frame(maxWidth: 780, alignment: .leading)
                    .padding(.horizontal, 28)
                    .padding(.top, 18)
                    .padding(.bottom, 16)
                    .frame(maxWidth: .infinity)
                }
                .onAppear {
                    scrollToBottom(proxy: proxy, animated: false)
                }
                .onChange(of: rowStore.rows.last?.exactId) { _, newLastId in
                    guard let newLastId, newLastId != lastScrolledRowId else { return }
                    lastScrolledRowId = newLastId
                    if pinnedToBottom {
                        scrollToBottom(proxy: proxy, animated: true)
                    }
                }
                .onChange(of: highlightedRowId) { _, targetId in
                    if let targetId {
                        pinnedToBottom = false
                        withAnimation(.easeInOut(duration: 0.16)) {
                            proxy.scrollTo(targetId, anchor: .center)
                        }
                    }
                }

                if !pinnedToBottom && !rowStore.rows.isEmpty {
                    Button {
                        pinnedToBottom = true
                        scrollToBottom(proxy: proxy, animated: true)
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 28, height: 28)
                            .background(.regularMaterial, in: Circle())
                            .overlay(Circle().strokeBorder(Color(nsColor: .separatorColor).opacity(0.7), lineWidth: 0.7))
                            .shadow(color: .black.opacity(0.22), radius: 6, y: 2)
                    }
                    .buttonStyle(.plain)
                    .help("Scroll to latest message")
                    .padding(.trailing, 22)
                    .padding(.bottom, 12)
                }
            }
        }
    }

    private func scrollToBottom(proxy: ScrollViewProxy, animated: Bool) {
        if animated {
            withAnimation(.easeOut(duration: 0.16)) {
                proxy.scrollTo("__transcript_bottom__", anchor: .bottom)
            }
        } else {
            proxy.scrollTo("__transcript_bottom__", anchor: .bottom)
        }
    }
}

private struct TailScrollObserver: View {
    let lastRow: ObservableTranscriptRow<FfiTranscriptRow>?
    let onGrow: () -> Void

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .onChange(of: lastRow?.row.text?.count) { _, _ in
                onGrow()
            }
    }
}

private struct TranscriptRowView: View, Equatable {
    let model: ObservableTranscriptRow<FfiTranscriptRow>
    let core: T3ClientCore

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.core === rhs.core
    }

    var body: some View {
        let row = model.row
        switch row.itemType {
        case "user_message":
            UserMessageBubble(row: row)
                .padding(.top, 6)
        case "assistant_message", "proposed_plan":
            AssistantMessageView(row: row, core: core)
                .equatable()
        case "reasoning":
            ThinkingDisclosureView(row: row)
        case "command_execution":
            ToolTimelineRow(
                row: row,
                icon: "terminal",
                iconColor: Color(red: 0.54, green: 0.84, blue: 0.48),
                label: row.title?.isEmpty == false ? row.title! : "Shell",
                fileStyle: nil,
                highlightLanguage: "bash"
            )
        case "file_change":
            let path = row.title?.isEmpty == false ? row.title! : "File edit"
            let fStyle = FileTypeStyle.forPath(path)
            ToolTimelineRow(
                row: row,
                icon: fStyle.symbol,
                iconColor: fStyle.color,
                label: path,
                fileStyle: fStyle,
                highlightLanguage: "diff"
            )
        case "subagent":
            ToolTimelineRow(
                row: row,
                icon: "person.2",
                iconColor: Color(red: 0.75, green: 0.58, blue: 0.97),
                label: row.title?.isEmpty == false ? row.title! : "Subagent",
                fileStyle: nil,
                highlightLanguage: nil
            )
        case "checkpoint":
            CheckpointDividerView(title: row.title)
        case "error":
            ErrorCalloutView(row: row)
        default:
            if combinedBody(for: row).isEmpty {
                CheckpointDividerView(title: row.title ?? row.itemType)
            } else {
                ToolTimelineRow(
                    row: row,
                    icon: "wrench.and.screwdriver",
                    iconColor: .secondary,
                    label: row.title?.isEmpty == false ? row.title! : row.itemType,
                    fileStyle: nil,
                    highlightLanguage: nil
                )
            }
        }
    }
}

// MARK: - User Message

private struct UserMessageBubble: View {
    let row: FfiTranscriptRow
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    @State private var hovered = false
    @State private var copied = false

    private var content: String { combinedBody(for: row) }
    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        HStack(alignment: .bottom, spacing: 6) {
            Spacer(minLength: 72)
            if hovered || copied {
                HStack(spacing: 4) {
                    Button {
                        store.reusePromptInActiveComposer(content)
                    } label: {
                        Image(systemName: "arrow.uturn.left")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(4)
                            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("Edit / reuse in composer")
                    CopyIconButton(text: content, copied: $copied)
                }
                .padding(.bottom, 4)
            }
            Text(content.isEmpty ? " " : content)
                .font(.system(size: prefs.proseFontSize))
                .lineSpacing(3.5)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(theme.userBubbleBg)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(theme.userBubbleBorder, lineWidth: 0.8)
                )
                .frame(maxWidth: 580, alignment: .trailing)
        }
        .onHover { hovered = $0 }
    }
}

// MARK: - Assistant Message (Clean Editorial Prose)

private struct AssistantMessageView: View, Equatable {
    let row: FfiTranscriptRow
    let core: T3ClientCore
    @Environment(ClientStore.self) private var store
    @State private var hovered = false
    @State private var copied = false

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row && lhs.core === rhs.core
    }

    private var content: String { combinedBody(for: row) }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            VStack(alignment: .leading, spacing: 8) {
                if row.itemType == "proposed_plan" {
                    HStack(spacing: 6) {
                        Image(systemName: "list.bullet.clipboard")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color.accentColor)
                        Text("Proposed Plan")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(Color.accentColor)
                    }
                } else if row.streaming {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("Responding…")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.tertiary)
                    }
                }

                if !content.isEmpty {
                    let blocks = core.renderMarkdown(itemId: row.itemId, markdown: content)
                    if blocks.isEmpty {
                        Text(content)
                            .font(.system(size: prefs.proseFontSize))
                            .lineSpacing(4.5)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        MarkdownBlocksView(blocks: blocks)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(row.itemType == "proposed_plan" ? 14 : 2)
            .background {
                if row.itemType == "proposed_plan" {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(Color.accentColor.opacity(0.06))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(Color.accentColor.opacity(0.22), lineWidth: 0.8)
                        )
                }
            }

            if (hovered || copied) && !content.isEmpty {
                HStack(spacing: 4) {
                    Button {
                        store.forkThreadFromResponse(content)
                    } label: {
                        Image(systemName: "tuningfork")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(4)
                            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("Fork new thread from this response")
                    CopyIconButton(text: content, copied: $copied)
                }
                .padding(.top, 2)
                .padding(.trailing, 2)
            }
        }
        .padding(.vertical, 2)
        .onHover { hovered = $0 }
    }
}

// MARK: - Thinking (Quiet Borderless Disclosure with Word-Wrapped Left Rail)

private struct ThinkingDisclosureView: View {
    let row: FfiTranscriptRow
    @State private var expanded: Bool

    init(row: FfiTranscriptRow) {
        self.row = row
        self._expanded = State(initialValue: row.streaming || MacPreferences.shared.expandThinkingByDefault)
    }

    private var content: String { combinedBody(for: row).trimmingCharacters(in: .whitespacesAndNewlines) }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeInOut(duration: 0.14)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    if row.streaming {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(.tertiary)
                            .frame(width: 10)
                    }
                    Text(row.streaming ? "Thinking…" : "Thought")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)
                    if !expanded, let firstLine = firstNonEmptyLine(of: content) {
                        Text(firstLine)
                            .font(.system(size: 12))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded && !content.isEmpty {
                HStack(alignment: .top, spacing: 10) {
                    RoundedRectangle(cornerRadius: 1)
                        .fill(Color(nsColor: .separatorColor).opacity(0.75))
                        .frame(width: 2)
                        .padding(.leading, 4)

                    Text(content)
                        .font(.system(size: max(prefs.proseFontSize - 1, 11)))
                        .lineSpacing(4)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.bottom, 4)
            }
        }
    }
}

// MARK: - Tool / Shell / File Timeline Row (Compact by default, clean drawer on expand)

private struct ToolTimelineRow: View {
    let row: FfiTranscriptRow
    let icon: String
    let iconColor: Color
    let label: String
    let fileStyle: FileTypeStyle?
    let highlightLanguage: String?

    @Environment(\.colorScheme) private var colorScheme
    @State private var expanded: Bool
    @State private var copied = false

    init(
        row: FfiTranscriptRow,
        icon: String,
        iconColor: Color,
        label: String,
        fileStyle: FileTypeStyle?,
        highlightLanguage: String?
    ) {
        self.row = row
        self.icon = icon
        self.iconColor = iconColor
        self.label = label
        self.fileStyle = fileStyle
        self.highlightLanguage = highlightLanguage
        self._expanded = State(initialValue: false)
    }

    private var content: String { combinedBody(for: row) }
    private var hasBody: Bool { !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                guard hasBody else { return }
                withAnimation(.easeInOut(duration: 0.14)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    statusGlyph
                        .frame(width: 12)

                    Image(systemName: icon)
                        .font(.system(size: 11.5))
                        .foregroundStyle(iconColor)

                    if fileStyle != nil {
                        let split = FileTypeStyle.splitPath(label)
                        Text(split.name)
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .foregroundStyle(.primary.opacity(0.9))
                            .lineLimit(1)
                        if let dir = split.directory {
                            Text(dir)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                    } else {
                        Text(label)
                            .font(.system(size: 12, weight: .medium, design: .monospaced))
                            .foregroundStyle(.primary.opacity(0.85))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    if !expanded, let preview = firstNonEmptyLine(of: content), preview != label {
                        Text(preview)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: 4)

                    if hasBody {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(expanded ? Color(nsColor: .controlBackgroundColor).opacity(0.45) : Color.clear)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded && hasBody {
                ZStack(alignment: .topTrailing) {
                    ScrollView([.vertical, .horizontal], showsIndicators: true) {
                        Text(CodeSyntaxHighlighter.highlight(content, language: highlightLanguage, colorScheme: colorScheme))
                            .font(.system(size: max(prefs.codeFontSize - 0.5, 10), design: .monospaced))
                            .lineSpacing(3.5)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                    }
                    .frame(maxHeight: 280)
                    .background(ideEditorBackground(colorScheme))
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(Color(nsColor: .separatorColor).opacity(0.55), lineWidth: 0.7)
                    )

                    CopyIconButton(text: content, copied: $copied)
                        .padding(6)
                }
                .padding(.leading, 18)
            }
        }
    }

    @ViewBuilder
    private var statusGlyph: some View {
        if row.streaming {
            ProgressView().controlSize(.mini)
        } else {
            switch (row.status ?? "").lowercased() {
            case "failed", "error", "denied":
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
            case "running", "in_progress", "pending":
                ProgressView().controlSize(.mini)
            default:
                Image(systemName: "checkmark.circle")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary.opacity(0.75))
            }
        }
    }
}

// MARK: - Checkpoint & Error

private struct CheckpointDividerView: View {
    let title: String?

    var body: some View {
        HStack(spacing: 10) {
            Rectangle()
                .fill(Color(nsColor: .separatorColor).opacity(0.32))
                .frame(height: 0.6)
            if let title, !title.isEmpty, title.lowercased() != "checkpoint" {
                Text(title)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.quaternary)
                    .lineLimit(1)
                Rectangle()
                    .fill(Color(nsColor: .separatorColor).opacity(0.32))
                    .frame(height: 0.6)
            }
        }
        .padding(.vertical, 2)
    }
}

private struct ErrorCalloutView: View {
    let row: FfiTranscriptRow

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 12.5))
                .foregroundStyle(.red)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 4) {
                Text(row.title?.isEmpty == false ? row.title! : "Error")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.red)
                let bodyText = combinedBody(for: row)
                if !bodyText.isEmpty {
                    Text(bodyText)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(11)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.red.opacity(0.09))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Color.red.opacity(0.25), lineWidth: 0.7)
        )
    }
}

// MARK: - Markdown Rendering

private struct MarkdownBlocksView: View {
    let blocks: [FfiRenderedBlock]
    @Environment(\.colorScheme) private var colorScheme
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        let base = prefs.proseFontSize
        let code = prefs.codeFontSize
        VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let level, let spans):
                    let size: CGFloat = level <= 1 ? base + 4 : (level == 2 ? base + 1.5 : base + 0.3)
                    Text(attributedSpans(spans, baseSize: size, codeSize: code, forceBold: true, colorScheme: colorScheme))
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, level <= 2 ? 5 : 2)
                case .paragraph(let spans):
                    Text(attributedSpans(spans, baseSize: base, codeSize: code, forceBold: false, colorScheme: colorScheme))
                        .lineSpacing(4.5)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                case .quote(let spans):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 1.5)
                            .fill(Color.secondary.opacity(0.45))
                            .frame(width: 2.5)
                        Text(attributedSpans(spans, baseSize: max(base - 0.5, 11.5), codeSize: code, forceBold: false, muted: true, colorScheme: colorScheme))
                            .lineSpacing(4)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                case .listItem(let orderedIndex, let spans):
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Text(orderedIndex.map { "\($0)." } ?? "•")
                            .font(.system(size: max(base - 0.5, 11.5), weight: .medium))
                            .foregroundStyle(.secondary)
                            .frame(minWidth: 14, alignment: .trailing)
                        Text(attributedSpans(spans, baseSize: base, codeSize: code, forceBold: false, colorScheme: colorScheme))
                            .lineSpacing(4)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                case .codeBlock(let language, let code):
                    CodeBlockCard(language: language, code: code)
                case .thematicBreak:
                    Divider().opacity(0.5).padding(.vertical, 4)
                }
            }
        }
    }
}

private struct CodeBlockCard: View {
    let language: String?
    let code: String
    @Environment(\.colorScheme) private var colorScheme
    @State private var copied = false

    private var prefs: MacPreferences { MacPreferences.shared }
    private var langStyle: FileTypeStyle { FileTypeStyle.forLanguage(language) }
    private var lineCount: Int { max(1, code.split(separator: "\n", omittingEmptySubsequences: false).count) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: langStyle.symbol)
                    .font(.system(size: 10.5))
                    .foregroundStyle(langStyle.color)
                Text(langStyle.badge)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary)
                if lineCount > 1 {
                    Text("· \(lineCount) lines")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
                Spacer()
                CopyIconButton(text: code, copied: $copied)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(ideHeaderBackground(colorScheme))

            Divider().opacity(0.45)

            ScrollView(.horizontal, showsIndicators: true) {
                HStack(alignment: .top, spacing: 0) {
                    if prefs.showCodeLineNumbers && lineCount > 1 {
                        let gutter = (1...lineCount).map(String.init).joined(separator: "\n")
                        Text(gutter)
                            .font(.system(size: max(prefs.codeFontSize - 0.5, 10), design: .monospaced))
                            .lineSpacing(3.5)
                            .foregroundStyle(.quaternary)
                            .multilineTextAlignment(.trailing)
                            .padding(.leading, 10)
                            .padding(.trailing, 10)
                            .padding(.vertical, 10)
                            .accessibilityHidden(true)
                        Rectangle()
                            .fill(Color(nsColor: .separatorColor).opacity(0.28))
                            .frame(width: 0.7)
                    }
                    Text(CodeSyntaxHighlighter.highlight(code, language: language, colorScheme: colorScheme))
                        .font(.system(size: prefs.codeFontSize, design: .monospaced))
                        .lineSpacing(3.5)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                }
            }
        }
        .background(ideEditorBackground(colorScheme))
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Color(nsColor: .separatorColor).opacity(0.55), lineWidth: 0.7)
        )
    }
}

private struct CopyIconButton: View {
    let text: String
    @Binding var copied: Bool

    var body: some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                copied = false
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(copied ? Color.green : Color.secondary)
                .padding(4)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        }
        .buttonStyle(.plain)
        .help(copied ? "Copied" : "Copy")
    }
}

private func combinedBody(for row: FfiTranscriptRow) -> String {
    var combined = row.text ?? ""
    if let detail = row.detail, !detail.isEmpty {
        if !combined.isEmpty { combined += "\n\n" }
        combined += detail
    }
    return combined
}

private func firstNonEmptyLine(of text: String) -> String? {
    text.split(whereSeparator: \.isNewline)
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .first(where: { !$0.isEmpty })
}

private func ideEditorBackground(_ scheme: ColorScheme) -> Color {
    AppTheme(scheme: scheme).bgCodeBlock
}

private func ideHeaderBackground(_ scheme: ColorScheme) -> Color {
    AppTheme(scheme: scheme).bgCodeHeader
}

@MainActor
private func attributedSpans(
    _ spans: [FfiStyledSpan],
    baseSize: CGFloat,
    codeSize: CGFloat = 12,
    forceBold: Bool,
    muted: Bool = false,
    colorScheme: ColorScheme = .dark
) -> AttributedString {
    let theme = AppTheme(scheme: colorScheme)
    var result = AttributedString()
    for span in spans {
        var piece = AttributedString(span.text)
        let isBold = forceBold || span.bold
        if span.code {
            piece.font = .system(size: max(codeSize, 10.5), design: .monospaced)
            if FileTypeStyle.looksLikeFilePath(span.text) {
                let style = FileTypeStyle.forPath(span.text)
                piece.foregroundColor = style.color
                piece.backgroundColor = style.color.opacity(colorScheme == .dark ? 0.14 : 0.10)
            } else {
                piece.foregroundColor = theme.codeInlineFg
                piece.backgroundColor = theme.codeInlineBg
            }
        } else {
            var font = Font.system(size: baseSize, weight: isBold ? .semibold : .regular)
            if span.italic { font = font.italic() }
            piece.font = font
        }
        if span.strikethrough {
            piece.strikethroughStyle = .single
        }
        if let link = span.linkUrl, let url = URL(string: link) {
            piece.link = url
            piece.foregroundColor = theme.accent
        } else if muted && !span.code {
            piece.foregroundColor = .secondary
        }
        result.append(piece)
    }
    return result
}
