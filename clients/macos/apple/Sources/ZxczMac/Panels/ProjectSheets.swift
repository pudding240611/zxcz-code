import SwiftUI

struct NewProjectSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    enum Mode: String, CaseIterable, Identifiable {
        case existing = "Existing Server Folder"
        case createNew = "New Folder"
        var id: Self { self }
    }

    private struct FolderEntry: Identifiable, Hashable {
        let name: String
        let fullPath: String
        var id: String { fullPath }
    }

    @State private var mode: Mode = .existing
    @State private var title: String = ""
    @State private var workspaceRoot: String = ""
    @State private var createIfMissing: Bool = false
    @State private var isSaving: Bool = false
    @State private var errorMsg: String?

    // Server folder browser state (`filesystem.browse`)
    @State private var browsePath: String = ""
    @State private var browseEntries: [FolderEntry] = []
    @State private var isBrowsing: Bool = false
    @State private var browseError: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var existingRoots: Set<String> {
        Set(store.sidebar.projects.map(\.workspaceRoot))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Add Project")
                    .font(.system(size: 16, weight: .semibold))
                Spacer()
                Button("Close") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }

            Picker("Mode", selection: $mode) {
                ForEach(Mode.allCases) { m in
                    Text(m.rawValue).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()

            if mode == .existing {
                VStack(alignment: .leading, spacing: 10) {
                    // Directory browser navigation bar
                    HStack(spacing: 6) {
                        Button {
                            navigateUp()
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 11, weight: .semibold))
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .help("Parent directory")

                        TextField("Browse server path (e.g. ~/code or /home/dev/code)", text: $browsePath)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11.5, design: .monospaced))
                            .onSubmit {
                                loadFolders(at: browsePath)
                            }

                        Button {
                            loadFolders(at: browsePath)
                        } label: {
                            if isBrowsing {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 11))
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .help("Browse path")
                    }

                    // Server folder list
                    VStack(spacing: 0) {
                        if let browseError {
                            Text(browseError)
                                .font(.caption)
                                .foregroundStyle(.orange)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else if browseEntries.isEmpty && !isBrowsing {
                            Text("No subdirectories found in this folder.")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                                .padding(16)
                                .frame(maxWidth: .infinity)
                        } else {
                            ScrollView {
                                LazyVStack(alignment: .leading, spacing: 2) {
                                    ForEach(browseEntries) { entry in
                                        let isSelected = workspaceRoot == entry.fullPath
                                        let alreadyAdded = existingRoots.contains(entry.fullPath)
                                        HStack(spacing: 8) {
                                            Image(systemName: "folder.fill")
                                                .font(.system(size: 12))
                                                .foregroundStyle(alreadyAdded ? Color.secondary : theme.folderBlue)
                                            Text(entry.name)
                                                .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                                                .foregroundStyle(alreadyAdded ? .secondary : .primary)
                                                .lineLimit(1)
                                            Spacer(minLength: 6)
                                            if alreadyAdded {
                                                Text("Added")
                                                    .font(.system(size: 9.5, weight: .medium))
                                                    .foregroundStyle(.tertiary)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1.5)
                                                    .background(theme.bgSubtle, in: Capsule())
                                            }
                                            Button {
                                                let next = entry.fullPath.hasSuffix("/") ? entry.fullPath : entry.fullPath + "/"
                                                browsePath = next
                                                loadFolders(at: next)
                                            } label: {
                                                Image(systemName: "chevron.right")
                                                    .font(.system(size: 10, weight: .semibold))
                                                    .foregroundStyle(.tertiary)
                                                    .frame(width: 20, height: 20)
                                            }
                                            .buttonStyle(.plain)
                                            .help("Open folder")
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5.5)
                                        .background(
                                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                                .fill(isSelected ? theme.accent.opacity(0.16) : Color.clear)
                                        )
                                        .contentShape(Rectangle())
                                        .onTapGesture(count: 2) {
                                            let next = entry.fullPath.hasSuffix("/") ? entry.fullPath : entry.fullPath + "/"
                                            browsePath = next
                                            loadFolders(at: next)
                                        }
                                        .onTapGesture {
                                            workspaceRoot = entry.fullPath
                                            if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || title == lastSelectedDirName {
                                                title = entry.name
                                            }
                                            lastSelectedDirName = entry.name
                                        }
                                    }
                                }
                                .padding(6)
                            }
                        }
                    }
                    .frame(height: 190)
                    .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.8))

                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 10) {
                            Text("Name")
                                .font(.system(size: 12, weight: .medium))
                                .frame(width: 50, alignment: .leading)
                            TextField("e.g. my-app", text: $title)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12))
                        }
                        HStack(spacing: 10) {
                            Text("Path")
                                .font(.system(size: 12, weight: .medium))
                                .frame(width: 50, alignment: .leading)
                            TextField("/home/dev/code/my-app", text: $workspaceRoot)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 11.5, design: .monospaced))
                        }
                        Toggle("Create folder on server if missing", isOn: $createIfMissing)
                            .font(.system(size: 11.5))
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    Text("New Project Name")
                        .font(.system(size: 12, weight: .medium))
                    TextField("e.g. demo-service", text: $title)
                        .textFieldStyle(.roundedBorder)
                    Text("Creates a new project folder in the server's default workspace root.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(12)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let errorMsg {
                Text(errorMsg)
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(mode == .existing ? "Add Project" : "Create Project") {
                    submit()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (mode == .existing && workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            }
        }
        .padding(20)
        .frame(width: 540)
        .background(theme.bgApp)
        .onAppear {
            if browsePath.isEmpty {
                let configuredBase = store.hasLoadedServerSettingsForActiveProfile
                    ? store.decodedServerSettings.string("addProjectBaseDirectory", fallback: "")
                    : ""
                let inferredParent: String = {
                    if !configuredBase.isEmpty { return configuredBase }
                    if let firstRoot = store.sidebar.projects.first(where: { !$0.workspaceRoot.isEmpty })?.workspaceRoot {
                        return (firstRoot as NSString).deletingLastPathComponent
                    }
                    return "~/"
                }()
                let normalized = inferredParent.hasSuffix("/") ? inferredParent : inferredParent + "/"
                browsePath = normalized
                loadFolders(at: normalized)
            }
        }
    }

    @State private var lastSelectedDirName: String = ""

    private func navigateUp() {
        let trimmed = browsePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "/" else { return }
        let cleaned = trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
        let parent = (cleaned as NSString).deletingLastPathComponent
        let next = parent.isEmpty ? "/" : (parent.hasSuffix("/") ? parent : parent + "/")
        browsePath = next
        loadFolders(at: next)
    }

    private func loadFolders(at rawPath: String) {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        let target = trimmed.isEmpty ? "~/" : (trimmed.hasSuffix("/") ? trimmed : trimmed + "/")
        isBrowsing = true
        browseError = nil
        Task {
            defer { isBrowsing = false }
            do {
                let res = try await store.callRpc("filesystem.browse", payload: ["partialPath": target])
                if let parent = res["parentPath"] as? String, !parent.isEmpty {
                    browsePath = parent.hasSuffix("/") ? parent : parent + "/"
                }
                let rawEntries = (res["entries"] as? [[String: Any]]) ?? []
                browseEntries = rawEntries.compactMap { item in
                    guard let name = item["name"] as? String,
                          let fullPath = item["fullPath"] as? String else { return nil }
                    return FolderEntry(name: name, fullPath: fullPath)
                }
            } catch {
                browseError = error.localizedDescription
                browseEntries = []
            }
        }
    }

    private func submit() {
        isSaving = true
        errorMsg = nil
        Task {
            do {
                if mode == .existing {
                    try await store.createProject(title: title, workspaceRoot: workspaceRoot, createIfMissing: createIfMissing)
                } else {
                    try await store.createNewProject(name: title)
                }
                dismiss()
            } catch {
                errorMsg = error.localizedDescription
            }
            isSaving = false
        }
    }
}

/// Safe project deletion confirmation sheet with optional server storage cleanup & disk removal.
struct DeleteProjectSheet: View {
    let project: FfiProjectRow
    let threadCount: Int
    let onConfirm: @MainActor (_ runStorageCleanup: Bool, _ deleteFilesOnDisk: Bool) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var runStorageCleanup = true
    @State private var deleteFilesOnDisk = false
    @State private var isDeleting = false
    @State private var errorMsg: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    /// Refuse dangerous root/home paths from disk deletion.
    private var canSafelyDeleteDiskPath: Bool {
        let p = project.workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        guard p.hasPrefix("/"), !p.contains("..") else { return false }
        let comps = p.split(separator: "/")
        return comps.count >= 3 // e.g. /home/dev/code/foo (never /, /home, /home/dev)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "trash.circle.fill")
                    .font(.system(size: 22))
                    .foregroundStyle(.red)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Delete Project \"\(project.title)\"?")
                        .font(.system(size: 15, weight: .semibold))
                    Text("\(threadCount) thread\(threadCount == 1 ? "" : "s") in this project will also be removed.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if !project.workspaceRoot.isEmpty {
                Text(project.workspaceRoot)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            VStack(alignment: .leading, spacing: 8) {
                Toggle("Clean up stale worktrees & server storage cache", isOn: $runStorageCleanup)
                    .font(.system(size: 12))

                if canSafelyDeleteDiskPath {
                    Toggle("Also permanently delete project folder & files on server", isOn: $deleteFilesOnDisk)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(deleteFilesOnDisk ? .red : .primary)
                    if deleteFilesOnDisk {
                        Text("Warning: This permanently removes `\(project.workspaceRoot)` and all uncommitted files on the server. Cannot be undone.")
                            .font(.caption2)
                            .foregroundStyle(.red)
                            .padding(.leading, 20)
                    }
                }
            }

            if let errorMsg {
                Text(errorMsg)
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .disabled(isDeleting)
                Button(role: .destructive) {
                    isDeleting = true
                    errorMsg = nil
                    Task {
                        do {
                            try await onConfirm(runStorageCleanup, deleteFilesOnDisk)
                            dismiss()
                        } catch {
                            errorMsg = error.localizedDescription
                            isDeleting = false
                        }
                    }
                } label: {
                    if isDeleting {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(deleteFilesOnDisk ? "Delete Project & Files" : "Delete Project")
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .disabled(isDeleting)
            }
        }
        .padding(20)
        .frame(width: 460)
        .background(theme.bgApp)
    }
}

struct RenameSheet: View {
    let heading: String
    let initialValue: String
    let onSave: @MainActor (String) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var isSaving = false
    @State private var errorMsg: String?

    init(heading: String, initialValue: String, onSave: @escaping @MainActor (String) async throws -> Void) {
        self.heading = heading
        self.initialValue = initialValue
        self.onSave = onSave
        self._text = State(initialValue: initialValue)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(heading)
                .font(.headline)

            TextField("Name", text: $text)
                .textFieldStyle(.roundedBorder)
                .onSubmit { save() }

            if let errorMsg {
                Text(errorMsg)
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Save") { save() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(isSaving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(18)
        .frame(width: 380)
    }

    private func save() {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isSaving = true
        errorMsg = nil
        Task {
            do {
                try await onSave(trimmed)
                dismiss()
            } catch {
                errorMsg = error.localizedDescription
            }
            isSaving = false
        }
    }
}
