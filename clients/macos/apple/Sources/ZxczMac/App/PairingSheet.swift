import SwiftUI

struct PairingSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var serverUrl: String = "https://"
    @State private var cfClientId: String = ""
    @State private var cfClientSecret: String = ""
    @State private var pairingToken: String = ""
    @State private var deviceLabel: String = Host.current().localizedName ?? "MacBook"
    @State private var useDpop: Bool = true
    @State private var descriptor: FfiServerDescriptor?
    @State private var statusMessage: String?
    @State private var isBusy: Bool = false

    private var cfIdOrNil: String? {
        let t = cfClientId.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    private var cfSecretOrNil: String? {
        let t = cfClientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Connect to zxcz Code")
                .font(.title2.bold())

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

            if let desc = descriptor {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                    Text("\(desc.label) · v\(desc.serverVersion) · protocol v\(desc.orchestrationProtocolVersion ?? 0)")
                        .font(.callout)
                }
                .padding(.horizontal, 4)
            }

            if let msg = statusMessage {
                Text(msg)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                    .padding(.horizontal, 4)
            }

            HStack {
                Button("Test Connection") {
                    testConnection()
                }
                .disabled(isBusy || serverUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Spacer()

                Button("Cancel") {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)

                Button("Pair & Connect") {
                    pair()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(isBusy || pairingToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 480)
    }

    private func testConnection() {
        isBusy = true
        statusMessage = nil
        let url = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                let desc = try await store.inspectServer(
                    url: url,
                    cfClientId: cfIdOrNil,
                    cfClientSecret: cfSecretOrNil
                )
                descriptor = desc
            } catch {
                descriptor = nil
                statusMessage = error.localizedDescription
            }
            isBusy = false
        }
    }

    private func pair() {
        isBusy = true
        statusMessage = nil
        let url = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let tok = pairingToken.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                try await store.pairAndConnect(
                    url: url,
                    pairingToken: tok,
                    label: deviceLabel,
                    useDpop: useDpop,
                    cfClientId: cfIdOrNil,
                    cfClientSecret: cfSecretOrNil
                )
                dismiss()
            } catch {
                statusMessage = error.localizedDescription
            }
            isBusy = false
        }
    }
}
