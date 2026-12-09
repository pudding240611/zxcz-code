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
        let generation = store.connectionGeneration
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
                    testConnection(on: generation)
                }
                .disabled(isBusy || serverUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Spacer()

                Button("Cancel") {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)

                Button("Pair & Connect") {
                    pair(on: generation)
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(isBusy || pairingToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 480)
        .onDisappear { work?.cancel() }
    }

    private func testConnection(on generation: UUID) {
        guard generation == store.connectionGeneration else { return }
        isBusy = true
        statusMessage = nil
        let url = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        work = Task {
            guard !Task.isCancelled, generation == store.connectionGeneration else { return }
            do {
                let desc = try await store.inspectServer(
                    url: url,
                    cfClientId: cfIdOrNil,
                    cfClientSecret: cfSecretOrNil
                )
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                descriptor = desc
            } catch {
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                descriptor = nil
                statusMessage = error.localizedDescription
            }
            isBusy = false
        }
    }

    private func pair(on generation: UUID) {
        guard generation == store.connectionGeneration else { return }
        isBusy = true
        statusMessage = nil
        let url = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let tok = pairingToken.trimmingCharacters(in: .whitespacesAndNewlines)
        work = Task {
            guard !Task.isCancelled, generation == store.connectionGeneration else { return }
            do {
                try await store.pairAndConnect(
                    url: url,
                    pairingToken: tok,
                    label: deviceLabel,
                    useDpop: useDpop,
                    cfClientId: cfIdOrNil,
                    cfClientSecret: cfSecretOrNil
                )
                // The store dismisses the originating sheet when it connects.
            } catch {
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                statusMessage = error.localizedDescription
            }
            isBusy = false
        }
    }
}
