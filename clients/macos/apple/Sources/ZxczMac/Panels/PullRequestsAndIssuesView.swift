import AppKit
import SwiftUI

struct PullRequestsView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    struct PRItem: Identifiable {
        let id: String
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

    @State private var stateFilter: String = "open"
    @State private var searchQuery: String = ""
    @State private var items: [PRItem] = []
    @State private var isLoading = false
    @State private var errorMsg: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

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
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(items) { pr in
                            HStack(alignment: .top, spacing: 12) {
                                Image(systemName: pr.state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(prColor(pr))
                                    .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text("#\(pr.number)")
                                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                            .foregroundStyle(.secondary)
                                        Text(pr.title)
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .lineLimit(2)
                                        if pr.isDraft {
                                            Text("Draft")
                                                .font(.caption2.weight(.medium))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(theme.bgSubtle, in: Capsule())
                                        }
                                    }
                                    HStack(spacing: 8) {
                                        if !pr.repoLabel.isEmpty {
                                            Text(pr.repoLabel)
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.secondary)
                                        }
                                        Text("\(pr.headBranch) → \(pr.baseBranch)")
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.tertiary)
                                            .lineLimit(1)
                                        if let author = pr.author {
                                            Text("by \(author)")
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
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
                                Spacer()
                                Button {
                                    if let url = URL(string: pr.url) { NSWorkspace.shared.open(url) }
                                } label: {
                                    Label("Open", systemImage: "safari")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            .padding(12)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: 960)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .background(theme.bgApp)
        .onAppear { loadPRs() }
        .onChange(of: stateFilter) { _, _ in loadPRs() }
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
}

struct IssuesView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    struct IssueItem: Identifiable {
        let id: String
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
    @State private var isLoading = false
    @State private var errorMsg: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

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
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(items) { issue in
                            HStack(alignment: .top, spacing: 12) {
                                Image(systemName: issue.state == "open" ? "circle.dotted" : "checkmark.circle.fill")
                                    .font(.system(size: 13.5))
                                    .foregroundStyle(issue.state == "open" ? Color.green : Color.purple)
                                    .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text(issue.displayKey)
                                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                            .foregroundStyle(.secondary)
                                        Text(issue.title)
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .lineLimit(2)
                                    }
                                    HStack(spacing: 8) {
                                        Text(issue.scope)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                        if let author = issue.author {
                                            Text("by \(author)")
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
                                        }
                                        if issue.commentCount > 0 {
                                            Label("\(issue.commentCount)", systemImage: "bubble.right")
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
                                        }
                                        ForEach(issue.labels.prefix(3), id: \.self) { label in
                                            Text(label)
                                                .font(.caption2)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(theme.bgSubtle, in: Capsule())
                                        }
                                    }
                                }
                                Spacer()
                                Button {
                                    if let url = URL(string: issue.url) { NSWorkspace.shared.open(url) }
                                } label: {
                                    Label("Open", systemImage: "safari")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            .padding(12)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: 960)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .background(theme.bgApp)
        .onAppear { loadIssues() }
        .onChange(of: stateFilter) { _, _ in loadIssues() }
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
                        displayKey: displayKey,
                        title: title,
                        url: url,
                        state: (summary["state"] as? String) ?? "open",
                        scope: (summary["scope"] as? String) ?? (entry["projectTitle"] as? String) ?? "",
                        tracker: (summary["tracker"] as? String) ?? "",
                        author: author,
                        commentCount: (summary["commentCount"] as? NSNumber)?.intValue ?? 0,
                        labels: labels
                    )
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
}
