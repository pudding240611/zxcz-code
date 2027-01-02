import Foundation

private func checkRuntimeModes() {
    precondition(ThreadRuntimeMode.allCases.map(\.rawValue) == ["full-access", "auto", "auto-accept-edits", "approval-required"])
    precondition(ThreadRuntimeMode.resolve("auto") == .auto && ThreadRuntimeMode.resolve("auto-accept-edits") == .autoAcceptEdits)
    precondition(ThreadRuntimeMode.resolve("approval-required") == .approvalRequired && ThreadRuntimeMode.resolve(nil) == .fullAccess)
    precondition(ThreadRuntimeMode.resolve("unknown") == .fullAccess)
    precondition(ThreadRuntimeMode.auto.pillLabel != ThreadRuntimeMode.autoAcceptEdits.pillLabel)
}

private func checkModelSelectionAndEffort() {
    let providers: [ProviderCatalogDescriptor] = [
        .init(instanceId: "codex-personal", driver: "codex", displayName: "Codex Personal", enabled: true, models: [
            .init(slug: "gpt-5", name: "GPT-5"), .init(slug: "gpt-5-codex", name: "GPT-5 Codex"),
        ]),
        .init(instanceId: "codex-work", driver: "codex", displayName: "Codex Work", enabled: true, models: [
            .init(slug: "gpt-5", name: "GPT-5"), .init(slug: "gpt-6.3-astra", name: "GPT-6.3 Astra"),
        ]),
        .init(instanceId: "claude-main", driver: "claudeAgent", displayName: "Claude", enabled: true, models: [
            .init(slug: "claude-opus-5-5", name: "Claude Opus 5.5"),
        ]),
    ]

    let workSel = ThreadModelSelectionDescriptor(
        instanceId: "codex-work", provider: "codex", model: "gpt-5",
        options: [.init(id: "fastMode", value: .bool(true)), .init(id: "reasoningEffort", value: .text("high"))]
    )
    let workTarget = ThreadModelSelectionResolver.resolveTarget(selection: workSel, providers: providers)!
    precondition(workTarget.providerInstanceId == "codex-work" && workTarget.driver == "codex" && workTarget.model == "gpt-5")
    precondition(workTarget.effortOptionId == "reasoningEffort" && workTarget.displayModelName == "GPT-5")
    precondition(workTarget.preservedOptions == workSel.options)
    precondition(ThreadModelSelectionResolver.isSelected(providerInstanceId: "codex-work", driver: "codex", modelSlug: "gpt-5", in: workSel))
    precondition(!ThreadModelSelectionResolver.shouldDispatchModelChange(providerInstanceId: "codex-work", driver: "codex", modelSlug: "gpt-5", in: workSel))
    precondition(ThreadModelSelectionResolver.shouldDispatchModelChange(providerInstanceId: "codex-personal", driver: "codex", modelSlug: "gpt-5", in: workSel))
    precondition(ThreadModelSelectionResolver.shouldDispatchModelChange(providerInstanceId: "codex-work", driver: "codex", modelSlug: "gpt-6.3-astra", in: workSel))
    precondition(!ThreadModelSelectionResolver.isSelected(providerInstanceId: "codex-personal", driver: "codex", modelSlug: "gpt-5", in: workSel))
    precondition(ThreadModelSelectionResolver.effort(from: workSel).level == .high)
    // Codex and non-Claude providers must never offer `.max`; Claude offers both `.xhigh` and `.max`.
    precondition(ThreadModelSelectionResolver.availableEfforts(for: workTarget) == [.auto, .low, .medium, .high, .xhigh])
    precondition(!ThreadModelSelectionResolver.availableEfforts(for: workTarget).contains(.max))
    precondition(ThreadModelSelectionResolver.availableEfforts(for: nil) == [.auto, .low, .medium, .high, .xhigh])

    // Verify every menu effort level round-trips distinctly through wireValue and parse (xhigh != max).
    precondition(ReasoningEffortLevel.xhigh.label == "Extra High" && ReasoningEffortLevel.xhigh.wireValue == "xhigh")
    precondition(ReasoningEffortLevel.max.label == "Max" && ReasoningEffortLevel.max.wireValue == "max")
    for level in ReasoningEffortLevel.allCases {
        let sel = ThreadModelSelectionDescriptor(
            instanceId: "claude-main", provider: "claudeAgent", model: "claude-opus-5-5",
            options: level.wireValue.map { [.init(id: "effort", value: .text($0))] } ?? []
        )
        let resolved = ThreadModelSelectionResolver.effort(from: sel)
        precondition(resolved.level == level && resolved.label == level.label)
        if let wire = level.wireValue {
            precondition(ReasoningEffortLevel.parse(wire) == level && resolved.rawValue == wire)
        } else {
            precondition(resolved.rawValue == nil && !resolved.isExplicit)
        }
    }

    let claudeSel = ThreadModelSelectionDescriptor(
        instanceId: "claude-main", provider: "claudeAgent", model: "claude-opus-5-5",
        options: [
            .init(id: "fastMode", value: .bool(true)),
            .init(id: "contextWindow", value: .text("expanded")),
            .init(id: "effort", value: .text("max")),
        ]
    )
    let claudeTarget = ThreadModelSelectionResolver.resolveTarget(selection: claudeSel, providers: providers)!
    precondition(claudeTarget.providerInstanceId == "claude-main" && claudeTarget.effortOptionId == "effort")
    precondition(claudeTarget.preservedOptions == claudeSel.options)
    precondition(ThreadModelSelectionResolver.availableEfforts(for: claudeTarget) == [.auto, .low, .medium, .high, .xhigh, .max])
    let claudeEffort = ThreadModelSelectionResolver.effort(from: claudeSel)
    precondition(claudeEffort.level == .max && claudeEffort.label == "Max" && claudeEffort.level?.wireValue == "max")

    let claudeXhighSel = ThreadModelSelectionDescriptor(
        instanceId: "claude-main", provider: "claudeAgent", model: "claude-opus-5-5",
        options: [.init(id: "effort", value: .text("xhigh"))]
    )
    let claudeXhigh = ThreadModelSelectionResolver.effort(from: claudeXhighSel)
    precondition(claudeXhigh.level == .xhigh && claudeXhigh.label == "Extra High" && claudeXhigh.level?.wireValue == "xhigh")

    // Unlisted custom model & effort stay intact instead of falling back to providers.first.
    let customSel = ThreadModelSelectionDescriptor(
        instanceId: "agy-1", provider: "antigravity", model: "gemini-4-neon",
        options: [.init(id: "thought_level", value: .text("minimal"))]
    )
    let customTarget = ThreadModelSelectionResolver.resolveTarget(selection: customSel, providers: providers)!
    precondition(!ThreadModelSelectionResolver.availableEfforts(for: customTarget).contains(.max))
    precondition(customTarget.providerInstanceId == "agy-1" && customTarget.model == "gemini-4-neon" && customTarget.effortOptionId == "thought_level")
    let customEffort = ThreadModelSelectionResolver.effort(from: customSel)
    precondition(customEffort.level == nil && customEffort.label == "minimal" && customEffort.isExplicit)

    // Canonical selection (lacking a provider hint) preserves an explicit instanceId when missing from the catalog
    // instead of switching writes to another instance with the same driver.
    let singleCodexCatalog: [ProviderCatalogDescriptor] = [
        .init(instanceId: "codex-personal", driver: "codex", displayName: "Codex Personal", enabled: true, models: [
            .init(slug: "gpt-5", name: "GPT-5"),
        ]),
    ]
    let canonicalMissing = ThreadModelSelectionDescriptor(
        instanceId: "codex", provider: nil, model: "gpt-5", options: []
    )
    let canonicalMissingTarget = ThreadModelSelectionResolver.resolveTarget(
        selection: canonicalMissing, providers: singleCodexCatalog
    )!
    precondition(canonicalMissingTarget.providerInstanceId == "codex")
    precondition(canonicalMissingTarget.driver == "codex" && canonicalMissingTarget.model == "gpt-5")
    precondition(canonicalMissingTarget.displayModelName == "gpt-5")
    precondition(!ThreadModelSelectionResolver.isSelected(
        providerInstanceId: "codex-personal", driver: "codex", modelSlug: "gpt-5", in: canonicalMissing
    ))
    let explicitMissingWithHint = ThreadModelSelectionDescriptor(
        instanceId: "codex-work", provider: "codex", model: "gpt-5", options: []
    )
    let explicitMissingTarget = ThreadModelSelectionResolver.resolveTarget(
        selection: explicitMissingWithHint, providers: singleCodexCatalog
    )!
    precondition(explicitMissingTarget.providerInstanceId == "codex-work" && explicitMissingTarget.driver == "codex")
    let canonicalExact = ThreadModelSelectionDescriptor(
        instanceId: "codex-personal", provider: nil, model: "gpt-5", options: []
    )
    let canonicalExactTarget = ThreadModelSelectionResolver.resolveTarget(
        selection: canonicalExact, providers: singleCodexCatalog
    )!
    precondition(canonicalExactTarget.providerInstanceId == "codex-personal" && canonicalExactTarget.driver == "codex" && canonicalExactTarget.displayModelName == "GPT-5")

    precondition(ThreadModelSelectionResolver.resolveTarget(selection: nil, providers: providers) == nil)
    let noneEffort = ThreadModelSelectionResolver.effort(from: nil)
    precondition(noneEffort.level == .auto && !noneEffort.isExplicit)
    precondition(ThreadModelSelectionResolver.displayModelName(selection: nil, fallbackLabel: nil, providers: providers) == "Select Model")

    let noEffort = ThreadModelSelectionDescriptor(instanceId: "codex-work", provider: "codex", model: "gpt-6.3-astra", options: [])
    precondition(ThreadModelSelectionResolver.effort(from: noEffort).level == .auto)

    // Antigravity thread starting at Auto (no options yet) uses the catalog's advertised descriptor ID & choices.
    let agyProviders = providers + [
        ProviderCatalogDescriptor(
            instanceId: "agy-1", driver: "antigravity", displayName: "Antigravity", enabled: true,
            models: [
                ProviderModelDescriptor(
                    slug: "gemini-4-neon", name: "Gemini 4 Neon",
                    reasoningOptionId: "thought_level",
                    reasoningOptions: [
                        .init(id: "minimal", label: "Minimal"),
                        .init(id: "high", label: "High"),
                    ]
                ),
            ]
        ),
    ]
    let agyAutoSel = ThreadModelSelectionDescriptor(
        instanceId: "agy-1", provider: "antigravity", model: "gemini-4-neon", options: []
    )
    let agyAutoTarget = ThreadModelSelectionResolver.resolveTarget(selection: agyAutoSel, providers: agyProviders)!
    precondition(agyAutoTarget.effortOptionId == "thought_level")
    precondition(ThreadModelSelectionResolver.effortMenuChoices(for: agyAutoTarget) == [
        .init(id: "", label: "Auto"),
        .init(id: "minimal", label: "Minimal"),
        .init(id: "high", label: "High"),
    ])
    let agyMinimalSel = ThreadModelSelectionDescriptor(
        instanceId: "agy-1", provider: "antigravity", model: "gemini-4-neon",
        options: [.init(id: "thought_level", value: .text("minimal"))]
    )
    let agyMinimalEffort = ThreadModelSelectionResolver.effort(
        from: agyMinimalSel, preferredOptionId: agyAutoTarget.effortOptionId, knownChoices: agyAutoTarget.reasoningOptions
    )
    precondition(agyMinimalEffort.rawValue == "minimal" && agyMinimalEffort.label == "Minimal" && agyMinimalEffort.optionId == "thought_level")

    // ACP select with role "mode" and id "variant" must never be read or written as reasoning effort.
    let acpProviders: [ProviderCatalogDescriptor] = [
        ProviderCatalogDescriptor(
            instanceId: "acp-1", driver: "acp", displayName: "ACP Agent", enabled: true,
            models: [
                ProviderModelDescriptor(
                    slug: "mode-only", name: "Mode Only",
                    reasoningOptionId: nil, reasoningOptions: [],
                    excludedReasoningOptionIds: ["variant"]
                ),
                ProviderModelDescriptor(
                    slug: "mode-blocks-default", name: "Mode Blocks Default",
                    reasoningOptionId: nil, reasoningOptions: [],
                    excludedReasoningOptionIds: ["reasoningEffort"]
                ),
            ]
        ),
    ]
    let acpModeSel = ThreadModelSelectionDescriptor(
        instanceId: "acp-1", provider: "acp", model: "mode-only",
        options: [.init(id: "variant", value: .text("bypassPermissions"))]
    )
    let acpTarget = ThreadModelSelectionResolver.resolveTarget(selection: acpModeSel, providers: acpProviders)!
    precondition(acpTarget.effortOptionId == nil && acpTarget.reasoningOptions.isEmpty)
    precondition(acpTarget.excludedReasoningOptionIds == ["variant"])
    precondition(acpTarget.preservedOptions == [.init(id: "variant", value: .text("bypassPermissions"))])
    let acpEffort = ThreadModelSelectionResolver.effort(
        from: acpModeSel,
        preferredOptionId: acpTarget.effortOptionId,
        knownChoices: acpTarget.reasoningOptions,
        excludedOptionIds: acpTarget.excludedReasoningOptionIds
    )
    precondition(acpEffort.level == .auto && acpEffort.rawValue == nil && acpEffort.optionId == nil && !acpEffort.isExplicit)
    let acpBlockedSel = ThreadModelSelectionDescriptor(
        instanceId: "acp-1", provider: "acp", model: "mode-blocks-default", options: []
    )
    let acpBlockedTarget = ThreadModelSelectionResolver.resolveTarget(selection: acpBlockedSel, providers: acpProviders)!
    precondition(!acpBlockedTarget.supportsEffortEditing)

    // Option descriptors: default effort label, Codex serviceTier Fast toggle, Claude fastMode/ultracode,
    // immutable option updating, and compatible option preservation across sibling account switches.
    let codexModelDesc = ProviderModelDescriptor(
        slug: "gpt-6.2-sol",
        name: "GPT-6.2-Sol",
        reasoningOptionId: "reasoningEffort",
        reasoningOptions: [
            .init(id: "low", label: "Low"),
            .init(id: "medium", label: "Medium", isDefault: true),
            .init(id: "high", label: "High"),
            .init(id: "ultra", label: "Ultra"),
        ],
        optionDescriptors: [
            ProviderModelOptionDescriptor(
                id: "reasoningEffort",
                label: "Reasoning",
                kind: .select,
                options: [
                    .init(id: "low", label: "Low"),
                    .init(id: "medium", label: "Medium", isDefault: true),
                    .init(id: "high", label: "High"),
                    .init(id: "ultra", label: "Ultra"),
                ],
                defaultTextValue: "medium"
            ),
            ProviderModelOptionDescriptor(
                id: "serviceTier",
                label: "Service Tier",
                kind: .select,
                options: [
                    .init(id: "default", label: "Standard", isDefault: true),
                    .init(id: "priority", label: "Fast", description: "2x speed, increased usage"),
                ],
                defaultTextValue: "default"
            ),
            ProviderModelOptionDescriptor(
                id: "cyberAccessProgram",
                label: "Cyber Access",
                kind: .select,
                options: [.init(id: "standard", label: "Standard", isDefault: true)],
                defaultTextValue: "standard"
            ),
        ]
    )
    let claudeModelDesc = ProviderModelDescriptor(
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        reasoningOptionId: "effort",
        reasoningOptions: [
            .init(id: "medium", label: "Medium", isDefault: true),
            .init(id: "high", label: "High"),
        ],
        optionDescriptors: [
            ProviderModelOptionDescriptor(
                id: "effort",
                label: "Reasoning",
                kind: .select,
                options: [
                    .init(id: "medium", label: "Medium", isDefault: true),
                    .init(id: "high", label: "High"),
                ],
                defaultTextValue: "medium"
            ),
            ProviderModelOptionDescriptor(id: "fastMode", label: "Fast Mode", kind: .boolean, defaultBoolValue: false),
            ProviderModelOptionDescriptor(id: "ultracode", label: "Ultracode", kind: .boolean),
        ]
    )
    let richProviders: [ProviderCatalogDescriptor] = [
        .init(instanceId: "codex", driver: "codex", displayName: "Codex 1", enabled: true, models: [codexModelDesc]),
        .init(instanceId: "codex-2", driver: "codex", displayName: "Codex 2", enabled: true, models: [codexModelDesc]),
        .init(instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true, models: [claudeModelDesc]),
    ]

    let codex1Sel = ThreadModelSelectionDescriptor(
        instanceId: "codex", provider: "codex", model: "gpt-6.2-sol",
        options: [
            .init(id: "reasoningEffort", value: .text("high")),
            .init(id: "serviceTier", value: .text("priority")),
        ]
    )
    let codex1Target = ThreadModelSelectionResolver.resolveTarget(selection: codex1Sel, providers: richProviders)!
    precondition(ThreadModelSelectionResolver.defaultEffortLabel(for: codex1Target) == "Medium")
    let codexFast = ThreadModelSelectionResolver.fastControl(for: codex1Target, selection: codex1Sel)!
    precondition(codexFast.optionId == "serviceTier" && codexFast.label == "Fast" && codexFast.isActive)
    precondition(codexFast.activeValue == .text("priority") && codexFast.inactiveValue == .text("default"))
    // Single-choice cyberAccessProgram is hidden from secondary editable options.
    precondition(ThreadModelSelectionResolver.secondaryOptionDescriptors(for: codex1Target).isEmpty)

    // Switching Codex 1 -> Codex 2 preserves both reasoningEffort and serviceTier; switching to Claude drops Codex-only options.
    let carriedToCodex2 = ThreadModelSelectionResolver.compatibleOptions(from: codex1Sel.options, for: codexModelDesc)
    precondition(carriedToCodex2 == codex1Sel.options)
    let carriedToClaude = ThreadModelSelectionResolver.compatibleOptions(from: codex1Sel.options, for: claudeModelDesc)
    precondition(carriedToClaude.isEmpty)

    // Claude surfaces both fastMode toggle and Ultracode boolean option.
    let claudeRichSel = ThreadModelSelectionDescriptor(
        instanceId: "claudeAgent", provider: "claudeAgent", model: "claude-opus-5-5",
        options: [.init(id: "ultracode", value: .bool(true))]
    )
    let claudeRichTarget = ThreadModelSelectionResolver.resolveTarget(selection: claudeRichSel, providers: richProviders)!
    let claudeFast = ThreadModelSelectionResolver.fastControl(for: claudeRichTarget, selection: claudeRichSel)!
    precondition(claudeFast.optionId == "fastMode" && !claudeFast.isActive)
    let claudeSecondary = ThreadModelSelectionResolver.secondaryOptionDescriptors(for: claudeRichTarget)
    precondition(claudeSecondary.map(\.id) == ["ultracode"])
    precondition(ThreadModelSelectionResolver.effectiveBoolValue(for: claudeSecondary[0], in: claudeRichSel))

    // updatingOption replaces in place, appends new options, and removes nil values cleanly.
    let toggledOff = ThreadModelSelectionResolver.updatingOption(id: "serviceTier", value: .text("default"), in: codex1Sel.options)
    precondition(toggledOff == [
        .init(id: "reasoningEffort", value: .text("high")),
        .init(id: "serviceTier", value: .text("default")),
    ])
    let removedEffort = ThreadModelSelectionResolver.updatingOption(id: "reasoningEffort", value: nil, in: toggledOff)
    precondition(removedEffort == [.init(id: "serviceTier", value: .text("default"))])

    // Three service tiers use the option menu, so Ultrafast stays visible and selectable.
    let ultrafastTier = ProviderModelOptionDescriptor(
        id: "serviceTier", label: "Service Tier", kind: .select,
        options: [
            .init(id: "default", label: "Standard", isDefault: true),
            .init(id: "priority", label: "Fast"),
            .init(id: "ultrafast", label: "Ultrafast"),
        ],
        defaultTextValue: "default"
    )
    // Haiku 4.5 advertises only a boolean, so no effort level may be written to it.
    let thinkingOnly = ProviderModelOptionDescriptor(id: "thinking", label: "Thinking", kind: .boolean, defaultBoolValue: true)
    let edgeProviders: [ProviderCatalogDescriptor] = [
        .init(instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, models: [
            ProviderModelDescriptor(slug: "gpt-tiers", name: "Tiers", optionDescriptors: [ultrafastTier]),
        ]),
        .init(instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true, models: [
            ProviderModelDescriptor(slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", optionDescriptors: [thinkingOnly]),
        ]),
    ]
    let tiersSel = ThreadModelSelectionDescriptor(
        instanceId: "codex", provider: "codex", model: "gpt-tiers",
        options: [.init(id: "serviceTier", value: .text("ultrafast"))]
    )
    let tiersTarget = ThreadModelSelectionResolver.resolveTarget(selection: tiersSel, providers: edgeProviders)!
    precondition(ThreadModelSelectionResolver.fastControl(for: tiersTarget, selection: tiersSel) == nil)
    precondition(ThreadModelSelectionResolver.secondaryOptionDescriptors(for: tiersTarget) == [ultrafastTier])
    precondition(ThreadModelSelectionResolver.effectiveTextValue(for: ultrafastTier, in: tiersSel) == "ultrafast")

    let haikuSel = ThreadModelSelectionDescriptor(
        instanceId: "claudeAgent", provider: "claudeAgent", model: "claude-haiku-4-5", options: []
    )
    let haikuTarget = ThreadModelSelectionResolver.resolveTarget(selection: haikuSel, providers: edgeProviders)!
    precondition(!haikuTarget.supportsEffortEditing)
    precondition(ThreadModelSelectionResolver.secondaryOptionDescriptors(for: haikuTarget) == [thinkingOnly])
    precondition(codex1Target.supportsEffortEditing && claudeRichTarget.supportsEffortEditing)

    // A select whose values were all filtered as prompt-injected accepts nothing.
    let allInjected = ProviderModelDescriptor(
        slug: "injected", name: "Injected",
        optionDescriptors: [ProviderModelOptionDescriptor(id: "effort", label: "Effort", kind: .select)]
    )
    precondition(ThreadModelSelectionResolver.compatibleOptions(
        from: [.init(id: "effort", value: .text("ultrathink"))], for: allInjected
    ).isEmpty)
}

private func checkPerVisitPopupsAndTpsReset() {
    let originA = ComposerDraftState.Origin(environment: "env-1", thread: "thread-a")
    let originB = ComposerDraftState.Origin(environment: "env-1", thread: "thread-b")
    let originOtherEnv = ComposerDraftState.Origin(environment: "env-2", thread: "thread-a")

    var draft = ComposerDraftState()
    draft.open(originA, draft: "")
    let visitA1 = draft.visit!
    var popup = ComposerPopupState()
    popup.reset(for: visitA1)
    let startA = popup.updateTriggers(for: "check @App", on: visitA1, hasWorkspaceRoot: true)
    precondition(startA.mentionSearchQuery == "App" && startA.token != nil)
    precondition(popup.applyMentionResults(["App/Main.swift", "App/Store.swift"], for: visitA1, query: "App", token: startA.token!))
    popup.moveSelection(delta: 1, activeCount: 2)
    precondition(popup.selectedIndex == 1)

    // Typing a refined query clears stale results immediately so Return cannot insert a path from "@App".
    let refinedA = popup.updateTriggers(for: "check @Apple", on: visitA1, hasWorkspaceRoot: true)
    precondition(refinedA.mentionSearchQuery == "Apple" && refinedA.token != nil && refinedA.token != startA.token)
    precondition(popup.mentionResults.isEmpty && popup.selectedIndex == 0)
    precondition(!popup.applyMentionResults(["App/Main.swift"], for: visitA1, query: "App", token: startA.token!))
    precondition(popup.mentionResults.isEmpty)
    precondition(popup.applyMentionResults(["Apple/Core.swift"], for: visitA1, query: "Apple", token: refinedA.token!))
    precondition(popup.mentionResults == ["Apple/Core.swift"])

    draft.open(originB, draft: "")
    let visitB1 = draft.visit!
    popup.reset(for: visitB1)
    precondition(popup.mentionQuery == nil && popup.mentionResults.isEmpty && popup.slashQuery == nil && popup.selectedIndex == 0)
    precondition(!popup.applyMentionResults(["App/Stale.swift"], for: visitA1, query: "App", token: startA.token!))

    let mentionB = popup.updateTriggers(for: "@src", on: visitB1, hasWorkspaceRoot: true)
    let slashB = popup.updateTriggers(for: "/pl", on: visitB1, hasWorkspaceRoot: true)
    precondition(slashB.mentionSearchQuery == nil && popup.slashQuery == "pl" && popup.mentionQuery == nil)
    precondition(!popup.applyMentionResults(["src/a.ts"], for: visitB1, query: "src", token: mentionB.token!))

    let mentionB2 = popup.updateTriggers(for: "@lib", on: visitB1, hasWorkspaceRoot: true)
    popup.dismiss()
    precondition(popup.mentionQuery == nil && popup.mentionResults.isEmpty && popup.slashQuery == nil)
    precondition(!popup.applyMentionResults(["lib/x.ts"], for: visitB1, query: "lib", token: mentionB2.token!))

    var tps = RunSpeedTracker()
    let t0 = Date(timeIntervalSince1970: 10_000)
    tps.reset(for: visitA1.id.uuidString)
    tps.observe(threadId: visitA1.id.uuidString, activeRunId: "run-1", latestRunOutputChars: 0, now: t0)
    tps.observe(threadId: visitA1.id.uuidString, activeRunId: "run-1", latestRunOutputChars: 380, now: t0.addingTimeInterval(2.0))
    precondition(tps.liveTps != nil && abs(tps.liveTps! - 50.0) < 0.01)
    draft.open(originOtherEnv, draft: "")
    tps.reset(for: draft.visit!.id.uuidString)
    precondition(tps.liveTps == nil && tps.lastTurnDurationSec == nil)
}

checkRuntimeModes()
checkModelSelectionAndEffort()
checkPerVisitPopupsAndTpsReset()
print("Thread composer selection, runtime mode, popup scoping, and visit TPS tests passed.")
