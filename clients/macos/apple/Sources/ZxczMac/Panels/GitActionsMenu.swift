import AppKit
import SwiftUI

/// Live VCS status chip (`subscribeVcsStatus`) + Commit / Push / Create PR stacked actions (`git.runStackedAction`)
/// + guarded branch switching (blocks while any thread on the same checkout has an active run).
struct GitActionsMenu: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    let cwd: String
    let threadId: String?
    let projectId: String?
    let initialBranch: String?
    let onMutated: () -> Void

    @State private var vcsStream = ManagedStreamController()
    @State private var branchName: String?
    @State private var isDirty: Bool = false
    @State private var aheadCount: Int = 0
    @State private var behindCount: Int = 0
    @State private var showPopover: Bool = false

    @State private var commitMessage: String = ""
    @State private var useFeatureBranch: Bool = false
    @State private var isRunningAction: Bool = false
    @State private var actionFeedback: String?
    @State private var createdPrUrl: String?

    @State private var refs: [GitRefItem] = []
    @State private var pendingSwitchRef: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var displayBranch: String { branchName ?? initialBranch ?? "Git" }
    private var isDefaultBranch: Bool {
        let lower = displayBranch.lowercased()
        return lower == "main" || lower == "master"
    }
    private var isLive: Bool {
        if case .live = store.connectionState { return true }
        return false
    }
    private var streamKey: String {
        "\(store.connectionGeneration.uuidString):\(cwd)"
    }

    /// Blocks branch switching while any thread targeting the same checkout has a live run.
    private var hasRunningThreadOnCheckout: Bool {
        let normTarget = TerminalSessionController.normalizePath(cwd) ?? cwd
        return store.sidebar.threads.contains { t in
            guard t.isLiveRun else { return false }
            if let wt = TerminalSessionController.normalizePath(t.worktreePath) {
                return wt == normTarget
            }
            if let proj = store.sidebar.projects.first(where: { $0.id == t.projectId }),
               let root = TerminalSessionController.normalizePath(proj.workspaceRoot) {
                return root == normTarget
            }
            return false
        }
    }

    var body: some View {
        Button {
            showPopover.toggle()
            if showPopover { loadRefs() }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10))
                    .foregroundStyle(isDirty ? theme.accent : Color.secondary)
                Text(displayBranch)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                if isDirty {
                    Circle()
                        .fill(theme.accent)
                        .frame(width: 5, height: 5)
                }
                if aheadCount > 0 {
                    Text("↑\(aheadCount)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.green)
                }
                if behindCount > 0 {
                    Text("↓\(behindCount)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.orange)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(theme.bgSubtle, in: Capsule())
            .overlay(Capsule().strokeBorder(theme.borderSubtle, lineWidth: 0.7))
        }
        .buttonStyle(.plain)
        .popover(isPresented: $showPopover, arrowEdge: .bottom) {
            popoverContent
        }
        .onAppear { startVcsStream() }
        .onDisappear { vcsStream.stop() }
        .onChange(of: streamKey) { _, _ in startVcsStream() }
        .onChange(of: isLive) { _, live in
            vcsStream.handleConnectionStateChanged(isLive: live)
        }
        .alert("Switch branch to \"\(pendingSwitchRef ?? "")\"?", isPresented: Binding(
            get: { pendingSwitchRef != nil },
            set: { if !$0 { pendingSwitchRef = nil } }
        )) {
            Button("Cancel", role: .cancel) { pendingSwitchRef = nil }
            Button("Switch Branch") {
                guard let target = pendingSwitchRef else { return }
                pendingSwitchRef = nil
                performSwitchBranch(target)
            }
        } message: {
            Text(isDirty ? "This checkout has uncommitted changes. Switching branches may fail or carry them over." : "Checkout branch \(pendingSwitchRef ?? "") in \(cwd).")
        }
    }

    private var popoverContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label(displayBranch, systemImage: "arrow.triangle.branch")
                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                Spacer()
                if isDirty {
                    Text("Dirty")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(theme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.accent.opacity(0.14), in: Capsule())
                }
            }

            if isDefaultBranch {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                    Toggle("Create feature branch (avoid committing to \(displayBranch))", isOn: $useFeatureBranch)
                        .font(.caption)
                }
                .padding(8)
                .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 7))
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Commit & PR Actions")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                TextField("Commit message (optional, auto-generated if empty)", text: $commitMessage)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12))

                HStack(spacing: 6) {
                    Button("Commit") { runStackedAction("commit") }
                        .controlSize(.small)
                        .disabled(isRunningAction)
                    Button("Commit & Push") { runStackedAction("commit_push") }
                        .controlSize(.small)
                        .disabled(isRunningAction)
                    Button("Commit, Push & PR") { runStackedAction("commit_push_pr") }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(isRunningAction)
                }
            }

            if isRunningAction {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("Running Git action…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if let feedback = actionFeedback {
                HStack(spacing: 6) {
                    Text(feedback)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                    Spacer()
                    if let urlStr = createdPrUrl, let url = URL(string: urlStr) {
                        Button("Open PR") { NSWorkspace.shared.open(url) }
                            .controlSize(.mini)
                    }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Switch Branch")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Pull") { runPull() }
                        .controlSize(.mini)
                        .disabled(isRunningAction || hasRunningThreadOnCheckout)
                }
                if hasRunningThreadOnCheckout {
                    Label("Branch switching is blocked while an active run is using this checkout.", systemImage: "lock.fill")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                } else {
                    let localRefs = refs.filter { !$0.isRemote }
                    ScrollView {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(localRefs.prefix(20)) { ref in
                                Button {
                                    if !ref.current {
                                        pendingSwitchRef = ref.name
                                    }
                                } label: {
                                    HStack {
                                        Image(systemName: ref.current ? "checkmark" : "arrow.triangle.branch")
                                            .font(.system(size: 10))
                                            .foregroundStyle(ref.current ? theme.accent : .secondary)
                                            .frame(width: 14)
                                        Text(ref.name)
                                            .font(.system(size: 11.5, design: .monospaced))
                                            .lineLimit(1)
                                        Spacer()
                                    }
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 4)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(ref.current || isRunningAction)
                            }
                        }
                    }
                    .frame(maxHeight: 140)
                }
            }
        }
        .padding(14)
        .frame(width: 360)
    }

    private func startVcsStream() {
        guard let data = try? JSONSerialization.data(withJSONObject: ["cwd": cwd]),
              let payloadJson = String(data: data, encoding: .utf8) else { return }
        vcsStream.start(
            transport: VcsCoreStreamTransport(core: store.core),
            environmentId: store.activeProfile?.environmentId,
            method: "subscribeVcsStatus",
            payloadJson: payloadJson
        ) { raw in
            handleVcsEvent(raw)
        }
    }

    private func handleVcsEvent(_ raw: String) {
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let status = (obj["status"] as? [String: Any]) ?? obj
        if let ref = (status["branch"] as? String) ?? (status["refName"] as? String) {
            branchName = ref
        }
        if let dirty = (status["hasWorkingTreeChanges"] as? Bool) ?? (status["dirty"] as? Bool) {
            isDirty = dirty
        }
        if let ahead = (status["aheadCount"] as? NSNumber)?.intValue {
            aheadCount = ahead
        }
        if let behind = (status["behindCount"] as? NSNumber)?.intValue {
            behindCount = behind
        }
    }

    private func loadRefs() {
        Task {
            refs = await store.fetchGitRefs(cwd: cwd)
        }
    }

    private func runStackedAction(_ action: String) {
        isRunningAction = true
        actionFeedback = nil
        createdPrUrl = nil
        var payload: [String: Any] = [
            "actionId": "git:\(UUID().uuidString.lowercased())",
            "cwd": cwd,
            "action": action,
            "featureBranch": useFeatureBranch,
        ]
        let msg = commitMessage.trimmingCharacters(in: .whitespacesAndNewlines)
        if !msg.isEmpty { payload["commitMessage"] = msg }
        if let threadId { payload["threadId"] = threadId }
        if let projectId { payload["projectId"] = projectId }

        Task {
            do {
                let res = try await store.callRpc("git.runStackedAction", payload: payload)
                if let toast = res["toast"] as? [String: Any], let title = toast["title"] as? String {
                    actionFeedback = title
                    if let cta = toast["cta"] as? [String: Any], let url = cta["url"] as? String {
                        createdPrUrl = url
                    }
                } else {
                    actionFeedback = "Completed \(action)."
                }
                commitMessage = ""
                onMutated()
            } catch {
                actionFeedback = "Failed: \(error.localizedDescription)"
            }
            isRunningAction = false
        }
    }

    private func performSwitchBranch(_ refName: String) {
        isRunningAction = true
        actionFeedback = "Switching to \(refName)…"
        Task {
            do {
                try await store.switchGitRef(cwd: cwd, refName: refName)
                branchName = refName
                actionFeedback = "Switched to \(refName)"
                loadRefs()
                onMutated()
            } catch {
                actionFeedback = "Switch failed: \(error.localizedDescription)"
            }
            isRunningAction = false
        }
    }

    private func runPull() {
        isRunningAction = true
        actionFeedback = "Pulling…"
        Task {
            do {
                try await store.pullGit(cwd: cwd)
                actionFeedback = "Pulled latest changes."
                onMutated()
            } catch {
                actionFeedback = "Pull failed: \(error.localizedDescription)"
            }
            isRunningAction = false
        }
    }
}

private final class VcsCoreStreamTransport: ManagedStreamTransport, @unchecked Sendable {
    private let core: T3ClientCore

    init(core: T3ClientCore) { self.core = core }

    func reserveStreamId() throws -> UInt64 { try core.reserveStreamId() }

    func openStreamWithId(
        streamId: UInt64,
        environmentId: String,
        method: String,
        payloadJson: String,
        onEvent: @escaping @Sendable (String) -> Void,
        onClosed: @escaping @Sendable (String?) -> Void
    ) throws {
        try core.openStreamWithIdJson(
            streamId: streamId,
            environmentId: environmentId,
            method: method,
            payloadJson: payloadJson,
            callback: Bridge(onEvent: onEvent, onClosed: onClosed)
        )
    }

    func closeStream(streamId: UInt64) { core.closeStream(streamId: streamId) }

    private final class Bridge: StreamEventCallback, @unchecked Sendable {
        let onEvent: @Sendable (String) -> Void
        let onClosedCallback: @Sendable (String?) -> Void
        init(onEvent: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String?) -> Void) {
            self.onEvent = onEvent
            self.onClosedCallback = onClosed
        }
        func onEventJson(eventJson: String) { onEvent(eventJson) }
        func onClosed(reason: String?) { onClosedCallback(reason) }
    }
}
