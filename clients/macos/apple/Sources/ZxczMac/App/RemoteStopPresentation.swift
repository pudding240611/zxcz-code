import Foundation

/// Pure Swift presentation model mirroring `presentUnconfirmedRemoteStop`,
/// `presentForceStopOutcome`, and `resolveThreadRemoteStopStatus` from
/// `packages/client-runtime/src/state/threadExecution.ts`.
struct RemoteStopStatusInfo: Equatable, Sendable {
    let state: String
    let needsAttention: Bool
    let runId: String?
    let writerLockHolderThreadId: String?
    let detail: String?

    init(
        state: String,
        needsAttention: Bool = false,
        runId: String? = nil,
        writerLockHolderThreadId: String? = nil,
        detail: String? = nil
    ) {
        self.state = state
        self.needsAttention = needsAttention
        self.runId = runId
        self.writerLockHolderThreadId = writerLockHolderThreadId
        self.detail = detail
    }
}

struct UnconfirmedRemoteStopPresentation: Equatable, Sendable {
    let runId: String?
    let title: String
    let summary: String
    let detail: String?
    let writerLockHolderThreadId: String?
    let retryLabel: String
    let retryingLabel: String
    let needsAttention: Bool

    var fullDescription: String {
        guard let detail else { return summary }
        return "\(summary) · \(detail)"
    }
}

enum ForceStopNoticeTone: Equatable, Sendable {
    case info
    case warning
}

struct ForceStopOutcomeNotice: Equatable, Sendable {
    let tone: ForceStopNoticeTone
    let title: String
    let description: String?

    var bannerMessage: String {
        guard let description, !description.isEmpty else { return title }
        return "\(title): \(description)"
    }
}

enum RemoteStopPresentation {
    /// Detail status takes precedence when a live/loaded thread detail exists;
    /// otherwise fall back to the sidebar shell snapshot's remote stop status.
    static func resolveStatus(
        detailLoaded: Bool,
        detailStatus: RemoteStopStatusInfo?,
        shellStatus: RemoteStopStatusInfo?
    ) -> RemoteStopStatusInfo? {
        detailLoaded ? detailStatus : shellStatus
    }

    /// Presentation for an unconfirmed remote stop (`remote_state_unknown`).
    /// Returns `nil` for normal `stop_accepted`, confirmed stops, or threads without remote stop state.
    static func presentUnconfirmedRemoteStop(
        threadId: String,
        status: RemoteStopStatusInfo?,
        writerLockHolderTitle: String? = nil
    ) -> UnconfirmedRemoteStopPresentation? {
        guard let status, status.state == "remote_state_unknown" else { return nil }
        let holderId = status.writerLockHolderThreadId
        let trimmedTitle = writerLockHolderTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
        let holderLabel: String? = {
            if let trimmedTitle, !trimmedTitle.isEmpty { return trimmedTitle }
            return holderId
        }()
        let trimmedDetail = status.detail?.trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = (trimmedDetail?.isEmpty == false) ? trimmedDetail : nil

        let summary: String
        if let holderId {
            if holderId == threadId {
                summary = "The remote job may still be running. Writer lock held by this thread."
            } else {
                summary = "The remote job may still be running. Writer lock held by \(holderLabel ?? holderId)."
            }
        } else {
            summary = "The remote job may still be running and holding the workspace."
        }

        return UnconfirmedRemoteStopPresentation(
            runId: status.runId,
            title: "Remote job not confirmed stopped",
            summary: summary,
            detail: detail,
            writerLockHolderThreadId: holderId,
            retryLabel: "Retry stop",
            retryingLabel: "Retrying stop...",
            needsAttention: status.needsAttention
        )
    }

    /// Feedback shown after `orchestration.forceStopThread` returns.
    /// `remote_state_unknown` stays distinct from local `releasing`/`shared` teardown
    /// so macOS never claims the remote job stopped when confirmation failed.
    static func presentForceStopOutcome(
        threadId: String,
        outcome: String,
        sharedWithThreadIds: [String],
        remoteStop: RemoteStopStatusInfo?,
        writerLockHolderTitle: String? = nil
    ) -> ForceStopOutcomeNotice? {
        switch outcome {
        case "killed", "released":
            return nil
        case "releasing":
            return ForceStopOutcomeNotice(
                tone: .info,
                title: "Turn stopped; the agent is still shutting down",
                description: nil
            )
        case "shared":
            let count = sharedWithThreadIds.count
            let desc: String
            if count == 0 {
                desc = "It is shared with other working threads. Stop those to free it."
            } else if count == 1 {
                desc = "It is shared with 1 working thread. Stop that thread to free it."
            } else {
                desc = "It is shared with \(count) working threads. Stop those to free it."
            }
            return ForceStopOutcomeNotice(
                tone: .info,
                title: "Turn stopped; the agent process kept running",
                description: desc
            )
        case "remote_state_unknown":
            let fallback = remoteStop ?? RemoteStopStatusInfo(state: "remote_state_unknown")
            guard let presentation = presentUnconfirmedRemoteStop(
                threadId: threadId,
                status: fallback,
                writerLockHolderTitle: writerLockHolderTitle
            ) else {
                return nil
            }
            let desc = presentation.detail.map { "\(presentation.summary) \($0)" } ?? presentation.summary
            return ForceStopOutcomeNotice(
                tone: .warning,
                title: presentation.title,
                description: desc
            )
        default:
            return nil
        }
    }
}
