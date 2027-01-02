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

    var boolValue: Bool? {
        if case .bool(let b) = self { return b }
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
struct ThreadEffortChoice: Equatable, Hashable, Identifiable, Sendable {
    let id: String
    let label: String
    let description: String?
    let isDefault: Bool
    var wireValue: String? { id.isEmpty ? nil : id }

    init(id: String, label: String, description: String? = nil, isDefault: Bool = false) {
        self.id = id
        self.label = label
        self.description = description
        self.isDefault = isDefault
    }
}

struct ProviderModelOptionDescriptor: Equatable, Hashable, Identifiable, Sendable {
    enum Kind: String, Equatable, Hashable, Sendable {
        case select
        case boolean
    }

    let id: String
    let label: String
    let description: String?
    let kind: Kind
    let role: String?
    let options: [ThreadEffortChoice]
    let defaultTextValue: String?
    let defaultBoolValue: Bool?

    init(
        id: String,
        label: String,
        description: String? = nil,
        kind: Kind,
        role: String? = nil,
        options: [ThreadEffortChoice] = [],
        defaultTextValue: String? = nil,
        defaultBoolValue: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.kind = kind
        self.role = role
        self.options = options
        self.defaultTextValue = defaultTextValue
        self.defaultBoolValue = defaultBoolValue
    }

    var isReasoning: Bool {
        if kind == .select, role == "reasoning" { return true }
        if role != nil { return false }
        return kind == .select && (ThreadModelSelectionResolver.reasoningEffortOptionIds.contains(id) || id == "thinking")
    }

    var isEditable: Bool {
        switch kind {
        case .boolean: return true
        case .select: return options.count > 1
        }
    }
}

struct ResolvedFastControl: Equatable, Sendable {
    let optionId: String
    let label: String
    let description: String?
    let isActive: Bool
    let activeValue: ThreadModelOptionValue
    let inactiveValue: ThreadModelOptionValue?
}

struct ProviderModelDescriptor: Equatable, Hashable, Sendable {
    let slug: String
    let name: String
    let reasoningOptionId: String?
    let reasoningOptions: [ThreadEffortChoice]
    let excludedReasoningOptionIds: [String]
    let optionDescriptors: [ProviderModelOptionDescriptor]

    init(
        slug: String,
        name: String,
        reasoningOptionId: String? = nil,
        reasoningOptions: [ThreadEffortChoice] = [],
        excludedReasoningOptionIds: [String] = [],
        optionDescriptors: [ProviderModelOptionDescriptor] = []
    ) {
        self.slug = slug
        self.name = name
        self.reasoningOptionId = reasoningOptionId
        self.reasoningOptions = reasoningOptions
        self.excludedReasoningOptionIds = excludedReasoningOptionIds
        self.optionDescriptors = optionDescriptors
    }
}
struct ProviderCatalogDescriptor: Equatable, Hashable, Sendable {
    let instanceId, driver, displayName: String; let enabled: Bool; let models: [ProviderModelDescriptor]
}

struct ResolvedThreadEffort: Equatable, Sendable {
    let level: ReasoningEffortLevel?
    let rawValue: String?
    let optionId: String?
    let displayLabel: String?

    init(level: ReasoningEffortLevel?, rawValue: String?, optionId: String?, displayLabel: String? = nil) {
        self.level = level
        self.rawValue = rawValue
        self.optionId = optionId
        self.displayLabel = displayLabel
    }

    var isExplicit: Bool { level != .auto }
    var label: String { displayLabel ?? level?.label ?? rawValue ?? ReasoningEffortLevel.auto.label }
}

struct ResolvedThreadModelTarget: Equatable, Sendable {
    let providerInstanceId, driver, model: String
    let effortOptionId: String?
    let reasoningOptions: [ThreadEffortChoice]
    let excludedReasoningOptionIds: [String]
    let optionDescriptors: [ProviderModelOptionDescriptor]
    let preservedOptions: [ThreadModelOptionDescriptor]
    let displayModelName: String

    var supportsEffortEditing: Bool {
        // A model that advertises its options accepts only those; the built-in levels are for models that don't.
        if !optionDescriptors.isEmpty, reasoningDescriptor?.options.isEmpty ?? true { return false }
        if let explicit = effortOptionId?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return !excludedReasoningOptionIds.contains(explicit)
        }
        let defaultId = driver == "claudeAgent" ? "effort" : "reasoningEffort"
        return !excludedReasoningOptionIds.contains(defaultId)
    }

    var reasoningDescriptor: ProviderModelOptionDescriptor? {
        if let id = effortOptionId, let match = optionDescriptors.first(where: { $0.id == id && $0.kind == .select }) {
            return match
        }
        return optionDescriptors.first(where: \.isReasoning)
    }
}

enum ThreadModelSelectionResolver {
    static let reasoningEffortOptionIds = [
        "reasoningEffort", "effort", "reasoning", "variant", "reasoning_effort", "thinking_level", "thought_level",
    ]

    static func effort(
        from selection: ThreadModelSelectionDescriptor?,
        preferredOptionId: String? = nil,
        knownChoices: [ThreadEffortChoice] = [],
        excludedOptionIds: [String] = []
    ) -> ResolvedThreadEffort {
        guard let selection else { return ResolvedThreadEffort(level: .auto, rawValue: nil, optionId: nil) }
        let excluded = Set(excludedOptionIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        var candidateIds: [String] = []
        if let preferred = preferredOptionId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !preferred.isEmpty, !excluded.contains(preferred) {
            candidateIds.append(preferred)
        }
        for id in reasoningEffortOptionIds where !candidateIds.contains(id) && !excluded.contains(id) {
            candidateIds.append(id)
        }
        for id in candidateIds {
            if let opt = selection.options.first(where: { $0.id == id }),
               let rawText = opt.value.textValue {
                let value = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty {
                    let choiceLabel = knownChoices.first(where: { $0.id.caseInsensitiveCompare(value) == .orderedSame })?.label
                    return ResolvedThreadEffort(
                        level: ReasoningEffortLevel.parse(value),
                        rawValue: value,
                        optionId: opt.id,
                        displayLabel: choiceLabel
                    )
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
        let matchedModel = matched?.models.first(where: { $0.slug == model })
        let displayName = matchedModel?.name ?? model
        let excludedOptionIds = matchedModel?.excludedReasoningOptionIds ?? []
        let currentEffort = effort(
            from: selection,
            preferredOptionId: matchedModel?.reasoningOptionId,
            knownChoices: matchedModel?.reasoningOptions ?? [],
            excludedOptionIds: excludedOptionIds
        )
        return ResolvedThreadModelTarget(
            providerInstanceId: resolvedInstance, driver: resolvedDriver, model: model,
            effortOptionId: currentEffort.optionId ?? matchedModel?.reasoningOptionId,
            reasoningOptions: matchedModel?.reasoningOptions ?? [],
            excludedReasoningOptionIds: excludedOptionIds,
            optionDescriptors: matchedModel?.optionDescriptors ?? [],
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

    static func effortMenuChoices(for target: ResolvedThreadModelTarget?) -> [ThreadEffortChoice] {
        if let opts = target?.reasoningOptions, !opts.isEmpty {
            return [ThreadEffortChoice(id: "", label: ReasoningEffortLevel.auto.label)] + opts
        }
        return availableEfforts(for: target).map { ThreadEffortChoice(id: $0.rawValue, label: $0.label) }
    }

    static func defaultEffortLabel(for target: ResolvedThreadModelTarget?) -> String? {
        guard let descriptor = target?.reasoningDescriptor else { return nil }
        if let defaultId = descriptor.defaultTextValue,
           let match = descriptor.options.first(where: { $0.id.caseInsensitiveCompare(defaultId) == .orderedSame }) {
            return match.label
        }
        return descriptor.options.first(where: \.isDefault)?.label
    }

    static func effectiveTextValue(
        for descriptor: ProviderModelOptionDescriptor,
        in selection: ThreadModelSelectionDescriptor?
    ) -> String? {
        if let explicit = selection?.options.first(where: { $0.id == descriptor.id })?.value.textValue?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        return descriptor.defaultTextValue ?? descriptor.options.first(where: \.isDefault)?.id
    }

    static func effectiveBoolValue(
        for descriptor: ProviderModelOptionDescriptor,
        in selection: ThreadModelSelectionDescriptor?
    ) -> Bool {
        if let explicit = selection?.options.first(where: { $0.id == descriptor.id })?.value.boolValue {
            return explicit
        }
        return descriptor.defaultBoolValue ?? false
    }

    static func fastControl(
        for target: ResolvedThreadModelTarget?,
        selection: ThreadModelSelectionDescriptor?
    ) -> ResolvedFastControl? {
        guard let descriptors = target?.optionDescriptors else { return nil }
        // More than two tiers (e.g. Ultrafast) don't fit a toggle and stay in the option menu.
        if let tier = descriptors.first(where: { $0.kind == .select && $0.id == "serviceTier" && $0.options.count == 2 }) {
            let fastChoice = tier.options.first(where: {
                $0.id == "priority" || $0.label.caseInsensitiveCompare("Fast") == .orderedSame
            })
            let standardChoice = tier.options.first(where: {
                $0.id == "default" || $0.isDefault
            }) ?? tier.options.first(where: { $0.id != fastChoice?.id })
            if let fastChoice, let standardChoice {
                let current = effectiveTextValue(for: tier, in: selection)
                let isActive = current?.caseInsensitiveCompare(fastChoice.id) == .orderedSame
                return ResolvedFastControl(
                    optionId: tier.id,
                    label: fastChoice.label,
                    description: fastChoice.description ?? tier.description,
                    isActive: isActive,
                    activeValue: .text(fastChoice.id),
                    inactiveValue: .text(standardChoice.id)
                )
            }
        }
        if let fastBool = descriptors.first(where: { $0.kind == .boolean && $0.id == "fastMode" }) {
            let isActive = effectiveBoolValue(for: fastBool, in: selection)
            return ResolvedFastControl(
                optionId: fastBool.id,
                label: "Fast",
                description: fastBool.description,
                isActive: isActive,
                activeValue: .bool(true),
                inactiveValue: .bool(false)
            )
        }
        return nil
    }

    static func secondaryOptionDescriptors(for target: ResolvedThreadModelTarget?) -> [ProviderModelOptionDescriptor] {
        guard let descriptors = target?.optionDescriptors else { return [] }
        let reasoningId = target?.reasoningDescriptor?.id ?? target?.effortOptionId
        let fastOptionId = fastControl(for: target, selection: nil)?.optionId
        return descriptors.filter { descriptor in
            guard descriptor.isEditable else { return false }
            if descriptor.isReasoning || descriptor.id == reasoningId { return false }
            if descriptor.id == fastOptionId { return false }
            return true
        }
    }

    static func updatingOption(
        id: String,
        value: ThreadModelOptionValue?,
        in existing: [ThreadModelOptionDescriptor]
    ) -> [ThreadModelOptionDescriptor] {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty else { return existing }
        let normalizedValue: ThreadModelOptionValue? = {
            guard let value else { return nil }
            switch value {
            case .text(let s):
                let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : .text(trimmed)
            case .bool(let b):
                return .bool(b)
            }
        }()

        var out: [ThreadModelOptionDescriptor] = []
        out.reserveCapacity(existing.count + 1)
        var replaced = false
        for opt in existing {
            let optId = opt.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !optId.isEmpty else { continue }
            if optId == trimmedId {
                if let normalizedValue, !replaced {
                    out.append(ThreadModelOptionDescriptor(id: trimmedId, value: normalizedValue))
                    replaced = true
                }
                continue
            }
            out.append(ThreadModelOptionDescriptor(id: optId, value: opt.value))
        }
        if let normalizedValue, !replaced {
            out.append(ThreadModelOptionDescriptor(id: trimmedId, value: normalizedValue))
        }
        return out
    }

    /// Preserves existing model options that remain valid for the destination model
    /// (for example, keeping `reasoningEffort` and `serviceTier` when switching from Codex 1 to Codex 2).
    static func compatibleOptions(
        from existing: [ThreadModelOptionDescriptor],
        for targetModel: ProviderModelDescriptor
    ) -> [ThreadModelOptionDescriptor] {
        guard !existing.isEmpty else { return [] }
        if !targetModel.optionDescriptors.isEmpty {
            return existing.compactMap { opt in
                guard let descriptor = targetModel.optionDescriptors.first(where: { $0.id == opt.id }) else {
                    return nil
                }
                switch (descriptor.kind, opt.value) {
                case (.boolean, .bool):
                    return opt
                case (.select, .text(let val)):
                    let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return nil }
                    guard let matched = descriptor.options.first(where: { $0.id.caseInsensitiveCompare(trimmed) == .orderedSame }) else {
                        return nil
                    }
                    return ThreadModelOptionDescriptor(id: opt.id, value: .text(matched.id))
                default:
                    return nil
                }
            }
        }
        if let reasoningId = targetModel.reasoningOptionId, !reasoningId.isEmpty {
            return existing.compactMap { opt in
                guard opt.id == reasoningId, case .text(let val) = opt.value else { return nil }
                let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return nil }
                if targetModel.reasoningOptions.isEmpty {
                    return ThreadModelOptionDescriptor(id: reasoningId, value: .text(trimmed))
                }
                guard let matched = targetModel.reasoningOptions.first(where: { $0.id.caseInsensitiveCompare(trimmed) == .orderedSame }) else {
                    return nil
                }
                return ThreadModelOptionDescriptor(id: reasoningId, value: .text(matched.id))
            }
        }
        return []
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
        if !instanceId.isEmpty {
            return providers.first(where: { $0.instanceId == instanceId })
        }
        guard let driver = providerHint, !driver.isEmpty else { return nil }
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
    private(set) var triggerRangeUtf16: NSRange?
    private(set) var mentionResults: [String] = []
    private(set) var selectedIndex = 0
    private(set) var mentionToken: UInt64 = 0

    mutating func reset(for nextVisit: ComposerDraftState.Visit?) {
        visit = nextVisit
        dismiss()
    }

    mutating func dismiss() {
        slashQuery = nil; mentionQuery = nil; triggerRangeUtf16 = nil; mentionResults = []; selectedIndex = 0; mentionToken &+= 1
    }

    mutating func moveSelection(delta: Int, activeCount: Int) {
        selectedIndex = activeCount > 0 ? (selectedIndex + delta + activeCount) % activeCount : 0
    }

    mutating func updateTriggers(
        for text: String,
        on expectedVisit: ComposerDraftState.Visit,
        hasWorkspaceRoot: Bool,
        caretUtf16Offset: Int? = nil
    ) -> TriggerAction {
        if visit != expectedVisit { reset(for: expectedVisit) }
        selectedIndex = 0
        let ns = text as NSString
        let cursor = max(0, min(caretUtf16Offset ?? ns.length, ns.length))

        // Scan backward from caret to start of the whitespace-delimited token.
        var tokenStart = cursor
        while tokenStart > 0 {
            let unit = ns.character(at: tokenStart - 1)
            if let scalar = UnicodeScalar(unit), CharacterSet.whitespacesAndNewlines.contains(scalar) {
                break
            }
            tokenStart -= 1
        }
        let tokenRange = NSRange(location: tokenStart, length: cursor - tokenStart)
        let token = ns.substring(with: tokenRange)

        if token.hasPrefix("/") {
            let afterSlash = String(token.dropFirst())
            // Check that the remainder of the current word after the caret also has no second '/'.
            var wordEnd = cursor
            while wordEnd < ns.length {
                let unit = ns.character(at: wordEnd)
                if let scalar = UnicodeScalar(unit), CharacterSet.whitespacesAndNewlines.contains(scalar) {
                    break
                }
                wordEnd += 1
            }
            let fullWordRest = ns.substring(with: NSRange(location: tokenStart + 1, length: max(0, wordEnd - tokenStart - 1)))
            if !fullWordRest.contains("/") && !fullWordRest.contains("\\") && afterSlash.count <= 48 {
                slashQuery = afterSlash
                mentionQuery = nil
                triggerRangeUtf16 = tokenRange
                mentionResults = []
                mentionToken &+= 1
                return TriggerAction(mentionSearchQuery: nil, token: nil)
            }
        }
        slashQuery = nil

        if hasWorkspaceRoot, token.hasPrefix("@") {
            let afterAt = String(token.dropFirst())
            if afterAt.count <= 64 {
                mentionQuery = afterAt
                triggerRangeUtf16 = tokenRange
                mentionResults = []
                mentionToken &+= 1
                return TriggerAction(mentionSearchQuery: afterAt, token: mentionToken)
            }
        }
        mentionQuery = nil
        triggerRangeUtf16 = nil
        mentionResults = []
        mentionToken &+= 1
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
