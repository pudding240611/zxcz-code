import AppKit
import SwiftUI

struct PullRequestsView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    struct PRItem: Identifiable, Hashable {
        let id: String
        let projectId: String
        let host: String
        let number: Int
        let title: String
        let url: String
        let state: String
        let isDraft: Bool
        let headBranch: String
        let baseBranch: String
        let author: String?
        let additions: Int
        let deletions: Int
        let checksState: String?
        let repoLabel: String
    }

    struct PRCheckItem: Identifiable {
        var id: String { "\(name)::\(status)" }
        let name: String
        let status: String
        let conclusion: String?
    }

    @State private var stateFilter: String = "open"
    @State private var searchQuery: String = ""
    @State private var items: [PRItem] = []
    @State private var selectedId: String? = nil
    @State private var isLoading = false
    @State private var errorMsg: String?

    @State private var detailBody: String? = nil
    @State private var detailChecks: [PRCheckItem] = []
    @State private var isLoadingDetail = false
    @State private var actionNotice: String? = nil
    @State private var isRunningAction = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var selectedPR: PRItem? { items.first(where: { $0.id == selectedId }) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("Pull Requests", systemImage: "arrow.triangle.pull")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                TextField("Filter PRs…", text: $searchQuery)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 200)
                    .onSubmit { loadPRs() }

                Picker("State", selection: $stateFilter) {
                    Text("Open").tag("open")
                    Text("Merged").tag("merged")
                    Text("Closed").tag("closed")
                    Text("All").tag("all")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .controlSize(.small)
                .fixedSize()

                Button { loadPRs() } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(isLoading)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(theme.bgHeader)

            Divider().opacity(0.6)

            if isLoading && items.isEmpty {
                ProgressView("Loading pull requests…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg, items.isEmpty {
                ContentUnavailableView {
                    Label("Pull Requests Unavailable", systemImage: "arrow.triangle.pull")
                } description: {
                    Text(errorMsg)
                } actions: {
                    Button("Retry") { loadPRs() }.buttonStyle(.bordered)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if items.isEmpty {
                ContentUnavailableView("No Pull Requests", systemImage: "checkmark.circle", description: Text("No \(stateFilter) pull requests found across connected repositories."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HSplitView {
                    List(items, selection: $selectedId) { pr in
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: pr.state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(prColor(pr))
                                .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 5) {
                                    Text("#\(pr.number)")
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                    Text(pr.title)
                                        .font(.system(size: 13, weight: .semibold))
                                        .lineLimit(2)
                                }
                                HStack(spacing: 6) {
                                    if !pr.repoLabel.isEmpty {
                                        Text(pr.repoLabel)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.secondary)
                                    }
                                    if pr.additions > 0 || pr.deletions > 0 {
                                        Text("+\(pr.additions)")
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(.green)
                                        Text("-\(pr.deletions)")
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(.red)
                                    }
                                }
                            }
                        }
                        .padding(.vertical, 4)
                        .tag(pr.id)
                    }
                    .listStyle(.sidebar)
                    .scrollContentBackground(.hidden)
                    .background(theme.bgSidebar)
                    .frame(minWidth: 280, idealWidth: 360, maxWidth: 480)

                    if let pr = selectedPR {
                        prDetailPane(pr)
                    } else {
                        ContentUnavailableView("Select a Pull Request", systemImage: "arrow.triangle.pull", description: Text("Choose a pull request to inspect details, CI checks, or check it out as a thread."))
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
        }
        .background(theme.bgApp)
        .onAppear { loadPRs() }
        .onChange(of: stateFilter) { _, _ in loadPRs() }
        .onChange(of: selectedId) { _, _ in
            if let pr = selectedPR { loadPRDetail(pr) }
        }
    }

    private func prDetailPane(_ pr: PRItem) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text("#\(pr.number)")
                                .font(.system(size: 14, weight: .bold, design: .monospaced))
                                .foregroundStyle(.secondary)
                            Text(pr.title)
                                .font(.system(size: 16, weight: .bold))
                        }
                        HStack(spacing: 8) {
                            Text(pr.state.capitalized)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(prColor(pr))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(prColor(pr).opacity(0.14), in: Capsule())
                            Text("\(pr.headBranch) → \(pr.baseBranch)")
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                            if let author = pr.author {
                                Text("by \(author)")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }
                    Spacer()
                }

                HStack(spacing: 8) {
                    Button {
                        checkoutPRAsThread(pr)
                    } label: {
                        Label("Checkout PR as Thread", systemImage: "arrow.triangle.branch")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(isRunningAction)

                    Button {
                        startReviewThread(for: pr)
                    } label: {
                        Label("Review in New Thread", systemImage: "text.bubble")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isRunningAction)

                    Button {
                        if let url = URL(string: pr.url) { NSWorkspace.shared.open(url) }
                    } label: {
                        Label("Open in Browser", systemImage: "safari")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                if let notice = actionNotice {
                    Text(notice)
                        .font(.caption)
                        .foregroundStyle(theme.accent)
                }

                if !detailChecks.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("CI Checks (\(detailChecks.count))")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        VStack(spacing: 4) {
                            ForEach(detailChecks.prefix(15)) { c in
                                let ok = c.conclusion == "success" || c.status == "success"
                                let fail = c.conclusion == "failure" || c.status == "failure"
                                HStack(spacing: 8) {
                                    Image(systemName: ok ? "checkmark.circle.fill" : (fail ? "xmark.circle.fill" : "clock.fill"))
                                        .font(.caption)
                                        .foregroundStyle(ok ? .green : (fail ? .red : .orange))
                                    Text(c.name)
                                        .font(.system(size: 12, design: .monospaced))
                                        .lineLimit(1)
                                    Spacer()
                                    Text(c.conclusion ?? c.status)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                            }
                        }
                        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                    }
                }

                Divider().opacity(0.5)

                if isLoadingDetail {
                    ProgressView("Loading PR description…")
                } else if let body = detailBody, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(body)
                        .font(.system(size: MacPreferences.shared.proseFontSize))
                        .lineSpacing(4)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Text("No description provided.")
                        .font(.callout)
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func prColor(_ pr: PRItem) -> Color {
        if pr.isDraft { return .secondary }
        switch pr.state {
        case "merged": return .purple
        case "closed": return .red
        default: return .green
        }
    }

    private func loadPRs() {
        isLoading = true
        errorMsg = nil
        var payload: [String: Any] = ["state": stateFilter, "limit": 50]
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty { payload["query"] = q }

        Task {
            do {
                let res = try await store.callRpc("pullRequests.list", payload: payload)
                let rawEntries = (res["entries"] as? [[String: Any]])
                    ?? (res["pullRequests"] as? [[String: Any]])
                    ?? (res["items"] as? [[String: Any]])
                    ?? []
                items = rawEntries.compactMap { entry in
                    let summary = (entry["summary"] as? [String: Any]) ?? entry
                    guard let number = (summary["number"] as? NSNumber)?.intValue,
                          let title = summary["title"] as? String,
                          let url = summary["url"] as? String else { return nil }
                    let repoLabel: String
                    if let repoStr = entry["repository"] as? String, !repoStr.isEmpty {
                        repoLabel = repoStr
                    } else if let repo = entry["repository"] as? [String: Any],
                              let owner = repo["owner"] as? String,
                              let name = repo["name"] as? String {
                        repoLabel = "\(owner)/\(name)"
                    } else {
                        repoLabel = (entry["projectTitle"] as? String) ?? ""
                    }
                    let authorObj = summary["author"] as? [String: Any]
                    let author = (authorObj?["login"] as? String) ?? (authorObj?["name"] as? String)
                    return PRItem(
                        id: "\(url)#\(number)",
                        projectId: (entry["projectId"] as? String) ?? "",
                        host: (entry["host"] as? String) ?? "github.com",
                        number: number,
                        title: title,
                        url: url,
                        state: (summary["state"] as? String) ?? "open",
                        isDraft: (summary["isDraft"] as? Bool) ?? false,
                        headBranch: (summary["headBranch"] as? String) ?? "",
                        baseBranch: (summary["baseBranch"] as? String) ?? "",
                        author: author,
                        additions: (summary["additions"] as? NSNumber)?.intValue ?? 0,
                        deletions: (summary["deletions"] as? NSNumber)?.intValue ?? 0,
                        checksState: summary["checksState"] as? String,
                        repoLabel: repoLabel
                    )
                }
                if selectedId == nil, let first = items.first {
                    selectedId = first.id
                    loadPRDetail(first)
                }
                if items.isEmpty, let errs = res["errors"] as? [[String: Any]], let first = errs.first,
                   let msg = first["message"] as? String {
                    errorMsg = msg
                }
            } catch {
                errorMsg = error.localizedDescription
            }
            isLoading = false
        }
    }

    private func loadPRDetail(_ pr: PRItem) {
        guard !pr.projectId.isEmpty, !pr.repoLabel.isEmpty else { return }
        isLoadingDetail = true
        detailBody = nil
        detailChecks = []
        actionNotice = nil
        let refPayload: [String: Any] = [
            "projectId": pr.projectId,
            "host": pr.host,
            "repository": pr.repoLabel,
            "number": pr.number,
        ]
        Task {
            if let detail = try? await store.callRpc("pullRequests.detail", payload: refPayload) {
                detailBody = (detail["body"] as? String) ?? ((detail["pullRequest"] as? [String: Any])?["body"] as? String)
            }
            if let checksRes = try? await store.callRpc("pullRequests.checks", payload: refPayload),
               let checks = (checksRes["checks"] as? [[String: Any]]) ?? (checksRes["runs"] as? [[String: Any]]) {
                detailChecks = checks.compactMap { c in
                    guard let name = (c["name"] as? String) ?? (c["context"] as? String) else { return nil }
                    return PRCheckItem(
                        name: name,
                        status: (c["status"] as? String) ?? (c["state"] as? String) ?? "pending",
                        conclusion: c["conclusion"] as? String
                    )
                }
            }
            isLoadingDetail = false
        }
    }

    private func checkoutPRAsThread(_ pr: PRItem) {
        guard let project = store.sidebar.projects.first(where: { $0.id == pr.projectId }),
              !project.workspaceRoot.isEmpty,
              let provider = store.providers.first(where: { $0.enabled && !$0.models.isEmpty }),
              let model = provider.models.first else {
            actionNotice = "No enabled provider or workspace root for this PR's project."
            return
        }
        let env = store.activeProfile?.environmentId
        let generation = store.connectionGeneration
        let runtimeMode = store.preferredDefaultRuntimeMode
        isRunningAction = true
        actionNotice = "Checking out PR #\(pr.number) into a worktree…"
        Task {
            do {
                let prep = try await store.callRpc(
                    "git.preparePullRequestThread",
                    payload: [
                        "cwd": project.workspaceRoot,
                        "reference": pr.url,
                        "mode": "worktree",
                    ],
                    environmentId: env,
                    on: generation
                )
                let isOnPrHead = (prep["isOnPullRequestHead"] as? Bool) ?? true
                guard isOnPrHead else {
                    actionNotice = "Checkout aborted: existing worktree has unmerged local commits/changes and is not on PR #\(pr.number) head."
                    isRunningAction = false
                    return
                }
                guard let wtPath = prep["worktreePath"] as? String, !wtPath.isEmpty else {
                    actionNotice = "Checkout failed: server did not return a worktree path for PR #\(pr.number)."
                    isRunningAction = false
                    return
                }
                let branch = (prep["branch"] as? String) ?? pr.headBranch
                let strategy: [String: Any] = ["type": "existing_worktree", "worktreePath": wtPath, "branch": branch]
                let launched = try await store.callRpc(
                    "orchestration.launchThread",
                    payload: [
                        "commandId": "cmd:\(UUID().uuidString.lowercased())",
                        "creationSource": "web",
                        "projectId": pr.projectId,
                        "title": "PR #\(pr.number): \(pr.title)",
                        "generateTitle": false,
                        "modelSelection": [
                            "provider": provider.driver,
                            "instanceId": provider.instanceId,
                            "model": model.slug,
                        ],
                        "runtimeMode": runtimeMode,
                        "interactionMode": "default",
                        "workspaceStrategy": strategy,
                    ],
                    environmentId: env,
                    on: generation
                )
                if let newTid = (launched["threadId"] as? String) ?? ((launched["thread"] as? [String: Any])?["id"] as? String),
                   store.connectionGeneration == generation,
                   store.activeProfile?.environmentId == env {
                    store.showGridMonitor = false
                    store.mainDestination = .chat
                    store.selectThread(newTid)
                }
                actionNotice = "Opened thread for PR #\(pr.number)."
            } catch {
                actionNotice = "Checkout failed: \(error.localizedDescription)"
            }
            isRunningAction = false
        }
    }

    private func startReviewThread(for pr: PRItem) {
        guard let provider = store.providers.first(where: { $0.enabled && !$0.models.isEmpty }),
              let model = provider.models.first,
              !pr.projectId.isEmpty else {
            actionNotice = "No enabled provider or project available."
            return
        }
        let generation = store.connectionGeneration
        let runtimeMode = store.preferredDefaultRuntimeMode
        isRunningAction = true
        Task {
            do {
                try await store.launchNewThread(
                    on: generation,
                    projectId: pr.projectId,
                    title: "Review PR #\(pr.number): \(pr.title)",
                    providerInstanceId: provider.instanceId,
                    driver: provider.driver,
                    model: model.slug,
                    runtimeMode: runtimeMode,
                    interactionMode: "default",
                    initialMessage: "Please review PR #\(pr.number) (\(pr.url)): \(pr.title) [\(pr.headBranch) -> \(pr.baseBranch)]."
                )
                store.showGridMonitor = false
                store.mainDestination = .chat
            } catch {
                actionNotice = "Failed: \(error.localizedDescription)"
            }
            isRunningAction = false
        }
    }
}

struct IssuesView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    struct IssueItem: Identifiable, Hashable {
        let id: String
        let projectId: String
        let host: String
        let key: String
        let displayKey: String
        let title: String
        let url: String
        let state: String
        let scope: String
        let tracker: String
        let author: String?
        let commentCount: Int
        let labels: [String]
    }

    @State private var stateFilter: String = "open"
    @State private var searchQuery: String = ""
    @State private var items: [IssueItem] = []
    @State private var selectedId: String? = nil
    @State private var isLoading = false
    @State private var errorMsg: String?

    @State private var detailBody: String? = nil
    @State private var isLoadingDetail = false
    @State private var actionNotice: String? = nil

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var selectedIssue: IssueItem? { items.first(where: { $0.id == selectedId }) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("Issues", systemImage: "exclamationmark.circle")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                TextField("Filter issues…", text: $searchQuery)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 200)
                    .onSubmit { loadIssues() }

                Picker("State", selection: $stateFilter) {
                    Text("Open").tag("open")
                    Text("Closed").tag("closed")
                    Text("All").tag("all")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .controlSize(.small)
                .fixedSize()

                Button { loadIssues() } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(isLoading)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(theme.bgHeader)

            Divider().opacity(0.6)

            if isLoading && items.isEmpty {
                ProgressView("Loading issues…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg, items.isEmpty {
                ContentUnavailableView {
                    Label("Issues Unavailable", systemImage: "exclamationmark.circle")
                } description: {
                    Text(errorMsg)
                } actions: {
                    Button("Retry") { loadIssues() }.buttonStyle(.bordered)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if items.isEmpty {
                ContentUnavailableView("No Issues", systemImage: "checkmark.circle", description: Text("No \(stateFilter) issues found across connected trackers."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HSplitView {
                    List(items, selection: $selectedId) { issue in
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: issue.state == "open" ? "circle.dotted" : "checkmark.circle.fill")
                                .font(.system(size: 13))
                                .foregroundStyle(issue.state == "open" ? Color.green : Color.purple)
                                .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 5) {
                                    Text(issue.displayKey)
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                    Text(issue.title)
                                        .font(.system(size: 13, weight: .semibold))
                                        .lineLimit(2)
                                }
                                HStack(spacing: 6) {
                                    Text(issue.scope)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.secondary)
                                    ForEach(issue.labels.prefix(2), id: \.self) { label in
                                        Text(label)
                                            .font(.caption2)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(theme.bgSubtle, in: Capsule())
                                    }
                                }
                            }
                        }
                        .padding(.vertical, 4)
                        .tag(issue.id)
                    }
                    .listStyle(.sidebar)
                    .scrollContentBackground(.hidden)
                    .background(theme.bgSidebar)
                    .frame(minWidth: 280, idealWidth: 360, maxWidth: 480)

                    if let issue = selectedIssue {
                        issueDetailPane(issue)
                    } else {
                        ContentUnavailableView("Select an Issue", systemImage: "exclamationmark.circle", description: Text("Choose an issue to view details or start a thread to work on it."))
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
        }
        .background(theme.bgApp)
        .onAppear { loadIssues() }
        .onChange(of: stateFilter) { _, _ in loadIssues() }
        .onChange(of: selectedId) { _, _ in
            if let issue = selectedIssue { loadIssueDetail(issue) }
        }
    }

    private func issueDetailPane(_ issue: IssueItem) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(issue.displayKey)
                            .font(.system(size: 14, weight: .bold, design: .monospaced))
                            .foregroundStyle(.secondary)
                        Text(issue.title)
                            .font(.system(size: 16, weight: .bold))
                    }
                    HStack(spacing: 8) {
                        Text(issue.state.capitalized)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(issue.state == "open" ? .green : .purple)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background((issue.state == "open" ? Color.green : Color.purple).opacity(0.14), in: Capsule())
                        Text(issue.scope)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                        if let author = issue.author {
                            Text("by \(author)")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                        }
                    }
                }

                HStack(spacing: 8) {
                    Button {
                        startThreadFromIssue(issue)
                    } label: {
                        Label("Work on Issue in New Thread", systemImage: "square.and.pencil")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)

                    Button {
                        if let url = URL(string: issue.url) { NSWorkspace.shared.open(url) }
                    } label: {
                        Label("Open in Browser", systemImage: "safari")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                if let notice = actionNotice {
                    Text(notice).font(.caption).foregroundStyle(theme.accent)
                }

                Divider().opacity(0.5)

                if isLoadingDetail {
                    ProgressView("Loading issue description…")
                } else if let body = detailBody, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(body)
                        .font(.system(size: MacPreferences.shared.proseFontSize))
                        .lineSpacing(4)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Text("No description provided.")
                        .font(.callout)
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func loadIssues() {
        isLoading = true
        errorMsg = nil
        var payload: [String: Any] = ["state": stateFilter, "limit": 50]
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty { payload["query"] = q }

        Task {
            do {
                let res = try await store.callRpc("issues.list", payload: payload)
                let rawEntries = (res["entries"] as? [[String: Any]])
                    ?? (res["issues"] as? [[String: Any]])
                    ?? (res["items"] as? [[String: Any]])
                    ?? []
                items = rawEntries.compactMap { entry in
                    let summary = (entry["summary"] as? [String: Any]) ?? entry
                    guard let displayKey = summary["displayKey"] as? String,
                          let title = summary["title"] as? String,
                          let url = summary["url"] as? String else { return nil }
                    let authorObj = summary["author"] as? [String: Any]
                    let author = (authorObj?["login"] as? String) ?? (authorObj?["name"] as? String)
                    let labelObjs = summary["labels"] as? [[String: Any]] ?? []
                    let labels = labelObjs.compactMap { $0["name"] as? String }
                    return IssueItem(
                        id: "\(url)#\(displayKey)",
                        projectId: (entry["projectId"] as? String) ?? "",
                        host: (summary["host"] as? String) ?? "github.com",
                        key: (summary["key"] as? String) ?? displayKey,
                        displayKey: displayKey,
                        title: title,
                        url: url,
                        state: (summary["state"] as? String) ?? "open",
                        scope: (summary["scope"] as? String) ?? (entry["projectTitle"] as? String) ?? "",
                        tracker: (summary["tracker"] as? String) ?? "github",
                        author: author,
                        commentCount: (summary["commentCount"] as? NSNumber)?.intValue ?? 0,
                        labels: labels
                    )
                }
                if selectedId == nil, let first = items.first {
                    selectedId = first.id
                    loadIssueDetail(first)
                }
                if items.isEmpty, let errs = res["errors"] as? [[String: Any]], let first = errs.first,
                   let msg = first["message"] as? String {
                    errorMsg = msg
                }
            } catch {
                errorMsg = error.localizedDescription
            }
            isLoading = false
        }
    }

    private func loadIssueDetail(_ issue: IssueItem) {
        isLoadingDetail = true
        detailBody = nil
        actionNotice = nil
        Task {
            var payload: [String: Any] = [
                "tracker": issue.tracker,
                "host": issue.host,
                "scope": issue.scope,
                "key": issue.key,
            ]
            if !issue.projectId.isEmpty { payload["projectId"] = issue.projectId }
            if let res = try? await store.callRpc("issues.detail", payload: payload) {
                detailBody = (res["body"] as? String) ?? ((res["issue"] as? [String: Any])?["body"] as? String)
            }
            isLoadingDetail = false
        }
    }

    private func startThreadFromIssue(_ issue: IssueItem) {
        guard let provider = store.providers.first(where: { $0.enabled && !$0.models.isEmpty }),
              let model = provider.models.first,
              !issue.projectId.isEmpty else {
            actionNotice = "No enabled provider or project available."
            return
        }
        let bodySnippet = (detailBody ?? "").prefix(2000)
        let prompt = "Work on issue \(issue.displayKey): \(issue.title)\nURL: \(issue.url)\n\n\(bodySnippet)"
        let generation = store.connectionGeneration
        let runtimeMode = store.preferredDefaultRuntimeMode
        Task {
            do {
                try await store.launchNewThread(
                    on: generation,
                    projectId: issue.projectId,
                    title: "\(issue.displayKey) \(issue.title)",
                    providerInstanceId: provider.instanceId,
                    driver: provider.driver,
                    model: model.slug,
                    runtimeMode: runtimeMode,
                    interactionMode: "default",
                    initialMessage: prompt
                )
                store.showGridMonitor = false
                store.mainDestination = .chat
            } catch {
                actionNotice = "Failed: \(error.localizedDescription)"
            }
        }
    }
}
