import AppKit
import SwiftUI

/// Native sheet for Provider CLI installation (`provider.install.*`) and authentication (`provider.auth.*`) (#274).
struct ProviderAuthSheet: View {
    let provider: FfiProviderEntry
    var autoStartAuth: Bool = false
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var installStream = ManagedStreamController()
    @State private var authStream = ManagedStreamController()
    @State private var installState: ProviderInstallStateModel?
    @State private var authState: ProviderAuthStateModel?
    @State private var selectedMethodId: String = ""
    @State private var callbackUrlInput: String = ""
    @State private var terminalInput: String = ""
    @State private var credentialValues: [String: String] = [:]
    @State private var copiedDeviceCode = false
    @State private var isBusy = false
    @State private var actionError: String?
    @State private var confirmLogout = false
    @State private var pendingConfirmation: ProviderAuthConfirmationPrompt? = nil
    @State private var confirmUninstall = false
    @State private var didConsumeAutoStart = false
    @State private var boundEnvironmentId: String? = nil
    @State private var boundConnectionGeneration: UUID? = nil
    @State private var pendingConfirmedMethodId: String? = nil

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var liveProvider: FfiProviderEntry {
        store.providers.first(where: { $0.instanceId == provider.instanceId }) ?? provider
    }
    private var reauthRequired: Bool {
        liveProvider.isReauthRequired
    }
    private var isSignedIn: Bool {
        ProviderAuthHealth.isSignedIn(
            authStatus: liveProvider.authStatus,
            reauthRequired: reauthRequired,
            authFlowPhase: liveAuthState?.phase
        )
    }
    private var isLive: Bool {
        if case .live = store.connectionState { return true }
        return false
    }
    private var isAuthStateReady: Bool {
        authState != nil && authStream.isLiveReady
    }
    private var liveAuthState: ProviderAuthStateModel? {
        isAuthStateReady ? authState : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider().opacity(0.6)

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let disabledReason = store.providerOperateDisabledReason {
                        HStack(spacing: 8) {
                            Image(systemName: "lock.fill")
                                .foregroundStyle(theme.textSecondary)
                            Text(disabledReason)
                                .font(.system(size: 12))
                                .foregroundStyle(theme.textSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer()
                        }
                        .padding(10)
                        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(theme.borderSubtle, lineWidth: 0.75))
                    }

                    if reauthRequired {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(theme.statusDanger)
                                .padding(.top, 1)
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Authentication Expired")
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(theme.statusDangerText)
                                Text(liveProvider.reauthDetailMessage ?? "Session expired or revoked. Sign in again to resume sessions with \(liveProvider.displayName).")
                                    .font(.system(size: 12))
                                    .foregroundStyle(theme.textPrimary)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer()
                        }
                        .padding(10)
                        .background(theme.statusDanger.opacity(0.11), in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(theme.statusDanger.opacity(0.32), lineWidth: 0.75))
                    }

                    if let actionError {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(theme.statusWarning)
                            Text(actionError)
                                .font(.system(size: 12))
                                .foregroundStyle(theme.statusWarningText)
                                .textSelection(.enabled)
                            Spacer()
                        }
                        .padding(10)
                        .background(theme.statusWarning.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
                    }

                    if liveProvider.canInstall || installState != nil {
                        installSection
                    }

                    if liveProvider.canAuthenticate || liveProvider.canLogout || authState != nil || authStream.errorMsg != nil {
                        authSection
                    }
                }
                .padding(18)
            }

            Divider().opacity(0.6)
            HStack {
                Text("\(liveProvider.driver) · \(liveProvider.instanceId)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.tertiary)
                Spacer()
                Button("Done") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.regular)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .frame(width: 540, height: 520)
        .background(theme.bgApp)
        .onAppear {
            if boundConnectionGeneration == nil {
                boundEnvironmentId = store.activeProfile?.environmentId
                boundConnectionGeneration = store.connectionGeneration
            }
            startInstallStreamIfNeeded()
            syncAuthStreamForPermissions()
        }
        .onDisappear {
            installStream.stop()
            authStream.stop()
        }
        .onChange(of: store.connectionGeneration) { _, newGeneration in
            // Never retarget an open provider auth sheet to a newly switched environment.
            if let bound = boundConnectionGeneration, bound != newGeneration {
                installStream.stop()
                authStream.stop()
                dismiss()
                return
            }
            startInstallStreamIfNeeded()
            syncAuthStreamForPermissions()
        }
        .onChange(of: isLive) { _, live in
            guard boundConnectionGeneration == store.connectionGeneration,
                  boundEnvironmentId == store.activeProfile?.environmentId else { return }
            if live {
                startInstallStreamIfNeeded()
                syncAuthStreamForPermissions()
            } else {
                installStream.stop()
                authStream.stop()
                authState = nil
                confirmLogout = false
                pendingConfirmation = nil
                pendingConfirmedMethodId = nil
            }
        }
        .onChange(of: store.canOperateServerProviders) { _, _ in
            guard boundConnectionGeneration == store.connectionGeneration,
                  boundEnvironmentId == store.activeProfile?.environmentId else { return }
            syncAuthStreamForPermissions()
        }
        .alert("Sign out of \(liveProvider.displayName)?", isPresented: $confirmLogout) {
            Button("Cancel", role: .cancel) {}
            Button("Sign Out", role: .destructive) { performLogout() }
        } message: {
            Text("Stored provider credentials for \(liveProvider.instanceId) will be cleared on the server.")
        }
        .alert(
            pendingConfirmation?.title ?? "Start a new sign-in?",
            isPresented: Binding(
                get: { pendingConfirmation != nil },
                set: { if !$0 { pendingConfirmation = nil; pendingConfirmedMethodId = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) {
                pendingConfirmation = nil
                pendingConfirmedMethodId = nil
            }
            Button("Continue", role: .destructive) {
                let method = pendingConfirmedMethodId
                pendingConfirmation = nil
                pendingConfirmedMethodId = nil
                guard isAuthStateReady else { return }
                startAuth(methodId: method)
            }
        } message: {
            Text(pendingConfirmation?.message ?? "Running threads sharing this login on the server may be interrupted.")
        }
        .alert("Uninstall \(liveProvider.displayName) CLI?", isPresented: $confirmUninstall) {
            Button("Cancel", role: .cancel) {}
            Button("Uninstall", role: .destructive) { performUninstall() }
        } message: {
            Text("This removes the server-managed CLI binary for \(liveProvider.driver).")
        }
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(liveProvider.displayName)
                        .font(.system(size: 15, weight: .semibold))
                    statusPill(
                        text: liveProvider.installed ? "Installed" : "Not Installed",
                        color: liveProvider.installed ? theme.doneGreen : theme.statusWarning,
                        textColor: liveProvider.installed ? theme.statusSuccessText : theme.statusWarningText
                    )
                    if reauthRequired {
                        statusPill(
                            text: "Re-auth Required",
                            color: theme.statusDanger,
                            textColor: theme.statusDangerText
                        )
                    } else if isSignedIn {
                        statusPill(
                            text: "Signed In",
                            color: theme.doneGreen,
                            textColor: theme.statusSuccessText
                        )
                    } else if liveProvider.authStatus == "unauthenticated" {
                        statusPill(text: "Signed Out", color: .secondary, textColor: theme.textSecondary)
                    }
                }
                if let email = liveProvider.authEmail, !email.isEmpty {
                    Text(email)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button {
                store.refreshServerProviders()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 12))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help("Refresh provider status")
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
    }

    // MARK: - CLI Install Section

    private var installSection: some View {
        sectionBox("CLI Installation", icon: "arrow.down.circle") {
            let phase = installState?.phase ?? "idle"
            let active = installState?.isActive == true
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    let versionText = installState?.installedVersion ?? liveProvider.version
                    if let versionText, !versionText.isEmpty {
                        Text("Installed version: \(versionText)")
                            .font(.system(size: 12.5, weight: .medium))
                    } else {
                        Text(liveProvider.installed ? "CLI available on server" : "CLI not yet installed")
                            .font(.system(size: 12.5, weight: .medium))
                    }
                    if let source = installState?.source, !source.isEmpty {
                        Text("Source: \(source)\(installState?.executablePath.map { " · \($0)" } ?? "")")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer()
                if active {
                    Button("Cancel") { cancelInstall() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy || !store.canOperateServerProviders)
                } else {
                    if installState?.canRemove == true {
                        Button("Uninstall", role: .destructive) { confirmUninstall = true }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(isBusy || !store.canOperateServerProviders)
                    }
                    Button(liveProvider.installed ? "Reinstall / Update" : "Install CLI") {
                        startInstall()
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(isBusy || !store.canOperateServerProviders)
                }
            }

            if active {
                VStack(alignment: .leading, spacing: 4) {
                    if let frac = installState?.progressFraction {
                        ProgressView(value: frac)
                    } else {
                        ProgressView()
                            .controlSize(.small)
                    }
                    HStack {
                        Text(phase.capitalized)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.secondary)
                        Spacer()
                        if let bytes = installState?.byteProgressLabel {
                            Text(bytes)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.tertiary)
                        }
                    }
                }
                .padding(.top, 4)
            }

            if let msg = installState?.message, !msg.isEmpty {
                Text(msg)
                    .font(.system(size: 11.5))
                    .foregroundStyle(phase == "failed" ? Color.red : Color.secondary)
                    .textSelection(.enabled)
            }
        }
    }

    // MARK: - Auth Section

    private var authSection: some View {
        sectionBox("Authentication", icon: "person.badge.key") {
            let currentAuthState = liveAuthState
            let phase = currentAuthState?.phase ?? "idle"
            let active = currentAuthState?.isActive == true
            let methods = currentAuthState?.methods ?? []

            HStack(spacing: 10) {
                let authSubscriptionError = (isLive && store.canOperateServerProviders && !isAuthStateReady) ? authStream.errorMsg : nil
                VStack(alignment: .leading, spacing: 2) {
                    let statusHeadline: String = {
                        if active { return "Sign-in in progress (\(phase))…" }
                        if let authSubscriptionError, !authSubscriptionError.isEmpty {
                            return "Could not sync sign-in status"
                        }
                        if !isLive && store.canOperateServerProviders {
                            return "Waiting for server connection…"
                        }
                        if store.canOperateServerProviders && !isAuthStateReady {
                            return "Loading sign-in methods…"
                        }
                        if reauthRequired { return "Session expired or revoked. Re-authenticate to continue." }
                        if isSignedIn {
                            if let method = liveProvider.authMethodLabel {
                                return "Authenticated · \(method)"
                            }
                            return "Authenticated"
                        }
                        return "Not signed in"
                    }()
                    Text(statusHeadline)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(
                            (authSubscriptionError != nil || (reauthRequired && !active))
                                ? theme.statusDangerText
                                : theme.textPrimary
                        )
                    if let authSubscriptionError, !authSubscriptionError.isEmpty {
                        Text(authSubscriptionError)
                            .font(.system(size: 11))
                            .foregroundStyle(theme.textSecondary)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if let owner = currentAuthState?.credentialOwner {
                        Text("Credential owner: \(owner)")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                Spacer()
                if let authSubscriptionError, !authSubscriptionError.isEmpty {
                    Button("Retry") {
                        syncAuthStreamForPermissions()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isBusy || !isLive || !store.canOperateServerProviders)
                }
                if active, currentAuthState?.flowId != nil {
                    Button("Cancel") { cancelAuth() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy || !isLive || !store.canOperateServerProviders)
                } else {
                    if isSignedIn && liveProvider.canLogout && isAuthStateReady && !active {
                        Button("Sign Out", role: .destructive) { confirmLogout = true }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(isBusy || !isLive || !store.canOperateServerProviders || !isAuthStateReady || active)
                    }
                    if liveProvider.canAuthenticate {
                        Button(reauthRequired ? "Re-authenticate" : (isSignedIn ? "Reconnect" : "Sign In")) {
                            guard let readyAuthState = liveAuthState else { return }
                            let resolvedMethod = ProviderAuthReauthPolicy.resolveManualStartMethodId(
                                driver: liveProvider.driver,
                                methods: readyAuthState.methods,
                                selectedMethodId: selectedMethodId,
                                credentialOwner: readyAuthState.credentialOwner
                            )
                            requestStartAuth(methodId: resolvedMethod, currentAuthState: readyAuthState)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(reauthRequired ? theme.statusDanger : theme.accent)
                        .controlSize(.small)
                        .disabled(isBusy || !isLive || !store.canOperateServerProviders || !isAuthStateReady)
                    }
                }
            }

            if !active && !methods.isEmpty {
                Divider().opacity(0.45)
                VStack(alignment: .leading, spacing: 6) {
                    Text("Sign-In Methods")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                    ForEach(methods) { method in
                        HStack(spacing: 8) {
                            Image(systemName: selectedMethodId == method.id ? "largecircle.fill.circle" : "circle")
                                .font(.system(size: 12))
                                .foregroundStyle(selectedMethodId == method.id ? Color.accentColor : .secondary)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(method.name)
                                    .font(.system(size: 12, weight: .medium))
                                if let detail = method.accountEmail ?? method.description, !detail.isEmpty {
                                    Text(detail)
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            Spacer()
                            if method.canRemove {
                                Button {
                                    removeAuthMethod(methodId: method.id)
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.system(size: 11))
                                        .foregroundStyle(.red.opacity(0.85))
                                }
                                .buttonStyle(.plain)
                                .help("Remove saved auth method")
                                .disabled(isBusy || !store.canOperateServerProviders)
                            }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture { selectedMethodId = method.id }
                    }
                }
            }

            if let urlStr = currentAuthState?.authorizationUrl,
               let validUrl = ProviderInstanceSlug.validatedSignInURL(urlStr),
               currentAuthState?.interaction == nil,
               active {
                HStack(spacing: 8) {
                    Button {
                        NSWorkspace.shared.open(validUrl)
                    } label: {
                        Label("Open Sign-In Page", systemImage: "safari")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    Button("Copy URL") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(validUrl.absoluteString, forType: .string)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            if let interaction = currentAuthState?.interaction, let flowId = currentAuthState?.flowId {
                Divider().opacity(0.45)
                interactionView(interaction, flowId: flowId)
            }

            if let msg = currentAuthState?.message, !msg.isEmpty {
                Text(msg)
                    .font(.system(size: 11.5))
                    .foregroundStyle(phase == "failed" ? Color.red : Color.secondary)
                    .textSelection(.enabled)
            }
        }
    }

    @ViewBuilder
    private func interactionView(_ interaction: ProviderAuthInteractionModel, flowId: String) -> some View {
        switch interaction {
        case .deviceCode(_, let urlStr, let userCode):
            VStack(alignment: .leading, spacing: 8) {
                Text("Enter this verification code in your browser:")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                HStack(spacing: 10) {
                    Text(userCode)
                        .font(.system(size: 20, weight: .bold, design: .monospaced))
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: 7))
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(theme.borderDefault, lineWidth: 0.8))
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(userCode, forType: .string)
                        copiedDeviceCode = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copiedDeviceCode = false }
                    } label: {
                        Label(copiedDeviceCode ? "Copied" : "Copy Code", systemImage: copiedDeviceCode ? "checkmark" : "doc.on.doc")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    if let url = ProviderInstanceSlug.validatedSignInURL(urlStr) {
                        Button {
                            NSWorkspace.shared.open(url)
                        } label: {
                            Label("Open Browser", systemImage: "safari")
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                }
            }

        case .browser(let interactionId, let urlStr, let requiresConsent, let acceptsCallback):
            VStack(alignment: .leading, spacing: 8) {
                if let url = ProviderInstanceSlug.validatedSignInURL(urlStr) {
                    HStack(spacing: 8) {
                        Button {
                            NSWorkspace.shared.open(url)
                        } label: {
                            Label("Open Sign-In URL", systemImage: "safari")
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        Button("Copy URL") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(url.absoluteString, forType: .string)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                if requiresConsent {
                    HStack(spacing: 8) {
                        Button("Approve Browser Sign-In") {
                            respondAuth(flowId: flowId, interactionId: interactionId, response: ["type": "browser", "action": "accept"])
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(isBusy || !store.canOperateServerProviders)
                        Button("Decline", role: .destructive) {
                            respondAuth(flowId: flowId, interactionId: interactionId, response: ["type": "browser", "action": "decline"])
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy || !store.canOperateServerProviders)
                    }
                }
                if acceptsCallback {
                    let callbackPort = codexCallbackPort(from: urlStr)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(
                            liveProvider.driver == "codex"
                                ? "If you are remote and the browser stops on localhost:\(callbackPort)/auth/callback, paste that full redirect URL (including query parameters) here:"
                                : "If your browser redirects to a localhost callback URL, paste it here:"
                        )
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                        HStack(spacing: 8) {
                            TextField(
                                liveProvider.driver == "codex"
                                    ? "http://localhost:\(callbackPort)/auth/callback?code=...&state=..."
                                    : "http://localhost:.../callback?code=...",
                                text: $callbackUrlInput
                            )
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 11.5, design: .monospaced))
                                .disabled(!store.canOperateServerProviders)
                            Button("Complete") {
                                completeAuth(flowId: flowId, callbackUrl: callbackUrlInput)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(isBusy || !store.canOperateServerProviders || callbackUrlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                }
            }

        case .credentials(let interactionId, let fields):
            VStack(alignment: .leading, spacing: 8) {
                if let urlStr = liveAuthState?.authorizationUrl,
                   let validUrl = ProviderInstanceSlug.validatedSignInURL(urlStr) {
                    HStack(spacing: 8) {
                        Button {
                            NSWorkspace.shared.open(validUrl)
                        } label: {
                            Label("Open Sign-In URL", systemImage: "safari")
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        Button("Copy URL") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(validUrl.absoluteString, forType: .string)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                ForEach(fields) { field in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(field.label)
                            .font(.system(size: 11.5, weight: .medium))
                        let binding = Binding<String>(
                            get: { credentialValues[field.name] ?? "" },
                            set: { credentialValues[field.name] = $0 }
                        )
                        if field.secret {
                            SecureField(field.label, text: binding)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12))
                        } else {
                            TextField(field.label, text: binding)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12))
                        }
                    }
                }
                HStack {
                    Spacer()
                    Button(liveAuthState?.authorizationUrl != nil ? "Submit Code" : "Submit Credentials") {
                        var values: [String: String] = [:]
                        for f in fields { values[f.name] = credentialValues[f.name] ?? "" }
                        respondAuth(flowId: flowId, interactionId: interactionId, response: ["type": "credentials", "values": values])
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(isBusy || !isLive || !store.canOperateServerProviders || !isAuthStateReady)
                }
            }

        case .terminal(let interactionId, let output):
            VStack(alignment: .leading, spacing: 6) {
                ScrollView {
                    Text(output.isEmpty ? "Waiting for CLI prompt…" : output)
                        .font(.system(size: 11, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .padding(8)
                }
                .frame(height: 110)
                .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(theme.borderSubtle, lineWidth: 0.7))

                HStack(spacing: 8) {
                    TextField("Send input to CLI…", text: $terminalInput)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 11.5, design: .monospaced))
                        .disabled(!store.canOperateServerProviders)
                        .onSubmit {
                            guard store.canOperateServerProviders && !isBusy else { return }
                            sendTerminalInput(flowId: flowId, interactionId: interactionId)
                        }
                    Button("Send") { sendTerminalInput(flowId: flowId, interactionId: interactionId) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy || !store.canOperateServerProviders)
                }
            }
        }
    }

    // MARK: - Helpers & RPC Actions

    private func codexCallbackPort(from authorizationUrl: String) -> String {
        guard let components = URLComponents(string: authorizationUrl),
              let redirect = components.queryItems?.first(where: { $0.name == "redirect_uri" })?.value,
              let redirectUrl = URL(string: redirect),
              let port = redirectUrl.port else {
            return "1455"
        }
        return String(port)
    }

    private func requestStartAuth(methodId: String?, currentAuthState: ProviderAuthStateModel) {
        guard store.canOperateServerProviders else { return }
        if let prompt = ProviderAuthReauthPolicy.confirmationPrompt(
            driver: liveProvider.driver,
            displayName: liveProvider.displayName,
            instanceId: liveProvider.instanceId,
            isSignedIn: isSignedIn,
            reauthRequired: reauthRequired,
            authStatus: liveProvider.authStatus,
            authEmail: liveProvider.authEmail,
            methods: currentAuthState.methods,
            credentialOwner: currentAuthState.credentialOwner
        ) {
            pendingConfirmedMethodId = methodId
            pendingConfirmation = prompt
            return
        }
        startAuth(methodId: methodId)
    }

    /// `provider.install.subscribe` requires only `orchestration:read` on the server,
    /// so read-only sessions still observe live install status without stale progress.
    private func startInstallStreamIfNeeded() {
        guard boundConnectionGeneration == nil || boundConnectionGeneration == store.connectionGeneration,
              boundEnvironmentId == store.activeProfile?.environmentId,
              isLive,
              liveProvider.canInstall else {
            return
        }
        let payload = ProviderInstanceSlug.encodeInstancePayload(provider.instanceId)
        let transport = CoreManagedStreamTransport(core: store.core)
        let envId = boundEnvironmentId ?? store.activeProfile?.environmentId

        installStream.start(
            transport: transport,
            environmentId: envId,
            method: "provider.install.subscribe",
            payloadJson: payload
        ) { raw in
            guard boundConnectionGeneration == store.connectionGeneration,
                  boundEnvironmentId == store.activeProfile?.environmentId else { return }
            if let next = ProviderInstallStateModel.from(jsonString: raw) {
                let prevPhase = installState?.phase
                installState = next
                if next.phase == "succeeded" && prevPhase != "succeeded" {
                    store.refreshServerProviders()
                }
            }
        }
    }

    /// `provider.auth.subscribe` requires `providers:manage` on the server.
    private func syncAuthStreamForPermissions() {
        guard boundConnectionGeneration == nil || boundConnectionGeneration == store.connectionGeneration,
              boundEnvironmentId == store.activeProfile?.environmentId else {
            return
        }
        guard isLive,
              store.canOperateServerProviders,
              (liveProvider.canAuthenticate || liveProvider.canLogout) else {
            authStream.stop()
            authState = nil
            confirmLogout = false
            pendingConfirmation = nil
            pendingConfirmedMethodId = nil
            return
        }
        authState = nil
        confirmLogout = false
        pendingConfirmation = nil
        pendingConfirmedMethodId = nil
        let payload = ProviderInstanceSlug.encodeInstancePayload(provider.instanceId)
        let transport = CoreManagedStreamTransport(core: store.core)
        let envId = boundEnvironmentId ?? store.activeProfile?.environmentId

        authStream.start(
            transport: transport,
            environmentId: envId,
            method: "provider.auth.subscribe",
            payloadJson: payload,
            onClosed: { _ in
                guard boundConnectionGeneration == store.connectionGeneration,
                      boundEnvironmentId == store.activeProfile?.environmentId else { return }
                authState = nil
                confirmLogout = false
                pendingConfirmation = nil
                pendingConfirmedMethodId = nil
            }
        ) { raw in
            guard boundConnectionGeneration == store.connectionGeneration,
                  boundEnvironmentId == store.activeProfile?.environmentId else { return }
            if let next = ProviderAuthStateModel.from(jsonString: raw) {
                let prevPhase = authState?.phase
                authState = next
                if next.isActive {
                    confirmLogout = false
                }
                if selectedMethodId.isEmpty {
                    if let resolvedDefault = ProviderAuthReauthPolicy.resolveManualStartMethodId(
                        driver: liveProvider.driver,
                        methods: next.methods,
                        selectedMethodId: "",
                        credentialOwner: next.credentialOwner
                    ) {
                        selectedMethodId = resolvedDefault
                    } else if let first = next.methods.first {
                        selectedMethodId = first.id
                    }
                }
                if next.phase == "succeeded" && prevPhase != "succeeded" {
                    store.refreshServerProviders()
                }
                // Consume auto-start intent on the very first auth-state snapshot so canceling
                // an already-active flow or multi-method selection never restarts auth unexpectedly.
                if autoStartAuth && !didConsumeAutoStart {
                    didConsumeAutoStart = true
                    if !next.isActive,
                       !isSignedIn,
                       liveProvider.canAuthenticate,
                       store.canOperateServerProviders {
                        let resolution = ProviderAuthReauthPolicy.resolveAutoStartMethodId(
                            driver: liveProvider.driver,
                            methods: next.methods,
                            selectedMethodId: selectedMethodId,
                            credentialOwner: next.credentialOwner
                        )
                        if resolution.shouldStart {
                            if let resolvedId = resolution.methodId {
                                selectedMethodId = resolvedId
                            }
                            requestStartAuth(methodId: resolution.methodId, currentAuthState: next)
                        }
                    }
                }
            }
        }
    }

    private func sendTerminalInput(flowId: String, interactionId: String) {
        let line = terminalInput + "\n"
        terminalInput = ""
        respondAuth(flowId: flowId, interactionId: interactionId, response: ["type": "terminal", "data": line])
    }

    private func startInstall() {
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerInstallStart(environmentId: env, instanceId: instanceId)
        }) { raw in
            if let next = ProviderInstallStateModel.from(dict: raw) { installState = next }
        }
    }

    private func cancelInstall() {
        guard let opId = installState?.operationId else { return }
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerInstallCancel(environmentId: env, instanceId: instanceId, operationId: opId)
        }) { raw in
            if let next = ProviderInstallStateModel.from(dict: raw) { installState = next }
        }
    }

    private func performUninstall() {
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerInstallRemove(environmentId: env, instanceId: instanceId)
        }) { raw in
            if let next = ProviderInstallStateModel.from(dict: raw) { installState = next }
            store.refreshServerProviders()
        }
    }

    private func startAuth(methodId: String?) {
        guard isAuthStateReady else { return }
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerAuthStart(environmentId: env, instanceId: instanceId, methodId: methodId)
        }) { raw in
            if authStream.isLiveReady, let next = ProviderAuthStateModel.from(dict: raw) { authState = next }
        }
    }

    private func respondAuth(flowId: String, interactionId: String, response: [String: Any]) {
        guard isAuthStateReady else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: response),
              let responseJson = String(data: data, encoding: .utf8) else {
            actionError = "Could not encode provider auth response."
            return
        }
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerAuthRespond(
                environmentId: env,
                instanceId: instanceId,
                flowId: flowId,
                interactionId: interactionId,
                responseJson: responseJson
            )
        }) { raw in
            if authStream.isLiveReady, let next = ProviderAuthStateModel.from(dict: raw) { authState = next }
        }
    }

    private func completeAuth(flowId: String, callbackUrl: String) {
        guard isAuthStateReady else { return }
        let trimmed = callbackUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerAuthComplete(
                environmentId: env,
                instanceId: instanceId,
                flowId: flowId,
                callbackUrl: trimmed
            )
        }) { raw in
            callbackUrlInput = ""
            if authStream.isLiveReady, let next = ProviderAuthStateModel.from(dict: raw) { authState = next }
            store.refreshServerProviders()
        }
    }

    private func cancelAuth() {
        guard let flowId = liveAuthState?.flowId else { return }
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerAuthCancel(environmentId: env, instanceId: instanceId, flowId: flowId)
        }) { raw in
            if authStream.isLiveReady, let next = ProviderAuthStateModel.from(dict: raw) { authState = next }
        }
    }

    private func performLogout() {
        guard let readyAuthState = liveAuthState, !readyAuthState.isActive else { return }
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerAuthLogout(environmentId: env, instanceId: instanceId)
        }) { raw in
            if authStream.isLiveReady, let next = ProviderAuthStateModel.from(dict: raw) { authState = next }
            store.refreshServerProviders()
        }
    }

    private func removeAuthMethod(methodId: String) {
        guard isAuthStateReady else { return }
        let instanceId = provider.instanceId
        runTypedProviderAction({ core, env in
            try core.providerAuthRemoveMethod(environmentId: env, instanceId: instanceId, methodId: methodId)
        }) { raw in
            if authStream.isLiveReady, let next = ProviderAuthStateModel.from(dict: raw) { authState = next }
            store.refreshServerProviders()
        }
    }

    private func runTypedProviderAction(
        _ work: @escaping @Sendable (ZxczClientCore, String) throws -> String,
        onSuccess: @escaping ([String: Any]) -> Void
    ) {
        let targetEnv = boundEnvironmentId ?? store.activeProfile?.environmentId
        let gen = boundConnectionGeneration ?? store.connectionGeneration
        guard store.connectionGeneration == gen, store.activeProfile?.environmentId == targetEnv else {
            dismiss()
            return
        }
        guard store.canOperateServerProviders else {
            actionError = store.providerOperateDisabledReason ?? "Missing providers:manage permission."
            return
        }
        isBusy = true
        actionError = nil
        Task {
            do {
                let rawJson = try await store.runTypedCore(environmentId: targetEnv, on: gen, work)
                guard store.connectionGeneration == gen, store.activeProfile?.environmentId == targetEnv else { return }
                isBusy = false
                let dict = (rawJson.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
                onSuccess(dict)
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv,
                      !(error is CancellationError) else { return }
                isBusy = false
                actionError = ClientStore.friendlyError(error)
            }
        }
    }

    private func sectionBox<Content: View>(_ title: String, icon: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(title, systemImage: icon)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(.secondary)
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.75))
    }

    private func statusPill(text: String, color: Color, textColor: Color? = nil) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .medium))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
            .foregroundStyle(textColor ?? color)
    }
}

/// Native sheet for adding a custom provider instance (`server.updateSettings` `operation: "create"`).
struct AddProviderInstanceSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var selectedDriver: String = "codex"
    @State private var displayName: String = ""
    @State private var instanceId: String = ""
    @State private var didEditInstanceId = false
    @State private var enabled = true
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }
    private var existingIds: Set<String> { Set(store.providers.map(\.instanceId)) }
    private var driverChoices: [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        for d in store.providers.map(\.driver) + ["codex", "claudeAgent", "antigravity", "cursor", "opencode", "grok", "muse", "pi"] {
            if seen.insert(d).inserted { ordered.append(d) }
        }
        return ordered
    }
    private var trimmedId: String { instanceId.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var validationError: String? {
        if trimmedId.isEmpty { return "Instance ID is required." }
        if !ProviderInstanceSlug.isValid(trimmedId) {
            return "Must start with a letter and contain only letters, digits, '_' or '-' (max 64 chars)."
        }
        if existingIds.contains(trimmedId) {
            return "An instance named '\(trimmedId)' already exists."
        }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Add Provider Instance")
                .font(.system(size: 15, weight: .semibold))
            Text("Create an additional account or configuration slot for any supported provider driver.")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)

            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Driver")
                        .font(.system(size: 12, weight: .medium))
                        .frame(width: 96, alignment: .leading)
                    Picker("Driver", selection: $selectedDriver) {
                        ForEach(driverChoices, id: \.self) { driver in
                            Text(driver).tag(driver)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                }

                HStack {
                    Text("Display Name")
                        .font(.system(size: 12, weight: .medium))
                        .frame(width: 96, alignment: .leading)
                    TextField("e.g. Codex Work", text: $displayName)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12.5))
                }

                HStack {
                    Text("Instance ID")
                        .font(.system(size: 12, weight: .medium))
                        .frame(width: 96, alignment: .leading)
                    TextField("e.g. codex_work", text: $instanceId)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12, design: .monospaced))
                        .onChange(of: instanceId) { _, _ in didEditInstanceId = true }
                }

                if let validationError {
                    Text(validationError)
                        .font(.system(size: 11))
                        .foregroundStyle(.orange)
                        .padding(.leading, 102)
                }

                Toggle("Enable immediately", isOn: $enabled)
                    .font(.system(size: 12))
                    .padding(.leading, 102)
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(isSubmitting ? "Creating…" : "Create Provider") {
                    createInstance()
                }
                .buttonStyle(.borderedProminent)
                .disabled(isSubmitting || validationError != nil || !store.canManageServerProviders)
            }
            .padding(.top, 4)
        }
        .padding(18)
        .frame(width: 440)
        .background(theme.bgApp)
        .onAppear {
            if let first = driverChoices.first { selectedDriver = first }
            regenerateSlugIfNeeded()
        }
        .onChange(of: selectedDriver) { _, _ in
            didEditInstanceId = false
            regenerateSlugIfNeeded()
        }
        .onChange(of: displayName) { _, _ in
            if !didEditInstanceId { regenerateSlugIfNeeded() }
        }
    }

    private func regenerateSlugIfNeeded() {
        let derived = ProviderInstanceSlug.deriveInstanceId(
            driver: selectedDriver,
            displayName: displayName,
            existingIds: existingIds
        )
        instanceId = derived
        didEditInstanceId = false
    }

    private func createInstance() {
        guard validationError == nil else { return }
        let targetEnv = store.activeProfile?.environmentId
        let gen = store.connectionGeneration
        let payload = ProviderInstanceSlug.buildCreateMutationPayload(
            instanceId: trimmedId,
            driver: selectedDriver,
            displayName: displayName.isEmpty ? trimmedId : displayName,
            enabled: enabled
        )
        let mutationObj = payload["providerInstanceMutation"] ?? [:]
        guard let mutationData = try? JSONSerialization.data(withJSONObject: mutationObj),
              let mutationJson = String(data: mutationData, encoding: .utf8) else {
            errorMessage = "Could not encode provider instance settings."
            return
        }
        isSubmitting = true
        errorMessage = nil
        Task {
            do {
                try await store.runTypedCore(environmentId: targetEnv, on: gen) { core, env in
                    try core.mutateProviderInstanceSettings(environmentId: env, mutationJson: mutationJson)
                }
                guard store.connectionGeneration == gen, store.activeProfile?.environmentId == targetEnv else { return }
                isSubmitting = false
                store.loadServerSettings()
                store.refreshServerProviders()
                dismiss()
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv,
                      !(error is CancellationError) else { return }
                isSubmitting = false
                errorMessage = ClientStore.friendlyError(error)
            }
        }
    }
}
