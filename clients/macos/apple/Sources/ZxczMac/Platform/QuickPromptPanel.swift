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
            // Keep truly non-activating: bring ONLY this floating panel to front & make key
            // without calling NSApp.activate(ignoringOtherApps: true), which would yank all main windows forward.
            existing.orderFrontRegardless()
            existing.makeKey()
            return
        }

        let newPanel = NonActivatingKeyPanel(
            contentRect: NSRect(x: 0, y: 0, width: 560, height: 270),
            styleMask: [.titled, .closable, .fullSizeContentView, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        newPanel.title = "Quick Prompt"
        newPanel.titlebarAppearsTransparent = true
        newPanel.isFloatingPanel = true
        newPanel.hidesOnDeactivate = false
        newPanel.becomesKeyOnlyIfNeeded = false
        newPanel.level = .floating
        newPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        newPanel.isMovableByWindowBackground = true
        newPanel.contentViewController = NSHostingController(rootView: content)
        positionCentered(newPanel)
        newPanel.orderFrontRegardless()
        newPanel.makeKey()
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

private final class NonActivatingKeyPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// Floating child-window NSPanel host (`addChildWindow`) for Command Palette (⌘K) and Quick Switcher (⌘P),
/// replacing stacked SwiftUI `.sheet(isPresented:)` modals so palettes float cleanly over the active window
/// without dimming or colliding with other sheets.
@MainActor
final class FloatingPalettePanelController: NSObject, NSWindowDelegate {
    static let shared = FloatingPalettePanelController()

    enum Kind: Equatable {
        case commandPalette
        case quickSwitcher
    }

    private var panel: NonActivatingKeyPanel?
    private weak var parentWindow: NSWindow?
    private var activeKind: Kind?
    private var onDismissCallback: (() -> Void)?

    func show<Content: View>(
        kind: Kind,
        size: NSSize,
        onDismiss: @escaping () -> Void,
        @ViewBuilder content: () -> Content
    ) {
        dismissSilently()
        activeKind = kind
        onDismissCallback = onDismiss

        let host = NSHostingController(rootView: content())
        let p = NonActivatingKeyPanel(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.isFloatingPanel = true
        p.level = .floating
        p.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        p.isMovableByWindowBackground = true
        p.delegate = self
        p.contentViewController = host
        p.contentView?.wantsLayer = true
        p.contentView?.layer?.cornerRadius = 14
        p.contentView?.layer?.masksToBounds = true

        let targetParent = NSApp.keyWindow ?? NSApp.mainWindow
        position(p, relativeTo: targetParent, size: size)
        if let targetParent, targetParent !== p {
            targetParent.addChildWindow(p, ordered: .above)
            parentWindow = targetParent
        }
        p.makeKeyAndOrderFront(nil)
        panel = p
    }

    func dismiss(kind: Kind? = nil) {
        if let kind, activeKind != kind { return }
        let callback = onDismissCallback
        dismissSilently()
        callback?()
    }

    private func dismissSilently() {
        onDismissCallback = nil
        activeKind = nil
        if let p = panel {
            parentWindow?.removeChildWindow(p)
            p.delegate = nil
            p.orderOut(nil)
        }
        panel = nil
        parentWindow = nil
    }

    func windowDidResignKey(_ notification: Notification) {
        dismiss()
    }

    private func position(_ panel: NSPanel, relativeTo parent: NSWindow?, size: NSSize) {
        if let frame = parent?.frame {
            let x = frame.midX - size.width * 0.5
            let y = frame.maxY - size.height - min(110, frame.height * 0.14)
            panel.setFrameOrigin(NSPoint(x: x, y: max(frame.minY + 40, y)))
        } else if let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            let x = visible.midX - size.width * 0.5
            let y = visible.midY - size.height * 0.5 + 80
            panel.setFrameOrigin(NSPoint(x: x, y: y))
        }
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
                let newTid = try await store.runTypedCore(environmentId: env, on: generation) { core, activeEnv in
                    try core.launchThreadWithStrategy(
                        environmentId: activeEnv,
                        projectId: projectId,
                        title: "New thread",
                        providerInstanceId: choice.instanceId,
                        driver: choice.driver,
                        model: choice.slug,
                        runtimeMode: runtimeMode,
                        interactionMode: "default",
                        strategy: .root,
                        initialMessage: trimmed
                    )
                }
                guard isMounted,
                      isActivePresentation(submittedPresentationId),
                      presentationId == submittedPresentationId,
                      store.connectionGeneration == generation,
                      store.activeProfile?.environmentId == env else {
                    return
                }
                if let newTid {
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
