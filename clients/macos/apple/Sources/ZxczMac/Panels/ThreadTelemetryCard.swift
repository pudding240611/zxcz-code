import SwiftUI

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

/// Web-parity Thread Telemetry Card (exact mirror of `ThreadTelemetryHud.tsx`):
/// - Top row: `N running` + `measuredModel`
/// - 2×2 metric tiles: Live speed (`tok/s`), First token (`s`), Cache hit (`%`), Turn cost (`$`)
/// - Bottom full-width Context window card with 6-segment color bar (`17.3% (182k / 1m)`)
struct ThreadTelemetryCard: View {
    let telemetry: FfiTurnTelemetry
    var compact: Bool = false

    @Environment(\.colorScheme) private var colorScheme
    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 7 : 9) {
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

            // Context Window Segmented Bar Card
            if telemetry.contextUsedTokens != nil || telemetry.contextUsedPercent != nil {
                contextWindowCard
            }
        }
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
                    .foregroundStyle(highlightGreen ? theme.doneGreen : Color.primary)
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
        }
        .padding(.horizontal, compact ? 9 : 11)
        .padding(.vertical, compact ? 8 : 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.borderSubtle, lineWidth: 0.8)
        )
    }
}
