import Foundation

struct ParsedPersonalInstructionLine: Equatable, Sendable {
    let lineNumber: Int
    let line: String
    let expiresOn: String?
    let expired: Bool
}

struct ParsedPersonalInstructions: Equatable, Sendable {
    let lines: [ParsedPersonalInstructionLine]
    let activeText: String
    let expiredCount: Int
}

enum ProfileRoamingHelpers {
    static let defaultProfileId = "personal"
    static let presetProfiles: [(id: String, label: String)] = [
        ("personal", "Personal"),
        ("work", "Work"),
    ]

    static let maxPersonalInstructionsBytes = 3_600
    static let maxSkills = 32
    static let maxSkillTitleLength = 80
    static let maxSkillDescriptionLength = 240
    static let maxSkillContentBytes = 64 * 1024
    static let maxMcpTemplates = 16
    static let maxMcpNameLength = 80
    static let maxMcpDescriptionLength = 240
    static let maxRequiredEnvVars = 8

    private static let profileIdPattern = #"^[a-z0-9][a-z0-9_-]{0,31}$"#
    private static let entrySlugPattern = #"^[a-z0-9][a-z0-9_-]{0,63}$"#
    private static let envVarNamePattern = #"^[A-Z][A-Z0-9_]{0,63}$"#
    private static let reservedMcpSlugPattern = #"^(?:workspace(?:-session(?:-\d+)?)?|t3-code(?:-session(?:-\d+)?)?)(?:-direct)?$"#
    private static let untilPattern = #"\[until:(\d{4})-(\d{2})-(\d{2})\]"#
    private static let unambiguousHttpUrlPattern = #"^https?://([^/?#\\]+)(/[^?#\\]*)?$"#
    private static let dotSegmentPattern = #"(?:^|/)\.\.?(?:/|$)"#
    private static let obviousSecretPathPattern = #"(?:^|/)(?:sk-[a-z0-9_-]{8,}|gh[po]_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|xox[bp]-[a-z0-9-]{10,}|AIza[a-z0-9_-]{12,})(?:/|$)"#
    private static let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]
    private static let msPerUtcDay: Int64 = 86_400_000

    static func utf8ByteCount(_ value: String) -> Int {
        value.utf8.count
    }

    static func isValidProfileId(_ raw: String) -> Bool {
        raw.range(of: profileIdPattern, options: .regularExpression) != nil
    }

    static func isValidEntrySlug(_ raw: String) -> Bool {
        raw.range(of: entrySlugPattern, options: .regularExpression) != nil
    }

    static func isReservedMcpSlug(_ slug: String) -> Bool {
        slug.range(of: reservedMcpSlugPattern, options: .regularExpression) != nil
    }

    static func isValidEnvVarName(_ raw: String) -> Bool {
        raw.range(of: envVarNamePattern, options: .regularExpression) != nil
    }

    static func parseEnvVarList(_ raw: String) -> [String]? {
        let tokens = raw
            .components(separatedBy: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",")))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var seen = Set<String>()
        var unique: [String] = []
        for token in tokens {
            if seen.insert(token).inserted {
                unique.append(token)
            }
        }
        guard unique.count <= maxRequiredEnvVars else { return nil }
        guard unique.allSatisfy(isValidEnvVarName) else { return nil }
        return unique
    }

    static func isValidPersonalInstructions(_ value: String) -> Bool {
        !value.contains("\0") && utf8ByteCount(value) <= maxPersonalInstructionsBytes
    }

    static func isValidSkillContent(_ value: String) -> Bool {
        !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !value.contains("\0")
            && utf8ByteCount(value) <= maxSkillContentBytes
    }

    static func isValidNonSecretMcpUrl(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 2048, trimmed == raw else { return false }
        guard !containsControlOrBackslash(trimmed) else { return false }
        guard !trimmed.contains("?"), !trimmed.contains("#") else { return false }

        guard let regex = try? NSRegularExpression(pattern: unambiguousHttpUrlPattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
              let authorityRange = Range(match.range(at: 1), in: trimmed) else {
            return false
        }
        let authority = String(trimmed[authorityRange])
        if authority.contains("@") {
            return false
        }

        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return false
        }
        let allowedProtocol = scheme == "https" || (scheme == "http" && loopbackHosts.contains(host))
        guard allowedProtocol else { return false }
        guard components.user == nil, components.password == nil else { return false }
        guard components.query == nil, components.fragment == nil else { return false }

        let rawPath: String
        if match.range(at: 2).location != NSNotFound,
           let pathRange = Range(match.range(at: 2), in: trimmed) {
            rawPath = String(trimmed[pathRange])
        } else {
            rawPath = "/"
        }

        guard let decodedPaths = decodePathnamePasses(rawPath) else { return false }
        for candidate in decodedPaths {
            if containsControlOrBackslash(candidate) {
                return false
            }
            if candidate.range(of: dotSegmentPattern, options: .regularExpression) != nil {
                return false
            }
            if candidate.range(of: obviousSecretPathPattern, options: [.regularExpression, .caseInsensitive]) != nil {
                return false
            }
        }
        return true
    }

    /// Evaluates optional `[until:YYYY-MM-DD]` UTC expiry markers line by line.
    /// Mirrors `parsePersonalInstructions` in `packages/contracts/src/profileRoaming.ts`.
    static func parsePersonalInstructions(_ raw: String, nowUtcMs: Int64) -> ParsedPersonalInstructions {
        guard !raw.isEmpty else {
            return ParsedPersonalInstructions(lines: [], activeText: "", expiredCount: 0)
        }
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let regex = try? NSRegularExpression(pattern: untilPattern, options: [.caseInsensitive])
        let rawLines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)

        var parsedLines: [ParsedPersonalInstructionLine] = []
        var activeLines: [String] = []
        var expiredCount = 0

        for (index, line) in rawLines.enumerated() {
            var expiresOn: String? = nil
            var expired = false
            if let regex,
               let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
               let yRange = Range(match.range(at: 1), in: line),
               let mRange = Range(match.range(at: 2), in: line),
               let dRange = Range(match.range(at: 3), in: line),
               let year = Int(line[yRange]),
               let month = Int(line[mRange]),
               let day = Int(line[dRange]),
               let endExclusiveMs = parseStrictUtcDateEndExclusiveMs(year: year, month: month, day: day) {
                expiresOn = "\(line[yRange])-\(line[mRange])-\(line[dRange])"
                expired = nowUtcMs >= endExclusiveMs
            }

            parsedLines.append(
                ParsedPersonalInstructionLine(
                    lineNumber: index + 1,
                    line: line,
                    expiresOn: expiresOn,
                    expired: expired
                )
            )
            if expired {
                expiredCount += 1
            } else {
                activeLines.append(line)
            }
        }

        var collapsed: [String] = []
        var blankRun = 0
        for line in activeLines {
            if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                blankRun += 1
                if blankRun <= 1 {
                    collapsed.append("")
                }
            } else {
                blankRun = 0
                collapsed.append(line)
            }
        }
        while collapsed.first == "" { collapsed.removeFirst() }
        while collapsed.last == "" { collapsed.removeLast() }

        return ParsedPersonalInstructions(
            lines: parsedLines,
            activeText: collapsed.joined(separator: "\n"),
            expiredCount: expiredCount
        )
    }

    static func mcpTemplateConfigSnippet(slug: String, transport: String, url: String) -> String {
        let payload: [String: Any] = [
            "mcpServers": [
                slug: [
                    "type": transport,
                    "url": url,
                ],
            ],
        ]
        guard let data = try? JSONSerialization.data(
            withJSONObject: payload,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        ),
              let text = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return text
    }

    static func formatPushFailure(
        reason: String?,
        targetRevision: UInt64?,
        message: String?,
        peerLabel: String
    ) -> String {
        switch reason {
        case "profile_mismatch":
            return "\(peerLabel) is on a different environment profile."
        case "stale_revision":
            return "Revision changed on this machine or \(peerLabel). Reload and try again."
        case "target_has_local_edits":
            if let targetRevision {
                return "\(peerLabel) has local edits at rev \(targetRevision). Confirm to replace them."
            }
            return "\(peerLabel) has local edits. Confirm to replace them."
        case "insufficient_access":
            return "Pushing roaming bundles requires a full-access link to \(peerLabel)."
        case "incompatible":
            return "\(peerLabel) needs an update before it can receive profile roaming bundles."
        case "mode_limit_exceeded":
            return "Managed policy blocks roaming pushes to \(peerLabel)."
        case "disabled":
            return "Linked environments must be enabled on both machines."
        case "unreachable":
            return "Could not reach \(peerLabel)."
        default:
            if let message, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return message
            }
            return "Could not push roaming bundle to \(peerLabel)."
        }
    }

    static func isUnsupportedProfileRoamingError(_ message: String) -> Bool {
        let lower = message.lowercased()
        return lower.contains("unknown rpc method")
            || lower.contains("method not found")
            || lower.contains("not implemented")
            || (lower.contains("profileroaming") && lower.contains("unsupported"))
    }

    private static func containsControlOrBackslash(_ value: String) -> Bool {
        for scalar in value.unicodeScalars {
            if scalar.value <= 0x1F || scalar.value == 0x7F || scalar == "\\" {
                return true
            }
        }
        return false
    }

    private static func strictPercentDecode(_ raw: String) -> String? {
        var bytes: [UInt8] = []
        let utf8 = Array(raw.utf8)
        bytes.reserveCapacity(utf8.count)
        var i = 0
        while i < utf8.count {
            let b = utf8[i]
            if b == 0x25 { // '%'
                guard i + 2 < utf8.count,
                      let hi = hexNibble(utf8[i + 1]),
                      let lo = hexNibble(utf8[i + 2]) else {
                    return nil
                }
                bytes.append((hi << 4) | lo)
                i += 3
            } else {
                bytes.append(b)
                i += 1
            }
        }
        return String(bytes: bytes, encoding: .utf8)
    }

    private static func hexNibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30...0x39: return byte - 0x30
        case 0x41...0x46: return byte - 0x41 + 10
        case 0x61...0x66: return byte - 0x61 + 10
        default: return nil
        }
    }

    private static func decodePathnamePasses(_ pathname: String) -> [String]? {
        var seen = [pathname]
        var current = pathname
        for _ in 0..<3 {
            guard let decoded = strictPercentDecode(current) else { return nil }
            if decoded == current { return seen }
            seen.append(decoded)
            current = decoded
        }
        guard let extra = strictPercentDecode(current), extra == current else { return nil }
        return seen
    }

    private static func daysFromCivilUtc(year: Int, month: Int, day: Int) -> Int64 {
        let y = Int64(month <= 2 ? year - 1 : year)
        let era = y >= 0 ? y / 400 : (y - 399) / 400
        let yoe = y - era * 400
        let mAdj = Int64(month + (month > 2 ? -3 : 9))
        let doy = (153 * mAdj + 2) / 5 + Int64(day) - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }

    private static func parseStrictUtcDateEndExclusiveMs(year: Int, month: Int, day: Int) -> Int64? {
        guard (1...12).contains(month), day >= 1 else { return nil }
        let isLeap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
        let maxDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
        guard day <= maxDays else { return nil }
        return (daysFromCivilUtc(year: year, month: month, day: day) + 1) * msPerUtcDay
    }
}
