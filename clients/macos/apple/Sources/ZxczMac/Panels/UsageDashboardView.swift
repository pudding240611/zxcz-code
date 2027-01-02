import AppKit
import SwiftUI
import UniformTypeIdentifiers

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
    @State private var rawBuckets: [FfiUsageBucket] = []
    @State private var modelRows: [ModelRow] = []
    @State private var dayPoints: [DayPoint] = []
    @State private var selectedDay: String? = nil
    @State private var expandedModelIds: Set<String> = []
    @State private var exportNotice: String? = nil
    @State private var totalCost: Double = 0
    @State private var totalSavings: Double = 0
    @State private var totalTokens: Int64 = 0
    @State private var totalSessions: Int = 0
    @State private var loadTask: Task<Void, Never>?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var displayedModelRows: [ModelRow] {
        guard let selectedDay else { return modelRows }
        var byModel: [String: (provider: String, model: String, inp: Int64, out: Int64, cache: Int64, cost: Double, save: Double, sess: Int)] = [:]
        for b in rawBuckets where b.day == selectedDay {
            let inp = b.uncachedInputTokens + b.cacheCreationTokens
            let key = "\(b.provider)::\(b.model)"
            var cur = byModel[key] ?? (b.provider, b.model, 0, 0, 0, 0, 0, 0)
            cur.inp += inp
            cur.out += b.outputTokens
            cur.cache += b.cachedInputTokens
            cur.cost += b.costUsd
            cur.save += b.cacheSavingsUsd
            cur.sess += Int(b.sessions)
            byModel[key] = cur
        }
        return byModel.values.map {
            ModelRow(provider: $0.provider, model: $0.model, inputTokens: $0.inp, outputTokens: $0.out, cacheReadTokens: $0.cache, costUsd: $0.cost, cacheSavingsUsd: $0.save, sessions: $0.sess)
        }.sorted { $0.costUsd > $1.costUsd }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: AppSpacing.md) {
                Label("Usage & Quotas", systemImage: "chart.bar.xaxis")
                    .font(AppTypography.windowTitle)
                    .foregroundStyle(theme.textPrimary)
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

                Menu {
                    Button {
                        exportUsage(format: .csv)
                    } label: {
                        Label("Export CSV…", systemImage: "tablecells")
                    }
                    Button {
                        exportUsage(format: .json)
                    } label: {
                        Label("Export JSON…", systemImage: "curlybraces")
                    }
                } label: {
                    Label("Export", systemImage: "square.and.arrow.up")
                }
                .menuStyle(.borderedButton)
                .controlSize(.small)
                .fixedSize()
                .disabled(modelRows.isEmpty && dayPoints.isEmpty)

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
            .frame(height: 44)
            .background(theme.bgHeader)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let errorMsg {
                        HStack(spacing: AppSpacing.sm) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(theme.statusWarning)
                            Text(errorMsg)
                                .font(AppTypography.callout)
                                .foregroundStyle(theme.statusWarningText)
                            Spacer()
                            Button("Retry") { loadUsage(awaitRefresh: false) }.controlSize(.small)
                        }
                        .padding(AppSpacing.md)
                        .background(theme.statusWarning.opacity(0.10), in: RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                                .strokeBorder(theme.statusWarning.opacity(0.24), lineWidth: 0.75)
                        )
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
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(theme.textSecondary)
                                }
                                .buttonStyle(QuietIconButtonStyle(size: 24, cornerRadius: AppRadius.sm))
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

                    // Daily Trend Bars (clickable to drill down by date)
                    if !dayPoints.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 8) {
                                Text("Daily Spend")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                Text("Click a day to drill down")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.tertiary)
                                Spacer()
                                if let selectedDay {
                                    Button {
                                        self.selectedDay = nil
                                    } label: {
                                        HStack(spacing: 4) {
                                            Text("Filtered: \(selectedDay)")
                                            Image(systemName: "xmark.circle.fill")
                                                .font(.system(size: 10))
                                        }
                                        .font(.system(size: 10.5, weight: .medium))
                                        .foregroundStyle(theme.accentText)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2.5)
                                        .background(theme.accentSoft, in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            let maxCost = max(dayPoints.map(\.costUsd).max() ?? 0.01, 0.01)
                            VStack(spacing: 4) {
                                ForEach(dayPoints) { point in
                                    let isSelected = selectedDay == point.day
                                    Button {
                                        selectedDay = isSelected ? nil : point.day
                                    } label: {
                                        HStack(spacing: 10) {
                                            Text(point.day)
                                                .font(.system(size: 11, weight: isSelected ? .semibold : .regular, design: .monospaced))
                                                .foregroundStyle(isSelected ? theme.accentText : .secondary)
                                                .frame(width: 82, alignment: .leading)
                                            GeometryReader { geo in
                                                let frac = min(max(point.costUsd / maxCost, 0.02), 1.0)
                                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                                    .fill(isSelected ? theme.accent : theme.accent.opacity(0.75))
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
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 3)
                                        .background(
                                            isSelected ? theme.accentSoft.opacity(0.65) : Color.clear,
                                            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        )
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(10)
                            .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                        }
                    }

                    // Model Breakdown (clickable rows expand token & cache detail)
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text(selectedDay.map { "By Model (\($0))" } ?? "By Model")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.secondary)
                            Spacer()
                            if let exportNotice {
                                Text(exportNotice)
                                    .font(.caption2)
                                    .foregroundStyle(theme.statusSuccessText)
                            }
                            if isLoading {
                                ProgressView().controlSize(.small)
                            }
                        }
                        let rowsToShow = displayedModelRows
                        if rowsToShow.isEmpty && !isLoading {
                            ContentUnavailableView("No Usage Data", systemImage: "chart.bar", description: Text("No usage records found in this window."))
                                .frame(maxWidth: .infinity, minHeight: 140)
                        } else {
                            VStack(spacing: 0) {
                                ForEach(rowsToShow) { row in
                                    let isExpanded = expandedModelIds.contains(row.id)
                                    let cacheHitPct: Double = {
                                        let denom = row.inputTokens + row.cacheReadTokens
                                        return denom > 0 ? (Double(row.cacheReadTokens) / Double(denom)) * 100.0 : 0
                                    }()
                                    VStack(spacing: 0) {
                                        Button {
                                            if isExpanded {
                                                expandedModelIds.remove(row.id)
                                            } else {
                                                expandedModelIds.insert(row.id)
                                            }
                                        } label: {
                                            HStack(spacing: 10) {
                                                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                                    .font(.system(size: 9.5, weight: .semibold))
                                                    .foregroundStyle(.tertiary)
                                                    .frame(width: 10)
                                                VStack(alignment: .leading, spacing: 2) {
                                                    Text(row.model)
                                                        .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                                                    Text(row.provider)
                                                        .font(AppTypography.micro)
                                                        .foregroundStyle(theme.textSecondary)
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
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)

                                        if isExpanded {
                                            HStack(spacing: 16) {
                                                detailStat(label: "Input", value: formatTokens(row.inputTokens))
                                                detailStat(label: "Output", value: formatTokens(row.outputTokens))
                                                detailStat(label: "Cache Read", value: formatTokens(row.cacheReadTokens))
                                                detailStat(label: "Cache Hit", value: String(format: "%.1f%%", cacheHitPct))
                                                detailStat(label: "Cache Savings", value: String(format: "$%.2f", row.cacheSavingsUsd))
                                                Spacer()
                                            }
                                            .padding(.horizontal, 32)
                                            .padding(.bottom, 9)
                                            .padding(.top, 2)
                                            .background(theme.bgSubtle.opacity(0.45))
                                        }
                                        Divider().opacity(0.4)
                                    }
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
                Text(title).font(AppTypography.caption).foregroundStyle(theme.textSecondary)
            }
            Text(value)
                .font(.system(size: 20, weight: .semibold, design: .monospaced))
                .foregroundStyle(theme.textPrimary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(theme.surface, in: RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.lg, style: .continuous)
                .strokeBorder(theme.subtleBorder, lineWidth: 0.75)
        )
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
                let res = try await store.runTypedCore(environmentId: envId, on: gen) { core, activeEnv in
                    try core.getUsageSummary(
                        environmentId: activeEnv,
                        sinceDay: sinceDay,
                        untilDay: untilDay,
                        timeZone: tz,
                        awaitRefresh: shouldAwaitRefresh,
                        provisional: false
                    )
                }
                guard !Task.isCancelled,
                      store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == envId else { return }
                var byModel: [String: (provider: String, model: String, inp: Int64, out: Int64, cache: Int64, cost: Double, save: Double, sess: Int)] = [:]
                var byDay: [String: (cost: Double, tokens: Int64)] = [:]
                var sumCost = 0.0
                var sumSavings = 0.0
                var sumTokens: Int64 = 0
                var sumSessions = 0

                for b in res.buckets {
                    let inp = b.uncachedInputTokens + b.cacheCreationTokens
                    let toks = b.uncachedInputTokens + b.cachedInputTokens + b.cacheCreationTokens + b.outputTokens
                    let sess = Int(b.sessions)

                    sumCost += b.costUsd
                    sumSavings += b.cacheSavingsUsd
                    sumTokens += toks
                    sumSessions += sess

                    let key = "\(b.provider)::\(b.model)"
                    var cur = byModel[key] ?? (b.provider, b.model, 0, 0, 0, 0, 0, 0)
                    cur.inp += inp; cur.out += b.outputTokens; cur.cache += b.cachedInputTokens
                    cur.cost += b.costUsd; cur.save += b.cacheSavingsUsd; cur.sess += sess
                    byModel[key] = cur

                    if !b.day.isEmpty {
                        var d = byDay[b.day] ?? (0, 0)
                        d.cost += b.costUsd; d.tokens += toks
                        byDay[b.day] = d
                    }
                }

                // Prefer deduplicated session counts from `sources` when present.
                if res.distinctSessions > 0 {
                    sumSessions = Int(res.distinctSessions)
                }

                rawBuckets = res.buckets
                totalCost = sumCost
                totalSavings = sumSavings
                totalTokens = sumTokens
                totalSessions = sumSessions
                selectedDay = nil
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

    private func detailStat(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 1.5) {
            Text(label)
                .font(.system(size: 10))
                .foregroundStyle(.tertiary)
            Text(value)
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundStyle(.secondary)
        }
    }

    private enum ExportFormat {
        case csv, json
    }

    private func exportUsage(format: ExportFormat) {
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        let stamp = ISO8601DateFormatter().string(from: Date()).prefix(10)
        switch format {
        case .csv:
            panel.allowedContentTypes = [.commaSeparatedText]
            panel.nameFieldStringValue = "zxcz-usage-\(window.rawValue)d-\(stamp).csv"
        case .json:
            panel.allowedContentTypes = [.json]
            panel.nameFieldStringValue = "zxcz-usage-\(window.rawValue)d-\(stamp).json"
        }
        guard panel.runModal() == .OK, let url = panel.url else { return }

        do {
            let data: Data
            switch format {
            case .csv:
                var lines = ["day,provider,model,sessions,input_tokens,output_tokens,cache_read_tokens,cost_usd,cache_savings_usd"]
                let source = rawBuckets
                if !source.isEmpty {
                    for b in source {
                        let inp = b.uncachedInputTokens + b.cacheCreationTokens
                        let escProvider = b.provider.replacingOccurrences(of: "\"", with: "\"\"")
                        let escModel = b.model.replacingOccurrences(of: "\"", with: "\"\"")
                        lines.append("\(b.day),\"\(escProvider)\",\"\(escModel)\",\(b.sessions),\(inp),\(b.outputTokens),\(b.cachedInputTokens),\(String(format: "%.6f", b.costUsd)),\(String(format: "%.6f", b.cacheSavingsUsd))")
                    }
                } else {
                    for r in displayedModelRows {
                        let escProvider = r.provider.replacingOccurrences(of: "\"", with: "\"\"")
                        let escModel = r.model.replacingOccurrences(of: "\"", with: "\"\"")
                        lines.append(",\"\(escProvider)\",\"\(escModel)\",\(r.sessions),\(r.inputTokens),\(r.outputTokens),\(r.cacheReadTokens),\(String(format: "%.6f", r.costUsd)),\(String(format: "%.6f", r.cacheSavingsUsd))")
                    }
                }
                data = Data(lines.joined(separator: "\n").utf8)
            case .json:
                let payload: [String: Any] = [
                    "windowDays": window.rawValue,
                    "selectedDay": selectedDay as Any,
                    "totals": [
                        "costUsd": totalCost,
                        "cacheSavingsUsd": totalSavings,
                        "tokens": totalTokens,
                        "sessions": totalSessions,
                    ],
                    "daily": dayPoints.map { ["day": $0.day, "costUsd": $0.costUsd, "tokens": $0.tokens] },
                    "byModel": displayedModelRows.map {
                        [
                            "provider": $0.provider,
                            "model": $0.model,
                            "sessions": $0.sessions,
                            "inputTokens": $0.inputTokens,
                            "outputTokens": $0.outputTokens,
                            "cacheReadTokens": $0.cacheReadTokens,
                            "costUsd": $0.costUsd,
                            "cacheSavingsUsd": $0.cacheSavingsUsd,
                        ]
                    },
                ]
                data = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
            }
            try data.write(to: url, options: .atomic)
            exportNotice = "Exported \(url.lastPathComponent)"
        } catch {
            errorMsg = "Export failed: \(error.localizedDescription)"
        }
    }
}
