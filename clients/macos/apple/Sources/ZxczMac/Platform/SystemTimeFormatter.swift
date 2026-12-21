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

    private static var parsedIsoPrimary: [String: Date] = [:]
    private static var parsedIsoSecondary: [String: Date] = [:]
    private static let maxParsedIsoGenerationEntries = 512

    static func parseISO(_ raw: String?) -> Date? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        if let cached = parsedIsoPrimary[raw] {
            return cached
        }
        if let secondaryHit = parsedIsoSecondary[raw] {
            storeParsedISO(secondaryHit, for: raw)
            return secondaryHit
        }
        guard let date = parseFastISO8601(raw) ?? isoFractional.date(from: raw) ?? isoStandard.date(from: raw) else {
            return nil
        }
        storeParsedISO(date, for: raw)
        return date
    }

    private static func storeParsedISO(_ date: Date, for key: String) {
        if parsedIsoPrimary.count >= maxParsedIsoGenerationEntries {
            parsedIsoSecondary = parsedIsoPrimary
            parsedIsoPrimary.removeAll(keepingCapacity: true)
        }
        parsedIsoPrimary[key] = date
    }

    /// Lock-free ASCII UTF-8 ISO-8601 parser (`YYYY-MM-DD[T ]HH:MM:SS[.fff...](Z|+HH:MM|-HH:MM|+HHMM|-HHMM)`).
    private static func parseFastISO8601(_ raw: String) -> Date? {
        var copy = raw
        copy.makeContiguousUTF8()
        return copy.utf8.withContiguousStorageIfAvailable { bytes -> Date? in
            let count = bytes.count
            guard count >= 20 else { return nil }

            @inline(__always)
            func digit(_ index: Int) -> Int? {
                let b = bytes[index]
                guard b >= 0x30 && b <= 0x39 else { return nil }
                return Int(b - 0x30)
            }

            @inline(__always)
            func twoDigits(_ index: Int) -> Int? {
                guard let a = digit(index), let b = digit(index + 1) else { return nil }
                return a * 10 + b
            }

            guard let y0 = digit(0), let y1 = digit(1), let y2 = digit(2), let y3 = digit(3),
                  bytes[4] == 0x2D,
                  let month = twoDigits(5),
                  bytes[7] == 0x2D,
                  let day = twoDigits(8),
                  (bytes[10] == 0x54 || bytes[10] == 0x74 || bytes[10] == 0x20),
                  let hour = twoDigits(11),
                  bytes[13] == 0x3A,
                  let minute = twoDigits(14),
                  bytes[16] == 0x3A,
                  let second = twoDigits(17) else {
                return nil
            }
            let year = y0 * 1000 + y1 * 100 + y2 * 10 + y3
            guard (1...12).contains(month),
                  (0...23).contains(hour),
                  (0...59).contains(minute),
                  (0...59).contains(second) else {
                return nil
            }

            let isLeap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
            let maxDay: Int
            switch month {
            case 2: maxDay = isLeap ? 29 : 28
            case 4, 6, 9, 11: maxDay = 30
            default: maxDay = 31
            }
            guard (1...maxDay).contains(day) else { return nil }

            var pos = 19
            var fractionSeconds = 0.0
            if pos < count && (bytes[pos] == 0x2E || bytes[pos] == 0x2C) {
                pos += 1
                guard pos < count, digit(pos) != nil else { return nil }
                var nanos = 0
                var scale = 100_000_000
                while pos < count, let d = digit(pos) {
                    if scale > 0 {
                        nanos += d * scale
                        scale /= 10
                    }
                    pos += 1
                }
                fractionSeconds = Double(nanos) / 1_000_000_000.0
            }

            guard pos < count else { return nil }
            let tzOffsetSeconds: Int
            if bytes[pos] == 0x5A || bytes[pos] == 0x7A {
                guard pos + 1 == count else { return nil }
                tzOffsetSeconds = 0
            } else if bytes[pos] == 0x2B || bytes[pos] == 0x2D {
                let sign = bytes[pos] == 0x2B ? 1 : -1
                pos += 1
                guard pos + 1 < count, let tzHour = twoDigits(pos), (0...23).contains(tzHour) else { return nil }
                pos += 2
                let tzMin: Int
                if pos < count {
                    if bytes[pos] == 0x3A {
                        pos += 1
                    }
                    guard pos + 1 < count, pos + 2 == count, let m = twoDigits(pos), (0...59).contains(m) else {
                        return nil
                    }
                    tzMin = m
                } else {
                    tzMin = 0
                }
                tzOffsetSeconds = sign * (tzHour * 3600 + tzMin * 60)
            } else {
                return nil
            }

            var y = year
            if month <= 2 { y -= 1 }
            let era = (y >= 0 ? y : y - 399) / 400
            let yoe = y - era * 400
            let doy = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
            let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
            let daysSinceEpoch = era * 146_097 + doe - 719_468
            let totalSeconds = Double(daysSinceEpoch) * 86_400.0
                + Double(hour * 3600 + minute * 60 + second - tzOffsetSeconds)
                + fractionSeconds
            return Date(timeIntervalSince1970: totalSeconds)
        } ?? nil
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
