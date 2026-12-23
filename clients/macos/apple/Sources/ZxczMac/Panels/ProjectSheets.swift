import SwiftUI

struct NewProjectSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    enum Mode: String, CaseIterable, Identifiable {
        case existing = "Existing Folder"
        case createNew = "New Project"
        case gitUrl = "Git URL"
        case github = "GitHub"
        var id: Self { self }
    }

    enum CloneProtocolOption: String, CaseIterable, Identifiable {
        case auto = "auto"
        case ssh = "ssh"
        case https = "https"

        var id: Self { self }
        var label: String {
            switch self {
            case .auto: return "Auto"
            case .ssh: return "SSH"
            case .https: return "HTTPS"
            }
        }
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

    // Git URL & GitHub clone state (`sourceControl.lookupRepository` + `projectClone.start`)
    @State private var gitUrlInput: String = ""
    @State private var githubRepoInput: String = ""
    @State private var cloneDestination: String = ""
    @State private var cloneTitle: String = ""
    @State private var cloneProtocol: CloneProtocolOption = .auto
    @State private var cloneDestinationEdited: Bool = false
    @State private var cloneTitleEdited: Bool = false
    @State private var isLookingUpRepo: Bool = false
    @State private var lookedUpRepo: FfiSourceControlRepositoryInfo?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var existingRoots: Set<String> {
        Set(store.sidebar.projects.map(\.workspaceRoot))
    }

    private var ghqCloneLayout: Bool {
        store.hasLoadedServerSettingsForActiveProfile
            && store.decodedServerSettings.bool("ghqCloneLayout", fallback: false)
    }

    private var defaultCloneBaseDirectory: String {
        let configuredBase = store.hasLoadedServerSettingsForActiveProfile
            ? store.decodedServerSettings.string("addProjectBaseDirectory", fallback: "")
            : ""
        return ProjectCloneHelpers.defaultCloneBaseDirectory(
            configuredBase: configuredBase,
            projectRoots: store.sidebar.projects.map(\.workspaceRoot)
        )
    }

    private var primaryButtonTitle: String {
        switch mode {
        case .existing: return "Add Project"
        case .createNew: return "Create Project"
        case .gitUrl: return isSaving ? "Starting Clone..." : "Clone Repository"
        case .github: return isSaving ? "Starting Clone..." : "Clone from GitHub"
        }
    }

    private var isSubmitDisabled: Bool {
        if isSaving || isLookingUpRepo { return true }
        switch mode {
        case .existing:
            return title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .createNew:
            return title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .gitUrl:
            return gitUrlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || cloneDestination.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .github:
            let repo = githubRepoInput.trimmingCharacters(in: .whitespacesAndNewlines)
            return repo.isEmpty
                || ProjectCloneHelpers.githubIncompleteOwnerMessage(repo) != nil
        }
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
            .onChange(of: mode) { _, newMode in
                errorMsg = nil
                if newMode == .gitUrl {
                    syncGitUrlDefaults(from: gitUrlInput)
                } else if newMode == .github {
                    syncGithubDefaults(from: githubRepoInput, resolved: lookedUpRepo)
                }
            }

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
            } else if mode == .createNew {
                VStack(alignment: .leading, spacing: 10) {
                    Text("New Project Name")
                        .font(.system(size: 12, weight: .medium))
                    TextField("e.g. demo-service", text: $title)
                        .textFieldStyle(.roundedBorder)
                    Text("Creates a new Git repository folder in the server's default workspace root.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(12)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            } else if mode == .gitUrl {
                VStack(alignment: .leading, spacing: 10) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Git URL")
                            .font(.system(size: 12, weight: .medium))
                        TextField("https://github.com/owner/repo.git or git@github.com:owner/repo.git", text: $gitUrlInput)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11.5, design: .monospaced))
                            .onChange(of: gitUrlInput) { _, newValue in
                                syncGitUrlDefaults(from: newValue)
                            }
                        let normalized = ProjectCloneHelpers.normalizePastedCloneUrl(gitUrlInput)
                        if !normalized.isEmpty && normalized != gitUrlInput.trimmingCharacters(in: .whitespacesAndNewlines) {
                            Text("Will clone: \(normalized)")
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }

                    cloneDestinationFields
                }
                .padding(12)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.8))
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("GitHub Repository")
                            .font(.system(size: 12, weight: .medium))
                        HStack(spacing: 6) {
                            TextField("owner/repo", text: $githubRepoInput)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 11.5, design: .monospaced))
                                .onChange(of: githubRepoInput) { _, newValue in
                                    if let repo = lookedUpRepo,
                                       repo.nameWithOwner.caseInsensitiveCompare(newValue.trimmingCharacters(in: .whitespacesAndNewlines)) != .orderedSame {
                                        lookedUpRepo = nil
                                    }
                                    syncGithubDefaults(from: newValue, resolved: lookedUpRepo)
                                }
                                .onSubmit {
                                    lookupGithubRepository()
                                }
                            Button {
                                lookupGithubRepository()
                            } label: {
                                if isLookingUpRepo {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Text("Lookup")
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(
                                isLookingUpRepo
                                    || githubRepoInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                    || ProjectCloneHelpers.githubIncompleteOwnerMessage(githubRepoInput) != nil
                            )
                        }
                        if let incomplete = ProjectCloneHelpers.githubIncompleteOwnerMessage(githubRepoInput) {
                            Text(incomplete)
                                .font(.caption)
                                .foregroundStyle(.orange)
                        }
                    }

                    if let repo = lookedUpRepo {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.system(size: 11))
                                    .foregroundStyle(.green)
                                Text(repo.nameWithOwner)
                                    .font(.system(size: 12, weight: .semibold))
                                Spacer()
                            }
                            Text(selectedGithubCloneUrl(for: repo))
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .padding(8)
                        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }

                    HStack(spacing: 10) {
                        Text("Protocol")
                            .font(.system(size: 12, weight: .medium))
                            .frame(width: 78, alignment: .leading)
                        Picker("Protocol", selection: $cloneProtocol) {
                            ForEach(CloneProtocolOption.allCases) { option in
                                Text(option.label).tag(option)
                            }
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .frame(maxWidth: 220)
                        Spacer()
                    }

                    cloneDestinationFields
                }
                .padding(12)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.8))
            }

            if let errorMsg {
                Text(errorMsg)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }

            HStack {
                if mode == .gitUrl || mode == .github {
                    Text("Clones directly on the server into Destination.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .disabled(isSaving)
                Button(primaryButtonTitle) {
                    submit()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(isSubmitDisabled)
            }
        }
        .padding(20)
        .frame(width: 560)
        .background(theme.bgApp)
        .onAppear {
            if !store.hasLoadedServerSettingsForActiveProfile {
                _ = store.loadServerSettings()
            }
            if browsePath.isEmpty {
                let normalized = defaultCloneBaseDirectory
                browsePath = normalized
                loadFolders(at: normalized)
            }
        }
    }

    @ViewBuilder
    private var cloneDestinationFields: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Text("Destination")
                    .font(.system(size: 12, weight: .medium))
                    .frame(width: 78, alignment: .leading)
                TextField("\(defaultCloneBaseDirectory)my-repo", text: $cloneDestination)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 11.5, design: .monospaced))
                    .onChange(of: cloneDestination) { _, newValue in
                        if !isSyncingCloneDefaults {
                            cloneDestinationEdited = !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            if !cloneTitleEdited {
                                isSyncingCloneDefaults = true
                                cloneTitle = ProjectCloneHelpers.inferProjectTitle(fromPath: newValue)
                                isSyncingCloneDefaults = false
                            }
                        }
                    }
            }
            HStack(spacing: 10) {
                Text("Name")
                    .font(.system(size: 12, weight: .medium))
                    .frame(width: 78, alignment: .leading)
                TextField("Inferred from destination folder", text: $cloneTitle)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12))
                    .onChange(of: cloneTitle) { _, newValue in
                        if !isSyncingCloneDefaults {
                            cloneTitleEdited = !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        }
                    }
            }
        }
    }

    @State private var lastSelectedDirName: String = ""
    @State private var isSyncingCloneDefaults: Bool = false

    private func selectedGithubCloneUrl(for repo: FfiSourceControlRepositoryInfo) -> String {
        switch cloneProtocol {
        case .https: return repo.url
        case .ssh: return repo.sshUrl
        case .auto: return repo.url.isEmpty ? repo.sshUrl : repo.url
        }
    }

    private func syncGitUrlDefaults(from rawInput: String) {
        let normalized = ProjectCloneHelpers.normalizePastedCloneUrl(rawInput)
        let dirPath = ProjectCloneHelpers.cloneDirectoryPath(
            remoteUrl: normalized,
            ghqCloneLayout: ghqCloneLayout
        )
        applyInferredCloneDefaults(directoryPath: dirPath)
    }

    private func syncGithubDefaults(from rawRepo: String, resolved: FfiSourceControlRepositoryInfo?) {
        let remoteUrl: String
        let repository: String
        if let resolved {
            remoteUrl = selectedGithubCloneUrl(for: resolved)
            repository = resolved.nameWithOwner
        } else {
            let trimmed = rawRepo.trimmingCharacters(in: .whitespacesAndNewlines)
            remoteUrl = ProjectCloneHelpers.normalizePastedCloneUrl(trimmed)
            repository = trimmed
        }
        let dirPath = ProjectCloneHelpers.cloneDirectoryPath(
            remoteUrl: remoteUrl,
            ghqCloneLayout: ghqCloneLayout,
            repository: repository
        )
        applyInferredCloneDefaults(directoryPath: dirPath)
    }

    private func applyInferredCloneDefaults(directoryPath: String) {
        isSyncingCloneDefaults = true
        defer { isSyncingCloneDefaults = false }
        if !cloneDestinationEdited {
            cloneDestination = directoryPath.isEmpty
                ? ""
                : ProjectCloneHelpers.cloneDestinationPath(
                    baseDirectory: defaultCloneBaseDirectory,
                    directoryPath: directoryPath
                )
        }
        if !cloneTitleEdited {
            let inferred = ProjectCloneHelpers.inferProjectTitle(fromPath: cloneDestination)
            cloneTitle = inferred.isEmpty
                ? ProjectCloneHelpers.inferProjectTitle(fromPath: directoryPath)
                : inferred
        }
    }

    private func lookupGithubRepository() {
        let raw = githubRepoInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return }
        if let incomplete = ProjectCloneHelpers.githubIncompleteOwnerMessage(raw) {
            errorMsg = incomplete
            return
        }
        isLookingUpRepo = true
        errorMsg = nil
        Task {
            defer { isLookingUpRepo = false }
            do {
                let info = try await store.lookupSourceControlRepository(
                    provider: "github",
                    repository: raw
                )
                lookedUpRepo = info
                syncGithubDefaults(from: info.nameWithOwner, resolved: info)
            } catch {
                lookedUpRepo = nil
                errorMsg = ClientStore.friendlyError(error)
            }
        }
    }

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
                let res = try await store.runTypedCore { core, env in
                    try core.browseFilesystem(environmentId: env, partialPath: target)
                }
                if !res.parentPath.isEmpty {
                    browsePath = res.parentPath.hasSuffix("/") ? res.parentPath : res.parentPath + "/"
                }
                browseEntries = res.entries.map { FolderEntry(name: $0.name, fullPath: $0.fullPath) }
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
            defer { isSaving = false }
            do {
                switch mode {
                case .existing:
                    try await store.createProject(title: title, workspaceRoot: workspaceRoot, createIfMissing: createIfMissing)
                case .createNew:
                    try await store.createNewProject(name: title)
                case .gitUrl:
                    let remoteUrl = ProjectCloneHelpers.normalizePastedCloneUrl(gitUrlInput)
                    let destination = cloneDestination.trimmingCharacters(in: .whitespacesAndNewlines)
                    let inferredTitle = cloneTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                    let effectiveTitle = inferredTitle.isEmpty
                        ? ProjectCloneHelpers.inferProjectTitle(fromPath: destination)
                        : inferredTitle
                    try await store.startProjectClone(
                        title: effectiveTitle,
                        destinationPath: destination,
                        remoteUrl: remoteUrl
                    )
                case .github:
                    let rawRepo = githubRepoInput.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let incomplete = ProjectCloneHelpers.githubIncompleteOwnerMessage(rawRepo) {
                        errorMsg = incomplete
                        return
                    }
                    let resolved: FfiSourceControlRepositoryInfo
                    if let existing = lookedUpRepo,
                       existing.nameWithOwner.caseInsensitiveCompare(rawRepo) == .orderedSame {
                        resolved = existing
                    } else {
                        resolved = try await store.lookupSourceControlRepository(
                            provider: "github",
                            repository: rawRepo
                        )
                        lookedUpRepo = resolved
                        syncGithubDefaults(from: resolved.nameWithOwner, resolved: resolved)
                    }
                    let destination = cloneDestination.trimmingCharacters(in: .whitespacesAndNewlines)
                    let effectiveDest = destination.isEmpty
                        ? ProjectCloneHelpers.cloneDestinationPath(
                            baseDirectory: defaultCloneBaseDirectory,
                            directoryPath: ProjectCloneHelpers.cloneDirectoryPath(
                                remoteUrl: selectedGithubCloneUrl(for: resolved),
                                ghqCloneLayout: ghqCloneLayout,
                                repository: resolved.nameWithOwner
                            )
                        )
                        : destination
                    let inferredTitle = cloneTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                    let effectiveTitle = inferredTitle.isEmpty
                        ? ProjectCloneHelpers.inferProjectTitle(fromPath: effectiveDest)
                        : inferredTitle
                    try await store.startProjectClone(
                        title: effectiveTitle,
                        destinationPath: effectiveDest,
                        provider: resolved.provider,
                        repository: resolved.nameWithOwner,
                        remoteUrl: selectedGithubCloneUrl(for: resolved),
                        cloneProtocol: cloneProtocol.rawValue
                    )
                }
                dismiss()
            } catch {
                errorMsg = ClientStore.friendlyError(error)
            }
        }
    }
}

/// Safe project deletion confirmation sheet with optional server storage cleanup.
struct DeleteProjectSheet: View {
    let project: FfiProjectRow
    let threadCount: Int
    let onConfirm: @MainActor (_ runStorageCleanup: Bool) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var runStorageCleanup = true
    @State private var isDeleting = false
    @State private var errorMsg: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "trash.circle.fill")
                    .font(.system(size: 22))
                    .foregroundStyle(.red)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Delete Project \"\(project.title)\"?")
                        .font(.system(size: 15, weight: .semibold))
                    Text("\(threadCount) thread\(threadCount == 1 ? "" : "s") (including any archived) will be removed from zxcz Code. Files on disk remain untouched.")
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
                            try await onConfirm(runStorageCleanup)
                            dismiss()
                        } catch {
                            errorMsg = Self.friendlyError(error)
                            isDeleting = false
                        }
                    }
                } label: {
                    if isDeleting {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("Delete Project")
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

    private static func friendlyError(_ error: Error) -> String {
        ClientStore.friendlyError(error)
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
