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
    var compactStatusBar: Bool = false
    let onMutated: () -> Void

    @State private var vcsStream = ManagedStreamController()
    @State private var actionStream = ManagedStreamController()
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
            if let proj = store.projectsById[t.projectId],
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
            HStack(spacing: 4) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10))
                    .foregroundStyle(isDirty ? theme.accentText : theme.textTertiary)
                Text(displayBranch)
                    .font(.system(size: 11, weight: compactStatusBar ? .regular : .medium, design: .monospaced))
                    .foregroundStyle(compactStatusBar ? theme.textSecondary : theme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: compactStatusBar ? 190 : 165, alignment: .leading)
                if isDirty {
                    Circle()
                        .fill(theme.accentText)
                        .frame(width: 5, height: 5)
                }
                if aheadCount > 0 {
                    Text("↑\(aheadCount)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.doneGreen)
                        .fixedSize(horizontal: true, vertical: false)
                        .layoutPriority(1)
                }
                if behindCount > 0 {
                    Text("↓\(behindCount)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.statusWarning)
                        .fixedSize(horizontal: true, vertical: false)
                        .layoutPriority(1)
                }
            }
            .padding(.horizontal, compactStatusBar ? 2 : 8)
            .padding(.vertical, compactStatusBar ? 1 : 3)
            .background(compactStatusBar ? Color.clear : theme.bgSubtle, in: Capsule())
            .overlay(Capsule().strokeBorder(compactStatusBar ? Color.clear : theme.borderSubtle, lineWidth: 0.7))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(displayBranch)
        .popover(isPresented: $showPopover, arrowEdge: compactStatusBar ? .top : .bottom) {
            popoverContent
        }
        .onAppear { startVcsStream() }
        .onDisappear {
            vcsStream.stop()
            actionStream.stop()
        }
        .onChange(of: streamKey) { _, _ in startVcsStream() }
        .onChange(of: isLive) { _, live in
            vcsStream.handleConnectionStateChanged(isLive: live)
            if !live && isRunningAction {
                actionStream.stop()
                isRunningAction = false
                actionFeedback = "Failed: Connection lost during Git action."
            }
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
        let local = (obj["local"] as? [String: Any]) ?? status
        if let ref = (local["refName"] as? String) ?? (local["branch"] as? String) {
            branchName = ref
        }
        if let dirty = (local["hasWorkingTreeChanges"] as? Bool) ?? (local["dirty"] as? Bool) {
            isDirty = dirty
        }
        if let remote = obj["remote"] as? [String: Any] {
            aheadCount = (remote["aheadCount"] as? NSNumber)?.intValue ?? 0
            behindCount = (remote["behindCount"] as? NSNumber)?.intValue ?? 0
        } else if obj["remote"] is NSNull {
            aheadCount = 0
            behindCount = 0
        } else {
            if let ahead = (status["aheadCount"] as? NSNumber)?.intValue {
                aheadCount = ahead
            }
            if let behind = (status["behindCount"] as? NSNumber)?.intValue {
                behindCount = behind
            }
        }
    }

    private func loadRefs() {
        Task {
            refs = await store.fetchGitRefs(cwd: cwd)
        }
    }

    private func runStackedAction(_ action: String) {
        guard let envId = store.activeProfile?.environmentId else {
            actionFeedback = "Failed: Not connected to a server."
            return
        }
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
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let payloadJson = String(data: data, encoding: .utf8) else { return }

        isRunningAction = true
        actionFeedback = "Starting \(action)…"
        createdPrUrl = nil

        actionStream.start(
            transport: VcsCoreStreamTransport(core: store.core),
            environmentId: envId,
            method: "git.runStackedAction",
            payloadJson: payloadJson,
            reconnectOnLive: false,
            onClosed: { reason in
                if isRunningAction {
                    isRunningAction = false
                    if let reason, !reason.isEmpty {
                        actionFeedback = "Failed: \(reason)"
                    }
                }
            }
        ) { raw in
            guard let rawData = raw.data(using: .utf8),
                  let ev = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else { return }
            let kind = ev["kind"] as? String ?? ""
            switch kind {
            case "phase_started":
                if let label = ev["label"] as? String {
                    actionFeedback = label
                }
            case "action_finished":
                let res = (ev["result"] as? [String: Any]) ?? ev
                let toast = res["toast"] as? [String: Any]
                if let title = toast?["title"] as? String, !title.isEmpty {
                    actionFeedback = title
                } else {
                    actionFeedback = "Completed \(action)."
                }
                if let pr = res["pr"] as? [String: Any], let prUrl = pr["url"] as? String, !prUrl.isEmpty {
                    createdPrUrl = prUrl
                } else if let cta = toast?["cta"] as? [String: Any], let ctaUrl = cta["url"] as? String, !ctaUrl.isEmpty {
                    createdPrUrl = ctaUrl
                }
                commitMessage = ""
                isRunningAction = false
                onMutated()
                actionStream.stop()
            case "action_failed":
                let message = (ev["message"] as? String) ?? "Git action failed."
                actionFeedback = "Failed: \(message)"
                isRunningAction = false
                actionStream.stop()
            default:
                break
            }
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
    private let core: ZxczClientCore

    init(core: ZxczClientCore) { self.core = core }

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
