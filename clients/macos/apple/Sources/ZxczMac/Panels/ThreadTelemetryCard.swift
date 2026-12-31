import SwiftUI

struct TurnStepsMetrics: Equatable {
    let latestTurnSteps: Int
    let totalSteps: Int
    let turnCount: Int
    let latestCommands: Int
    let latestEdits: Int
    let latestReads: Int

    static let empty = TurnStepsMetrics(
        latestTurnSteps: 0,
        totalSteps: 0,
        turnCount: 0,
        latestCommands: 0,
        latestEdits: 0,
        latestReads: 0
    )

    static func compute(from rows: [ObservableTranscriptRow<FfiTranscriptRow>]) -> TurnStepsMetrics {
        guard !rows.isEmpty else { return .empty }
        var total = 0
        var turns = 0
        var lastUserIdx = -1
        for (idx, model) in rows.enumerated() {
            let t = model.row.itemType
            if t == "user_message" {
                turns += 1
                lastUserIdx = idx
            } else if isStepItemType(t) {
                total += 1
            }
        }
        var latestSteps = 0
        var cmds = 0
        var edits = 0
        var reads = 0
        let startIdx = max(0, lastUserIdx + 1)
        if startIdx < rows.count {
            for idx in startIdx..<rows.count {
                let row = rows[idx].row
                guard isStepItemType(row.itemType) else { continue }
                latestSteps += 1
                let lower = (row.title ?? "").lowercased()
                if row.itemType == "command_execution" || lower.hasPrefix("ran ") {
                    cmds += 1
                } else if row.itemType == "file_change" || lower.hasPrefix("edited ") || lower.hasPrefix("changed ") {
                    edits += 1
                } else if lower.hasPrefix("read ") || lower.hasPrefix("viewed ") {
                    reads += 1
                }
            }
        }
        return TurnStepsMetrics(
            latestTurnSteps: latestSteps,
            totalSteps: total,
            turnCount: max(turns, latestSteps > 0 ? 1 : 0),
            latestCommands: cmds,
            latestEdits: edits,
            latestReads: reads
        )
    }

    private static func isStepItemType(_ t: String) -> Bool {
        switch t {
        case "user_message", "assistant_message", "proposed_plan", "checkpoint", "system_notice", "error", "notification":
            return false
        default:
            return true
        }
    }
}

extension FfiSubagentSummary {
    var isRunning: Bool {
        let st = status.lowercased()
        return st == "running" || st == "pending" || st == "waiting" || st == "starting" || st == "queued"
    }

    var isFailed: Bool {
        status.lowercased() == "failed"
    }
}

extension FfiTurnTelemetry {
    var hasData: Bool {
        runningCount > 0
            || tps != nil
            || ttftSeconds != nil
            || cacheHitPercent != nil
            || turnCostUsd != nil
            || contextUsedTokens != nil
    }

    var formattedCost: String {
        guard let amount = turnCostUsd, amount.isFinite else { return "-" }
        let cur = turnCostCurrency?.uppercased()
        let prefix = (cur == nil || cur == "USD") ? "$" : "\(cur!) "
        if amount == 0 { return "\(prefix)0.00" }
        if amount < 0.01 { return String(format: "%@%.4f", prefix, amount) }
        if amount < 1.0 { return String(format: "%@%.3f", prefix, amount) }
        return String(format: "%@%.2f", prefix, amount)
    }

    static func formatCompactTokens(_ value: UInt64?) -> String {
        guard let value else { return "0" }
        let n = Double(value)
        if n < 1_000 { return "\(value)" }
        if n < 10_000 {
            let s = String(format: "%.1f", n / 1_000.0)
            return (s.hasSuffix(".0") ? String(s.dropLast(2)) : s) + "k"
        }
        if n < 999_500 {
            return "\(Int((n / 1_000.0).rounded()))k"
        }
        let s = String(format: "%.1f", n / 1_000_000.0)
        return (s.hasSuffix(".0") ? String(s.dropLast(2)) : s) + "m"
    }
}

@MainActor
private enum SubagentTimeHelper {
    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoStandard: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parse(_ iso: String?) -> Date? {
        guard let iso, !iso.isEmpty else { return nil }
        return isoFractional.date(from: iso) ?? isoStandard.date(from: iso)
    }

    static func elapsedLabel(from startIso: String?, to endDate: Date) -> String? {
        guard let start = parse(startIso) else { return nil }
        let secs = max(0, Int(endDate.timeIntervalSince(start)))
        if secs < 60 { return "\(secs)s" }
        let mins = secs / 60
        if mins < 60 { return "\(mins)m" }
        let hrs = mins / 60
        let remMins = mins % 60
        return remMins > 0 ? "\(hrs)h \(remMins)m" : "\(hrs)h"
    }

    static func providerVisual(driver: String, title: String) -> (symbol: String, color: Color) {
        let d = driver.lowercased()
        let t = title.lowercased()
        if d.contains("claude") || t.hasPrefix("claude") {
            return ("asterisk", Color(red: 0.93, green: 0.49, blue: 0.33))
        }
        if d.contains("codex") || d.contains("openai") || t.hasPrefix("codex") {
            return ("hurricane", Color.primary.opacity(0.9))
        }
        if d.contains("antigravity") || d.contains("gemini") || t.hasPrefix("gemini") {
            return ("sparkles", Color(red: 0.56, green: 0.66, blue: 0.99))
        }
        return ("cpu", Color.secondary)
    }
}

/// Web-parity Lineage panel: `Lineage · N running`, active subagent rows with provider icon,
/// pulsing status dot & live elapsed time, plus collapsible `Previous agents N >`.
struct LineageSubagentsPanel: View {
    let subagents: [FfiSubagentSummary]
    var onOpenChildThread: (String) -> Void
    var onOpenFamilySheet: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var showPreviousAgents = false

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var runningAgents: [FfiSubagentSummary] { subagents.filter(\.isRunning) }
    private var previousAgents: [FfiSubagentSummary] { subagents.filter { !$0.isRunning } }
    private var failedPreviousCount: Int { previousAgents.filter(\.isFailed).count }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(runningAgents.isEmpty ? "Lineage" : "Lineage · \(runningAgents.count) running")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                Spacer(minLength: 4)
                if let onOpenFamilySheet {
                    Button(action: onOpenFamilySheet) {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 18)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Open full Thread Family")
                }
            }
            .padding(.horizontal, 2)

            if !runningAgents.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(runningAgents, id: \.id) { agent in
                        subagentRow(agent, isRunning: true)
                    }
                }
            }

            if !previousAgents.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Button {
                        withAnimation(.easeInOut(duration: 0.14)) {
                            showPreviousAgents.toggle()
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "cpu")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .frame(width: 18)
                            Text("Previous agents")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.secondary)
                            Spacer(minLength: 4)
                            if failedPreviousCount > 0 {
                                Text("\(failedPreviousCount) failed")
                                    .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                                    .foregroundStyle(.red)
                            }
                            Text("\(previousAgents.count)")
                                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                                .foregroundStyle(.tertiary)
                            Image(systemName: showPreviousAgents ? "chevron.down" : "chevron.right")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if showPreviousAgents {
                        ScrollView(.vertical) {
                            VStack(alignment: .leading, spacing: 3) {
                                ForEach(previousAgents.reversed(), id: \.id) { agent in
                                    subagentRow(agent, isRunning: false)
                                }
                            }
                            .padding(.trailing, 4)
                        }
                        .frame(maxHeight: 160)
                        .borderlessOverlayScrollbars()
                    }
                }
            }
        }
    }

    private func subagentRow(_ agent: FfiSubagentSummary, isRunning: Bool) -> some View {
        let vis = SubagentTimeHelper.providerVisual(driver: agent.driver, title: agent.title)
        let dotColor: Color = isRunning
            ? Color(hex: 0x3B82F6)
            : (agent.isFailed ? .red : Color(red: 0.24, green: 0.78, blue: 0.50))

        return Button {
            if let childId = agent.childThreadId {
                onOpenChildThread(childId)
            } else {
                onOpenFamilySheet?()
            }
        } label: {
            HStack(spacing: 8) {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: vis.symbol)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(vis.color)
                        .frame(width: 20, height: 20)
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                        .overlay(Circle().strokeBorder(theme.bgApp, lineWidth: 1))
                        .offset(x: 1, y: -1)
                }

                VStack(alignment: .leading, spacing: 1.5) {
                    Text(agent.title)
                        .font(.system(size: 12.5, weight: isRunning ? .semibold : .medium))
                        .foregroundStyle(isRunning ? .primary : .secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if isRunning, let progress = agent.progress, !progress.isEmpty {
                        Text(progress)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }

                Spacer(minLength: 6)

                if isRunning, let startIso = agent.startedAt, !startIso.isEmpty {
                    TimelineView(.periodic(from: .now, by: 5)) { ctx in
                        if let elapsed = SubagentTimeHelper.elapsedLabel(from: startIso, to: ctx.date) {
                            Text(elapsed)
                                .font(.system(size: 11).monospacedDigit())
                                .foregroundStyle(theme.textSecondary)
                        }
                    }
                } else if agent.isFailed {
                    Text("Failed")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(theme.statusDangerText)
                } else if let end = SubagentTimeHelper.parse(agent.completedAt),
                          let elapsed = SubagentTimeHelper.elapsedLabel(from: agent.startedAt, to: end)
                {
                    Text(elapsed)
                        .font(.system(size: 10.5).monospacedDigit())
                        .foregroundStyle(theme.textTertiary)
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isRunning ? theme.bgSurface.opacity(0.8) : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(agent.childThreadId != nil ? "Open subagent in right pane" : agent.title)
    }
}

/// Compact live strip anchored above the composer whenever >= 1 subagent is actively running,
/// so running subagents (`Codex re-review PR #309 ... 4m`) are immediately visible like Web.
struct LiveSubagentStripView: View {
    let subagents: [FfiSubagentSummary]
    var onOpenChildThread: (String) -> Void
    var onOpenFamilySheet: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var runningAgents: [FfiSubagentSummary] { subagents.filter(\.isRunning) }
    private var previousCount: Int { subagents.filter { !$0.isRunning }.count }

    var body: some View {
        if !runningAgents.isEmpty {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(theme.statusInfo)
                        .frame(width: 6, height: 6)
                    Text("Lineage · \(runningAgents.count) running")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                        .monospacedDigit()
                    Spacer(minLength: 6)
                    if previousCount > 0 {
                        Button(action: onOpenFamilySheet) {
                            HStack(spacing: 4) {
                                Image(systemName: "cpu")
                                    .font(.system(size: 10))
                                Text("Previous agents \(previousCount)")
                                    .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 8.5, weight: .semibold))
                            }
                            .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                    }
                }

                ForEach(runningAgents.prefix(3), id: \.id) { agent in
                    let vis = SubagentTimeHelper.providerVisual(driver: agent.driver, title: agent.title)
                    Button {
                        if let childId = agent.childThreadId {
                            onOpenChildThread(childId)
                        } else {
                            onOpenFamilySheet()
                        }
                    } label: {
                        HStack(spacing: 8) {
                            ZStack(alignment: .topTrailing) {
                                Image(systemName: vis.symbol)
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(vis.color)
                                    .frame(width: 18, height: 18)
                                Circle()
                                    .fill(theme.statusInfo)
                                    .frame(width: 5.5, height: 5.5)
                                    .offset(x: 1, y: -1)
                            }
                            Text(agent.title)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(theme.textPrimary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            if let progress = agent.progress, !progress.isEmpty {
                                Text(progress)
                                    .font(.system(size: 11))
                                    .foregroundStyle(theme.textSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                            Spacer(minLength: 6)
                            if let startIso = agent.startedAt, !startIso.isEmpty {
                                TimelineView(.periodic(from: .now, by: 5)) { ctx in
                                    if let elapsed = SubagentTimeHelper.elapsedLabel(from: startIso, to: ctx.date) {
                                        Text(elapsed)
                                            .font(.system(size: 11).monospacedDigit())
                                            .foregroundStyle(theme.textSecondary)
                                    }
                                }
                            }
                            Image(systemName: "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(theme.bgSurface.opacity(0.85), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
            )
        }
    }
}

/// Web-parity Thread Telemetry & Lineage Card:
/// - Optional Lineage section (`Lineage · N running` + `Previous agents N >`)
/// - Top row: `N running` + `measuredModel`
/// - 2×2 metric tiles: Live speed (`tok/s`), First token (`s`), Cache hit (`%`), Turn cost (`$`)
/// - Per-turn Steps card (`19 steps` + `cmds / edits / reads` breakdown + thread total)
/// - Bottom full-width Context window card with 6-segment color bar (`48.8% (512k / 1m)`)
struct ThreadTelemetryCard: View {
    let telemetry: FfiTurnTelemetry
    var steps: TurnStepsMetrics = .empty
    var subagents: [FfiSubagentSummary] = []
    var compact: Bool = false
    var isSubscriptionAccount: Bool = false
    var onCompactContext: (() -> Void)? = nil
    var onOpenChildThread: ((String) -> Void)? = nil
    var onOpenFamilySheet: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var showCompactConfirm: Bool = false
    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 7 : 9) {
            if !subagents.isEmpty {
                LineageSubagentsPanel(
                    subagents: subagents,
                    onOpenChildThread: { cid in onOpenChildThread?(cid) },
                    onOpenFamilySheet: onOpenFamilySheet
                )
                Divider().opacity(0.4)
            }

            // Status + model header
            HStack(spacing: 6) {
                Circle()
                    .fill(telemetry.runningCount > 0 ? theme.doneGreen : Color.secondary.opacity(0.65))
                    .frame(width: 7, height: 7)
                Text("\(telemetry.runningCount) running")
                    .font(.system(size: compact ? 11 : 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                Spacer(minLength: 6)
                if let model = telemetry.measuredModel, !model.isEmpty {
                    Text(model)
                        .font(.system(size: compact ? 10.5 : 11))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .padding(.horizontal, 2)

            // 2x2 Metrics Grid
            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: compact ? 6 : 8),
                    GridItem(.flexible(), spacing: compact ? 6 : 8),
                ],
                spacing: compact ? 6 : 8
            ) {
                metricTile(
                    label: "Live speed",
                    value: telemetry.tps.map { "\(Int($0.rounded()))" } ?? "-",
                    unit: telemetry.tps != nil ? "tok/s" : nil,
                    highlightGreen: telemetry.tps != nil
                ) {
                    Circle()
                        .fill(telemetry.tps != nil ? theme.doneGreen : Color.secondary.opacity(0.45))
                        .frame(width: 7, height: 7)
                }

                metricTile(
                    label: "First token",
                    value: telemetry.ttftSeconds.map { String(format: "%.1f", $0) } ?? "-",
                    unit: telemetry.ttftSeconds != nil ? "s" : nil,
                    highlightGreen: false
                ) {
                    Image(systemName: "clock")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.tertiary)
                }

                metricTile(
                    label: "Cache hit",
                    value: telemetry.cacheHitPercent.map { String(format: "%.1f%%", $0) } ?? "-",
                    unit: nil,
                    highlightGreen: (telemetry.cacheHitPercent ?? 0) >= 50
                ) {
                    Image(systemName: "square.3.layers.3d")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.tertiary)
                }

                let hideZeroSubscriptionCost = isSubscriptionAccount && (telemetry.turnCostUsd ?? 0) <= 0.000001
                if hideZeroSubscriptionCost {
                    metricTile(
                        label: "Billing",
                        value: "Included",
                        unit: nil,
                        highlightGreen: false
                    ) {
                        Image(systemName: "checkmark.seal")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                } else {
                    metricTile(
                        label: "Turn cost",
                        value: telemetry.formattedCost,
                        unit: nil,
                        highlightGreen: false
                    ) {
                        Image(systemName: "dollarsign")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                }
            }

            // Per-Turn Steps Summary Card
            if steps.totalSteps > 0 {
                turnStepsCard
            }

            // Context Window Segmented Bar Card
            if telemetry.contextUsedTokens != nil || telemetry.contextUsedPercent != nil {
                contextWindowCard
            }
        }
    }

    private var turnStepsCard: some View {
        var breakdown: [String] = []
        if steps.latestCommands > 0 { breakdown.append("\(steps.latestCommands) cmds") }
        if steps.latestEdits > 0 { breakdown.append("\(steps.latestEdits) edits") }
        if steps.latestReads > 0 { breakdown.append("\(steps.latestReads) reads") }

        return HStack(spacing: 6) {
            Image(systemName: "list.bullet.indent")
                .font(.system(size: 10.5))
                .foregroundStyle(.secondary)
            Text("Turn steps")
                .font(.system(size: compact ? 10.5 : 11.5, weight: .medium))
                .foregroundStyle(.primary.opacity(0.9))
            Spacer(minLength: 4)
            HStack(spacing: 5) {
                Text("\(steps.latestTurnSteps)")
                    .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.primary)
                if !breakdown.isEmpty {
                    Text("(\(breakdown.joined(separator: " · ")))")
                        .font(.system(size: 10).monospacedDigit())
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                } else if steps.totalSteps > steps.latestTurnSteps {
                    Text("/ \(steps.totalSteps) total")
                        .font(.system(size: 10).monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
            }
        }
        .padding(.horizontal, compact ? 9 : 11)
        .padding(.vertical, compact ? 7 : 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.borderSubtle, lineWidth: 0.8)
        )
    }

    private func metricTile<Icon: View>(
        label: String,
        value: String,
        unit: String?,
        highlightGreen: Bool,
        @ViewBuilder icon: () -> Icon
    ) -> some View {
        VStack(alignment: .leading, spacing: compact ? 4 : 6) {
            HStack(spacing: 4) {
                Text(label)
                    .font(.system(size: compact ? 10.5 : 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 2)
                icon()
            }
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(value)
                    .font(.system(size: compact ? 14 : 15.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(highlightGreen ? theme.statusSuccessText : theme.textPrimary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                if let unit {
                    Text(unit)
                        .font(.system(size: compact ? 10 : 11))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, compact ? 9 : 11)
        .padding(.vertical, compact ? 7 : 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.borderSubtle, lineWidth: 0.8)
        )
    }

    private var contextWindowCard: some View {
        let usedPct = telemetry.contextUsedPercent.map { min(max($0, 0), 100) }
        let usedLabel = FfiTurnTelemetry.formatCompactTokens(telemetry.contextUsedTokens)
        let maxLabel = telemetry.contextMaxTokens.map { FfiTurnTelemetry.formatCompactTokens(Optional($0)) }

        let segments: [(key: String, pct: Double, color: Color)] = {
            let detailed: [(String, Double, Color)] = [
                ("cached", telemetry.contextCachedPct, Color(hex: 0x22D3EE)),
                ("write", telemetry.contextCacheWritePct, Color(hex: 0x38BDF8)),
                ("uncached", telemetry.contextUncachedPct, Color(hex: 0x3B82F6)),
                ("reasoning", telemetry.contextReasoningPct, Color(hex: 0xA855F7)),
                ("output", telemetry.contextOutputPct, Color(hex: 0xFB923C)),
                ("other", telemetry.contextOtherPct, Color.gray),
            ].filter { $0.1 > 0.05 }
            if !detailed.isEmpty { return detailed }
            if let pct = usedPct, pct > 0 {
                let c: Color = pct >= 90 ? .red : (pct >= 80 ? .orange : Color(hex: 0x3B82F6))
                return [("total", pct, c)]
            }
            return []
        }()

        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 5) {
                Image(systemName: "square.3.layers.3d")
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                Text("Context window")
                    .font(.system(size: compact ? 10.5 : 11.5, weight: .medium))
                    .foregroundStyle(.primary.opacity(0.9))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let usedPct {
                    HStack(spacing: 3) {
                        Text(String(format: "%.1f%%", usedPct))
                            .font(.system(size: compact ? 11 : 12, weight: .semibold).monospacedDigit())
                            .foregroundStyle(.primary)
                        if let maxLabel {
                            Text("(\(usedLabel) / \(maxLabel))")
                                .font(.system(size: compact ? 9.5 : 10.5).monospacedDigit())
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                        }
                    }
                } else {
                    Text(usedLabel)
                        .font(.system(size: compact ? 10 : 11).monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color.secondary.opacity(0.22))
                    HStack(spacing: 1) {
                        ForEach(segments, id: \.key) { seg in
                            Rectangle()
                                .fill(seg.color)
                                .frame(width: max(2, geo.size.width * CGFloat(seg.pct / 100.0)))
                        }
                    }
                    .clipShape(Capsule())
                }
            }
            .frame(height: 5.5)

            if onCompactContext != nil {
                if showCompactConfirm {
                    HStack(spacing: 6) {
                        Text("Run /compact now?")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                        Spacer(minLength: 4)
                        Button("Cancel") {
                            withAnimation(.easeOut(duration: 0.12)) { showCompactConfirm = false }
                        }
                        .buttonStyle(.borderless)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)

                        Button("Compact") {
                            showCompactConfirm = false
                            onCompactContext?()
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                    }
                    .padding(.top, 2)
                } else {
                    HStack(spacing: 4) {
                        Text("Click to compact context (/compact)")
                            .font(.system(size: 9.5))
                            .foregroundStyle(.tertiary)
                        Spacer()
                        Image(systemName: "arrow.down.right.and.arrow.up.left")
                            .font(.system(size: 9))
                            .foregroundStyle(.tertiary)
                    }
                }
            }
        }
        .padding(.horizontal, compact ? 9 : 11)
        .padding(.vertical, compact ? 8 : 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(showCompactConfirm ? theme.accentBorder : theme.borderSubtle, lineWidth: 0.8)
        )
        .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .onTapGesture {
            guard onCompactContext != nil, !showCompactConfirm else { return }
            withAnimation(.easeOut(duration: 0.12)) {
                showCompactConfirm = true
            }
        }
    }
}
