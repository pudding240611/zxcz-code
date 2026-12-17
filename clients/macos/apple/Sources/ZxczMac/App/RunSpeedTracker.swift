import Foundation

/// Incrementally tracks estimated token speed and duration for the active run without scanning
/// historical transcript rows on the main thread.
struct RunSpeedTracker: Equatable {
    private(set) var trackedThreadId: String?
    private(set) var activeRunId: String?
    private(set) var runStartDate: Date?
    private(set) var runStartChars: UInt64 = 0
    private(set) var liveTps: Double?
    private(set) var lastTurnDurationSec: Double?

    mutating func reset(for threadId: String?) {
        trackedThreadId = threadId
        activeRunId = nil
        runStartDate = nil
        runStartChars = 0
        liveTps = nil
        lastTurnDurationSec = nil
    }

    mutating func observe(
        threadId: String?,
        activeRunId nextRunId: String?,
        latestRunOutputChars chars: UInt64,
        now: Date = Date()
    ) {
        if threadId != trackedThreadId {
            reset(for: threadId)
        }

        if nextRunId != activeRunId {
            if let nextRunId {
                activeRunId = nextRunId
                runStartDate = now
                runStartChars = chars
                liveTps = nil
                lastTurnDurationSec = nil
                return
            } else if activeRunId != nil {
                if let start = runStartDate {
                    let elapsed = max(now.timeIntervalSince(start), 0.2)
                    lastTurnDurationSec = elapsed
                    let deltaChars = chars >= runStartChars ? chars - runStartChars : chars
                    if deltaChars > 0 {
                        liveTps = (Double(deltaChars) / 3.8) / elapsed
                    }
                }
                activeRunId = nil
                runStartDate = nil
                return
            }
        }

        guard activeRunId != nil else { return }
        if runStartDate == nil {
            runStartDate = now
            runStartChars = chars > 0 ? chars - 1 : 0
        }
        guard let start = runStartDate else { return }
        let elapsed = now.timeIntervalSince(start)
        let deltaChars = chars >= runStartChars ? chars - runStartChars : chars
        if elapsed >= 0.35 && deltaChars > 0 {
            liveTps = (Double(deltaChars) / 3.8) / elapsed
        }
    }
}
