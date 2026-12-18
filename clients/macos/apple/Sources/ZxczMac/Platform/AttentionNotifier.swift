import AppKit
import Foundation
import UserNotifications

/// Native macOS notifications + Dock badge manager for thread attention & run-completion events.
@MainActor
final class AttentionNotifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AttentionNotifier()

    private var didRequestAuth = false
    private var knownPendingRequestIds: Set<String> = []
    private var knownLiveRunThreadIds: Set<String> = []
    private var seeded = false
    var onOpenThread: (@MainActor (String) -> Void)?

    private var canUseUserNotifications: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    func configure(onOpenThread: @escaping @MainActor (String) -> Void) {
        self.onOpenThread = onOpenThread
        guard canUseUserNotifications else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        if !didRequestAuth {
            didRequestAuth = true
            center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        }
    }

    func update(from sidebar: FfiSidebarViewModel) {
        // 1. Update Dock badge with total attention count (approvals + user input requests)
        let attentionCount = Int(sidebar.hud.pendingApprovalCount) + Int(sidebar.hud.pendingInputCount)
        NSApp.dockTile.badgeLabel = attentionCount > 0 ? "\(attentionCount)" : nil

        let currentPending = Set(sidebar.threads.compactMap { t -> String? in
            guard let reqId = t.pendingRequestId, !t.archived else { return nil }
            return "\(t.id)::\(reqId)"
        })
        let currentLive = Set(sidebar.threads.filter { $0.isLiveRun && !$0.archived }.map(\.id))

        defer {
            knownPendingRequestIds = currentPending
            knownLiveRunThreadIds = currentLive
            seeded = true
        }

        guard seeded, MacPreferences.shared.enableDesktopNotifications, canUseUserNotifications else {
            return
        }

        // 2. Notify on newly arrived approval / input requests
        let newPending = currentPending.subtracting(knownPendingRequestIds)
        for key in newPending {
            let parts = key.components(separatedBy: "::")
            guard let tid = parts.first,
                  let thread = sidebar.threads.first(where: { $0.id == tid }) else { continue }
            let isInput = thread.pendingRequestKind == "user-input" || thread.pendingRequestKind == "question"
            postNotification(
                identifier: "attention-\(key)",
                title: isInput ? "Input Required" : "Approval Required",
                body: thread.title,
                threadId: tid
            )
        }

        // 3. Notify on completed runs when app is in background
        if !NSApp.isActive {
            let finished = knownLiveRunThreadIds.subtracting(currentLive)
            for tid in finished {
                guard let thread = sidebar.threads.first(where: { $0.id == tid && !$0.archived }) else { continue }
                if thread.pendingRequestId != nil { continue }
                postNotification(
                    identifier: "done-\(tid)-\(Int(Date().timeIntervalSince1970))",
                    title: "Turn Finished",
                    body: thread.title,
                    threadId: tid
                )
            }
        }
    }

    private func postNotification(identifier: String, title: String, body: String, threadId: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = MacPreferences.shared.hideNotificationContent ? "Open zxcz Code to view details." : body
        content.sound = .default
        content.userInfo = ["threadId": threadId]
        let req = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let threadId = response.notification.request.content.userInfo["threadId"] as? String
        Task { @MainActor in
            NSApp.activate(ignoringOtherApps: true)
            if let threadId {
                self.onOpenThread?(threadId)
            }
            completionHandler()
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }
}
