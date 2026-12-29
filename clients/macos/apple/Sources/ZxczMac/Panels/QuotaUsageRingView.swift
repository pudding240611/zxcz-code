import SwiftUI

/// Antigravity-style circular remaining-quota ring + grouped usage panel shared across
/// Model Picker ("View Usage"), Usage Dashboard, Control Center, and Settings.
struct QuotaCircularRing: View {
    let remainingPercent: Int
    var size: CGFloat = 15
    var lineWidth: CGFloat = 2.1

    private var fraction: Double {
        Double(max(0, min(100, remainingPercent))) / 100.0
    }

    private var strokeColor: Color {
        if remainingPercent <= 0 {
            return .clear
        }
        if remainingPercent <= 15 {
            return Color(red: 0.96, green: 0.72, blue: 0.25)
        }
        if remainingPercent <= 30 {
            return Color(red: 0.96, green: 0.58, blue: 0.26)
        }
        return Color(red: 0.34, green: 0.79, blue: 0.47)
    }

    var body: some View {
        ZStack {
            Circle()
                .stroke(Color.primary.opacity(0.18), lineWidth: lineWidth)
            if fraction > 0 {
                Circle()
                    .trim(from: 0, to: fraction)
                    .stroke(
                        strokeColor,
                        style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
            }
        }
        .frame(width: size, height: size)
    }
}

@MainActor
enum QuotaWindowFormatter {
    struct ParsedWindow: Identifiable {
        let id: String
        let groupTitle: String?
        let limitTitle: String
        let remainingPercent: Int
        let resetCountdown: String?
        let isMutedUnusedWindow: Bool
    }

    struct WindowGroup: Identifiable {
        let id: String
        let title: String?
        let rows: [ParsedWindow]
    }

    static func remainingPercent(from usedPercent: Double) -> Int {
        QuotaPlanLabelFormatter.remainingPercent(from: usedPercent)
    }

    static func compactPlanLabel(_ raw: String) -> String {
        QuotaPlanLabelFormatter.compactLabel(raw)
    }

    static func compactDriverLabel(_ raw: String) -> String {
        QuotaPlanLabelFormatter.compactDriverLabel(raw)
    }

    static func resetCountdown(from isoString: String?, now: Date = Date()) -> String? {
        guard let isoString, !isoString.isEmpty,
              let target = SystemTimeFormatter.parseISO(isoString) else {
            return nil
        }
        let delta = Int(target.timeIntervalSince(now))
        if delta <= 0 {
            return "Resets soon"
        }
        let totalMinutes = max(1, delta / 60)
        if totalMinutes < 60 {
            return "Resets in \(totalMinutes)m"
        }
        let totalHours = totalMinutes / 60
        let remMinutes = totalMinutes % 60
        if totalHours < 24 {
            return remMinutes > 0
                ? "Resets in \(totalHours)h \(remMinutes)m"
                : "Resets in \(totalHours)h"
        }
        let days = totalHours / 24
        let remHours = totalHours % 24
        return remHours > 0
            ? "Resets in \(days)d \(remHours)h"
            : "Resets in \(days)d"
    }

    static func normalizedLimitTitle(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower == "weekly" || lower.contains("weekly limit") || lower == "7d" || lower == "7-day" {
            return "Weekly limit"
        }
        if lower == "5h" || lower == "5-hour" || lower == "session" || lower.contains("five hour") || lower.contains("5-hour") {
            return "5h limit"
        }
        if lower == "daily" || lower == "24h" || lower == "1d" {
            return "Daily limit"
        }
        if lower.hasSuffix("limit") {
            return trimmed
        }
        return trimmed
    }

    static func groupedWindows(for windows: [FfiQuotaWindow], now: Date = Date()) -> [WindowGroup] {
        var order: [String] = []
        var buckets: [String: (title: String?, rows: [ParsedWindow])] = [:]

        for (idx, w) in windows.enumerated() {
            let groupTitle: String?
            let rawLimit: String
            if let range = w.label.range(of: " · ") {
                let left = String(w.label[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let right = String(w.label[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                groupTitle = left.isEmpty ? nil : left
                rawLimit = right.isEmpty ? w.label : right
            } else {
                groupTitle = nil
                rawLimit = w.label
            }

            let remaining = remainingPercent(from: w.usedPercent)
            let countdown = resetCountdown(from: w.resetsAt, now: now)
            let key = groupTitle ?? "__default__"
            let parsed = ParsedWindow(
                id: "\(key)-\(idx)-\(w.label)",
                groupTitle: groupTitle,
                limitTitle: normalizedLimitTitle(rawLimit),
                remainingPercent: remaining,
                resetCountdown: countdown,
                isMutedUnusedWindow: remaining == 100 && countdown == nil
            )

            if buckets[key] == nil {
                order.append(key)
                buckets[key] = (groupTitle, [parsed])
            } else {
                buckets[key]?.rows.append(parsed)
            }
        }

        // If a group has a 0% weekly limit alongside a 100% 5h window with no reset time,
        // keep the 5h window dimmed without a ring (matching Antigravity's disabled 5h bucket).
        return order.compactMap { key in
            guard let entry = buckets[key] else { return nil }
            let hasExhaustedPeer = entry.rows.contains(where: { $0.remainingPercent == 0 })
            let adjusted = entry.rows.map { row in
                ParsedWindow(
                    id: row.id,
                    groupTitle: row.groupTitle,
                    limitTitle: row.limitTitle,
                    remainingPercent: row.remainingPercent,
                    resetCountdown: row.resetCountdown,
                    isMutedUnusedWindow: row.isMutedUnusedWindow && hasExhaustedPeer
                )
            }
            return WindowGroup(id: key, title: entry.title, rows: adjusted)
        }
    }

    static func leftTextColor(for remainingPercent: Int, muted: Bool, scheme: ColorScheme? = nil) -> Color {
        if let scheme {
            let theme = AppTheme(scheme: scheme)
            if muted {
                return theme.textSecondary
            }
            if remainingPercent == 0 {
                return theme.statusDangerText
            }
            if remainingPercent <= 15 {
                return theme.statusWarningText
            }
            return theme.textSecondary
        }
        if muted {
            return .secondary
        }
        if remainingPercent == 0 {
            return Color(hex: 0xB91C1C)
        }
        if remainingPercent <= 15 {
            return Color(hex: 0x92400E)
        }
        return .secondary
    }
}

/// Renders one `FfiQuotaAccount` in the compact Antigravity Usage style:
/// bold group header -> `Weekly limit` / `5h limit` + `Resets in ...` on the left,
/// `XX% left` + circular progress ring on the right.
struct QuotaAccountRingsView: View {
    @Environment(\.colorScheme) private var colorScheme
    let account: FfiQuotaAccount
    var showAccountHeader: Bool = true
    var compact: Bool = false
    /// When true and an account has multiple model-family groups (e.g. Antigravity's
    /// Claude/GPT + Gemini groups), lay those groups out side-by-side in equal-width
    /// columns so the card keeps a compact, uniform height matching single-group cards.
    var layoutMultiGroupHorizontally: Bool = false

    private var groups: [QuotaWindowFormatter.WindowGroup] {
        QuotaWindowFormatter.groupedWindows(for: account.windows)
    }

    private var usesHorizontalGroups: Bool {
        layoutMultiGroupHorizontally && groups.count > 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 10 : 12) {
            if showAccountHeader {
                HStack(alignment: .center, spacing: 6) {
                    Text(account.sourceLabel)
                        .font(.system(size: compact ? 12 : 13, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(0.8)
                    if let email = account.email, !email.isEmpty, email != account.sourceLabel {
                        Text(email)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .layoutPriority(0)
                    }
                    Spacer(minLength: 4)
                    if let plan = account.plan, !plan.isEmpty {
                        let badge = QuotaWindowFormatter.compactPlanLabel(plan)
                        badgeCapsule(text: badge, tooltip: plan)
                    } else if !account.driver.isEmpty {
                        let badge = QuotaWindowFormatter.compactDriverLabel(account.driver)
                        badgeCapsule(text: badge, tooltip: account.driver)
                    }
                }
            }

            if usesHorizontalGroups {
                if groups.count <= 3 {
                    HStack(alignment: .top, spacing: 16) {
                        ForEach(Array(groups.enumerated()), id: \.element.id) { gIdx, group in
                            if gIdx > 0 {
                                Divider().opacity(0.45)
                            }
                            groupColumn(group, topPadding: 0)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                } else {
                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 220), spacing: 16, alignment: .top)],
                        spacing: 12
                    ) {
                        ForEach(groups) { group in
                            groupColumn(group, topPadding: 0)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            } else {
                ForEach(Array(groups.enumerated()), id: \.element.id) { gIdx, group in
                    groupColumn(group, topPadding: gIdx > 0 ? 2 : 0)
                }
            }
        }
    }

    private func badgeCapsule(text: String, tooltip: String) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Color.primary.opacity(0.07), in: Capsule())
            .layoutPriority(1)
            .help(tooltip)
    }

    private func groupColumn(_ group: QuotaWindowFormatter.WindowGroup, topPadding: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: compact ? 8 : 10) {
            if let title = group.title {
                Text(title)
                    .font(.system(size: compact ? 11.5 : 12, weight: .semibold))
                    .foregroundStyle(.primary.opacity(0.9))
                    .lineLimit(1)
                    .padding(.top, topPadding)
            }
            ForEach(group.rows) { row in
                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.limitTitle)
                            .font(.system(size: compact ? 11.5 : 12, weight: .regular))
                            .foregroundStyle(row.isMutedUnusedWindow ? .tertiary : .secondary)
                            .lineLimit(1)
                        if let countdown = row.resetCountdown {
                            Text(countdown)
                                .font(.system(size: compact ? 10.5 : 11))
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 8)
                    HStack(spacing: 7) {
                        Text("\(row.remainingPercent)% left")
                            .font(.system(
                                size: compact ? 11.5 : 12,
                                weight: row.remainingPercent == 0 ? .semibold : .regular
                            ).monospacedDigit())
                            .foregroundStyle(
                                QuotaWindowFormatter.leftTextColor(
                                    for: row.remainingPercent,
                                    muted: row.isMutedUnusedWindow,
                                    scheme: colorScheme
                                )
                            )
                        if !row.isMutedUnusedWindow {
                            QuotaCircularRing(
                                remainingPercent: row.remainingPercent,
                                size: compact ? 14 : 16,
                                lineWidth: compact ? 2.0 : 2.2
                            )
                        }
                    }
                }
                .frame(minHeight: compact ? 24 : 30, alignment: .center)
            }
        }
    }
}
