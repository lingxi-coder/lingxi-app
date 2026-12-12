import SwiftUI

enum VoiceHoldGesturePolicy {
    static let upwardCancelThreshold: CGFloat = -72

    static func shouldCancel(verticalTranslation: CGFloat) -> Bool {
        verticalTranslation <= upwardCancelThreshold
    }
}

// MARK: - Composer (pill text field + model chip + attach + send/mic)
struct Composer: View {
    @Environment(\.theme) private var t
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var inputFocused: Bool
    @Binding var model: ModelOption
    // The picker is driven exclusively by the engine's curated, provider-qualified
    // refs. Empty means the catalog is still loading; no mock rows are invented.
    // `model` remains in the view API for compatibility with its existing owner.
    var availableModels: [String] = []
    var availableModelDetails: [String: ModelRuntimeDetails] = [:]
    var usesLocalAccountCatalog = true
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
    var clearsDraftOnSend = true
    var promptSuggestion: String? = nil
    var promptSuggestionSourceCodeUnits: [UInt16]? = nil
    var promptSuggestionNotice: String? = nil
    var suggestionTurnKey: String = ""
    var historySessionKey: String = ""
    var historyMessages: [String] = []
    var onSuggestionFeedback: (String) -> Void = { _ in }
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
    var onMicHoldStart: () -> Void = {}
    var onMicHoldRelease: () -> Void = {}
    var onMicHoldCancel: () -> Void = {}

    // Android exposes ordinary recording and Flow Mode as separate actions. A
    // single mic tap toggles recording; the neighboring waveform opens Flow.
    var onMicTap: () -> Void = {}
    var onFlowModeTap: () -> Void = {}
    var showsFlowMode = true
    var voiceCapturePhase: VoiceCapturePhase = .idle
    var voiceInteractionMode: VoiceInteractionMode? = nil

    /// Owned by the chat so the session panel can open the same pickers.
    @Binding var modelOpen: Bool
    @Binding var controlsOpen: Bool
    /// Permission controls are independent of conversation mode.
    var showsPermissionChip: Bool = true
    @State private var holding = false
    @State private var cancellingHold = false
    @State private var suppressMicTap = false
    @State private var dismissedSlashDraft: String?

    init(
        model: Binding<ModelOption>,
        availableModels: [String] = [],
        availableModelDetails: [String: ModelRuntimeDetails] = [:],
        usesLocalAccountCatalog: Bool = true,
        activeModelId: String = "",
        activeModelDisplay: String? = nil,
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
        onMicHoldStart: @escaping () -> Void = {},
        onMicHoldRelease: @escaping () -> Void = {},
        onMicHoldCancel: @escaping () -> Void = {},
        onMicTap: @escaping () -> Void = {},
        onFlowModeTap: @escaping () -> Void = {},
        showsFlowMode: Bool = true,
        voiceCapturePhase: VoiceCapturePhase = .idle,
        voiceInteractionMode: VoiceInteractionMode? = nil,
        modelOpen: Binding<Bool>,
        controlsOpen: Binding<Bool>,
        showsPermissionChip: Bool = true
    ) {
        self._model = model
        self.availableModels = availableModels
        self.availableModelDetails = availableModelDetails
        self.usesLocalAccountCatalog = usesLocalAccountCatalog
        self.activeModelId = activeModelId
        self.activeModelDisplay = activeModelDisplay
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
        self.voiceCapturePhase = voiceCapturePhase
        self.voiceInteractionMode = voiceInteractionMode
        self._modelOpen = modelOpen
        self._controlsOpen = controlsOpen
        self.showsPermissionChip = showsPermissionChip
    }

    var body: some View {
        VStack(spacing: 0) {
            if shouldShowSlashPanel {
                SlashCommandSuggestionPanel(
                    suggestions: slashSuggestions,
                    isLoading: !slashCommandsLoaded,
                    selectedID: slashSuggestions.first?.id,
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
                    onDismissCommandSurface: commandResult != nil || shouldShowSlashPanel ? {
                        onDismissCommandResult()
                        dismissedSlashDraft = draft
                    } : nil,
                    historySessionKey: historySessionKey,
                    historyMessages: historyMessages
                )
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .onChange(of: Array(draft.utf16)) { _, newDisplayCodeUnits in
                        updateDraftSourceCodeUnits(forDisplayCodeUnits: newDisplayCodeUnits)
                        onDismissCommandResult()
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
                                    .font(.body)
                                    .foregroundStyle(t.text4)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                            .padding(.horizontal, 6).padding(.vertical, 2)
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
        .animation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 1), value: shouldShowSlashPanel)
        // A sheet, not a popover anchored to the chip: the picker's search field
        // raises the keyboard over exactly the space a popover above the
        // composer would occupy, and the system sizes a sheet against the
        // keyboard for us.
        .sheet(isPresented: $modelOpen) {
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
                usesLocalAccountCatalog: usesLocalAccountCatalog)

        }
        .sheet(isPresented: $controlsOpen) {
            ConversationControlsSheet(
                permissionMode: permissionMode,
                effectivePermissionMode: effectivePermissionMode,
                permissionOptions: permissionOptions,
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
                        holding = true
                        cancellingHold = false
                        suppressMicTap = true
                        onMicHoldStart()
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
        onMicTap()
    }

    /// Desktop keeps ordinary recording available while drafting and while a
    /// turn is running. Flow Mode is the only voice affordance gated to idle.
    private var ordinaryMicButton: some View {
        Button(action: handleMicTap) {
            if voiceCapturePhase == .finishing {
                ProgressView()
                    .tint(t.text2)
                    .frame(width: 44, height: 44)
            } else {
                Image(systemName: cancellingHold || isDictationListening ? "stop.fill" : "mic")
                .font(.system(size: 19, weight: .regular))
                .foregroundStyle(cancellingHold ? t.danger
                    : (holding || isDictationListening ? t.accent : t.text2))
                .frame(width: 36, height: 36)
                .background(
                    isDictationListening || holding
                        ? t.accent.tint(0.15)
                        : .clear,
                    in: Circle()
                )
            }
        }
        .buttonStyle(ComposerActionButtonStyle())
        .simultaneousGesture(micHoldGesture)
        .accessibilityLabel(
            isDictationListening ? String(localized: "composer_stop_recording") : String(localized: "composer_record")
        )
        .accessibilityHint("composer_voice_hint")
        .accessibilityIdentifier("composer.voice")
        .disabled(
            !sendEnabled
                || voiceCapturePhase == .finishing
                || voiceInteractionMode == .flow
        )
    }

    private var flowModeButton: some View {
        Button(action: onFlowModeTap) {
            Image(systemName: "waveform")
            .font(.system(size: 18, weight: .medium))
            .foregroundStyle(voiceInteractionMode == .flow ? t.accent : t.text)
            .frame(width: 36, height: 36)
            .background(
                voiceInteractionMode == .flow
                    ? t.accent.tint(0.15)
                    : t.surfaceHover,
                in: Circle()
            )
        }
        .buttonStyle(ComposerActionButtonStyle())
        .accessibilityLabel("composer_flow_mode")
        .accessibilityIdentifier("composer.flow")
        .disabled(!sendEnabled || voiceInteractionMode != nil)
    }

    private var isDictationListening: Bool {
        voiceInteractionMode == .dictation && voiceCapturePhase == .listening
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
        Button(action: onCameraClick) {
            Image(systemName: "plus")
                .font(.system(size: 18, weight: .regular))
                .foregroundStyle(t.text2)
                .frame(width: 36, height: 36)
                .background(t.surfaceHover, in: Circle())
        }
        .buttonStyle(ComposerActionButtonStyle())
        .accessibilityLabel("composer_add_attachment")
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
            } else if hasDraft {
                let canSubmit = canSubmitDraft
                // Desktop gives a drafted message precedence over Stop so
                // users can queue text while a turn is running.
                Button(action: send) {
                    ComposerTurnActionIcon(
                        systemName: "arrow.up",
                        symbolSize: 15,
                        background: t.accent
                    )
                }
                .buttonStyle(ComposerActionButtonStyle())
                .accessibilityLabel(streaming ? "composer_queue" : "composer_send")
                .accessibilityIdentifier("composer.send")
                .disabled(!canSubmit)
                .opacity(canSubmit ? 1 : 0.45)
            } else if streaming || showDiscardRecovery {
                Button(action: onStop) {
                    ComposerTurnActionIcon(
                        systemName: "stop.fill",
                        symbolSize: 11,
                        background: t.danger
                    )
                }
                .buttonStyle(ComposerActionButtonStyle())
                .accessibilityLabel(showDiscardRecovery ? "composer_discard_recovery" : "composer_stop")
                .accessibilityIdentifier(showDiscardRecovery ? "composer.discard-recovery" : "composer.stop")
                .disabled(showDiscardRecovery && !sendEnabled)
            } else if showsFlowMode {
                flowModeButton
            }
        }
        .fixedSize(horizontal: true, vertical: false)
        .opacity(sendEnabled ? 1 : 0.45)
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
                .frame(width: 44, height: 44)
        }
        .buttonStyle(ComposerActionButtonStyle())
        .disabled(controlsPending)
        .accessibilityLabel(String(localized: "settings_permission_mode_title"))
        .accessibilityValue(permissionLabel)
        .accessibilityIdentifier("composer.controls")
    }

    /// Model and voice actions share one trailing group, with 44pt hit areas.
    private var toolbar: some View {
        HStack(spacing: 0) {
            attachmentButton
            if showsPermissionChip { permissionChip }
            Spacer(minLength: 4)
            contextWindow
            modelChip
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

    private var slashSuggestions: [SlashCommandSuggestion] {
        guard slashCommandsLoaded else { return [] }
        return SlashCommandMatcher.suggestions(for: draft, catalog: slashCommands)
    }

    private var shouldShowSlashPanel: Bool {
        guard dismissedSlashDraft != draft else { return false }
        if isWaitingForSlashCatalog { return true }
        guard draft.hasPrefix("/"), !draft.dropFirst().contains(where: \.isWhitespace) else {
            return false
        }
        return !slashSuggestions.isEmpty
    }

    private var isWaitingForSlashCatalog: Bool {
        ComposerSubmissionPolicy.isWaitingForSlashCatalog(
            draft: draft,
            slashCommandsLoaded: slashCommandsLoaded
        )
    }

    private var canSubmitDraft: Bool {
        sendEnabled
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

    private func updateDraftSourceCodeUnits(forDisplayCodeUnits newDisplayCodeUnits: [UInt16]) {
        guard let sourceCodeUnits = draftSourceCodeUnits,
              let previousDisplayCodeUnits = draftSourceDisplayCodeUnits else { return }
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
        if slashCommandsLoaded,
           SlashCommandMatcher.shouldAcceptSuggestion(for: draft, catalog: slashCommands),
           let suggestion = slashSuggestions.first {
            acceptSlashCommand(suggestion.command)
            return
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
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        VStack(alignment: .leading, spacing: 6) { content }
            .padding(.horizontal, 10).padding(.top, 14).padding(.bottom, 6)
            .background {
                if reduceTransparency || contrast == .increased {
                    shape.fill(theme.composerBg)
                } else {
                    shape.fill(.regularMaterial)
                }
            }
            .overlay {
                shape.strokeBorder(theme.border.opacity(contrast == .increased ? 1 : focused ? 0.7 : 0.4),
                                   lineWidth: contrast == .increased ? 1 : 0.5)
                    .allowsHitTesting(false)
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
    let systemName: String
    let symbolSize: CGFloat
    let background: Color

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: symbolSize, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: 36, height: 36)
            .background(background, in: Circle())
            .overlay {
                Circle().stroke(.white.opacity(0.14), lineWidth: 0.5)
            }
            .shadow(color: .black.opacity(0.10), radius: 3, y: 1)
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
