import Foundation

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

// 1. Slug validation & derivation
expect(ProviderInstanceSlug.isValid("codex"), "simple driver slug must be valid")
expect(ProviderInstanceSlug.isValid("codex_work-2"), "alphanumeric with _ and - must be valid")
expect(!ProviderInstanceSlug.isValid(""), "empty slug must be invalid")
expect(!ProviderInstanceSlug.isValid("1codex"), "leading digit must be invalid")
expect(!ProviderInstanceSlug.isValid("codex work"), "space must be invalid")
expect(!ProviderInstanceSlug.isValid(String(repeating: "a", count: 65)), "slug > 64 chars must be invalid")

let derived1 = ProviderInstanceSlug.deriveInstanceId(
    driver: "codex",
    displayName: "Work Account",
    existingIds: ["codex"]
)
expect(derived1 == "codex_work_account", "expected codex_work_account, got \(derived1)")

let derived2 = ProviderInstanceSlug.deriveInstanceId(
    driver: "codex",
    displayName: "Work Account",
    existingIds: ["codex", "codex_work_account"]
)
expect(derived2 == "codex_2" && ProviderInstanceSlug.isValid(derived2), "collision must fall back to unique numbered slug, got \(derived2)")

let derivedCjk = ProviderInstanceSlug.deriveInstanceId(
    driver: "antigravity",
    displayName: "中文账号",
    existingIds: ["antigravity", "antigravity_2"]
)
expect(derivedCjk == "antigravity_3" && ProviderInstanceSlug.isValid(derivedCjk), "non-ASCII name must fall back to numbered ASCII slug, got \(derivedCjk)")

// 2. Sign-in URL validation blocks dangerous schemes
expect(ProviderInstanceSlug.validatedSignInURL("https://auth.openai.com/authorize?code=1") != nil, "https URL must be allowed")
expect(ProviderInstanceSlug.validatedSignInURL("http://127.0.0.1:1455/auth/callback") != nil, "http localhost URL must be allowed")
expect(ProviderInstanceSlug.validatedSignInURL("javascript:alert(1)") == nil, "javascript: URL must be blocked")
expect(ProviderInstanceSlug.validatedSignInURL("file:///etc/passwd") == nil, "file: URL must be blocked")
expect(ProviderInstanceSlug.validatedSignInURL("https://") == nil, "hostless URL must be blocked")

// 3. Mutation payloads match server.updateSettings wire contract
let removePayload = ProviderInstanceSlug.buildRemoveMutationPayload(instanceId: "codex_work")
let removeMut = removePayload["providerInstanceMutation"] as? [String: Any]
expect(removeMut?["operation"] as? String == "remove" && removeMut?["instanceId"] as? String == "codex_work", "remove payload mismatch")
expect((removePayload["patch"] as? [String: Any])?.isEmpty == true, "remove patch must be empty object")

let createPayload = ProviderInstanceSlug.buildCreateMutationPayload(
    instanceId: "antigravity_work",
    driver: "antigravity",
    displayName: "Antigravity Work",
    enabled: true
)
let createMut = createPayload["providerInstanceMutation"] as? [String: Any]
let createInst = createMut?["instance"] as? [String: Any]
expect(createMut?["operation"] as? String == "create" && createMut?["instanceId"] as? String == "antigravity_work", "create payload mismatch")
expect(createInst?["driver"] as? String == "antigravity" && createInst?["displayName"] as? String == "Antigravity Work" && createInst?["enabled"] as? Bool == true, "create instance fields mismatch")

// 4. ProviderAuthStateModel JSON decoding (deviceCode, browser, credentials, terminal)
let deviceCodeJson = """
{
  "instanceId": "codex_work",
  "phase": "waiting",
  "flowId": "flow-1",
  "authorizationUrl": "https://auth.openai.com/device",
  "expiresAt": null,
  "message": "Enter the code",
  "methods": [
    { "id": "chatgpt", "name": "ChatGPT", "description": "Sign in with ChatGPT", "accountEmail": "dev@example.com", "type": "agent", "canRemove": true }
  ],
  "interaction": {
    "type": "deviceCode",
    "id": "int-1",
    "url": "https://auth.openai.com/device",
    "userCode": "ABCD-1234"
  },
  "credentialOwner": "provider"
}
"""
let authDevice = ProviderAuthStateModel.from(jsonString: deviceCodeJson)
expect(authDevice != nil && authDevice!.isActive, "deviceCode auth state must decode as active")
expect(authDevice!.methods.count == 1 && authDevice!.methods[0].canRemove && authDevice!.methods[0].accountEmail == "dev@example.com", "method fields must decode")
expect(authDevice!.interaction == .deviceCode(id: "int-1", url: "https://auth.openai.com/device", userCode: "ABCD-1234"), "deviceCode interaction mismatch")

let browserJson = """
{
  "instanceId": "claude_work",
  "phase": "waiting",
  "flowId": "flow-2",
  "authorizationUrl": null,
  "expiresAt": null,
  "message": null,
  "interaction": { "type": "browser", "id": "int-2", "url": "https://claude.ai/oauth", "requiresConsent": true, "acceptsCallback": true }
}
"""
let authBrowser = ProviderAuthStateModel.from(jsonString: browserJson)
expect(authBrowser?.interaction == .browser(id: "int-2", url: "https://claude.ai/oauth", requiresConsent: true, acceptsCallback: true), "browser interaction mismatch")

let credsJson = """
{
  "instanceId": "cursor",
  "phase": "waiting",
  "flowId": "flow-3",
  "authorizationUrl": null,
  "expiresAt": null,
  "message": null,
  "interaction": { "type": "credentials", "id": "int-3", "fields": [{ "name": "apiKey", "label": "API Key", "secret": true }] }
}
"""
let authCreds = ProviderAuthStateModel.from(jsonString: credsJson)
expect(authCreds?.interaction == .credentials(id: "int-3", fields: [.init(name: "apiKey", label: "API Key", secret: true)]), "credentials interaction mismatch")

// 5. ProviderInstallStateModel JSON decoding & progress formatting
let installJson = """
{
  "driver": "codex",
  "operationId": "op-9",
  "phase": "downloading",
  "downloadedBytes": 5242880,
  "totalBytes": 10485760,
  "version": "0.105.0",
  "installedVersion": "0.104.0",
  "executablePath": "/home/dev/.t3/bin/codex",
  "source": "managed",
  "canRemove": true,
  "message": "Downloading codex 0.105.0"
}
"""
let inst = ProviderInstallStateModel.from(jsonString: installJson)
expect(inst != nil && inst!.isActive && inst!.canRemove, "install state must decode as active and removable")
expect(abs((inst!.progressFraction ?? 0) - 0.5) < 0.001, "expected 0.5 progress fraction")
expect(inst!.byteProgressLabel == "5.0 MB / 10.0 MB", "expected '5.0 MB / 10.0 MB', got \(inst!.byteProgressLabel ?? "nil")")

// 6. Web-parity provider settings list visibility
let settingsJson = """
{
  "providerInstances": {
    "codex_phi": { "driver": "codex", "enabled": true },
    "antigravity_pro": { "driver": "antigravity", "enabled": true },
    "opencode": { "driver": "opencode", "enabled": false }
  }
}
"""
let explicitIds = ProviderSettingsVisibility.explicitInstanceIds(fromServerSettingsJson: settingsJson)
expect(explicitIds == Set(["codex_phi", "antigravity_pro", "opencode"]), "explicitInstanceIds mismatch")
expect(
    ProviderSettingsVisibility.shouldDisplayInSettings(
        instanceId: "codex", driver: "codex", isDefault: true, enabled: false, explicitInstanceIds: explicitIds
    ),
    "codex default slot must always display even when disabled and unconfigured"
)
expect(
    ProviderSettingsVisibility.shouldDisplayInSettings(
        instanceId: "claudeAgent", driver: "claudeAgent", isDefault: true, enabled: false, explicitInstanceIds: explicitIds
    ),
    "claudeAgent default slot must always display even when disabled and unconfigured"
)
for unused in ["antigravity", "fx", "kiro", "muse", "pi", "grok", "cursor"] {
    expect(
        !ProviderSettingsVisibility.shouldDisplayInSettings(
            instanceId: unused, driver: unused, isDefault: true, enabled: false, explicitInstanceIds: explicitIds
        ),
        "unused disabled default driver '\(unused)' must be hidden to match Web"
    )
}
expect(
    ProviderSettingsVisibility.shouldDisplayInSettings(
        instanceId: "opencode", driver: "opencode", isDefault: true, enabled: false, explicitInstanceIds: explicitIds
    ),
    "explicitly configured default driver must remain visible"
)
expect(
    ProviderSettingsVisibility.shouldDisplayInSettings(
        instanceId: "pi", driver: "pi", isDefault: true, enabled: true, explicitInstanceIds: explicitIds
    ),
    "enabled default driver must remain visible"
)
expect(
    ProviderSettingsVisibility.shouldDisplayInSettings(
        instanceId: "antigravity_pro", driver: "antigravity", isDefault: false, enabled: false, explicitInstanceIds: []
    ),
    "custom non-default instance must remain visible"
)

// 7. Provider auth expiry detection & signature-scoped dismissals (Web/Mobile #468/#476 parity)
expect(
    ProviderAuthExpiryDetector.isAuthExpiredMessage("Your refresh_token was revoked; please sign in again."),
    "revoked refresh_token must trigger auth expiry"
)
expect(
    ProviderAuthExpiryDetector.isAuthExpiredMessage("OAuth token has expired (invalid_grant)"),
    "OAuth token expired / invalid_grant must trigger auth expiry"
)
expect(
    ProviderAuthExpiryDetector.isAuthExpiredMessage("HTTP 401 Unauthorized from upstream provider"),
    "HTTP 401 Unauthorized must trigger auth expiry"
)
expect(
    ProviderAuthExpiryDetector.isAuthExpiredMessage("Unauthorized: session expired"),
    "plain unauthorized without usage/quota context must trigger auth expiry"
)
expect(
    !ProviderAuthExpiryDetector.isAuthExpiredMessage("HTTP 429 Too Many Requests: token expired retry"),
    "429 rate-limit must not trigger auth expiry"
)
expect(
    !ProviderAuthExpiryDetector.isAuthExpiredMessage("HTTP 502 Bad Gateway while checking auth"),
    "502 gateway error must not trigger auth expiry"
)
expect(
    !ProviderAuthExpiryDetector.isAuthExpiredMessage("HTTP 403 Forbidden: organization policy blocked"),
    "403 forbidden must not trigger auth expiry"
)
expect(
    !ProviderAuthExpiryDetector.isAuthExpiredMessage("Unauthorized to read billing usage quota for this plan"),
    "unauthorized in usage/quota/billing/plan context must not trigger auth expiry"
)
expect(
    ProviderAuthExpiryDetector.expiryDetail(
        enabled: true,
        installed: true,
        authStatus: "authenticated",
        statusMessage: "authentication_error: access token expired",
        usageUnavailableMessage: nil
    ) == "authentication_error: access token expired",
    "provider statusMessage expiry must be detected even when authStatus has not flipped yet"
)
expect(
    ProviderAuthExpiryDetector.expiryDetail(
        enabled: true,
        installed: true,
        authStatus: "unauthenticated",
        statusMessage: nil,
        usageUnavailableMessage: "HTTP 401 Unauthorized"
    ) == "HTTP 401 Unauthorized",
    "unauthenticated provider with 401 usageUnavailableMessage must trigger reauth"
)
expect(
    ProviderAuthExpiryDetector.expiryDetail(
        enabled: true,
        installed: true,
        authStatus: "authenticated",
        statusMessage: nil,
        usageUnavailableMessage: "HTTP 401 Unauthorized"
    ) == nil,
    "authenticated provider with usage-only 401 must NOT trigger reauth"
)
expect(
    ProviderAuthExpiryDetector.expiryDetail(
        enabled: false,
        installed: true,
        authStatus: "unauthenticated",
        statusMessage: "invalid_grant",
        usageUnavailableMessage: nil
    ) == nil,
    "disabled provider must never trigger reauth banner"
)
expect(
    ProviderAuthExpiryDetector.expiryDetail(
        enabled: true,
        installed: true,
        authStatus: "authenticated",
        statusMessage: nil,
        usageUnavailableMessage: nil,
        paneError: "Session expired; please re-authenticate"
    ) == "Session expired; please re-authenticate",
    "active paneError with session expired must trigger reauth"
)

var dismissals = ProviderAuthExpiryDismissals()
let sig1 = ProviderAuthExpiryDetector.failureSignature(authStatus: "unauthenticated", detail: "invalid_grant")
let sig2 = ProviderAuthExpiryDetector.failureSignature(authStatus: "unauthenticated", detail: "HTTP 401 Unauthorized")
expect(!dismissals.isDismissed(environmentId: "env-1", threadId: "t-1", instanceId: "codex", signature: sig1), "fresh signature must not be dismissed")
dismissals.dismiss(environmentId: "env-1", threadId: "t-1", instanceId: "codex", signature: sig1)
expect(dismissals.isDismissed(environmentId: "env-1", threadId: "t-1", instanceId: "codex", signature: sig1), "dismissed signature must stay dismissed")
expect(!dismissals.isDismissed(environmentId: "env-1", threadId: "t-1", instanceId: "codex", signature: sig2), "new failure signature must reappear")
expect(!dismissals.isDismissed(environmentId: "env-1", threadId: "t-2", instanceId: "codex", signature: sig1), "dismissal must be scoped per thread")

print("ProviderSetup slug validation, mutation payloads, auth/install decoding, visibility, and auth expiry checks passed.")
