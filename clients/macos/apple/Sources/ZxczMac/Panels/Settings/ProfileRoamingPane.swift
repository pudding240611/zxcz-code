import AppKit
import SwiftUI

/// Settings → Environment Profile pane managing the active profile (`personal`, `work`, or custom)
/// and its roaming bundle: Personal AGENTS.md, Approved Skills, Non-Secret MCP Templates, and
/// explicit Peer Link pushes.
struct ProfileRoamingPane: View {
    @Environment(ClientStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    private enum StatusTone {
        case success
        case error
    }

    private struct StatusNotice: Equatable {
        let tone: StatusTone
        let text: String
    }

    private struct PendingOverwrite: Equatable {
        let environmentId: String
        let targetRevision: UInt64
    }

    // Bundle & peer link state
    @State private var bundle: FfiProfileRoamingBundle?
    @State private var peerLinks: [FfiPeerLinkSummary] = []
    @State private var isLoadingBundle = false
    @State private var isSavingProfileSwitch = false
    @State private var isBusy = false
    @State private var pushingTargetId: String?
    @State private var unsupportedByServer = false
    @State private var loadError: String?
    @State private var statusNotice: StatusNotice?
    @State private var pendingOverwrite: PendingOverwrite?
    @State private var showClearConfirm = false

    // Active profile switch draft
    @State private var customProfileDraft = ""

    // Personal AGENTS.md draft & preview
    @State private var instructionsDraftKey = ""
    @State private var instructionsDraft = ""
    @State private var hasEditedInstructions = false
    @State private var showExpiredPreview = false
    @State private var clockNowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)

    // Skills UI state
    @State private var expandedSkillSlug: String?
    @State private var showSkillForm = false
    @State private var editingSkillSlug: String?
    @State private var skillSlugDraft = ""
    @State private var skillTitleDraft = ""
    @State private var skillDescriptionDraft = ""
    @State private var skillContentDraft = ""

    // MCP templates UI state
    @State private var showMcpForm = false
    @State private var editingMcpSlug: String?
    @State private var mcpSlugDraft = ""
    @State private var mcpNameDraft = ""
    @State private var mcpUrlDraft = ""
    @State private var mcpDescriptionDraft = ""
    @State private var mcpEnvVarsDraft = ""

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var serverSettings: DecodedServerSettings {
        store.hasLoadedServerSettingsForActiveProfile ? store.decodedServerSettings : .empty
    }

    private var activeProfile: String {
        let configured = serverSettings.nestedString("environmentProfile", key: "profile")?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let configured, !configured.isEmpty {
            return configured
        }
        return ProfileRoamingHelpers.defaultProfileId
    }

    private var linkedEnvironmentsEnabled: Bool {
        serverSettings.bool("linkedEnvironmentsEnabled", fallback: false)
    }

    private var canWrite: Bool {
        store.canEditServerSettings
    }

    private var bundleMatchesActive: Bool {
        guard let bundle else { return false }
        return bundle.profile == activeProfile
    }

    private var bundleKey: String {
        guard let bundle, bundleMatchesActive else { return "" }
        return "\(bundle.profile):\(bundle.revision)"
    }

    private var savedInstructions: String {
        bundleMatchesActive ? (bundle?.personalInstructions ?? "") : ""
    }

    private var currentInstructions: String {
        hasEditedInstructions && instructionsDraftKey == bundleKey
            ? instructionsDraft
            : savedInstructions
    }

    private var instructionsBytes: Int {
        ProfileRoamingHelpers.utf8ByteCount(currentInstructions)
    }

    private var parsedInstructions: ParsedPersonalInstructions {
        ProfileRoamingHelpers.parsePersonalInstructions(currentInstructions, nowUtcMs: clockNowMs)
    }

    private var instructionsDirty: Bool {
        bundleMatchesActive && currentInstructions != savedInstructions
    }

    private var instructionsValid: Bool {
        bundleMatchesActive && ProfileRoamingHelpers.isValidPersonalInstructions(currentInstructions)
    }

    private var skills: [FfiRoamingSkill] {
        bundleMatchesActive ? (bundle?.skills ?? []) : []
    }

    private var mcpTemplates: [FfiRoamingMcpTemplate] {
        bundleMatchesActive ? (bundle?.mcpTemplates ?? []) : []
    }

    private var normalizedCustomProfile: String {
        customProfileDraft.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var customProfileValid: Bool {
        !normalizedCustomProfile.isEmpty && ProfileRoamingHelpers.isValidProfileId(normalizedCustomProfile)
    }

    private var normalizedSkillSlug: String {
        skillSlugDraft.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var skillFormValid: Bool {
        let title = skillTitleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let desc = skillDescriptionDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let content = skillContentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let isUpdatingExisting = skills.contains { $0.slug == normalizedSkillSlug }
        let withinCountLimit = isUpdatingExisting || skills.count < ProfileRoamingHelpers.maxSkills
        return bundleMatchesActive
            && withinCountLimit
            && ProfileRoamingHelpers.isValidEntrySlug(normalizedSkillSlug)
            && !title.isEmpty && title.count <= ProfileRoamingHelpers.maxSkillTitleLength
            && desc.count <= ProfileRoamingHelpers.maxSkillDescriptionLength
            && ProfileRoamingHelpers.isValidSkillContent(content)
    }

    private var normalizedMcpSlug: String {
        mcpSlugDraft.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var mcpUrlTrimmed: String {
        mcpUrlDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var parsedMcpEnvVars: [String]? {
        ProfileRoamingHelpers.parseEnvVarList(mcpEnvVarsDraft)
    }

    private var mcpFormValid: Bool {
        let name = mcpNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let desc = mcpDescriptionDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let isUpdatingExisting = mcpTemplates.contains { $0.slug == normalizedMcpSlug }
        let withinCountLimit = isUpdatingExisting || mcpTemplates.count < ProfileRoamingHelpers.maxMcpTemplates
        return bundleMatchesActive
            && withinCountLimit
            && ProfileRoamingHelpers.isValidEntrySlug(normalizedMcpSlug)
            && !ProfileRoamingHelpers.isReservedMcpSlug(normalizedMcpSlug)
            && !name.isEmpty && name.count <= ProfileRoamingHelpers.maxMcpNameLength
            && desc.count <= ProfileRoamingHelpers.maxMcpDescriptionLength
            && ProfileRoamingHelpers.isValidNonSecretMcpUrl(mcpUrlTrimmed)
            && parsedMcpEnvVars != nil
    }

    private var hasNonEmptyBundle: Bool {
        bundleMatchesActive
            && (!savedInstructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !skills.isEmpty
                || !mcpTemplates.isEmpty)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Environment Profile")
                        .font(.system(size: 16, weight: .semibold))
                    Text("Configure Personal AGENTS.md, approved skills, and non-secret HTTP MCP templates once per profile. Automatically projected to local Codex, Claude, and Antigravity sessions (A+ remote workspaces stay isolated).")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 12)
                Button {
                    refreshAll()
                } label: {
                    Label(isLoadingBundle ? "Refreshing…" : "Refresh", systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(isLoadingBundle || store.activeProfile == nil)
            }

            if store.activeProfile == nil {
                noticeCard(
                    icon: "network.slash",
                    text: "Connect to a paired server to view and edit environment profile settings."
                )
            } else if !store.hasLoadedServerSettingsForActiveProfile {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("Loading settings for \(store.activeProfile?.label ?? "paired server")…")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            } else {
                if let statusNotice {
                    statusBanner(statusNotice)
                }

                activeProfileCard

                if unsupportedByServer {
                    noticeCard(
                        icon: "info.circle",
                        text: "This server version does not expose Profile Roaming RPCs yet. Upgrade the server to configure Personal AGENTS.md, skills, and MCP templates."
                    )
                } else {
                    if let loadError {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.orange)
                            Text(loadError)
                                .font(.caption)
                                .lineLimit(3)
                            Spacer()
                            Button("Retry") { loadRoamingState() }
                                .controlSize(.small)
                                .disabled(isLoadingBundle)
                        }
                        .padding(10)
                        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                    }

                    personalInstructionsCard
                    approvedSkillsCard
                    mcpTemplatesCard

                    if linkedEnvironmentsEnabled && store.canReadServerAccess && !peerLinks.isEmpty {
                        peerLinksPushCard
                    }
                }
            }
        }
        .onAppear {
            clockNowMs = Int64(Date().timeIntervalSince1970 * 1000)
            if store.hasLoadedServerSettingsForActiveProfile, bundle == nil, !isLoadingBundle {
                loadRoamingState()
            }
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            resetStateForSwitch()
            if store.hasLoadedServerSettingsForActiveProfile {
                loadRoamingState()
            }
        }
        .onChange(of: store.hasLoadedServerSettingsForActiveProfile) { _, loaded in
            if loaded {
                loadRoamingState()
            }
        }
        .onChange(of: store.isLiveConnection) { _, live in
            if live, store.hasLoadedServerSettingsForActiveProfile, (bundle == nil || loadError != nil), !isLoadingBundle {
                loadRoamingState()
            }
        }
        .onChange(of: store.canReadServerAccess) { _, canRead in
            if canRead && linkedEnvironmentsEnabled {
                loadPeerLinksIfEligible()
            } else if !canRead {
                peerLinks = []
            }
        }
        .onChange(of: activeProfile) { _, _ in
            resetDraftsForProfileChange()
            if store.hasLoadedServerSettingsForActiveProfile {
                loadRoamingState()
            }
        }
        .onChange(of: linkedEnvironmentsEnabled) { _, enabled in
            if enabled {
                loadPeerLinksIfEligible()
            } else {
                peerLinks = []
            }
        }
        .alert("Clear Profile Roaming Bundle?", isPresented: $showClearConfirm) {
            Button("Cancel", role: .cancel) {}
            Button("Clear Bundle", role: .destructive) {
                clearBundle()
            }
        } message: {
            Text("Clear Personal AGENTS.md, all approved skills, and all MCP templates for profile \"\(activeProfile)\"? Memories in other profiles are unaffected.")
        }
    }

    // MARK: - Card 1: Active Profile

    private var activeProfileCard: some View {
        card {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("Active Profile")
                            .font(.system(size: 13, weight: .semibold))
                        pill(activeProfile, monospaced: true, tint: theme.accent)
                        if let bundle, bundleMatchesActive {
                            pill("Rev \(bundle.revision)", monospaced: true)
                            if let source = bundle.source {
                                pill("Synced from \(source.label)")
                            }
                        }
                        if isLoadingBundle || isSavingProfileSwitch {
                            ProgressView().controlSize(.mini)
                        }
                    }
                    Text("Memory storage, search, private recall, and roaming config stay isolated to this profile.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    ForEach(ProfileRoamingHelpers.presetProfiles, id: \.id) { preset in
                        let selected = activeProfile == preset.id
                        if selected {
                            Button(preset.label) {}
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(true)
                        } else {
                            Button(preset.label) {
                                switchProfile(to: preset.id)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(!canWrite || isSavingProfileSwitch || isBusy)
                        }
                    }
                }
            }

            Divider().opacity(0.5)

            HStack(spacing: 8) {
                TextField("Custom profile slug (e.g. client-a)", text: $customProfileDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12, design: .monospaced))
                    .frame(maxWidth: 260)
                    .disabled(!canWrite || isSavingProfileSwitch || isBusy)
                    .onSubmit {
                        if customProfileValid && canWrite && !isSavingProfileSwitch && !isBusy {
                            switchProfile(to: normalizedCustomProfile)
                        }
                    }

                Button("Switch Profile") {
                    switchProfile(to: normalizedCustomProfile)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!canWrite || isSavingProfileSwitch || isBusy || !customProfileValid || normalizedCustomProfile == activeProfile)

                Spacer()

                if canWrite && hasNonEmptyBundle && !unsupportedByServer {
                    Button("Clear Bundle…", role: .destructive) {
                        showClearConfirm = true
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isBusy)
                }
            }

            if !normalizedCustomProfile.isEmpty && !customProfileValid {
                Text("Profile slug must be lowercase letters, digits, '-' or '_' (1–32 chars, starting with a letter or digit).")
                    .font(.system(size: 11))
                    .foregroundStyle(.orange)
            }
        }
    }

    // MARK: - Card 2: Personal AGENTS.md

    private var personalInstructionsCard: some View {
        card {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Personal AGENTS.md")
                        .font(.system(size: 13, weight: .semibold))
                    Text("Always applied locally to Codex, Claude, and Antigravity. Keep personal preferences here (never credentials). Prefix temporary lines with [until:YYYY-MM-DD] to auto-expire after that UTC date.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    if parsedInstructions.expiredCount > 0 {
                        pill(
                            "\(parsedInstructions.expiredCount) expired skipped",
                            tint: .orange
                        )
                    }
                    Text("\(instructionsBytes) / \(ProfileRoamingHelpers.maxPersonalInstructionsBytes) B")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(
                            instructionsBytes > ProfileRoamingHelpers.maxPersonalInstructionsBytes
                                ? Color.red
                                : Color.secondary
                        )
                }
            }

            ZStack(alignment: .topLeading) {
                TextEditor(text: Binding(
                    get: { currentInstructions },
                    set: { newValue in
                        instructionsDraftKey = bundleKey
                        instructionsDraft = newValue
                        hasEditedInstructions = true
                    }
                ))
                .font(.system(size: 12, design: .monospaced))
                .scrollContentBackground(.hidden)
                .padding(6)
                .frame(minHeight: 118, maxHeight: 200)
                .disabled(!canWrite || isBusy || !bundleMatchesActive)

                if currentInstructions.isEmpty {
                    Text("- Prefer concise replies.\n- [until:2026-12-31] Use Codex fast mode when delegating reviews.")
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 10)
                        .allowsHitTesting(false)
                }
            }
            .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(
                        instructionsBytes > ProfileRoamingHelpers.maxPersonalInstructionsBytes
                            ? Color.red.opacity(0.7)
                            : theme.borderSubtle,
                        lineWidth: 0.8
                    )
            )

            if showExpiredPreview && !parsedInstructions.lines.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("LINE-BY-LINE UTC EXPIRY PREVIEW")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.tertiary)
                    ForEach(parsedInstructions.lines, id: \.lineNumber) { item in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("\(item.lineNumber)")
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundStyle(.tertiary)
                                .frame(width: 22, alignment: .trailing)
                            Text(item.line.isEmpty ? " " : item.line)
                                .font(.system(size: 11.5, design: .monospaced))
                                .strikethrough(item.expired, color: .orange)
                                .foregroundStyle(item.expired ? .secondary : .primary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if let expiresOn = item.expiresOn {
                                pill(
                                    item.expired ? "Expired \(expiresOn)" : "Until \(expiresOn)",
                                    monospaced: true,
                                    tint: item.expired ? .orange : theme.doneGreen
                                )
                            }
                        }
                    }
                }
                .padding(10)
                .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(theme.borderSubtle, lineWidth: 0.6)
                )
            }

            HStack(spacing: 8) {
                if canWrite {
                    Button {
                        savePersonalInstructions()
                    } label: {
                        if isBusy {
                            ProgressView().controlSize(.mini)
                        } else {
                            Text("Save Instructions")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(!instructionsValid || !instructionsDirty || isBusy)

                    if instructionsDirty {
                        Button("Reset") {
                            hasEditedInstructions = false
                            instructionsDraft = ""
                            instructionsDraftKey = ""
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy)
                    }

                    if parsedInstructions.expiredCount > 0 {
                        Button("Remove Expired Lines") {
                            clockNowMs = Int64(Date().timeIntervalSince1970 * 1000)
                            let cleaned = ProfileRoamingHelpers.parsePersonalInstructions(
                                currentInstructions,
                                nowUtcMs: clockNowMs
                            ).activeText
                            instructionsDraftKey = bundleKey
                            instructionsDraft = cleaned
                            hasEditedInstructions = true
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy)
                    }
                }

                Spacer()

                if parsedInstructions.lines.contains(where: { $0.expiresOn != nil }) {
                    Button(showExpiredPreview ? "Hide Expiry Preview" : "Preview Expiry") {
                        clockNowMs = Int64(Date().timeIntervalSince1970 * 1000)
                        showExpiredPreview.toggle()
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.accent)
                }
            }
        }
    }

    // MARK: - Card 3: Approved Skills

    private var approvedSkillsCard: some View {
        card {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Approved Skills (\(skills.count) / \(ProfileRoamingHelpers.maxSkills))")
                        .font(.system(size: 13, weight: .semibold))
                    Text("Staged atomically and projected into local provider skill directories without overriding project-level skills.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if canWrite {
                    Button {
                        if showSkillForm && editingSkillSlug == nil {
                            showSkillForm = false
                        } else {
                            startAddingSkill()
                        }
                    } label: {
                        Label(showSkillForm && editingSkillSlug == nil ? "Close" : "Add Skill", systemImage: showSkillForm && editingSkillSlug == nil ? "xmark" : "plus")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isBusy || !bundleMatchesActive || (skills.count >= ProfileRoamingHelpers.maxSkills && !showSkillForm))
                }
            }

            if skills.isEmpty && !showSkillForm {
                Text("No approved roaming skills configured for profile \"\(activeProfile)\".")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .padding(.vertical, 2)
            } else {
                ForEach(Array(skills.enumerated()), id: \.element.slug) { idx, skill in
                    if idx > 0 { Divider().opacity(0.5) }
                    skillRow(skill)
                }
            }

            if showSkillForm && canWrite {
                Divider().opacity(0.5)
                skillEditorForm
            }
        }
    }

    private func skillRow(_ skill: FfiRoamingSkill) -> some View {
        let expanded = expandedSkillSlug == skill.slug
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "wand.and.stars")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.accent)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(skill.title)
                            .font(.system(size: 12.5, weight: .semibold))
                        pill(skill.slug, monospaced: true)
                    }
                    if !skill.description.isEmpty {
                        Text(skill.description)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                }

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                    Button(expanded ? "Hide" : "Inspect") {
                        expandedSkillSlug = expanded ? nil : skill.slug
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11.5))

                    Button {
                        copyToPasteboard(
                            skill.content,
                            confirmation: "Copied skill \"\(skill.slug)\" instructions."
                        )
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 11))
                    }
                    .buttonStyle(.borderless)
                    .help("Copy skill Markdown")

                    if canWrite {
                        Button {
                            startEditingSkill(skill)
                        } label: {
                            Image(systemName: "pencil")
                                .font(.system(size: 11))
                        }
                        .buttonStyle(.borderless)
                        .disabled(isBusy)
                        .help("Edit skill")

                        Button(role: .destructive) {
                            removeSkill(slug: skill.slug)
                        } label: {
                            Image(systemName: "trash")
                                .font(.system(size: 11))
                                .foregroundStyle(.red.opacity(0.85))
                        }
                        .buttonStyle(.borderless)
                        .disabled(isBusy)
                        .help("Remove skill")
                    }
                }
            }

            if expanded {
                ScrollView {
                    Text(skill.content)
                        .font(.system(size: 11.5, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 160)
                .padding(8)
                .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(theme.borderSubtle, lineWidth: 0.6)
                )
            }
        }
        .padding(.vertical, 2)
    }

    private var skillEditorForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(editingSkillSlug == nil ? "New Approved Skill" : "Edit Skill \"\(editingSkillSlug ?? "")\"")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)

            HStack(spacing: 8) {
                TextField("Skill slug (e.g. release-check)", text: $skillSlugDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12, design: .monospaced))
                    .disabled(isBusy || editingSkillSlug != nil)

                TextField("Skill title", text: $skillTitleDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12))
                    .disabled(isBusy)
            }

            TextField("Short description (optional)", text: $skillDescriptionDraft)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 12))
                .disabled(isBusy)

            ZStack(alignment: .topLeading) {
                TextEditor(text: $skillContentDraft)
                    .font(.system(size: 12, design: .monospaced))
                    .scrollContentBackground(.hidden)
                    .padding(6)
                    .frame(minHeight: 90, maxHeight: 170)
                    .disabled(isBusy)

                if skillContentDraft.isEmpty {
                    Text("Approved Markdown instructions…")
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 10)
                        .allowsHitTesting(false)
                }
            }
            .background(theme.bgApp, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(theme.borderSubtle, lineWidth: 0.8)
            )

            if !normalizedSkillSlug.isEmpty && !ProfileRoamingHelpers.isValidEntrySlug(normalizedSkillSlug) {
                Text("Slug must be lowercase letters, digits, '-' or '_' (1–64 chars).")
                    .font(.system(size: 11))
                    .foregroundStyle(.orange)
            }
            if ProfileRoamingHelpers.utf8ByteCount(skillContentDraft) > ProfileRoamingHelpers.maxSkillContentBytes {
                Text("Skill Markdown content exceeds the 64 KB limit.")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
            }

            HStack {
                Text("\(ProfileRoamingHelpers.utf8ByteCount(skillContentDraft)) / \(ProfileRoamingHelpers.maxSkillContentBytes) B")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(.tertiary)
                Spacer()
                Button("Cancel") {
                    resetSkillForm()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isBusy)

                Button(editingSkillSlug == nil ? "Save Skill" : "Update Skill") {
                    saveSkillFromForm()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(isBusy || !skillFormValid)
            }
        }
        .padding(10)
        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    // MARK: - Card 4: MCP Endpoint Templates

    private var mcpTemplatesCard: some View {
        card {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("MCP Endpoint Templates (\(mcpTemplates.count) / \(ProfileRoamingHelpers.maxMcpTemplates))")
                        .font(.system(size: 13, weight: .semibold))
                    Text("Non-secret HTTP/HTTPS MCP endpoints projected automatically to local Codex, Claude, and Antigravity sessions when required host env vars are present.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if canWrite {
                    Button {
                        if showMcpForm && editingMcpSlug == nil {
                            showMcpForm = false
                        } else {
                            startAddingMcpTemplate()
                        }
                    } label: {
                        Label(showMcpForm && editingMcpSlug == nil ? "Close" : "Add Template", systemImage: showMcpForm && editingMcpSlug == nil ? "xmark" : "plus")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isBusy || !bundleMatchesActive || (mcpTemplates.count >= ProfileRoamingHelpers.maxMcpTemplates && !showMcpForm))
                }
            }

            if mcpTemplates.isEmpty && !showMcpForm {
                Text("No MCP endpoint templates configured for profile \"\(activeProfile)\".")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .padding(.vertical, 2)
            } else {
                ForEach(Array(mcpTemplates.enumerated()), id: \.element.slug) { idx, template in
                    if idx > 0 { Divider().opacity(0.5) }
                    mcpTemplateRow(template)
                }
            }

            if showMcpForm && canWrite {
                Divider().opacity(0.5)
                mcpEditorForm
            }
        }
    }

    private func mcpTemplateRow(_ template: FfiRoamingMcpTemplate) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "puzzlepiece.extension")
                .font(.system(size: 12))
                .foregroundStyle(theme.accent)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(template.name)
                        .font(.system(size: 12.5, weight: .semibold))
                    pill(template.slug, monospaced: true)
                    pill(template.transport.uppercased(), monospaced: true)
                }
                Text(template.url)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                if !template.description.isEmpty {
                    Text(template.description)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                }
                if !template.requiredEnvVars.isEmpty {
                    HStack(spacing: 4) {
                        Text("Required env vars:")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                        ForEach(template.requiredEnvVars, id: \.self) { envName in
                            pill(envName, monospaced: true)
                        }
                    }
                }
            }

            Spacer(minLength: 8)

            HStack(spacing: 6) {
                Button("Copy Config") {
                    let snippet = ProfileRoamingHelpers.mcpTemplateConfigSnippet(
                        slug: template.slug,
                        transport: template.transport,
                        url: template.url
                    )
                    copyToPasteboard(
                        snippet,
                        confirmation: "Copied MCP config snippet for \"\(template.slug)\"."
                    )
                }
                .buttonStyle(.borderless)
                .font(.system(size: 11.5))

                if canWrite {
                    Button {
                        startEditingMcpTemplate(template)
                    } label: {
                        Image(systemName: "pencil")
                            .font(.system(size: 11))
                    }
                    .buttonStyle(.borderless)
                    .disabled(isBusy)
                    .help("Edit MCP template")

                    Button(role: .destructive) {
                        removeMcpTemplate(slug: template.slug)
                    } label: {
                        Image(systemName: "trash")
                            .font(.system(size: 11))
                            .foregroundStyle(.red.opacity(0.85))
                    }
                    .buttonStyle(.borderless)
                    .disabled(isBusy)
                    .help("Remove MCP template")
                }
            }
        }
        .padding(.vertical, 2)
    }

    private var mcpEditorForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(editingMcpSlug == nil ? "New MCP Endpoint Template" : "Edit MCP Template \"\(editingMcpSlug ?? "")\"")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)

            HStack(spacing: 8) {
                TextField("Template slug (e.g. docs-mcp)", text: $mcpSlugDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12, design: .monospaced))
                    .disabled(isBusy || editingMcpSlug != nil)

                TextField("Template name", text: $mcpNameDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12))
                    .disabled(isBusy)
            }

            TextField("https://mcp.example.com/sse (avoid embedded secrets)", text: $mcpUrlDraft)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 12, design: .monospaced))
                .disabled(isBusy)

            HStack(spacing: 8) {
                TextField("Short description (optional)", text: $mcpDescriptionDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12))
                    .disabled(isBusy)

                TextField("Required env vars (e.g. DOCS_TOKEN)", text: $mcpEnvVarsDraft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12, design: .monospaced))
                    .disabled(isBusy)
            }

            if !normalizedMcpSlug.isEmpty && !ProfileRoamingHelpers.isValidEntrySlug(normalizedMcpSlug) {
                Text("Slug must be lowercase letters, digits, '-' or '_' (1–64 chars).")
                    .font(.system(size: 11))
                    .foregroundStyle(.orange)
            } else if !normalizedMcpSlug.isEmpty && ProfileRoamingHelpers.isReservedMcpSlug(normalizedMcpSlug) {
                Text("Slug \"\(normalizedMcpSlug)\" is reserved for built-in workspace MCP servers.")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
            }

            if !mcpUrlTrimmed.isEmpty && !ProfileRoamingHelpers.isValidNonSecretMcpUrl(mcpUrlTrimmed) {
                Text("Use an https:// or loopback http:// endpoint URL without credentials, query strings, fragments, dot segments, or embedded secrets.")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
            }

            if parsedMcpEnvVars == nil {
                Text("Environment variable names must be UPPER_SNAKE_CASE (up to \(ProfileRoamingHelpers.maxRequiredEnvVars)).")
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Cancel") {
                    resetMcpForm()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isBusy)

                Button(editingMcpSlug == nil ? "Save Template" : "Update Template") {
                    saveMcpFromForm()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(isBusy || !mcpFormValid)
            }
        }
        .padding(10)
        .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    // MARK: - Card 5: Push to Linked Environments

    private var peerLinksPushCard: some View {
        card {
            VStack(alignment: .leading, spacing: 2) {
                Text("Push Active Profile to Linked Environments")
                    .font(.system(size: 13, weight: .semibold))
                Text("Explicitly push profile \"\(activeProfile)\" to a full-access peer environment.")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
            }

            ForEach(Array(peerLinks.enumerated()), id: \.element.environmentId) { idx, peer in
                if idx > 0 { Divider().opacity(0.5) }
                let eligible = bundleMatchesActive && peer.access == "full-access" && canWrite
                let isPushing = pushingTargetId == peer.environmentId

                HStack(spacing: 10) {
                    Circle()
                        .fill(peer.status == "reachable" ? theme.doneGreen : Color.orange)
                        .frame(width: 7, height: 7)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(peer.label)
                                .font(.system(size: 12.5, weight: .medium))
                            pill(peer.access, monospaced: true)
                            if peer.access != "full-access" {
                                Text("Requires full-access link")
                                    .font(.system(size: 11))
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        if let err = peer.lastError, !err.isEmpty {
                            Text(err)
                                .font(.system(size: 10.5))
                                .foregroundStyle(.orange)
                                .lineLimit(1)
                        }
                    }

                    Spacer()

                    if let pending = pendingOverwrite, pending.environmentId == peer.environmentId {
                        Button(role: .destructive) {
                            pushBundle(
                                to: peer,
                                overwriteTargetRevision: pending.targetRevision
                            )
                        } label: {
                            Text(isPushing ? "Pushing…" : "Replace Remote Edits")
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(!eligible || pushingTargetId != nil)

                        Button("Cancel") {
                            pendingOverwrite = nil
                            statusNotice = nil
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(pushingTargetId != nil)
                    } else {
                        Button {
                            pushBundle(to: peer, overwriteTargetRevision: nil)
                        } label: {
                            Text(isPushing ? "Pushing…" : "Push Bundle")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(!eligible || pushingTargetId != nil)
                    }
                }
                .padding(.vertical, 2)
            }
        }
    }

    // MARK: - Actions

    private func refreshAll() {
        clockNowMs = Int64(Date().timeIntervalSince1970 * 1000)
        store.loadServerSettings()
        loadRoamingState()
    }

    private func resetStateForSwitch() {
        bundle = nil
        peerLinks = []
        isLoadingBundle = false
        isSavingProfileSwitch = false
        isBusy = false
        pushingTargetId = nil
        unsupportedByServer = false
        loadError = nil
        statusNotice = nil
        pendingOverwrite = nil
        resetDraftsForProfileChange()
    }

    private func resetDraftsForProfileChange() {
        hasEditedInstructions = false
        instructionsDraft = ""
        instructionsDraftKey = ""
        expandedSkillSlug = nil
        pendingOverwrite = nil
        resetSkillForm()
        resetMcpForm()
    }

    private func loadRoamingState() {
        guard let targetEnv = store.activeProfile?.environmentId,
              store.isLiveConnection else { return }
        let gen = store.connectionGeneration
        let targetProfile = activeProfile
        isLoadingBundle = true
        loadError = nil
        unsupportedByServer = false
        clockNowMs = Int64(Date().timeIntervalSince1970 * 1000)

        Task {
            defer {
                if store.connectionGeneration == gen,
                   store.activeProfile?.environmentId == targetEnv {
                    isLoadingBundle = false
                }
            }
            do {
                let loaded = try await store.fetchProfileRoaming(
                    profile: targetProfile,
                    environmentId: targetEnv,
                    on: gen
                )
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                bundle = loaded
                if loaded.profile == targetProfile {
                    loadError = nil
                }
            } catch is CancellationError {
                return
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                let msg = ClientStore.friendlyError(error)
                if ProfileRoamingHelpers.isUnsupportedProfileRoamingError(msg) {
                    unsupportedByServer = true
                    loadError = nil
                } else {
                    loadError = msg
                }
            }
        }

        loadPeerLinksIfEligible()
    }

    private func loadPeerLinksIfEligible() {
        guard linkedEnvironmentsEnabled,
              store.canReadServerAccess,
              let targetEnv = store.activeProfile?.environmentId,
              store.isLiveConnection else {
            peerLinks = []
            return
        }
        let gen = store.connectionGeneration
        Task {
            do {
                let links = try await store.fetchPeerLinks(environmentId: targetEnv, on: gen)
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                peerLinks = links
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                peerLinks = []
            }
        }
    }

    private func switchProfile(to profile: String) {
        guard canWrite, !isSavingProfileSwitch, !isBusy,
              ProfileRoamingHelpers.isValidProfileId(profile) else { return }
        isSavingProfileSwitch = true
        statusNotice = nil
        let targetEnv = store.activeProfile?.environmentId
        let gen = store.connectionGeneration

        let task = store.updateServerSettings(patch: [
            "environmentProfile": ["profile": profile],
        ])
        Task {
            await task?.value
            guard store.connectionGeneration == gen,
                  store.activeProfile?.environmentId == targetEnv else { return }
            isSavingProfileSwitch = false
            if let err = store.serverSettingsError {
                statusNotice = StatusNotice(tone: .error, text: err)
            } else {
                customProfileDraft = ""
                statusNotice = StatusNotice(
                    tone: .success,
                    text: "Switched active environment profile to \"\(profile)\"."
                )
                loadRoamingState()
            }
        }
    }

    private func persistBundle(
        nextSkills: [FfiRoamingSkill],
        nextMcpTemplates: [FfiRoamingMcpTemplate],
        nextPersonalInstructions: String,
        successText: String,
        onSuccess: @escaping () -> Void = {}
    ) {
        guard canWrite, !isBusy, let currentBundle = bundle, bundleMatchesActive,
              let targetEnv = store.activeProfile?.environmentId else { return }
        let gen = store.connectionGeneration
        isBusy = true
        statusNotice = nil

        Task {
            defer {
                if store.connectionGeneration == gen,
                   store.activeProfile?.environmentId == targetEnv {
                    isBusy = false
                }
            }
            do {
                let updated = try await store.saveProfileRoaming(
                    profile: currentBundle.profile,
                    expectedRevision: currentBundle.revision,
                    personalInstructions: nextPersonalInstructions,
                    skills: nextSkills,
                    mcpTemplates: nextMcpTemplates,
                    environmentId: targetEnv,
                    on: gen
                )
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                bundle = updated
                pendingOverwrite = nil
                statusNotice = StatusNotice(tone: .success, text: successText)
                onSuccess()
            } catch is CancellationError {
                return
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                let msg = ClientStore.friendlyError(error)
                statusNotice = StatusNotice(tone: .error, text: msg)
                if msg.lowercased().contains("revision") || msg.lowercased().contains("active profile changed") {
                    loadRoamingState()
                }
            }
        }
    }

    private func savePersonalInstructions() {
        guard instructionsValid, instructionsDirty, let currentBundle = bundle, bundleMatchesActive else { return }
        let textToSave = currentInstructions
        persistBundle(
            nextSkills: skills,
            nextMcpTemplates: mcpTemplates,
            nextPersonalInstructions: textToSave,
            successText: "Saved personal AGENTS.md instructions to profile \"\(currentBundle.profile)\"."
        ) {
            hasEditedInstructions = false
            instructionsDraft = ""
            instructionsDraftKey = ""
        }
    }

    private func startAddingSkill() {
        editingSkillSlug = nil
        skillSlugDraft = ""
        skillTitleDraft = ""
        skillDescriptionDraft = ""
        skillContentDraft = ""
        showSkillForm = true
    }

    private func startEditingSkill(_ skill: FfiRoamingSkill) {
        editingSkillSlug = skill.slug
        skillSlugDraft = skill.slug
        skillTitleDraft = skill.title
        skillDescriptionDraft = skill.description
        skillContentDraft = skill.content
        showSkillForm = true
    }

    private func resetSkillForm() {
        editingSkillSlug = nil
        skillSlugDraft = ""
        skillTitleDraft = ""
        skillDescriptionDraft = ""
        skillContentDraft = ""
        showSkillForm = false
    }

    private func saveSkillFromForm() {
        guard skillFormValid, let currentBundle = bundle, bundleMatchesActive else { return }
        let slug = normalizedSkillSlug
        let entry = FfiRoamingSkill(
            slug: slug,
            title: skillTitleDraft.trimmingCharacters(in: .whitespacesAndNewlines),
            description: skillDescriptionDraft.trimmingCharacters(in: .whitespacesAndNewlines),
            content: skillContentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        var nextSkills = skills.filter { $0.slug != slug }
        nextSkills.append(entry)
        persistBundle(
            nextSkills: nextSkills,
            nextMcpTemplates: mcpTemplates,
            nextPersonalInstructions: savedInstructions,
            successText: "Saved approved skill \"\(slug)\" to profile \"\(currentBundle.profile)\"."
        ) {
            resetSkillForm()
        }
    }

    private func removeSkill(slug: String) {
        let nextSkills = skills.filter { $0.slug != slug }
        persistBundle(
            nextSkills: nextSkills,
            nextMcpTemplates: mcpTemplates,
            nextPersonalInstructions: savedInstructions,
            successText: "Removed skill \"\(slug)\"."
        ) {
            if expandedSkillSlug == slug {
                expandedSkillSlug = nil
            }
            if editingSkillSlug == slug {
                resetSkillForm()
            }
        }
    }

    private func startAddingMcpTemplate() {
        editingMcpSlug = nil
        mcpSlugDraft = ""
        mcpNameDraft = ""
        mcpUrlDraft = ""
        mcpDescriptionDraft = ""
        mcpEnvVarsDraft = ""
        showMcpForm = true
    }

    private func startEditingMcpTemplate(_ template: FfiRoamingMcpTemplate) {
        editingMcpSlug = template.slug
        mcpSlugDraft = template.slug
        mcpNameDraft = template.name
        mcpUrlDraft = template.url
        mcpDescriptionDraft = template.description
        mcpEnvVarsDraft = template.requiredEnvVars.joined(separator: ", ")
        showMcpForm = true
    }

    private func resetMcpForm() {
        editingMcpSlug = nil
        mcpSlugDraft = ""
        mcpNameDraft = ""
        mcpUrlDraft = ""
        mcpDescriptionDraft = ""
        mcpEnvVarsDraft = ""
        showMcpForm = false
    }

    private func saveMcpFromForm() {
        guard mcpFormValid, let envVars = parsedMcpEnvVars, let currentBundle = bundle, bundleMatchesActive else { return }
        let slug = normalizedMcpSlug
        let entry = FfiRoamingMcpTemplate(
            slug: slug,
            name: mcpNameDraft.trimmingCharacters(in: .whitespacesAndNewlines),
            description: mcpDescriptionDraft.trimmingCharacters(in: .whitespacesAndNewlines),
            transport: "http",
            url: mcpUrlTrimmed,
            requiredEnvVars: envVars
        )
        var nextTemplates = mcpTemplates.filter { $0.slug != slug }
        nextTemplates.append(entry)
        persistBundle(
            nextSkills: skills,
            nextMcpTemplates: nextTemplates,
            nextPersonalInstructions: savedInstructions,
            successText: "Saved MCP template \"\(slug)\" to profile \"\(currentBundle.profile)\"."
        ) {
            resetMcpForm()
        }
    }

    private func removeMcpTemplate(slug: String) {
        let nextTemplates = mcpTemplates.filter { $0.slug != slug }
        persistBundle(
            nextSkills: skills,
            nextMcpTemplates: nextTemplates,
            nextPersonalInstructions: savedInstructions,
            successText: "Removed MCP template \"\(slug)\"."
        ) {
            if editingMcpSlug == slug {
                resetMcpForm()
            }
        }
    }

    private func clearBundle() {
        guard canWrite, !isBusy, let currentBundle = bundle, bundleMatchesActive,
              let targetEnv = store.activeProfile?.environmentId else { return }
        let gen = store.connectionGeneration
        isBusy = true
        statusNotice = nil

        Task {
            defer {
                if store.connectionGeneration == gen,
                   store.activeProfile?.environmentId == targetEnv {
                    isBusy = false
                }
            }
            do {
                let cleared = try await store.clearProfileRoaming(
                    profile: currentBundle.profile,
                    expectedRevision: currentBundle.revision,
                    environmentId: targetEnv,
                    on: gen
                )
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                bundle = cleared
                hasEditedInstructions = false
                instructionsDraft = ""
                instructionsDraftKey = ""
                expandedSkillSlug = nil
                pendingOverwrite = nil
                resetSkillForm()
                resetMcpForm()
                statusNotice = StatusNotice(
                    tone: .success,
                    text: "Cleared roaming bundle for profile \"\(currentBundle.profile)\"."
                )
            } catch is CancellationError {
                return
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                statusNotice = StatusNotice(tone: .error, text: ClientStore.friendlyError(error))
                loadRoamingState()
            }
        }
    }

    private func pushBundle(to peer: FfiPeerLinkSummary, overwriteTargetRevision: UInt64?) {
        guard canWrite, pushingTargetId == nil, let currentBundle = bundle, bundleMatchesActive,
              let targetEnv = store.activeProfile?.environmentId else { return }
        let gen = store.connectionGeneration
        pushingTargetId = peer.environmentId
        statusNotice = nil

        Task {
            defer {
                if store.connectionGeneration == gen,
                   store.activeProfile?.environmentId == targetEnv {
                    pushingTargetId = nil
                }
            }
            do {
                let outcome = try await store.pushProfileRoaming(
                    profile: currentBundle.profile,
                    expectedRevision: currentBundle.revision,
                    targetEnvironmentId: peer.environmentId,
                    expectedTargetRevision: overwriteTargetRevision,
                    forceOverwrite: overwriteTargetRevision != nil ? true : nil,
                    environmentId: targetEnv,
                    on: gen
                )
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                if outcome.ok {
                    pendingOverwrite = nil
                    statusNotice = StatusNotice(
                        tone: .success,
                        text: "Pushed profile \"\(outcome.profile)\" (rev \(outcome.revision)) to \(peer.label)."
                    )
                } else {
                    if outcome.reason == "target_has_local_edits", let targetRev = outcome.targetRevision {
                        pendingOverwrite = PendingOverwrite(
                            environmentId: peer.environmentId,
                            targetRevision: targetRev
                        )
                    } else {
                        pendingOverwrite = nil
                    }
                    if outcome.reason == "stale_revision" || outcome.reason == "profile_mismatch" {
                        loadRoamingState()
                    }
                    statusNotice = StatusNotice(
                        tone: .error,
                        text: ProfileRoamingHelpers.formatPushFailure(
                            reason: outcome.reason,
                            targetRevision: outcome.targetRevision,
                            message: outcome.message,
                            peerLabel: peer.label
                        )
                    )
                }
            } catch is CancellationError {
                return
            } catch {
                guard store.connectionGeneration == gen,
                      store.activeProfile?.environmentId == targetEnv else { return }
                pendingOverwrite = nil
                statusNotice = StatusNotice(
                    tone: .error,
                    text: "Could not push roaming bundle to \(peer.label): \(ClientStore.friendlyError(error))"
                )
            }
        }
    }

    private func copyToPasteboard(_ text: String, confirmation: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        statusNotice = StatusNotice(tone: .success, text: confirmation)
    }

    // MARK: - Styling Helpers

    private func card<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            content()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
        )
    }

    private func noticeCard(icon: String, text: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .foregroundStyle(.secondary)
            Text(text)
                .font(.callout)
                .foregroundStyle(.secondary)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
        )
    }

    private func statusBanner(_ notice: StatusNotice) -> some View {
        let color: Color = notice.tone == .error ? .orange : theme.doneGreen
        return HStack(spacing: 8) {
            Image(systemName: notice.tone == .error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(color)
            Text(notice.text)
                .font(.caption)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button {
                statusNotice = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(10)
        .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(color.opacity(0.3), lineWidth: 0.7)
        )
    }

    private func pill(_ text: String, monospaced: Bool = false, tint: Color? = nil) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .medium, design: monospaced ? .monospaced : .default))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                (tint ?? Color.secondary).opacity(tint == nil ? 0.12 : 0.15),
                in: Capsule()
            )
            .foregroundStyle(tint ?? .secondary)
    }
}
