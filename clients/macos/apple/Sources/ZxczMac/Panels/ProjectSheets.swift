import SwiftUI

struct NewProjectSheet: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    enum Mode: String, CaseIterable, Identifiable {
        case existing = "Attach Folder"
        case createNew = "New Folder"
        var id: Self { self }
    }

    @State private var mode: Mode = .existing
    @State private var title: String = ""
    @State private var workspaceRoot: String = ""
    @State private var createIfMissing: Bool = false
    @State private var isSaving: Bool = false
    @State private var errorMsg: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Add Project")
                .font(.title2.bold())

            Picker("Mode", selection: $mode) {
                ForEach(Mode.allCases) { m in
                    Text(m.rawValue).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()

            Form {
                if mode == .existing {
                    TextField("Project Name", text: $title, prompt: Text("e.g. my-app"))
                    TextField("Server Workspace Path", text: $workspaceRoot, prompt: Text("/home/dev/code/my-app"))
                        .font(.system(.body, design: .monospaced))
                    Toggle("Create folder on server if missing", isOn: $createIfMissing)
                } else {
                    TextField("New Project Name", text: $title, prompt: Text("e.g. demo-service"))
                    Text("Creates a new project folder in the server's default workspace root.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .formStyle(.grouped)

            if let errorMsg {
                Text(errorMsg)
                    .font(.callout)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(mode == .existing ? "Add Project" : "Create Project") {
                    submit()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (mode == .existing && workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            }
        }
        .padding(20)
        .frame(width: 480)
    }

    private func submit() {
        isSaving = true
        errorMsg = nil
        Task {
            do {
                if mode == .existing {
                    try await store.createProject(title: title, workspaceRoot: workspaceRoot, createIfMissing: createIfMissing)
                } else {
                    try await store.createNewProject(name: title)
                }
                dismiss()
            } catch {
                errorMsg = error.localizedDescription
            }
            isSaving = false
        }
    }
}

struct RenameSheet: View {
    let heading: String
    let initialValue: String
    let onSave: @MainActor (String) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var isSaving = false
    @State private var errorMsg: String?

    init(heading: String, initialValue: String, onSave: @escaping @MainActor (String) async throws -> Void) {
        self.heading = heading
        self.initialValue = initialValue
        self.onSave = onSave
        self._text = State(initialValue: initialValue)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(heading)
                .font(.headline)

            TextField("Name", text: $text)
                .textFieldStyle(.roundedBorder)
                .onSubmit { save() }

            if let errorMsg {
                Text(errorMsg)
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Save") { save() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(isSaving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(18)
        .frame(width: 380)
    }

    private func save() {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isSaving = true
        errorMsg = nil
        Task {
            do {
                try await onSave(trimmed)
                dismiss()
            } catch {
                errorMsg = error.localizedDescription
            }
            isSaving = false
        }
    }
}
