import SwiftUI

struct MultiModelTarget: Hashable, Identifiable {
    let instanceId: String
    let driver: String
    let providerName: String
    let modelSlug: String
    let modelName: String

    var id: String { "\(instanceId)::\(modelSlug)" }
}

/// Multi-Model Fan-Out sheet (#295): broadcasts one prompt to N models in parallel threads
/// (optionally each in its own isolated Git worktree) and opens the first two side-by-side.
struct MultiModelSendSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var selectedProjectId: String = ""
    @State private var selectedTargets: Set<MultiModelTarget> = []
    @State private var promptText: String = ""
    @State private var isolateWorktreePerModel = true
    @State private var isLaunching = false
    @State private var errorMessage: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var activeProjects: [FfiProjectRow] {
        store.sidebar.projects.filter { !$0.archived }
    }

    private var groupedTargets: [(provider: FfiProviderEntry, targets: [MultiModelTarget])] {
        store.providers.filter(\.enabled).compactMap { p in
            let targets = p.models.map { m in
                MultiModelTarget(
                    instanceId: p.instanceId,
                    driver: p.driver,
                    providerName: p.displayName,
                    modelSlug: m.slug,
                    modelName: m.name
                )
            }
            return targets.isEmpty ? nil : (p, targets)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("Multi-Model Broadcast", systemImage: "sparkles.rectangle.stack")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button("Close") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .background(theme.bgSidebar)

            Divider().opacity(0.6)

            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 12) {
                    Text("Project")
                        .font(.system(size: 12.5, weight: .medium))
                        .frame(width: 60, alignment: .leading)
                    Picker("", selection: $selectedProjectId) {
                        ForEach(activeProjects, id: \.id) { project in
                            Text(project.title).tag(project.id)
                        }
                    }
                    .labelsHidden()
                    .frame(maxWidth: 260)
                    .disabled(isLaunching)

                    Spacer()

                    Toggle("Isolated Worktree per Model", isOn: $isolateWorktreePerModel)
                        .toggleStyle(.checkbox)
                        .font(.system(size: 12))
                        .disabled(isLaunching)
                }

                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("Select Models (\(selectedTargets.count) chosen)")
                            .font(.system(size: 12.5, weight: .medium))
                        Spacer()
                        if !selectedTargets.isEmpty {
                            Button("Clear") { selectedTargets.removeAll() }
                                .buttonStyle(.borderless)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .disabled(isLaunching)
                        }
                    }

                    ScrollView {
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(groupedTargets, id: \.provider.instanceId) { group in
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("\(group.provider.displayName) (\(group.provider.driver))")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 185), spacing: 6)], alignment: .leading, spacing: 6) {
                                        ForEach(group.targets) { target in
                                            let isSelected = selectedTargets.contains(target)
                                            Button {
                                                if isSelected {
                                                    selectedTargets.remove(target)
                                                } else {
                                                    selectedTargets.insert(target)
                                                }
                                            } label: {
                                                HStack(spacing: 6) {
                                                    Image(systemName: isSelected ? "checkmark.square.fill" : "square")
                                                        .foregroundStyle(isSelected ? theme.accent : .secondary)
                                                        .font(.system(size: 12))
                                                    Text(target.modelName)
                                                        .font(.system(size: 11.5))
                                                        .lineLimit(1)
                                                    Spacer(minLength: 0)
                                                }
                                                .padding(.horizontal, 8)
                                                .padding(.vertical, 5)
                                                .background(
                                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                        .fill(isSelected ? theme.accent.opacity(0.12) : theme.bgSurface)
                                                )
                                                .overlay(
                                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                        .strokeBorder(isSelected ? theme.accent.opacity(0.5) : theme.borderSubtle, lineWidth: 0.7)
                                                )
                                            }
                                            .buttonStyle(.plain)
                                            .disabled(isLaunching)
                                        }
                                    }
                                }
                            }
                        }
                        .padding(10)
                    }
                    .frame(height: 185)
                    .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("Prompt")
                        .font(.system(size: 12.5, weight: .medium))
                    TextEditor(text: $promptText)
                        .font(.system(size: 12.5))
                        .frame(height: 100)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        .disabled(isLaunching)
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
            }
            .padding(18)

            Divider().opacity(0.6)

            HStack {
                Text("Opens first 2 threads side-by-side when launching multiple models.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    launchFanOut()
                } label: {
                    if isLaunching {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Launch \(max(selectedTargets.count, 0)) Thread\(selectedTargets.count == 1 ? "" : "s")", systemImage: "paperplane.fill")
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(isLaunching || selectedProjectId.isEmpty || selectedTargets.isEmpty || promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .background(theme.bgSidebar)
        }
        .frame(width: 640)
        .background(theme.bgApp)
        .onAppear {
            if selectedProjectId.isEmpty {
                if let activeTid = store.selectedThreadId,
                   let activeThread = store.sidebar.threads.first(where: { $0.id == activeTid }) {
                    selectedProjectId = activeThread.projectId
                } else {
                    selectedProjectId = activeProjects.first?.id ?? ""
                }
            }
            if selectedTargets.isEmpty {
                // Preselect up to 2 default models from distinct providers
                var picks: [MultiModelTarget] = []
                for group in groupedTargets {
                    if let first = group.targets.first {
                        picks.append(first)
                    }
                    if picks.count == 2 { break }
                }
                selectedTargets = Set(picks)
            }
        }
    }

    private func launchFanOut() {
        let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !selectedProjectId.isEmpty, !selectedTargets.isEmpty else { return }
        let capturedProjectId = selectedProjectId
        let shouldIsolateWorktrees = isolateWorktreePerModel
        let targets = Array(selectedTargets)
        let generation = store.connectionGeneration
        let env = store.activeProfile?.environmentId
        let runtimeMode = store.preferredDefaultRuntimeMode
        let projectRoot = activeProjects.first(where: { $0.id == capturedProjectId })?.workspaceRoot ?? ""
        isLaunching = true
        errorMessage = nil

        Task {
            defer { isLaunching = false }
            var baseRef = "HEAD"
            if shouldIsolateWorktrees, !projectRoot.isEmpty {
                let refs = await store.fetchGitRefs(cwd: projectRoot, environmentId: env, on: generation)
                if let branch = refs.first(where: { !$0.isRemote && $0.isDefault })?.name
                    ?? refs.first(where: { !$0.isRemote && $0.current })?.name
                    ?? refs.first(where: { !$0.isRemote })?.name {
                    baseRef = branch
                }
            }
            let strategy: [String: Any] = shouldIsolateWorktrees
                ? ["type": "worktree", "baseRef": baseRef]
                : ["type": "root"]

            var createdIds: [String] = []
            var failedTargets: Set<MultiModelTarget> = []
            var failures: [String] = []

            for target in targets {
                let payload: [String: Any] = [
                    "commandId": "cmd:\(UUID().uuidString.lowercased())",
                    "creationSource": "web",
                    "projectId": capturedProjectId,
                    "title": "[\(target.modelName)] \(String(trimmed.prefix(48)))",
                    "generateTitle": true,
                    "modelSelection": [
                        "provider": target.driver,
                        "instanceId": target.instanceId,
                        "model": target.modelSlug,
                    ],
                    "runtimeMode": runtimeMode,
                    "interactionMode": "default",
                    "workspaceStrategy": strategy,
                    "initialMessage": [
                        "messageId": "msg:\(UUID().uuidString.lowercased())",
                        "text": trimmed,
                        "attachments": [],
                    ],
                ]
                do {
                    let res = try await store.callRpc(
                        "orchestration.launchThread",
                        payload: payload,
                        environmentId: env,
                        on: generation
                    )
                    if let newTid = (res["threadId"] as? String) ?? ((res["thread"] as? [String: Any])?["id"] as? String) {
                        createdIds.append(newTid)
                    }
                } catch {
                    failedTargets.insert(target)
                    failures.append("\(target.modelName): \(error.localizedDescription)")
                }
            }

            if let first = createdIds.first,
               store.connectionGeneration == generation,
               store.activeProfile?.environmentId == env {
                store.showGridMonitor = false
                store.mainDestination = .chat
                _ = store.selectThread(first)
                if createdIds.count >= 2 {
                    _ = store.selectSecondaryThread(createdIds[1], allowUnlisted: true)
                }
            }

            if failures.isEmpty {
                dismiss()
            } else {
                selectedTargets = failedTargets
                errorMessage = failures.joined(separator: "\n")
            }
        }
    }
}
