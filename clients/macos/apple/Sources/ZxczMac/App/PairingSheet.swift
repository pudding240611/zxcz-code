import SwiftUI

struct PairingSheet: View {
    let presentation: UUID
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    @State private var serverUrl: String = "https://"
    @State private var cfClientId: String = ""
    @State private var cfClientSecret: String = ""
    @State private var pairingToken: String = ""
    @State private var deviceLabel: String = Host.current().localizedName ?? "MacBook"
    @State private var useDpop: Bool = true
    @State private var descriptor: FfiServerDescriptor?
    @State private var statusMessage: String?
    @State private var isBusy: Bool = false
    @State private var work: Task<Void, Never>?

    private var cfIdOrNil: String? {
        let t = cfClientId.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    private var cfSecretOrNil: String? {
        let t = cfClientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                        .fill(theme.bgSubtle)
                        .frame(width: 26, height: 26)
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.sm, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                    Image(systemName: "network")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.textSecondary)
                }
                Text("Connect to zxcz Code")
                    .font(AppTypography.windowTitle)
                    .foregroundStyle(theme.textPrimary)
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(theme.surface)

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            Form {
                Section("Server (Public HTTPS)") {
                    TextField("Server URL", text: $serverUrl, prompt: Text("https://code.example.com"))
                    TextField("CF-Access-Client-Id (optional)", text: $cfClientId)
                    SecureField("CF-Access-Client-Secret (optional)", text: $cfClientSecret)
                }

                Section("Pairing") {
                    TextField("One-Time Pairing Token", text: $pairingToken, prompt: Text("Run `t3 pair` on server"))
                    TextField("Device Label", text: $deviceLabel)
                    Toggle("Renewable DPoP Session (Recommended)", isOn: $useDpop)
                }
            }
            .formStyle(.grouped)
            .scrollContentBackground(.hidden)
            .background(theme.canvas)
            .disabled(isBusy)

            if let desc = descriptor {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(theme.statusSuccess)
                    Text("\(desc.label) · v\(desc.serverVersion) · protocol v\(desc.orchestrationProtocolVersion ?? 0)")
                        .font(AppTypography.callout)
                        .foregroundStyle(theme.textPrimary)
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }

            if let msg = statusMessage {
                Text(msg)
                    .font(AppTypography.callout)
                    .foregroundStyle(theme.statusDangerText)
                    .textSelection(.enabled)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }

            Rectangle().fill(theme.hairlineBorder).frame(height: 0.75)

            HStack {
                Button("Test Connection") {
                    run(.inspect)
                }
                .buttonStyle(.bordered)
                .disabled(isBusy || serverUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Spacer()

                Button("Cancel") {
                    work?.cancel()
                    guard store.pairingPresentation == presentation else { return }
                    dismiss()
                }
                .buttonStyle(.bordered)
                .keyboardShortcut(.cancelAction)

                Button("Pair & Connect") {
                    run(.pair)
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(isBusy || pairingToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(theme.surface)
        }
        .frame(width: 490)
        .background(theme.canvas)
        .tint(theme.accent)
        .onDisappear { work?.cancel() }
    }

    private enum Action { case inspect, pair }

    private func run(_ action: Action) {
        guard !isBusy, let attempt = store.reservePairing(on: presentation) else { return }
        isBusy = true
        statusMessage = nil
        let url = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let tok = pairingToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = deviceLabel, dpop = useDpop, cfId = cfIdOrNil, cfSecret = cfSecretOrNil
        work = Task {
            defer { isBusy = false }
            do {
                switch action {
                case .inspect:
                    let desc = try await store.inspectServer(on: attempt, url: url, cfClientId: cfId, cfClientSecret: cfSecret)
                    guard store.isCurrentPairing(attempt) else { return }
                    descriptor = desc
                case .pair:
                    try await store.pairAndConnect(on: attempt, url: url, pairingToken: tok, label: label,
                                                   useDpop: dpop, cfClientId: cfId, cfClientSecret: cfSecret)
                }
            } catch {
                guard store.isCurrentPairing(attempt) else { return }
                if case .inspect = action { descriptor = nil }
                statusMessage = error.localizedDescription
            }
        }
    }
}
