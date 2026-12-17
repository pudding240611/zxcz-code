import SwiftUI

struct NewThreadSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var projectId: String = ""
    @State private var providerInstanceId: String = ""
    @State private var modelSlug: String = ""
    @State private var interactionMode: String = "default"
    @State private var runtimeMode: String = "full-access"
    @State private var initialPrompt: String = ""
    @State private var errorMsg: String?
    @State private var isCreating: Bool = false
    @State private var work: Task<Void, Never>?

    private var enabledProviders: [FfiProviderEntry] {
        store.providers.filter { $0.enabled && !$0.models.isEmpty }
    }

    private var selectedProvider: FfiProviderEntry? {
        enabledProviders.first(where: { $0.instanceId == providerInstanceId }) ?? enabledProviders.first
    }

    var body: some View {
        let generation = store.connectionGeneration
        VStack(alignment: .leading, spacing: 14) {
            Text("New Thread")
                .font(.title2.bold())

            Form {
                Picker("Project", selection: $projectId) {
                    ForEach(store.sidebar.projects.filter { !$0.archived }, id: \.id) { p in
                        Text(p.title).tag(p.id)
                    }
                }

                Picker("Provider", selection: $providerInstanceId) {
                    ForEach(enabledProviders, id: \.instanceId) { p in
                        Text(p.displayName).tag(p.instanceId)
                    }
                }
                .onChange(of: providerInstanceId) { _, _ in
                    modelSlug = selectedProvider?.models.first?.slug ?? ""
                }

                if let provider = selectedProvider {
                    Picker("Model", selection: $modelSlug) {
                        ForEach(provider.models, id: \.slug) { m in
                            Text(m.name).tag(m.slug)
                        }
                    }
                }

                Picker("Interaction Mode", selection: $interactionMode) {
                    Text("Default").tag("default")
                    Text("Plan").tag("plan")
                }

                Picker("Runtime Mode", selection: $runtimeMode) {
                    Text("Full Access").tag("full-access")
                    Text("Auto-Accept Edits").tag("auto-accept-edits")
                    Text("Approval Required").tag("approval-required")
                }

                TextField("Initial message (optional)", text: $initialPrompt, axis: .vertical)
                    .lineLimit(3...6)
            }
            .formStyle(.grouped)

            if let err = errorMsg {
                Text(err)
                    .font(.callout)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Create Thread") { create(on: generation) }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(isCreating || projectId.isEmpty || selectedProvider == nil || modelSlug.isEmpty)
            }
        }
        .padding(20)
        .frame(width: 480)
        .onDisappear { work?.cancel() }
        .onAppear {
            if let preset = store.newThreadDefaultProjectId,
               store.sidebar.projects.contains(where: { $0.id == preset && !$0.archived }) {
                projectId = preset
                store.newThreadDefaultProjectId = nil
            } else {
                projectId = store.sidebar.projects.first(where: { !$0.archived })?.id ?? ""
            }
            if let first = enabledProviders.first {
                providerInstanceId = first.instanceId
                modelSlug = first.models.first?.slug ?? ""
            }
        }
    }

    private func create(on generation: UUID) {
        guard generation == store.connectionGeneration, let provider = selectedProvider else { return }
        isCreating = true
        errorMsg = nil
        let prompt = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        work = Task {
            guard !Task.isCancelled, generation == store.connectionGeneration else { return }
            do {
                try await store.launchNewThread(
                    on: generation, projectId: projectId,
                    title: "New thread",
                    providerInstanceId: provider.instanceId,
                    driver: provider.driver,
                    model: modelSlug,
                    runtimeMode: runtimeMode,
                    interactionMode: interactionMode,
                    initialMessage: prompt.isEmpty ? nil : prompt
                )
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                dismiss()
            } catch {
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                errorMsg = error.localizedDescription
            }
            isCreating = false
        }
    }
}
