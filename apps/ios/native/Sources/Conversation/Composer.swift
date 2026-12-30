import SwiftUI
import UniformTypeIdentifiers

/// Swift String equality folds canonical equivalents, which can change
/// source offsets even when the visible glyphs have not changed.
struct DraftDisplayText: Equatable {
    let text: String
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.text.utf16.elementsEqual(rhs.text.utf16) }
}

enum VoiceHoldGesturePolicy {
    static let upwardCancelThreshold: CGFloat = -72

    static func shouldCancel(verticalTranslation: CGFloat) -> Bool {
        verticalTranslation <= upwardCancelThreshold
    }
}

// MARK: - Composer (pill text field + model chip + attach + send/mic)
struct Composer: View {
    @Environment(\.hasGlobalVoiceFlow) private var hasGlobalVoiceFlow
    @Environment(\.theme) private var t
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var inputFocused: Bool
    // The picker is driven exclusively by the engine's curated, provider-qualified
    // refs. Empty means the catalog is still loading; no mock rows are invented.
    var availableModels: [String] = []
    var availableModelDetails: [String: ModelRuntimeDetails] = [:]
    var usesLocalAccountCatalog = true
    var accountUsage: [ChatAccountUsage] = []
    var contextUsage: ConversationUsageSnapshot? = nil
    var activeModelId: String = ""
    var activeModelDisplay: String? = nil
    var providerConfigured: Bool
    var onSelectModel: (String) -> Void = { _ in }
    var reasoningModelId: String? = nil
    var reasoningSelection: String = "automatic"
    var reasoningOptions: [String] = []
    var reasoningOptionDetails: [ConversationReasoningOption] = []
    var reasoningBudgetRange: ClosedRange<UInt64>? = nil
    var reasoningDisabledReason: String? = nil
    var permissionMode: String = "auto"
    var effectivePermissionMode: String = "auto"
    var permissionOptions: [ConversationPermissionOption] = []
    var proactivity: ConversationProactivity?
    var onChangeProactivity: (ConversationProactivity.Action) -> Void
    var planMode: Binding<Bool>?
    var fastModeEnabled: Bool = false
    var fastModePending: Bool = false
    var fastModeError: String? = nil
    var onSetFastMode: (Bool) -> Void = { _ in }
    var showsFastMode = true
    var controlsPending: Bool = false
    var controlsError: String? = nil
    var bypassWarningSuppressed: Bool = false
    var onSelectReasoning: (String) -> Void = { _ in }
    var onSelectPermission: (String) -> Void = { _ in }
    var onConfirmBypassPermissions: (Bool) -> Void = { _ in }
    /// Previously-picked refs, most-recent-first, pinned above the provider
    /// sections in the picker. Owned by the caller (see ChatView) because it
    /// outlives any one composer instance.
    var recentModels: [String] = []
    /// Draft text, HOISTED so the device capabilities can inject into it:
    /// hold-to-talk STT fills it with the recognized utterance (mirrors Android
    /// `onTranscript` → draft). The caller owns it (see ChatView).
    @Binding var draft: String
    @Binding var draftSourceCodeUnits: [UInt16]?
    let onSend: (String, [UInt16]?, ConversationSlashCommand?) -> Bool
    @State private var selectedSlashCommand: ConversationSlashCommand? = nil
    @State private var highlightedSlashID: String?
    @State private var showEffortOptions = false
    var clearsDraftOnSend = true
    var promptSuggestion: String? = nil
    var promptSuggestionSourceCodeUnits: [UInt16]? = nil
    var promptSuggestionNotice: String? = nil
    var suggestionTurnKey: String = ""
    var historySessionKey: String = ""
    var historyMessages: [String] = []
    var onSuggestionFeedback: (String) -> Void = { _ in }
    var onLocalCommandSubmission: (String) -> Void = { _ in }
    var onRunUtility: ((SlashCommandMatcher.ControlCommand, String) -> Bool)?
    @State private var shownSuggestionKey: String?
    @State private var rejectedSuggestionKey: String?
    @State private var draftSourceDisplayCodeUnits: [UInt16]?

    /// Engine-owned slash-command catalog. An empty loaded catalog is
    /// authoritative; `slashCommandsLoaded == false` renders a loading row and
    /// never substitutes static commands.
    var slashCommands: [ConversationSlashCommand] = []
    var slashCommandsLoaded: Bool = false
    var slashCommandPending: Bool = false
    var commandResult: ConversationCommandOutput? = nil
    var onDismissCommandResult: () -> Void = {}

    // A running turn keeps both controls available: Stop interrupts it, while
    // Send places new text into Rust's canonical pending-message queue.
    var streaming: Bool = false
    /// True when a durable turn is inactive while waiting for explicit user
    /// resolution. This changes only the trailing affordance; the source's
    /// actual streaming state remains separate for background/voice policy.
    var showDiscardRecovery: Bool = false
    var isCancelling: Bool = false
    /// Session transitions and cancellation can temporarily make a draft
    /// non-submittable even though the text field remains editable.
    var sendEnabled: Bool = true
    /// The widget a follow-up refers to; sent with the next prompt.
    var visualizationChip: VisualizationContextChip? = nil
    var onRemoveVisualizationChip: () -> Void = {}
    var onStop: () -> Void = {}

    // Camera affordance (the + / attach button) — mirrors Android `onCameraClick`
    // + the captured-photo `attachment` chip surfaced for review before sending.
    var onCameraClick: () -> Void = {}
    var attachment: ComposerAttachment? = nil
    var onRemoveAttachment: () -> Void = {}

    // Hold-to-talk on the ordinary mic affordance — mirrors Android
    // `onMicHoldStart` / `onMicHoldRelease`. The finger lift drives the STT
    // transcription that fills the draft.
    struct DictationSelection {
        let range: NSRange?
        let update: (String, NSRange?) -> Void
    }
    var onMicHoldStart: (DictationSelection) -> Void = { _ in }
    var onMicHoldRelease: () -> Void = {}
    var onMicHoldCancel: () -> Void = {}

    // Android exposes ordinary recording and Flow Mode as separate actions. A
    // single mic tap toggles recording; the neighboring waveform opens Flow.
    var onMicTap: (DictationSelection) -> Void = { _ in }
    var onFlowModeTap: () -> Void = {}
    var showsFlowMode = true
    var recordingEngine: EngineConversationSource?
    var voiceCapturePhase: VoiceCapturePhase = .idle
    var voiceInteractionMode: VoiceInteractionMode? = nil
    var voiceInputMeter: VoiceInputMeter?
    var showsDictationBar: Bool

    /// Owned by the chat so the session panel can open the same pickers.
    @Binding var modelOpen: Bool
    @Binding var controlsOpen: Bool
    /// Permission controls are independent of conversation mode.
    var showsPermissionChip: Bool = true
    @State private var holding = false
    @State private var cancellingHold = false
    @State private var suppressMicTap = false
    @State private var dismissedSlashDraft: String?
    @State private var selectionDraft: DraftDisplayText?
    @State private var composerSelection: NSRange?
    @State private var highlightedMentionID: String?
    @State private var mentionFilesOnly = false
    @State private var menuMention: (owner: ComposerMentionOwner, draft: DraftDisplayText, trigger: ActiveComposerMention)?
    @State private var mentionSearch = ""
    @State private var mentionCatalog: (owner: ComposerMentionOwner, entries: [ComposerMention])?
    @State private var mentionFiles: (owner: ComposerMentionOwner, query: String, entries: [ComposerMention])?

    init(
        availableModels: [String] = [],
        availableModelDetails: [String: ModelRuntimeDetails] = [:],
        usesLocalAccountCatalog: Bool = true,
        activeModelId: String = "",
        activeModelDisplay: String? = nil,
        accountUsage: [ChatAccountUsage] = [],
        contextUsage: ConversationUsageSnapshot? = nil,
        providerConfigured: Bool,
        onSelectModel: @escaping (String) -> Void = { _ in },
        reasoningModelId: String? = nil,
        reasoningSelection: String = "automatic",
        reasoningOptions: [String] = [],
        reasoningOptionDetails: [ConversationReasoningOption] = [],
        reasoningBudgetRange: ClosedRange<UInt64>? = nil,
        reasoningDisabledReason: String? = nil,
        permissionMode: String = "auto",
        effectivePermissionMode: String = "auto",
        permissionOptions: [ConversationPermissionOption] = [],
        proactivity: ConversationProactivity? = nil,
        onChangeProactivity: @escaping (ConversationProactivity.Action) -> Void = { _ in },
        planMode: Binding<Bool>? = nil,
        fastModeEnabled: Bool = false,
        fastModePending: Bool = false,
        fastModeError: String? = nil,
        onSetFastMode: @escaping (Bool) -> Void = { _ in },
        showsFastMode: Bool = true,
        controlsPending: Bool = false,
        controlsError: String? = nil,
        bypassWarningSuppressed: Bool = false,
        onSelectReasoning: @escaping (String) -> Void = { _ in },
        onSelectPermission: @escaping (String) -> Void = { _ in },
        onConfirmBypassPermissions: @escaping (Bool) -> Void = { _ in },
        recentModels: [String] = [],
        draft: Binding<String>,
        draftSourceCodeUnits: Binding<[UInt16]?>,
        onSend: @escaping (String, [UInt16]?, ConversationSlashCommand?) -> Bool,
        promptSuggestion: String? = nil,
        promptSuggestionSourceCodeUnits: [UInt16]? = nil,
        promptSuggestionNotice: String? = nil,
        suggestionTurnKey: String = "",
        historySessionKey: String = "",
        historyMessages: [String] = [],
        onSuggestionFeedback: @escaping (String) -> Void = { _ in },
        onLocalCommandSubmission: @escaping (String) -> Void = { _ in },
        onRunUtility: ((SlashCommandMatcher.ControlCommand, String) -> Bool)? = nil,
        slashCommands: [ConversationSlashCommand] = [],
        slashCommandsLoaded: Bool = false,
        slashCommandPending: Bool = false,
        commandResult: ConversationCommandOutput? = nil,
        onDismissCommandResult: @escaping () -> Void = {},
        streaming: Bool = false,
        showDiscardRecovery: Bool = false,
        isCancelling: Bool = false,
        sendEnabled: Bool = true,
        onStop: @escaping () -> Void = {},
        onCameraClick: @escaping () -> Void = {},
        inputFocused: Binding<Bool>,
        attachment: ComposerAttachment? = nil,
        onRemoveAttachment: @escaping () -> Void = {},
        visualizationChip: VisualizationContextChip? = nil,
        onRemoveVisualizationChip: @escaping () -> Void = {},
        onMicHoldStart: @escaping (DictationSelection) -> Void = { _ in },
        onMicHoldRelease: @escaping () -> Void = {},
        onMicHoldCancel: @escaping () -> Void = {},
        onMicTap: @escaping (DictationSelection) -> Void = { _ in },
        onFlowModeTap: @escaping () -> Void = {},
        showsFlowMode: Bool = true,
        recordingEngine: EngineConversationSource? = nil,
        voiceCapturePhase: VoiceCapturePhase = .idle,
        voiceInteractionMode: VoiceInteractionMode? = nil,
        voiceInputMeter: VoiceInputMeter? = nil,
        showsDictationBar: Bool = false,
        modelOpen: Binding<Bool>,
        controlsOpen: Binding<Bool>,
        showsPermissionChip: Bool = true
    ) {
        self.availableModels = availableModels
        self.availableModelDetails = availableModelDetails
        self.usesLocalAccountCatalog = usesLocalAccountCatalog
        self.activeModelId = activeModelId
        self.activeModelDisplay = activeModelDisplay
        self.accountUsage = accountUsage
        self.contextUsage = contextUsage
        self.providerConfigured = providerConfigured
        self.onSelectModel = onSelectModel
        self.reasoningModelId = reasoningModelId
        self.reasoningSelection = reasoningSelection
        self.reasoningOptions = reasoningOptions
        self.reasoningOptionDetails = reasoningOptionDetails
        self.reasoningBudgetRange = reasoningBudgetRange
        self.reasoningDisabledReason = reasoningDisabledReason
        self.permissionMode = permissionMode
        self.effectivePermissionMode = effectivePermissionMode
        self.permissionOptions = permissionOptions
        self.proactivity = proactivity
        self.onChangeProactivity = onChangeProactivity
        self.planMode = planMode
        self.fastModeEnabled = fastModeEnabled
        self.fastModePending = fastModePending
        self.fastModeError = fastModeError
        self.onSetFastMode = onSetFastMode
        self.showsFastMode = showsFastMode
        self.controlsPending = controlsPending
        self.controlsError = controlsError
        self.bypassWarningSuppressed = bypassWarningSuppressed
        self.onSelectReasoning = onSelectReasoning
        self.onSelectPermission = onSelectPermission
        self.onConfirmBypassPermissions = onConfirmBypassPermissions
        self.recentModels = recentModels
        self._draft = draft
        self._draftSourceCodeUnits = draftSourceCodeUnits
        self.onSend = onSend
        self.promptSuggestion = promptSuggestion
        self.promptSuggestionSourceCodeUnits = promptSuggestionSourceCodeUnits
        self.promptSuggestionNotice = promptSuggestionNotice
        self.suggestionTurnKey = suggestionTurnKey
        self.historySessionKey = historySessionKey
        self.historyMessages = historyMessages
        self.onSuggestionFeedback = onSuggestionFeedback
        self.onLocalCommandSubmission = onLocalCommandSubmission
        self.onRunUtility = onRunUtility
        self.slashCommands = slashCommands
        self.slashCommandsLoaded = slashCommandsLoaded
        self.slashCommandPending = slashCommandPending
        self.commandResult = commandResult
        self.onDismissCommandResult = onDismissCommandResult
        self.streaming = streaming
        self.showDiscardRecovery = showDiscardRecovery
        self.isCancelling = isCancelling
        self.sendEnabled = sendEnabled
        self.onStop = onStop
        self.onCameraClick = onCameraClick
        self._inputFocused = inputFocused
        self.attachment = attachment
        self.onRemoveAttachment = onRemoveAttachment
        self.visualizationChip = visualizationChip
        self.onRemoveVisualizationChip = onRemoveVisualizationChip
        self.onMicHoldStart = onMicHoldStart
        self.onMicHoldRelease = onMicHoldRelease
        self.onMicHoldCancel = onMicHoldCancel
        self.onMicTap = onMicTap
        self.onFlowModeTap = onFlowModeTap
        self.showsFlowMode = showsFlowMode
        self.recordingEngine = recordingEngine
        self.voiceCapturePhase = voiceCapturePhase
        self.voiceInteractionMode = voiceInteractionMode
        self.voiceInputMeter = voiceInputMeter
        self.showsDictationBar = showsDictationBar
        self._modelOpen = modelOpen
        self._controlsOpen = controlsOpen
        self.showsPermissionChip = showsPermissionChip
    }

    var body: some View {
        let suggestions = slashSuggestions
        let showCommands = dismissedSlashDraft != draft && (isWaitingForSlashCatalog || !suggestions.isEmpty)
        let mention = activeMention
        let navigateCommands = mention != nil || (showCommands && !suggestions.isEmpty)
        VStack(spacing: 0) {
            if let mention {
                mentionPanel(mention).layoutPriority(1)
            } else if showCommands {
                SlashCommandSuggestionPanel(
                    suggestions: suggestions,
                    isLoading: !slashCommandsLoaded,
                    selectedID: highlightedSlash(in: suggestions)?.id,
                    onSelect: acceptSlashCommand
                )
                .padding(.horizontal, 14)
                .layoutPriority(1)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            } else if let commandResult {
                SlashCommandResultPanel(output: commandResult, onClose: onDismissCommandResult)
                    .padding(.bottom, 8)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            ComposerInputSurface(focused: inputFocused) {
                if let attachment {
                    AttachmentThumb(attachment: attachment, onRemove: onRemoveAttachment)
                }

                if let visualizationChip {
                    VisualizationContextChipView(chip: visualizationChip, onDismiss: onRemoveVisualizationChip)
                        .padding(.horizontal, 4)
                }

                ComposerTextInput(
                    text: $draft,
                    isFocused: $inputFocused,
                    placeholder: visibleSuggestion == nil ? String(localized: "composer_placeholder") : "",
                    textColor: t.text,
                    hintColor: t.text4,
                    argumentHint: { text, cursor in
                        guard slashCommandsLoaded else { return nil }
                        return SlashCommandMatcher.argumentHint(for: text, catalog: slashCommands, cursor: cursor)
                    },
                    onSubmit: send,
                    onAcceptSuggestion: visibleSuggestion == nil ? nil : acceptSuggestion,
                    onDismissCommandSurface: commandResult != nil || showCommands || mention != nil ? {
                        menuMention = nil
                        onDismissCommandResult()
                        dismissedSlashDraft = draft
                    } : nil,
                    onNavigateSlash: navigateCommands ? moveCompletionHighlight : nil,
                    onCompleteSlash: navigateCommands ? completeHighlightedEntry : nil,
                    onRecallHistory: { dismissedSlashDraft = $0 },
                    historySessionKey: historySessionKey,
                    historyMessages: historyMessages,
                    selection: .constant(currentSelection),
                    onComposerSelection: recordComposerSelection,
                    completionAtCaret: mention != nil
                )
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .onChange(of: DraftDisplayText(text: draft)) { _, display in
                        updateDraftSourceCodeUnits(for: display.text)
                        highlightedSlashID = nil
                        highlightedMentionID = nil
                        if !display.text.isEmpty { onDismissCommandResult() }
                        if dismissedSlashDraft != draft {
                            dismissedSlashDraft = nil
                        }
                    }
                    .onAppear {
                        synchronizeDraftSourceCodeUnits()
                        recordSuggestionPresentation()
                    }
                    .onChange(of: suggestionTurnKey) { _, _ in
                        if draft.isEmpty { clearDraftSourceCodeUnits() }
                        recordSuggestionPresentation()
                    }
                    .onChange(of: draftSourceCodeUnits) { _, _ in
                        synchronizeDraftSourceCodeUnits()
                    }
                    .onChange(of: promptSuggestionSourceCodeUnits) { _, _ in
                        if draft.isEmpty { clearDraftSourceCodeUnits() }
                    }
                    .overlay(alignment: .topLeading) {
                        if let visibleSuggestion {
                            Button(action: acceptSuggestion) {
                                Text(visibleSuggestion)
                                    .font(LXTypography.body)
                                    .foregroundStyle(t.text4)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                            // Match the field inset, then leave one blank so the
                            // focus caret stays in front of the ghost prompt.
                            .padding(.leading, 6)
                            .padding(.leading, 8)
                            .padding(.trailing, 6)
                            .padding(.vertical, 2)
                            .accessibilityLabel(String(localized: "composer_use_suggestion \(visibleSuggestion)"))
                            .accessibilityIdentifier("composer.prompt-suggestion")
                            .onAppear {
                                if shownSuggestionKey != suggestionTurnKey {
                                    shownSuggestionKey = suggestionTurnKey
                                    onSuggestionFeedback("shown")
                                }
                            }
                            .onChange(of: suggestionTurnKey) { _, _ in
                                if shownSuggestionKey != suggestionTurnKey {
                                    shownSuggestionKey = suggestionTurnKey
                                    onSuggestionFeedback("shown")
                                }
                            }
                        }
                    }

                if let promptSuggestionNotice {
                    Text(promptSuggestionNotice)
                        .font(.caption).foregroundStyle(t.text4)
                }
                if let fastModeError {
                    Text(fastModeError)
                        .font(.caption)
                        .foregroundStyle(t.danger)
                        .accessibilityIdentifier("composer.fast-mode.error")
                }
                toolbar
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("composer.toolbar")
            }

        }
        .padding(.horizontal, 14).padding(.top, 8).padding(.bottom, 4)
        // Let the transcript yield height instead of compressing controls out
        // of the card when Dynamic Type increases the editor and model row.
        .fixedSize(horizontal: false, vertical: true)
        .layoutPriority(1)
        .animation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 1), value: showCommands)
        // A sheet, not a popover anchored to the chip: the picker's search field
        // raises the keyboard over exactly the space a popover above the
        // composer would occupy, and the system sizes a sheet against the
        // keyboard for us.
        .sheet(isPresented: $modelOpen, onDismiss: { showEffortOptions = false }) {
            ModelPickerSheet(
                availableModels: availableModels,
                detailsByReference: availableModelDetails,
                activeModelId: activeModelId,
                recentModels: recentModels,
                onSelect: { reference in
                    onSelectModel(reference)
                },
                onDismiss: { modelOpen = false },
                reasoningModelId: reasoningModelId,
                reasoningSelection: reasoningSelection,
                reasoningOptions: reasoningOptionDetails.isEmpty ? reasoningOptions.map {
                    ConversationReasoningOption(id: $0, title: $0 == "automatic" ? "Auto" : $0.capitalized,
                                                isBudget: $0.hasPrefix("budget:"), persistable: true)
                } : reasoningOptionDetails,
                reasoningBudgetRange: reasoningBudgetRange,
                reasoningDisabledReason: reasoningDisabledReason,
                controlsPending: controlsPending,
                controlsError: controlsError,
                onSelectReasoning: onSelectReasoning,
                fastModeEnabled: fastModeEnabled,
                fastModePending: fastModePending,
                fastModeError: fastModeError,
                onSetFastMode: onSetFastMode,
                showsFastMode: showsFastMode,
                usesLocalAccountCatalog: usesLocalAccountCatalog, accountUsage: accountUsage,
                showEffortOptions: showEffortOptions, sessionEngine: usesLocalAccountCatalog ? recordingEngine : nil)

        }
        .sheet(isPresented: $controlsOpen) {
            ConversationControlsSheet(
                permissionMode: permissionMode,
                effectivePermissionMode: effectivePermissionMode,
                permissionOptions: permissionOptions,
                proactivity: proactivity,
                onChangeProactivity: onChangeProactivity,
                planMode: planMode,
                planModeDisabled: streaming || !sendEnabled,
                controlsPending: controlsPending,
                controlsError: controlsError,
                bypassWarningSuppressed: bypassWarningSuppressed,
                onSelectPermission: { value in onSelectPermission(value) },
                onConfirmBypassPermissions: onConfirmBypassPermissions,
                onDismiss: { controlsOpen = false }
            )
        }
        #if canImport(harness_runtimeFFI)
            .onChange(of: modelOpen) { _, _ in
                NotificationCenter.default.post(
                    name: .lingxiPermissionPresentationContextChanged,
                    object: nil
                )
            }
            .onChange(of: controlsOpen) { _, _ in
                NotificationCenter.default.post(
                    name: .lingxiPermissionPresentationContextChanged,
                    object: nil
                )
            }
        #endif
    }

    // Press-and-hold → release, mirroring Android `voiceHold`: a 0.6s
    // LongPress sequenced into a Drag so the same
    // touch that crosses the threshold (onMicHoldStart) is the one whose lift we
    // detect (onMicHoldRelease → STT).
    private var micHoldGesture: some Gesture {
        LongPressGesture(minimumDuration: 0.6)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .onChanged { value in
                if case let .second(true, drag) = value {
                    if !holding {
                        guard !hasGlobalVoiceFlow, !showsDictationBar, voiceInteractionMode != .flow, voiceCapturePhase == .idle else { return }
                        holding = true
                        cancellingHold = false
                        suppressMicTap = true
                        onMicHoldStart(dictationSelection)
                    }
                    if let drag {
                        cancellingHold = VoiceHoldGesturePolicy.shouldCancel(
                            verticalTranslation: drag.translation.height
                        )
                    }
                }
            }
            .onEnded { value in
                if holding {
                    let shouldCancel: Bool
                    if case let .second(_, drag) = value, let drag {
                        shouldCancel = VoiceHoldGesturePolicy.shouldCancel(
                            verticalTranslation: drag.translation.height
                        )
                    } else {
                        shouldCancel = cancellingHold
                    }
                    holding = false
                    cancellingHold = false
                    if shouldCancel {
                        onMicHoldCancel()
                    } else {
                        onMicHoldRelease()
                    }
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(150))
                        suppressMicTap = false
                    }
                }
            }
    }

    private func handleMicTap() {
        guard !suppressMicTap else {
            suppressMicTap = false
            return
        }
        onMicTap(dictationSelection)
    }

    /// Desktop keeps ordinary recording available while drafting and while a
    /// turn is running. Flow Mode is the only voice affordance gated to idle.
    private var ordinaryMicButton: some View {
        Button(action: handleMicTap) {
            if showsDictationBar {
                DictationFinishIcon(finishing: voiceCapturePhase == .finishing)
            } else {
                Image(systemName: "mic")
                .font(.system(size: 19, weight: .regular))
                .foregroundStyle(cancellingHold ? t.danger
                    : (holding ? t.accent : t.text2))
                .frame(width: 36, height: 36)
                .background(holding ? t.accent.tint(0.15) : .clear, in: Circle())
            }
        }
        .buttonStyle(ComposerActionButtonStyle())
        .simultaneousGesture(micHoldGesture)
        .accessibilityLabel(
            showsDictationBar ? String(localized: "desktop_chat_stop_dictation") : String(localized: "composer_record")
        )
        .accessibilityHint(showsDictationBar ? "" : String(localized: "composer_voice_hint"))
        .accessibilityIdentifier(showsDictationBar ? (voiceCapturePhase == .idle ? "voice.starting" : "voice.finish") : "composer.voice")
        .disabled(
            (!sendEnabled && !showsDictationBar)
                || voiceCapturePhase == .finishing
                || (hasGlobalVoiceFlow && !showsDictationBar)
                || voiceInteractionMode == .flow
        )
    }

    private var flowModeButton: some View {
        Button(action: onFlowModeTap) {
            ComposerTurnActionIcon(action: .voice)
                .opacity(voiceInteractionMode == .flow ? 0.75 : 1)
        }
        .buttonStyle(ComposerActionButtonStyle())
        .accessibilityLabel("composer_flow_mode")
        .accessibilityIdentifier("composer.flow")
        .disabled(!sendEnabled || hasGlobalVoiceFlow || voiceInteractionMode != nil)
    }

    /// The chip's short label from provider configuration plus authoritative
    /// engine state. A keyless engine can still advertise its built-in model.
    private var chipLabel: String {
        Self.modelChipLabel(
            providerConfigured: providerConfigured,
            availableModels: availableModels,
            activeModelId: activeModelId,
            activeModelDisplay: activeModelDisplay
        )
    }

    static func modelChipLabel(
        providerConfigured: Bool,
        availableModels: [String],
        activeModelId: String,
        activeModelDisplay: String? = nil
    ) -> String {
        guard providerConfigured else {
            return String(localized: "settings_provider_unconfigured")
        }
        return availableModels.isEmpty
            ? String(localized: "composer_loading_model")
            : activeModelDisplay ?? ModelDisplay.shortName(for: activeModelId)
    }

    private var attachmentButton: some View {
        Button {
            guard sendEnabled, let owner = recordingEngine?.composerMentionOwner else {
                onCameraClick()
                return
            }
            if menuMention != nil {
                menuMention = nil
                dismissedSlashDraft = draft
            } else {
                let caret = currentSelection.map(NSMaxRange) ?? draft.utf16.count
                let anchor = activeMention ?? ActiveComposerMention(start: caret, end: caret, query: "")
                openMentionSearch(anchor, owner: owner, query: anchor.query)
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 18, weight: .regular))
                .foregroundStyle(t.text2)
                .frame(width: 36, height: 36)
                .background(t.surfaceHover, in: Circle())
        }
        .buttonStyle(ComposerActionButtonStyle())
        .contextMenu {
            Button(String(localized: "composer_add_attachment"), action: onCameraClick)
        }
        .accessibilityLabel(recordingEngine?.composerMentionOwner == nil
            ? String(localized: "composer_add_attachment") : String(localized: "composer_mentions_title"))
        .accessibilityIdentifier("composer.attachment")
    }

    @ViewBuilder
    private var turnActions: some View {
        let hasDraft = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        HStack(spacing: 0) {
            ordinaryMicButton
            if isCancelling || slashCommandPending {
                ProgressView()
                    .tint(t.text3)
                    .frame(width: 44, height: 44)
                    .accessibilityLabel(isCancelling ? "composer_stopping" : "slash_command_running")
            } else if hasDraft && !showsDictationBar {
                let canSubmit = canSubmitDraft
                // Desktop gives a drafted message precedence over Stop so
                // users can queue text while a turn is running.
                Button(action: send) {
                    ComposerTurnActionIcon(action: .send)
                }
                .buttonStyle(ComposerActionButtonStyle())
                .accessibilityLabel(streaming ? "composer_queue" : "composer_send")
                .accessibilityIdentifier("composer.send")
                .disabled(!canSubmit)
                .opacity(canSubmit ? 1 : 0.45)
            } else if streaming || showDiscardRecovery {
                Button(action: onStop) {
                    ComposerTurnActionIcon(action: .stop)
                }
                .buttonStyle(ComposerActionButtonStyle())
                .accessibilityLabel(showDiscardRecovery ? "composer_discard_recovery" : "composer_stop")
                .accessibilityIdentifier(showDiscardRecovery ? "composer.discard-recovery" : "composer.stop")
                .disabled(showDiscardRecovery && !sendEnabled)
            } else if showsFlowMode && !showsDictationBar {
                if !hasGlobalVoiceFlow, let engine = recordingEngine, !engine.isSideChat, draft.isEmpty,
                   attachment == nil, visualizationChip == nil, sendEnabled,
                   AudioPromptDraft.supports(activeModelId) || NativeVoiceTarget.current != nil {
                    AudioPromptButton(engine: engine, reference: activeModelId)
                        .id(historySessionKey + "/" + activeModelId)
                }
                flowModeButton
            }
        }
        .fixedSize(horizontal: true, vertical: false)
        .opacity(sendEnabled || showsDictationBar ? 1 : 0.45)
    }

    private var modelChip: some View {
        Button {
            inputFocused = false
            modelOpen = true
        } label: {
            Group {
                if fastModePending {
                    ProgressView().controlSize(.small)
                } else {
                    Image("CodexBrain")
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 20, height: 20)
                        .foregroundStyle(t.text2)
                        .overlay(alignment: .topTrailing) {
                            if fastModeEnabled && supportsFastMode {
                                Image(systemName: "bolt.fill")
                                    .font(.system(size: 8, weight: .semibold))
                                    .foregroundStyle(t.accent)
                                    .frame(width: 12, height: 12)
                                    .background(t.composerBg, in: Circle())
                                    .offset(x: 4, y: -4)
                                    .accessibilityIdentifier("composer.fast-mode")
                            }
                        }
                }
            }
            .frame(width: 44, height: 44)
        }
        .buttonStyle(ComposerActionButtonStyle())
        .accessibilityLabel(String(localized: "composer_model_and_effort"))
        .accessibilityValue("\(chipLabel), \(reasoningLabel)" + (fastModeEnabled && supportsFastMode ? ", " + String(localized: "composer_fast_mode_on") : ""))
        .accessibilityIdentifier("composer.model")
    }

    @ViewBuilder
    private var contextWindow: some View {
        if let snapshot = ComposerContextUsage(usage: contextUsage, capacity: availableModelDetails[activeModelId]?.contextBudget?.effectiveInputBudget) {
            ComposerContextWindow(snapshot: snapshot, details: availableModelDetails[activeModelId])
        }
    }

    private var permissionChip: some View {
        Button { inputFocused = false; controlsOpen = true } label: {
            Label(permissionLabel, systemImage: effectivePermissionMode == "bypassPermissions"
                  ? "exclamationmark.shield" : "checkmark.shield")
                .labelStyle(.iconOnly)
                .font(.system(size: 18, weight: .regular))
                .foregroundStyle(effectivePermissionMode == "bypassPermissions" ? .orange : t.text2)
                .overlay(alignment: .topTrailing) {
                    if planMode?.wrappedValue == true {
                        Image(systemName: "lightbulb.fill")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(t.accent)
                            .background(t.composerBg, in: Circle())
                            .offset(x: 6, y: -3)
                    }
                }
                .frame(width: 44, height: 44)
        }
        .buttonStyle(ComposerActionButtonStyle())
        .disabled(controlsPending)
        .accessibilityLabel(String(localized: "settings_permission_mode_title"))
        .accessibilityValue(permissionLabel + (planMode?.wrappedValue == true ? ", " + String(localized: "chat_plan_title") : ""))
        .accessibilityIdentifier("composer.controls")
    }

    /// Model and voice actions share one trailing group, with 44pt hit areas.
    private var toolbar: some View {
        HStack(spacing: 0) {
            if showsDictationBar {
                DictationControls(meter: voiceInputMeter, phase: voiceCapturePhase,
                                  cancelling: cancellingHold, onCancel: onMicHoldCancel)
                    .padding(.trailing, 8)
            } else {
                attachmentButton
                if showsPermissionChip { permissionChip }
                Spacer(minLength: 4)
                contextWindow
                modelChip
            }
            // Preserve the original gesture host during a hold. Replacing
            // this button on touch-down would lose the matching release.
            turnActions
        }
    }

    private var supportsFastMode: Bool {
        availableModelDetails[activeModelId]?.supportsFastMode == true
    }

    private var reasoningLabel: String {
        ModelDetailFormat.reasoningIdentifierLabel(reasoningSelection, fallback: reasoningSelection.capitalized)
    }

    private var permissionLabel: String {
        ModelDetailFormat.permissionModeLabel(effectivePermissionMode)
    }

    private var currentSelection: NSRange? {
        guard selectionDraft == DraftDisplayText(text: draft) else { return nil }
        return composerSelection
    }

    private var dictationSelection: DictationSelection {
        DictationSelection(range: currentSelection, update: recordComposerSelection)
    }

    private func recordComposerSelection(_ text: String, _ range: NSRange?) {
        selectionDraft = DraftDisplayText(text: text)
        composerSelection = range
    }

    private func openMentionSearch(_ trigger: ActiveComposerMention, owner: ComposerMentionOwner, query: String) {
        menuMention = (owner, DraftDisplayText(text: draft), trigger)
        mentionSearch = query
        highlightedMentionID = nil
        inputFocused = false
    }

    private var activeMention: ActiveComposerMention? {
        guard sendEnabled, let owner = recordingEngine?.composerMentionOwner else { return nil }
        if let menuMention, menuMention.owner == owner, menuMention.draft == DraftDisplayText(text: draft) {
            return ActiveComposerMention(start: menuMention.trigger.start, end: menuMention.trigger.end, query: mentionSearch)
        }
        guard inputFocused, dismissedSlashDraft != draft, draft.contains("@"),
              let range = currentSelection, range.length == 0 else { return nil }
        return ActiveComposerMention.find(in: draft, caret: range.location)
    }

    private func mentionEntries(_ mention: ActiveComposerMention, owner: ComposerMentionOwner) -> [ComposerMention] {
        let query = mention.query.trimmingCharacters(in: .whitespacesAndNewlines)
        var entries = [ComposerMention]()
        if !mentionFilesOnly {
            entries.append(.init(kind: .files, name: String(localized: "composer_mentions_files")))
            entries.append(.init(kind: .attach, name: String(localized: "composer_add_attachment")))
            if slashCommands.contains(where: { $0.name == "goal" && !$0.hidden }) {
                let prefix = (draft as NSString).substring(to: mention.start)
                let allowed = !streaming && attachment == nil && visualizationChip == nil
                    && !prefix.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("@")
                entries.append(.init(kind: .goal, name: String(localized: "composer_mentions_goal"),
                                     detail: "/goal", enabled: allowed))
            }
            if let planMode {
                entries.append(.init(kind: .plan, name: String(localized: "composer_mentions_plan"), detail: "/plan",
                                     enabled: !streaming && !controlsPending && !planMode.wrappedValue))
            }
            if mentionCatalog?.owner == owner { entries += mentionCatalog?.entries ?? [] }
            entries = entries.filter { $0.matches(query) }
        }
        if (mentionFilesOnly || !query.isEmpty), mentionFiles?.owner == owner, mentionFiles?.query == query {
            entries += mentionFiles?.entries ?? []
        }
        return entries
    }

    @ViewBuilder
    private func mentionPanel(_ mention: ActiveComposerMention) -> some View {
        if let engine = recordingEngine, let owner = engine.composerMentionOwner {
            let query = mention.query.trimmingCharacters(in: .whitespacesAndNewlines)
            let filesQuery: String? = mentionFilesOnly || !query.isEmpty ? query : nil
            let entries = mentionEntries(mention, owner: owner)
            let selected = entries.first { $0.id == highlightedMentionID } ?? entries.first
            let loading = (!mentionFilesOnly && mentionCatalog?.owner != owner)
                || (filesQuery != nil && (mentionFiles?.owner != owner || mentionFiles?.query != query))
            ComposerMentionPanel(entries: entries, selectedID: selected?.id, loading: loading,
                                 onSelect: { acceptMention($0, mention: mention, owner: owner) },
                                 onDismiss: { menuMention = nil; dismissedSlashDraft = draft },
                                 search: menuMention == nil ? nil : $mentionSearch)
                .task(id: owner) {
                    let items = await engine.composerMentionCatalog(for: owner)
                    guard !Task.isCancelled, engine.composerMentionOwner == owner else { return }
                    mentionCatalog = (owner, items)
                }
                .task(id: MentionFileSearch(owner: owner, query: filesQuery)) {
                    guard let filesQuery else { mentionFiles = nil; return }
                    do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
                    let files = WorkspaceDirectoryRepository()
                    let items = try? await files.mentionFiles(cwd: owner.workspace.cwd, query: filesQuery)
                    guard !Task.isCancelled, engine.composerMentionOwner == owner else { return }
                    mentionFiles = (owner, filesQuery, items ?? [])
                }
                .onChange(of: mention.start) { _, _ in mentionFilesOnly = false }
                .onDisappear {
                    menuMention = nil
                    mentionFilesOnly = false
                    mentionCatalog = nil
                    mentionFiles = nil
                    highlightedMentionID = nil
                }
        }
    }

    private struct MentionFileSearch: Equatable {
        let owner: ComposerMentionOwner
        let query: String?
    }

    private func acceptMention(_ entry: ComposerMention, mention: ActiveComposerMention, owner: ComposerMentionOwner) {
        guard recordingEngine?.composerMentionOwner == owner, activeMention == mention, entry.enabled,
              mentionEntries(mention, owner: owner).contains(entry) else { return }
        if entry.kind == .files {
            mentionFilesOnly = true
            openMentionSearch(mention, owner: owner, query: "")
            return
        }
        menuMention = nil
        let source = draftSourceCodeUnits.flatMap {
            PromptSuggestionDraftSource.displayCodeUnits(for: $0) == Array(draft.utf16) ? $0 : nil
        }
        let edited = mention.insert(entry, in: source ?? Array(draft.utf16))
        let display = String(decoding: edited.units, as: UTF16.self)
        selectedSlashCommand = nil
        dismissedSlashDraft = display
        draft = display
        recordComposerSelection(display, NSRange(location: edited.caret, length: 0))
        if source != nil {
            draftSourceCodeUnits = edited.units
            draftSourceDisplayCodeUnits = Array(display.utf16)
        } else { clearDraftSourceCodeUnits() }
        onDismissCommandResult()
        switch entry.kind {
        case .attach: onCameraClick()
        case .plan: planMode?.wrappedValue = true
        default: inputFocused = true
        }
    }

    private func moveCompletionHighlight(_ delta: Int) {
        guard let mention = activeMention, let owner = recordingEngine?.composerMentionOwner else {
            return moveSlashHighlight(delta)
        }
        let entries = mentionEntries(mention, owner: owner)
        guard !entries.isEmpty else { return }
        let index = entries.firstIndex { $0.id == highlightedMentionID } ?? 0
        highlightedMentionID = entries[min(entries.count - 1, max(0, index + delta))].id
    }

    private func completeHighlightedEntry() {
        guard let mention = activeMention, let owner = recordingEngine?.composerMentionOwner else {
            return completeHighlightedSlash()
        }
        let entries = mentionEntries(mention, owner: owner)
        if let entry = entries.first(where: { $0.id == highlightedMentionID }) ?? entries.first {
            acceptMention(entry, mention: mention, owner: owner)
        }
    }

    private var slashSuggestions: [SlashCommandSuggestion] {
        guard slashCommandsLoaded else { return [] }
        return SlashCommandMatcher.suggestions(for: draft, catalog: slashCommands)
    }

    private func highlightedSlash(in suggestions: [SlashCommandSuggestion]) -> SlashCommandSuggestion? {
        return suggestions.first { $0.id == highlightedSlashID } ?? suggestions.first
    }

    private func moveSlashHighlight(_ delta: Int) {
        let suggestions = slashSuggestions
        guard !suggestions.isEmpty else { return }
        let index = suggestions.firstIndex { $0.id == highlightedSlashID } ?? 0
        highlightedSlashID = suggestions[min(suggestions.count - 1, max(0, index + delta))].id
    }

    private func completeHighlightedSlash() {
        if let suggestion = highlightedSlash(in: slashSuggestions) { acceptSlashCommand(suggestion.command) }
    }

    private var isWaitingForSlashCatalog: Bool {
        ComposerSubmissionPolicy.isWaitingForSlashCatalog(
            draft: draft,
            slashCommandsLoaded: slashCommandsLoaded
        )
    }

    private var canSubmitDraft: Bool {
        let command = SlashCommandMatcher.controlCommand(for: draft, catalog: slashCommands)
        if command != nil, attachment != nil || visualizationChip != nil { return false }
        if case .fast = command, fastModePending { return false }
        if command != nil && streaming { return false }
        return sendEnabled
            && !isWaitingForSlashCatalog
            && !(streaming
                && !draft.drop(while: { $0.isWhitespace }).prefix(while: { !$0.isWhitespace })
                    .elementsEqual("/compact", by: { $0.lowercased() == String($1) })
                && !SlashCommandMatcher.isGoalClear(draft)
                && SideChatCommand.input(draft) == nil
                && slashCommandsLoaded
                && SlashCommandMatcher.exactCommand(
                    in: draft.trimmingCharacters(in: .whitespacesAndNewlines),
                    catalog: slashCommands
                ) != nil)
            && !showDiscardRecovery
    }

    private var selectedSlashCommandForDraft: ConversationSlashCommand? {
        guard let selectedSlashCommand,
              slashCommands.contains(where: { $0.id == selectedSlashCommand.id }),
              let token = SlashCommandMatcher.commandToken(in: draft),
              selectedSlashCommand.matchesExactToken(token)
        else { return nil }
        return selectedSlashCommand
    }

    private func acceptSlashCommand(_ command: ConversationSlashCommand) {
        let accepted = SlashCommandMatcher.completedInput(for: command, in: draft)
        selectedSlashCommand = command
        draft = accepted
        dismissedSlashDraft = accepted
        inputFocused = true
    }

    private func recordSuggestionPresentation() {
        guard promptSuggestion != nil, shownSuggestionKey != suggestionTurnKey,
              rejectedSuggestionKey != suggestionTurnKey else { return }
        if visibleSuggestion != nil {
            shownSuggestionKey = suggestionTurnKey
            onSuggestionFeedback("shown")
        } else {
            rejectedSuggestionKey = suggestionTurnKey
            onSuggestionFeedback("dismissed")
        }
    }

    private var visibleSuggestion: String? {
        guard rejectedSuggestionKey != suggestionTurnKey, draft.isEmpty, !streaming, sendEnabled, attachment == nil,
              visualizationChip == nil else { return nil }
        return promptSuggestion
    }

    private func acceptSuggestion() {
        guard let suggestion = visibleSuggestion else { return }
        onSuggestionFeedback("accepted")
        let sourceCodeUnits = promptSuggestionSourceCodeUnits.flatMap { sourceUnits in
            PromptSuggestionDraftSource.displayCodeUnits(for: sourceUnits) == Array(suggestion.utf16)
                ? sourceUnits
                : nil
        }
        draft = suggestion
        if let sourceCodeUnits {
            draftSourceCodeUnits = sourceCodeUnits
            draftSourceDisplayCodeUnits = Array(suggestion.utf16)
        } else {
            clearDraftSourceCodeUnits()
        }
        inputFocused = true
    }

    private func updateDraftSourceCodeUnits(for display: String) {
        guard let sourceCodeUnits = draftSourceCodeUnits,
              let previousDisplayCodeUnits = draftSourceDisplayCodeUnits else { return }
        let newDisplayCodeUnits = Array(display.utf16)
        // An external edit (for example, a completed voice capture) may have
        // updated the source and display together before this observer runs.
        if PromptSuggestionDraftSource.displayCodeUnits(for: sourceCodeUnits) == newDisplayCodeUnits {
            draftSourceDisplayCodeUnits = newDisplayCodeUnits
            return
        }
        guard let updatedSourceCodeUnits = PromptSuggestionDraftSource.applyingEdit(
            sourceCodeUnits: sourceCodeUnits,
            previousDisplayCodeUnits: previousDisplayCodeUnits,
            newDisplayCodeUnits: newDisplayCodeUnits
        ) else {
            clearDraftSourceCodeUnits()
            return
        }
        if updatedSourceCodeUnits == newDisplayCodeUnits {
            clearDraftSourceCodeUnits()
        } else {
            draftSourceCodeUnits = updatedSourceCodeUnits
            draftSourceDisplayCodeUnits = newDisplayCodeUnits
        }
    }

    private func synchronizeDraftSourceCodeUnits() {
        guard let sourceCodeUnits = draftSourceCodeUnits else {
            draftSourceDisplayCodeUnits = nil
            return
        }
        let displayCodeUnits = Array(draft.utf16)
        guard PromptSuggestionDraftSource.displayCodeUnits(for: sourceCodeUnits) == displayCodeUnits else {
            clearDraftSourceCodeUnits()
            return
        }
        draftSourceDisplayCodeUnits = displayCodeUnits
    }

    private func clearDraftSourceCodeUnits() {
        draftSourceCodeUnits = nil
        draftSourceDisplayCodeUnits = nil
    }

    private func send() {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !showDiscardRecovery,
              !isCancelling,
              !slashCommandPending,
              canSubmitDraft
        else { return }
        if slashCommandsLoaded, dismissedSlashDraft != draft,
           SlashCommandMatcher.shouldAcceptSuggestion(for: draft, catalog: slashCommands),
           let suggestion = highlightedSlash(in: slashSuggestions) {
            acceptSlashCommand(suggestion.command)
            return
        }
        if !streaming, attachment == nil, visualizationChip == nil,
           let command = SlashCommandMatcher.controlCommand(for: draft, catalog: slashCommands) {
            switch applyControlCommand(command) {
            case .engine: break
            case .blocked: return
            case .handled:
                onLocalCommandSubmission(draft)
                selectedSlashCommand = nil
                clearDraftSourceCodeUnits()
                draft = ""
                dismissedSlashDraft = nil
                return
            }
        }
        let sourceCodeUnits = draftSourceCodeUnits
        guard onSend(draft, sourceCodeUnits, selectedSlashCommandForDraft) else { return }
        selectedSlashCommand = nil
        if clearsDraftOnSend {
            clearDraftSourceCodeUnits()
            draft = ""
        }
        dismissedSlashDraft = nil
    }

    private enum CommandDisposition { case engine, blocked, handled }

    private func applyControlCommand(_ command: SlashCommandMatcher.ControlCommand) -> CommandDisposition {
        onDismissCommandResult()
        switch command {
        case .model, .effort:
            inputFocused = false
            showEffortOptions = command == .effort
            modelOpen = true
        case .permissions:
            guard showsPermissionChip else { return .engine }
            inputFocused = false
            controlsOpen = true
        case .fast(let requested):
            guard showsFastMode, supportsFastMode, !fastModePending else { return .engine }
            onSetFastMode(requested ?? !fastModeEnabled)
        case .help, .copy, .settings, .plugins, .appearance, .theme, .usage:
            guard let onRunUtility else { return .engine }
            let submitted = onRunUtility(command, draft)
            if case .usage = command {
                // Preserve all source units and show the error even after a multiline slash token.
                dismissedSlashDraft = draft
                return .blocked
            }
            guard submitted else { return .blocked }
        }
        return .handled
    }
}

enum ComposerSubmissionPolicy {
    static func isWaitingForSlashCatalog(draft: String, slashCommandsLoaded: Bool) -> Bool {
        !slashCommandsLoaded
            && draft.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
    }
}

/// The shared input card. Callers supply the editor and the controls
/// appropriate to the conversation they are composing in.
struct ComposerInputSurface<Content: View>: View {
    @Environment(\.theme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast
    let focused: Bool
    @ViewBuilder let content: Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        VStack(alignment: .leading, spacing: 6) { content }
            .padding(.horizontal, 10).padding(.top, 12).padding(.bottom, 6)
            .background {
                if reduceTransparency || contrast == .increased {
                    shape.fill(theme.composerBg)
                } else {
                    shape.fill(.regularMaterial)
                    shape.fill(theme.composerBg.opacity(0.82))
                }
                if focused { shape.fill(theme.accent.opacity(0.06)) }
            }
            .overlay {
                if contrast == .increased {
                    shape.strokeBorder(theme.text, lineWidth: 1).allowsHitTesting(false)
                }
            }
            .shadow(color: .black.opacity(theme.isDark ? 0.12 : 0.04), radius: 12, y: 4)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: focused)
    }
}

struct ComposerActionButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.rect)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1)
            .opacity(configuration.isPressed ? 0.86 : 1)
            .animation(configuration.isPressed || reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 1), value: configuration.isPressed)
    }
}

struct ComposerTurnActionIcon: View {
    enum Action { case voice, send, stop }
    @Environment(\.theme) private var theme
    let action: Action

    var body: some View {
        let ink: Color = theme.isDark ? .black : .white
        let fill: Color = theme.isDark ? .white : .black
        Canvas { context, size in
            // Same 32-unit artwork as the shared desktop and web composer.
            context.scaleBy(x: size.width / 32, y: size.height / 32)
            var path = Path()
            switch action {
            case .voice:
                for (index, height) in [CGFloat(4), 12, 8, 3].enumerated() {
                    let x = CGFloat(10 + 4 * index)
                    path.move(to: CGPoint(x: x, y: 16 - height / 2))
                    path.addLine(to: CGPoint(x: x, y: 16 + height / 2))
                }
                context.stroke(path, with: .color(ink), style: StrokeStyle(lineWidth: 1.7, lineCap: .round))
            case .send:
                path.move(to: CGPoint(x: 16, y: 22))
                path.addLine(to: CGPoint(x: 16, y: 10))
                path.move(to: CGPoint(x: 10.75, y: 15.25))
                path.addLine(to: CGPoint(x: 16, y: 10))
                path.addLine(to: CGPoint(x: 21.25, y: 15.25))
                context.stroke(path, with: .color(ink), style: StrokeStyle(lineWidth: 1.25, lineCap: .round, lineJoin: .round))
            case .stop:
                let square = CGRect(x: 11, y: 11, width: 10, height: 10)
                context.fill(Path(roundedRect: square, cornerRadius: 1.5), with: .color(ink))
            }
        }
        .frame(width: 36, height: 36)
        .background(action == .stop ? Color(white: theme.isDark ? 0.9 : 0.11) : fill, in: Circle())
    }
}

// MARK: - Attachment thumbnail chip

private struct AttachmentThumb: View {
    @Environment(\.theme) private var t
    @Environment(\.colorSchemeContrast) private var contrast
    @State private var preview = false
    let attachment: ComposerAttachment
    let onRemove: () -> Void

    var body: some View {
        let dimensions = Text("\(attachment.width) × \(attachment.height)")
        HStack(spacing: 10) {
            #if canImport(UIKit)
                Button { preview = true } label: {
                    let shape = RoundedRectangle(cornerRadius: 10)
                    Image(uiImage: attachment.image)
                        .resizable()
                        .scaledToFit()
                        .padding(3)
                        .frame(width: 96, height: 64)
                        .background(t.surface, in: shape)
                        .clipShape(shape)
                        .overlay {
                            shape.strokeBorder(t.borderStrong, lineWidth: contrast == .increased ? 1 : 0.5)
                                .allowsHitTesting(false)
                        }
                }
                .accessibilityLabel("chat_preview_attached_image")
                .accessibilityValue(dimensions)
                .accessibilityIdentifier("composer.image.preview")
                .fullScreenCover(isPresented: $preview) {
                    NativeImagePreview(
                        source: "data:\(attachment.mediaType);base64,\(attachment.base64)",
                        mediaType: attachment.mediaType,
                        fallbackImage: attachment.image
                    )
                }
            #endif

            VStack(alignment: .leading, spacing: 2) {
                Text("chat_attached_image")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(t.text2)
                dimensions
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(t.text3)
            }
            #if canImport(UIKit)
                .accessibilityHidden(true)
            #endif

            Spacer(minLength: 0)

            Button(action: onRemove) {
                LXIcon(name: .x, size: 12, color: t.text2, stroke: 2)
                    .frame(width: 28, height: 28)
                    .background(t.surfaceHover, in: Circle())
            }
            .accessibilityLabel("composer_remove_attachment")
            .accessibilityIdentifier("composer.image.remove")
        }
        .buttonStyle(ComposerActionButtonStyle())
        .padding(.horizontal, 4).padding(.vertical, 2)
    }
}

/// Matches Desktop's latest input footprint, including both cache counters.
struct ComposerContextUsage: Equatable {
    let used: UInt64
    let capacity: UInt64
    var fraction: Double { min(1, Double(used) / Double(capacity)) }
    var percent: Int { Int((fraction * 100).rounded()) }

    init?(usage: ConversationUsageSnapshot?, capacity: UInt64?) {
        guard let usage, let capacity, capacity > 0 else { return nil }
        let (inputAndRead, readOverflow) = usage.inputTokens.addingReportingOverflow(usage.cacheReadTokens)
        let (used, writeOverflow) = inputAndRead.addingReportingOverflow(usage.cacheCreationTokens)
        guard !readOverflow, !writeOverflow else { return nil }
        self.used = used
        self.capacity = capacity
    }
}

private struct ComposerContextWindow: View {
    @Environment(\.theme) private var t
    let snapshot: ComposerContextUsage
    let details: ModelRuntimeDetails?
    @State private var showsDetails = false

    private var summary: String {
        String(localized: "composer_context_summary \(snapshot.percent) \(100 - snapshot.percent)")
    }
    private var tokens: String {
        String(localized: "composer_context_tokens \(ModelDetailFormat.tokenCount(snapshot.used)) \(ModelDetailFormat.tokenCount(snapshot.capacity))")
    }

    private func contextPolicyLabel(_ policy: String) -> String {
        switch policy {
        case "long": return String(localized: "composer_context_policy_long")
        case "custom": return String(localized: "composer_context_policy_custom")
        default: return String(localized: "composer_context_policy_auto")
        }
    }

    var body: some View {
        Button { showsDetails = true } label: {
            ZStack {
                Circle().stroke(t.border, lineWidth: 3)
                if snapshot.used > 0 {
                    Circle().trim(from: 0, to: snapshot.fraction)
                        .stroke(t.text3, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                }
            }
            .frame(width: 16, height: 16)
            .frame(width: 44, height: 44)
            .contentShape(.rect)
        }
        .buttonStyle(ComposerActionButtonStyle())
        .accessibilityLabel(String(localized: "composer_context_title"))
        .accessibilityValue("\(summary). \(tokens)")
        .accessibilityIdentifier("composer.context-window")
        .popover(isPresented: $showsDetails) {
            VStack(alignment: .leading, spacing: 6) {
                Text("composer_context_title").fontWeight(.semibold)
                Text(summary)
                Text(tokens)
                Text("composer_context_budget_note")
                if let policy = details?.contextBudget?.policy {
                    Text(String(localized: "composer_context_policy \(contextPolicyLabel(policy))"))
                }
                if let maximum = details?.contextWindowTokens {
                    Text(String(localized: "composer_context_model_max \(ModelDetailFormat.tokenCount(maximum))"))
                }
                if let boundary = details?.contextBudget?.standardPriceInputTokens {
                    Text(String(localized: "composer_context_long_price \(boundary.formatted())"))
                }
            }
            .font(.callout)
            .padding()
            .presentationCompactAdaptation(.popover)
        }
    }
}

extension Composer {
    func preserveConversationDraft() -> Composer {
        var copy = self
        copy.clearsDraftOnSend = false
        return copy
    }
}

struct AudioPromptBinding: Decodable, Equatable {
    let sessionId: String
    let profileId: String
    var accountScope: String? = nil

    var pin: String? { accountScope == "unbound" ? nil : accountScope }

    static func replyMessage(_ error: Error) -> String? {
        if error is CancellationError { return nil }
        if let failure = error as? AudioServiceFailure {
            switch failure {
            case .cancelled: return nil
            case .nativeFailure(let message):
                if let issue = AudioAccountIssue.displayedIssue(message) { return issue.message }
            default: break
            }
        }
        return String(localized: "audio_reply_failed")
    }
}

struct AudioPromptDraft {
    let binding: AudioPromptBinding
    let reference: String
    let question: String
    let wave: Data

    static func supports(_ reference: String) -> Bool {
        let id = String(reference.split(separator: "/").last ?? "")
        return ["gpt-audio", "gpt-audio-1.5", "glm-4-voice", "qwen3.5-omni-plus", "qwen3.5-omni-flash"].contains(id)
            || id.range(of: #"^gemini-(2[.]5-(flash(-lite)?|pro)|3-flash-preview|3[.]1-(flash-lite|pro-preview)|3[.][5-8]-flash(-lite)?|4-(argon|carbon|hydrogen)|flash(-lite)?-latest)$"#, options: .regularExpression) != nil
    }

    @MainActor static func valid(_ data: Data) -> Bool {
        guard (46...640044).contains(data.count),
              let canonical = try? IOSPcmPlayback.wave(pcm: Data(data.dropFirst(44)), sampleRateHz: 16000, maximumBytes: 640000)
        else { return false }
        return canonical == data
    }
}

private struct AudioPromptButton: View {
    let engine: EngineConversationSource
    let reference: String
    @State private var open = false

    var body: some View {
        Button { open = true } label: { Image(systemName: "waveform.badge.plus") }
            .buttonStyle(ComposerActionButtonStyle())
            .accessibilityLabel(Text(AudioPromptDraft.supports(reference) ? LocalizedStringKey("audio_send_chat") : LocalizedStringKey("audio_native_reply")))
            .sheet(isPresented: $open) { AudioPromptSheet(engine: engine, reference: reference) }
    }
}

private struct AudioPromptSheet: View {
    let engine: EngineConversationSource
    let reference: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scene
    @State private var chatVoice = false
    private var chatModel: String { String(reference.split(separator: "/").last ?? "") }
    @State private var native: NativeVoiceTarget?
    @State private var spoken = false
    @State private var waiting = false
    @State private var replyFailure: String?
    @State private var target: AudioPromptBinding?
    @State private var question = ""
    @State private var clip: Data?
    @State private var player = IOSPcmPlayback(coordinator: .shared)
    @State private var busy = false
    @State private var failed = false
    @State private var importing = false
    @State private var operation: Task<Void, Never>?

    private func select(_ data: Data) {
        clip = AudioPromptDraft.valid(data) ? data : nil
        failed = clip == nil
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if native != nil && AudioPromptDraft.supports(reference) {
                        Toggle("audio_independent", isOn: $spoken).disabled(busy || !question.isEmpty || chatVoice)
                    }
                    if !spoken && ["gpt-audio", "gpt-audio-1.5", "glm-4-voice", "qwen3.5-omni-plus", "qwen3.5-omni-flash"].contains(chatModel) {
                        Toggle(isOn: $chatVoice) { Text("audio_native_reply"); Text(verbatim: chatModel) }.disabled(busy)
                    }
                    if spoken, let native {
                        Text(verbatim: native.profile + " · " + native.model)
                        Text("audio_independent_notice").font(.footnote)
                    } else {
                        Text([target?.profileId, reference].compactMap { $0 }.joined(separator: " · "))
                        Text(chatVoice ? LocalizedStringKey("audio_independent_notice") : LocalizedStringKey("audio_chat_disclosure")).font(.footnote)
                        if reference.split(separator: "/").last == "glm-4-voice" {
                            Text("audio_chat_no_tools").font(.footnote)
                        }
                        TextField("audio_optional_question", text: $question, axis: .vertical)
                            .onChange(of: question) { _, value in question = String(value.prefix(4096)) }
                    }
                    Text(verbatim: "WAV · PCM16 · 16 kHz · ≤ 20 s").font(.footnote)
                }
                Section {
                    TeamVoiceButton(disabled: target == nil || busy, limitSeconds: 20,
                                    onBusy: { busy = $0 }, onFile: { select($0.data) })
                    Button("WAV") { importing = true }.disabled(busy)
                    if let clip {
                        Button {
                            busy = true
                            operation = Task {
                                defer { busy = false }
                                do {
                                    let claim = try VoiceInteractionOwnership.shared.acquireMedia()
                                    defer { VoiceInteractionOwnership.shared.releaseMedia(claim) }
                                    _ = try await player.play(pcm: Data(clip.dropFirst(44)), sampleRateHz: 16000, maximumBytes: 640000)
                                } catch { failed = true }
                            }
                        } label: {
                            HStack {
                                Text("voice_preview")
                                Text(verbatim: String(format: "%.1f s", Double(clip.count - 44) / 32000))
                            }
                        }.disabled(busy)
                    }
                    if waiting { ProgressView("audio_reply_waiting") }
                    if let replyFailure { Text(verbatim: replyFailure).foregroundStyle(.red) }
                    if failed { Text("audio_clip_error").foregroundStyle(.red) }
                }
                Button(spoken || chatVoice ? LocalizedStringKey("audio_native_reply") : LocalizedStringKey("audio_send_chat")) {
                    guard let clip, let target else { return }
                    busy = true
                    if spoken || chatVoice {
                        guard let native = chatVoice ? NativeVoiceTarget(profile: target.profileId, model: chatModel, voice: nil, revision: AudioConfigurationStore.shared.revision, question: question, accountScope: target.pin) : native else { busy = false; return }
                        waiting = true
                        replyFailure = nil
                        operation = Task {
                            defer { busy = false; waiting = false }
                            do {
                                let reply = try await engine.nativeVoiceReply(binding: target, target: native, wave: clip)
                                try Task.checkCancellation()
                                guard await engine.recordingBinding() == target,
                                      engine.isCurrentVoiceTarget(target, native),
                                      IOSAudioProviderService.shared.acceptsScope(reply.scope, profile: native.profile)
                                else { throw CancellationError() }
                                try Task.checkCancellation()
                                waiting = false
                                let claim = try VoiceInteractionOwnership.shared.acquireMedia()
                                defer { VoiceInteractionOwnership.shared.releaseMedia(claim) }
                                _ = try await player.play(pcm: reply.pcm, sampleRateHz: 24000, maximumBytes: 8388608)
                                dismiss()
                            } catch {
                                guard !Task.isCancelled, await engine.recordingBinding() == target,
                                      engine.isCurrentVoiceTarget(target, native) else { return }
                                replyFailure = AudioPromptBinding.replyMessage(error)
                            }
                        }
                        return
                    }
                    let draft = AudioPromptDraft(binding: target, reference: reference,
                        question: question.trimmingCharacters(in: .whitespacesAndNewlines), wave: clip)
                    operation = Task {
                        defer { busy = false }
                        if await engine.sendRecording(draft) { dismiss() } else { failed = true }
                    }
                }.disabled(busy || target == nil || clip == nil || question.utf16.count > 4096)
            }
            .navigationTitle(spoken ? LocalizedStringKey("audio_independent") : LocalizedStringKey("audio_send_chat"))
            .toolbar { Button("common_cancel") { dismiss() } }
        }
        .task {
            native = NativeVoiceTarget.current
            spoken = !AudioPromptDraft.supports(reference)
            target = await engine.recordingBinding()
            failed = target == nil
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.wav]) { result in
            do {
                let url = try result.get()
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                let file = try FileHandle(forReadingFrom: url)
                defer { try? file.close() }
                select(try file.read(upToCount: 640045) ?? Data())
            } catch { clip = nil; failed = true }
        }
        .onChange(of: scene) { _, phase in if phase == .background { dismiss() } }
        .onDisappear { operation?.cancel(); player.stop(); clip = nil }
    }
}

struct NativeVoiceTarget: Equatable {
    let profile: String
    let model: String
    let voice: String?
    let revision: UInt64
    var workspaceId: String? = nil
    var question: String? = nil
    var accountScope: String? = nil

    @MainActor static var current: NativeVoiceTarget? {
        let store = AudioConfigurationStore.shared
        let pref = store.configuration.conversation
        let service = IOSAudioProviderService.shared
        guard pref.mode == "realtime", ["turn_based", "interruptible"].contains(pref.interaction),
              let cap = service.realtimeCapability, cap.supported, cap.readiness == "ready", cap.accountIssue == nil,
              let profile = service.profileID(for: pref.cloud),
              let model = pref.cloud.modelId ?? cap.modelID,
              cap.models.contains(model),
              pref.voice.map({ $0.modelId == model && $0.profileId == profile }) ?? true
        else { return nil }
        return Self(profile: profile, model: model, voice: pref.voice?.id, revision: store.revision, workspaceId: pref.cloud.workspaceId,
                    accountScope: profile.hasPrefix("account.") ? cap.accountScope : nil)
    }

    static func input(_ wave: Data, rate: Int) throws -> Data {
        guard rate == 16000 || rate == 24000, wave.count > 44, wave.count <= 640044, wave.count.isMultiple(of: 2)
        else { throw AudioServiceFailure.invalidRequest }
        let pcm = Data(wave.dropFirst(44))
        if rate == 16000 { return pcm }
        let samples = pcm.count / 2
        var result = Data(capacity: samples * 3)
        pcm.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            func sample(_ pos: Int) -> Int {
                Int(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: pos * 2, as: Int16.self)))
            }
            for index in 0..<(samples * 3 / 2) {
                let pos = index * 2 / 3
                let weight = index * 2 % 3
                let value = (sample(pos) * (3 - weight) + sample(min(samples - 1, pos + 1)) * weight) / 3
                var output = Int16(value).littleEndian
                withUnsafeBytes(of: &output) { result.append(contentsOf: $0) }
            }
        }
        return result
    }
}
