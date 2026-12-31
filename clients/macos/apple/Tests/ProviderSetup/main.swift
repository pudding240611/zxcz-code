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

// 7. Managed Codex auto-start method resolution & Codex/Claude confirmation policy (#468 parity)
let managedCodexMethods = [
    ProviderAuthMethodModel(id: "chatgpt", name: "ChatGPT", description: nil, accountEmail: "dev@example.com", type: "agent", canRemove: false),
    ProviderAuthMethodModel(id: "chatgpt-change-account", name: "Use a different account", description: nil, accountEmail: nil, type: "agent", canRemove: false),
]
let managedAuto = ProviderAuthReauthPolicy.resolveAutoStartMethodId(
    driver: "codex", methods: managedCodexMethods, selectedMethodId: "", credentialOwner: "server"
)
expect(managedAuto.shouldStart && managedAuto.methodId == "chatgpt", "managed Codex quick re-auth must default to 'chatgpt' even with multiple methods")
let managedManualDefault = ProviderAuthReauthPolicy.resolveManualStartMethodId(
    driver: "codex", methods: managedCodexMethods, selectedMethodId: "", credentialOwner: "server"
)
expect(managedManualDefault == "chatgpt", "managed Codex manual start with empty selection must default to 'chatgpt'")
let managedManualChange = ProviderAuthReauthPolicy.resolveManualStartMethodId(
    driver: "codex", methods: managedCodexMethods, selectedMethodId: "chatgpt-change-account", credentialOwner: "server"
)
expect(managedManualChange == "chatgpt-change-account", "managed Codex manual start must respect explicit account-switch method selection")

let multiNonCodex = [
    ProviderAuthMethodModel(id: "oauth", name: "OAuth", description: nil, accountEmail: nil, type: "agent", canRemove: false),
    ProviderAuthMethodModel(id: "apikey", name: "API Key", description: nil, accountEmail: nil, type: "agent", canRemove: false),
]
let multiAuto = ProviderAuthReauthPolicy.resolveAutoStartMethodId(
    driver: "claudeAgent", methods: multiNonCodex, selectedMethodId: "", credentialOwner: "provider"
)
expect(!multiAuto.shouldStart && multiAuto.methodId == nil, "non-Codex multi-method provider must wait for explicit user method selection")

let managedCodexConfirm = ProviderAuthReauthPolicy.confirmationPrompt(
    driver: "codex", displayName: "Codex", instanceId: "codex",
    isSignedIn: false, reauthRequired: true, authStatus: "unauthenticated", authEmail: nil,
    methods: managedCodexMethods, credentialOwner: "server"
)
expect(managedCodexConfirm != nil && managedCodexConfirm!.message.contains("Running threads sharing this login"), "managed Codex re-auth must show shared-session interruption warning instead of local CLI clear copy")

let cliCodexConfirm = ProviderAuthReauthPolicy.confirmationPrompt(
    driver: "codex", displayName: "Codex", instanceId: "codex_cli",
    isSignedIn: false, reauthRequired: true, authStatus: "unauthenticated", authEmail: nil,
    methods: [], credentialOwner: "provider"
)
expect(cliCodexConfirm != nil && cliCodexConfirm!.message.contains("clears the current login"), "CLI Codex re-auth must warn about clearing current login")

let claudeEmailConfirm = ProviderAuthReauthPolicy.confirmationPrompt(
    driver: "claudeAgent", displayName: "Claude", instanceId: "claudeAgent",
    isSignedIn: false, reauthRequired: false, authStatus: "unauthenticated", authEmail: "dev@example.com",
    methods: [], credentialOwner: "provider"
)
expect(claudeEmailConfirm != nil && claudeEmailConfirm!.message.contains("Running threads sharing this login"), "Claude with non-empty authEmail must require interruption confirmation")

let freshClaudeConfirm = ProviderAuthReauthPolicy.confirmationPrompt(
    driver: "claudeAgent", displayName: "Claude", instanceId: "claudeAgent",
    isSignedIn: false, reauthRequired: false, authStatus: "unauthenticated", authEmail: nil,
    methods: [], credentialOwner: "provider"
)
expect(freshClaudeConfirm == nil, "fresh unauthenticated Claude without email needs no interruption confirmation")

// 8. Authoritative subscription-only ProviderAuthStreamState & Sign-Out gating
do {
    var streamState = ProviderAuthStreamState()
    expect(streamState.liveSnapshot == nil && !streamState.canSignOut(isSignedIn: true, canLogout: true), "unready auth stream must block sign-out")

    let idleSnap = ProviderAuthStateModel(
        instanceId: "codex", phase: "idle", flowId: nil, authorizationUrl: nil,
        expiresAt: nil, message: nil, methods: managedCodexMethods, interaction: nil, credentialOwner: "server"
    )
    streamState.applySubscriptionSnapshot(idleSnap)
    expect(streamState.liveSnapshot == idleSnap && !streamState.hasActiveFlow, "idle live snapshot should mark stream ready")
    expect(streamState.canSignOut(isSignedIn: true, canLogout: true), "ready idle stream should allow sign-out")

    let activeFlowB = ProviderAuthStateModel(
        instanceId: "codex", phase: "waiting", flowId: "flow-b", authorizationUrl: "https://example.com/auth",
        expiresAt: nil, message: nil, methods: managedCodexMethods, interaction: nil, credentialOwner: "server"
    )
    streamState.applySubscriptionSnapshot(activeFlowB)
    expect(streamState.hasActiveFlow && !streamState.canSignOut(isSignedIn: true, canLogout: true), "active flow from live subscription must block sign-out")

    streamState.invalidate()
    expect(streamState.liveSnapshot == nil && !streamState.hasActiveFlow && !streamState.canSignOut(isSignedIn: true, canLogout: true), "invalidated stream must keep sign-out blocked until fresh snapshot arrives")
}

print("ProviderSetup slug validation, mutation payloads, auth/install decoding, visibility, stream authority, and re-auth confirmation checks passed.")
