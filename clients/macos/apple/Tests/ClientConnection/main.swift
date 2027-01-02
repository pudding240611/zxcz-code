import AppKit
import CoreFoundation
import Foundation
import Observation

private final class ObservationFlag: @unchecked Sendable {
    var tripped = false
}

extension FfiArchivedThread: Identifiable {}

private let emptyTurnTelemetry = FfiTurnTelemetry(
    runningCount: 0,
    measuredModel: nil,
    tps: nil,
    ttftSeconds: nil,
    cacheHitPercent: nil,
    turnCostUsd: nil,
    turnCostCurrency: nil,
    contextUsedTokens: nil,
    contextMaxTokens: nil,
    contextUsedPercent: nil,
    contextCachedPct: 0,
    contextCacheWritePct: 0,
    contextUncachedPct: 0,
    contextReasoningPct: 0,
    contextOutputPct: 0,
    contextOtherPct: 0
)

private final class Gate: @unchecked Sendable {
    private let entered = AsyncStream<Void>.makeStream()
    private let resume = DispatchSemaphore(value: 0)
    func waitUntilStarted() async { for await _ in entered.stream { return } }
    func hold() { entered.continuation.yield(()); resume.wait() }
    func finish() { resume.signal() }
}

private final class Open: PreparedThreadOpen, @unchecked Sendable {
    var number: UInt64 = 0
    var thread: String?
    override func visitId() -> UInt64 { number }
}
private final class Pair: PreparedPairing, @unchecked Sendable {
    var profile: FfiServerProfile!
}
private final class Seen: PreparedThreadAction, @unchecked Sendable {
    var thread = ""
}
private final class Sent: PreparedMessage, @unchecked Sendable {
    var environment = ""
    var thread = ""
    var text = ""
    var steerRunId: String?
}
private final class RichDraft: PreparedRichMessage, @unchecked Sendable {
    var environmentId = ""
    var threadId = ""
    var text = ""
    var revision: UInt64 = 0
}
private enum CommitFault { case none, before, after }

private final class Core: ZxczClientCore, @unchecked Sendable {
    var observers: [ClientObserver] = []
    let proposal = Gate(), slowOpen = Gate()
    var pairing: Gate?
    var settingsGate: Gate?
    private var rpcGate: Gate?
    private var actionGate: Gate?
    private var sendGate: Gate?
    private var dispatchGate: Gate?
    var settingsByEnv: [String: String] = [:]
    var settingsWrites: [(String, String)] = []
    private var recordedRpcCalls: [(env: String, method: String, payloadJson: String)] = []
    private var recordedDispatchedMessages: [(env: String, threadId: String, text: String, attachmentsJson: String, dispatchMode: String)] = []
    var rpcCalls: [(env: String, method: String, payloadJson: String)] { recordsLock.withLock { recordedRpcCalls } }
    var dispatchedMessages: [(env: String, threadId: String, text: String, attachmentsJson: String, dispatchMode: String)] {
        recordsLock.withLock { recordedDispatchedMessages }
    }
    func setRpcGate(_ gate: Gate?) { recordsLock.withLock { rpcGate = gate } }
    func setActionGate(_ gate: Gate?) { recordsLock.withLock { actionGate = gate } }
    private var sendError: Error?
    func setSendGate(_ gate: Gate?) { recordsLock.withLock { sendGate = gate } }
    func setSendError(_ error: Error?) { recordsLock.withLock { sendError = error } }
    func setDispatchGate(_ gate: Gate?) { recordsLock.withLock { dispatchGate = gate } }
    var preparedWrites = 0, commits = 0
    var reserved: [String?] = []
    var recordedApprovalTargets: [String] = []
    var recordedDirectAnswers: [(env: String, threadId: String, requestId: String, decision: String)] = []
    var recordedUserInputResponses: [(env: String, threadId: String, requestId: String, answersJson: String)] = []
    var recordedUserInputDismissals: [(env: String, threadId: String, requestId: String)] = []
    private var storedDrafts: [String: String] = [:]
    private var storedDraftRevisions: [String: UInt64] = [:]
    private var nextDraftRevision: UInt64 = 0
    private var recordedDraftSaveCount = 0
    private var recordedDraftSavesOnMain = 0
    private var recordedPrepareMessagesOnMain = 0
    private var draftSaveGate: Gate?
    private var scriptedDraftSaves: [(gate: Gate?, fail: Bool)] = []
    private var draftLoadGate: Gate?
    private var prepareMessageGate: Gate?
    private var sendDispatchGate: Gate?
    private var nextSendClearsDraft = true
    private var nextDraftSaveFails = false
    private var nextDraftLoadFails = false
    private var recordedSentMessages: [(env: String, thread: String, text: String, steerRunId: String?)] = []
    private var recordedThreadEdits: [String] = []
    private var recordedDiffRequests: [String] = []
    private var recordedDiffPreviewRequests: [(env: String, cwd: String, sourceKind: String?, ignoreWhitespace: Bool)] = []
    var fullThreadDiffError: Error?
    var diffPreviewResponse: FfiReviewDiffPreview?
    var diffPreviewRequests: [(env: String, cwd: String, sourceKind: String?, ignoreWhitespace: Bool)] {
        recordsLock.withLock { recordedDiffPreviewRequests }
    }
    private var recordedModelEdits: [(env: String, threadId: String, instanceId: String, driver: String, model: String, effort: String?, effortOptionId: String?, preservedOptions: [FfiModelSelectionOption])] = []
    private var recordedRuntimeModeEdits: [(env: String, threadId: String, mode: String)] = []
    private var recordedInteractionModeEdits: [(env: String, threadId: String, mode: String)] = []
    private var recordedModelEffortEdits: [(threadId: String, model: String)] = []
    private var recordedDeletedThreads: [String] = []
    private var recordedForceStops: [(env: String, threadId: String, runId: String?)] = []
    var forceStopResponse: FfiForceStopThreadResult = FfiForceStopThreadResult(
        outcome: "remote_state_unknown",
        sharedWithThreadIds: [],
        remoteStop: FfiRemoteStopStatus(
            state: "remote_state_unknown",
            needsAttention: true,
            runId: "run-stuck",
            writerLockHolderThreadId: "holder-thread",
            detail: "Runner stop_job timed out.",
            updatedAt: "2026-12-22T01:00:00Z"
        )
    )
    var forceStopGate: Gate?
    var forceStops: [(env: String, threadId: String, runId: String?)] {
        recordsLock.withLock { recordedForceStops }
    }
    var actionDispatchError: Error?
    var actionReceiptSequence: UInt64?
    var dispatchMessageError: Error?
    var persistAttachmentsResponseOverride: String?
    var failEmptyDraftSave = false
    var savedDrafts: [String: String] {
        get { recordsLock.withLock { storedDrafts } }
        set { recordsLock.withLock { storedDrafts = newValue } }
    }
    var draftSaveCount: Int { recordsLock.withLock { recordedDraftSaveCount } }
    var draftSavesOnMain: Int { recordsLock.withLock { recordedDraftSavesOnMain } }
    var prepareMessagesOnMain: Int { recordsLock.withLock { recordedPrepareMessagesOnMain } }
    var sentMessages: [(env: String, thread: String, text: String, steerRunId: String?)] { recordsLock.withLock { recordedSentMessages } }
    var threadEdits: [String] { recordsLock.withLock { recordedThreadEdits } }
    var diffRequests: [String] { recordsLock.withLock { recordedDiffRequests } }
    var modelEdits: [(env: String, threadId: String, instanceId: String, driver: String, model: String, effort: String?, effortOptionId: String?, preservedOptions: [FfiModelSelectionOption])] {
        recordsLock.withLock { recordedModelEdits }
    }
    var runtimeModeEdits: [(env: String, threadId: String, mode: String)] {
        recordsLock.withLock { recordedRuntimeModeEdits }
    }
    var interactionModeEdits: [(env: String, threadId: String, mode: String)] {
        recordsLock.withLock { recordedInteractionModeEdits }
    }
    var modelEffortEdits: [(threadId: String, model: String)] { recordsLock.withLock { recordedModelEffortEdits } }
    var deletedThreads: [String] { recordsLock.withLock { recordedDeletedThreads } }
    func setDraftSaveGate(_ gate: Gate?) { recordsLock.withLock { draftSaveGate = gate } }
    func enqueueDraftSaveStep(gate: Gate?, fail: Bool) {
        recordsLock.withLock { scriptedDraftSaves.append((gate: gate, fail: fail)) }
    }
    func setDraftLoadGate(_ gate: Gate?) { recordsLock.withLock { draftLoadGate = gate } }
    func setPrepareMessageGate(_ gate: Gate?) { recordsLock.withLock { prepareMessageGate = gate } }
    func setSendDispatchGate(_ gate: Gate?) { recordsLock.withLock { sendDispatchGate = gate } }
    func setNextSendClearsDraft(_ clears: Bool) { recordsLock.withLock { nextSendClearsDraft = clears } }
    func setNextDraftSaveFails(_ fails: Bool) { recordsLock.withLock { nextDraftSaveFails = fails } }
    func setNextDraftLoadFails(_ fails: Bool) { recordsLock.withLock { nextDraftLoadFails = fails } }
    private let recordsLock = NSLock()
    private var dispatchedVisits: [String] = []
    private var startedExchanges = 0
    var visits: [String] { recordsLock.withLock { dispatchedVisits } }
    var exchanges: Int { recordsLock.withLock { startedExchanges } }
    var catalog: [FfiServerProfile] = []
    var connections: [(String, String)] = []
    var fault: CommitFault = .none
    override func listProfiles() throws -> [FfiServerProfile] { catalog }
    override func connect(environmentId: String, url: String, accessToken: String, expiresAtEpochSecs: Int64?,
                          dpopPrivateKeyPem: String?, cfClientId: String?, cfClientSecret: String?,
                          observer: ClientObserver) throws {
        connections.append((url, accessToken))
        observers.append(observer)
    }
    override func disconnect() {}
    override func loadDraft(environmentId: String, threadId: String) throws -> String? {
        let (gate, shouldFail) = recordsLock.withLock { () -> (Gate?, Bool) in
            let current = draftLoadGate
            draftLoadGate = nil
            let fail = nextDraftLoadFails
            nextDraftLoadFails = false
            return (current, fail)
        }
        gate?.hold()
        if shouldFail { throw CocoaError(.fileReadUnknown) }
        return recordsLock.withLock { storedDrafts["\(environmentId):\(threadId)"] }
    }
    override func saveDraft(environmentId: String, threadId: String, text: String) throws {
        let onMain = Thread.isMainThread
        let (gate, shouldFail) = recordsLock.withLock { () -> (Gate?, Bool) in
            if !scriptedDraftSaves.isEmpty {
                let step = scriptedDraftSaves.removeFirst()
                return (step.gate, step.fail)
            }
            let current = draftSaveGate
            draftSaveGate = nil
            let fail = nextDraftSaveFails
            nextDraftSaveFails = false
            return (current, fail)
        }
        gate?.hold()
        if shouldFail { throw CocoaError(.fileWriteUnknown) }
        recordsLock.withLock {
            let key = "\(environmentId):\(threadId)"
            if storedDrafts[key] != text {
                nextDraftRevision &+= 1
                storedDraftRevisions[key] = nextDraftRevision
            }
            storedDrafts[key] = text
            recordedDraftSaveCount += 1
            if onMain { recordedDraftSavesOnMain += 1 }
        }
    }
    override func prepareSecondaryThreadOpen(environmentId: String, threadId: String?) throws -> PreparedThreadOpen {
        try prepareThreadOpen(environmentId: environmentId, threadId: threadId)
    }
    override func prepareThreadEdit(environmentId: String, threadId: String, edit: FfiThreadEdit) throws -> PreparedThreadAction {
        switch edit {
        case .visit:
            let result = Seen(noPointer: .init())
            result.thread = threadId
            return result
        case .setModel(let providerInstanceId, let driver, let model, let reasoningEffort, let effortOptionId, let preservedOptions):
            recordsLock.withLock {
                recordedThreadEdits.append("\(threadId):\(edit)")
                recordedModelEdits.append((environmentId, threadId, providerInstanceId, driver, model, reasoningEffort, effortOptionId, preservedOptions))
            }
            return PreparedThreadAction(noPointer: .init())
        case .setModelOptions(let providerInstanceId, let driver, let model, let options):
            recordsLock.withLock {
                recordedThreadEdits.append("\(threadId):\(edit)")
                recordedModelEdits.append((environmentId, threadId, providerInstanceId, driver, model, nil, nil, options))
            }
            return PreparedThreadAction(noPointer: .init())
        case .setRuntimeMode(let mode):
            recordsLock.withLock {
                recordedThreadEdits.append("\(threadId):\(edit)")
                recordedRuntimeModeEdits.append((environmentId, threadId, mode))
            }
            return PreparedThreadAction(noPointer: .init())
        case .setInteractionMode(let mode):
            recordsLock.withLock {
                recordedThreadEdits.append("\(threadId):\(edit)")
                recordedInteractionModeEdits.append((environmentId, threadId, mode))
            }
            return PreparedThreadAction(noPointer: .init())
        default:
            recordsLock.withLock { recordedThreadEdits.append("\(threadId):\(edit)") }
            return PreparedThreadAction(noPointer: .init())
        }
    }
    override func getFullThreadDiff(environmentId: String, threadId: String) throws -> FfiParsedDiff? {
        recordsLock.withLock { recordedDiffRequests.append(threadId) }
        if let err = recordsLock.withLock({ fullThreadDiffError }) {
            throw err
        }
        return nil
    }
    override func getDiffPreview(
        environmentId: String,
        cwd: String,
        sourceKind: String?,
        baseRef: String?,
        ignoreWhitespace: Bool
    ) throws -> FfiReviewDiffPreview {
        precondition(!Thread.isMainThread, "getDiffPreview must execute off MainActor")
        let response = recordsLock.withLock { () -> FfiReviewDiffPreview? in
            recordedDiffPreviewRequests.append((env: environmentId, cwd: cwd, sourceKind: sourceKind, ignoreWhitespace: ignoreWhitespace))
            return diffPreviewResponse
        }
        if let response { return response }
        return FfiReviewDiffPreview(
            parsed: FfiParsedDiff(files: [], totalAdditions: 0, totalDeletions: 0, truncated: false),
            baseRef: nil,
            headRef: nil,
            title: "Working Tree",
            sourceKind: sourceKind ?? "working-tree",
            truncated: false,
            incomplete: false
        )
    }
    override func deleteThread(environmentId: String, threadId: String) throws {
        recordsLock.withLock { recordedDeletedThreads.append("\(environmentId):\(threadId)") }
    }
    override func prepareThreadOpen(environmentId: String, threadId: String?) throws -> PreparedThreadOpen {
        reserved.append(threadId)
        let result = Open(noPointer: .init())
        result.thread = threadId
        result.number = UInt64(reserved.count)
        return result
    }
    var recordedHistoryPages: [(env: String, threadId: String, cursor: String, secondary: Bool)] = []
    var historyPageGate: Gate?
    var historyPageError: Error?

    override func openPreparedThread(`open`: PreparedThreadOpen) throws {
        if (open as? Open)?.thread == "slow" { slowOpen.hold() }
    }
    override func loadOlderThreadHistory(environmentId: String, threadId: String, cursor: String, secondary: Bool) throws -> Bool {
        recordsLock.withLock {
            recordedHistoryPages.append((environmentId, threadId, cursor, secondary))
        }
        if let gate = historyPageGate { gate.hold() }
        if let err = historyPageError { throw err }
        return true
    }
    override func prepareApproval(environmentId: String, threadId: String, requestId: String, decision: String,
                                  feedback: String?) throws -> PreparedThreadAction {
        preparedWrites += 1
        recordedApprovalTargets.append("\(environmentId):\(threadId):\(requestId)")
        return PreparedThreadAction(noPointer: .init())
    }
    override func answerPendingRequest(environmentId: String, threadId: String, requestId: String, decision: String, feedback: String?) throws {
        recordsLock.withLock {
            recordedDirectAnswers.append((environmentId, threadId, requestId, decision))
        }
    }
    override func prepareUserInputResponse(environmentId: String, threadId: String, requestId: String,
                                           answersJson: String) throws -> PreparedThreadAction {
        preparedWrites += 1
        recordedUserInputResponses.append((environmentId, threadId, requestId, answersJson))
        return PreparedThreadAction(noPointer: .init())
    }
    override func prepareUserInputDismiss(environmentId: String, threadId: String, requestId: String) throws -> PreparedThreadAction {
        preparedWrites += 1
        recordedUserInputDismissals.append((environmentId, threadId, requestId))
        return PreparedThreadAction(noPointer: .init())
    }
    override func prepareThreadArchive(environmentId: String, threadId: String, archived: Bool) throws -> PreparedThreadAction {
        preparedWrites += 1
        return PreparedThreadAction(noPointer: .init())
    }
    override func dispatchPreparedThreadAction(action: PreparedThreadAction) throws -> UInt64? {
        if let seen = action as? Seen {
            recordsLock.withLock { dispatchedVisits.append(seen.thread) }
            return nil
        }
        let gate = recordsLock.withLock { actionGate }
        gate?.hold()
        if let err = recordsLock.withLock({ actionDispatchError }) {
            throw err
        }
        return recordsLock.withLock { actionReceiptSequence }
    }
    override func inspectServer(url: String, cfClientId: String?, cfClientSecret: String?) throws -> FfiServerDescriptor {
        recordsLock.withLock { startedExchanges += 1 }
        throw CocoaError(.fileReadUnknown)
    }
    override func preparePairing(url: String, pairingToken: String, label: String, useDpop: Bool,
                                 cfClientId: String?, cfClientSecret: String?) throws -> FfiPairedSession {
        recordsLock.withLock { startedExchanges += 1 }
        pairing?.hold()
        let ticket = Pair(noPointer: .init()), slot = UUID().uuidString
        ticket.profile = profile("A", url: url, slot: slot)
        return .init(environmentId: "A", label: "fixture", url: url, accessToken: "fixture-new",
                     tokenType: "Bearer", expiresAtEpochSecs: nil, dpopPrivateKeyPem: nil, credentialSlot: slot, commit: ticket)
    }
    override func commitPairing(pairing: PreparedPairing, stagedCredentialSlot: String) throws -> FfiServerProfile {
        let proposed = (pairing as! Pair).profile!
        precondition(proposed.credentialSlot == stagedCredentialSlot)
        commits += 1
        if fault == .before { throw CocoaError(.fileWriteUnknown) }
        catalog = [proposed] + catalog.filter { $0.environmentId != proposed.environmentId }
        if fault == .after { throw CocoaError(.fileReadUnknown) }
        return proposed
    }
    override func prepareProposalRead(environmentId: String, projectId: String, disposition: String?) throws -> PreparedProposalRead {
        precondition(environmentId == "A" && projectId == "same")
        return PreparedProposalRead(noPointer: .init())
    }
    override func listOptimizationProposals(read: PreparedProposalRead) throws -> [FfiOptimizationProposal] {
        proposal.hold()
        return [.init(id: "old", projectId: "same", title: "old", disposition: "new", priority: nil,
                      revision: 1, updatedAt: "", latestSourceKind: nil)]
    }
    override func getServerSettingsJson(environmentId: String) throws -> String {
        settingsGate?.hold()
        return recordsLock.withLock { settingsByEnv[environmentId] ?? "{}" }
    }
    override func updateServerSettingsJson(environmentId: String, patchJson: String) throws -> String {
        recordsLock.withLock {
            settingsWrites.append((environmentId, patchJson))
            settingsByEnv[environmentId] = patchJson
        }
        return patchJson
    }
    override func forceStopThread(environmentId: String, threadId: String, runId: String?) throws -> FfiForceStopThreadResult {
        precondition(!Thread.isMainThread, "forceStopThread must execute off MainActor")
        let (gate, response) = recordsLock.withLock { () -> (Gate?, FfiForceStopThreadResult) in
            recordedForceStops.append((env: environmentId, threadId: threadId, runId: runId))
            return (forceStopGate, forceStopResponse)
        }
        gate?.hold()
        return response
    }
    override func persistChatAttachments(environmentId: String, payloadJson: String) throws -> String {
        precondition(!Thread.isMainThread, "persistChatAttachments must execute off MainActor")
        let gate = recordsLock.withLock { () -> Gate? in
            recordedRpcCalls.append((env: environmentId, method: "assets.persistChatAttachments", payloadJson: payloadJson))
            return rpcGate
        }
        gate?.hold()
        if let override = recordsLock.withLock({ persistAttachmentsResponseOverride }) {
            return override
        }
        return #"{"attachments":[{"id":"persisted-1","type":"image","name":"secret.png","mimeType":"image/png","sizeBytes":3}]}"#
    }
    override func prepareMessage(
        environmentId: String,
        threadId: String,
        text: String,
        steerRunId: String?
    ) throws -> PreparedMessage {
        let onMain = Thread.isMainThread
        let gate = recordsLock.withLock { () -> Gate? in
            if onMain { recordedPrepareMessagesOnMain += 1 }
            let current = prepareMessageGate
            prepareMessageGate = nil
            return current
        }
        gate?.hold()
        let saved = recordsLock.withLock { storedDrafts["\(environmentId):\(threadId)"] }
        guard saved == text else { throw CocoaError(.fileReadCorruptFile) }
        let msg = Sent(noPointer: .init())
        msg.environment = environmentId
        msg.thread = threadId
        msg.text = text
        msg.steerRunId = steerRunId
        return msg
    }
    override func sendPreparedMessage(prepared: PreparedMessage) throws -> Bool {
        let msg = prepared as! Sent
        let (gate1, gate2) = recordsLock.withLock { () -> (Gate?, Gate?) in
            let dGate = sendDispatchGate
            sendDispatchGate = nil
            return (sendGate, dGate)
        }
        gate1?.hold()
        gate2?.hold()
        if let err = recordsLock.withLock({ sendError }) {
            throw err
        }
        return recordsLock.withLock {
            recordedSentMessages.append((env: msg.environment, thread: msg.thread, text: msg.text, steerRunId: msg.steerRunId))
            let clears = nextSendClearsDraft
            nextSendClearsDraft = true
            if clears {
                let key = "\(msg.environment):\(msg.thread)"
                nextDraftRevision &+= 1
                storedDraftRevisions[key] = nextDraftRevision
                storedDrafts[key] = ""
            }
            return clears
        }
    }
    override func prepareRichMessage(environmentId: String, threadId: String, text: String) throws -> PreparedRichMessage {
        // Must never run synchronously on MainActor (SQLite IMMEDIATE transaction can stall the UI).
        precondition(!Thread.isMainThread, "prepareRichMessage must execute off MainActor")
        let revision: UInt64 = try recordsLock.withLock {
            if text.isEmpty { return 0 }
            let key = "\(environmentId):\(threadId)"
            guard storedDrafts[key] == text else {
                throw NSError(domain: "Fixture", code: 409, userInfo: [NSLocalizedDescriptionKey: "The saved draft changed."])
            }
            return storedDraftRevisions[key] ?? 0
        }
        let prepared = RichDraft(noPointer: .init())
        prepared.environmentId = environmentId
        prepared.threadId = threadId
        prepared.text = text
        prepared.revision = revision
        return prepared
    }
    override func dispatchPreparedRichMessage(
        prepared: PreparedRichMessage,
        messageId: String,
        attachmentsJson: String,
        dispatchMode: String,
        targetRunId: String?
    ) throws -> Bool {
        let gate = recordsLock.withLock { dispatchGate }
        gate?.hold()
        if let err = recordsLock.withLock({ dispatchMessageError }) {
            throw err
        }
        let draft = prepared as! RichDraft
        return recordsLock.withLock {
            recordedDispatchedMessages.append((
                env: draft.environmentId,
                threadId: draft.threadId,
                text: draft.text,
                attachmentsJson: attachmentsJson,
                dispatchMode: dispatchMode
            ))
            if draft.text.isEmpty { return true }
            if failEmptyDraftSave { return false }
            let key = "\(draft.environmentId):\(draft.threadId)"
            guard storedDrafts[key] == draft.text, (storedDraftRevisions[key] ?? 0) == draft.revision else {
                return false
            }
            nextDraftRevision &+= 1
            storedDraftRevisions[key] = nextDraftRevision
            storedDrafts[key] = ""
            return true
        }
    }
}

private func profile(_ id: String, url: String = "https://fixture.invalid", slot: String? = nil) -> FfiServerProfile {
    .init(environmentId: id, label: id, url: url, cfAccessOrigin: nil, tokenType: "Bearer", updatedAtMs: 0, credentialSlot: slot)
}
private func seed(_ id: String, in vault: LoginKeychainStore, url: String = "https://fixture.invalid") throws -> FfiServerProfile {
    let p = profile(id, url: url, slot: UUID().uuidString)
    let binding = CredentialBinding(environmentId: id, url: url, slot: p.credentialSlot)!
    try vault.stage(StoredCredentials(accessToken: "fixture-old", tokenType: "Bearer"), at: binding)
    return p
}

@MainActor private func drainObserver() async {
    await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
}

@MainActor private func press(_ store: ClientStore) -> PairingAttempt {
    store.showPairingSheet = true
    return store.reservePairing(on: store.pairingPresentation!)!
}

@MainActor private func check() async throws {
    let core = Core(noPointer: .init())
    let memory = MemoryKeychain(), vault = memory.store
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    let binding = CredentialBinding(environmentId: a.environmentId, url: a.url, slot: a.credentialSlot)!
    let store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let first = core.observers[0], a1 = store.connectionGeneration
    var shell = store.sidebar
    shell.projects = [.init(id: "same", title: "Fixture A", workspaceRoot: "", pinned: false, archived: false, activeThreadCount: 1)]
    shell.hud.unreadThreadCount = 7
    shell.threads = [.init(id: "same", projectId: "same", title: "A row", status: "", isLiveRun: false,
        isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
        pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)]
    let request = FfiPendingRequestCard(requestId: "request", threadId: "same", kind: "approval", prompt: nil,
        reason: nil, responseCapability: "", dismissible: false, createdAt: "", options: [], questions: [])
    await store.selectThread("same")?.value
    var detail = FfiThreadDetailViewModel(visitId: store.selectedVisitId!, threadId: "same", title: "A only", status: .empty, sequence: nil,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil, runtimeMode: nil, interactionMode: nil,
        branch: nil, worktreePath: nil, latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
        rows: [], pendingRequests: [request], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil)
    let config = FfiProviderEntry(instanceId: "p", driver: "test", displayName: "A provider", enabled: true,
                                  installed: true, version: nil, status: "", message: nil,
                                  authStatus: "unknown", authType: nil, authLabel: nil, authEmail: nil,
                                  usageUnavailableMessage: nil,
                                  canAuthenticate: false, canLogout: false, canInstall: false, isDefault: false,
                                  supportsPlanMode: false, models: [])
    let quota = FfiQuotaAccount(sourceLabel: "A quota", accountId: "a", driver: "test", email: nil, plan: nil, windows: [])
    let telemetry = FfiHostTelemetry(readAt: "A", cpuPercent: 1, rssBytes: 1, processCount: 1)
    func queue(_ o: ClientObserver, token: String) {
        o.onConnectionChanged(state: .live(environmentId: "A", serverVersion: token))
        o.onSidebarUpdated(view: shell)
        o.onConfigUpdated(providers: [config], quotaAccounts: [quota])
        o.onTelemetryUpdated(telemetry: telemetry)
        o.onThreadUpdated(view: detail)
        o.onTokenRenewed(environmentId: "A", accessToken: token, expiresAtEpochSecs: nil)
    }
    func empty() {
        precondition(store.sidebar.projects.isEmpty && store.sidebar.hud.unreadThreadCount == 0)
        precondition(store.providers.isEmpty && store.quotaAccounts.isEmpty && store.hostTelemetry == nil)
        precondition(store.activeThread == nil && store.proposals.isEmpty && !store.isLoadingProposals)
        precondition(store.proposalsProjectId == nil)
        precondition(store.errorBanner == nil && store.primaryError == nil && store.threadArchive == nil)
    }

    queue(first, token: "current")
    await drainObserver()
    precondition(store.sidebar == shell && store.activeThread == detail && store.hostTelemetry == telemetry)
    precondition(store.providers == [config] && store.quotaAccounts == [quota])
    precondition(vault.load(binding)?.accessToken == "current" && memory.updates.count == 1)

    let oldList = store.refreshProposals(projectId: "same")!
    await core.proposal.waitUntilStarted()
    store.searchQuery = "A secret filter"
    store.showDiffInspector = true
    queue(first, token: "late")
    store.connectProfile(b) // B has no cached or live snapshot.
    let second = core.observers[1]
    empty()
    precondition(a1 != store.connectionGeneration && store.searchQuery.isEmpty && !store.showDiffInspector)
    await drainObserver()
    empty()
    precondition(store.connectionState == .connecting && vault.load(binding)?.accessToken == "current" && memory.updates.count == 1)

    // Reuse both IDs: environment string or thread equality alone must not authorize old work.
    queue(first, token: "first A")
    second.onConnectionChanged(state: .authRequired(reason: "old B"))
    store.connectProfile(a)
    await store.selectThread("same")?.value
    core.proposal.finish()
    await oldList.value; await drainObserver()
    empty()
    precondition(a1 != store.connectionGeneration && store.connectionState == .connecting)
    precondition(vault.load(binding)?.accessToken == "current" && memory.updates.count == 1)
    let latest = core.observers[2]
    detail.visitId = store.selectedVisitId!
    latest.onTokenRenewed(environmentId: "B", accessToken: "wrong subject", expiresAtEpochSecs: nil)
    memory.deniedUpdate = true
    latest.onTokenRenewed(environmentId: "A", accessToken: "not shown", expiresAtEpochSecs: nil)
    latest.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "2"))
    await drainObserver()
    precondition(store.errorBanner?.contains("Login Keychain") == true && store.errorBanner?.contains("not shown") == false)
    memory.deniedUpdate = false
    queue(latest, token: "second A")
    await drainObserver()
    precondition(store.activeThread == detail && store.errorBanner == nil)
    precondition(vault.load(binding)?.accessToken == "second A" && memory.updates.count == 2)
    precondition(store.refreshProposals(projectId: "same", on: a1) == nil)
    precondition(store.refreshProposals(projectId: "no-such-project", on: store.connectionGeneration) == nil)
    store.respondApproval(threadId: "same", requestId: "request", decision: "decline", on: a1)
    store.setThreadArchived("same", archived: true, on: a1)
    precondition(core.preparedWrites == 0) // Same IDs exist in A2, but A1's controls are stale.
    store.respondApproval(threadId: "same", requestId: "request", decision: "decline", on: store.connectionGeneration)
    store.setThreadArchived("same", archived: true, on: store.connectionGeneration)
    precondition(core.preparedWrites == 2)
    let staleView = detail
    let blocked = store.selectThread("slow")!
    await core.slowOpen.waitUntilStarted()
    await store.selectThread("same")?.value
    latest.onThreadUpdated(view: staleView)
    await drainObserver()
    precondition(store.selectedThreadId == "same" && store.activeThread == nil)
    detail.visitId = store.selectedVisitId!
    latest.onThreadUpdated(view: detail)
    await drainObserver()
    core.slowOpen.finish()
    await blocked.value
    precondition(store.activeThread == detail)
    await store.selectThread(nil)?.value
    precondition(core.reserved.suffix(3).elementsEqual(["slow", "same", nil]) && store.activeThread == nil)
    precondition(core.visits.suffix(2) == ["same", "slow"]) // The late click is historical, never a new selection.
    core.pairing = Gate()
    let receipt = press(store)
    let oldPair = Task { try await store.pairAndConnect(on: receipt, url: "https://fixture.invalid",
        pairingToken: "sample", label: "", useDpop: false, cfClientId: nil, cfClientSecret: nil) }
    await core.pairing!.waitUntilStarted()
    queue(latest, token: "disconnected")
    store.disconnect()
    empty()
    await drainObserver()
    empty()
    core.pairing!.finish()
    do { try await oldPair.value; preconditionFailure("stale pairing unexpectedly applied") } catch is CancellationError {}
    precondition(store.activeProfile == nil && store.connectionState == .disconnected)
    precondition(vault.load(binding)?.accessToken == "second A" && memory.updates.count == 2)
    store.connectProfile(profile("missing"))
    precondition(store.activeProfile == nil && store.sidebar.projects.isEmpty && store.showPairingSheet)
}

@MainActor private func checkPairing() async throws {
    let memory = MemoryKeychain(), vault = memory.store, core = Core(noPointer: .init())
    let old = try seed("A", in: vault, url: "https://first.invalid")
    core.catalog = [old]
    let store = try ClientStore(core: core, credentials: vault)
    let keysBefore = memory.cells
    let newURL = "https://second.invalid"
    func start(on receipt: PairingAttempt? = nil) -> Task<Void, Error> {
        let ticket = receipt ?? press(store)
        return Task { try await store.pairAndConnect(on: ticket, url: newURL, pairingToken: "fixture", label: "fixture",
                                      useDpop: false, cfClientId: nil, cfClientSecret: nil) }
    }
    func checkRestart(url: String, token: String) throws {
        let fresh = Core(noPointer: .init())
        fresh.catalog = core.catalog
        _ = try ClientStore(core: fresh, credentials: vault)
        precondition(fresh.connections.map(\.0) == [url] && fresh.connections.map(\.1) == [token])
    }
    // Reserve from the rendered form, then close and reopen before its queued MainActor task may run.
    for inspect in [false, true] {
        let receipt = press(store), oldPresentation = store.pairingPresentation!
        let queued = inspect ? Task { _ = try await store.inspectServer(on: receipt, url: newURL,
                                                   cfClientId: nil, cfClientSecret: nil) } : start(on: receipt)
        store.showPairingSheet = false
        store.showPairingSheet = true
        precondition(store.pairingPresentation != oldPresentation && store.reservePairing(on: oldPresentation) == nil)
        do { try await queued.value; preconditionFailure() } catch is CancellationError {}
    }
    precondition(core.exchanges == 0 && core.commits == 0 && core.catalog == [old] && memory.cells == keysBefore)

    core.pairing = Gate()
    let oldForm = start()
    await core.pairing!.waitUntilStarted()
    oldForm.cancel()
    core.pairing!.finish()
    do { try await oldForm.value; preconditionFailure() } catch is CancellationError {}
    core.pairing = nil
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)

    // The system can dismiss a sheet without running its Cancel button.
    store.showPairingSheet = true
    core.pairing = Gate()
    let dismissed = start()
    await core.pairing!.waitUntilStarted()
    store.showPairingSheet = false
    core.pairing!.finish()
    do { try await dismissed.value; preconditionFailure() } catch is CancellationError {}
    core.pairing = nil
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)

    // A newer attempt supersedes the old one even when the new form fails on the same connection.
    let pending = Gate()
    core.pairing = pending
    let older = start()
    await pending.waitUntilStarted()
    core.pairing = nil
    memory.deniedAdd = true
    let receipt = press(store)
    do { try await start(on: receipt).value; preconditionFailure() } catch is LoginKeychainStore.SaveError {}
    memory.deniedAdd = false
    let used = core.exchanges
    do { try await start(on: receipt).value; preconditionFailure() } catch is CancellationError {}
    precondition(core.exchanges == used)
    pending.finish()
    do { try await older.value; preconditionFailure() } catch is CancellationError {}
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)
    try checkRestart(url: old.url, token: "fixture-old")

    memory.afterInsert = { withUnsafeCurrentTask { $0?.cancel() } }
    do { try await start().value; preconditionFailure() } catch is CancellationError {}
    memory.afterInsert = nil
    precondition(core.catalog == [old] && memory.cells == keysBefore && core.commits == 0)

    for fault in [CommitFault.before, .after] {
        core.fault = fault
        do { try await start().value; preconditionFailure() } catch is CocoaError {}
        try checkRestart(url: fault == .before ? old.url : newURL,
                         token: fault == .before ? "fixture-old" : "fixture-new")
        precondition(memory.cells[old.credentialSlot!] == keysBefore[old.credentialSlot!])
    }
    core.fault = .none
    try await start().value
    precondition(core.commits == 3 && store.activeProfile == core.catalog.first)
    try checkRestart(url: newURL, token: "fixture-new")
    core.catalog = [profile("A", url: newURL)] // No authenticated endpoint in historical Keychain JSON.
    let legacy = Core(noPointer: .init())
    legacy.catalog = core.catalog
    let readCount = memory.reads.count
    let stopped = try ClientStore(core: legacy, credentials: vault)
    precondition(legacy.connections.isEmpty && memory.reads.count == readCount && stopped.showPairingSheet)
    precondition(stopped.profiles == legacy.catalog && memory.cells[old.credentialSlot!] == keysBefore[old.credentialSlot!])
}

@MainActor private func checkDualSessions() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let store = try ClientStore(core: core, credentials: vault)
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false,
              isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
              pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil,
              branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("left"), row("right")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("left")?.value
    await store.selectSecondaryThread("right")?.value
    let left = store.composer.visit!, right = store.secondaryComposer.visit!
    let rightId = UInt64(core.reserved.count)
    let generation = store.connectionGeneration
    store.editDraft("left draft", on: left)
    store.editSecondaryDraft("right draft", on: right)
    store.editDraft("must not cross", on: right)
    store.editSecondaryDraft("must not cross", on: left)
    precondition(store.composer.text == "left draft" && store.secondaryComposer.text == "right draft")
    // Typing must not synchronously write to SQLite on the main thread.
    precondition(core.draftSaveCount == 0 && core.draftSavesOnMain == 0)
    await store.waitForPendingDraftSaves()
    precondition(core.savedDrafts == ["A:left": "left draft", "A:right": "right draft"])
    precondition(core.draftSavesOnMain == 0)
    precondition(store.selectThread("right") == nil && store.selectSecondaryThread("left") == nil)

    func detail(_ id: String, visit: UInt64) -> FfiThreadDetailViewModel {
        let request = FfiPendingRequestCard(requestId: "same-request-id", threadId: id,
            kind: "approval", prompt: nil, reason: nil, responseCapability: "", dismissible: false,
            createdAt: "", options: [], questions: [])
        return .init(visitId: visit, threadId: id, title: id, status: .live, sequence: nil,
            activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil, runtimeMode: nil, interactionMode: nil,
            branch: nil, worktreePath: nil, latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
            rows: [], pendingRequests: [request], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil)
    }
    let leftDetail = detail("left", visit: store.selectedVisitId!)
    let rightDetail = detail("right", visit: rightId)
    observer.onThreadUpdated(view: detail("right", visit: leftDetail.visitId))
    observer.onThreadUpdated(view: leftDetail)
    await drainObserver()
    precondition(store.activeThread == leftDetail && store.secondaryThread == nil)
    precondition(WorkbenchSession.secondary.summary(in: store).status == .waiting)
    var running = leftDetail
    running.activeRunId = "run"
    running.pendingRequests = []
    var waiting = rightDetail
    waiting.activeRunId = "other-run"
    waiting.title = "审阅\n改动"
    observer.onThreadUpdated(view: running)
    observer.onThreadUpdated(view: waiting)
    await drainObserver()
    let leftSession = WorkbenchSession.primary.summary(in: store)
    let rightSession = WorkbenchSession.secondary.summary(in: store)
    precondition(leftSession.status == .active && leftSession.title == "left")
    precondition(rightSession.status == .attention && rightSession.title == "审阅 改动")
    precondition(store.selectedThreadId == "left" && store.secondaryThreadId == "right")
    waiting.pendingRequests = []
    waiting.activeRunId = nil
    observer.onThreadUpdated(view: waiting)
    await drainObserver()
    precondition(WorkbenchSession.secondary.summary(in: store).status == .ready)
    observer.onThreadUpdated(view: leftDetail)
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    precondition(store.activeThread == leftDetail && store.secondaryThread == rightDetail)
    observer.onConnectionChanged(state: .connecting)
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    await drainObserver()
    precondition(store.activeThread?.status == .cached && store.secondaryThread?.status == .cached)
    precondition(WorkbenchSession.primary.summary(in: store).status == .notLive)
    precondition(WorkbenchSession.secondary.summary(in: store).status == .notLive)
    store.respondSecondaryApproval(threadId: "right", requestId: "same-request-id", decision: "decline", on: generation)
    precondition(core.recordedApprovalTargets.isEmpty)
    observer.onSidebarUpdated(view: shell)
    observer.onThreadUpdated(view: leftDetail)
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    store.respondSecondaryApproval(threadId: "left", requestId: "same-request-id", decision: "decline", on: generation)
    store.respondSecondaryApproval(threadId: "right", requestId: "same-request-id", decision: "decline", on: generation)
    precondition(core.recordedApprovalTargets == ["A:right:same-request-id"])
    await store.selectSecondaryThread(nil)?.value
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    precondition(store.secondaryThread == nil && store.activeThread == leftDetail)
    precondition(WorkbenchSession.secondary.summary(in: store).title == nil)
    await store.selectSecondaryThread("right")?.value
    precondition(store.secondaryComposer.text == "right draft")
    store.connectProfile(b)
    observer.onThreadUpdated(view: rightDetail)
    await drainObserver()
    precondition(store.activeProfile == b && store.activeThread == nil && store.secondaryThread == nil)
    precondition(store.composer.visit == nil && store.secondaryComposer.visit == nil)
}

@MainActor private func checkSettingsPermissionsAndWorktree() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    core.settingsByEnv = [
        "A": #"{"defaultAutoPull":true}"#,
        "B": #"{"defaultAutoPull":false}"#,
    ]
    let store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let obsA = core.observers[0]
    obsA.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    obsA.onSessionPermissionsUpdated(permissions: ["orchestration:read"])
    await drainObserver()

    await store.loadServerSettings()?.value
    precondition(store.hasLoadedServerSettingsForActiveProfile)
    precondition(store.serverSettingsJson == #"{"defaultAutoPull":true}"#)
    precondition(store.decodedServerSettings.bool("defaultAutoPull", fallback: false) == true)
    precondition(store.serverSettingsDecodeCount == 1)
    // Reloading unchanged settings JSON does not re-decode.
    await store.loadServerSettings()?.value
    precondition(store.serverSettingsDecodeCount == 1)
    // Read-only session must disable and block settings writes.
    precondition(!store.canWriteServerSettings && !store.canEditServerSettings)
    precondition(store.serverSettingsWriteDisabledReason?.contains("settings:write") == true)
    precondition(store.updateServerSettings(patch: ["defaultAutoPull": false]) == nil)
    precondition(core.settingsWrites.isEmpty)

    // Granting settings:write enables writes to A.
    obsA.onSessionPermissionsUpdated(permissions: ["orchestration:read", "settings:write"])
    await drainObserver()
    precondition(store.canWriteServerSettings && store.canEditServerSettings)
    await store.updateServerSettings(patch: ["defaultAutoPull": false])?.value
    precondition(core.settingsWrites.count == 1 && core.settingsWrites[0].0 == "A")
    precondition(store.decodedServerSettings.bool("defaultAutoPull", fallback: true) == false)
    precondition(store.serverSettingsDecodeCount == 2)

    // Start a slow settings load on A, then switch to B before it finishes.
    let slowA = Gate()
    core.settingsGate = slowA
    let staleLoad = store.loadServerSettings()!
    await slowA.waitUntilStarted()

    store.connectProfile(b)
    let obsB = core.observers[1]
    // Cache, loading state, and permissions must all clear on server switch.
    precondition(store.serverSettingsJson == nil)
    precondition(store.decodedServerSettings == .empty)
    precondition(!store.hasLoadedServerSettingsForActiveProfile)
    precondition(!store.isLoadingServerSettings)
    precondition(store.sessionPermissions == nil)
    precondition(!store.canEditServerSettings)

    // Releasing A's delayed settings load must not populate B's cache.
    core.settingsGate = nil
    slowA.finish()
    await staleLoad.value
    precondition(store.serverSettingsJson == nil && !store.hasLoadedServerSettingsForActiveProfile)

    // Writes to B are blocked until B is live, permitted, and has loaded its own settings.
    let slowB = Gate()
    core.settingsGate = slowB
    obsB.onConnectionChanged(state: .live(environmentId: "B", serverVersion: "1.0"))
    obsB.onSessionPermissionsUpdated(permissions: ["orchestration:read", "settings:write"])
    await drainObserver()
    await slowB.waitUntilStarted()
    precondition(store.updateServerSettings(patch: ["defaultAutoPull": true]) == nil)
    core.settingsGate = nil
    slowB.finish()
    await store.loadServerSettings()?.value
    precondition(store.hasLoadedServerSettingsForActiveProfile)
    precondition(store.serverSettingsJson == #"{"defaultAutoPull":false}"#)
    precondition(store.decodedServerSettings.bool("defaultAutoPull", fallback: true) == false)
    precondition(store.serverSettingsDecodeCount == 3)
    await store.updateServerSettings(patch: ["defaultAutoPull": true])?.value
    precondition(core.settingsWrites.count == 2 && core.settingsWrites[1].0 == "B")
    precondition(store.decodedServerSettings.bool("defaultAutoPull", fallback: false) == true)
    precondition(store.serverSettingsDecodeCount == 4)

    // Verify worktree path takes precedence over project workspace root for Git/terminal/@search.
    var shell = store.sidebar
    shell.status = .live
    shell.projects = [.init(id: "p1", title: "App", workspaceRoot: "/repos/main", pinned: false, archived: false, activeThreadCount: 2)]
    shell.threads = [
        .init(id: "t-wt", projectId: "p1", title: "WT", status: "idle", isLiveRun: false, isUnread: false,
              pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
              pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil, branch: "feat/wt",
              worktreePath: "/repos/worktrees/feat-wt", visibleItemCount: 0, updatedAt: nil),
        .init(id: "t-root", projectId: "p1", title: "Root", status: "idle", isLiveRun: false, isUnread: false,
              pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
              pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil, branch: "main",
              worktreePath: nil, visibleItemCount: 0, updatedAt: nil),
    ]
    obsB.onSidebarUpdated(view: shell)
    await drainObserver()
    precondition(store.sidebarSections.count == 1 && store.sidebarSections[0].id == "p1")
    precondition(store.sidebarSections[0].threads.map(\.id) == ["t-wt", "t-root"])
    let sidebarRebuildsAfterSnapshot = store.sidebarGroupRebuildCount
    // Re-delivering the identical sidebar snapshot does not rebuild groups.
    obsB.onSidebarUpdated(view: shell)
    await drainObserver()
    precondition(store.sidebarGroupRebuildCount == sidebarRebuildsAfterSnapshot)
    // Filtering rebuilds once; whitespace-equivalent query hits memoized cache.
    store.searchQuery = "wt"
    precondition(store.sidebarSections.count == 1 && store.sidebarSections[0].threads.map(\.id) == ["t-wt"])
    precondition(store.sidebarGroupRebuildCount == sidebarRebuildsAfterSnapshot + 1)
    store.searchQuery = "  WT  "
    precondition(store.sidebarGroupRebuildCount == sidebarRebuildsAfterSnapshot + 1)
    store.searchQuery = ""
    precondition(store.sidebarSections[0].threads.map(\.id) == ["t-wt", "t-root"])
    precondition(store.sidebarGroupRebuildCount == sidebarRebuildsAfterSnapshot + 2)
    precondition(store.workspaceRoot(for: "t-wt") == "/repos/worktrees/feat-wt")
    precondition(store.checkoutTarget(for: "t-wt")?.isWorktree == true)
    precondition(store.workspaceRoot(for: "t-root") == "/repos/main")
    precondition(store.checkoutTarget(for: "t-root")?.isWorktree == false)
    precondition(store.workspaceRoot(for: "unknown-thread") == nil)

    // Detail worktreePath overrides sidebar worktreePath.
    await store.selectThread("t-wt")?.value
    let wtDetail = FfiThreadDetailViewModel(
        visitId: store.selectedVisitId!, threadId: "t-wt", title: "WT", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil, runtimeMode: nil, interactionMode: nil,
        branch: "feat/wt-updated", worktreePath: "/repos/worktrees/feat-wt-2", latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
        rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    )
    obsB.onThreadUpdated(view: wtDetail)
    await drainObserver()
    precondition(store.workspaceRoot(for: "t-wt") == "/repos/worktrees/feat-wt-2")
    precondition(store.threadBranch(for: "t-wt") == "feat/wt-updated")

    // Pending attachments stay scoped to t-wt and do not leak to t-root.
    let visitWt = store.composer.visit!
    let shot = PendingImageAttachment(id: "img_1", name: "secret.png", mimeType: "image/png", data: Data([1, 2, 3]))
    precondition(store.appendAttachments([shot], on: visitWt))
    precondition(store.pendingAttachments(for: visitWt) == [shot])
    await store.selectThread("t-root")?.value
    let visitRoot = store.composer.visit!
    precondition(store.pendingAttachments(for: visitRoot).isEmpty)
    precondition(!store.appendAttachments([shot], on: visitWt))
}

@MainActor private func checkRichSendBoundToOriginatingEnvironment() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault), b = try seed("B", in: vault)
    let store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let obsA = core.observers[0]
    obsA.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    await drainObserver()

    await store.selectThread("t-a")?.value
    let visitA = store.composer.visit!
    store.editDraft("secret for A", on: visitA)
    let secretImage = PendingImageAttachment(id: "img_secret", name: "secret.png", mimeType: "image/png", data: Data([1, 2, 3]))
    precondition(store.appendAttachments([secretImage], on: visitA))

    // Queue a rich send on A, then switch to profile B before the scheduled Task executes.
    let queuedSend = store.submitRichMessage(
        on: visitA,
        dispatchMode: "start_immediately",
        targetRunId: nil
    )!
    precondition(store.composer.isSending && store.isRichSending())
    store.connectProfile(b)
    await queuedSend.value
    precondition(core.rpcCalls.isEmpty, "queued rich upload must make zero calls after profile switch, got: \(core.rpcCalls)")
    precondition(core.dispatchedMessages.isEmpty, "queued rich send must not dispatch after profile switch")
    precondition(store.activeProfile == b && store.errorBanner == nil)

    // Also verify switching profile while A's attachment upload is in flight stops dispatch and never touches B.
    store.connectProfile(a)
    let obsA2 = core.observers[2]
    obsA2.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    await drainObserver()
    await store.selectThread("t-a")?.value
    let visitA2 = store.composer.visit!
    store.editDraft("in-flight A", on: visitA2)
    precondition(store.appendAttachments([secretImage], on: visitA2))

    let uploadGate = Gate()
    core.setRpcGate(uploadGate)
    let inFlightSend = store.submitRichMessage(
        on: visitA2,
        dispatchMode: "start_immediately",
        targetRunId: nil
    )!
    precondition(store.composer.isSending && store.composer.hasPendingSubmission(for: visitA2.origin))
    await uploadGate.waitUntilStarted()
    store.connectProfile(b)
    let obsB = core.observers[3]
    core.setRpcGate(nil)
    uploadGate.finish()
    await inFlightSend.value
    precondition(core.rpcCalls.count == 1 && core.rpcCalls[0].env == "A")
    precondition(!core.rpcCalls.contains(where: { $0.env == "B" }))
    precondition(core.dispatchedMessages.isEmpty, "switching profile mid-upload must abort message dispatch")
    precondition(store.errorBanner == nil)

    // Normal rich send on B uploads and dispatches explicitly to B and clears the draft/attachments.
    obsB.onConnectionChanged(state: .live(environmentId: "B", serverVersion: "1.0"))
    await drainObserver()
    await store.selectThread("t-b")?.value
    let visitB = store.composer.visit!
    store.editDraft("hello B", on: visitB)
    let okImage = PendingImageAttachment(id: "img_b", name: "b.png", mimeType: "image/png", data: Data([4, 5, 6]))
    precondition(store.appendAttachments([okImage], on: visitB))
    await store.submitRichMessage(
        on: visitB,
        dispatchMode: "queue_after_active",
        targetRunId: "run-1"
    )?.value
    precondition(core.rpcCalls.count == 2 && core.rpcCalls[1].env == "B" && core.rpcCalls[1].method == "assets.persistChatAttachments")
    precondition(core.dispatchedMessages.count == 1 && core.dispatchedMessages[0].env == "B" && core.dispatchedMessages[0].threadId == "t-b")
    precondition(core.dispatchedMessages[0].text == "hello B" && core.dispatchedMessages[0].dispatchMode == "queue_after_active")
    precondition(store.pendingAttachments(for: visitB).isEmpty && store.composer.text.isEmpty && !store.composer.isSending)
}

@MainActor private func checkThreadDeltas() async throws {
    let core = Core(noPointer: .init()), memory = MemoryKeychain(), vault = memory.store
    let a = try seed("A", in: vault), store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let obs = core.observers[0]
    func sidebarRow(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "p1", title: id, status: "idle", isLiveRun: false, isUnread: false, pinned: false,
              settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
              latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    func row(_ pos: UInt64, _ id: String, text: String? = nil, detail: String? = nil, streaming: Bool = false) -> FfiTranscriptRow {
        let status = streaming ? "streaming" : "completed"
        return FfiTranscriptRow(
            position: pos, itemId: id, itemType: "assistant_message", ordinal: Int64(pos) + 1, runId: "run-1",
            status: status, streaming: streaming, title: nil, text: text,
            detail: detail, createdAt: "t0", updatedAt: "t0"
        )
    }
    func meta(_ title: String, _ status: FfiSyncStatus, _ seq: UInt64?, _ chars: UInt64) -> FfiThreadMetadata {
        .init(title: title, status: status, sequence: seq, activeRunId: "run-1", activeRunStatus: "running",
              providerInstanceId: nil, modelLabel: "model-a", modelSelection: nil, runtimeMode: "full-access", interactionMode: "default", branch: "main",
              worktreePath: nil, latestRunOutputChars: chars, telemetry: emptyTurnTelemetry, pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil)
    }

    var shell = store.sidebar; shell.status = .live; shell.threads = [sidebarRow("left"), sidebarRow("right")]
    obs.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    obs.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("left")?.value; await store.selectSecondaryThread("right")?.value
    let leftVisit = store.selectedVisitId!, rightVisit = UInt64(core.reserved.count)

    obs.onThreadDelta(delta: .init(visitId: leftVisit, threadId: "left", metadata: meta("Early", .live, 1, 1),
                                   removedItemIds: [], upserts: [row(0, "early", text: "nope")], textAppends: []))
    await drainObserver()
    precondition(store.activeThread == nil && store.activeThreadRowIndexCount == 0)

    let leftSnap = FfiThreadDetailViewModel(visitId: leftVisit, threadId: "left", title: "Left", status: .live, sequence: 1,
        activeRunId: "run-1", activeRunStatus: "running", providerInstanceId: nil, modelLabel: "model-a", modelSelection: nil, runtimeMode: "full-access",
        interactionMode: "default", branch: "main", worktreePath: nil, latestRunOutputChars: 5, telemetry: emptyTurnTelemetry,
        rows: [row(0, "l0", text: "Hello", streaming: true)], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil)
    let rightSnap = FfiThreadDetailViewModel(visitId: rightVisit, threadId: "right", title: "Right", status: .live, sequence: 1,
        activeRunId: "run-2", activeRunStatus: "running", providerInstanceId: nil, modelLabel: "model-b", modelSelection: nil, runtimeMode: "full-access",
        interactionMode: "default", branch: "main", worktreePath: nil, latestRunOutputChars: 2, telemetry: emptyTurnTelemetry,
        rows: [row(0, "r0", text: "Hi", streaming: true)], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil)
    obs.onThreadUpdated(view: leftSnap); obs.onThreadUpdated(view: rightSnap)
    await drainObserver()
    precondition(store.activeThread?.rows.isEmpty == true && store.secondaryThread?.rows.isEmpty == true)
    precondition(store.activeThreadRowIndex(for: "l0") == 0 && store.secondaryThreadRowIndex(for: "r0") == 0)
    let l0Box = store.activeThreadRows.rows[0]

    obs.onThreadDelta(delta: .init(visitId: leftVisit, threadId: "left", metadata: meta("Left Updated", .live, 2, 11),
        removedItemIds: [], upserts: [row(1, "l1", text: "Second")],
        textAppends: [.init(position: 0, itemId: "l0", textAppend: " world", detailAppend: "d1", status: "completed", streaming: false, updatedAt: "t2")]))
    obs.onThreadDelta(delta: .init(visitId: rightVisit, threadId: "right", metadata: meta("Right Updated", .live, 2, 6),
        removedItemIds: [], upserts: [],
        textAppends: [.init(position: 0, itemId: "r0", textAppend: " there", detailAppend: nil, status: "completed", streaming: false, updatedAt: "t2")]))
    obs.onThreadDelta(delta: .init(visitId: leftVisit + 999, threadId: "left", metadata: meta("Stale", .live, 99, 999), removedItemIds: ["l0"], upserts: [], textAppends: []))
    obs.onThreadDelta(delta: .init(visitId: leftVisit, threadId: "right", metadata: meta("Wrong", .live, 99, 999), removedItemIds: ["l0"], upserts: [], textAppends: []))
    obs.onThreadDelta(delta: .init(visitId: leftVisit, threadId: "left", metadata: nil, removedItemIds: [], upserts: [], textAppends: []))
    await drainObserver()
    precondition(store.activeThread?.title == "Left Updated" && store.activeThreadRows.count == 2)
    precondition(store.activeThreadRows.rows[0] === l0Box)
    precondition(l0Box.row.text == "Hello world" && l0Box.row.detail == "d1")
    precondition(store.activeThreadRowIndex(for: "l0") == 0 && store.activeThreadRowIndex(for: "l1") == 1)
    precondition(store.secondaryThread?.title == "Right Updated" && store.secondaryThreadRows.row(for: "r0")?.text == "Hi there")

    obs.onThreadDelta(delta: .init(visitId: leftVisit, threadId: "left", metadata: nil,
        removedItemIds: ["l0"], upserts: [row(0, "l-head", text: "Head")], textAppends: []))
    await drainObserver()
    precondition(store.activeThreadRows.rows.map(\.itemId) == ["l-head", "l1"])
    precondition(store.activeThreadRows.rows.map { $0.row.position } == [0, 1])
    precondition(store.activeThreadRowIndex(for: "l0") == nil && store.activeThreadRowIndex(for: "l-head") == 0 && store.activeThreadRowIndex(for: "l1") == 1)

    obs.onConnectionChanged(state: .connecting); obs.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    await drainObserver()
    precondition(store.activeThread?.status == .cached)
    obs.onThreadDelta(delta: .init(visitId: leftVisit, threadId: "left", metadata: meta("Left Updated", .live, 3, 11),
        removedItemIds: [], upserts: [], textAppends: []))
    await drainObserver()
    precondition(store.activeThread?.status == .live && store.activeThreadRows.rows.map(\.itemId) == ["l-head", "l1"])

    let rowCount = 2_000, tickCount = 200
    var largeSnap = leftSnap
    largeSnap.rows = (0..<rowCount).map { (i: Int) -> FfiTranscriptRow in
        let isLast = i == rowCount - 1
        return row(UInt64(i), "row-\(i)", text: "Message \(i)", streaming: isLast)
    }
    largeSnap.sequence = 10
    obs.onThreadUpdated(view: largeSnap)
    await drainObserver()
    precondition(store.activeThreadRows.count == rowCount && store.activeThreadRowIndex(for: "row-1999") == 1999)

    let lastPos = UInt64(rowCount - 1)
    let deltas: [FfiThreadDelta] = (0..<tickCount).map { (tick: Int) -> FfiThreadDelta in
        let seq = UInt64(11 + tick)
        let chars = UInt64(100 + tick * 8)
        let append = FfiTranscriptRowTextAppend(
            position: lastPos, itemId: "row-1999", textAppend: " tok\(tick)",
            detailAppend: nil, status: "streaming", streaming: true, updatedAt: "t-\(tick)"
        )
        return FfiThreadDelta(
            visitId: leftVisit, threadId: "left",
            metadata: meta("Left Updated", .live, seq, chars),
            removedItemIds: [], upserts: [], textAppends: [append]
        )
    }
    let realCore = try ZxczClientCore.newInMemory()
    let firstBox = store.activeThreadRows.rows[0]
    let tailBox = store.activeThreadRows.rows[rowCount - 1]
    var durationsMs: [Double] = []
    durationsMs.reserveCapacity(tickCount)
    for (tick, delta) in deltas.enumerated() {
        // Retain the previous displayed rows, tail row value, and thread metadata across each tick.
        let retainedRows = store.activeThreadRows.rows
        let retainedTailRow = tailBox.row
        let retainedThread = store.activeThread
        let rowsListChanged = ObservationFlag(), firstRowChanged = ObservationFlag(), tailRowChanged = ObservationFlag()
        let activeThreadChanged = ObservationFlag(), telemetryChanged = ObservationFlag()
        withObservationTracking { _ = store.activeThreadRows.rows } onChange: { rowsListChanged.tripped = true }
        withObservationTracking { _ = firstBox.row } onChange: { firstRowChanged.tripped = true }
        withObservationTracking { _ = tailBox.row } onChange: { tailRowChanged.tripped = true }
        withObservationTracking { _ = store.activeThread } onChange: { activeThreadChanged.tripped = true }
        withObservationTracking {
            _ = store.liveTelemetry.activeSequence
            _ = store.liveTelemetry.activeLatestRunOutputChars
            _ = store.liveTelemetry.activeTelemetry
        } onChange: { telemetryChanged.tripped = true }

        let start = CFAbsoluteTimeGetCurrent()
        obs.onThreadDelta(delta: delta)
        await drainObserver()
        let rendered = realCore.renderMarkdown(itemId: tailBox.itemId, markdown: tailBox.row.text ?? "")
        durationsMs.append((CFAbsoluteTimeGetCurrent() - start) * 1_000.0)

        precondition(!rendered.isEmpty)
        precondition(!rowsListChanged.tripped && !firstRowChanged.tripped && tailRowChanged.tripped,
                     "Streaming delta with metadata must invalidate only the streaming row, not the 2,000-row list")
        precondition(telemetryChanged.tripped,
                     "Streaming delta with sequence/output-char updates must notify ThreadLiveTelemetryStore")
        if tick > 0 {
            precondition(!activeThreadChanged.tripped,
                         "Sequence/telemetry-only streaming delta must not invalidate store.activeThread")
        }
        precondition(store.activeThreadRows.rows[rowCount - 1] === tailBox)
        precondition(retainedRows.count == rowCount && retainedTailRow.itemId == "row-1999" && retainedThread != nil)
    }
    let sorted = durationsMs.sorted()
    let avgMs = durationsMs.reduce(0.0, +) / Double(tickCount)
    let p95Ms = sorted[Int(Double(tickCount - 1) * 0.95)]
    let maxMs = sorted.last ?? 0.0
    print(String(format: "ClientStore 2,000-row retained-view + markdown delta ticks (%d ticks): avg=%.4f ms, p95=%.4f ms, max=%.4f ms", tickCount, avgMs, p95Ms, maxMs))
    precondition(avgMs < 2.0 && p95Ms < 2.0, "Expected ClientStore main-thread delta tick < 2.0 ms on 2,000 rows, got avg=\(avgMs) p95=\(p95Ms)")
    precondition(tailBox.row.text?.hasSuffix(" tok199") == true && store.activeThread?.sequence == UInt64(10 + tickCount))

    await store.selectThread(nil)?.value
    precondition(store.activeThreadRows.count == 0 && store.activeThreadRowIndexCount == 0 && store.secondaryThreadRowIndexCount == 1)
    store.disconnect()
    precondition(store.activeThreadRowIndexCount == 0 && store.secondaryThreadRowIndexCount == 0 && store.secondaryThreadRows.count == 0)
    precondition(!memory.reads.isEmpty)
}

@MainActor private func checkUserInputActions() async throws {
    let core = Core(noPointer: .init()), memory = MemoryKeychain(), vault = memory.store
    let a = try seed("A", in: vault), store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false, isUnread: false, pinned: false,
              settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
              latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("primary"), row("secondary")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()

    await store.selectThread("primary")?.value
    await store.selectSecondaryThread("secondary")?.value
    let primaryVisit = store.selectedVisitId!, secondaryVisit = UInt64(core.reserved.count)
    let generation = store.connectionGeneration, staleGeneration = UUID()
    func card(_ id: String, thread: String, cap: String, dismissible: Bool) -> FfiPendingRequestCard {
        .init(requestId: id, threadId: thread, kind: "user_input", prompt: nil, reason: nil,
              responseCapability: cap, dismissible: dismissible, createdAt: "", options: [], questions: [])
    }
    func detail(_ id: String, visit: UInt64, requests: [FfiPendingRequestCard]) -> FfiThreadDetailViewModel {
        .init(visitId: visit, threadId: id, title: id, status: .live, sequence: 1, activeRunId: nil, activeRunStatus: nil,
              providerInstanceId: nil, modelLabel: nil, modelSelection: nil, runtimeMode: nil, interactionMode: nil, branch: nil, worktreePath: nil,
              latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: requests, subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil)
    }
    observer.onThreadUpdated(view: detail("primary", visit: primaryVisit, requests: [
        card("req-live", thread: "primary", cap: "live", dismissible: false),
        card("req-msg", thread: "primary", cap: "message", dismissible: true),
        card("req-dead", thread: "primary", cap: "not_resumable", dismissible: false),
    ]))
    observer.onThreadUpdated(view: detail("secondary", visit: secondaryVisit, requests: [
        card("req-sec", thread: "secondary", cap: "message", dismissible: true),
    ]))
    await drainObserver()

    var finishedCount = 0
    store.respondUserInput(threadId: "primary", requestId: "req-live", answers: ["region": .text("us-east-1")], on: staleGeneration) { finishedCount += 1 }
    store.respondUserInput(threadId: "primary", requestId: "req-dead", answers: ["region": .text("us-east-1")], on: generation) { finishedCount += 1 }
    store.dismissUserInput(threadId: "primary", requestId: "req-live", on: generation) { finishedCount += 1 }
    store.dismissUserInput(threadId: "primary", requestId: "req-msg", on: staleGeneration) { finishedCount += 1 }
    precondition(core.recordedUserInputResponses.isEmpty && core.recordedUserInputDismissals.isEmpty && finishedCount == 4)

    store.respondUserInput(threadId: "primary", requestId: "req-live",
                           answers: ["region": .text("us-east-1"), "extras": .choices(["Metrics"])], on: generation)
    store.respondUserInput(threadId: "primary", requestId: "req-msg", answers: ["confirm": .text("Yes")], on: generation)
    store.dismissUserInput(threadId: "primary", requestId: "req-msg", on: generation)
    store.respondSecondaryUserInput(threadId: "secondary", requestId: "req-sec", answers: ["confirm": .text("Proceed")], on: generation)
    store.dismissSecondaryUserInput(threadId: "secondary", requestId: "req-sec", on: generation)
    await drainObserver()

    precondition(core.recordedUserInputResponses.count == 3)
    precondition(core.recordedUserInputResponses[0].requestId == "req-live" && core.recordedUserInputResponses[0].answersJson == #"{"extras":["Metrics"],"region":"us-east-1"}"#)
    precondition(core.recordedUserInputResponses[1].requestId == "req-msg" && core.recordedUserInputResponses[1].answersJson == #"{"confirm":"Yes"}"#)
    precondition(core.recordedUserInputResponses[2].threadId == "secondary" && core.recordedUserInputResponses[2].requestId == "req-sec")
    precondition(core.recordedUserInputDismissals.count == 2)
    precondition(core.recordedUserInputDismissals[0].threadId == "primary" && core.recordedUserInputDismissals[0].requestId == "req-msg")
    precondition(core.recordedUserInputDismissals[1].threadId == "secondary" && core.recordedUserInputDismissals[1].requestId == "req-sec")
}

@MainActor private func checkDraftDebounceAndLifecycleFlush() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault)
    // Use a long debounce so only explicit flushes (switch / quit) can persist before waitForPendingDraftSaves.
    let store = try ClientStore(
        core: core,
        credentials: vault,
        draftDebounceNanoseconds: 5_000_000_000,
        draftMaxWaitNanoseconds: 5_000_000_000
    )
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false,
              isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
              pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil,
              branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("t1"), row("t2"), row("t3")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()

    // 1. Typing does not call saveDraft on the main thread; switching threads flushes asynchronously off-main.
    await store.selectThread("t1")?.value
    let v1 = store.composer.visit!
    store.editDraft("typing-1", on: v1)
    store.editDraft("typing-12", on: v1)
    precondition(core.draftSaveCount == 0 && core.draftSavesOnMain == 0)

    let switchGate = Gate()
    core.setDraftSaveGate(switchGate)
    let switchTask = store.selectThread("t2")!
    // selectThread must return immediately without blocking the main thread while SQLite is busy.
    await switchGate.waitUntilStarted()
    switchGate.finish()
    await switchTask.value
    precondition(core.savedDrafts["A:t1"] == "typing-12" && core.draftSavesOnMain == 0)
    let v2 = store.composer.visit!

    // 2. Pressing Return immediately after typing flushes off-main without blocking the main actor.
    observer.onThreadUpdated(view: FfiThreadDetailViewModel(
        visitId: store.selectedVisitId!, threadId: "t2", title: "t2", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil, runtimeMode: nil, interactionMode: nil,
        branch: nil, worktreePath: nil, latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
        rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    store.editDraft("send immediately", on: v2)
    let sendGate = Gate()
    core.setDraftSaveGate(sendGate)
    let sendTask = store.sendCurrentMessage(on: v2)!
    await sendGate.waitUntilStarted()
    precondition(store.sendCurrentMessage(on: v2) == nil)
    sendGate.finish()
    await sendTask.value
    precondition(core.sentMessages.count == 1 && core.sentMessages[0].thread == "t2" && core.sentMessages[0].text == "send immediately")
    precondition(core.draftSavesOnMain == 0 && core.savedDrafts["A:t2"] == "" && store.composer.text.isEmpty)

    // 3. Rich send flushes a debounced draft before prepareRichMessage and clears it cleanly even after switching away.
    await store.selectThread("t1")?.value
    let v1b = store.composer.visit!
    precondition(store.composer.text == "typing-12")
    store.editDraft("sent with image", on: v1b)
    let image = PendingImageAttachment(id: "img_clear", name: "shot.png", mimeType: "image/png", data: Data([7, 8, 9]))
    precondition(store.appendAttachments([image], on: v1b))
    let uploadGate = Gate()
    core.setRpcGate(uploadGate)
    let richSend = store.submitRichMessage(
        on: v1b, dispatchMode: "start_immediately", targetRunId: nil
    )!
    await uploadGate.waitUntilStarted()
    await store.selectThread("t2")?.value
    precondition(core.savedDrafts["A:t1"] == "sent with image")
    precondition(!store.composer.needsSave && !store.secondaryComposer.needsSave)

    core.setRpcGate(nil)
    uploadGate.finish()
    await richSend.value
    precondition(core.savedDrafts["A:t1"] == "")
    precondition(!store.composer.needsSave && !store.secondaryComposer.needsSave)

    // 4. Unsaved primary & secondary drafts flush synchronously on NSApplication.willTerminateNotification.
    let v2b = store.composer.visit!
    await store.selectSecondaryThread("t3")?.value
    let v3 = store.secondaryComposer.visit!
    store.editDraft("before quit primary", on: v2b)
    store.editSecondaryDraft("before quit secondary", on: v3)
    precondition(core.savedDrafts["A:t2"] == "" && core.savedDrafts["A:t3"] == nil)

    NotificationCenter.default.post(name: NSApplication.willTerminateNotification, object: nil)
    precondition(core.savedDrafts["A:t2"] == "before quit primary")
    precondition(core.savedDrafts["A:t3"] == "before quit secondary")
    precondition(!store.composer.needsSave && !store.secondaryComposer.needsSave)
    store.disconnect()
}

@MainActor private func checkSendSelectionAndFailureRaces() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault)
    let store = try ClientStore(
        core: core,
        credentials: vault,
        draftDebounceNanoseconds: 5_000_000_000,
        draftMaxWaitNanoseconds: 5_000_000_000
    )
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false,
              isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
              pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil,
              branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    func detail(_ id: String, visit: UInt64, runId: String?, runStatus: String? = nil) -> FfiThreadDetailViewModel {
        .init(visitId: visit, threadId: id, title: id, status: .live, sequence: 1,
              activeRunId: runId, activeRunStatus: runStatus ?? (runId == nil ? nil : "running"), providerInstanceId: nil, modelLabel: nil, modelSelection: nil, runtimeMode: nil, interactionMode: nil,
              branch: nil, worktreePath: nil, latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
              rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("t1"), row("t2"), row("t3")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()

    // 1. Reserve text and steerRunId at Return, lock edits during flush, and run prepareMessage off-main.
    await store.selectThread("t2")?.value
    let v2 = store.composer.visit!
    observer.onThreadUpdated(view: detail("t2", visit: store.selectedVisitId!, runId: "run-steer"))
    await drainObserver()
    store.editDraft("steer me", on: v2)
    let saveGate = Gate()
    let prepGate = Gate()
    core.setDraftSaveGate(saveGate)
    core.setPrepareMessageGate(prepGate)
    let sendTask = store.sendCurrentMessage(on: v2)!
    precondition(store.composer.isSending)
    await saveGate.waitUntilStarted()
    // Typing and run changes after Return must not alter the reserved submission.
    store.editDraft("must not sneak into send", on: v2)
    precondition(store.composer.text == "steer me")
    observer.onThreadUpdated(view: detail("t2", visit: store.selectedVisitId!, runId: nil))
    await drainObserver()
    saveGate.finish()
    await prepGate.waitUntilStarted()
    precondition(core.prepareMessagesOnMain == 0)
    prepGate.finish()
    await sendTask.value
    precondition(core.sentMessages.count == 1)
    precondition(core.sentMessages[0].text == "steer me" && core.sentMessages[0].steerRunId == "run-steer")
    precondition(core.draftSavesOnMain == 0 && core.prepareMessagesOnMain == 0)

    // 1b. A queued (non-running) active run must never be targeted by steer_active.
    observer.onThreadUpdated(view: detail("t2", visit: store.selectedVisitId!, runId: "run-queued-9", runStatus: "queued"))
    await drainObserver()
    precondition(store.activeThread?.activeRunId == "run-queued-9")
    precondition(store.activeThread?.steerableRunId == nil)
    store.editDraft("follow up while queued", on: v2)
    await store.sendCurrentMessage(on: v2)?.value
    precondition(core.sentMessages.count == 2)
    precondition(core.sentMessages[1].text == "follow up while queued" && core.sentMessages[1].steerRunId == nil)

    // 2. Keep submission locked during !cleared recovery load so edits cannot be discarded.
    await store.selectThread("t1")?.value
    let v1 = store.composer.visit!
    observer.onThreadUpdated(view: detail("t1", visit: store.selectedVisitId!, runId: nil))
    await drainObserver()
    store.editDraft("keep locked", on: v1)
    let recoveryGate = Gate()
    core.setNextSendClearsDraft(false)
    core.setDraftLoadGate(recoveryGate)
    let uncleanedSend = store.sendCurrentMessage(on: v1)!
    await recoveryGate.waitUntilStarted()
    precondition(store.composer.isSending)
    store.editDraft("blocked during recovery", on: v1)
    precondition(store.composer.text == "keep locked")
    recoveryGate.finish()
    await uncleanedSend.value
    precondition(!store.composer.isSending && store.composer.text == "keep locked" && !store.composer.needsSave)
    precondition(store.primaryError != nil)
    store.clearPrimaryError()

    // 3. Re-selecting the already-selected destination cancels an in-flight switch (primary and secondary)
    //    and displayedSelectedThreadId reflects optimistic selection without snap-back.
    store.editDraft("stay on t1", on: v1)
    let primaryGate = Gate()
    core.setDraftSaveGate(primaryGate)
    let cancelledPrimary = store.selectThread("t2")!
    precondition(store.displayedSelectedThreadId == "t2" && store.selectedThreadId == "t1")
    await primaryGate.waitUntilStarted()
    precondition(store.selectThread("t1") == nil)
    precondition(store.displayedSelectedThreadId == "t1")
    primaryGate.finish()
    await cancelledPrimary.value
    precondition(store.selectedThreadId == "t1" && store.displayedSelectedThreadId == "t1" && store.composer.visit?.origin.thread == "t1")

    let secLoadGate = Gate()
    core.setDraftLoadGate(secLoadGate)
    let cancelledSecondary = store.selectSecondaryThread("t3")!
    await secLoadGate.waitUntilStarted()
    precondition(store.selectSecondaryThread(nil) == nil)
    secLoadGate.finish()
    await cancelledSecondary.value
    precondition(store.secondaryThreadId == nil && store.secondaryComposer.visit == nil)

    // 4. Disconnecting while prepareMessage is in flight aborts before dispatch.
    store.editDraft("abort before dispatch", on: v1)
    let abortPrepGate = Gate()
    core.setPrepareMessageGate(abortPrepGate)
    let abortedSend = store.sendCurrentMessage(on: v1)!
    await abortPrepGate.waitUntilStarted()
    let sentBeforeDisconnect = core.sentMessages.count
    store.disconnect()
    abortPrepGate.finish()
    await abortedSend.value
    precondition(core.sentMessages.count == sentBeforeDisconnect)

    // 5. Failing draft flush on disconnect surfaces an error AND retains the unsaved draft for recovery.
    store.connectProfile(a)
    let observer2 = core.observers[1]
    observer2.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer2.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("t1")?.value
    let v1Fail = store.composer.visit!
    store.editDraft("unsaved fail on disconnect", on: v1Fail)
    core.setNextDraftSaveFails(true)
    store.disconnect()
    await store.waitForPendingDraftSaves()
    precondition(store.errorBanner != nil)
    precondition(core.savedDrafts["A:t1"] == "abort before dispatch")

    store.connectProfile(a)
    let observer3 = core.observers[2]
    observer3.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer3.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("t1")?.value
    precondition(store.composer.text == "unsaved fail on disconnect" && store.composer.needsSave)
    await store.selectThread("t2")?.value
    precondition(core.savedDrafts["A:t1"] == "unsaved fail on disconnect")

    // 6. Send ACK completing during primary & secondary return switches reloads instead of restoring sent text.
    await store.selectThread("t1")?.value
    let vA = store.composer.visit!
    observer3.onThreadUpdated(view: detail("t1", visit: store.selectedVisitId!, runId: nil))
    await drainObserver()
    store.editDraft("already sent from A", on: vA)
    let ackGate = Gate()
    core.setSendDispatchGate(ackGate)
    let sendA = store.sendCurrentMessage(on: vA)!
    await ackGate.waitUntilStarted()
    await store.selectThread("t2")?.value
    let vB = store.composer.visit!

    let loadAGate = Gate()
    core.setDraftLoadGate(loadAGate)
    let returnToA = store.selectThread("t1")!
    await loadAGate.waitUntilStarted()
    store.editDraft("edit B during return", on: vB)
    let bFlushGate = Gate()
    core.setDraftSaveGate(bFlushGate)
    loadAGate.finish()
    await bFlushGate.waitUntilStarted()
    ackGate.finish()
    await sendA.value
    bFlushGate.finish()
    await returnToA.value
    precondition(store.selectedThreadId == "t1" && store.composer.text.isEmpty && !store.composer.needsSave)
    precondition(core.savedDrafts["A:t2"] == "edit B during return")

    // Same stale-ACK race on secondary pane.
    await store.selectSecondaryThread("t3")?.value
    let vSecA = store.secondaryComposer.visit!
    let secVisitId = UInt64(core.reserved.count)
    observer3.onThreadUpdated(view: detail("t3", visit: secVisitId, runId: nil))
    await drainObserver()
    store.editSecondaryDraft("already sent from sec", on: vSecA)
    let secAckGate = Gate()
    core.setSendDispatchGate(secAckGate)
    let sendSec = store.sendSecondaryMessage(on: vSecA)!
    await secAckGate.waitUntilStarted()
    await store.selectSecondaryThread("t2")?.value
    let vSecB = store.secondaryComposer.visit!

    let secLoadAGate = Gate()
    core.setDraftLoadGate(secLoadAGate)
    let returnSecToA = store.selectSecondaryThread("t3")!
    await secLoadAGate.waitUntilStarted()
    store.editSecondaryDraft("sec B edit during return", on: vSecB)
    let secBFlushGate = Gate()
    core.setDraftSaveGate(secBFlushGate)
    secLoadAGate.finish()
    await secBFlushGate.waitUntilStarted()
    secAckGate.finish()
    await sendSec.value
    secBFlushGate.finish()
    await returnSecToA.value
    precondition(store.secondaryThreadId == "t3" && store.secondaryComposer.text.isEmpty && !store.secondaryComposer.needsSave)
    precondition(core.savedDrafts["A:t2"] == "sec B edit during return")
    store.disconnect()
}

@MainActor private func checkStaleFailurePreservesNewerDraftAndGatesSwitchCommands() async throws {
    // 1. Stale rev-1 failure callback after rev-2 disconnect must not overwrite retained rev-2 when
    //    termination drains a gated second write while its main-queue completion is still blocked.
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault)
    let store = try ClientStore(
        core: core,
        credentials: vault,
        draftDebounceNanoseconds: 20_000_000,
        draftMaxWaitNanoseconds: 30_000_000
    )
    store.connectProfile(a)
    let observer = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "project", title: id, status: "", isLiveRun: false,
              isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
              pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil,
              branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil)
    }
    var shell = store.sidebar
    shell.status = .live
    shell.threads = [row("t1"), row("t2"), row("t3")]
    observer.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer.onSidebarUpdated(view: shell)
    await drainObserver()

    await store.selectThread("t1")?.value
    let v1 = store.composer.visit!
    let rev1Gate = Gate()
    let rev2Gate = Gate()
    core.enqueueDraftSaveStep(gate: rev1Gate, fail: true)
    core.enqueueDraftSaveStep(gate: rev2Gate, fail: false)

    store.editDraft("rev 1 stale", on: v1)
    await rev1Gate.waitUntilStarted()

    store.editDraft("rev 2 latest", on: v1)
    store.disconnect()

    rev1Gate.finish()
    await rev2Gate.waitUntilStarted()
    // Deliver rev 1's failure callback on the main thread while rev 2 is still gated on draftWriterQueue.
    await drainObserver()
    precondition(store.errorBanner == nil)

    let savesBeforeQuit = core.draftSaveCount
    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(25)) {
        rev2Gate.finish()
    }
    NotificationCenter.default.post(name: NSApplication.willTerminateNotification, object: nil)
    precondition(core.savedDrafts["A:t1"] == "rev 2 latest")
    precondition(core.draftSaveCount == savesBeforeQuit + 1)

    await drainObserver()
    precondition(core.savedDrafts["A:t1"] == "rev 2 latest")
    // Once all in-flight callbacks and retained drafts settle, persisted version tracking must retire.
    precondition(store.persistedDraftVersionCount == 0)

    // Reconnect and verify rev 2 is loaded cleanly without stale recovery overwriting it,
    // and editing multiple threads retires persisted versions once idle/disconnected.
    store.connectProfile(a)
    let observer2 = core.observers[1]
    observer2.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    observer2.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("t1")?.value
    precondition(store.composer.text == "rev 2 latest" && !store.composer.needsSave)
    await store.selectThread("t2")?.value
    store.editDraft("t2 draft", on: store.composer.visit!)
    await store.selectThread("t3")?.value
    store.editDraft("t3 draft", on: store.composer.visit!)
    await store.waitForPendingDraftSaves()
    precondition(store.persistedDraftVersionCount == 0)
    store.disconnect()
    await store.waitForPendingDraftSaves()
    precondition(store.persistedDraftVersionCount == 0)

    // 2. Commands targeting the primary thread must be gated while selectThread is switching.
    let gateCore = Core(noPointer: .init())
    let gateStore = try ClientStore(
        core: gateCore,
        credentials: vault,
        draftDebounceNanoseconds: 5_000_000_000,
        draftMaxWaitNanoseconds: 5_000_000_000
    )
    gateStore.connectProfile(a)
    let gateObs = gateCore.observers[0]
    gateObs.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "fixture"))
    gateObs.onSidebarUpdated(view: shell)
    await drainObserver()

    await gateStore.selectThread("t1")?.value
    let t1Visit = gateStore.composer.visit!
    let approvalCard = FfiPendingRequestCard(
        requestId: "req-a", threadId: "t1", kind: "approval", prompt: nil, reason: nil,
        responseCapability: "live", dismissible: false, createdAt: "", options: [], questions: []
    )
    let userInputCard = FfiPendingRequestCard(
        requestId: "req-u", threadId: "t1", kind: "user_input", prompt: nil, reason: nil,
        responseCapability: "live", dismissible: true, createdAt: "", options: [], questions: []
    )
    gateObs.onThreadUpdated(view: FfiThreadDetailViewModel(
        visitId: gateStore.selectedVisitId!, threadId: "t1", title: "t1", status: .live, sequence: 1,
        activeRunId: "run-old", activeRunStatus: "running", providerInstanceId: nil, modelLabel: "m1", modelSelection: nil, runtimeMode: nil, interactionMode: "default",
        branch: nil, worktreePath: nil, latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
        rows: [], pendingRequests: [approvalCard, userInputCard], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    precondition(WorkbenchSession.primary.summary(in: gateStore).status == .attention)

    gateStore.editDraft("flush before switch", on: t1Visit)
    let switchGate = Gate()
    gateCore.setDraftSaveGate(switchGate)
    let switchTask = gateStore.selectThread("t2")!
    await switchGate.waitUntilStarted()

    precondition(gateStore.isSwitchingPrimaryThread)
    precondition(gateStore.displayedSelectedThreadId == "t2" && gateStore.selectedThreadId == "t1")
    precondition(gateStore.actionableSelectedThreadId == nil)
    precondition(WorkbenchSession.primary.summary(in: gateStore).status == .waiting)

    gateStore.openDiffInspector()
    precondition(!gateStore.showDiffInspector)
    gateStore.refreshActiveDiff()
    gateStore.interruptActiveRun()
    gateStore.setActiveThreadModel(providerInstanceId: "p", driver: "d", model: "m2")
    gateStore.setActiveThreadInteractionMode("plan")
    gateStore.setActiveThreadRuntimeMode("full-access")
    gateStore.setActiveThreadModelWithEffort(providerInstanceId: "p", driver: "d", model: "m2", reasoningEffort: .high)
    gateStore.respondApproval(threadId: "t1", requestId: "req-a", decision: "approve", on: gateStore.connectionGeneration)
    var finishedCallbacks = 0
    gateStore.respondUserInput(threadId: "t1", requestId: "req-u", answers: ["q": .text("a")], on: gateStore.connectionGeneration) {
        finishedCallbacks += 1
    }
    gateStore.dismissUserInput(threadId: "t1", requestId: "req-u", on: gateStore.connectionGeneration) {
        finishedCallbacks += 1
    }
    precondition(gateStore.selectSecondaryThread("t2") == nil)
    await drainObserver()

    precondition(finishedCallbacks == 2)
    precondition(gateCore.threadEdits.isEmpty && gateCore.diffRequests.isEmpty)
    precondition(gateCore.runtimeModeEdits.isEmpty && gateCore.modelEffortEdits.isEmpty)
    precondition(gateCore.recordedApprovalTargets.isEmpty && gateCore.recordedUserInputResponses.isEmpty && gateCore.recordedUserInputDismissals.isEmpty)

    switchGate.finish()
    await switchTask.value
    precondition(!gateStore.isSwitchingPrimaryThread && gateStore.selectedThreadId == "t2" && gateStore.actionableSelectedThreadId == "t2")
    gateObs.onThreadUpdated(view: FfiThreadDetailViewModel(
        visitId: gateStore.selectedVisitId!, threadId: "t2", title: "t2", status: .live, sequence: 1,
        activeRunId: "run-new", activeRunStatus: "running", providerInstanceId: nil, modelLabel: "m1", modelSelection: nil, runtimeMode: nil, interactionMode: "default",
        branch: nil, worktreePath: nil, latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
        rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()

    gateStore.openDiffInspector()
    precondition(gateStore.showDiffInspector)
    gateStore.setActiveThreadInteractionMode("plan")
    gateStore.interruptActiveRun()
    gateStore.refreshActiveDiff()
    precondition(gateStore.isLoadingDiff)
    precondition(gateCore.threadEdits.count == 2 && gateCore.threadEdits.allSatisfy { $0.hasPrefix("t2:") })

    // 3. Clicking the existing second session in the sidebar cancels a pending primary selection
    //    so a late draft load cannot switch a compact window back to Session 1.
    await gateStore.selectSecondaryThread("t1")?.value
    precondition(gateStore.selectedThreadId == "t2" && gateStore.secondaryThreadId == "t1")
    let blockedLoad = Gate()
    gateCore.setDraftLoadGate(blockedLoad)
    var compactSession: WorkbenchSession = .primary
    var selectedSecondCount = 0
    let pendingPrimaryTask = gateStore.selectSidebarThread("t3", onSelectSecondSession: {
        compactSession = .secondary
        selectedSecondCount += 1
    })!
    await blockedLoad.waitUntilStarted()
    precondition(gateStore.isSwitchingPrimaryThread && gateStore.displayedSelectedThreadId == "t3")

    let secondSelectionTask = gateStore.selectSidebarThread("t1", onSelectSecondSession: {
        compactSession = .secondary
        selectedSecondCount += 1
    })
    precondition(secondSelectionTask == nil && compactSession == .secondary && selectedSecondCount == 1)
    precondition(!gateStore.isSwitchingPrimaryThread && gateStore.displayedSelectedThreadId == "t2")

    blockedLoad.finish()
    await pendingPrimaryTask.value
    await drainObserver()
    precondition(gateStore.selectedThreadId == "t2" && gateStore.secondaryThreadId == "t1")
    precondition(compactSession == .secondary && !gateStore.isSwitchingPrimaryThread)

    // 4. Clicking the current second session in the sidebar also cancels an in-flight
    //    secondary thread switch so the pending secondary thread cannot replace it.
    let secLoadGate = Gate()
    gateCore.setDraftLoadGate(secLoadGate)
    let pendingSecondaryTask = gateStore.selectSecondaryThread("t3")!
    await secLoadGate.waitUntilStarted()
    precondition(gateStore.isSwitchingSecondaryThread && gateStore.displayedSecondaryThreadId == "t3")
    precondition(gateStore.secondaryThreadId == "t1")

    let refocusSecondTask = gateStore.selectSidebarThread("t1", onSelectSecondSession: {
        compactSession = .secondary
        selectedSecondCount += 1
    })
    precondition(refocusSecondTask == nil && selectedSecondCount == 2)
    precondition(!gateStore.isSwitchingSecondaryThread && gateStore.displayedSecondaryThreadId == "t1")

    secLoadGate.finish()
    await pendingSecondaryTask.value
    await drainObserver()
    precondition(gateStore.secondaryThreadId == "t1" && !gateStore.isSwitchingSecondaryThread)

    // 5. Deleting the old thread while switching to a distinct thread preserves the pending destination,
    //    whereas deleting the pending destination cancels the switch without clearing the current thread.
    let deleteRaceLoadGate = Gate()
    gateCore.setDraftLoadGate(deleteRaceLoadGate)
    let switchToT3 = gateStore.selectThread("t3")!
    await deleteRaceLoadGate.waitUntilStarted()
    precondition(gateStore.selectedThreadId == "t2" && gateStore.displayedSelectedThreadId == "t3")

    try await gateStore.deleteThread("t2")
    precondition(gateCore.deletedThreads == ["A:t2"])
    precondition(gateStore.isSwitchingPrimaryThread && gateStore.displayedSelectedThreadId == "t3")

    deleteRaceLoadGate.finish()
    await switchToT3.value
    precondition(gateStore.selectedThreadId == "t3" && !gateStore.isSwitchingPrimaryThread)

    await gateStore.selectSecondaryThread(nil)?.value
    let deleteDestLoadGate = Gate()
    gateCore.setDraftLoadGate(deleteDestLoadGate)
    let switchToDeletedT1 = gateStore.selectThread("t1")!
    await deleteDestLoadGate.waitUntilStarted()
    precondition(gateStore.selectedThreadId == "t3" && gateStore.displayedSelectedThreadId == "t1")

    try await gateStore.deleteThread("t1")
    precondition(!gateStore.isSwitchingPrimaryThread && gateStore.displayedSelectedThreadId == "t3")
    deleteDestLoadGate.finish()
    await switchToDeletedT1.value
    precondition(gateStore.selectedThreadId == "t3" && !gateStore.isSwitchingPrimaryThread)

    // 6. Deleting the current thread during a pending switch invalidates the deleted selection
    //    immediately so a failed or cancelled switch can never restore the deleted thread (both panes).
    let failSwitchGate = Gate()
    gateCore.setDraftLoadGate(failSwitchGate)
    gateCore.setNextDraftLoadFails(true)
    let failingPrimarySwitch = gateStore.selectThread("t1")!
    await failSwitchGate.waitUntilStarted()
    precondition(gateStore.selectedThreadId == "t3" && gateStore.displayedSelectedThreadId == "t1")

    try await gateStore.deleteThread("t3")
    precondition(gateStore.selectedThreadId == nil && gateStore.activeThread == nil && gateStore.composer.visit == nil)
    precondition(gateStore.isSwitchingPrimaryThread && gateStore.displayedSelectedThreadId == "t1")

    failSwitchGate.finish()
    await failingPrimarySwitch.value
    precondition(gateStore.primaryError != nil && !gateStore.isSwitchingPrimaryThread)
    precondition(gateStore.selectedThreadId == nil && gateStore.displayedSelectedThreadId == nil && gateStore.actionableSelectedThreadId == nil)
    gateStore.clearPrimaryError()

    // Cancelled primary switch after deleting the old thread also stays empty.
    await gateStore.selectThread("t1")?.value
    let cancelSwitchGate = Gate()
    gateCore.setDraftLoadGate(cancelSwitchGate)
    let cancelledPrimarySwitch = gateStore.selectThread("t2")!
    await cancelSwitchGate.waitUntilStarted()
    try await gateStore.deleteThread("t1")
    precondition(gateStore.selectedThreadId == nil && gateStore.isSwitchingPrimaryThread && gateStore.displayedSelectedThreadId == "t2")
    gateStore.cancelPendingPrimarySelection()
    cancelSwitchGate.finish()
    await cancelledPrimarySwitch.value
    precondition(gateStore.selectedThreadId == nil && gateStore.displayedSelectedThreadId == nil && gateStore.actionableSelectedThreadId == nil)

    // Secondary pane: failed switch after deleting the old secondary thread must never restore it.
    await gateStore.selectThread("t1")?.value
    await gateStore.selectSecondaryThread("t2")?.value
    precondition(gateStore.secondaryThreadId == "t2")
    let failSecSwitchGate = Gate()
    gateCore.setDraftLoadGate(failSecSwitchGate)
    gateCore.setNextDraftLoadFails(true)
    let failingSecSwitch = gateStore.selectSecondaryThread("t3")!
    await failSecSwitchGate.waitUntilStarted()
    try await gateStore.deleteThread("t2")
    precondition(gateStore.secondaryThreadId == nil && gateStore.secondaryThread == nil && gateStore.secondaryComposer.visit == nil)
    precondition(gateStore.isSwitchingSecondaryThread && gateStore.displayedSecondaryThreadId == "t3")

    failSecSwitchGate.finish()
    await failingSecSwitch.value
    precondition(gateStore.secondaryError != nil && !gateStore.isSwitchingSecondaryThread)
    precondition(gateStore.secondaryThreadId == nil && gateStore.displayedSecondaryThreadId == nil)

    // Secondary pane: cancelled switch after deleting the old secondary thread also stays empty.
    await gateStore.selectSecondaryThread("t2")?.value
    let cancelSecSwitchGate = Gate()
    gateCore.setDraftLoadGate(cancelSecSwitchGate)
    let cancelledSecSwitch = gateStore.selectSecondaryThread("t3")!
    await cancelSecSwitchGate.waitUntilStarted()
    try await gateStore.deleteThread("t2")
    precondition(gateStore.secondaryThreadId == nil && gateStore.isSwitchingSecondaryThread && gateStore.displayedSecondaryThreadId == "t3")
    gateStore.cancelPendingSecondarySelection()
    cancelSecSwitchGate.finish()
    await cancelledSecSwitch.value
    precondition(gateStore.secondaryThreadId == nil && gateStore.displayedSecondaryThreadId == nil && gateStore.secondaryComposer.visit == nil)
    // 7. Deleting a selected thread must discard only that origin's attachments, preserving
    //    unrelated threads' staged attachments in both primary and secondary panes.
    await gateStore.selectThread("t1")?.value
    let priVisitA = gateStore.composer.visit!
    let priShotA = PendingImageAttachment(id: "img_pri_a", name: "a.png", mimeType: "image/png", data: Data([1, 2, 3]))
    let priShotB = PendingImageAttachment(id: "img_pri_b", name: "b.png", mimeType: "image/png", data: Data([4, 5, 6]))
    precondition(gateStore.appendAttachments([priShotA], on: priVisitA))
    await gateStore.selectThread("t2")?.value
    let priVisitB = gateStore.composer.visit!
    precondition(gateStore.appendAttachments([priShotB], on: priVisitB))
    try await gateStore.deleteThread("t2")
    precondition(gateStore.selectedThreadId == nil && gateStore.pendingAttachments(for: priVisitB).isEmpty)
    await gateStore.selectThread("t1")?.value
    let priVisitAReopen = gateStore.composer.visit!
    precondition(gateStore.pendingAttachments(for: priVisitAReopen) == [priShotA], "deleting t2 must not wipe t1 primary attachments")

    // Same invariant in the secondary pane.
    await gateStore.selectSecondaryThread("t2")?.value
    let secVisitA = gateStore.secondaryComposer.visit!
    let secShotA = PendingImageAttachment(id: "img_sec_a", name: "sa.png", mimeType: "image/png", data: Data([7, 8, 9]))
    let secShotB = PendingImageAttachment(id: "img_sec_b", name: "sb.png", mimeType: "image/png", data: Data([10, 11, 12]))
    precondition(gateStore.appendAttachments([secShotA], on: secVisitA, secondary: true))
    await gateStore.selectSecondaryThread("t3")?.value
    let secVisitB = gateStore.secondaryComposer.visit!
    precondition(gateStore.appendAttachments([secShotB], on: secVisitB, secondary: true))
    try await gateStore.deleteThread("t3")
    precondition(gateStore.secondaryThreadId == nil && gateStore.pendingAttachments(for: secVisitB, secondary: true).isEmpty)
    await gateStore.selectSecondaryThread("t2")?.value
    let secVisitAReopen = gateStore.secondaryComposer.visit!
    precondition(gateStore.pendingAttachments(for: secVisitAReopen, secondary: true) == [secShotA], "deleting t3 must not wipe t2 secondary attachments")
    gateStore.disconnect()
}

@MainActor private func checkComposerStateRichSendAndErrorSurfacing() async throws {
    let core = Core(noPointer: .init()), memory = MemoryKeychain(), vault = memory.store
    let a = try seed("A", in: vault), store = try ClientStore(core: core, credentials: vault)
    store.connectProfile(a)
    let obs = core.observers[0]
    func row(_ id: String) -> FfiThreadRow {
        .init(id: id, projectId: "p1", title: id, status: "idle", isLiveRun: false, isUnread: false,
              pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
              pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil, branch: nil, worktreePath: nil,
              visibleItemCount: 0, updatedAt: nil)
    }
    var shell = store.sidebar; shell.status = .live; shell.threads = [row("t1"), row("t2"), row("t3")]
    obs.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    obs.onSidebarUpdated(view: shell)
    await drainObserver()

    await store.selectThread("t1")?.value
    let visit1 = store.composer.visit!
    let sel1 = FfiThreadModelSelection(
        instanceId: "codex-work",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: [
            .init(id: "fastMode", value: .bool(value: true)),
            .init(id: "reasoningEffort", value: .text(value: "high")),
        ]
    )
    obs.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: sel1.instanceId, modelLabel: "gpt-6.3-astra", modelSelection: sel1,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    precondition(store.activeThread?.modelSelection == sel1 && store.activeThread?.runtimeMode == "auto")
    precondition(ThreadModelSelectionResolver.effort(from: store.activeThread?.modelSelection?.descriptor).level == .high)

    // Delta updates modelSelection and runtimeMode in place, keeping max distinct from xhigh and preserving non-effort options.
    let sel2 = FfiThreadModelSelection(
        instanceId: "claude-main",
        provider: "claudeAgent",
        model: "claude-opus-5-5",
        options: [
            .init(id: "fastMode", value: .bool(value: true)),
            .init(id: "contextWindow", value: .text(value: "expanded")),
            .init(id: "effort", value: .text(value: "max")),
        ]
    )
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!, threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 2, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: sel2.instanceId, modelLabel: "claude-opus-5-5", modelSelection: sel2, runtimeMode: "auto",
            interactionMode: "default", branch: nil, worktreePath: nil, latestRunOutputChars: 0,
            telemetry: emptyTurnTelemetry, pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(store.activeThread?.modelSelection == sel2)
    let resolvedEffort2 = ThreadModelSelectionResolver.effort(from: store.activeThread?.modelSelection?.descriptor)
    precondition(resolvedEffort2.level == .max && resolvedEffort2.label == "Max")
    let target2 = ThreadModelSelectionResolver.resolveTarget(selection: sel2.descriptor, providers: [])!

    // Runtime mode ("auto") and effort updates dispatch through PreparedThreadAction, keep max/xhigh distinct, preserve options, and surface errors.
    await store.setActiveThreadRuntimeMode("auto")?.value
    await store.setActiveThreadModelWithEffort(
        providerInstanceId: target2.providerInstanceId, driver: target2.driver, model: target2.model,
        reasoningEffort: .max, effortOptionId: target2.effortOptionId, preservedOptions: target2.preservedOptions
    )?.value
    await store.setActiveThreadModelWithEffort(
        providerInstanceId: target2.providerInstanceId, driver: target2.driver, model: target2.model,
        reasoningEffort: .xhigh, effortOptionId: target2.effortOptionId, preservedOptions: target2.preservedOptions
    )?.value
    await store.setActiveThreadModelWithEffort(
        providerInstanceId: target2.providerInstanceId, driver: target2.driver, model: target2.model,
        reasoningEffort: .auto, effortOptionId: target2.effortOptionId, preservedOptions: target2.preservedOptions
    )?.value
    precondition(core.runtimeModeEdits.count == 1 && core.runtimeModeEdits[0].mode == "auto")
    precondition(core.modelEdits.count == 3)
    precondition(core.modelEdits[0].effort == "max" && core.modelEdits[0].effortOptionId == "effort" && core.modelEdits[0].preservedOptions == sel2.options)
    precondition(core.modelEdits[1].effort == "xhigh" && core.modelEdits[1].preservedOptions == sel2.options)
    precondition(core.modelEdits[2].effort == nil && core.modelEdits[2].preservedOptions == sel2.options)

    // Reselecting the already-selected model is a no-op so options are never wiped; switching models dispatches
    // and disables effort edits until the delayed server update reflects the new model selection.
    precondition(store.selectActiveThreadModel(providerInstanceId: "claude-main", driver: "claudeAgent", model: "claude-opus-5-5") == nil)
    precondition(core.modelEdits.count == 3 && !store.isActiveThreadModelSwitchPending)
    await store.selectActiveThreadModel(providerInstanceId: "codex-work", driver: "codex", model: "gpt-6.3-astra")?.value
    precondition(core.modelEdits.count == 4 && core.modelEdits[3].model == "gpt-6.3-astra" && core.modelEdits[3].preservedOptions.isEmpty)
    precondition(store.isActiveThreadModelSwitchPending)
    // Effort edit before the delayed model update arrives must not dispatch a stale selection back to Claude.
    precondition(store.setActiveThreadModelWithEffort(
        providerInstanceId: "claude-main", driver: "claudeAgent", model: "claude-opus-5-5",
        reasoningEffort: .high, effortOptionId: "effort"
    ) == nil)
    precondition(core.modelEdits.count == 4)
    // Once the delayed delta reflects codex-work / gpt-6.3-astra, effort editing unlocks again.
    let sel3 = FfiThreadModelSelection(instanceId: "codex-work", provider: "codex", model: "gpt-6.3-astra", options: [])
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!, threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 3, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: sel3.instanceId, modelLabel: "gpt-6.3-astra", modelSelection: sel3, runtimeMode: "auto",
            interactionMode: "default", branch: nil, worktreePath: nil, latestRunOutputChars: 0,
            telemetry: emptyTurnTelemetry, pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(!store.isActiveThreadModelSwitchPending)

    // Exact option updates (e.g. Codex serviceTier=priority alongside reasoningEffort=high) dispatch via SetModelOptions,
    // and sibling account switches preserve compatible options when passed.
    let richOptions: [ThreadModelOptionDescriptor] = [
        .init(id: "reasoningEffort", value: .text("high")),
        .init(id: "serviceTier", value: .text("priority")),
    ]
    func deliverSelection(_ selection: FfiThreadModelSelection, sequence: UInt64) async {
        obs.onThreadDelta(delta: .init(
            visitId: store.selectedVisitId!, threadId: "t1",
            metadata: .init(
                title: "T1", status: .live, sequence: sequence, activeRunId: nil, activeRunStatus: nil,
                providerInstanceId: selection.instanceId, modelLabel: selection.model, modelSelection: selection, runtimeMode: "auto",
                interactionMode: "default", branch: nil, worktreePath: nil, latestRunOutputChars: 0,
                telemetry: emptyTurnTelemetry, pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
            ),
            removedItemIds: [], upserts: [], textAppends: []
        ))
        await drainObserver()
    }
    core.actionReceiptSequence = 5
    await store.setActiveThreadModelOptions(
        providerInstanceId: "codex-work", driver: "codex", model: "gpt-6.3-astra", options: richOptions
    )?.value
    precondition(core.modelEdits.count == 5 && core.modelEdits[4].preservedOptions == richOptions.map(\.ffi))
    // Until the thread reaches the receipt, edits and switches built on the old options must not dispatch,
    // even when an unrelated event advances the thread.
    await deliverSelection(sel3, sequence: 4)
    precondition(store.isActiveThreadModelSwitchPending && store.isActiveThreadOptionEditPending)
    precondition(store.setActiveThreadModelOptions(
        providerInstanceId: "codex-work", driver: "codex", model: "gpt-6.3-astra", options: []
    ) == nil)
    precondition(store.selectActiveThreadModel(providerInstanceId: "codex-2", driver: "codex", model: "gpt-6.3-astra") == nil)
    precondition(core.modelEdits.count == 5)
    let sel3Rich = FfiThreadModelSelection(
        instanceId: "codex-work", provider: "codex", model: "gpt-6.3-astra", options: richOptions.map(\.ffi)
    )
    await deliverSelection(sel3Rich, sequence: 5)
    precondition(!store.isActiveThreadModelSwitchPending)
    core.actionReceiptSequence = 7
    await store.selectActiveThreadModel(
        providerInstanceId: "codex-2", driver: "codex", model: "gpt-6.3-astra",
        reasoningEffort: "high", effortOptionId: "reasoningEffort",
        preservedOptions: [ThreadModelOptionDescriptor(id: "serviceTier", value: .text("priority")).ffi]
    )?.value
    precondition(core.modelEdits.count == 6 && core.modelEdits[5].instanceId == "codex-2" && core.modelEdits[5].effort == "high")
    precondition(store.isActiveThreadModelSwitchPending)
    // An unrelated event before the receipt still shows the old account and must keep the lock.
    await deliverSelection(sel3Rich, sequence: 6)
    precondition(store.isActiveThreadModelSwitchPending)
    // Reaching the receipt settles the switch even if the server normalized the selection.
    let normalized = FfiThreadModelSelection(instanceId: "codex-2", provider: "codex", model: "gpt-6.3-astra-normalized", options: [])
    await deliverSelection(normalized, sequence: 7)
    precondition(!store.isActiveThreadModelSwitchPending)
    core.actionReceiptSequence = nil
    let sel3b = FfiThreadModelSelection(instanceId: "codex-2", provider: "codex", model: "gpt-6.3-astra", options: richOptions.map(\.ffi))
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!, threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 4, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: sel3b.instanceId, modelLabel: "gpt-6.3-astra", modelSelection: sel3b, runtimeMode: "auto",
            interactionMode: "default", branch: nil, worktreePath: nil, latestRunOutputChars: 0,
            telemetry: emptyTurnTelemetry, pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(!store.isActiveThreadModelSwitchPending)

    core.actionDispatchError = NSError(domain: "Fixture", code: 500, userInfo: [NSLocalizedDescriptionKey: "policy rejected auto mode"])
    await store.setActiveThreadRuntimeMode("auto")?.value
    precondition(store.primaryError?.contains("policy rejected auto mode") == true && store.errorBanner == nil)
    store.clearPrimaryError()
    // Failed model switch immediately releases the pending lock and surfaces the error.
    await store.selectActiveThreadModel(providerInstanceId: "claude-main", driver: "claudeAgent", model: "claude-opus-5-5")?.value
    precondition(!store.isActiveThreadModelSwitchPending)
    precondition(store.primaryError?.contains("policy rejected auto mode") == true && store.errorBanner == nil)
    store.clearPrimaryError()
    await store.setActiveThreadModelWithEffort(
        providerInstanceId: "codex-work", driver: "codex", model: "gpt-6.3-astra",
        reasoningEffort: .high, effortOptionId: "reasoningEffort"
    )?.value
    precondition(store.primaryError?.contains("policy rejected auto mode") == true && store.errorBanner == nil)
    store.clearPrimaryError()
    core.actionDispatchError = nil

    // Empty rich send without attachments is rejected by ComposerDraftState.begin.
    precondition(store.submitRichMessage(on: visit1, dispatchMode: "start_immediately", targetRunId: nil) == nil)

    // Image-only rich send goes through ComposerDraftState.begin/finish, locks edits & secondary open, and clears images.
    let img = PendingImageAttachment(id: "img_only", name: "only.png", mimeType: "image/png", data: Data([1, 2]))
    precondition(store.appendAttachments([img], on: visit1))
    let gate = Gate()
    core.setRpcGate(gate)
    let imgSend = store.submitRichMessage(on: visit1, dispatchMode: "start_immediately", targetRunId: nil)!
    precondition(store.composer.isSending && store.composer.hasPendingSubmission(for: visit1.origin))
    store.editDraft("must not edit while sending", on: visit1)
    precondition(store.composer.text.isEmpty)
    precondition(!store.removeAttachment(id: img.id, on: visit1))
    precondition(store.selectSecondaryThread("t1") == nil)
    await gate.waitUntilStarted()
    core.setRpcGate(nil)
    gate.finish()
    await imgSend.value
    precondition(!store.composer.isSending && !store.composer.hasPendingSubmission(for: visit1.origin))
    precondition(store.pendingAttachments(for: visit1).isEmpty)

    // Failed rich send unlocks draft & attachments, preserves both, and shows primaryError.
    store.editDraft("retry me", on: visit1)
    precondition(store.appendAttachments([img], on: visit1))
    core.dispatchMessageError = NSError(domain: "Fixture", code: 502, userInfo: [NSLocalizedDescriptionKey: "dispatch boom"])
    await store.submitRichMessage(on: visit1, dispatchMode: "start_immediately", targetRunId: nil)?.value
    precondition(!store.composer.isSending && store.composer.text == "retry me")
    precondition(store.pendingAttachments(for: visit1) == [img])
    precondition(store.primaryError?.contains("dispatch boom") == true && store.errorBanner == nil)
    store.clearPrimaryError()
    core.dispatchMessageError = nil

    // Successful rich send whose SQLite draft clear fails warns in primaryError; switching away without dismissing clears it while preserving connection errorBanner.
    core.failEmptyDraftSave = true
    await store.submitRichMessage(on: visit1, dispatchMode: "start_immediately", targetRunId: nil)?.value
    core.failEmptyDraftSave = false
    precondition(!store.composer.isSending && store.pendingAttachments(for: visit1).isEmpty)
    precondition(store.composer.text == "retry me")
    precondition(store.primaryError?.contains("saved draft could not be cleared") == true && store.errorBanner == nil)
    store.errorBanner = "Connection degraded"
    await store.selectThread("t2")?.value
    precondition(store.primaryError == nil && store.errorBanner == "Connection degraded")
    store.errorBanner = nil
    await store.selectThread("t1")?.value
    let visit1Reopen = store.composer.visit!
    precondition(store.primaryError == nil && store.composer.text == "retry me")

    // Offscreen draft-clear failure retains the warning by origin until revisit, and navigating away without dismissing clears it.
    let offscreenGate = Gate()
    core.setRpcGate(offscreenGate)
    core.failEmptyDraftSave = true
    precondition(store.appendAttachments([img], on: visit1Reopen))
    let offscreenClearSend = store.submitRichMessage(on: visit1Reopen, dispatchMode: "start_immediately", targetRunId: nil)!
    await offscreenGate.waitUntilStarted()
    await store.selectThread("t2")?.value
    core.setRpcGate(nil)
    offscreenGate.finish()
    await offscreenClearSend.value
    core.failEmptyDraftSave = false
    precondition(store.primaryError == nil)
    await store.selectThread("t1")?.value
    precondition(store.composer.text == "retry me")
    precondition(store.primaryError?.contains("saved draft could not be cleared") == true && store.errorBanner == nil)
    await store.selectThread("t3")?.value
    precondition(store.primaryError == nil)
    await store.selectThread("t1")?.value
    precondition(store.primaryError == nil)

    // Offscreen secondary rich-send failure is retained by origin and shown when returning to that thread.
    await store.selectSecondaryThread("t2")?.value
    let secVisit2 = store.secondaryComposer.visit!
    store.editSecondaryDraft("sec unsent", on: secVisit2)
    precondition(store.appendAttachments([img], on: secVisit2, secondary: true))
    let secGate = Gate()
    core.setRpcGate(secGate)
    core.dispatchMessageError = NSError(domain: "Fixture", code: 503, userInfo: [NSLocalizedDescriptionKey: "secondary failed offscreen"])
    let secSend = store.submitRichMessage(on: secVisit2, dispatchMode: "start_immediately", targetRunId: nil, secondary: true)!
    await secGate.waitUntilStarted()
    await store.selectSecondaryThread("t3")?.value
    core.setRpcGate(nil)
    secGate.finish()
    await secSend.value
    core.dispatchMessageError = nil
    precondition(store.secondaryError == nil)
    await store.selectSecondaryThread("t2")?.value
    precondition(store.secondaryComposer.text == "sec unsent")
    precondition(store.secondaryError?.contains("secondary failed offscreen") == true)

    // Antigravity thread starting at Auto (no options) picks up catalog reasoningOptionId ("thought_level").
    let agyProvider = FfiProviderEntry(
        instanceId: "agy-1", driver: "antigravity", displayName: "Antigravity", enabled: true,
        installed: true, version: nil, status: "ready", message: nil,
        authStatus: "authenticated", authType: nil, authLabel: nil, authEmail: nil,
        usageUnavailableMessage: nil,
        canAuthenticate: true, canLogout: true, canInstall: false, isDefault: false,
        supportsPlanMode: true,
        models: [
            .init(
                slug: "gemini-4-neon", name: "Gemini 4 Neon",
                reasoningOptionId: "thought_level",
                reasoningOptions: [
                    .init(id: "low", label: "Low", description: nil, isDefault: false),
                    .init(id: "high", label: "High", description: nil, isDefault: false),
                ],
                excludedReasoningOptionIds: [],
                optionDescriptors: []
            ),
        ]
    )
    obs.onConfigUpdated(providers: [agyProvider], quotaAccounts: [])
    await drainObserver()
    let agyAutoSel = FfiThreadModelSelection(instanceId: "agy-1", provider: "antigravity", model: "gemini-4-neon", options: [])
    let agyTarget = ThreadModelSelectionResolver.resolveTarget(selection: agyAutoSel.descriptor, providers: store.providers.map(\.descriptor))!
    precondition(agyTarget.effortOptionId == "thought_level")
    await store.setActiveThreadModelWithEffort(
        providerInstanceId: agyTarget.providerInstanceId, driver: agyTarget.driver, model: agyTarget.model,
        effortValue: "high", effortOptionId: agyTarget.effortOptionId, preservedOptions: agyTarget.preservedOptions
    )?.value
    precondition(core.modelEdits.last?.effort == "high" && core.modelEdits.last?.effortOptionId == "thought_level")

    // Delayed edit rejection in the secondary pane (/plan) retains the error for the original thread.
    let secLive = FfiThreadDetailViewModel(
        visitId: UInt64(core.reserved.count), threadId: "t2", title: "T2", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil, runtimeMode: "auto",
        interactionMode: "default", branch: nil, worktreePath: nil, latestRunOutputChars: 0, telemetry: emptyTurnTelemetry,
        rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    )
    obs.onThreadUpdated(view: secLive)
    await drainObserver()
    store.clearSecondaryError()
    let secVisitPlan = store.secondaryComposer.visit!
    let secPlanGate = Gate()
    core.setActionGate(secPlanGate)
    core.actionDispatchError = NSError(domain: "Fixture", code: 403, userInfo: [NSLocalizedDescriptionKey: "plan rejected by server"])
    let secPlanTask = store.setSecondaryThreadInteractionMode("plan", on: secVisitPlan)!
    await secPlanGate.waitUntilStarted()
    await store.selectSecondaryThread("t3")?.value
    core.setActionGate(nil)
    secPlanGate.finish()
    await secPlanTask.value
    core.actionDispatchError = nil
    precondition(store.secondaryError == nil)
    await store.selectSecondaryThread("t2")?.value
    precondition(store.secondaryError?.contains("plan rejected by server") == true)

    // Delayed primary edit rejection does not pollute the newly selected thread and appears on revisit.
    store.clearPrimaryError()
    let priGate = Gate()
    core.setActionGate(priGate)
    core.actionDispatchError = NSError(domain: "Fixture", code: 403, userInfo: [NSLocalizedDescriptionKey: "primary runtime rejected"])
    let priTask = store.setActiveThreadRuntimeMode("auto")!
    await priGate.waitUntilStarted()
    await store.selectThread("t3")?.value
    core.setActionGate(nil)
    priGate.finish()
    await priTask.value
    core.actionDispatchError = nil
    precondition(store.primaryError == nil)
    await store.selectThread("t1")?.value
    precondition(store.primaryError?.contains("primary runtime rejected") == true && store.errorBanner == nil)

    // Offscreen runtime edit failure on t1 must survive a subsequent successful rich send on t1.
    store.clearPrimaryError()
    let richRaceVisit = store.composer.visit!
    store.editDraft("rich race msg", on: richRaceVisit)
    precondition(store.appendAttachments([img], on: richRaceVisit))
    let richEditGate = Gate(), richSendGate = Gate()
    core.setActionGate(richEditGate)
    core.setRpcGate(richSendGate)
    core.actionDispatchError = NSError(domain: "Fixture", code: 403, userInfo: [NSLocalizedDescriptionKey: "edit rejected before rich send"])
    let richEditTask = store.setActiveThreadRuntimeMode("auto")!
    let richSendTask = store.submitRichMessage(on: richRaceVisit, dispatchMode: "start_immediately", targetRunId: nil)!
    await richEditGate.waitUntilStarted()
    await richSendGate.waitUntilStarted()
    await store.selectThread("t3")?.value
    core.setActionGate(nil)
    richEditGate.finish()
    await richEditTask.value
    core.actionDispatchError = nil
    precondition(store.primaryError == nil)
    core.setRpcGate(nil)
    richSendGate.finish()
    await richSendTask.value
    precondition(store.primaryError == nil)
    await store.selectThread("t1")?.value
    precondition(store.composer.text.isEmpty && !store.composer.isSending)
    precondition(store.primaryError?.contains("edit rejected before rich send") == true)

    // Offscreen runtime edit failure on t1 must also survive a subsequent successful plain send on t1.
    store.clearPrimaryError()
    obs.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 3,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    let plainRaceVisit = store.composer.visit!
    store.editDraft("plain race msg", on: plainRaceVisit)
    let plainEditGate = Gate(), plainSendGate = Gate()
    core.setActionGate(plainEditGate)
    core.setSendGate(plainSendGate)
    core.actionDispatchError = NSError(domain: "Fixture", code: 403, userInfo: [NSLocalizedDescriptionKey: "edit rejected before plain send"])
    let plainEditTask = store.setActiveThreadRuntimeMode("auto")!
    let plainSendTask = store.sendCurrentMessage(on: plainRaceVisit)!
    await plainEditGate.waitUntilStarted()
    await plainSendGate.waitUntilStarted()
    await store.selectThread("t3")?.value
    core.setActionGate(nil)
    plainEditGate.finish()
    await plainEditTask.value
    core.actionDispatchError = nil
    precondition(store.primaryError == nil)
    core.setSendGate(nil)
    plainSendGate.finish()
    await plainSendTask.value
    precondition(store.primaryError == nil)
    await store.selectThread("t1")?.value
    precondition(store.composer.text.isEmpty && !store.composer.isSending)
    precondition(store.primaryError?.contains("edit rejected before plain send") == true)

    // Canonical modelSelection lacking a provider hint preserves its explicit instanceId when missing from the catalog.
    let codexPersonal = FfiProviderEntry(
        instanceId: "codex-personal", driver: "codex", displayName: "Codex Personal", enabled: true,
        installed: true, version: nil, status: "ready", message: nil,
        authStatus: "authenticated", authType: nil, authLabel: nil, authEmail: nil,
        usageUnavailableMessage: nil,
        canAuthenticate: true, canLogout: true, canInstall: true, isDefault: false,
        supportsPlanMode: true, models: [.init(slug: "gpt-5", name: "GPT-5", reasoningOptionId: nil, reasoningOptions: [], excludedReasoningOptionIds: [], optionDescriptors: [])]
    )
    obs.onConfigUpdated(providers: [codexPersonal], quotaAccounts: [])
    await drainObserver()
    let canonicalCodex = FfiThreadModelSelection(instanceId: "codex", provider: nil, model: "gpt-5", options: [])
    let canonicalTarget = ThreadModelSelectionResolver.resolveTarget(
        selection: canonicalCodex.descriptor, providers: store.providers.map(\.descriptor)
    )!
    precondition(canonicalTarget.providerInstanceId == "codex" && canonicalTarget.driver == "codex")
    await store.setActiveThreadModelWithEffort(
        providerInstanceId: canonicalTarget.providerInstanceId, driver: canonicalTarget.driver,
        model: canonicalTarget.model, effortValue: "high",
        effortOptionId: canonicalTarget.effortOptionId, preservedOptions: canonicalTarget.preservedOptions
    )?.value
    precondition(core.modelEdits.last?.instanceId == "codex" && core.modelEdits.last?.effort == "high")

    // Disconnecting after rich dispatch, reconnecting to the same environment, and reopening t1 before ACK
    // must still honor the successful clear for the matching submission ID instead of unlocking sent text.
    store.clearPrimaryError()
    let reconnectVisit = store.composer.visit!
    store.editDraft("sent before reconnect", on: reconnectVisit)
    precondition(store.appendAttachments([img], on: reconnectVisit))
    let dispatchGate = Gate()
    core.setDispatchGate(dispatchGate)
    let reconnectSend = store.submitRichMessage(on: reconnectVisit, dispatchMode: "start_immediately", targetRunId: nil)!
    await dispatchGate.waitUntilStarted()
    store.disconnect()
    store.connectProfile(a)
    let obsA2 = core.observers.last!
    obsA2.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    obsA2.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("t1")?.value
    precondition(store.composer.isSending && store.composer.text == "sent before reconnect")
    core.setDispatchGate(nil)
    dispatchGate.finish()
    await reconnectSend.value
    precondition(!store.composer.isSending && !store.composer.hasPendingSubmission(for: reconnectVisit.origin))
    precondition(store.composer.text.isEmpty && store.primaryError == nil && store.errorBanner == nil)

    // Same disconnect -> reconnect -> reopen ordering for plain send also honors the successful draft clear.
    obsA2.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 4,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    let plainReconnectVisit = store.composer.visit!
    store.editDraft("plain sent before reconnect", on: plainReconnectVisit)
    let plainReconnectGate = Gate()
    core.setSendGate(plainReconnectGate)
    let plainReconnectSend = store.sendCurrentMessage(on: plainReconnectVisit)!
    await plainReconnectGate.waitUntilStarted()
    store.disconnect()
    store.connectProfile(a)
    let obsA3 = core.observers.last!
    obsA3.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    obsA3.onSidebarUpdated(view: shell)
    await drainObserver()
    await store.selectThread("t1")?.value
    precondition(store.composer.isSending && store.composer.text == "plain sent before reconnect")
    core.setSendGate(nil)
    plainReconnectGate.finish()
    await plainReconnectSend.value
    precondition(!store.composer.isSending && store.composer.text.isEmpty && store.primaryError == nil)

    // ACP mode descriptor with id "variant" is excluded from effort reading and writing, preserving the mode option.
    let acpModeProvider = FfiProviderEntry(
        instanceId: "acp-1", driver: "acp", displayName: "ACP Agent", enabled: true,
        installed: true, version: nil, status: "ready", message: nil,
        authStatus: "unknown", authType: nil, authLabel: nil, authEmail: nil,
        usageUnavailableMessage: nil,
        canAuthenticate: false, canLogout: false, canInstall: false, isDefault: false,
        supportsPlanMode: false,
        models: [
            .init(
                slug: "mode-only", name: "Mode Only",
                reasoningOptionId: nil, reasoningOptions: [],
                excludedReasoningOptionIds: ["variant"],
                optionDescriptors: []
            ),
        ]
    )
    obsA3.onConfigUpdated(providers: [acpModeProvider], quotaAccounts: [])
    await drainObserver()
    let acpModeSel = FfiThreadModelSelection(
        instanceId: "acp-1", provider: "acp", model: "mode-only",
        options: [.init(id: "variant", value: .text(value: "bypassPermissions"))]
    )
    let acpTarget = ThreadModelSelectionResolver.resolveTarget(
        selection: acpModeSel.descriptor, providers: store.providers.map(\.descriptor)
    )!
    precondition(acpTarget.effortOptionId == nil && acpTarget.excludedReasoningOptionIds == ["variant"])
    let acpEffort = ThreadModelSelectionResolver.effort(
        from: acpModeSel.descriptor,
        preferredOptionId: acpTarget.effortOptionId,
        knownChoices: acpTarget.reasoningOptions,
        excludedOptionIds: acpTarget.excludedReasoningOptionIds
    )
    precondition(acpEffort.level == .auto && acpEffort.optionId == nil && !acpEffort.isExplicit)
    await store.setActiveThreadModelWithEffort(
        providerInstanceId: acpTarget.providerInstanceId, driver: acpTarget.driver, model: acpTarget.model,
        effortValue: "high", effortOptionId: acpTarget.effortOptionId, preservedOptions: acpTarget.preservedOptions
    )?.value
    precondition(core.modelEdits.last?.effortOptionId == nil)
    precondition(core.modelEdits.last?.preservedOptions == acpModeSel.options)

    // Sidebar pin/settle/archive rejections on an unselected row surface immediately in errorBanner identifying that thread.
    var titledShell = shell
    titledShell.threads = [
        row("t1"),
        .init(id: "t2", projectId: "p1", title: "Release prep", status: "idle", isLiveRun: false, isUnread: false,
              pinned: false, settled: false, archived: false, snoozedUntil: nil, pendingRequestId: nil,
              pendingRequestKind: nil, pendingRequest: nil, latestMessagePreview: nil, branch: nil, worktreePath: nil,
              visibleItemCount: 0, updatedAt: nil),
        row("t3"),
    ]
    obsA3.onSidebarUpdated(view: titledShell)
    await drainObserver()
    precondition(store.selectedThreadId == "t1" && store.secondaryThreadId == nil)
    store.errorBanner = nil
    store.clearPrimaryError()
    core.actionDispatchError = NSError(domain: "Fixture", code: 403, userInfo: [NSLocalizedDescriptionKey: "pin rejected"])
    await store.setThreadPinned("t2", pinned: true)?.value
    precondition(store.errorBanner?.contains("Release prep") == true && store.errorBanner?.contains("pin rejected") == true)
    precondition(store.primaryError == nil)

    store.errorBanner = nil
    core.actionDispatchError = NSError(domain: "Fixture", code: 403, userInfo: [NSLocalizedDescriptionKey: "settle rejected"])
    await store.setThreadSettled("t2", settled: true)?.value
    precondition(store.errorBanner?.contains("Release prep") == true && store.errorBanner?.contains("settle rejected") == true)
    precondition(store.primaryError == nil)

    store.errorBanner = nil
    core.actionDispatchError = NSError(domain: "Fixture", code: 403, userInfo: [NSLocalizedDescriptionKey: "archive rejected"])
    await store.setThreadArchived("t2", archived: true, on: store.connectionGeneration)?.value
    core.actionDispatchError = nil
    precondition(store.errorBanner?.contains("Release prep") == true && store.errorBanner?.contains("archive rejected") == true)
    precondition(store.primaryError == nil)
    // Sidebar errors were shown immediately, not queued into pendingThreadErrors for t2.
    await store.selectThread("t2")?.value
    precondition(store.primaryError == nil)

    // Partial image import failures report an error on the originating visit while still attaching valid files;
    // stale-visit import results are ignored after switching away.
    let importVisit2 = store.composer.visit!
    let validImport = PendingImageAttachment(id: "img_ok", name: "ok.png", mimeType: "image/png", data: Data([1, 2, 3]))
    let partialImport = AttachmentImportResult(
        attachments: [validImport],
        failures: [.init(name: "huge.png", reason: "exceeds the 10 MB limit")]
    )
    store.applyAttachmentImport(partialImport, on: importVisit2)
    precondition(store.pendingAttachments(for: importVisit2) == [validImport])
    precondition(store.primaryError?.contains("huge.png") == true && store.primaryError?.contains("10 MB") == true)
    await store.selectThread("t3")?.value
    precondition(store.primaryError == nil)
    store.applyAttachmentImport(partialImport, on: importVisit2)
    precondition(store.primaryError == nil && store.pendingAttachments(for: store.composer.visit).isEmpty)

    // Regression 1 (revisit after acknowledged model switch when another client switched to model C):
    // Switch t3 from A -> B, leave before the delta arrives, let the RPC ACK, revisit t3 with an authoritative
    // live snapshot showing model C -> pending B entry must clear so effort unlocks and selecting B works again.
    let selA = FfiThreadModelSelection(instanceId: "codex-work", provider: "codex", model: "model-a", options: [])
    let selC = FfiThreadModelSelection(instanceId: "claude-main", provider: "claudeAgent", model: "model-c", options: [])
    obsA3.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t3", title: "T3", status: .live, sequence: 10,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: selA.instanceId, modelLabel: "model-a", modelSelection: selA,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    let switchGate = Gate()
    core.setActionGate(switchGate)
    let switchCountBefore = core.modelEdits.count
    let switchTask = store.selectActiveThreadModel(providerInstanceId: "codex-work", driver: "codex", model: "model-b")!
    precondition(store.isActiveThreadModelSwitchPending)
    await switchGate.waitUntilStarted()
    await store.selectThread("t1")?.value
    core.setActionGate(nil)
    switchGate.finish()
    await switchTask.value
    // Revisit t3: another client changed it to C while we were away.
    await store.selectThread("t3")?.value
    obsA3.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t3", title: "T3", status: .live, sequence: 12,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: selC.instanceId, modelLabel: "model-c", modelSelection: selC,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    precondition(!store.isActiveThreadModelSwitchPending, "authoritative live snapshot on revisit must clear acknowledged pending switch")
    let reselectB = store.selectActiveThreadModel(providerInstanceId: "codex-work", driver: "codex", model: "model-b")
    precondition(reselectB != nil, "selecting B again must not be suppressed as duplicate after reconciling to C")
    await reselectB?.value
    precondition(core.modelEdits.count == switchCountBefore + 2)

    // Regression 2 (invalid / partial attachment upload response must abort dispatch, report error, and retain draft + images):
    await store.selectThread("t1")?.value
    store.clearPrimaryError()
    let badUploadVisit = store.composer.visit!
    let img2 = PendingImageAttachment(id: "img_2", name: "two.png", mimeType: "image/png", data: Data([4, 5, 6]))
    store.editDraft("keep me on upload failure", on: badUploadVisit)
    precondition(store.appendAttachments([img, img2], on: badUploadVisit))
    let dispatchedBefore = core.dispatchedMessages.count
    core.persistAttachmentsResponseOverride = #"{"attachments":[{"id":"persisted-1","type":"image"}]}"#
    await store.submitRichMessage(on: badUploadVisit, dispatchMode: "start_immediately", targetRunId: nil)?.value
    core.persistAttachmentsResponseOverride = nil
    precondition(core.dispatchedMessages.count == dispatchedBefore, "partial upload must not dispatch message")
    precondition(store.composer.text == "keep me on upload failure", "draft must be retained on partial upload")
    precondition(store.pendingAttachments(for: badUploadVisit).count == 2, "attachments must be retained on partial upload")
    precondition(store.primaryError?.contains("incomplete") == true)

    // Regression 3 (same-visit attachment import completing while a send is in flight must visibly report an error):
    store.clearPrimaryError()
    await store.selectThread("t2")?.value
    obsA3.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t2", title: "T2", status: .live, sequence: 5,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    let importDuringSendVisit = store.composer.visit!
    store.editDraft("sending now", on: importDuringSendVisit)
    let sendLockGate = Gate()
    core.setSendGate(sendLockGate)
    let lockedSend = store.sendCurrentMessage(on: importDuringSendVisit)!
    await sendLockGate.waitUntilStarted()
    let lateImport = PendingImageAttachment(id: "img_late", name: "late.png", mimeType: "image/png", data: Data([7, 8, 9]))
    store.applyAttachmentImport(
        AttachmentImportResult(attachments: [lateImport], failures: []),
        on: importDuringSendVisit
    )
    precondition(!store.pendingAttachments(for: importDuringSendVisit).contains(lateImport))
    precondition(store.primaryError?.contains("late.png") == true && store.primaryError?.contains("currently being sent") == true)
    core.setSendGate(nil)
    sendLockGate.finish()
    await lockedSend.value

    // Regression 4 (transient NotConnected / transport errors in primaryError auto-clear when connection recovers to .live):
    store.clearPrimaryError()
    core.actionDispatchError = CoreError.NotConnected
    await store.setActiveThreadRuntimeMode("auto")?.value
    core.actionDispatchError = nil
    precondition(store.primaryError?.contains("Not connected to server") == true)
    obsA3.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    await drainObserver()
    precondition(store.primaryError == nil, "Transient NotConnected primaryError must auto-clear once connection is live")

    // Regression 5 (#262: loadOlderHistory deduplicates in-flight cursor requests and forwards pane & cursor):
    obsA3.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t2", title: "T2", status: .live, sequence: 6,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [],
        queuedRuns: [], hasMoreHistory: true, historyCursor: "cursor-page-1"
    ))
    await drainObserver()
    let histGate = Gate()
    core.historyPageGate = histGate
    let histTask = store.loadOlderHistory(secondary: false)!
    await histGate.waitUntilStarted()
    precondition(store.isLoadingOlderHistory, "isLoadingOlderHistory must be true while page request is in flight")
    precondition(store.loadOlderHistory(secondary: false) == nil, "duplicate in-flight cursor request must be deduplicated")
    core.historyPageGate = nil
    histGate.finish()
    await histTask.value
    precondition(!store.isLoadingOlderHistory && store.olderHistoryError == nil)
    precondition(core.recordedHistoryPages.count == 1)
    precondition(core.recordedHistoryPages[0] == (env: "A", threadId: "t2", cursor: "cursor-page-1", secondary: false))

    // Regression 6 (#269: attention events & answering a pending request without opening the thread):
    var receivedAttention: [FfiAttentionEvent] = []
    store.onAttentionEvents = { events, _ in receivedAttention.append(contentsOf: events) }
    obsA3.onAttentionEvents(events: [
        .requestPending(
            threadId: "bg-thread",
            threadTitle: "Background Task",
            request: FfiShellPendingRequest(
                id: "req-bg-1",
                kind: "command_approval",
                title: "Approve command",
                summary: "Run cargo test",
                responseCapability: "live"
            )
        ),
        .requestResolved(threadId: "bg-thread", requestId: "req-bg-1"),
    ])
    await drainObserver()
    precondition(receivedAttention.count == 2, "expected 2 attention events forwarded")
    store.answerPendingRequest(threadId: "bg-thread", requestId: "req-bg-1", decision: "approve")
    try? await Task.sleep(nanoseconds: 50_000_000)
    precondition(core.recordedDirectAnswers.count == 1)
    precondition(core.recordedDirectAnswers[0] == (env: "A", threadId: "bg-thread", requestId: "req-bg-1", decision: "approve"))

    // Regression 7 (#235: unconfirmed remote stop banner resolves writer-lock holder title and retries via forceStopThread):
    obsA3.onSidebarUpdated(view: FfiSidebarViewModel(
        status: .live,
        snapshotSequence: 10,
        generation: 10,
        projects: [],
        threads: [
            .init(
                id: "t2", projectId: "p1", title: "T2", status: "idle", isLiveRun: false,
                isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
                latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil
            ),
            .init(
                id: "holder-thread", projectId: "p1", title: "Release Pipeline", status: "running", isLiveRun: true,
                isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
                latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil
            ),
        ],
        hud: FfiHudSummary(activeRunCount: 1, pendingApprovalCount: 0, pendingInputCount: 0, unreadThreadCount: 0)
    ))
    obsA3.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t2", title: "T2", status: .live, sequence: 7,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: nil, modelLabel: nil, modelSelection: nil,
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [], subagents: [],
        queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
        remoteStopStatus: FfiRemoteStopStatus(
            state: "remote_state_unknown",
            needsAttention: true,
            runId: "run-stuck",
            writerLockHolderThreadId: "holder-thread",
            detail: "Runner stop_job timed out.",
            updatedAt: "2026-12-22T01:00:00Z"
        )
    ))
    await drainObserver()
    let remoteStopUI = store.unconfirmedRemoteStopPresentation(for: "t2", detail: store.activeThread)
    precondition(remoteStopUI != nil, "unconfirmed remote stop must be presented")
    precondition(remoteStopUI?.title == "Remote job not confirmed stopped")
    precondition(remoteStopUI?.summary.contains("Release Pipeline") == true, "writer lock holder title must be resolved from sidebar")
    precondition(remoteStopUI?.runId == "run-stuck")

    store.clearPrimaryError()
    let stopGate = Gate()
    core.forceStopGate = stopGate
    store.forceStopThread(threadId: "t2", runId: remoteStopUI?.runId)
    await stopGate.waitUntilStarted()
    precondition(store.isRetryingRemoteStop(threadId: "t2"), "retrying state must be active while forceStopThread is in flight")
    store.forceStopThread(threadId: "t2", runId: remoteStopUI?.runId) // deduplicated while in flight
    core.forceStopGate = nil
    stopGate.finish()
    for _ in 0..<20 where store.isRetryingRemoteStop(threadId: "t2") {
        try? await Task.sleep(nanoseconds: 25_000_000)
    }
    precondition(!store.isRetryingRemoteStop(threadId: "t2"), "retrying state must clear after forceStopThread completes")
    precondition(core.forceStops.count == 1, "duplicate in-flight forceStopThread must be deduplicated")
    precondition(core.forceStops[0] == (env: "A", threadId: "t2", runId: "run-stuck"))
    precondition(store.primaryError?.contains("Remote job not confirmed stopped") == true, "remote_state_unknown outcome must surface warning notice")
    precondition(store.primaryError?.contains("Release Pipeline") == true, "warning notice must include writer-lock holder title")

    // Regression 8 (#208: rejected run.interrupt preserves live run + pending approval badges; remote diff fallback surfaces truncated + incomplete):
    store.clearPrimaryError()
    store.clearSecondaryError()
    let pendingPrimaryReq = FfiPendingRequestCard(
        requestId: "req-primary-1", threadId: "t2", kind: "command_approval",
        prompt: "Approve deploy", reason: "Run deploy script", responseCapability: "live",
        dismissible: false, createdAt: "2026-12-22T01:00:00Z", options: ["approve", "deny"], questions: []
    )
    let pendingSecondaryReq = FfiPendingRequestCard(
        requestId: "req-secondary-1", threadId: "t-sec", kind: "command_approval",
        prompt: "Approve migration", reason: "Run db migrate", responseCapability: "live",
        dismissible: false, createdAt: "2026-12-22T01:00:00Z", options: ["approve", "deny"], questions: []
    )
    obsA3.onSidebarUpdated(view: FfiSidebarViewModel(
        status: .live,
        snapshotSequence: 11,
        generation: 11,
        projects: [
            FfiProjectRow(id: "p1", title: "Remote App", workspaceRoot: "/remote/workspace", pinned: false, archived: false, activeThreadCount: 2)
        ],
        threads: [
            .init(
                id: "t2", projectId: "p1", title: "T2", status: "running", isLiveRun: true,
                isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                pendingRequestId: "req-primary-1", pendingRequestKind: "command_approval", pendingRequest: nil,
                latestMessagePreview: nil, branch: "main", worktreePath: "/remote/workspace", visibleItemCount: 0, updatedAt: nil
            ),
            .init(
                id: "t-sec", projectId: "p1", title: "Secondary", status: "running", isLiveRun: true,
                isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                pendingRequestId: "req-secondary-1", pendingRequestKind: "command_approval", pendingRequest: nil,
                latestMessagePreview: nil, branch: "feat/sec", worktreePath: "/remote/workspace-sec", visibleItemCount: 0, updatedAt: nil
            ),
        ],
        hud: FfiHudSummary(activeRunCount: 2, pendingApprovalCount: 2, pendingInputCount: 0, unreadThreadCount: 0)
    ))
    await drainObserver()
    await store.selectSecondaryThread("t-sec")?.value
    let secVisitId = UInt64(core.reserved.count)
    obsA3.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t2", title: "T2", status: .live, sequence: 8,
        activeRunId: "run-primary-1", activeRunStatus: "running", providerInstanceId: nil, modelLabel: nil, modelSelection: nil,
        runtimeMode: "auto", interactionMode: "default", branch: "main", worktreePath: "/remote/workspace",
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [pendingPrimaryReq],
        subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    obsA3.onThreadUpdated(view: .init(
        visitId: secVisitId, threadId: "t-sec", title: "Secondary", status: .live, sequence: 3,
        activeRunId: "run-secondary-1", activeRunStatus: "running", providerInstanceId: nil, modelLabel: nil, modelSelection: nil,
        runtimeMode: "auto", interactionMode: "default", branch: "feat/sec", worktreePath: "/remote/workspace-sec",
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [pendingSecondaryReq],
        subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()

    core.actionDispatchError = CoreError.Sync(message: "Remote runner failed to confirm stop_job for run run-primary-1")
    await store.interruptActiveRun()?.value
    core.actionDispatchError = nil
    precondition(store.activeThread?.activeRunId == "run-primary-1", "rejected interrupt must keep primary activeRunId")
    precondition(store.activeThread?.activeRunStatus == "running", "rejected interrupt must keep primary activeRunStatus")
    precondition(store.activeThread?.pendingRequests.map(\.requestId) == ["req-primary-1"], "rejected interrupt must preserve primary pending approval badges")
    precondition(store.primaryError?.contains("stop_job") == true, "rejected primary interrupt must surface clear error banner")
    precondition(store.secondaryError == nil, "rejected primary interrupt must not pollute secondary error")
    // A subsequent live connection heartbeat must not dismiss a non-transient stop failure.
    obsA3.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    await drainObserver()
    precondition(store.primaryError?.contains("stop_job") == true, "non-transient stop error must survive live connection update")

    core.actionDispatchError = CoreError.Sync(message: "Remote runner failed to confirm stop_job for run run-secondary-1")
    await store.interruptSecondaryRun(on: store.secondaryComposer.visit, runId: "run-secondary-1")?.value
    core.actionDispatchError = nil
    precondition(store.secondaryThread?.activeRunId == "run-secondary-1", "rejected interrupt must keep secondary activeRunId")
    precondition(store.secondaryThread?.activeRunStatus == "running", "rejected interrupt must keep secondary activeRunStatus")
    precondition(store.secondaryThread?.pendingRequests.map(\.requestId) == ["req-secondary-1"], "rejected interrupt must preserve secondary pending approval badges")
    precondition(store.secondaryError?.contains("stop_job") == true, "rejected secondary interrupt must surface clear error banner")

    // Remote workspace fallback from getFullThreadDiff -> review.getDiffPreview on both primary & secondary panes.
    let previewDiff = FfiParsedDiff(
        files: [
            FfiDiffFile(
                path: "src/remote.rs",
                oldPath: nil,
                additions: 1,
                deletions: 0,
                isBinary: false,
                hunks: [
                    FfiDiffHunk(
                        header: "@@ -1 +1 @@",
                        oldStart: 1,
                        newStart: 1,
                        lines: [FfiDiffLine(kind: .added, oldLine: nil, newLine: 1, text: "hello")]
                    )
                ],
                repository: nil
            )
        ],
        totalAdditions: 1,
        totalDeletions: 0,
        truncated: true
    )
    core.fullThreadDiffError = CoreError.Sync(message: "OrchestrationGetFullThreadDiffError: checkpoint diff unsupported for remote workspace")
    core.diffPreviewResponse = FfiReviewDiffPreview(
        parsed: previewDiff,
        baseRef: nil,
        headRef: "main",
        title: "Working Tree",
        sourceKind: "working-tree",
        truncated: true,
        incomplete: true
    )
    await store.refreshActiveDiff()?.value
    await store.refreshSecondaryDiff()?.value
    core.fullThreadDiffError = nil
    core.diffPreviewResponse = nil
    precondition(store.diffError == nil && store.activeDiff?.files.count == 1, "primary diff must fall back to review.getDiffPreview")
    precondition(store.activeDiffNotice.truncated && store.activeDiffNotice.incomplete && store.activeDiffNotice.fallbackPreviewTitle == "Working Tree")
    precondition(store.secondaryDiffError == nil && store.secondaryDiff?.files.count == 1, "secondary diff must fall back to review.getDiffPreview")
    precondition(store.secondaryDiffNotice.truncated && store.secondaryDiffNotice.incomplete && store.secondaryDiffNotice.fallbackPreviewTitle == "Working Tree")
    precondition(core.diffPreviewRequests.count == 2)
    precondition(core.diffPreviewRequests[0].cwd == "/remote/workspace" && core.diffPreviewRequests[1].cwd == "/remote/workspace-sec")

    // Regression 9 (#278: server keybindings update menu shortcuts live and reset to defaults on disconnect):
    precondition(store.resolvedMenuBindingsById["view.toggleTerminal"]?.displayShortcut == "⌘J")
    obsA3.onKeybindingsUpdated(keybindings: [
        FfiResolvedKeybinding(
            command: "terminal.toggle",
            key: "`",
            metaKey: false,
            ctrlKey: true,
            shiftKey: false,
            altKey: false,
            modKey: false,
            matchesMenuContext: true
        ),
        FfiResolvedKeybinding(
            command: "commandPalette.toggle",
            key: "k",
            metaKey: false,
            ctrlKey: false,
            shiftKey: true,
            altKey: false,
            modKey: true,
            matchesMenuContext: true
        ),
    ])
    await drainObserver()
    precondition(store.serverKeybindings.count == 2, "serverKeybindings must record received server rules")
    precondition(store.resolvedMenuBindingsById["view.toggleTerminal"]?.displayShortcut == "⌃`", "terminal.toggle must reflect server override")
    precondition(store.resolvedMenuBindingsById["view.toggleTerminal"]?.isServerOverride == true)
    precondition(store.resolvedMenuBindingsById["view.commandPalette"]?.displayShortcut == "⇧⌘K", "commandPalette.toggle must reflect server override")
    precondition(MenuShortcutResolver.duplicateGroups(in: store.resolvedMenuBindings).isEmpty, "live server keybindings must remain duplicate-free")

    store.disconnect()
    precondition(store.serverKeybindings.isEmpty, "disconnect must clear server keybindings")
    precondition(store.resolvedMenuBindingsById["view.toggleTerminal"]?.displayShortcut == "⌘J", "disconnect must restore default menu shortcuts")
}

@MainActor
private func checkProviderAuthExpiryAndRecovery() async throws {
    let core = Core(noPointer: .init())
    let harness = MemoryKeychain()
    let vault = harness.store
    let a = try seed("A", in: vault)
    let settingsHold = Gate()
    core.settingsByEnv = ["A": #"{}"#]
    core.settingsGate = settingsHold
    let sharedConsumedRegistry = ConsumedProviderErrorRegistry()
    let store = try ClientStore(
        core: core,
        credentials: vault,
        autoConnectFirstProfile: false,
        consumedProviderErrors: sharedConsumedRegistry
    )
    store.connectProfile(a)
    let obs = core.observers.last!
    obs.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    obs.onSessionPermissionsUpdated(permissions: ["providers:manage"])
    await drainObserver()

    // Direct provider auth operations work on a live connection with `providers:manage` even before Settings JSON loads.
    await settingsHold.waitUntilStarted()
    precondition(store.canOperateServerProviders && store.providerOperateDisabledReason == nil)
    precondition(!store.canManageServerProviders)
    core.settingsGate = nil
    settingsHold.finish()

    let expiredCodex = FfiProviderEntry(
        instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true,
        installed: true, version: "0.105.0", status: "error",
        message: "OAuth refresh token was revoked. Sign in again.",
        authStatus: "unauthenticated", authType: "chatgpt", authLabel: "ChatGPT Plus",
        authEmail: "dev@example.com", usageUnavailableMessage: "HTTP 401 unauthorized",
        canAuthenticate: true, canLogout: true, canInstall: true, isDefault: true,
        supportsPlanMode: true, models: []
    )
    obs.onConfigUpdated(providers: [expiredCodex], quotaAccounts: [])
    obs.onSidebarUpdated(view: FfiSidebarViewModel(
        status: .live,
        snapshotSequence: 1,
        generation: 1,
        projects: [
            FfiProjectRow(id: "p1", title: "Remote App", workspaceRoot: "/remote/workspace", pinned: false, archived: false, activeThreadCount: 1)
        ],
        threads: [
            .init(
                id: "t1", projectId: "p1", title: "T1", status: "idle", isLiveRun: false,
                isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
                latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil
            ),
        ],
        hud: FfiHudSummary(activeRunCount: 0, pendingApprovalCount: 0, pendingInputCount: 0, unreadThreadCount: 0)
    ))
    await drainObserver()
    await store.selectThread("t1")?.value
    obs.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: "codex", modelLabel: "gpt-5",
        modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [],
        subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()

    precondition(store.providersRequiringReauth.map(\.instanceId) == ["codex"])
    let threadProvider = store.provider(forThread: store.activeThread)
    precondition(threadProvider?.instanceId == "codex" && threadProvider?.isReauthRequired == true)
    precondition(threadProvider?.threadAuthNotice?.kind == .reauthRequired)

    // Requesting provider settings distinguishes "Open Providers" (expand only) from "Re-authenticate" (open sheet).
    store.requestProviderSettings(focusInstanceId: "codex", openAuthSheet: false, autoStartAuth: false)
    precondition(store.pendingSettingsSection == "serverProviders")
    precondition(store.pendingProviderAuthInstanceId == "codex" && !store.pendingProviderAuthOpenSheet && !store.pendingProviderAuthAutoStart)

    store.requestProviderSettings(focusInstanceId: "codex", openAuthSheet: true, autoStartAuth: true)
    precondition(store.pendingProviderAuthInstanceId == "codex" && store.pendingProviderAuthOpenSheet && store.pendingProviderAuthAutoStart)

    // Production path: authoritative server `providerError` (from failed run + error turn item or
    // provider session error) binds `originProviderInstanceId`, deduplicates against the matching
    // provider auth notice, is NOT prematurely cleared when projection drops to nil while unrecovered,
    // auto-clears only on confirmed origin recovery, and stays suppressed across close + reopen.
    let authoritativeAuthErr = FfiThreadProviderError(
        eventKey: "run-error:run-1:item-err-1:2026-12-28T20:01:00Z",
        providerInstanceId: "codex",
        message: "HTTP 401 unauthorized: refresh token expired",
        updatedAt: "2026-12-28T20:01:00Z"
    )
    obs.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 2,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: "codex", modelLabel: "gpt-5",
        modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [],
        subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
        providerError: authoritativeAuthErr
    ))
    await drainObserver()
    precondition(store.primaryError == authoritativeAuthErr.message)
    precondition(store.primaryAuthErrorState?.originProviderInstanceId == "codex")
    precondition(store.primaryAuthErrorState?.observedExplicitAuthFailure == true)
    precondition(
        ProviderAuthHealth.shouldDeduplicateAuthExpiryPaneError(
            paneError: store.primaryError,
            paneErrorOriginProviderId: store.primaryAuthErrorState?.originProviderInstanceId,
            threadProviderNotice: store.provider(forThread: store.activeThread)?.threadAuthNotice
        ),
        "authoritative providerError must deduplicate with the matching visible provider auth notice"
    )

    // Session detach / projection providerError becoming nil while codex is STILL unrecovered must NOT clear the error.
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!,
        threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 3, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: "codex", modelLabel: "gpt-5",
            modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
            runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
            latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, pendingRequests: [],
            subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
            providerError: nil
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(
        store.primaryError == authoritativeAuthErr.message
            && store.primaryAuthErrorState?.originProviderInstanceId == "codex",
        "projection providerError becoming nil must not clear an unrecovered auth error"
    )

    // Disabling codex resets the failure flag so re-enabling codex without true auth recovery does not auto-clear.
    let disabledCodex = FfiProviderEntry(
        instanceId: "codex", driver: "codex", displayName: "Codex", enabled: false,
        installed: true, version: "0.105.0", status: "disabled", message: nil,
        authStatus: "unauthenticated", authType: "chatgpt", authLabel: "ChatGPT Plus",
        authEmail: "dev@example.com", usageUnavailableMessage: nil,
        canAuthenticate: true, canLogout: true, canInstall: true, isDefault: true,
        supportsPlanMode: true, models: []
    )
    obs.onConfigUpdated(providers: [disabledCodex], quotaAccounts: [])
    await drainObserver()
    precondition(store.primaryError != nil && store.primaryAuthErrorState?.observedExplicitAuthFailure == false)

    // Re-entering explicit expiry then recovering to healthy authenticated auto-clears the store pane error.
    obs.onConfigUpdated(providers: [expiredCodex], quotaAccounts: [])
    await drainObserver()
    precondition(store.primaryAuthErrorState?.observedExplicitAuthFailure == true)

    // Recovery snapshot clears reauth state even if usageLimits still carries a stale 401 message.
    let recoveredCodex = FfiProviderEntry(
        instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true,
        installed: true, version: "0.105.0", status: "ready", message: nil,
        authStatus: "authenticated", authType: "chatgpt", authLabel: "ChatGPT Plus",
        authEmail: "dev@example.com", usageUnavailableMessage: "HTTP 401 unauthorized",
        canAuthenticate: true, canLogout: true, canInstall: true, isDefault: true,
        supportsPlanMode: true, models: []
    )
    obs.onConfigUpdated(providers: [recoveredCodex], quotaAccounts: [])
    await drainObserver()

    precondition(store.primaryError == nil && store.primaryAuthErrorState == nil)
    precondition(store.providersRequiringReauth.isEmpty)
    precondition(store.provider(forThread: store.activeThread)?.isReauthRequired == false)
    precondition(store.provider(forThread: store.activeThread)?.threadAuthNotice == nil)

    // Subsequent unrelated delta carrying the same already-recovered providerError must not re-surface it.
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!,
        threadId: "t1",
        metadata: .init(
            title: "T1 renamed", status: .live, sequence: 4, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: "codex", modelLabel: "gpt-5",
            modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
            runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
            latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, pendingRequests: [],
            subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
            providerError: authoritativeAuthErr
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(store.primaryError == nil, "already-recovered providerError must not re-surface on unrelated deltas")

    // Leaving and reopening the same thread (new visitId) with the historical recovered error must NOT re-surface it,
    // while a brand-new error eventKey surfaces normally; and an unbound HTTP 401 with identical text is never cleared by projection.
    obs.onSidebarUpdated(view: FfiSidebarViewModel(
        status: .live, snapshotSequence: 2, generation: 2,
        projects: [
            FfiProjectRow(id: "p1", title: "Remote App", workspaceRoot: "/remote/workspace", pinned: false, archived: false, activeThreadCount: 2)
        ],
        threads: [
            .init(id: "t1", projectId: "p1", title: "T1", status: "idle", isLiveRun: false,
                  isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                  pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
                  latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil),
            .init(id: "t2", projectId: "p1", title: "T2", status: "idle", isLiveRun: false,
                  isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                  pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
                  latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil),
        ],
        hud: FfiHudSummary(activeRunCount: 0, pendingApprovalCount: 0, pendingInputCount: 0, unreadThreadCount: 0)
    ))
    await drainObserver()
    await store.selectThread("t2")?.value
    await store.selectThread("t1")?.value
    obs.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 5,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: "codex", modelLabel: "gpt-5",
        modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [],
        subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
        providerError: authoritativeAuthErr
    ))
    await drainObserver()
    precondition(store.primaryError == nil, "historical recovered providerError must stay suppressed after closing and reopening thread")

    // A brand-new failure eventKey on the reopened thread surfaces normally.
    let newerAuthErr = FfiThreadProviderError(
        eventKey: "run-error:run-2:item-err-2:2026-12-28T20:05:00Z",
        providerInstanceId: "codex",
        message: "HTTP 401 unauthorized: refresh token expired",
        updatedAt: "2026-12-28T20:05:00Z"
    )
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!,
        threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 6, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: "codex", modelLabel: "gpt-5",
            modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
            runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
            latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, pendingRequests: [],
            subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
            providerError: newerAuthErr
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(store.primaryError == newerAuthErr.message && store.primaryAuthErrorState?.originProviderInstanceId == "codex")

    // An unbound environment HTTP 401 must NOT be overwritten when a subsequent delta replays
    // the same already-observed projected error, AND must NOT be cleared when projection drops to nil.
    let envHttp401 = "HTTP 401 unauthorized (environment session)"
    store.showPaneError(envHttp401, secondary: false, originProviderInstanceId: nil)
    precondition(store.primaryError == envHttp401 && store.primaryAuthErrorState == nil)
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!,
        threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 7, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: "codex", modelLabel: "gpt-5",
            modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
            runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
            latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, pendingRequests: [],
            subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
            providerError: newerAuthErr
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(store.primaryError == envHttp401 && store.primaryAuthErrorState == nil, "replaying an already-observed projected error must not overwrite an unbound env HTTP 401")
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!,
        threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 8, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: "codex", modelLabel: "gpt-5",
            modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
            runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
            latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, pendingRequests: [],
            subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
            providerError: nil
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(store.primaryError == envHttp401 && store.primaryAuthErrorState == nil, "unbound env 401 must never be cleared by projection")
    store.clearPrimaryError()

    // Non-auth projected error clears cleanly when retry succeeds and projection returns to nil.
    let transientRateLimitErr = FfiThreadProviderError(
        eventKey: "run-error:run-3:item-err-3:2026-12-28T20:06:00Z",
        providerInstanceId: "codex",
        message: "Rate limit exceeded; retry in 30s",
        updatedAt: "2026-12-28T20:06:00Z"
    )
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!,
        threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 9, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: "codex", modelLabel: "gpt-5",
            modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
            runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
            latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, pendingRequests: [],
            subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
            providerError: transientRateLimitErr
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(store.primaryError == transientRateLimitErr.message && store.primaryAuthErrorState == nil)
    obs.onThreadDelta(delta: .init(
        visitId: store.selectedVisitId!,
        threadId: "t1",
        metadata: .init(
            title: "T1", status: .live, sequence: 10, activeRunId: nil, activeRunStatus: nil,
            providerInstanceId: "codex", modelLabel: "gpt-5",
            modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
            runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
            latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, pendingRequests: [],
            subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
            providerError: nil
        ),
        removedItemIds: [], upserts: [], textAppends: []
    ))
    await drainObserver()
    precondition(store.primaryError == nil, "non-auth projected error must clear when retry succeeds and projection drops to nil")

    // Detached thread window (fresh ClientStore sharing the process-wide ConsumedProviderErrorRegistry)
    // must NOT re-pop the already-recovered historical error when reopened.
    let detachedCore = Core(noPointer: .init())
    let detachedHarness = MemoryKeychain()
    let detachedVault = detachedHarness.store
    let detachedProfile = try seed("A", in: detachedVault)
    detachedCore.settingsByEnv = ["A": #"{}"#]
    let detachedStore = try ClientStore(
        core: detachedCore,
        credentials: detachedVault,
        autoConnectFirstProfile: false,
        consumedProviderErrors: sharedConsumedRegistry
    )
    detachedStore.connectProfile(detachedProfile)
    let detachedObs = detachedCore.observers.last!
    detachedObs.onConnectionChanged(state: .live(environmentId: "A", serverVersion: "1.0"))
    detachedObs.onSidebarUpdated(view: FfiSidebarViewModel(
        status: .live, snapshotSequence: 1, generation: 1,
        projects: [FfiProjectRow(id: "p1", title: "Remote App", workspaceRoot: "/remote/workspace", pinned: false, archived: false, activeThreadCount: 1)],
        threads: [
            .init(id: "t1", projectId: "p1", title: "T1", status: "idle", isLiveRun: false,
                  isUnread: false, pinned: false, settled: false, archived: false, snoozedUntil: nil,
                  pendingRequestId: nil, pendingRequestKind: nil, pendingRequest: nil,
                  latestMessagePreview: nil, branch: nil, worktreePath: nil, visibleItemCount: 0, updatedAt: nil),
        ],
        hud: FfiHudSummary(activeRunCount: 0, pendingApprovalCount: 0, pendingInputCount: 0, unreadThreadCount: 0)
    ))
    await drainObserver()
    await detachedStore.selectThread("t1")?.value
    detachedObs.onThreadUpdated(view: .init(
        visitId: detachedStore.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 1,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: "codex", modelLabel: "gpt-5",
        modelSelection: .init(instanceId: "codex", provider: "codex", model: "gpt-5", options: []),
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [],
        subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil,
        providerError: authoritativeAuthErr
    ))
    await drainObserver()
    precondition(detachedStore.primaryError == nil, "reopened detached window ClientStore must not re-pop consumed historical provider error")
    detachedStore.disconnect()

    // Scenario A: Client send errors without an authoritative server provider ID stay unbound (originProviderInstanceId == nil),
    // so mid-flight model switches or environment HTTP 401s are never misattributed or silently auto-cleared.
    let claudeProvider = FfiProviderEntry(
        instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true,
        installed: true, version: "1.0.0", status: "ready", message: nil,
        authStatus: "authenticated", authType: nil, authLabel: nil, authEmail: nil,
        usageUnavailableMessage: nil,
        canAuthenticate: true, canLogout: true, canInstall: false, isDefault: true,
        supportsPlanMode: true, models: []
    )
    obs.onConfigUpdated(providers: [expiredCodex, claudeProvider], quotaAccounts: [])
    await drainObserver()
    let sendVisit = store.composer.visit!
    store.editDraft("hello from codex", on: sendVisit)
    let asyncGate = Gate()
    core.setSendGate(asyncGate)
    core.setSendError(NSError(domain: "Fixture", code: 401, userInfo: [NSLocalizedDescriptionKey: "HTTP 401 unauthorized"]))
    let inFlightSend = store.sendCurrentMessage(on: sendVisit)!
    await asyncGate.waitUntilStarted()
    // Simulate user switching thread model to claudeAgent before the 401 returns.
    obs.onThreadUpdated(view: .init(
        visitId: store.selectedVisitId!, threadId: "t1", title: "T1", status: .live, sequence: 2,
        activeRunId: nil, activeRunStatus: nil, providerInstanceId: "claudeAgent", modelLabel: "claude-sonnet",
        modelSelection: .init(instanceId: "claudeAgent", provider: "claudeAgent", model: "claude-sonnet", options: []),
        runtimeMode: "auto", interactionMode: "default", branch: nil, worktreePath: nil,
        latestRunOutputChars: 0, telemetry: emptyTurnTelemetry, rows: [], pendingRequests: [],
        subagents: [], queuedRuns: [], hasMoreHistory: false, historyCursor: nil
    ))
    await drainObserver()
    core.setSendGate(nil)
    asyncGate.finish()
    await inFlightSend.value
    core.setSendError(nil)
    precondition(store.primaryError?.contains("401") == true)
    precondition(store.primaryAuthErrorState == nil, "send errors without authoritative server provider ID must not guess origin provider")
    obs.onConfigUpdated(providers: [recoveredCodex, claudeProvider], quotaAccounts: [])
    await drainObserver()
    precondition(store.primaryError?.contains("401") == true, "unbound 401 send error must not be silently auto-cleared by provider catalog updates")
    obs.onConfigUpdated(providers: [expiredCodex, claudeProvider], quotaAccounts: [])
    await drainObserver()
    store.clearPrimaryError()

    // Scenario B: Offline pending thread error preserves originProviderInstanceId across leaving and reopening the thread
    // even before the reopened thread snapshot arrives.
    let t1Origin = ComposerDraftState.Origin(environment: "A", thread: "t1")
    await store.selectThread("t2")?.value
    store.reportThreadError("HTTP 401 unauthorized: session expired", for: t1Origin, secondary: false, originProviderInstanceId: "codex")
    await store.selectThread("t1")?.value
    precondition(store.primaryError?.contains("401") == true)
    precondition(store.primaryAuthErrorState?.originProviderInstanceId == "codex", "pending thread error must preserve originProviderInstanceId before snapshot loads")
    obs.onConfigUpdated(providers: [recoveredCodex, claudeProvider], quotaAccounts: [])
    await drainObserver()
    precondition(store.primaryError == nil && store.primaryAuthErrorState == nil, "recovering frozen origin provider must clear reopened pending auth error")

    // Scenario C: Unknown-origin 401 error stays visible and is never deduplicated or auto-cleared by provider updates.
    store.showPaneError("HTTP 401 unauthorized", secondary: false)
    precondition(store.primaryError == "HTTP 401 unauthorized" && store.primaryAuthErrorState == nil)
    obs.onConfigUpdated(providers: [expiredCodex, claudeProvider], quotaAccounts: [])
    await drainObserver()
    obs.onConfigUpdated(providers: [recoveredCodex, claudeProvider], quotaAccounts: [])
    await drainObserver()
    precondition(store.primaryError == "HTTP 401 unauthorized")
    store.clearPrimaryError()

    // Read-only session disables provider auth with a visible reason.
    obs.onSessionPermissionsUpdated(permissions: ["orchestration:read"])
    await drainObserver()
    precondition(!store.canOperateServerProviders)
    precondition(store.providerOperateDisabledReason?.contains("providers:manage") == true)

    store.disconnect()
    precondition(store.pendingProviderAuthInstanceId == nil && !store.pendingProviderAuthOpenSheet && !store.pendingProviderAuthAutoStart)
}

try await check()
try await checkPairing()
try await checkDualSessions()
try await checkSettingsPermissionsAndWorktree()
try await checkRichSendBoundToOriginatingEnvironment()
try await checkThreadDeltas()
try await checkUserInputActions()
try await checkDraftDebounceAndLifecycleFlush()
try await checkSendSelectionAndFailureRaces()
try await checkStaleFailurePreservesNewerDraftAndGatesSwitchCommands()
try await checkComposerStateRichSendAndErrorSurfacing()
try await checkProviderAuthExpiryAndRecovery()
print("Native connection, selection, settings, worktree, rich-send, thread-delta, user-input, draft-flush, composer-state, provider-auth-expiry and durable pairing ownership checks passed.")
