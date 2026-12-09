import SwiftUI

struct ControlCenterSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        @Bindable var bindable = store
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            HStack {
                Text("Personal Command Center")
                    .font(.title3.bold())
                Spacer()
                Picker("", selection: $bindable.controlCenterTab) {
                    ForEach(ControlCenterTab.allCases) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .frame(width: 320)
                .onChange(of: store.controlCenterTab) { _, tab in
                    guard store.connectionGeneration == generation else { return }
                    if tab == .dispatch { store.refreshProposals() }
                    if tab == .webcodex { store.refreshWebCodex() }
                }

                Spacer()
                Button("Done") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(16)

            Divider()

            Group {
                switch store.controlCenterTab {
                case .quota:
                    QuotaAndHostTabView()
                case .dispatch:
                    DispatchProposalsTabView()
                case .webcodex:
                    WebCodexTabView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(width: 760, height: 540)
    }
}

private struct QuotaAndHostTabView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                GroupBox("Server Host Telemetry") {
                    if let tel = store.hostTelemetry {
                        HStack(spacing: 24) {
                            MetricTile(label: "CPU", value: String(format: "%.1f%%", tel.cpuPercent))
                            MetricTile(label: "Memory RSS", value: formatBytes(tel.rssBytes))
                            MetricTile(label: "Processes", value: "\(tel.processCount)")
                            Spacer()
                            Text(tel.readAt)
                                .font(.caption2.monospaced())
                                .foregroundStyle(.tertiary)
                        }
                        .padding(8)
                    } else {
                        Text("Waiting for live resource telemetry from server...")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .padding(8)
                    }
                }

                GroupBox("CPA & Provider Usage Quotas (\(store.quotaAccounts.count))") {
                    if store.quotaAccounts.isEmpty {
                        Text("No active quota windows reported yet.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .padding(8)
                    } else {
                        VStack(alignment: .leading, spacing: 12) {
                            ForEach(Array(store.quotaAccounts.enumerated()), id: \.offset) { _, acct in
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        Text(acct.sourceLabel)
                                            .font(.callout.weight(.semibold))
                                        Text(acct.driver)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                        if let email = acct.email {
                                            Text(email)
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                        }
                                        if let plan = acct.plan {
                                            Text(plan)
                                                .font(.caption2)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(.quaternary, in: Capsule())
                                        }
                                        Spacer()
                                    }
                                    ForEach(Array(acct.windows.enumerated()), id: \.offset) { _, w in
                                        HStack(spacing: 10) {
                                            Text(w.label)
                                                .font(.caption)
                                                .frame(width: 90, alignment: .leading)
                                            ProgressView(value: min(max(w.usedPercent, 0), 100), total: 100)
                                                .tint(w.usedPercent >= 90 ? .red : (w.usedPercent >= 70 ? .orange : .green))
                                            Text(String(format: "%.0f%%", w.usedPercent))
                                                .font(.caption.monospacedDigit())
                                                .frame(width: 38, alignment: .trailing)
                                        }
                                    }
                                }
                                .padding(8)
                                .background(.quaternary.opacity(0.25), in: RoundedRectangle(cornerRadius: 8))
                            }
                        }
                        .padding(6)
                    }
                }
            }
            .padding(16)
        }
    }

    private func formatBytes(_ bytes: UInt64) -> String {
        let mb = Double(bytes) / (1024.0 * 1024.0)
        if mb >= 1024 {
            return String(format: "%.2f GB", mb / 1024.0)
        }
        return String(format: "%.0f MB", mb)
    }
}

private struct MetricTile: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.title3.monospacedDigit().weight(.semibold))
        }
    }
}

private struct DispatchProposalsTabView: View {
    @Environment(ClientStore.self) private var store
    @State private var dispositionFilter: String = "new"

    var body: some View {
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Picker("Project", selection: Binding(
                    get: { store.proposalsProjectId ?? store.sidebar.projects.first?.id ?? "" },
                    set: { store.refreshProposals(projectId: $0, disposition: dispositionFilter == "all" ? nil : dispositionFilter, on: generation) }
                )) {
                    ForEach(store.sidebar.projects, id: \.id) { p in
                        Text(p.title).tag(p.id)
                    }
                }
                .frame(maxWidth: 240)

                Picker("Status", selection: $dispositionFilter) {
                    Text("New").tag("new")
                    Text("Accepted").tag("accepted")
                    Text("Dismissed").tag("dismissed")
                    Text("All").tag("all")
                }
                .pickerStyle(.segmented)
                .frame(width: 260)
                .onChange(of: dispositionFilter) { _, val in
                    store.refreshProposals(disposition: val == "all" ? nil : val, on: generation)
                }

                Spacer()
                Button("Refresh") {
                    store.refreshProposals(disposition: dispositionFilter == "all" ? nil : dispositionFilter, on: generation)
                }
                .disabled(store.isLoadingProposals)
            }
            .padding(12)

            Divider()

            if store.isLoadingProposals {
                ProgressView("Loading proposals...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.proposals.isEmpty {
                ContentUnavailableView("No Proposals", systemImage: "tray", description: Text("No optimization proposals match the filter."))
            } else {
                List(store.proposals, id: \.id) { p in
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                if let prio = p.priority {
                                    Text("P\(prio)")
                                        .font(.caption2.monospaced().bold())
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(.blue.opacity(0.18), in: Capsule())
                                }
                                Text(p.title)
                                    .font(.callout.weight(.medium))
                            }
                            Text("\(p.disposition) · rev \(p.revision) · \(p.latestSourceKind ?? "unknown")")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if p.disposition != "accepted" {
                            Button("Accept") {
                                store.triageProposal(p, disposition: "accepted", on: generation)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                        if p.disposition != "dismissed" {
                            Button("Dismiss") {
                                store.triageProposal(p, disposition: "dismissed", on: generation)
                            }
                            .controlSize(.small)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
    }
}

private struct WebCodexTabView: View {
    @Environment(ClientStore.self) private var store

    var body: some View {
        let generation = store.connectionGeneration
        VStack(spacing: 0) {
            HStack {
                Text("WebCodex Hub & Mac Runners")
                    .font(.headline)
                Spacer()
                Button("Refresh") { if store.connectionGeneration == generation { store.refreshWebCodex() } }
                    .disabled(store.isLoadingWebCodex)
            }
            .padding(12)

            Divider()

            if store.isLoadingWebCodex {
                ProgressView("Querying WebCodex...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let wc = store.webCodex {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        GroupBox("Hub Status") {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Circle()
                                        .fill(wc.hubState == "running" ? .green : .orange)
                                        .frame(width: 8, height: 8)
                                    Text("State: \(wc.hubState)")
                                        .font(.callout.weight(.semibold))
                                    if let ver = wc.hubVersion {
                                        Text("v\(ver)")
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                    }
                                    if let pid = wc.hubPid {
                                        Text("PID \(pid)")
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                }
                                if let ep = wc.endpoint {
                                    Text("Endpoint: \(ep)")
                                        .font(.caption.monospaced())
                                        .foregroundStyle(.secondary)
                                }
                                if let err = wc.lastError {
                                    Text(err)
                                        .font(.caption)
                                        .foregroundStyle(.red)
                                }
                            }
                            .padding(8)
                        }

                        GroupBox("Connected Runners (\(wc.runners.count))") {
                            if wc.runners.isEmpty {
                                Text("No runners reported.")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                                    .padding(8)
                            } else {
                                VStack(alignment: .leading, spacing: 8) {
                                    ForEach(wc.runners, id: \.runnerId) { r in
                                        HStack {
                                            Circle()
                                                .fill(r.online ? .green : .gray)
                                                .frame(width: 8, height: 8)
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(r.runnerId)
                                                    .font(.callout.monospaced())
                                                Text("\(r.platform ?? "unknown") · \(r.version ?? "") · \(r.projectCount) projects")
                                                    .font(.caption)
                                                    .foregroundStyle(.secondary)
                                            }
                                            Spacer()
                                            Text(r.online ? "Online" : "Offline")
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(r.online ? .green : .secondary)
                                        }
                                        .padding(6)
                                    }
                                }
                            }
                        }
                    }
                    .padding(16)
                }
            } else {
                ContentUnavailableView("WebCodex Unavailable", systemImage: "network.slash")
            }
        }
    }
}
