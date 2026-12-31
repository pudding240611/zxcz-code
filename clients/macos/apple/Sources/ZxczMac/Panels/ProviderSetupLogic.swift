import Foundation

/// Pure validation, payload builders, and JSON decoders for Provider instance CRUD,
/// CLI install streams (`provider.install.*`), and auth flows (`provider.auth.*`).
enum ProviderInstanceSlug {
    static let maxLength = 64

    /// Matches `^[a-zA-Z][a-zA-Z0-9_-]*$` up to 64 characters (exact parity with `packages/contracts/src/providerInstance.ts`).
    static func isValid(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= maxLength else { return false }
        var iterator = trimmed.unicodeScalars.makeIterator()
        guard let first = iterator.next(), isAsciiLetter(first) else { return false }
        while let scalar = iterator.next() {
            guard isAsciiLetter(scalar) || isAsciiDigit(scalar) || scalar == "_" || scalar == "-" else {
                return false
            }
        }
        return true
    }

    static func deriveInstanceId(driver: String, displayName: String, existingIds: Set<String>) -> String {
        let driverPrefix = sanitizeSegment(driver, fallback: "provider")
        let labelSegment = sanitizeSegment(displayName, fallback: "")
        let base: String
        if !labelSegment.isEmpty && labelSegment.lowercased() != driverPrefix.lowercased() {
            let joined = "\(driverPrefix)_\(labelSegment)"
            base = String(joined.prefix(maxLength))
        } else {
            base = "\(driverPrefix)_2"
        }
        if isValid(base) && !existingIds.contains(base) {
            return base
        }
        let stem = String(driverPrefix.prefix(maxLength - 4))
        for suffix in 2...999 {
            let candidate = "\(stem)_\(suffix)"
            if isValid(candidate) && !existingIds.contains(candidate) {
                return candidate
            }
        }
        return "\(stem)_\(UUID().uuidString.prefix(6).lowercased())"
    }

    /// Strict sign-in URL guard: only `http://` and `https://` URLs with a host are openable.
    static func validatedSignInURL(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              raw.count <= 16_384,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty else {
            return nil
        }
        return url
    }

    static func encodeInstancePayload(_ instanceId: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: ["instanceId": instanceId]),
              let json = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return json
    }

    static func buildRemoveMutationPayload(instanceId: String) -> [String: Any] {
        [
            "patch": [:] as [String: Any],
            "providerInstanceMutation": [
                "operation": "remove",
                "instanceId": instanceId,
            ],
        ]
    }

    static func buildCreateMutationPayload(
        instanceId: String,
        driver: String,
        displayName: String,
        enabled: Bool
    ) -> [String: Any] {
        var instance: [String: Any] = [
            "driver": driver,
            "enabled": enabled,
        ]
        let trimmedName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedName.isEmpty {
            instance["displayName"] = trimmedName
        }
        return [
            "patch": [:] as [String: Any],
            "providerInstanceMutation": [
                "operation": "create",
                "instanceId": instanceId,
                "instance": instance,
            ],
        ]
    }

    private static func sanitizeSegment(_ raw: String, fallback: String) -> String {
        var out = ""
        var prevUnderscore = false
        for scalar in raw.lowercased().unicodeScalars {
            if isAsciiLetter(scalar) || isAsciiDigit(scalar) {
                out.unicodeScalars.append(scalar)
                prevUnderscore = false
            } else if (scalar == "_" || scalar == "-" || scalar == " " || scalar == ".") && !out.isEmpty && !prevUnderscore {
                out.append("_")
                prevUnderscore = true
            }
        }
        while out.hasSuffix("_") { out.removeLast() }
        if out.isEmpty { return fallback }
        if let first = out.unicodeScalars.first, !isAsciiLetter(first) {
            return "p_\(out)"
        }
        return out
    }

    private static func isAsciiLetter(_ s: UnicodeScalar) -> Bool {
        (s.value >= 65 && s.value <= 90) || (s.value >= 97 && s.value <= 122)
    }

    private static func isAsciiDigit(_ s: UnicodeScalar) -> Bool {
        s.value >= 48 && s.value <= 57
    }
}

// MARK: - Provider Auth & Install State Decoders (#274)

struct ProviderAuthMethodModel: Identifiable, Equatable {
    let id: String
    let name: String
    let description: String?
    let accountEmail: String?
    let type: String
    let canRemove: Bool

    static func from(dict: [String: Any]) -> ProviderAuthMethodModel? {
        guard let id = dict["id"] as? String, !id.isEmpty,
              let name = dict["name"] as? String, !name.isEmpty else {
            return nil
        }
        return ProviderAuthMethodModel(
            id: id,
            name: name,
            description: dict["description"] as? String,
            accountEmail: dict["accountEmail"] as? String,
            type: (dict["type"] as? String) ?? "agent",
            canRemove: (dict["canRemove"] as? Bool) ?? false
        )
    }
}

struct ProviderCredentialFieldModel: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let label: String
    let secret: Bool
}

enum ProviderAuthInteractionModel: Equatable {
    case browser(id: String, url: String, requiresConsent: Bool, acceptsCallback: Bool)
    case deviceCode(id: String, url: String, userCode: String)
    case terminal(id: String, output: String)
    case credentials(id: String, fields: [ProviderCredentialFieldModel])

    var interactionId: String {
        switch self {
        case .browser(let id, _, _, _),
             .deviceCode(let id, _, _),
             .terminal(let id, _),
             .credentials(let id, _):
            return id
        }
    }

    static func from(dict: [String: Any]) -> ProviderAuthInteractionModel? {
        guard let type = dict["type"] as? String,
              let id = dict["id"] as? String, !id.isEmpty else {
            return nil
        }
        switch type {
        case "browser":
            guard let url = dict["url"] as? String else { return nil }
            return .browser(
                id: id,
                url: url,
                requiresConsent: (dict["requiresConsent"] as? Bool) ?? false,
                acceptsCallback: (dict["acceptsCallback"] as? Bool) ?? false
            )
        case "deviceCode":
            guard let url = dict["url"] as? String,
                  let userCode = dict["userCode"] as? String else { return nil }
            return .deviceCode(id: id, url: url, userCode: userCode)
        case "terminal":
            let output = (dict["output"] as? String) ?? ""
            return .terminal(id: id, output: output)
        case "credentials":
            let rawFields = (dict["fields"] as? [[String: Any]]) ?? []
            let fields = rawFields.compactMap { f -> ProviderCredentialFieldModel? in
                guard let name = f["name"] as? String,
                      let label = f["label"] as? String else { return nil }
                return ProviderCredentialFieldModel(
                    name: name,
                    label: label,
                    secret: (f["secret"] as? Bool) ?? false
                )
            }
            return .credentials(id: id, fields: fields)
        default:
            return nil
        }
    }
}

struct ProviderAuthStateModel: Equatable {
    let instanceId: String
    let phase: String
    let flowId: String?
    let authorizationUrl: String?
    let expiresAt: String?
    let message: String?
    let methods: [ProviderAuthMethodModel]
    let interaction: ProviderAuthInteractionModel?
    let credentialOwner: String?

    var isActive: Bool {
        phase == "starting" || phase == "waiting" || phase == "verifying"
    }

    static func from(dict: [String: Any]) -> ProviderAuthStateModel? {
        guard let instanceId = dict["instanceId"] as? String,
              let phase = dict["phase"] as? String else {
            return nil
        }
        let rawMethods = (dict["methods"] as? [[String: Any]]) ?? []
        let methods = rawMethods.compactMap(ProviderAuthMethodModel.from(dict:))
        let interaction = (dict["interaction"] as? [String: Any]).flatMap(ProviderAuthInteractionModel.from(dict:))
        return ProviderAuthStateModel(
            instanceId: instanceId,
            phase: phase,
            flowId: dict["flowId"] as? String,
            authorizationUrl: dict["authorizationUrl"] as? String,
            expiresAt: dict["expiresAt"] as? String,
            message: dict["message"] as? String,
            methods: methods,
            interaction: interaction,
            credentialOwner: dict["credentialOwner"] as? String
        )
    }

    static func from(jsonString: String) -> ProviderAuthStateModel? {
        guard let data = jsonString.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return from(dict: dict)
    }
}

struct ProviderInstallStateModel: Equatable {
    let driver: String
    let operationId: String?
    let phase: String
    let downloadedBytes: Int64
    let totalBytes: Int64?
    let version: String?
    let installedVersion: String?
    let executablePath: String?
    let source: String?
    let canRemove: Bool
    let message: String?

    var isActive: Bool {
        phase == "downloading" || phase == "extracting" || phase == "verifying"
    }

    var progressFraction: Double? {
        guard let total = totalBytes, total > 0 else { return nil }
        return min(1.0, max(0.0, Double(downloadedBytes) / Double(total)))
    }

    var byteProgressLabel: String? {
        guard downloadedBytes > 0 || (totalBytes ?? 0) > 0 else { return nil }
        let dl = Self.formatBytes(downloadedBytes)
        if let total = totalBytes, total > 0 {
            return "\(dl) / \(Self.formatBytes(total))"
        }
        return dl
    }

    static func formatBytes(_ bytes: Int64) -> String {
        let b = Double(max(0, bytes))
        if b < 1024 { return "\(Int(b)) B" }
        if b < 1024 * 1024 { return String(format: "%.1f KB", b / 1024) }
        return String(format: "%.1f MB", b / (1024 * 1024))
    }

    static func from(dict: [String: Any]) -> ProviderInstallStateModel? {
        guard let driver = dict["driver"] as? String,
              let phase = dict["phase"] as? String else {
            return nil
        }
        let downloaded = (dict["downloadedBytes"] as? NSNumber)?.int64Value ?? 0
        let total = (dict["totalBytes"] as? NSNumber)?.int64Value
        return ProviderInstallStateModel(
            driver: driver,
            operationId: dict["operationId"] as? String,
            phase: phase,
            downloadedBytes: downloaded,
            totalBytes: total,
            version: dict["version"] as? String,
            installedVersion: dict["installedVersion"] as? String,
            executablePath: dict["executablePath"] as? String,
            source: dict["source"] as? String,
            canRemove: (dict["canRemove"] as? Bool) ?? false,
            message: dict["message"] as? String
        )
    }

    static func from(jsonString: String) -> ProviderInstallStateModel? {
        guard let data = jsonString.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return from(dict: dict)
    }
}

/// Web-parity visibility rules for `Settings -> Providers` (matches `apps/web/src/components/settings/ProviderSettingsPanel.tsx`).
enum ProviderSettingsVisibility {
    /// Built-in default drivers shown even when disabled and unconfigured.
    static let alwaysVisibleDefaultDrivers: Set<String> = ["codex", "claudeAgent"]

    static func explicitInstanceIds(fromServerSettingsJson rawJson: String?) -> Set<String> {
        guard let rawJson,
              let data = rawJson.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let instances = root["providerInstances"] as? [String: Any] else {
            return []
        }
        return Set(instances.keys)
    }

    static func shouldDisplayInSettings(
        instanceId: String,
        driver: String,
        isDefault: Bool,
        enabled: Bool,
        explicitInstanceIds: Set<String>
    ) -> Bool {
        if !isDefault { return true }
        if alwaysVisibleDefaultDrivers.contains(driver) { return true }
        if explicitInstanceIds.contains(instanceId) { return true }
        if enabled { return true }
        return false
    }
}

/// Pure Foundation detector for expired or revoked provider credentials, matching
/// `apps/mobile/src/features/settings/providerAuthExpiry.ts` so macOS, Web, and Mobile agree.
enum ProviderAuthExpiryDetector {
    private static let nonAuthHttpOrGatewayPatterns: [NSRegularExpression] = compile([
        #"\b(?:http\s+)?(?:403|429|5\d\d)\b"#,
        #"\bforbidden\b"#,
        #"\bservice\s+unavailable\b"#,
        #"\bbad\s+gateway\b"#,
        #"\bgateway\s+timeout\b"#,
    ])

    private static let explicitTokenExpiryPatterns: [NSRegularExpression] = compile([
        #"refresh[\s_-]*token[\s_-]*(?:was[\s_-]*)?(?:revoked|expired|invalidated|reused|invalid)"#,
        #"\binvalid_grant\b"#,
        #"\binvalid_refresh_token\b"#,
        #"\b(?:oauth[\s_-]*|access[\s_-]*|id[\s_-]*)?token[\s_-]*(?:has[\s_-]*)?expired\b"#,
        #"\bsession[\s_-]*(?:has[\s_-]*)?expired\b"#,
        #"\bauthentication_error\b"#,
        #"\bauthentication\s+expired\s+or\s+was\s+revoked\b"#,
    ])

    private static let authExpiredPatterns: [NSRegularExpression] =
        explicitTokenExpiryPatterns + compile([
            #"\b(?:http\s+)?401\b(?:\s+unauthorized)?"#,
        ])

    private static let unauthorizedPattern: NSRegularExpression =
        try! NSRegularExpression(pattern: #"\bunauthorized\b"#, options: [.caseInsensitive])

    private static let usagePermissionContextPattern: NSRegularExpression =
        try! NSRegularExpression(pattern: #"\b(?:usage|quota|billing|plan|permission|scope)\b"#, options: [.caseInsensitive])

    private static func compile(_ patterns: [String]) -> [NSRegularExpression] {
        patterns.compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }
    }

    private static func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, options: [], range: range) != nil
    }

    static func isAuthExpiredMessage(_ message: String?) -> Bool {
        guard let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return false
        }
        if nonAuthHttpOrGatewayPatterns.contains(where: { matches($0, in: trimmed) }) {
            return false
        }
        if authExpiredPatterns.contains(where: { matches($0, in: trimmed) }) {
            return true
        }
        return matches(unauthorizedPattern, in: trimmed) && !matches(usagePermissionContextPattern, in: trimmed)
    }

    static func expiryDetail(
        enabled: Bool,
        installed: Bool,
        authStatus: String,
        statusMessage: String?,
        usageUnavailableMessage: String?,
        paneError: String? = nil
    ) -> String? {
        guard enabled, installed else { return nil }
        if isAuthExpiredMessage(statusMessage), let detail = statusMessage?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            return detail
        }
        if authStatus == "unauthenticated",
           isAuthExpiredMessage(usageUnavailableMessage),
           let detail = usageUnavailableMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
           !detail.isEmpty {
            return detail
        }
        if isAuthExpiredMessage(paneError), let detail = paneError?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            return detail
        }
        return nil
    }

    static func isReauthRequired(
        enabled: Bool,
        installed: Bool,
        authStatus: String,
        statusMessage: String?,
        usageUnavailableMessage: String?,
        paneError: String? = nil
    ) -> Bool {
        expiryDetail(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            statusMessage: statusMessage,
            usageUnavailableMessage: usageUnavailableMessage,
            paneError: paneError
        ) != nil
    }

    static func failureSignature(authStatus: String, detail: String?) -> String {
        "\(authStatus)\u{0000}\(detail ?? "")"
    }

    static func dismissalKey(environmentId: String, threadId: String, instanceId: String) -> String {
        "\(environmentId)\u{0000}\(threadId)\u{0000}\(instanceId)"
    }
}

/// Tracks per-(environment, thread, provider) dismissed failure signatures so a dismissed
/// auth-expiry card stays quiet for the same failure but automatically reappears if a new failure arrives.
struct ProviderAuthExpiryDismissals: Equatable {
    private var signaturesByKey: [String: String] = [:]

    mutating func dismiss(environmentId: String, threadId: String, instanceId: String, signature: String) {
        let key = ProviderAuthExpiryDetector.dismissalKey(
            environmentId: environmentId,
            threadId: threadId,
            instanceId: instanceId
        )
        signaturesByKey[key] = signature
    }

    func isDismissed(environmentId: String, threadId: String, instanceId: String, signature: String) -> Bool {
        let key = ProviderAuthExpiryDetector.dismissalKey(
            environmentId: environmentId,
            threadId: threadId,
            instanceId: instanceId
        )
        return signaturesByKey[key] == signature
    }
}
