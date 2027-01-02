import AppKit
import CoreGraphics
import Foundation
@preconcurrency import UserNotifications

/// Native macOS notifications + Dock badge manager for thread attention & run-completion events.
@MainActor
final class AttentionNotifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AttentionNotifier()

    private static let approvalCategoryId = "ZXCZ_APPROVAL_REQUEST"
    private static let approveActionId = "ZXCZ_APPROVE"
    private static let denyActionId = "ZXCZ_DENY"

    private var didRequestAuth = false
    private var knownLiveRunThreadIds: Set<String> = []
    private var pendingCompletionWorkItems: [String: DispatchWorkItem] = [:]
    private var activeViewedThreadId: String?
    private var seeded = false
    var onOpenThread: (@MainActor (String, String?) -> Void)?
    var onAnswerRequest: (@MainActor (_ threadId: String, _ requestId: String, _ decision: String, _ environmentId: String?) -> Void)?

    func markThreadViewed(_ threadId: String?, environmentId: String = "default") {
        activeViewedThreadId = threadId
        guard let threadId else { return }
        let key = "\(environmentId)::\(threadId)"
        pendingCompletionWorkItems.removeValue(forKey: key)?.cancel()
        if canUseUserNotifications && Self.isUserActivelyPresent {
            let center = UNUserNotificationCenter.current()
            center.getDeliveredNotifications { notes in
                let matching = notes.compactMap { note -> String? in
                    let info = note.request.content.userInfo
                    guard (info["threadId"] as? String) == threadId else { return nil }
                    // Only auto-ack completion banners; keep unresolved approval banners until resolved.
                    guard info["requestId"] == nil else { return nil }
                    return note.request.identifier
                }
                if !matching.isEmpty {
                    center.removeDeliveredNotifications(withIdentifiers: matching)
                }
            }
        }
    }

    private static var isUserActivelyPresent: Bool {
        guard NSApp.isActive else { return false }
        let keyIdle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .keyDown)
        let mouseIdle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .mouseMoved)
        let clickIdle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .leftMouseDown)
        let idle = min(keyIdle, min(mouseIdle, clickIdle))
        return idle.isFinite && idle < 5.0
    }

    private var canUseUserNotifications: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    func configure(
        onOpenThread: @escaping @MainActor (String, String?) -> Void,
        onAnswerRequest: (@MainActor (_ threadId: String, _ requestId: String, _ decision: String, _ environmentId: String?) -> Void)? = nil
    ) {
        self.onOpenThread = onOpenThread
        self.onAnswerRequest = onAnswerRequest
        guard canUseUserNotifications else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let approve = UNNotificationAction(identifier: Self.approveActionId, title: "Approve", options: [])
        let deny = UNNotificationAction(identifier: Self.denyActionId, title: "Deny", options: [.destructive])
        let category = UNNotificationCategory(
            identifier: Self.approvalCategoryId,
            actions: [approve, deny],
            intentIdentifiers: [],
            options: []
        )
        center.setNotificationCategories([category])
        if !didRequestAuth {
            didRequestAuth = true
            center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        }
    }

    func handleAttentionEvents(_ events: [FfiAttentionEvent], environmentId: String) {
        guard canUseUserNotifications else { return }
        let center = UNUserNotificationCenter.current()
        for event in events {
            switch event {
            case .requestPending(let threadId, let threadTitle, let request):
                guard MacPreferences.shared.enableDesktopNotifications else { continue }
                let id = Self.attentionIdentifier(environmentId: environmentId, threadId: threadId, requestId: request.id)
                let isInput = ["user_input", "user-input", "question"].contains(request.kind)
                let bodyText = request.summary.map { "\(threadTitle): \($0)" } ?? threadTitle
                let canAnswerInline = !isInput && request.responseCapability != "user_only"
                postNotification(
                    identifier: id,
                    title: request.title,
                    body: bodyText,
                    threadId: threadId,
                    requestId: request.id,
                    environmentId: environmentId,
                    categoryIdentifier: canAnswerInline ? Self.approvalCategoryId : nil
                )
            case .requestResolved(let threadId, let requestId):
                let id = Self.attentionIdentifier(environmentId: environmentId, threadId: threadId, requestId: requestId)
                center.removeDeliveredNotifications(withIdentifiers: [id])
                center.removePendingNotificationRequests(withIdentifiers: [id])
            }
        }
    }

    private static func attentionIdentifier(environmentId: String, threadId: String, requestId: String) -> String {
        "attention-\(environmentId)::\(threadId)::\(requestId)"
    }

    func update(from sidebar: FfiSidebarViewModel, environmentId: String = "default") {
        // 1. Update Dock badge with total attention count (approvals + user input requests)
        let attentionCount = Int(sidebar.hud.pendingApprovalCount) + Int(sidebar.hud.pendingInputCount)
        NSApp.dockTile.badgeLabel = attentionCount > 0 ? "\(attentionCount)" : nil

        let currentLive = Set(sidebar.threads.filter { $0.isLiveRun && !$0.archived }.map { "\(environmentId)::\($0.id)" })

        defer {
            knownLiveRunThreadIds = currentLive
            seeded = true
        }

        guard seeded, MacPreferences.shared.enableDesktopNotifications, canUseUserNotifications else {
            return
        }

        // 2. Notify on completed top-level runs with a 1.5s cancellable delay (subagent completions stay quiet).
        if NSApp.isActive {
            // Cancel any pending completion banners for the thread currently in focus when user is active.
            if let viewed = activeViewedThreadId {
                pendingCompletionWorkItems.removeValue(forKey: "\(environmentId)::\(viewed)")?.cancel()
            }
        }
        let finished = knownLiveRunThreadIds.subtracting(currentLive)
        for key in finished {
            let parts = key.components(separatedBy: "::")
            guard parts.first == environmentId, parts.count >= 2 else { continue }
            let tid = parts[1]
            guard let thread = sidebar.threads.first(where: { $0.id == tid && !$0.archived }) else { continue }
            // Subagent quiet policy: child threads only alert when they need approval/input.
            if let parentId = thread.parentThreadId, !parentId.isEmpty { continue }
            if thread.pendingRequestId != nil { continue }
            if NSApp.isActive && activeViewedThreadId == tid && Self.isUserActivelyPresent { continue }

            let title = thread.title
            pendingCompletionWorkItems.removeValue(forKey: key)?.cancel()
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.pendingCompletionWorkItems.removeValue(forKey: key)
                guard MacPreferences.shared.enableDesktopNotifications else { return }
                // Suppress if the user returned to this thread or is actively using the app right on it.
                if NSApp.isActive && self.activeViewedThreadId == tid && Self.isUserActivelyPresent {
                    return
                }
                self.postNotification(
                    identifier: "done-\(environmentId)-\(tid)-\(Int(Date().timeIntervalSince1970))",
                    title: "Turn Finished",
                    body: title,
                    threadId: tid,
                    requestId: nil,
                    environmentId: environmentId,
                    categoryIdentifier: nil
                )
            }
            pendingCompletionWorkItems[key] = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
        }
    }

    func sendTestNotification() {
        guard canUseUserNotifications else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            let content = UNMutableNotificationContent()
            content.title = "zxcz Code"
            content.body = "Notifications are active."
            content.sound = .default
            let req = UNNotificationRequest(
                identifier: "test-\(Int(Date().timeIntervalSince1970))",
                content: content,
                trigger: nil
            )
            UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
        }
    }

    private func postNotification(
        identifier: String,
        title: String,
        body: String,
        threadId: String,
        requestId: String?,
        environmentId: String,
        categoryIdentifier: String?
    ) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = MacPreferences.shared.hideNotificationContent ? "Open zxcz Code to view details." : body
        content.sound = .default
        if let categoryIdentifier {
            content.categoryIdentifier = categoryIdentifier
        }
        var info: [AnyHashable: Any] = ["threadId": threadId, "environmentId": environmentId]
        if let requestId {
            info["requestId"] = requestId
        }
        content.userInfo = info
        let req = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let threadId = userInfo["threadId"] as? String
        let requestId = userInfo["requestId"] as? String
        let environmentId = userInfo["environmentId"] as? String
        let actionId = response.actionIdentifier
        Task { @MainActor in
            if let threadId, let requestId,
               actionId == Self.approveActionId || actionId == Self.denyActionId {
                let decision = actionId == Self.approveActionId ? "approve" : "deny"
                self.onAnswerRequest?(threadId, requestId, decision, environmentId)
            } else {
                NSApp.activate(ignoringOtherApps: true)
                if let threadId {
                    self.onOpenThread?(threadId, environmentId)
                }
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
