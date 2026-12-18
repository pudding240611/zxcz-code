import Foundation
import Observation

/// Formats server ISO-8601 timestamps in the active server environment's timezone
/// (matching Web's `setActiveEnvironmentTimeZone(serverConfig.environment.timeZone)`),
/// falling back to local timezone only before the server reports its `timeZone`.
@MainActor
enum SystemTimeFormatter {
    @Observable
    final class ClockState {
        var timeZoneIdentifier: String?
        var timeZone: TimeZone = .autoupdatingCurrent
    }

    static let state = ClockState()

    static var activeTimeZone: TimeZone {
        _ = state.timeZoneIdentifier
        return state.timeZone
    }

    static var activeTimeZoneIdentifier: String {
        activeTimeZone.identifier
    }

    static func setServerTimeZone(_ identifier: String?) {
        let trimmed = identifier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolved: TimeZone
        if let trimmed, !trimmed.isEmpty, let tz = TimeZone(identifier: trimmed) {
            resolved = tz
        } else {
            resolved = .autoupdatingCurrent
        }
        guard state.timeZone.identifier != resolved.identifier || state.timeZoneIdentifier != trimmed else {
            return
        }
        state.timeZone = resolved
        state.timeZoneIdentifier = trimmed
        for formatter in [clock24, clock12, clockSystemShort, monthDay, yearMonthDay] {
            formatter.timeZone = resolved
        }
    }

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

    private static let clock24: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = .autoupdatingCurrent
        f.locale = .autoupdatingCurrent
        f.dateFormat = "HH:mm"
        return f
    }()

    private static let clock12: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = .autoupdatingCurrent
        f.locale = .autoupdatingCurrent
        f.dateFormat = "h:mm a"
        return f
    }()

    private static let clockSystemShort: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = .autoupdatingCurrent
        f.locale = .autoupdatingCurrent
        f.dateStyle = .none
        f.timeStyle = .short
        return f
    }()

    private static let monthDay: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = .autoupdatingCurrent
        f.locale = .autoupdatingCurrent
        f.dateFormat = "MM-dd"
        return f
    }()

    private static let yearMonthDay: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = .autoupdatingCurrent
        f.locale = .autoupdatingCurrent
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private static var parsedIsoCache: [String: Date] = [:]
    private static let maxParsedIsoEntries = 1024

    static func parseISO(_ raw: String?) -> Date? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        if let cached = parsedIsoCache[raw] {
            return cached
        }
        guard let date = isoFractional.date(from: raw) ?? isoStandard.date(from: raw) else {
            return nil
        }
        if parsedIsoCache.count >= maxParsedIsoEntries {
            parsedIsoCache.removeAll(keepingCapacity: true)
        }
        parsedIsoCache[raw] = date
        return date
    }

    /// Short clock time in the server environment's timezone (matches Web).
    static func formatClock(_ raw: String?) -> String? {
        guard let date = parseISO(raw) else { return nil }
        return formatClock(date)
    }

    static func formatClock(_ date: Date) -> String {
        _ = state.timeZoneIdentifier
        switch MacPreferences.shared.timestampFormat {
        case .hour24:
            return clock24.string(from: date)
        case .hour12:
            return clock12.string(from: date)
        case .relative:
            return clockSystemShort.string(from: date)
        }
    }

    /// Date + time in the server environment's timezone (matches Web).
    static func formatDateTime(_ raw: String?) -> String? {
        guard let date = parseISO(raw) else { return nil }
        let tz = activeTimeZone
        var cal = Calendar.autoupdatingCurrent
        cal.timeZone = tz
        let timeStr = formatClock(date)
        if cal.isDateInToday(date) {
            return timeStr
        }
        let dateStr = cal.isDate(date, equalTo: Date(), toGranularity: .year)
            ? monthDay.string(from: date)
            : yearMonthDay.string(from: date)
        return "\(dateStr) \(timeStr)"
    }

    /// Relative age for sidebar rows (`now`, `5m`, `2h`, `3d`), or server-timezone clock if 12h/24h is chosen.
    static func formatSidebarTime(_ raw: String?) -> String? {
        guard let date = parseISO(raw) else { return nil }
        _ = state.timeZoneIdentifier
        switch MacPreferences.shared.timestampFormat {
        case .hour24, .hour12:
            return formatDateTime(raw)
        case .relative:
            let secs = max(0, Int(Date().timeIntervalSince(date)))
            if secs < 60 { return "now" }
            if secs < 3600 { return "\(secs / 60)m" }
            if secs < 86400 { return "\(secs / 3600)h" }
            if secs < 86400 * 30 { return "\(secs / 86400)d" }
            return "\(secs / (86400 * 30))mo"
        }
    }
}
