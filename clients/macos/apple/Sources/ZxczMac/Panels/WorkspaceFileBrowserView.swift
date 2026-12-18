import AppKit
import SwiftUI

/// Native project file browser, code search, and syntax-highlighted file preview (`#293`).
struct WorkspaceFileBrowserView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let cwd: String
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

    @State private var selectedFilePath: String?
    @State private var fileContents: String?
    @State private var fileByteLength: Int = 0
    @State private var fileLineCount: Int = 1
    @State private var fileGutterText: String = ""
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
        .onAppear { loadDirectory("") }
        .onDisappear {
            loadDirTask?.cancel()
            openFileTask?.cancel()
            searchTask?.cancel()
        }
        .onChange(of: cwd) { _, _ in
            openFileTask?.cancel()
            openFileTask = nil
            searchTask?.cancel()
            searchTask = nil
            currentDir = ""
            selectedFilePath = nil
            fileContents = nil
            fileLineCount = 1
            fileGutterText = ""
            fileError = nil
            isLoadingFile = false
            searchHits = []
            isSearching = false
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
                        Image(systemName: "arrow.clockwise").font(.system(size: 11))
                    }
                    .buttonStyle(.borderless)
                    .help("Refresh folder")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(theme.bgHeader)

            Divider().opacity(0.6)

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
                                    .foregroundStyle(selectedFilePath == entry.path ? theme.accent : .primary)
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
                        .onSubmit { runContentSearch() }
                    Button {
                        runContentSearch()
                    } label: {
                        Image(systemName: "magnifyingglass")
                    }
                    .controlSize(.small)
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
                            openFile(hit.path)
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 4) {
                                    Text(hit.path)
                                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                        .lineLimit(1)
                                        .truncationMode(.head)
                                    Text(":\(hit.line)")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(theme.accent)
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
                } else if let contents = fileContents {
                    let ext = (path as NSString).pathExtension
                    let previewSlice = contents.count > 120_000 ? String(contents.prefix(120_000)) + "\n\n… (truncated preview)" : contents
                    ScrollView([.vertical, .horizontal]) {
                        HStack(alignment: .top, spacing: 0) {
                            if prefs.showCodeLineNumbers && fileLineCount > 1 {
                                Text(fileGutterText)
                                    .font(.system(size: max(prefs.codeFontSize - 0.5, 10), design: .monospaced))
                                    .lineSpacing(3.5)
                                    .foregroundStyle(.quaternary)
                                    .multilineTextAlignment(.trailing)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 10)
                                    .accessibilityHidden(true)
                                Rectangle()
                                    .fill(Color(nsColor: .separatorColor).opacity(0.28))
                                    .frame(width: 0.7)
                            }
                            Text(CodeSyntaxHighlighter.highlight(previewSlice, language: ext.isEmpty ? nil : ext, colorScheme: colorScheme))
                                .font(.system(size: prefs.codeFontSize, design: .monospaced))
                                .lineSpacing(3.5)
                                .textSelection(.enabled)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                        }
                    }
                    .borderlessOverlayScrollbars()
                    .background(theme.bgCodeBlock)
                }
            } else {
                ContentUnavailableView("Select a File", systemImage: "doc.text", description: Text("Browse workspace files on the left or search code to preview."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func loadDirectory(_ dir: String) {
        loadDirTask?.cancel()
        currentDir = dir
        isLoadingEntries = true
        entriesError = nil
        isRemoteWorkspaceBlocked = false
        // Always include `directoryPath` (even "" for root!): on the server, omitting
        // `directoryPath` triggers a full recursive index dump of the entire repository,
        // which causes severe lag and duplicate folder names at root level.
        let payload: [String: Any] = [
            "cwd": cwd,
            "directoryPath": dir,
        ]
        let envId = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        loadDirTask = Task {
            do {
                let res = try await store.callRpc("projects.listEntries", payload: payload, environmentId: envId, on: gen)
                guard !Task.isCancelled else { return }
                let raw = res["entries"] as? [[String: Any]] ?? []
                var seenPaths = Set<String>()
                seenPaths.reserveCapacity(raw.count)
                let mapped: [EntryItem] = raw.compactMap { item in
                    guard let path = item["path"] as? String, !path.isEmpty else { return nil }
                    guard seenPaths.insert(path).inserted else { return nil }
                    let kind = (item["kind"] as? String) ?? "file"
                    let name = (path as NSString).lastPathComponent
                    return EntryItem(path: path, name: name, isDirectory: kind == "directory")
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

    private func openFile(_ relativePath: String) {
        openFileTask?.cancel()
        selectedFilePath = relativePath
        isLoadingFile = true
        fileError = nil
        fileContents = nil
        fileLineCount = 1
        fileGutterText = ""
        let envId = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        openFileTask = Task {
            do {
                let res = try await store.callRpc(
                    "projects.readFile",
                    payload: [
                        "cwd": cwd,
                        "relativePath": relativePath,
                    ],
                    environmentId: envId,
                    on: gen
                )
                guard !Task.isCancelled else { return }
                let text = (res["contents"] as? String) ?? ""
                fileContents = text
                fileByteLength = (res["byteLength"] as? NSNumber)?.intValue ?? text.utf8.count
                let previewSlice = text.count > 120_000 ? String(text.prefix(120_000)) : text
                var lines = 1
                for byte in previewSlice.utf8 where byte == 0x0A {
                    lines += 1
                }
                fileLineCount = lines
                fileGutterText = lines > 1 ? (1...min(lines, 4000)).map(String.init).joined(separator: "\n") : ""
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                let friendly = ClientStore.friendlyError(error)
                fileError = Self.isRemoteWorkspaceIndexingDisabled(friendly)
                    ? "Direct file reading is disabled for remote workspaces."
                    : Self.extractReadableRpcMessage(friendly)
            }
            if !Task.isCancelled {
                isLoadingFile = false
            }
        }
    }

    private func runContentSearch() {
        searchTask?.cancel()
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        isSearching = true
        let envId = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        searchTask = Task {
            do {
                let res = try await store.callRpc(
                    "projects.searchContents",
                    payload: [
                        "cwd": cwd,
                        "query": q,
                        "limit": 60,
                        "caseSensitive": false,
                        "wholeWord": false,
                        "useRegex": false,
                    ],
                    environmentId: envId,
                    on: gen
                )
                guard !Task.isCancelled else { return }
                let raw = (res["matches"] as? [[String: Any]]) ?? (res["results"] as? [[String: Any]]) ?? []
                searchHits = raw.compactMap { item in
                    guard let path = (item["path"] as? String) ?? (item["relativePath"] as? String) else { return nil }
                    let line = (item["line"] as? NSNumber)?.intValue ?? (item["lineNumber"] as? NSNumber)?.intValue ?? 1
                    let preview = (item["lineContent"] as? String) ?? (item["text"] as? String) ?? (item["preview"] as? String) ?? (item["lineText"] as? String) ?? ""
                    return SearchHit(path: path, line: line, preview: preview.trimmingCharacters(in: .whitespaces))
                }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                searchHits = []
            }
            if !Task.isCancelled {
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
