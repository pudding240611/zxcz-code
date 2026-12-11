import SwiftUI

struct SessionWatchSplitView<Content: View>: View {
    @Environment(ClientStore.self) private var store
    @Binding private var pin: SessionWatchPin?
    private let content: Content

    init(pin: Binding<SessionWatchPin?>, @ViewBuilder content: () -> Content) {
        _pin = pin
        self.content = content()
    }

    var body: some View {
        HStack(spacing: 0) {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .layoutPriority(1)

            if let pin, let profile = store.activeProfile, isSecondary(pin) {
                Divider()
                watchPane(pin, server: profile.label)
                    .frame(width: 225)
            }
        }
        .onChange(of: store.connectionGeneration) { _, generation in
            if let pin, pin.generation != generation {
                self.pin = nil
            }
        }
    }

    private var isLive: Bool {
        guard case .live = store.connectionState, case .live = store.sidebar.status else { return false }
        return true
    }

    private func watchPane(_ watched: SessionWatchPin, server: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Watching", systemImage: "rectangle.split.2x1")
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Button {
                    if pin == watched { pin = nil }
                } label: {
                    Label("Stop Watching", systemImage: "xmark")
                        .labelStyle(.iconOnly)
                }
                .buttonStyle(.borderless)
                .help("Stop Watching")
            }

            Text("Paired server: \(server)")
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)

            if let thread = watchedThread(watched) {
                Text(thread.title)
                    .font(.title3.weight(.semibold))
                    .lineLimit(3)
                    .help(thread.title)

                if isLive {
                    activity(for: thread)
                } else {
                    Label("Last known summary", systemImage: "clock")
                        .foregroundStyle(.secondary)
                }

                if let preview = thread.latestMessagePreview, !preview.isEmpty {
                    Text(preview)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .lineLimit(5)
                }

                Button("Open Conversation") {
                    guard pin == watched, isLive, watchedThread(watched) != nil else { return }
                    store.selectThread(watched.threadId)
                    if store.selectedThreadId == watched.threadId { pin = nil }
                }
                .buttonStyle(.bordered)
                .disabled(!isLive)
            } else {
                Group {
                    if isLive {
                        Text("Conversation is no longer in this server’s sidebar.")
                    } else {
                        Text("Waiting for the server’s conversation list.")
                    }
                }
                .font(.callout)
                .foregroundStyle(.secondary)
            }

            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(14)
    }

    private func watchedThread(_ watched: SessionWatchPin) -> FfiThreadRow? {
        guard isSecondary(watched) else { return nil }
        return store.sidebar.threads.first { $0.id == watched.threadId && !$0.archived }
    }

    private func isSecondary(_ watched: SessionWatchPin) -> Bool {
        watched.isSecondary(
            environmentId: store.activeProfile?.environmentId,
            generation: store.connectionGeneration,
            selectedThreadId: store.selectedThreadId
        )
    }

    @ViewBuilder
    private func activity(for thread: FfiThreadRow) -> some View {
        if thread.pendingRequestId != nil {
            switch thread.pendingRequestKind {
            case "user_input":
                Label("Waiting for Input", systemImage: "questionmark.bubble")
                    .foregroundStyle(.orange)
            case "auth_refresh":
                Label("Sign-in Required", systemImage: "key")
                    .foregroundStyle(.orange)
            case .some:
                Label("Approval Required", systemImage: "hand.raised")
                    .foregroundStyle(.orange)
            case nil:
                Label("Needs Attention", systemImage: "exclamationmark.circle")
                    .foregroundStyle(.orange)
            }
        } else if thread.isLiveRun {
            if thread.status == "queued" {
                Label("Queued", systemImage: "clock")
            } else if thread.status == "waiting" {
                Label("Waiting", systemImage: "pause.circle")
            } else {
                Label("Active Run", systemImage: "bolt")
            }
        } else if thread.status == "failed" {
            Label("Last Run Failed", systemImage: "exclamationmark.circle")
                .foregroundStyle(.red)
        } else {
            Label("No Active Run", systemImage: "pause.circle")
                .foregroundStyle(.secondary)
        }
    }
}
