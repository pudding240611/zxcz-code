import AppKit
import SwiftUI

/// Floating macOS Quick-Prompt NSPanel (#295): lets the user spin up a new thread
/// from the menu bar or keyboard shortcut without interrupting their current workspace.
@MainActor
final class QuickPromptPanelController {
    static let shared = QuickPromptPanelController()

    private var panel: NSPanel?
    private var activePresentationId = UUID()

    func toggle(store: ClientStore) {
        if let panel, panel.isVisible {
            activePresentationId = UUID()
            panel.orderOut(nil)
            return
        }
        show(store: store)
    }

    func show(store: ClientStore) {
        let presentationId = UUID()
        activePresentationId = presentationId
        let content = QuickPromptPanelView(
            presentationId: presentationId,
            isActivePresentation: { [weak self] id in
                self?.activePresentationId == id
            },
            onClose: { [weak self] id in
                guard let self, self.activePresentationId == id else { return }
                self.activePresentationId = UUID()
                self.panel?.orderOut(nil)
            }
        )
        .environment(store)

        if let existing = panel {
            existing.contentViewController = NSHostingController(rootView: content)
            positionCentered(existing)
            existing.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        let newPanel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 560, height: 270),
            styleMask: [.titled, .closable, .fullSizeContentView, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        newPanel.title = "Quick Prompt"
        newPanel.titlebarAppearsTransparent = true
        newPanel.isFloatingPanel = true
        newPanel.level = .floating
        newPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        newPanel.isMovableByWindowBackground = true
        newPanel.contentViewController = NSHostingController(rootView: content)
        positionCentered(newPanel)
        newPanel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        panel = newPanel
    }

    private func positionCentered(_ panel: NSPanel) {
        let screen = NSScreen.main ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else { return }
        let size = panel.frame.size
        let x = visible.midX - size.width / 2
        let y = visible.midY - size.height / 2 + 80
        panel.setFrameOrigin(NSPoint(x: x, y: y))
    }
}

private struct QuickPromptPanelView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme
    let presentationId: UUID
    let isActivePresentation: (UUID) -> Bool
    let onClose: (UUID) -> Void

    @State private var selectedProjectId: String = ""
    @State private var selectedModelKey: String = ""
    @State private var boundGeneration: UUID?
    @State private var boundEnvironmentId: String?
    @State private var isMounted = true
    @State private var prompt: String = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var activeProjects: [FfiProjectRow] {
        store.sidebar.projects.filter { !$0.archived }
    }

    private var modelOptions: [(key: String, label: String, driver: String, instanceId: String, slug: String)] {
        var result: [(String, String, String, String, String)] = []
        for p in store.providers where p.enabled {
            for m in p.models {
                result.append(("\(p.instanceId)::\(m.slug)", "\(p.displayName) · \(m.name)", p.driver, p.instanceId, m.slug))
            }
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "bolt.fill")
                    .foregroundStyle(theme.accent)
                Text("Quick Prompt")
                    .font(.system(size: 13.5, weight: .semibold))
                if let label = store.activeProfile?.label {
                    Text(label)
                        .font(.caption2)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.bgSubtle, in: Capsule())
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    onClose(presentationId)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }

            HStack(spacing: 10) {
                Picker("Project", selection: $selectedProjectId) {
                    ForEach(activeProjects, id: \.id) { p in
                        Text(p.title).tag(p.id)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: 200)
                .disabled(isSubmitting)

                Picker("Model", selection: $selectedModelKey) {
                    ForEach(modelOptions, id: \.key) { opt in
                        Text(opt.label).tag(opt.key)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: .infinity)
                .disabled(isSubmitting)
            }

            TextEditor(text: $prompt)
                .font(.system(size: 13))
                .frame(height: 110)
                .scrollContentBackground(.hidden)
                .padding(8)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                .disabled(isSubmitting)

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.orange)
            }

            HStack {
                Text("⌘↩ to start thread")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                Spacer()
                Button {
                    submit()
                } label: {
                    if isSubmitting {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Start Thread", systemImage: "paperplane.fill")
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(isSubmitting || selectedProjectId.isEmpty || selectedModelKey.isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(16)
        .frame(width: 560)
        .background(theme.bgApp)
        .onAppear {
            isMounted = true
            resetForCurrentConnection(notifyIfDraftCleared: false)
        }
        .onDisappear {
            isMounted = false
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            if boundGeneration != store.connectionGeneration || boundEnvironmentId != store.activeProfile?.environmentId {
                resetForCurrentConnection(notifyIfDraftCleared: true)
            }
        }
        .onChange(of: store.activeProfile?.environmentId) { _, _ in
            if boundGeneration != store.connectionGeneration || boundEnvironmentId != store.activeProfile?.environmentId {
                resetForCurrentConnection(notifyIfDraftCleared: true)
            }
        }
        .onChange(of: store.sidebar.projects.map(\.id)) { _, _ in
            guard !isSubmitting else { return }
            if selectedProjectId.isEmpty || !activeProjects.contains(where: { $0.id == selectedProjectId }) {
                selectedProjectId = activeProjects.first?.id ?? ""
            }
        }
        .onChange(of: modelOptions.map(\.key)) { _, _ in
            guard !isSubmitting else { return }
            if selectedModelKey.isEmpty || !modelOptions.contains(where: { $0.key == selectedModelKey }) {
                selectedModelKey = modelOptions.first?.key ?? ""
            }
        }
    }

    private func resetForCurrentConnection(notifyIfDraftCleared: Bool) {
        let hadDraft = !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        boundGeneration = store.connectionGeneration
        boundEnvironmentId = store.activeProfile?.environmentId
        if notifyIfDraftCleared {
            prompt = ""
            selectedProjectId = activeProjects.first?.id ?? ""
            selectedModelKey = modelOptions.first?.key ?? ""
            errorMessage = hadDraft ? "Active server changed — draft cleared for the new environment." : nil
        } else {
            if selectedProjectId.isEmpty || !activeProjects.contains(where: { $0.id == selectedProjectId }) {
                selectedProjectId = activeProjects.first?.id ?? ""
            }
            if selectedModelKey.isEmpty || !modelOptions.contains(where: { $0.key == selectedModelKey }) {
                selectedModelKey = modelOptions.first?.key ?? ""
            }
        }
    }

    private func submit() {
        guard isMounted, !isSubmitting else { return }
        guard boundGeneration == store.connectionGeneration,
              boundEnvironmentId == store.activeProfile?.environmentId else {
            resetForCurrentConnection(notifyIfDraftCleared: true)
            return
        }
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              activeProjects.contains(where: { $0.id == selectedProjectId }),
              let choice = modelOptions.first(where: { $0.key == selectedModelKey }) else { return }
        let submittedPresentationId = presentationId
        let projectId = selectedProjectId
        let generation = store.connectionGeneration
        let env = store.activeProfile?.environmentId
        let runtimeMode = store.preferredDefaultRuntimeMode
        isSubmitting = true
        errorMessage = nil

        Task {
            defer {
                if isMounted, isActivePresentation(submittedPresentationId), presentationId == submittedPresentationId {
                    isSubmitting = false
                }
            }
            do {
                let res = try await store.callRpc(
                    "orchestration.launchThread",
                    payload: [
                        "commandId": "cmd:\(UUID().uuidString.lowercased())",
                        "creationSource": "web",
                        "projectId": projectId,
                        "title": String(trimmed.prefix(52)),
                        "generateTitle": true,
                        "modelSelection": [
                            "provider": choice.driver,
                            "instanceId": choice.instanceId,
                            "model": choice.slug,
                        ],
                        "runtimeMode": runtimeMode,
                        "interactionMode": "default",
                        "workspaceStrategy": ["type": "root"],
                        "initialMessage": [
                            "messageId": "msg:\(UUID().uuidString.lowercased())",
                            "text": trimmed,
                            "attachments": [],
                        ],
                    ],
                    environmentId: env,
                    on: generation
                )
                guard isMounted,
                      isActivePresentation(submittedPresentationId),
                      presentationId == submittedPresentationId,
                      store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env else {
                    return
                }
                if let newTid = (res["threadId"] as? String) ?? ((res["thread"] as? [String: Any])?["id"] as? String) {
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    _ = store.selectThread(newTid)
                }
                prompt = ""
                onClose(submittedPresentationId)
            } catch {
                guard isMounted,
                      isActivePresentation(submittedPresentationId),
                      presentationId == submittedPresentationId,
                      store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env,
                      !(error is CancellationError) else {
                    return
                }
                errorMessage = error.localizedDescription
            }
        }
    }
}
