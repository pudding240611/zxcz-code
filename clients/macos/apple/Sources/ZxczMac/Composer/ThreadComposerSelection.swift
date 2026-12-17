import Foundation

enum ThreadRuntimeMode: String, CaseIterable, Identifiable, Sendable {
    case fullAccess = "full-access"
    case auto = "auto"
    case autoAcceptEdits = "auto-accept-edits"
    case approvalRequired = "approval-required"

    var id: Self { self }
    var menuLabel: String {
        switch self {
        case .fullAccess: return "Full Access"
        case .auto: return "Auto"
        case .autoAcceptEdits: return "Auto-Accept Edits"
        case .approvalRequired: return "Approval Required"
        }
    }
    var pillLabel: String {
        switch self {
        case .fullAccess: return "Full"
        case .auto: return "Auto"
        case .autoAcceptEdits: return "Edits"
        case .approvalRequired: return "Ask"
        }
    }
    var symbolName: String {
        switch self {
        case .fullAccess: return "shield.lefthalf.filled"
        case .auto: return "checkmark.shield"
        case .autoAcceptEdits: return "pencil.and.outline"
        case .approvalRequired: return "hand.raised"
        }
    }
    static func resolve(_ raw: String?) -> ThreadRuntimeMode { raw.flatMap(Self.init(rawValue:)) ?? .fullAccess }
}

enum ReasoningEffortLevel: String, CaseIterable, Identifiable, Sendable {
    case auto = "", low = "low", medium = "medium", high = "high", xhigh = "xhigh", max = "max"
    var id: Self { self }
    var wireValue: String? { self == .auto ? nil : rawValue }
    var label: String {
        switch self {
        case .auto: return "Auto"
        case .low: return "Low"
        case .medium: return "Medium"
        case .high: return "High"
        case .xhigh: return "Extra High"
        case .max: return "Max"
        }
    }
    static func availableCases(forDriver driver: String?) -> [ReasoningEffortLevel] {
        if driver == "claudeAgent" {
            return [.auto, .low, .medium, .high, .xhigh, .max]
        }
        return [.auto, .low, .medium, .high, .xhigh]
    }

    static func parse(_ raw: String) -> ReasoningEffortLevel? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "low": return .low
        case "medium": return .medium
        case "high": return .high
        case "xhigh": return .xhigh
        case "max": return .max
        default: return nil
        }
    }
}

enum ThreadModelOptionValue: Equatable, Hashable, Sendable {
    case text(String)
    case bool(Bool)

    var textValue: String? {
        if case .text(let s) = self { return s }
        return nil
    }
}

struct ThreadModelOptionDescriptor: Equatable, Hashable, Sendable {
    let id: String
    let value: ThreadModelOptionValue
}
struct ThreadModelSelectionDescriptor: Equatable, Hashable, Sendable {
    let instanceId: String; let provider: String?; let model: String; let options: [ThreadModelOptionDescriptor]
}
struct ProviderModelDescriptor: Equatable, Hashable, Sendable { let slug, name: String }
struct ProviderCatalogDescriptor: Equatable, Hashable, Sendable {
    let instanceId, driver, displayName: String; let enabled: Bool; let models: [ProviderModelDescriptor]
}

struct ResolvedThreadEffort: Equatable, Sendable {
    let level: ReasoningEffortLevel?; let rawValue: String?; let optionId: String?
    var isExplicit: Bool { level != .auto }
    var label: String { level?.label ?? rawValue ?? ReasoningEffortLevel.auto.label }
}

struct ResolvedThreadModelTarget: Equatable, Sendable {
    let providerInstanceId, driver, model: String
    let effortOptionId: String?
    let preservedOptions: [ThreadModelOptionDescriptor]
    let displayModelName: String
}

enum ThreadModelSelectionResolver {
    static let reasoningEffortOptionIds = [
        "reasoningEffort", "effort", "reasoning", "variant", "reasoning_effort", "thinking_level", "thought_level",
    ]

    static func effort(from selection: ThreadModelSelectionDescriptor?) -> ResolvedThreadEffort {
        guard let selection else { return ResolvedThreadEffort(level: .auto, rawValue: nil, optionId: nil) }
        for id in reasoningEffortOptionIds {
            if let opt = selection.options.first(where: { $0.id == id }),
               let rawText = opt.value.textValue {
                let value = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty {
                    return ResolvedThreadEffort(level: ReasoningEffortLevel.parse(value), rawValue: value, optionId: opt.id)
                }
            }
        }
        return ResolvedThreadEffort(level: .auto, rawValue: nil, optionId: nil)
    }

    static func resolveTarget(
        selection: ThreadModelSelectionDescriptor?,
        providers: [ProviderCatalogDescriptor]
    ) -> ResolvedThreadModelTarget? {
        guard let selection else { return nil }
        let model = selection.model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !model.isEmpty else { return nil }
        let instanceId = selection.instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let providerHint = selection.provider?.trimmingCharacters(in: .whitespacesAndNewlines)
        let matched = matchingProvider(instanceId: instanceId, providerHint: providerHint, model: model, providers: providers)
        let resolvedInstance = matched?.instanceId ?? (!instanceId.isEmpty ? instanceId : (providerHint ?? ""))
        let resolvedDriver = matched?.driver ?? ((providerHint?.isEmpty == false ? providerHint : nil) ?? resolvedInstance)
        guard !resolvedInstance.isEmpty, !resolvedDriver.isEmpty else { return nil }
        let displayName = matched?.models.first(where: { $0.slug == model })?.name ?? model
        return ResolvedThreadModelTarget(
            providerInstanceId: resolvedInstance, driver: resolvedDriver, model: model,
            effortOptionId: effort(from: selection).optionId,
            preservedOptions: selection.options,
            displayModelName: displayName
        )
    }

    static func displayModelName(
        selection: ThreadModelSelectionDescriptor?,
        fallbackLabel: String?,
        providers: [ProviderCatalogDescriptor]
    ) -> String {
        if let target = resolveTarget(selection: selection, providers: providers) { return target.displayModelName }
        if let model = selection?.model.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty { return model }
        if let fallback = fallbackLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !fallback.isEmpty { return fallback }
        return "Select Model"
    }

    static func availableEfforts(for target: ResolvedThreadModelTarget?) -> [ReasoningEffortLevel] {
        ReasoningEffortLevel.availableCases(forDriver: target?.driver)
    }

    static func shouldDispatchModelChange(
        providerInstanceId: String, driver: String, modelSlug: String, in selection: ThreadModelSelectionDescriptor?
    ) -> Bool {
        !isSelected(providerInstanceId: providerInstanceId, driver: driver, modelSlug: modelSlug, in: selection)
    }

    static func isSelected(
        providerInstanceId: String, driver: String, modelSlug: String, in selection: ThreadModelSelectionDescriptor?
    ) -> Bool {
        guard let selection, selection.model == modelSlug else { return false }
        let selectedInstance = selection.instanceId.trimmingCharacters(in: .whitespacesAndNewlines)
        return selectedInstance.isEmpty ? selection.provider == driver : selectedInstance == providerInstanceId
    }

    private static func matchingProvider(
        instanceId: String, providerHint: String?, model: String, providers: [ProviderCatalogDescriptor]
    ) -> ProviderCatalogDescriptor? {
        if !instanceId.isEmpty, let exact = providers.first(where: { $0.instanceId == instanceId }) { return exact }
        let driver = (providerHint?.isEmpty == false ? providerHint : nil) ?? (!instanceId.isEmpty ? instanceId : nil)
        guard let driver else { return nil }
        return providers.first(where: { $0.driver == driver && $0.models.contains(where: { $0.slug == model }) })
            ?? providers.first(where: { $0.driver == driver })
    }
}

/// Visit-scoped slash command and `@` file mention completion state.
struct ComposerPopupState: Equatable {
    struct TriggerAction: Equatable { let mentionSearchQuery: String?; let token: UInt64? }
    private(set) var visit: ComposerDraftState.Visit?
    private(set) var slashQuery: String?
    private(set) var mentionQuery: String?
    private(set) var mentionResults: [String] = []
    private(set) var selectedIndex = 0
    private(set) var mentionToken: UInt64 = 0

    mutating func reset(for nextVisit: ComposerDraftState.Visit?) {
        visit = nextVisit
        dismiss()
    }

    mutating func dismiss() {
        slashQuery = nil; mentionQuery = nil; mentionResults = []; selectedIndex = 0; mentionToken &+= 1
    }

    mutating func moveSelection(delta: Int, activeCount: Int) {
        selectedIndex = activeCount > 0 ? (selectedIndex + delta + activeCount) % activeCount : 0
    }

    mutating func updateTriggers(
        for text: String, on expectedVisit: ComposerDraftState.Visit, hasWorkspaceRoot: Bool
    ) -> TriggerAction {
        if visit != expectedVisit { reset(for: expectedVisit) }
        selectedIndex = 0
        if let slashIdx = text.lastIndex(of: "/") {
            let afterSlash = String(text[text.index(after: slashIdx)...])
            let validBoundary = slashIdx == text.startIndex || text[text.index(before: slashIdx)].isWhitespace
            if validBoundary && !afterSlash.contains(" ") && !afterSlash.contains("\n")
                && !afterSlash.contains("/") && afterSlash.count <= 48 {
                slashQuery = afterSlash; mentionQuery = nil; mentionResults = []; mentionToken &+= 1
                return TriggerAction(mentionSearchQuery: nil, token: nil)
            }
        }
        slashQuery = nil
        if hasWorkspaceRoot, let atIndex = text.lastIndex(of: "@") {
            let afterAt = String(text[text.index(after: atIndex)...])
            let validBoundary = atIndex == text.startIndex || text[text.index(before: atIndex)].isWhitespace
            if validBoundary && !afterAt.contains(" ") && !afterAt.contains("\n") && afterAt.count <= 64 {
                mentionQuery = afterAt; mentionResults = []; mentionToken &+= 1
                return TriggerAction(mentionSearchQuery: afterAt, token: mentionToken)
            }
        }
        mentionQuery = nil; mentionResults = []; mentionToken &+= 1
        return TriggerAction(mentionSearchQuery: nil, token: nil)
    }

    @discardableResult
    mutating func applyMentionResults(
        _ results: [String], for expectedVisit: ComposerDraftState.Visit, query: String, token: UInt64
    ) -> Bool {
        guard visit == expectedVisit, mentionToken == token, mentionQuery == query else { return false }
        mentionResults = results; selectedIndex = 0
        return true
    }
}
