import Foundation

func check(_ cond: @autoclosure () -> Bool, _ msg: String) {
    if !cond() {
        fputs("FAIL: \(msg)\n", stderr)
        exit(1)
    }
}

// 1. Non-unknown remote stop states produce nil presentation.
check(
    RemoteStopPresentation.presentUnconfirmedRemoteStop(
        threadId: "t-1",
        status: nil
    ) == nil,
    "nil status returns nil"
)
check(
    RemoteStopPresentation.presentUnconfirmedRemoteStop(
        threadId: "t-1",
        status: RemoteStopStatusInfo(state: "stop_accepted", runId: "r-1")
    ) == nil,
    "stop_accepted is not presented as unconfirmed"
)
check(
    RemoteStopPresentation.presentUnconfirmedRemoteStop(
        threadId: "t-1",
        status: RemoteStopStatusInfo(state: "remote_terminal_confirmed", runId: "r-1")
    ) == nil,
    "remote_terminal_confirmed is not presented as unconfirmed"
)

// 2. remote_state_unknown without writer lock holder.
do {
    let p = RemoteStopPresentation.presentUnconfirmedRemoteStop(
        threadId: "t-1",
        status: RemoteStopStatusInfo(
            state: "remote_state_unknown",
            needsAttention: true,
            runId: "r-7",
            writerLockHolderThreadId: nil,
            detail: "Runner timed out"
        )
    )
    check(p != nil, "unknown status yields presentation")
    check(p?.title == "Remote job not confirmed stopped", "expected distinct title")
    check(p?.summary == "The remote job may still be running and holding the workspace.", "expected generic workspace summary")
    check(p?.detail == "Runner timed out", "detail preserved")
    check(p?.runId == "r-7", "runId preserved")
    check(p?.retryLabel == "Retry stop", "retry label")
    check(p?.retryingLabel == "Retrying stop...", "retrying label")
    check(p?.needsAttention == true, "needsAttention preserved")
}

// 3. remote_state_unknown when writer lock is held by this thread.
do {
    let p = RemoteStopPresentation.presentUnconfirmedRemoteStop(
        threadId: "t-self",
        status: RemoteStopStatusInfo(
            state: "remote_state_unknown",
            writerLockHolderThreadId: "t-self"
        )
    )
    check(
        p?.summary == "The remote job may still be running. Writer lock held by this thread.",
        "self writer-lock holder copy"
    )
}

// 4. remote_state_unknown when writer lock is held by another thread (title vs id fallback).
do {
    let withTitle = RemoteStopPresentation.presentUnconfirmedRemoteStop(
        threadId: "t-1",
        status: RemoteStopStatusInfo(
            state: "remote_state_unknown",
            writerLockHolderThreadId: "t-other"
        ),
        writerLockHolderTitle: "Fix checkout lock"
    )
    check(
        withTitle?.summary == "The remote job may still be running. Writer lock held by Fix checkout lock.",
        "other thread holder uses title when available"
    )

    let withoutTitle = RemoteStopPresentation.presentUnconfirmedRemoteStop(
        threadId: "t-1",
        status: RemoteStopStatusInfo(
            state: "remote_state_unknown",
            writerLockHolderThreadId: "t-other"
        ),
        writerLockHolderTitle: "   "
    )
    check(
        withoutTitle?.summary == "The remote job may still be running. Writer lock held by t-other.",
        "blank title falls back to thread ID"
    )
}

// 5. Detail status overrides shell status when detail is loaded (including clearing to nil).
do {
    let shellUnknown = RemoteStopStatusInfo(state: "remote_state_unknown", runId: "r-1")
    let resolvedUnloaded = RemoteStopPresentation.resolveStatus(
        detailLoaded: false,
        detailStatus: nil,
        shellStatus: shellUnknown
    )
    check(resolvedUnloaded == shellUnknown, "falls back to shell status before detail loads")

    let resolvedLoadedCleared = RemoteStopPresentation.resolveStatus(
        detailLoaded: true,
        detailStatus: nil,
        shellStatus: shellUnknown
    )
    check(resolvedLoadedCleared == nil, "loaded detail clears stale shell status")
}

// 6. Force stop outcomes stay distinct between local releasing/shared and remote_state_unknown.
do {
    check(
        RemoteStopPresentation.presentForceStopOutcome(
            threadId: "t-1",
            outcome: "killed",
            sharedWithThreadIds: [],
            remoteStop: nil
        ) == nil,
        "killed produces no notice"
    )
    let releasing = RemoteStopPresentation.presentForceStopOutcome(
        threadId: "t-1",
        outcome: "releasing",
        sharedWithThreadIds: [],
        remoteStop: nil
    )
    check(releasing?.tone == .info, "releasing tone is info")
    check(releasing?.title == "Turn stopped; the agent is still shutting down", "releasing title")

    let sharedOne = RemoteStopPresentation.presentForceStopOutcome(
        threadId: "t-1",
        outcome: "shared",
        sharedWithThreadIds: ["t-2"],
        remoteStop: nil
    )
    check(sharedOne?.tone == .info, "shared tone is info")
    check(sharedOne?.description == "It is shared with 1 working thread. Stop that thread to free it.", "singular shared copy")

    let unknown = RemoteStopPresentation.presentForceStopOutcome(
        threadId: "t-1",
        outcome: "remote_state_unknown",
        sharedWithThreadIds: [],
        remoteStop: RemoteStopStatusInfo(
            state: "remote_state_unknown",
            writerLockHolderThreadId: "t-holder",
            detail: "stop_job timed out"
        ),
        writerLockHolderTitle: "Remote Deploy"
    )
    check(unknown?.tone == .warning, "remote_state_unknown tone is warning")
    check(unknown?.title == "Remote job not confirmed stopped", "remote_state_unknown never claims turn stopped")
    check(
        unknown?.description == "The remote job may still be running. Writer lock held by Remote Deploy. stop_job timed out",
        "remote_state_unknown includes holder and detail"
    )
}

print("RemoteStopPresentation tests passed.")
