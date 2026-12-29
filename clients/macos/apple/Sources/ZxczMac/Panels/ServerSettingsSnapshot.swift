import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif

struct DecodedServerSettings: Equatable, Sendable {
    static let empty = DecodedServerSettings()

    private let bools: [String: Bool]
    private let strings: [String: String]
    private let ints: [String: Int]
    private let nestedBools: [String: [String: Bool]]
    private let nestedStrings: [String: [String: String]]

    init(
        bools: [String: Bool] = [:],
        strings: [String: String] = [:],
        ints: [String: Int] = [:],
        nestedBools: [String: [String: Bool]] = [:],
        nestedStrings: [String: [String: String]] = [:]
    ) {
        self.bools = bools
        self.strings = strings
        self.ints = ints
        self.nestedBools = nestedBools
        self.nestedStrings = nestedStrings
    }

    static func decode(json raw: String?) -> DecodedServerSettings {
        guard let raw,
              let data = raw.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .empty
        }
        var bools: [String: Bool] = [:]
        var strings: [String: String] = [:]
        var ints: [String: Int] = [:]
        var nestedBools: [String: [String: Bool]] = [:]
        var nestedStrings: [String: [String: String]] = [:]
        for (key, value) in dict {
            if let boolValue = Self.exactBool(value) {
                bools[key] = boolValue
            } else if let intValue = value as? Int {
                ints[key] = intValue
            } else if let stringValue = value as? String {
                strings[key] = stringValue
            } else if let nested = value as? [String: Any] {
                var childBools: [String: Bool] = [:]
                var childStrings: [String: String] = [:]
                for (nestedKey, nestedValue) in nested {
                    if let boolValue = Self.exactBool(nestedValue) {
                        childBools[nestedKey] = boolValue
                    } else if let stringValue = nestedValue as? String {
                        childStrings[nestedKey] = stringValue
                    }
                }
                if !childBools.isEmpty {
                    nestedBools[key] = childBools
                }
                if !childStrings.isEmpty {
                    nestedStrings[key] = childStrings
                }
            }
        }
        return DecodedServerSettings(
            bools: bools,
            strings: strings,
            ints: ints,
            nestedBools: nestedBools,
            nestedStrings: nestedStrings
        )
    }

    // JSONSerialization boxes both Bool and numeric values as NSNumber on Darwin.
    private static func exactBool(_ value: Any) -> Bool? {
        #if canImport(CoreFoundation)
        guard let number = value as? NSNumber,
              CFGetTypeID(number as CFTypeRef) == CFBooleanGetTypeID() else {
            return nil
        }
        return number.boolValue
        #else
        return value as? Bool
        #endif
    }

    func bool(_ key: String, fallback: Bool) -> Bool {
        bools[key] ?? fallback
    }

    func string(_ key: String, fallback: String) -> String {
        strings[key] ?? fallback
    }

    func optionalString(_ key: String) -> String? {
        strings[key]
    }

    func int(_ key: String) -> Int? {
        ints[key]
    }

    func nestedBool(_ parent: String, key: String, fallback: Bool) -> Bool {
        nestedBools[parent]?[key] ?? fallback
    }

    func nestedString(_ parent: String, key: String) -> String? {
        nestedStrings[parent]?[key]
    }
}

struct ServerSettingsCache: Equatable, Sendable {
    private(set) var rawJson: String?
    private(set) var decoded: DecodedServerSettings = .empty
    private(set) var decodeCount: UInt64 = 0

    @discardableResult
    mutating func store(json: String?, predecoded: DecodedServerSettings? = nil) -> Bool {
        guard rawJson != json else { return false }
        rawJson = json
        if let json {
            decoded = predecoded ?? DecodedServerSettings.decode(json: json)
            decodeCount &+= 1
        } else {
            decoded = .empty
        }
        return true
    }

    mutating func clear() {
        rawJson = nil
        decoded = .empty
    }
}

// MARK: - Provider Auth Health & Re-authentication (#468 parity)

enum ProviderAuthStatusKind: String, Equatable, Sendable {
    case disabled
    case ready
    case warning
    case error
    case neutral
}

struct ProviderAuthSummary: Equatable, Sendable {
    let statusKind: ProviderAuthStatusKind
    let headline: String
    let detail: String?
    let reauthRequired: Bool
    let needsSignIn: Bool
    let isSignedIn: Bool
    let actionTitle: String?
}

struct ThreadProviderAuthNotice: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case reauthRequired
        case unauthenticated
    }

    let instanceId: String
    let displayName: String
    let kind: Kind
    let headline: String
    let detail: String?
    let canAuthenticate: Bool
    let dismissSignature: String
}

enum ProviderAuthHealth {
    private static let nonAuthHttpOrGatewayPatterns: [NSRegularExpression] = compilePatterns([
        #"\b(?:http[\s]+)?(?:403|429|5\d\d)\b"#,
        #"\bforbidden\b"#,
        #"\bservice[\s]+unavailable\b"#,
        #"\bbad[\s]+gateway\b"#,
        #"\bgateway[\s]+timeout\b"#,
    ])

    private static let authExpiredPatterns: [NSRegularExpression] = compilePatterns([
        #"refresh[\s_-]*token[\s_-]*(?:was[\s_-]*)?(?:revoked|expired|invalidated|reused|invalid)"#,
        #"\binvalid_grant\b"#,
        #"\binvalid_refresh_token\b"#,
        #"\b(?:oauth[\s_-]*|access[\s_-]*|id[\s_-]*)?token[\s_-]*(?:has[\s_-]*)?expired\b"#,
        #"\bsession[\s_-]*(?:has[\s_-]*)?expired\b"#,
        #"\bauthentication_error\b"#,
        #"\b(?:http[\s]+)?401\b(?:\s+unauthorized)?"#,
        #"\bauthentication[\s]+expired[\s]+or[\s]+was[\s]+revoked\b"#,
    ])

    private static let unauthorizedPattern: NSRegularExpression = compilePattern(#"\bunauthorized\b"#)
    private static let usagePermissionContextPattern: NSRegularExpression = compilePattern(
        #"\b(?:usage|quota|billing|plan|permission|scope)\b"#
    )

    private static func compilePattern(_ pattern: String) -> NSRegularExpression {
        // Compile once at static init; patterns are constant literals verified by unit tests.
        try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
    }

    private static func compilePatterns(_ patterns: [String]) -> [NSRegularExpression] {
        patterns.map(compilePattern)
    }

    private static func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, options: [], range: range) != nil
    }

    static func isAuthExpiredMessage(_ message: String?) -> Bool {
        guard let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return false
        }
        if nonAuthHttpOrGatewayPatterns.contains(where: { matches($0, in: trimmed) }) {
            return false
        }
        if authExpiredPatterns.contains(where: { matches($0, in: trimmed) }) {
            return true
        }
        return matches(unauthorizedPattern, in: trimmed)
            && !matches(usagePermissionContextPattern, in: trimmed)
    }

    static func isAntigravitySignInUnchecked(
        driver: String,
        installed: Bool,
        status: String,
        authStatus: String,
        authType: String?
    ) -> Bool {
        guard driver == "antigravity",
              installed,
              status == "warning",
              authStatus == "unknown" else {
            return false
        }
        guard let authType = authType?.trimmingCharacters(in: .whitespacesAndNewlines), !authType.isEmpty else {
            return true
        }
        return authType == "oauth-personal" || authType == "oauth-business"
    }

    static func isReauthRequired(
        enabled: Bool,
        installed: Bool,
        authStatus: String,
        message: String?,
        usageUnavailableMessage: String?
    ) -> Bool {
        guard enabled, installed else { return false }
        if isAuthExpiredMessage(message) {
            return true
        }
        return authStatus == "unauthenticated" && isAuthExpiredMessage(usageUnavailableMessage)
    }

    static func isSignedIn(
        authStatus: String,
        reauthRequired: Bool,
        authFlowPhase: String? = nil
    ) -> Bool {
        guard !reauthRequired else { return false }
        return authStatus == "authenticated"
            || (authStatus == "unknown" && authFlowPhase == "succeeded")
    }

    static func authMethodLabel(authType: String?, authLabel: String?) -> String? {
        let trimmedType = authType?.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedType == "customEndpoint" {
            return "Custom API endpoint"
        }
        if let trimmedLabel = authLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedLabel.isEmpty {
            return trimmedLabel
        }
        if let trimmedType, !trimmedType.isEmpty {
            return trimmedType
        }
        return nil
    }

    static func detailMessage(message: String?, usageUnavailableMessage: String?, reauthRequired: Bool) -> String? {
        if let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            return trimmed
        }
        if reauthRequired,
           let usageMsg = usageUnavailableMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
           !usageMsg.isEmpty {
            return usageMsg
        }
        return nil
    }

    static func statusKind(
        driver: String,
        enabled: Bool,
        installed: Bool,
        status: String,
        authStatus: String,
        authType: String?,
        message: String?,
        usageUnavailableMessage: String?
    ) -> ProviderAuthStatusKind {
        if !enabled || status == "disabled" { return .disabled }
        if isReauthRequired(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        ) {
            return .error
        }
        if isAntigravitySignInUnchecked(
            driver: driver,
            installed: installed,
            status: status,
            authStatus: authStatus,
            authType: authType
        ) {
            return .neutral
        }
        switch status.lowercased() {
        case "ready", "ok", "available": return .ready
        case "warning", "degraded": return .warning
        case "disabled": return .disabled
        default: return .error
        }
    }

    static func summary(
        driver: String,
        enabled: Bool,
        installed: Bool,
        status: String,
        authStatus: String,
        authType: String?,
        authLabel: String?,
        message: String?,
        usageUnavailableMessage: String?,
        canAuthenticate: Bool,
        canInstall: Bool,
        canLogout: Bool
    ) -> ProviderAuthSummary {
        let reauth = isReauthRequired(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        )
        let kind = statusKind(
            driver: driver,
            enabled: enabled,
            installed: installed,
            status: status,
            authStatus: authStatus,
            authType: authType,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        )
        let methodLabel = authMethodLabel(authType: authType, authLabel: authLabel)
        let signedIn = enabled && isSignedIn(authStatus: authStatus, reauthRequired: reauth)
        let needsSignIn = enabled && installed && canAuthenticate && (reauth || authStatus == "unauthenticated")
        let supportsSetup = canAuthenticate || canInstall || canLogout
        let actionTitle: String? = {
            if !installed && canInstall { return "Install" }
            if reauth && canAuthenticate { return "Re-authenticate" }
            if authStatus == "unauthenticated" && canAuthenticate { return "Sign In" }
            return supportsSetup ? "Setup" : nil
        }()
        let trimmedMessage = message?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyMessage = (trimmedMessage?.isEmpty == false) ? trimmedMessage : nil
        let trimmedUsage = usageUnavailableMessage?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyUsage = (trimmedUsage?.isEmpty == false) ? trimmedUsage : nil

        if !enabled || status == "disabled" {
            return ProviderAuthSummary(
                statusKind: .disabled,
                headline: "Disabled",
                detail: nonEmptyMessage ?? "This provider is installed but disabled for new sessions.",
                reauthRequired: false,
                needsSignIn: false,
                isSignedIn: false,
                actionTitle: actionTitle
            )
        }
        if !installed {
            return ProviderAuthSummary(
                statusKind: kind,
                headline: "Not installed",
                detail: nonEmptyMessage ?? "CLI not detected on PATH.",
                reauthRequired: false,
                needsSignIn: false,
                isSignedIn: false,
                actionTitle: actionTitle
            )
        }
        if reauth {
            return ProviderAuthSummary(
                statusKind: .error,
                headline: methodLabel.map { "Re-authentication required · \($0)" } ?? "Re-authentication required",
                detail: nonEmptyMessage ?? nonEmptyUsage ?? "Session expired or revoked. Sign in again.",
                reauthRequired: true,
                needsSignIn: needsSignIn,
                isSignedIn: false,
                actionTitle: actionTitle
            )
        }
        if authStatus == "unauthenticated" {
            return ProviderAuthSummary(
                statusKind: kind,
                headline: methodLabel.map { "Not authenticated · \($0)" } ?? "Not authenticated",
                detail: nonEmptyMessage,
                reauthRequired: false,
                needsSignIn: needsSignIn,
                isSignedIn: false,
                actionTitle: actionTitle
            )
        }
        if isAntigravitySignInUnchecked(
            driver: driver,
            installed: installed,
            status: status,
            authStatus: authStatus,
            authType: authType
        ) {
            return ProviderAuthSummary(
                statusKind: .neutral,
                headline: "Installed · Sign-in not checked",
                detail: nonEmptyMessage,
                reauthRequired: false,
                needsSignIn: false,
                isSignedIn: false,
                actionTitle: actionTitle
            )
        }
        if status.lowercased() == "warning" || status.lowercased() == "degraded" {
            return ProviderAuthSummary(
                statusKind: .warning,
                headline: "Needs attention",
                detail: nonEmptyMessage ?? "The provider is installed, but the server could not fully verify it.",
                reauthRequired: false,
                needsSignIn: false,
                isSignedIn: signedIn,
                actionTitle: actionTitle
            )
        }
        if kind == .error {
            return ProviderAuthSummary(
                statusKind: .error,
                headline: "Unavailable",
                detail: nonEmptyMessage ?? "The provider failed its startup checks.",
                reauthRequired: false,
                needsSignIn: false,
                isSignedIn: false,
                actionTitle: actionTitle
            )
        }
        if authStatus == "authenticated" {
            return ProviderAuthSummary(
                statusKind: .ready,
                headline: methodLabel.map { "Authenticated · \($0)" } ?? "Authenticated",
                detail: nonEmptyMessage,
                reauthRequired: false,
                needsSignIn: false,
                isSignedIn: true,
                actionTitle: actionTitle
            )
        }
        return ProviderAuthSummary(
            statusKind: .ready,
            headline: "Available",
            detail: nonEmptyMessage,
            reauthRequired: false,
            needsSignIn: false,
            isSignedIn: false,
            actionTitle: actionTitle
        )
    }

    static func threadAuthNotice(
        instanceId: String,
        displayName: String,
        enabled: Bool,
        installed: Bool,
        authStatus: String,
        message: String?,
        usageUnavailableMessage: String?,
        canAuthenticate: Bool
    ) -> ThreadProviderAuthNotice? {
        guard enabled, installed else { return nil }
        if isReauthRequired(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        ) {
            let detail = detailMessage(
                message: message,
                usageUnavailableMessage: usageUnavailableMessage,
                reauthRequired: true
            ) ?? "Session expired or revoked. Sign in again."
            return ThreadProviderAuthNotice(
                instanceId: instanceId,
                displayName: displayName,
                kind: .reauthRequired,
                headline: "\(displayName) authentication expired",
                detail: detail,
                canAuthenticate: canAuthenticate,
                dismissSignature: "reauth::\(instanceId)::\(detail)"
            )
        }
        if authStatus == "unauthenticated" && canAuthenticate {
            let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines)
            let detail = (trimmed?.isEmpty == false) ? trimmed : nil
            return ThreadProviderAuthNotice(
                instanceId: instanceId,
                displayName: displayName,
                kind: .unauthenticated,
                headline: "\(displayName) is not signed in",
                detail: detail,
                canAuthenticate: true,
                dismissSignature: "unauth::\(instanceId)::\(detail ?? "")"
            )
        }
        return nil
    }

    /// Suppresses duplicate pane-level auth-expiry error banners only when the pane error's frozen
    /// origin provider matches the thread's currently surfaced provider auth notice.
    static func shouldDeduplicateAuthExpiryPaneError(
        paneError: String?,
        paneErrorOriginProviderId: String?,
        threadProviderNotice: ThreadProviderAuthNotice?
    ) -> Bool {
        guard let threadProviderNotice,
              let paneErrorOriginProviderId,
              paneErrorOriginProviderId == threadProviderNotice.instanceId,
              isAuthExpiredMessage(paneError) else {
            return false
        }
        return true
    }

    /// Returns true only when a provider is enabled, installed, authenticated, and free of re-auth errors.
    static func isHealthyAuthenticated(
        enabled: Bool,
        installed: Bool,
        authStatus: String,
        message: String?,
        usageUnavailableMessage: String?
    ) -> Bool {
        guard enabled, installed, authStatus == "authenticated" else { return false }
        return !isReauthRequired(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        )
    }

    /// True only when an enabled, installed provider is explicitly in an auth failure/unauthenticated state.
    /// Disabled or uninstalled providers are NOT auth failures, so disable -> enable never masquerades as recovery.
    static func isExplicitAuthFailureState(
        enabled: Bool,
        installed: Bool,
        authStatus: String,
        message: String?,
        usageUnavailableMessage: String?
    ) -> Bool {
        guard enabled, installed else { return false }
        if isReauthRequired(
            enabled: enabled,
            installed: installed,
            authStatus: authStatus,
            message: message,
            usageUnavailableMessage: usageUnavailableMessage
        ) {
            return true
        }
        return authStatus == "unauthenticated"
    }

    /// Automatically clears stale auth-expiry pane errors only when the exact same origin
    /// `providerInstanceId` transitions from an explicit auth failure state to a healthy authenticated state.
    /// Disabling/re-enabling the provider or switching the thread to another provider must NOT clear the error.
    static func shouldAutoClearPaneErrorOnRecovery(
        paneError: String?,
        errorBoundProviderInstanceId: String?,
        currentProviderInstanceId: String?,
        wasExplicitAuthFailure: Bool,
        isNowHealthyAuthenticated: Bool
    ) -> Bool {
        guard let errorBoundProviderInstanceId,
              !errorBoundProviderInstanceId.isEmpty,
              errorBoundProviderInstanceId == currentProviderInstanceId,
              wasExplicitAuthFailure,
              isNowHealthyAuthenticated,
              isAuthExpiredMessage(paneError) else {
            return false
        }
        return true
    }

    /// Matches provider displayName, instanceId, or driver in model-picker search so expired or
    /// model-less providers remain discoverable with their re-authentication action.
    static func providerMatchesSearchQuery(
        query: String,
        displayName: String,
        instanceId: String,
        driver: String
    ) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return false }
        return displayName.lowercased().contains(q)
            || instanceId.lowercased().contains(q)
            || driver.lowercased().contains(q)
    }
}

/// Freezes the originating `(visitId, errorText, originProviderInstanceId)` when a pane-level
/// auth-expiry error first appears so switching the thread's model never rebinds the old error
/// to a different provider, and disable -> enable never masquerades as auth recovery.
struct BoundPaneAuthErrorState: Equatable, Sendable {
    let visitId: UInt64?
    let errorText: String
    let originProviderInstanceId: String
    var observedExplicitAuthFailure: Bool

    static func capture(
        paneError: String?,
        visitId: UInt64?,
        originProviderInstanceId: String?,
        originIsExplicitAuthFailure: Bool
    ) -> BoundPaneAuthErrorState? {
        guard let paneError,
              ProviderAuthHealth.isAuthExpiredMessage(paneError),
              let originProviderInstanceId,
              !originProviderInstanceId.isEmpty else {
            return nil
        }
        return BoundPaneAuthErrorState(
            visitId: visitId,
            errorText: paneError,
            originProviderInstanceId: originProviderInstanceId,
            observedExplicitAuthFailure: originIsExplicitAuthFailure
        )
    }

    /// Evaluates an update for the frozen `originProviderInstanceId`.
    /// Disabling or uninstalling the provider resets `observedExplicitAuthFailure` so a later
    /// re-enable reporting `authenticated` cannot masquerade as an in-place re-authentication recovery.
    /// Returns `true` iff the pane error should now be auto-cleared.
    mutating func evaluateOriginUpdate(
        originProviderId: String?,
        isEnabled: Bool,
        isInstalled: Bool,
        isExplicitAuthFailure: Bool,
        isHealthyAuthenticated: Bool
    ) -> Bool {
        guard originProviderId == originProviderInstanceId else { return false }
        if !isEnabled || !isInstalled {
            observedExplicitAuthFailure = false
            return false
        }
        if isExplicitAuthFailure {
            observedExplicitAuthFailure = true
            return false
        }
        return ProviderAuthHealth.shouldAutoClearPaneErrorOnRecovery(
            paneError: errorText,
            errorBoundProviderInstanceId: originProviderInstanceId,
            currentProviderInstanceId: originProviderId,
            wasExplicitAuthFailure: observedExplicitAuthFailure,
            isNowHealthyAuthenticated: isHealthyAuthenticated
        )
    }
}
