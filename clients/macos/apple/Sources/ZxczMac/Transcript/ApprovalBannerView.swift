import AppKit
import SwiftUI

private struct UncheckedMonitorToken: @unchecked Sendable {
    let value: Any
}

private struct ApprovalHostWindowAnchor: NSViewRepresentable {
    let onWindowChange: (NSWindow?, NSView?) -> Void

    func makeNSView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.onWindowChange = onWindowChange
        return view
    }

    func updateNSView(_ nsView: AnchorView, context: Context) {
        nsView.onWindowChange = onWindowChange
        onWindowChange(nsView.window, nsView)
    }

    final class AnchorView: NSView {
        var onWindowChange: ((NSWindow?, NSView?) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindowChange?(window, self)
        }
    }
}

@MainActor
private final class PromptKeyMonitorBox {
    nonisolated(unsafe) private var keyMonitor: Any?
    nonisolated(unsafe) private var mouseMonitor: Any?
    weak var hostWindow: NSWindow?
    weak var hostView: NSView?
    var cardId: String = ""
    var focusState = PromptCardFocusState()
    var onDefocus: (() -> Void)?
    var handler: ((PromptKeyInput) -> Bool)?

    var isCardFocused: Bool {
        get { focusState.isFocused(cardId) }
        set {
            if newValue {
                focusState.focus(cardId: cardId)
            } else {
                focusState.clearFocus(cardId: cardId)
            }
        }
    }

    func installIfNeeded() {
        if keyMonitor == nil {
            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                // AppKit invokes local monitors synchronously on the main thread; extract
                // window/focus/key metadata into Sendable scalars before entering @MainActor.
                let keyCode = event.keyCode
                let hasModifiers = !event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty
                let chars = event.charactersIgnoringModifiers
                let eventWindowId = event.window.map(ObjectIdentifier.init)
                let consumed = MainActor.assumeIsolated {
                    guard let self else { return false }
                    let resolvedHost = self.hostWindow ?? self.hostView?.window
                    let isVisibleInHierarchy = self.hostView.map {
                        !$0.isHiddenOrHasHiddenAncestor && !$0.visibleRect.isEmpty
                    } ?? (resolvedHost != nil)
                    let hostMatchesEvent: Bool = {
                        guard let resolvedHost, let eventWindowId else { return false }
                        return ObjectIdentifier(resolvedHost) == eventWindowId && resolvedHost.isKeyWindow
                    }()
                    let hasModalOrPopoverOverlay: Bool = {
                        guard let resolvedHost else { return true }
                        if resolvedHost.attachedSheet != nil { return true }
                        // Popovers and auxiliary floating panels attach as visible child windows of the host window.
                        if let children = resolvedHost.childWindows,
                           children.contains(where: { $0.isVisible && $0 !== resolvedHost }) {
                            return true
                        }
                        return false
                    }()
                    let input = PromptKeyInput(
                        keyCode: keyCode,
                        hasModifiers: hasModifiers,
                        charactersIgnoringModifiers: chars,
                        isHostWindowKey: hostMatchesEvent && isVisibleInHierarchy,
                        hasModalOrPopoverOverlay: hasModalOrPopoverOverlay,
                        isCardFocused: self.isCardFocused
                    )
                    return self.handler?(input) ?? false
                }
                return consumed ? nil : event
            }
        }

        if mouseMonitor == nil {
            // TranscriptTableView refuses first responder, so clicking empty transcript space does not move
            // AppKit's firstResponder. Monitor all mouse-down buttons and defocus whenever a click lands
            // outside this card's clipped visible viewport (`visibleRect`) or in another window.
            mouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] event in
                let eventWindowId = event.window.map(ObjectIdentifier.init)
                let locationInWindow = event.locationInWindow
                MainActor.assumeIsolated {
                    guard let self, self.isCardFocused else { return }
                    let resolvedHost = self.hostWindow ?? self.hostView?.window
                    let inHostWindow: Bool = {
                        guard let resolvedHost, let eventWindowId else { return false }
                        return ObjectIdentifier(resolvedHost) == eventWindowId
                    }()
                    let cardVisibleInViewport: Bool = {
                        guard inHostWindow, let hostView = self.hostView, !hostView.isHiddenOrHasHiddenAncestor else {
                            return false
                        }
                        return !hostView.visibleRect.isEmpty
                    }()
                    let insideCardBounds: Bool = {
                        guard cardVisibleInViewport, let hostView = self.hostView else {
                            return false
                        }
                        let localPoint = hostView.convert(locationInWindow, from: nil)
                        return hostView.visibleRect.contains(localPoint)
                    }()
                    if self.focusState.handlePointerDown(
                        forCardId: self.cardId,
                        inHostWindow: inHostWindow,
                        cardVisibleInViewport: cardVisibleInViewport,
                        insideCardBounds: insideCardBounds
                    ) {
                        self.onDefocus?()
                    }
                }
                return event
            }
        }
    }

    func remove() {
        if let keyMonitor {
            NSEvent.removeMonitor(keyMonitor)
            self.keyMonitor = nil
        }
        if let mouseMonitor {
            NSEvent.removeMonitor(mouseMonitor)
            self.mouseMonitor = nil
        }
        handler = nil
        onDefocus = nil
    }

    deinit {
        let monitors = [keyMonitor, mouseMonitor].compactMap { $0 }
        guard !monitors.isEmpty else { return }
        if Thread.isMainThread {
            for monitor in monitors {
                NSEvent.removeMonitor(monitor)
            }
        } else {
            let boxed = monitors.map(UncheckedMonitorToken.init)
            DispatchQueue.main.async {
                for item in boxed {
                    NSEvent.removeMonitor(item.value)
                }
            }
        }
    }
}

struct ApprovalBannerView: View {
    @Environment(\.colorScheme) private var colorScheme

    let request: FfiPendingRequestCard
    let enabled: Bool
    let respondApproval: (String, String?) -> Void
    let respondUserInput: ([String: UserInputAnswerValue], @escaping () -> Void) -> Void
    let dismissUserInput: (@escaping () -> Void) -> Void

    @State private var feedbackText = ""
    @State private var form: UserInputFormState
    @State private var isSubmitting = false
    @State private var latchedAskIdentity: String?
    @State private var hasReviewedLongPrompt = false
    @State private var hoveredOptionIndex: Int?
    @State private var keyMonitor = PromptKeyMonitorBox()
    @FocusState private var isCardFocused: Bool

    init(
        request: FfiPendingRequestCard,
        enabled: Bool,
        respondApproval: @escaping (String, String?) -> Void,
        respondUserInput: @escaping ([String: UserInputAnswerValue], @escaping () -> Void) -> Void,
        dismissUserInput: @escaping (@escaping () -> Void) -> Void
    ) {
        self.request = request
        self.enabled = enabled
        self.respondApproval = respondApproval
        self.respondUserInput = respondUserInput
        self.dismissUserInput = dismissUserInput
        _form = State(initialValue: UserInputFormState(questions: Self.questionSpecs(for: request)))
    }

    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    private var isApproval: Bool {
        switch request.kind {
        case "command", "file-read", "file-change", "mcp-elicitation", "permission": return true
        default: return false
        }
    }

    private static func questionSpecs(for request: FfiPendingRequestCard) -> [UserInputQuestionSpec] {
        request.questions.map { q in
            UserInputQuestionSpec(
                id: q.id,
                header: q.header,
                question: q.question,
                options: q.options.map {
                    UserInputOptionSpec(label: $0.label, description: $0.description, value: $0.value)
                },
                multiSelect: q.multiSelect,
                allowCustomAnswer: q.allowCustomAnswer,
                initialAnswer: q.initialAnswer,
                required: q.required
            )
        }
    }

    private var canRespond: Bool {
        isApproval
            ? request.responseCapability == "live"
            : UserInputFormState.canRespond(responseCapability: request.responseCapability)
    }

    private var askIdentity: String {
        "\(request.requestId):\(request.kind)"
    }

    private var isApprovalLatched: Bool {
        latchedAskIdentity == askIdentity
    }

    private var requiresLongPromptReview: Bool {
        guard isApproval, let prompt = request.prompt, !prompt.isEmpty else { return false }
        if Self.looksLikeDiff(prompt) || request.kind == "file-change" { return false }
        let lineCount = prompt.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count
        return lineCount > 8 || prompt.count > 520
    }

    private var approveUnlocked: Bool {
        !requiresLongPromptReview || hasReviewedLongPrompt
    }

    private var controlsEnabled: Bool {
        enabled && !isSubmitting && !isApprovalLatched
    }

    private var cardBackground: Color {
        theme.elevated
    }

    private var cardBorderColor: Color {
        if isApproval {
            return theme.statusWarning.opacity(colorScheme == .dark ? 0.34 : 0.38)
        }
        if isCardFocused {
            return theme.accent.opacity(colorScheme == .dark ? 0.58 : 0.50)
        }
        return theme.strongBorder
    }

    var body: some View {
        let _ = updateKeyMonitorHandler()
        VStack(alignment: .leading, spacing: 10) {
            headerRow

            if let prompt = request.prompt, !prompt.isEmpty {
                if Self.looksLikeDiff(prompt) || request.kind == "file-change" {
                    InlineApprovalDiffPreview(text: prompt)
                } else if requiresLongPromptReview {
                    VStack(alignment: .leading, spacing: 6) {
                        ScrollView(.vertical, showsIndicators: true) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(prompt)
                                    .font(AppTypography.monoBody)
                                    .foregroundStyle(theme.textPrimary)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Color.clear
                                    .frame(height: 1)
                                    .onAppear {
                                        hasReviewedLongPrompt = true
                                    }
                            }
                            .padding(10)
                        }
                        .frame(maxHeight: 180)
                        .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                                .strokeBorder(hasReviewedLongPrompt ? theme.hairlineBorder : theme.statusWarning.opacity(0.45), lineWidth: 0.8)
                        )

                        if !hasReviewedLongPrompt {
                            HStack(spacing: 6) {
                                Image(systemName: "arrow.down.to.line")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(theme.statusWarning)
                                Text("Long command — scroll to the end to inspect before approving.")
                                    .font(AppTypography.caption)
                                    .foregroundStyle(theme.statusWarningText)
                                Spacer()
                                Button("Mark Reviewed") {
                                    hasReviewedLongPrompt = true
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.mini)
                            }
                        }
                    }
                } else {
                    Text(prompt)
                        .font(AppTypography.monoBody)
                        .foregroundStyle(theme.textPrimary)
                        .textSelection(.enabled)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(theme.bgCodeBlock, in: RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: AppRadius.md, style: .continuous)
                                .strokeBorder(theme.hairlineBorder, lineWidth: 0.75)
                        )
                }
            }

            if let reason = request.reason, !reason.isEmpty {
                Text(reason)
                    .font(AppTypography.callout)
                    .foregroundStyle(theme.textSecondary)
            }

            if !canRespond {
                Text("This request is no longer live. Check the conversation before retrying.")
                    .font(AppTypography.caption)
                    .foregroundStyle(theme.textSecondary)
            } else if !isApproval {
                userInputForm
            } else {
                approvalActionsRow
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: AppRadius.xl, style: .continuous)
                .fill(cardBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: AppRadius.xl, style: .continuous)
                .strokeBorder(cardBorderColor, lineWidth: 0.9)
        )
        .shadow(
            color: theme.cardShadow,
            radius: 14,
            y: 5
        )
        .background(
            ApprovalHostWindowAnchor { window, view in
                keyMonitor.hostWindow = window
                keyMonitor.hostView = view
            }
            .allowsHitTesting(false)
        )
        .focusable(!isApproval && canRespond)
        .focusEffectDisabled()
        .focused($isCardFocused)
        .simultaneousGesture(
            TapGesture().onEnded {
                if !isApproval && canRespond {
                    isCardFocused = true
                }
            }
        )
        .onChange(of: isCardFocused) { _, focused in
            keyMonitor.isCardFocused = focused
        }
        .onAppear {
            syncKeyMonitorLifecycle()
        }
        .onDisappear {
            keyMonitor.remove()
        }
        .onChange(of: request.requestId) { _, _ in
            feedbackText = ""
            isSubmitting = false
            latchedAskIdentity = nil
            hasReviewedLongPrompt = false
            hoveredOptionIndex = nil
            isCardFocused = false
            keyMonitor.focusState.clearFocus()
            form.reset(questions: Self.questionSpecs(for: request))
            syncKeyMonitorLifecycle()
        }
        .onChange(of: canRespond) { _, _ in
            syncKeyMonitorLifecycle()
        }
        .onChange(of: request.questions) { _, _ in
            form.syncQuestions(Self.questionSpecs(for: request))
        }
        .onChange(of: form.normalizedIndex) { _, _ in
            hoveredOptionIndex = nil
        }
    }

    private var headerRow: some View {
        HStack(spacing: 8) {
            if isApproval {
                HStack(spacing: 6) {
                    Image(systemName: "hand.raised.fill")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(theme.statusWarning)
                    Text("Approval Required")
                        .font(AppTypography.sectionTitle)
                        .foregroundStyle(theme.textPrimary)
                }
            } else {
                let activeHeader = form.activeQuestion?.header.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                HStack(spacing: 6) {
                    Image(systemName: "questionmark.circle.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.accent)
                    Text(activeHeader.isEmpty ? "Question" : activeHeader)
                        .font(AppTypography.sectionTitle)
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                }

                if form.questions.count > 1 {
                    HStack(spacing: 4) {
                        ForEach(0..<form.questions.count, id: \.self) { idx in
                            let q = form.questions[idx]
                            let isCurrent = idx == form.normalizedIndex
                            let isAnswered = UserInputAnswerBuilder.resolveAnswer(for: q, draft: form.drafts[q.id]) != nil
                            Button {
                                guard controlsEnabled else { return }
                                withAnimation(.easeInOut(duration: 0.14)) {
                                    form.selectQuestion(at: idx)
                                }
                            } label: {
                                Capsule()
                                    .fill(
                                        isCurrent
                                            ? theme.accent
                                            : (isAnswered ? theme.accent.opacity(0.45) : Color.secondary.opacity(0.25))
                                    )
                                    .frame(width: isCurrent ? 18 : 7, height: 5)
                            }
                            .buttonStyle(.plain)
                            .help("Question \(idx + 1) of \(form.questions.count)")
                        }
                        Text("\(form.normalizedIndex + 1)/\(form.questions.count)")
                            .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .padding(.leading, 2)
                    }
                    .padding(.leading, 4)
                }
            }

            Spacer(minLength: 6)

            if !isApproval, let active = form.activeQuestion {
                if !active.required {
                    Text("Optional")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.bgSubtle, in: Capsule())
                }
                if active.multiSelect {
                    Text("Multi-select")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(theme.bgSubtle, in: Capsule())
                }
            }

            if !isApproval && request.dismissible {
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                }
                .buttonStyle(QuietIconButtonStyle(size: 22, cornerRadius: AppRadius.sm))
                .disabled(!controlsEnabled)
                .help("Dismiss question without answering")
            }
        }
    }

    private var approvalActionsRow: some View {
        HStack(spacing: 8) {
            TextField("Optional feedback…", text: $feedbackText)
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
                )

            Button(role: .destructive) {
                reply("decline")
            } label: {
                Label("Deny", systemImage: "xmark")
                    .font(.system(size: 12, weight: .medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help("Deny request")

            Button("Session") {
                reply("acceptForSession")
            }
            .font(.system(size: 12, weight: .medium))
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(!approveUnlocked)
            .help(approveUnlocked ? "Approve for this session" : "Scroll to the end of the command first")

            Button {
                reply("accept")
            } label: {
                Label("Approve", systemImage: "checkmark")
                    .font(.system(size: 12, weight: .semibold))
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .disabled(!approveUnlocked)
            .help(approveUnlocked ? "Approve once" : "Scroll to the end of the command first")
        }
        .disabled(!controlsEnabled)
    }

    @ViewBuilder
    private var userInputForm: some View {
        if form.questions.isEmpty {
            HStack(spacing: 8) {
                TextField("Type your answer…", text: $form.fallbackFreeText)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(theme.borderSubtle, lineWidth: 0.7)
                    )
                    .onSubmit { submitUserInput() }

                confirmButton(title: "Confirm", showEnterHint: form.canSubmit, action: submitUserInput)
                    .disabled(!controlsEnabled || !form.canSubmit)
            }
            .disabled(!controlsEnabled)
        } else if let active = form.activeQuestion {
            VStack(alignment: .leading, spacing: 10) {
                questionSection(active)
                footerRow(for: active)
            }
            .disabled(!controlsEnabled)
        }
    }

    private func questionSection(_ q: UserInputQuestionSpec) -> some View {
        let draft = form.drafts[q.id]
        return VStack(alignment: .leading, spacing: 8) {
            if !q.question.isEmpty {
                Text(q.question)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(.primary.opacity(0.95))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !q.options.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(q.options.enumerated()), id: \.offset) { idx, opt in
                        let wireValue = opt.wireValue
                        let selected = UserInputAnswerBuilder.isOptionSelected(wireValue, for: q, in: draft)
                        let hovered = hoveredOptionIndex == idx
                        Button {
                            selectOption(wireValue, for: q)
                        } label: {
                            HStack(alignment: .center, spacing: 10) {
                                Text("\(idx + 1)")
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(selected ? theme.accentOnSolid : theme.textSecondary)
                                    .frame(width: 20, height: 20)
                                    .background(
                                        selected ? theme.accentSolidFill : theme.bgSubtle,
                                        in: RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                            .strokeBorder(selected ? Color.clear : theme.borderSubtle, lineWidth: 0.7)
                                    )

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(opt.label)
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundStyle(.primary)
                                        .fixedSize(horizontal: false, vertical: true)
                                    if !opt.description.isEmpty {
                                        Text(opt.description)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(.secondary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }

                                Spacer(minLength: 6)

                                Image(systemName: q.multiSelect
                                      ? (selected ? "checkmark.square.fill" : "square")
                                      : (selected ? "checkmark.circle.fill" : "circle"))
                                    .font(.system(size: 13.5))
                                    .foregroundStyle(selected ? theme.accent : Color.secondary.opacity(0.45))
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(
                                        selected
                                            ? theme.accent.opacity(colorScheme == .dark ? 0.16 : 0.12)
                                            : (hovered ? theme.bgSubtle : Color.primary.opacity(colorScheme == .dark ? 0.03 : 0.025))
                                    )
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .strokeBorder(
                                        selected
                                            ? theme.accent.opacity(0.55)
                                            : (hovered ? theme.borderDefault : theme.borderSubtle),
                                        lineWidth: selected ? 1.0 : 0.7
                                    )
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .onHover { isHovering in
                            hoveredOptionIndex = isHovering ? idx : (hoveredOptionIndex == idx ? nil : hoveredOptionIndex)
                        }
                    }
                }
            }

            if q.allowCustomAnswer {
                TextField(
                    q.options.isEmpty ? "Type your answer and press ↩…" : "Or type a custom answer and press ↩…",
                    text: Binding(
                        get: { form.drafts[q.id]?.customAnswer ?? "" },
                        set: { value in form.setCustomAnswer(value, for: q.id) }
                    )
                )
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(theme.borderSubtle, lineWidth: 0.8)
                )
                .onSubmit { handleTextFieldSubmit() }
            }
        }
    }

    private func footerRow(for active: UserInputQuestionSpec) -> some View {
        let showBack = form.questions.count > 1 && form.canGoPrevious
        let showNext = !form.isLastQuestion && (active.multiSelect || form.canGoNext || active.options.isEmpty)
        let showConfirm = form.isLastQuestion || form.canSubmit
        let hintText: String? = {
            if form.isLastQuestion && form.canSubmit {
                return "Press ↩ to confirm"
            }
            if !form.isLastQuestion && !active.multiSelect && !active.options.isEmpty {
                return "Select an option to continue"
            }
            if !form.isLastQuestion && form.canGoNext {
                return "Press ↩ for next"
            }
            return nil
        }()

        return HStack(spacing: 8) {
            if showBack {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        form.goPrevious()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 10, weight: .semibold))
                        Text("Back")
                            .font(.system(size: 12, weight: .medium))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                }
                .buttonStyle(.plain)
                .disabled(!controlsEnabled)
            }

            if let hintText {
                Text(hintText)
                    .font(.system(size: 11))
                    .foregroundStyle(.tertiary)
            }

            Spacer(minLength: 6)

            if showNext {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        form.goNext()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text("Next")
                            .font(.system(size: 12, weight: .medium))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(form.canGoNext ? Color.primary : Color.secondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(theme.bgSubtle, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
                }
                .buttonStyle(.plain)
                .disabled(!controlsEnabled || !form.canGoNext)
            }

            if showConfirm {
                confirmButton(
                    title: isSubmitting ? "Sending…" : "Confirm",
                    showEnterHint: form.isLastQuestion && form.canSubmit && !isSubmitting,
                    action: submitUserInput
                )
                .disabled(!controlsEnabled || !form.canSubmit)
            }
        }
    }

    private func confirmButton(title: String, showEnterHint: Bool, action: @escaping () -> Void) -> some View {
        let ready = controlsEnabled && form.canSubmit
        return Button(action: action) {
            HStack(spacing: 5) {
                Text(title)
                    .font(.system(size: 12, weight: .semibold))
                if showEnterHint {
                    Text("↩")
                        .font(.system(size: 11, weight: .semibold))
                        .opacity(0.85)
                }
            }
            .foregroundStyle(ready ? theme.accentOnSolid : theme.textSecondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 5.5)
            .background(ready ? theme.accentSolidFill : theme.bgSubtle, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func selectOption(_ wireValue: String, for question: UserInputQuestionSpec) {
        guard controlsEnabled else { return }
        // Resign any NSTextView (e.g. chat composer) focus and focus this specific card so Return confirms it.
        if NSApp.keyWindow?.firstResponder is NSTextView {
            NSApp.keyWindow?.makeFirstResponder(nil)
        }
        isCardFocused = true
        withAnimation(.easeInOut(duration: 0.14)) {
            _ = form.selectOptionAndAdvanceIfAppropriate(wireValue, for: question.id)
        }
    }

    private func syncKeyMonitorLifecycle() {
        if !isApproval && canRespond {
            keyMonitor.installIfNeeded()
            updateKeyMonitorHandler()
        } else {
            isCardFocused = false
            keyMonitor.isCardFocused = false
            keyMonitor.remove()
        }
    }

    private func updateKeyMonitorHandler() {
        keyMonitor.cardId = request.requestId
        keyMonitor.isCardFocused = isCardFocused
        keyMonitor.onDefocus = {
            if isCardFocused {
                isCardFocused = false
            }
        }
        keyMonitor.handler = { input in
            let firstResponder = keyMonitor.hostWindow?.firstResponder ?? NSApp.keyWindow?.firstResponder
            let isEditingText: Bool = {
                if let textView = firstResponder as? NSTextView, textView.isEditable {
                    return true
                }
                if firstResponder is NSTextField
                    || firstResponder is NSSearchField
                    || firstResponder is NSButton
                    || firstResponder is NSTableView
                    || firstResponder is NSOutlineView {
                    return true
                }
                return false
            }()
            let action = form.resolvePromptKey(
                input,
                isApproval: isApproval,
                canRespond: canRespond,
                controlsEnabled: controlsEnabled,
                isEditingText: isEditingText
            )
            switch action {
            case .none:
                return false
            case .goNext:
                withAnimation(.easeInOut(duration: 0.14)) {
                    form.goNext()
                }
                return true
            case .submit:
                submitUserInput()
                return true
            case .selectOption(let index):
                guard let active = form.activeQuestion, index >= 0, index < active.options.count else {
                    return false
                }
                selectOption(active.options[index].wireValue, for: active)
                return true
            }
        }
    }

    private func handleTextFieldSubmit() {
        guard controlsEnabled else { return }
        if !form.isLastQuestion {
            withAnimation(.easeInOut(duration: 0.14)) {
                form.goNext()
            }
        } else {
            submitUserInput()
        }
    }

    private func reply(_ decision: String) {
        guard controlsEnabled, isApproval, request.responseCapability == "live" else { return }
        if decision != "decline" && !approveUnlocked { return }
        latchedAskIdentity = askIdentity
        let feedback = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
        respondApproval(decision, feedback.isEmpty ? nil : feedback)
        feedbackText = ""
    }

    private func submitUserInput() {
        guard controlsEnabled, !isApproval, canRespond, let answers = form.builtAnswers else { return }
        isSubmitting = true
        respondUserInput(answers) { isSubmitting = false }
    }

    private func dismiss() {
        guard controlsEnabled, !isApproval, request.dismissible else { return }
        isSubmitting = true
        dismissUserInput { isSubmitting = false }
    }

    private static func looksLikeDiff(_ text: String) -> Bool {
        let lines = text.split(separator: "\n", maxSplits: 40, omittingEmptySubsequences: false)
        var hasAdd = false
        var hasDel = false
        for line in lines {
            if line.hasPrefix("@@ ") || line.hasPrefix("diff --git") || line.hasPrefix("+++ ") || line.hasPrefix("--- ") {
                return true
            }
            if line.hasPrefix("+") && !line.hasPrefix("+++") { hasAdd = true }
            if line.hasPrefix("-") && !line.hasPrefix("---") { hasDel = true }
        }
        return hasAdd && hasDel
    }
}

private struct InlineApprovalDiffPreview: View {
    let text: String
    @State private var expanded = true

    var body: some View {
        let lines = text.components(separatedBy: .newlines)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    expanded.toggle()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                        Text("Inline Diff Preview (\(lines.count) lines)")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                Spacer()
                let added = lines.filter { $0.hasPrefix("+") && !$0.hasPrefix("+++") }.count
                let removed = lines.filter { $0.hasPrefix("-") && !$0.hasPrefix("---") }.count
                if added > 0 {
                    Text("+\(added)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(.green)
                }
                if removed > 0 {
                    Text("-\(removed)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(.red)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Color.primary.opacity(0.05))

            if expanded {
                ScrollView([.vertical, .horizontal]) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(lines.prefix(200).enumerated()), id: \.offset) { _, line in
                            let bg: Color = {
                                if line.hasPrefix("@@") { return Color.blue.opacity(0.10) }
                                if line.hasPrefix("+") && !line.hasPrefix("+++") { return Color.green.opacity(0.14) }
                                if line.hasPrefix("-") && !line.hasPrefix("---") { return Color.red.opacity(0.14) }
                                return Color.clear
                            }()
                            let fg: Color = {
                                if line.hasPrefix("@@") { return Color.blue }
                                if line.hasPrefix("+") && !line.hasPrefix("+++") { return Color.green }
                                if line.hasPrefix("-") && !line.hasPrefix("---") { return Color.red }
                                return Color.primary.opacity(0.88)
                            }()
                            Text(line.isEmpty ? " " : line)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(fg)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 1)
                                .background(bg)
                        }
                        if lines.count > 200 {
                            Text("Showing first 200 of \(lines.count) lines — open full Diff Inspector to view all.")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                        }
                    }
                    .textSelection(.enabled)
                }
                .frame(maxHeight: 200)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.12), lineWidth: 0.7)
        )
    }
}
