import SwiftUI

struct UsageDashboardView: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    enum WindowOption: Int, CaseIterable, Identifiable {
        case today = 1
        case week = 7
        case twoWeeks = 14
        case month = 30

        var id: Int { rawValue }
        var label: String {
            switch self {
            case .today: return "Today"
            case .week: return "7 Days"
            case .twoWeeks: return "14 Days"
            case .month: return "30 Days"
            }
        }
    }

    struct ModelRow: Identifiable {
        var id: String { "\(provider)::\(model)" }
        let provider: String
        let model: String
        let inputTokens: Int64
        let outputTokens: Int64
        let cacheReadTokens: Int64
        let costUsd: Double
        let cacheSavingsUsd: Double
        let sessions: Int
        var totalTokens: Int64 { inputTokens + outputTokens + cacheReadTokens }
    }

    struct DayPoint: Identifiable {
        var id: String { day }
        let day: String
        let costUsd: Double
        let tokens: Int64
    }

    @State private var window: WindowOption = .week
    @State private var isLoading = false
    @State private var errorMsg: String?
    @State private var modelRows: [ModelRow] = []
    @State private var dayPoints: [DayPoint] = []
    @State private var totalCost: Double = 0
    @State private var totalSavings: Double = 0
    @State private var totalTokens: Int64 = 0
    @State private var totalSessions: Int = 0
    @State private var loadTask: Task<Void, Never>?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Label("Usage & Quotas", systemImage: "chart.bar.xaxis")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Picker("Window", selection: $window) {
                    ForEach(WindowOption.allCases) { opt in
                        Text(opt.label).tag(opt)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .controlSize(.small)
                .fixedSize()

                Button {
                    loadUsage(awaitRefresh: true)
                    store.refreshUsageLimits(force: true)
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(isLoading && store.isRefreshingQuotaLimits)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(theme.bgHeader)

            Divider().opacity(0.6)

            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let errorMsg {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                            Text(errorMsg).font(.callout)
                            Spacer()
                            Button("Retry") { loadUsage(awaitRefresh: false) }.controlSize(.small)
                        }
                        .padding(12)
                        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                    }

                    // Summary KPI Cards
                    HStack(spacing: 12) {
                        kpiCard(title: "Estimated Cost", value: String(format: "$%.2f", totalCost), icon: "dollarsign.circle", tint: theme.accent)
                        kpiCard(title: "Total Tokens", value: formatTokens(totalTokens), icon: "number.circle", tint: .blue)
                        kpiCard(title: "Cache Savings", value: String(format: "$%.2f", totalSavings), icon: "bolt.circle", tint: .green)
                        kpiCard(title: "Sessions", value: "\(totalSessions)", icon: "bubble.left.and.bubble.right", tint: .purple)
                    }

                    // Live Host Resource Telemetry
                    if let tel = store.hostTelemetry {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Host Monitor")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.secondary)
                            HStack(spacing: 12) {
                                kpiCard(
                                    title: "Host CPU",
                                    value: String(format: "%.1f%%", tel.cpuPercent),
                                    icon: "cpu",
                                    tint: tel.cpuPercent >= 80 ? .red : .cyan
                                )
                                kpiCard(
                                    title: "Memory RSS",
                                    value: formatBytes(tel.rssBytes),
                                    icon: "memorychip",
                                    tint: .indigo
                                )
                                kpiCard(
                                    title: "Processes",
                                    value: "\(tel.processCount)",
                                    icon: "square.stack.3d.up",
                                    tint: .mint
                                )
                                kpiCard(
                                    title: "Active Runs",
                                    value: "\(store.sidebar.hud.activeRunCount)",
                                    icon: "bolt.horizontal.circle",
                                    tint: theme.accent
                                )
                            }
                        }
                    }

                    // Live Provider Quotas
                    if !store.quotaAccounts.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 8) {
                                Text("Provider Quotas")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                if store.isRefreshingQuotaLimits {
                                    ProgressView().controlSize(.mini)
                                }
                                Spacer()
                                Button {
                                    store.refreshUsageLimits(force: true)
                                } label: {
                                    Image(systemName: "arrow.clockwise")
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .disabled(store.isRefreshingQuotaLimits)
                                .help("Refresh provider & CPA quotas")
                            }
                            let singleGroupAccounts = store.quotaAccounts.filter {
                                QuotaWindowFormatter.groupedWindows(for: $0.windows).count <= 1
                            }
                            let multiGroupAccounts = store.quotaAccounts.filter {
                                QuotaWindowFormatter.groupedWindows(for: $0.windows).count > 1
                            }
                            if !singleGroupAccounts.isEmpty {
                                LazyVGrid(
                                    columns: [GridItem(.adaptive(minimum: 270), spacing: 12, alignment: .top)],
                                    spacing: 12
                                ) {
                                    ForEach(Array(singleGroupAccounts.enumerated()), id: \.offset) { _, acct in
                                        QuotaAccountRingsView(account: acct)
                                            .padding(14)
                                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                                            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                                    }
                                }
                            }
                            if !multiGroupAccounts.isEmpty {
                                VStack(spacing: 12) {
                                    ForEach(Array(multiGroupAccounts.enumerated()), id: \.offset) { _, acct in
                                        QuotaAccountRingsView(
                                            account: acct,
                                            layoutMultiGroupHorizontally: true
                                        )
                                        .padding(14)
                                        .frame(maxWidth: .infinity, alignment: .topLeading)
                                        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                                    }
                                }
                            }
                        }
                    }

                    // Daily Trend Bars
                    if !dayPoints.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Daily Spend")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.secondary)
                            let maxCost = max(dayPoints.map(\.costUsd).max() ?? 0.01, 0.01)
                            VStack(spacing: 6) {
                                ForEach(dayPoints) { point in
                                    HStack(spacing: 10) {
                                        Text(point.day)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(.secondary)
                                            .frame(width: 82, alignment: .leading)
                                        GeometryReader { geo in
                                            let frac = min(max(point.costUsd / maxCost, 0.02), 1.0)
                                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                                .fill(theme.accent.opacity(0.85))
                                                .frame(width: max(geo.size.width * frac, 4), height: 14)
                                                .frame(maxHeight: .infinity, alignment: .center)
                                        }
                                        .frame(height: 18)
                                        Text(String(format: "$%.2f", point.costUsd))
                                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                                            .frame(width: 64, alignment: .trailing)
                                        Text(formatTokens(point.tokens))
                                            .font(.system(size: 10.5, design: .monospaced))
                                            .foregroundStyle(.tertiary)
                                            .frame(width: 58, alignment: .trailing)
                                    }
                                }
                            }
                            .padding(12)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }

                    // Model Breakdown
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("By Model")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.secondary)
                            Spacer()
                            if isLoading {
                                ProgressView().controlSize(.small)
                            }
                        }
                        if modelRows.isEmpty && !isLoading {
                            ContentUnavailableView("No Usage Data", systemImage: "chart.bar", description: Text("No usage records found in this window."))
                                .frame(maxWidth: .infinity, minHeight: 140)
                        } else {
                            VStack(spacing: 0) {
                                ForEach(modelRows) { row in
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(row.model)
                                                .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                                            Text(row.provider)
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
                                        }
                                        Spacer()
                                        Text("\(row.sessions) sess")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                        Text(formatTokens(row.totalTokens))
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                            .frame(width: 72, alignment: .trailing)
                                        Text(String(format: "$%.2f", row.costUsd))
                                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                            .frame(width: 68, alignment: .trailing)
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 9)
                                    Divider().opacity(0.4)
                                }
                            }
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }
                }
                .padding(20)
                .frame(maxWidth: 960, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
        .background(theme.bgApp)
        .onAppear {
            loadUsage(awaitRefresh: false)
            store.refreshUsageLimits(force: false)
        }
        .onDisappear {
            loadTask?.cancel()
            loadTask = nil
        }
        .onChange(of: window) { _, _ in loadUsage(awaitRefresh: false) }
        .onChange(of: store.connectionGeneration) { _, _ in
            loadUsage(awaitRefresh: false)
            store.refreshUsageLimits(force: false)
        }
    }

    private func kpiCard(title: String, value: String, icon: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: icon).foregroundStyle(tint).font(.system(size: 12))
                Text(title).font(.caption).foregroundStyle(.secondary)
            }
            Text(value)
                .font(.system(size: 20, weight: .bold, design: .monospaced))
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
    }

    private func loadUsage(awaitRefresh: Bool) {
        loadTask?.cancel()
        isLoading = true
        errorMsg = nil
        let envId = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        let shouldAwaitRefresh = awaitRefresh || modelRows.isEmpty
        let tzObj = SystemTimeFormatter.activeTimeZone
        var cal = Calendar.autoupdatingCurrent
        cal.timeZone = tzObj
        let today = Date()
        let sinceDate = cal.date(byAdding: .day, value: -(window.rawValue - 1), to: today) ?? today
        let fmt = DateFormatter()
        fmt.timeZone = tzObj
        fmt.dateFormat = "yyyy-MM-dd"
        let sinceDay = fmt.string(from: sinceDate)
        let untilDay = fmt.string(from: today)
        let tz = tzObj.identifier

        loadTask = Task {
            do {
                let res = try await store.callRpc(
                    "server.getUsageSummary",
                    payload: [
                        "sinceDay": sinceDay,
                        "untilDay": untilDay,
                        "timeZone": tz,
                        "awaitRefresh": shouldAwaitRefresh,
                        "provisional": false,
                    ],
                    environmentId: envId,
                    on: gen
                )
                guard !Task.isCancelled,
                      store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == envId else { return }
                let buckets = res["buckets"] as? [[String: Any]] ?? []
                var byModel: [String: (provider: String, model: String, inp: Int64, out: Int64, cache: Int64, cost: Double, save: Double, sess: Int)] = [:]
                var byDay: [String: (cost: Double, tokens: Int64)] = [:]
                var sumCost = 0.0
                var sumSavings = 0.0
                var sumTokens: Int64 = 0
                var sumSessions = 0

                for b in buckets {
                    let day = (b["day"] as? String) ?? ""
                    let provider = (b["provider"] as? String) ?? "unknown"
                    let model = (b["model"] as? String) ?? "unknown"
                    let cost = (b["costUsd"] as? NSNumber)?.doubleValue ?? 0
                    let savings = (b["cacheSavingsUsd"] as? NSNumber)?.doubleValue ?? 0
                    let sess = (b["sessions"] as? NSNumber)?.intValue ?? 0
                    let totals = b["totals"] as? [String: Any] ?? [:]
                    let uncached = (totals["uncachedInputTokens"] as? NSNumber)?.int64Value ?? 0
                    let cached = (totals["cachedInputTokens"] as? NSNumber)?.int64Value ?? 0
                    let cacheCreate = (totals["cacheCreationTokens"] as? NSNumber)?.int64Value ?? 0
                    let out = (totals["outputTokens"] as? NSNumber)?.int64Value ?? 0
                    let inp = uncached + cacheCreate
                    let toks = uncached + cached + cacheCreate + out

                    sumCost += cost
                    sumSavings += savings
                    sumTokens += toks
                    sumSessions += sess

                    let key = "\(provider)::\(model)"
                    var cur = byModel[key] ?? (provider, model, 0, 0, 0, 0, 0, 0)
                    cur.inp += inp; cur.out += out; cur.cache += cached
                    cur.cost += cost; cur.save += savings; cur.sess += sess
                    byModel[key] = cur

                    if !day.isEmpty {
                        var d = byDay[day] ?? (0, 0)
                        d.cost += cost; d.tokens += toks
                        byDay[day] = d
                    }
                }

                // Prefer deduplicated session counts from `sources` when present.
                if let sources = res["sources"] as? [[String: Any]], !sources.isEmpty {
                    let srcSessions = sources.reduce(0) { acc, s in
                        let distinct = (s["distinctSessions"] as? NSNumber)?.intValue
                            ?? (s["sessions"] as? NSNumber)?.intValue
                            ?? 0
                        return acc + distinct
                    }
                    if srcSessions > 0 { sumSessions = srcSessions }
                }

                totalCost = sumCost
                totalSavings = sumSavings
                totalTokens = sumTokens
                totalSessions = sumSessions
                modelRows = byModel.values.map {
                    ModelRow(provider: $0.provider, model: $0.model, inputTokens: $0.inp, outputTokens: $0.out, cacheReadTokens: $0.cache, costUsd: $0.cost, cacheSavingsUsd: $0.save, sessions: $0.sess)
                }.sorted { $0.costUsd > $1.costUsd }
                dayPoints = byDay.map { DayPoint(day: $0.key, costUsd: $0.value.cost, tokens: $0.value.tokens) }
                    .sorted { $0.day < $1.day }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled,
                      store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == envId else { return }
                errorMsg = ClientStore.friendlyError(error)
            }
            if !Task.isCancelled,
               store.connectionGeneration == gen,
               store.activeProfile?.environmentId == envId {
                isLoading = false
            }
        }
    }

    private func formatTokens(_ count: Int64) -> String {
        if count >= 1_000_000 { return String(format: "%.1fM", Double(count) / 1_000_000) }
        if count >= 1_000 { return String(format: "%.1fK", Double(count) / 1_000) }
        return "\(count)"
    }

    private func formatBytes(_ bytes: UInt64) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .memory)
    }
}
