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

// MARK: - Re-authentication Confirmation & Auto-Start Policy (#468 parity)

struct ProviderAuthConfirmationPrompt: Equatable, Sendable {
    let title: String
    let message: String
}

enum ProviderAuthReauthPolicy {
    static func isManagedCodex(driver: String, methods: [ProviderAuthMethodModel], credentialOwner: String?) -> Bool {
        guard driver == "codex" else { return false }
        if credentialOwner == "server" { return true }
        return methods.contains(where: { $0.id == "chatgpt" || $0.id == "chatgpt-change-account" })
    }

    /// Resolves which method ID a manual sign-in / re-auth click should send once `authState` is loaded.
    /// Honors the user's explicit selection when valid; defaults managed Codex to `"chatgpt"`.
    static func resolveManualStartMethodId(
        driver: String,
        methods: [ProviderAuthMethodModel],
        selectedMethodId: String,
        credentialOwner: String?
    ) -> String? {
        if !selectedMethodId.isEmpty, methods.contains(where: { $0.id == selectedMethodId }) {
            return selectedMethodId
        }
        if isManagedCodex(driver: driver, methods: methods, credentialOwner: credentialOwner),
           methods.contains(where: { $0.id == "chatgpt" }) {
            return "chatgpt"
        }
        return methods.first?.id
    }

    /// Resolves which method ID a quick/auto-start re-auth flow should launch automatically, if any.
    /// Managed Codex always returns multiple methods (`chatgpt`, `chatgpt-change-account`, saved profiles),
    /// so quick re-auth targets `"chatgpt"` by default while still letting users switch accounts manually.
    static func resolveAutoStartMethodId(
        driver: String,
        methods: [ProviderAuthMethodModel],
        selectedMethodId: String,
        credentialOwner: String?
    ) -> (shouldStart: Bool, methodId: String?) {
        if isManagedCodex(driver: driver, methods: methods, credentialOwner: credentialOwner),
           methods.contains(where: { $0.id == "chatgpt" }) {
            return (true, "chatgpt")
        }
        guard methods.count <= 1 else {
            return (false, nil)
        }
        if !selectedMethodId.isEmpty, methods.contains(where: { $0.id == selectedMethodId }) {
            return (true, selectedMethodId)
        }
        return (true, methods.first?.id)
    }

    /// Matches PR #468 (`ProviderAuthenticationSection.tsx` & `CodexSetupSection.tsx`):
    /// confirm before replacing credentials or interrupting shared sessions for Codex and Claude
    /// whenever the provider is signed in, expired, or still carries an account email.
    static func confirmationPrompt(
        driver: String,
        displayName: String,
        instanceId: String,
        isSignedIn: Bool,
        reauthRequired: Bool,
        authStatus: String,
        authEmail: String?,
        methods: [ProviderAuthMethodModel],
        credentialOwner: String?
    ) -> ProviderAuthConfirmationPrompt? {
        guard driver == "codex" || driver == "claudeAgent" else { return nil }
        let hasEmail = !(authEmail?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let mayInterruptExistingSession = isSignedIn || reauthRequired || authStatus == "authenticated" || hasEmail
        guard mayInterruptExistingSession else { return nil }

        if driver == "codex" && !isManagedCodex(driver: driver, methods: methods, credentialOwner: credentialOwner) {
            return ProviderAuthConfirmationPrompt(
                title: "Start a new Codex sign-in?",
                message: "Starting Codex CLI sign-in clears the current login for \(instanceId) even if you cancel."
            )
        }

        let label = displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? driver : displayName
        return ProviderAuthConfirmationPrompt(
            title: "Start a new \(label) sign-in?",
            message: "Running threads sharing this login on the server may be interrupted."
        )
    }
}

/// Authoritative state holder for `ProviderAuthSheet` backed strictly by live
/// `provider.auth.subscribe` snapshots. Mutation RPC responses (`start`, `cancel`,
/// `respond`, `complete`, `logout`, `removeMethod`) never overwrite `snapshot`, preventing
/// a late mutation response from clobbering a newer live subscription update.
struct ProviderAuthStreamState: Equatable {
    private(set) var snapshot: ProviderAuthStateModel?
    private(set) var isLiveStreamReady: Bool = false

    var liveSnapshot: ProviderAuthStateModel? {
        isLiveStreamReady ? snapshot : nil
    }

    var hasActiveFlow: Bool {
        liveSnapshot?.isActive == true
    }

    mutating func applySubscriptionSnapshot(_ next: ProviderAuthStateModel) {
        snapshot = next
        isLiveStreamReady = true
    }

    mutating func invalidate() {
        snapshot = nil
        isLiveStreamReady = false
    }

    func canSignOut(isSignedIn: Bool, canLogout: Bool) -> Bool {
        isSignedIn && canLogout && liveSnapshot != nil && !hasActiveFlow
    }
}
