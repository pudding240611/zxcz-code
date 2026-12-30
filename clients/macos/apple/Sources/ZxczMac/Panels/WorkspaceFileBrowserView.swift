import AppKit
import SwiftUI

struct RemoteFilePreviewRequest: Equatable, Identifiable {
    let id = UUID()
    let path: String
    let line: Int?
}

/// Native project file browser, code search, and syntax-highlighted file preview (`#293`).
struct WorkspaceFileBrowserView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let cwd: String
    var requestedFile: RemoteFilePreviewRequest? = nil
    let onMentionInChat: (String) -> Void

    enum LeftMode: String, CaseIterable, Identifiable {
        case browse = "Files"
        case search = "Search"
        var id: Self { self }
    }

    struct EntryItem: Identifiable, Hashable {
        var id: String { path }
        let path: String
        let name: String
        let isDirectory: Bool
    }

    struct SearchHit: Identifiable, Hashable {
        var id: String { "\(path):\(line):\(preview.prefix(24))" }
        let path: String
        let line: Int
        let preview: String
    }

    @State private var leftMode: LeftMode = .browse
    @State private var currentDir: String = ""
    @State private var entries: [EntryItem] = []
    @State private var isLoadingEntries = false
    @State private var entriesError: String?
    @State private var isRemoteWorkspaceBlocked = false

    @State private var searchQuery: String = ""
    @State private var searchHits: [SearchHit] = []
    @State private var isSearching = false
    @State private var searchGeneration: UInt64 = 0
    @FocusState private var isSearchFieldFocused: Bool

    @State private var selectedFilePath: String?
    @State private var selectedFileLine: Int?
    @State private var fileContents: String?
    @State private var filePreviewText: String?
    @State private var filePreviewHighlighted: NSAttributedString?
    @State private var fileLineStartOffsets: [Int] = [0]
    @State private var fileByteLength: Int = 0
    @State private var fileLineCount: Int = 1
    @State private var filePreviewTruncated: Bool = false
    @State private var filePreviewVisibleLineCount: Int = 0
    @State private var fileRevision: UInt64 = 0
    @State private var fileScrollToken: UInt64 = 0
    @State private var openFileGeneration: UInt64 = 0
    @State private var highlightedStyleKey: String = ""
    @State private var isLoadingFile = false
    @State private var fileError: String?
    @State private var copied = false
    @State private var loadDirTask: Task<Void, Never>?
    @State private var openFileTask: Task<Void, Never>?
    @State private var searchTask: Task<Void, Never>?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var prefs: MacPreferences { MacPreferences.shared }

    var body: some View {
        HSplitView {
            leftPane
                .frame(minWidth: 230, idealWidth: 270, maxWidth: 380)
            rightPane
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(theme.bgApp)
        .onAppear {
            loadDirectory("")
            if let requestedFile {
                openFile(requestedFile.path, line: requestedFile.line)
            }
        }
        .onChange(of: requestedFile?.id) { _, _ in
            if let requestedFile {
                openFile(requestedFile.path, line: requestedFile.line)
            }
        }
        .onChange(of: leftMode) { _, mode in
            isSearchFieldFocused = (mode == .search)
        }
        .onDisappear {
            loadDirTask?.cancel()
            openFileTask?.cancel()
            openFileGeneration &+= 1
            searchTask?.cancel()
            searchGeneration &+= 1
        }
        .onChange(of: cwd) { _, _ in
            openFileTask?.cancel()
            openFileTask = nil
            openFileGeneration &+= 1
            clearCodeSearch()
            currentDir = ""
            selectedFilePath = nil
            selectedFileLine = nil
            fileContents = nil
            filePreviewText = nil
            filePreviewHighlighted = nil
            fileLineStartOffsets = [0]
            fileLineCount = 1
            filePreviewTruncated = false
            filePreviewVisibleLineCount = 0
            highlightedStyleKey = ""
            fileError = nil
            isLoadingFile = false
            loadDirectory("")
        }
    }

    private var leftPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Picker("Mode", selection: $leftMode) {
                    ForEach(LeftMode.allCases) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .controlSize(.small)

                if leftMode == .browse {
                    Button {
                        loadDirectory(currentDir)
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                    }
                    .buttonStyle(QuietIconButtonStyle(size: 24, cornerRadius: AppRadius.sm))
                    .help("Refresh folder")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(theme.bgHeader)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            if leftMode == .browse {
                breadcrumbBar
                Divider().opacity(0.4)
                if isLoadingEntries && entries.isEmpty {
                    ProgressView("Loading files…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if isRemoteWorkspaceBlocked {
                    ContentUnavailableView(
                        "Remote Workspace",
                        systemImage: "externaldrive.connected.to.line.below",
                        description: Text("Direct file browsing is disabled for remote workspaces because files live on the remote runner. Use Chat or Changes to inspect remote files.")
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let entriesError {
                    ContentUnavailableView("Cannot Browse", systemImage: "folder.badge.questionmark", description: Text(entriesError))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if entries.isEmpty {
                    ContentUnavailableView("Empty Folder", systemImage: "folder", description: Text("No files in this directory."))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    List(entries) { entry in
                        Button {
                            if entry.isDirectory {
                                loadDirectory(entry.path)
                            } else {
                                openFile(entry.path)
                            }
                        } label: {
                            HStack(spacing: 7) {
                                if entry.isDirectory {
                                    Image(systemName: "folder.fill")
                                        .font(.system(size: 12))
                                        .foregroundStyle(theme.accent.opacity(0.85))
                                        .frame(width: 15)
                                } else {
                                    let style = FileTypeStyle.forPath(entry.path)
                                    Image(systemName: style.symbol)
                                        .font(.system(size: 12))
                                        .foregroundStyle(style.color)
                                        .frame(width: 15)
                                }
                                Text(entry.name)
                                    .font(.system(size: 12, weight: selectedFilePath == entry.path ? .semibold : .regular, design: .monospaced))
                                    .foregroundStyle(selectedFilePath == entry.path ? theme.accentText : theme.textPrimary)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                if entry.isDirectory {
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 9))
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            .padding(.vertical, 2)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .listStyle(.sidebar)
                    .scrollContentBackground(.hidden)
                    .background(theme.bgSidebar)
                }
            } else {
                HStack(spacing: 6) {
                    TextField("Search code in project…", text: $searchQuery)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12))
                        .focused($isSearchFieldFocused)
                        .onSubmit { runContentSearch() }
                        .onExitCommand {
                            if !searchQuery.isEmpty || isSearching || !searchHits.isEmpty {
                                clearCodeSearch()
                            } else {
                                leftMode = .browse
                            }
                        }
                    if !searchQuery.isEmpty || !searchHits.isEmpty {
                        Button {
                            clearCodeSearch()
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(theme.textTertiary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear code search")
                    }
                    Button {
                        runContentSearch()
                    } label: {
                        Image(systemName: "magnifyingglass")
                    }
                    .controlSize(.small)
                    .accessibilityLabel("Run project search")
                    .disabled(isSearching || searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(8)

                Divider().opacity(0.4)

                if isSearching {
                    ProgressView("Searching…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if searchHits.isEmpty {
                    ContentUnavailableView("Project Search", systemImage: "doc.text.magnifyingglass", description: Text("Press Return to search file contents across the workspace."))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    List(searchHits) { hit in
                        Button {
                            openFile(hit.path, line: hit.line)
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 4) {
                                    Text(hit.path)
                                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                        .lineLimit(1)
                                        .truncationMode(.head)
                                    Text(":\(hit.line)")
                                        .font(AppTypography.monoCaption)
                                        .foregroundStyle(theme.accentText)
                                }
                                Text(hit.preview)
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            .padding(.vertical, 2)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .listStyle(.sidebar)
                    .scrollContentBackground(.hidden)
                    .background(theme.bgSidebar)
                }
            }
        }
        .background(theme.bgSidebar)
    }

    private var breadcrumbBar: some View {
        HStack(spacing: 4) {
            Button {
                loadDirectory("")
            } label: {
                Image(systemName: "house")
                    .font(.system(size: 10.5))
            }
            .buttonStyle(.borderless)
            .help("Project Root")

            if !currentDir.isEmpty {
                Button {
                    let parent = (currentDir as NSString).deletingLastPathComponent
                    loadDirectory(parent == "." ? "" : parent)
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 10.5))
                }
                .buttonStyle(.borderless)
                .help("Up one directory")

                Text(currentDir)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.head)
            } else {
                Text((cwd as NSString).lastPathComponent)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
    }

    private var rightPane: some View {
        VStack(spacing: 0) {
            if let path = selectedFilePath {
                let style = FileTypeStyle.forPath(path)
                HStack(spacing: 8) {
                    Image(systemName: style.symbol)
                        .font(.system(size: 12))
                        .foregroundStyle(style.color)
                    Text(path)
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let line = selectedFileLine {
                        let beyondPreview = !isLoadingFile
                            && filePreviewText != nil
                            && filePreviewTruncated
                            && line > filePreviewVisibleLineCount
                        Text(beyondPreview ? "L\(line) · beyond preview" : "L\(line)")
                            .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(beyondPreview ? theme.statusWarningText : theme.accentText)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(
                                beyondPreview ? theme.statusWarning.opacity(0.15) : theme.accentSoft,
                                in: Capsule()
                            )
                            .help(beyondPreview ? "Line \(line) is beyond the truncated preview; scrolled to end of preview." : "Line \(line)")
                    }
                    if fileByteLength > 0 {
                        Text(ByteCountFormatter.string(fromByteCount: Int64(fileByteLength), countStyle: .file))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.tertiary)
                    }
                    Spacer()
                    Button {
                        onMentionInChat(path)
                    } label: {
                        Label("Mention @", systemImage: "at")
                    }
                    .controlSize(.small)
                    .help("Insert @\(path) into chat composer")

                    if let contents = fileContents {
                        Button {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(contents, forType: .string)
                            copied = true
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
                        } label: {
                            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        }
                        .controlSize(.small)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(theme.bgHeader)

                Divider().opacity(0.6)

                if isLoadingFile {
                    ProgressView("Reading file…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let fileError {
                    ContentUnavailableView("Cannot Preview File", systemImage: "doc.questionmark", description: Text(fileError))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let preview = filePreviewText {
                    let attributed = filePreviewHighlighted ?? NSAttributedString(
                        string: preview,
                        attributes: [
                            .font: NSFont.monospacedSystemFont(ofSize: prefs.codeFontSize, weight: .regular),
                            .foregroundColor: NSColor.labelColor,
                        ]
                    )
                    let isSelectedLineBeyondPreview = selectedFileLine.map {
                        filePreviewTruncated && $0 > filePreviewVisibleLineCount
                    } ?? false
                    let scrollTargetLine = isSelectedLineBeyondPreview ? fileLineCount : selectedFileLine
                    WorkspaceCodeTextView(
                        attributedText: attributed,
                        revision: fileRevision,
                        lineStarts: fileLineStartOffsets,
                        targetLine: scrollTargetLine,
                        targetLineToken: fileScrollToken,
                        showLineNumbers: prefs.showCodeLineNumbers && fileLineCount > 1,
                        fontSize: prefs.codeFontSize
                    )
                    .borderlessOverlayScrollbars()
                    .background(theme.bgCodeBlock)
                }
            } else {
                ContentUnavailableView("Select a File", systemImage: "doc.text", description: Text("Browse workspace files on the left or search code to preview."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: "\(fileRevision):\(colorScheme == .dark ? "d" : "l"):\(prefs.codeFontSize)") {
            let styleKey = "\(fileRevision):\(colorScheme == .dark ? "d" : "l"):\(prefs.codeFontSize)"
            guard let preview = filePreviewText,
                  let path = selectedFilePath,
                  styleKey != highlightedStyleKey else { return }
            let ext = (path as NSString).pathExtension
            let lang = ext.isEmpty ? nil : ext
            let scheme = colorScheme
            let fontSize = CGFloat(prefs.codeFontSize)
            let highlighted = await Task.detached(priority: .userInitiated) {
                UncheckedAttributedBox(
                    value: CodeSyntaxHighlighter.highlightNSAttributed(
                        preview,
                        language: lang,
                        colorScheme: scheme,
                        fontSize: fontSize,
                        lineHeight: ceil(fontSize * 1.4),
                        cacheable: true
                    )
                )
            }.value.value
            guard !Task.isCancelled else { return }
            filePreviewHighlighted = highlighted
            highlightedStyleKey = styleKey
        }
    }

    private func loadDirectory(_ dir: String) {
        loadDirTask?.cancel()
        currentDir = dir
        isLoadingEntries = true
        entriesError = nil
        isRemoteWorkspaceBlocked = false
        let targetCwd = cwd
        let envId = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        loadDirTask = Task {
            do {
                let raw = try await store.runTypedCore(environmentId: envId, on: gen) { core, env in
                    try core.listProjectEntries(environmentId: env, cwd: targetCwd, directoryPath: dir)
                }
                guard !Task.isCancelled else { return }
                var seenPaths = Set<String>()
                seenPaths.reserveCapacity(raw.count)
                let mapped: [EntryItem] = raw.compactMap { item in
                    guard !item.path.isEmpty, seenPaths.insert(item.path).inserted else { return nil }
                    let name = (item.path as NSString).lastPathComponent
                    return EntryItem(path: item.path, name: name, isDirectory: item.kind == "directory")
                }
                entries = mapped.sorted { a, b in
                    if a.isDirectory != b.isDirectory { return a.isDirectory }
                    return a.name.localizedStandardCompare(b.name) == .orderedAscending
                }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                entries = []
                let friendly = ClientStore.friendlyError(error)
                if Self.isRemoteWorkspaceIndexingDisabled(friendly) {
                    isRemoteWorkspaceBlocked = true
                    entriesError = nil
                } else {
                    entriesError = Self.extractReadableRpcMessage(friendly)
                }
            }
            if !Task.isCancelled {
                isLoadingEntries = false
            }
        }
    }

    private func openFile(_ relativePath: String, line: Int? = nil) {
        openFileTask?.cancel()
        openFileTask = nil
        openFileGeneration &+= 1
        let activeGen = openFileGeneration
        selectedFilePath = relativePath
        selectedFileLine = line
        isLoadingFile = true
        fileError = nil
        fileContents = nil
        filePreviewText = nil
        filePreviewHighlighted = nil
        fileLineStartOffsets = [0]
        fileLineCount = 1
        filePreviewTruncated = false
        filePreviewVisibleLineCount = 0
        highlightedStyleKey = ""
        let envId = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        let ext = (relativePath as NSString).pathExtension
        let language = ext.isEmpty ? nil : ext
        let scheme = colorScheme
        let fontSize = CGFloat(prefs.codeFontSize)
        let targetCwd = cwd
        openFileTask = Task {
            do {
                let res = try await store.runTypedCore(environmentId: envId, on: gen) { core, env in
                    try core.readProjectFile(environmentId: env, cwd: targetCwd, relativePath: relativePath)
                }
                guard !Task.isCancelled, openFileGeneration == activeGen else { return }
                let text = res.contents
                let byteLen = Int(res.byteLength)
                let serverTruncated = res.truncated
                let prepared = await Task.detached(priority: .userInitiated) { () -> (slice: WorkspaceFilePreviewSlice, lineStarts: [Int], highlighted: UncheckedAttributedBox) in
                    let slice = WorkspaceFilePreviewTruncation.truncateUTF8(
                        text,
                        maxBytes: 120_000,
                        serverTruncated: serverTruncated
                    )
                    let preview = slice.previewText
                    var lineStarts: [Int] = [0]
                    lineStarts.reserveCapacity(512)
                    var utf16Offset = 0
                    for unit in preview.utf16 {
                        utf16Offset += 1
                        if unit == 0x0A {
                            lineStarts.append(utf16Offset)
                        }
                    }
                    let highlighted = CodeSyntaxHighlighter.highlightNSAttributed(
                        preview,
                        language: language,
                        colorScheme: scheme,
                        fontSize: fontSize,
                        lineHeight: ceil(fontSize * 1.4),
                        cacheable: true
                    )
                    return (slice, lineStarts, UncheckedAttributedBox(value: highlighted))
                }.value
                guard !Task.isCancelled, openFileGeneration == activeGen else { return }
                fileContents = text
                fileByteLength = byteLen
                filePreviewText = prepared.slice.previewText
                filePreviewHighlighted = prepared.highlighted.value
                fileLineStartOffsets = prepared.lineStarts
                fileLineCount = prepared.lineStarts.count
                filePreviewTruncated = prepared.slice.truncated
                filePreviewVisibleLineCount = prepared.slice.visibleSourceLineCount
                fileRevision &+= 1
                fileScrollToken &+= 1
                highlightedStyleKey = "\(fileRevision):\(scheme == .dark ? "d" : "l"):\(Double(fontSize))"
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, openFileGeneration == activeGen else { return }
                let friendly = ClientStore.friendlyError(error)
                fileError = Self.isRemoteWorkspaceIndexingDisabled(friendly)
                    ? "Direct file reading is disabled for remote workspaces."
                    : Self.extractReadableRpcMessage(friendly)
            }
            if !Task.isCancelled, openFileGeneration == activeGen {
                isLoadingFile = false
            }
        }
    }

    private func clearCodeSearch() {
        searchTask?.cancel()
        searchTask = nil
        searchGeneration &+= 1
        searchQuery = ""
        searchHits = []
        isSearching = false
    }

    private func runContentSearch() {
        searchTask?.cancel()
        searchTask = nil
        searchGeneration &+= 1
        let activeGen = searchGeneration
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else {
            searchHits = []
            isSearching = false
            return
        }
        isSearching = true
        let envId = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        let targetCwd = cwd
        searchTask = Task {
            do {
                let raw = try await store.runTypedCore(environmentId: envId, on: gen) { core, env in
                    try core.searchProjectContents(
                        environmentId: env,
                        cwd: targetCwd,
                        query: q,
                        limit: 60,
                        caseSensitive: false,
                        wholeWord: false,
                        useRegex: false
                    )
                }
                guard !Task.isCancelled, searchGeneration == activeGen else { return }
                searchHits = raw.map { item in
                    SearchHit(
                        path: item.path,
                        line: Int(item.line),
                        preview: item.lineContent.trimmingCharacters(in: .whitespaces)
                    )
                }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, searchGeneration == activeGen else { return }
                searchHits = []
                entriesError = Self.extractReadableRpcMessage(ClientStore.friendlyError(error))
            }
            if !Task.isCancelled, searchGeneration == activeGen {
                isSearching = false
            }
        }
    }

    private static func isRemoteWorkspaceIndexingDisabled(_ text: String) -> Bool {
        let lower = text.lowercased()
        return lower.contains("local workspace indexing is disabled for remote workspaces")
            || lower.contains("local directory browsing is disabled for remote workspaces")
            || lower.contains("disabled for remote workspaces")
    }

    private static func extractReadableRpcMessage(_ raw: String) -> String {
        if let start = raw.firstIndex(of: "["),
           let end = raw.lastIndex(of: "]"),
           start < end,
           let data = String(raw[start...end]).data(using: .utf8),
           let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]],
           let first = arr.first,
           let err = first["error"] as? [String: Any]
        {
            if let cause = err["cause"] as? [String: Any],
               let causeMsg = cause["message"] as? String, !causeMsg.isEmpty {
                return causeMsg
            }
            if let detail = err["detail"] as? String, !detail.isEmpty {
                return detail
            }
            if let msg = err["message"] as? String, !msg.isEmpty {
                return msg
            }
        }
        return raw.count > 200 ? String(raw.prefix(200)) + "…" : raw
    }
}

private struct UncheckedAttributedBox: @unchecked Sendable {
    let value: NSAttributedString
}

private struct WorkspaceCodeTextView: NSViewRepresentable {
    let attributedText: NSAttributedString
    let revision: UInt64
    let lineStarts: [Int]
    let targetLine: Int?
    let targetLineToken: UInt64
    let showLineNumbers: Bool
    let fontSize: Double

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.drawsBackground = false

        let textView = NSTextView(usingTextLayoutManager: false)
        textView.frame = .zero
        textView.isEditable = false
        textView.isSelectable = true
        textView.drawsBackground = false
        textView.usesFindBar = true
        textView.isRichText = false
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.textContainerInset = NSSize(width: 12, height: 10)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = true
        textView.autoresizingMask = [.width]
        textView.minSize = NSSize(width: 0, height: 0)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainer?.widthTracksTextView = false
        textView.layoutManager?.allowsNonContiguousLayout = true

        scrollView.documentView = textView
        scrollView.contentView.postsBoundsChangedNotifications = true

        let ruler = WorkspaceLineNumberRulerView(scrollView: scrollView, textView: textView)
        scrollView.verticalRulerView = ruler
        scrollView.hasVerticalRuler = true
        scrollView.rulersVisible = showLineNumbers

        context.coordinator.bind(scrollView: scrollView, textView: textView, ruler: ruler)
        applyContent(to: textView, ruler: ruler, scrollView: scrollView, coordinator: context.coordinator)
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        guard let textView = context.coordinator.textView,
              let ruler = context.coordinator.rulerView else { return }
        if scrollView.rulersVisible != showLineNumbers {
            scrollView.rulersVisible = showLineNumbers
        }
        applyContent(to: textView, ruler: ruler, scrollView: scrollView, coordinator: context.coordinator)
    }

    @MainActor
    private func applyContent(
        to textView: NSTextView,
        ruler: WorkspaceLineNumberRulerView,
        scrollView: NSScrollView,
        coordinator: Coordinator
    ) {
        let attributedIdentity = ObjectIdentifier(attributedText)
        let revisionChanged = coordinator.lastRevision != revision
        let targetChanged = coordinator.lastTargetLineToken != targetLineToken
        let textChanged = coordinator.lastAttributedIdentity != attributedIdentity || revisionChanged
        if textChanged {
            coordinator.lastRevision = revision
            coordinator.lastAttributedIdentity = attributedIdentity
            textView.textStorage?.setAttributedString(attributedText)
        }
        ruler.update(lineStarts: lineStarts, fontSize: CGFloat(fontSize))
        if revisionChanged || targetChanged {
            coordinator.lastTargetLineToken = targetLineToken
            if let targetLine, targetLine > 0, !lineStarts.isEmpty {
                Self.scrollToLine(targetLine, in: textView, lineStarts: lineStarts)
                if textView.window == nil || scrollView.bounds.height <= 0 {
                    let expectedRevision = revision
                    let expectedToken = targetLineToken
                    let capturedStarts = lineStarts
                    Task { @MainActor [weak textView, weak coordinator, weak ruler] in
                        await Task.yield()
                        guard let textView,
                              let coordinator,
                              coordinator.lastRevision == expectedRevision,
                              coordinator.lastTargetLineToken == expectedToken else { return }
                        Self.scrollToLine(targetLine, in: textView, lineStarts: capturedStarts)
                        ruler?.needsDisplay = true
                    }
                }
            } else if revisionChanged {
                textView.scroll(.zero)
            }
            ruler.needsDisplay = true
        }
        ModernScrollbarsManager.shared.patch(scrollView: scrollView)
    }

    @MainActor
    private static func scrollToLine(_ targetLine: Int, in textView: NSTextView, lineStarts: [Int]) {
        let totalLength = (textView.string as NSString).length
        guard totalLength > 0, !lineStarts.isEmpty else {
            textView.scroll(.zero)
            return
        }
        let lineIndex = min(max(targetLine - 1, 0), lineStarts.count - 1)
        let startOffset = min(max(lineStarts[lineIndex], 0), totalLength)
        let nextStart = (lineIndex + 1 < lineStarts.count)
            ? min(max(lineStarts[lineIndex + 1], startOffset), totalLength)
            : totalLength
        var length = nextStart - startOffset
        if length > 0 && lineIndex + 1 < lineStarts.count {
            length -= 1
        }
        let range = NSRange(location: startOffset, length: max(length, 0))
        if let layoutManager = textView.layoutManager, let textContainer = textView.textContainer {
            layoutManager.ensureLayout(for: textContainer)
        }
        textView.scrollRangeToVisible(range)
        if range.length > 0, textView.window != nil {
            textView.showFindIndicator(for: range)
        }
    }

    @MainActor
    final class Coordinator: NSObject {
        weak var textView: NSTextView?
        weak var rulerView: WorkspaceLineNumberRulerView?
        var lastRevision: UInt64 = .max
        var lastTargetLineToken: UInt64 = .max
        var lastAttributedIdentity: ObjectIdentifier?

        func bind(scrollView: NSScrollView, textView: NSTextView, ruler: WorkspaceLineNumberRulerView) {
            NotificationCenter.default.removeObserver(self)
            self.textView = textView
            self.rulerView = ruler
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(clipBoundsDidChange(_:)),
                name: NSView.boundsDidChangeNotification,
                object: scrollView.contentView
            )
        }

        deinit {
            NotificationCenter.default.removeObserver(self)
        }

        @objc private func clipBoundsDidChange(_ note: Notification) {
            rulerView?.needsDisplay = true
        }
    }
}

@MainActor
private final class WorkspaceLineNumberRulerView: NSRulerView {
    private weak var textView: NSTextView?
    private var lineStartUTF16Offsets: [Int] = [0]
    private var rulerFont: NSFont = .monospacedSystemFont(ofSize: 11, weight: .regular)
    private var lastLineCount: Int = 1
    private var lastFontSize: CGFloat = 11

    override var isOpaque: Bool { false }

    init(scrollView: NSScrollView, textView: NSTextView) {
        self.textView = textView
        super.init(scrollView: scrollView, orientation: .verticalRuler)
        self.clientView = textView
        self.ruleThickness = 40
    }

    @available(*, unavailable)
    required init(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func update(lineStarts: [Int], fontSize: CGFloat) {
        let clampedFontSize = max(fontSize - 0.5, 10)
        var changed = false
        if lineStarts.count != lineStartUTF16Offsets.count || lineStarts != lineStartUTF16Offsets {
            lineStartUTF16Offsets = lineStarts.isEmpty ? [0] : lineStarts
            changed = true
        }
        if abs(lastFontSize - clampedFontSize) > 0.1 {
            lastFontSize = clampedFontSize
            rulerFont = .monospacedSystemFont(ofSize: clampedFontSize, weight: .regular)
            changed = true
        }
        let lineCount = max(lineStartUTF16Offsets.count, 1)
        if changed || lineCount != lastLineCount {
            lastLineCount = lineCount
            let digits = max(String(lineCount).count, 2)
            ruleThickness = max(36, ceil(CGFloat(digits) * (clampedFontSize * 0.64)) + 20)
            needsDisplay = true
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        renderLineNumbers(in: dirtyRect)
    }

    private func renderLineNumbers(in rect: NSRect) {
        guard let textView,
              let scrollView,
              let layoutManager = textView.layoutManager,
              let textContainer = textView.textContainer else { return }

        NSColor.separatorColor.withAlphaComponent(0.28).setFill()
        NSRect(x: bounds.maxX - 0.7, y: rect.minY, width: 0.7, height: rect.height).fill()

        let visibleRect = scrollView.contentView.bounds
        let origin = textView.textContainerOrigin
        let textVisibleRect = visibleRect.offsetBy(dx: -origin.x, dy: -origin.y)
        let glyphRange = layoutManager.glyphRange(forBoundingRect: textVisibleRect, in: textContainer)
        guard glyphRange.length > 0 else { return }

        let attrs: [NSAttributedString.Key: Any] = [
            .font: rulerFont,
            .foregroundColor: NSColor.quaternaryLabelColor,
        ]

        let offsets = lineStartUTF16Offsets
        let boundsWidth = bounds.width
        let originY = origin.y
        let visibleMinY = visibleRect.minY
        layoutManager.enumerateLineFragments(forGlyphRange: glyphRange) { _, usedRect, _, lineGlyphRange, _ in
            let charRange = layoutManager.characterRange(forGlyphRange: lineGlyphRange, actualGlyphRange: nil)
            let (lineNumber, isStart) = Self.lineStartInfo(forUTF16Location: charRange.location, in: offsets)
            guard isStart else { return }
            let label = "\(lineNumber)" as NSString
            let size = label.size(withAttributes: attrs)
            let y = usedRect.minY + originY - visibleMinY + (usedRect.height - size.height) * 0.5
            let x = boundsWidth - size.width - 10
            label.draw(at: NSPoint(x: x, y: y), withAttributes: attrs)
        }
    }

    private static func lineStartInfo(forUTF16Location loc: Int, in offsets: [Int]) -> (lineNumber: Int, isLineStart: Bool) {
        var lo = 0
        var hi = offsets.count - 1
        while lo < hi {
            let mid = (lo + hi + 1) >> 1
            if offsets[mid] <= loc {
                lo = mid
            } else {
                hi = mid - 1
            }
        }
        return (lo + 1, offsets[lo] == loc)
    }
}
