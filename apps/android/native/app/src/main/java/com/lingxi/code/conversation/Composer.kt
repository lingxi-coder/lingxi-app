package com.lingxi.code.conversation

import androidx.activity.compose.BackHandler
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.ui.semantics.Role
import com.lingxi.code.components.ModelSelectionSheet
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.Image
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.height
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.ModelDetailsDialog
import com.lingxi.code.components.ModelDetailsInfoButton
import com.lingxi.code.components.UiTags
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.model.ReasoningControl
import com.lingxi.code.model.CatalogModelDetails
import com.lingxi.code.model.EngineModelCatalog
import com.lingxi.code.model.ModelOption
import com.lingxi.code.model.ModelProviderStatus
import com.lingxi.code.settings.ModelRecentsStore
import com.lingxi.code.settings.ProviderAccountModelAvailability
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.voice.ComposerDictation
import com.lingxi.code.theme.lingxiOutlinedColors

/**
 * The bottom composer pill — ported from the iOS `Composer`.
 *
 * A rounded surface holding a multi-line text field, an attach (+) button, a
 * [ModelChip] dropdown, and a trailing voice, send, or stop action.
 * Send is hoisted via
 * [onSend]; the selected [model] and [onModelChange] keep model selection in the
 * caller's state. Dictation replaces only the toolbar while the microphone is active.
 *
 * @param text current composer text (hoisted)
 * @param onTextChange edit callback
 * @param onMicHoldStart starts dictation at the current selection.
 * @param onMicHoldRelease ends a held recording without sending the draft.
 */
@Composable
fun Composer(
    text: String,
    onTextChange: (String) -> Unit,
    model: ModelOption,
    onModelChange: (ModelOption) -> Unit,
    onSend: () -> Unit,
    modifier: Modifier = Modifier,
    /** The real engine catalog the model chip's dropdown shows. */
    availableModels: List<ModelOption> = emptyList(),
    /** The active model's effort control, shown at the top of the model menu. */
    reasoning: ReasoningControl? = null,
    onReasoningChange: (String) -> Unit = {},
    fastMode: Boolean? = null,
    fastModePending: Boolean = false,
    onSetFastMode: ((Boolean) -> Unit)? = null,
    contextUsage: AgentRunUsage? = null,
    effectivePermissionMode: String = "auto",
    onOpenPermissionSettings: () -> Unit = {},
    dictation: com.lingxi.code.voice.DictationSession? = null,
    onMicClick: (androidx.compose.ui.text.TextRange) -> Unit = {},
    onMicHoldStart: (androidx.compose.ui.text.TextRange) -> Unit = {},
    onMicHoldRelease: () -> Unit = {},
    recordingAction: (@Composable () -> Unit)? = null,
    onFlowModeClick: () -> Unit = {},
    flowModeActive: Boolean = false,
    voiceInputSupported: Boolean = true,
    voiceConversationSupported: Boolean = true,
    onCameraClick: () -> Unit = {},
    attachment: ComposerAttachment? = null,
    onRemoveAttachment: () -> Unit = {},
    /** Several attachments (Remote Control sends up to four); shown after [attachment]. */
    attachments: List<ComposerAttachment> = emptyList(),
    onRemoveAttachmentAt: (Int) -> Unit = {},
    /** The widget the next prompt follows up on, with its remove control. */
    visualizationChip: VisualizationContextChip? = null,
    onRemoveVisualizationChip: () -> Unit = {},
    /** True while a turn streams — the trailing action becomes a Stop button. */
    isStreaming: Boolean = false,
    /** Whether session-dependent actions, including Send, can execute. */
    enabled: Boolean = true,
    /** Editing can stay available while session-dependent actions are blocked. */
    inputEnabled: Boolean = enabled,
    /** True when no enabled Provider/model choice has been persisted yet. */
    modelSetupRequired: Boolean = false,
    modelAvailabilityNotice: String? = null,
    /** Opens the LLM Provider settings page from the chip or send action. */
    onOpenModelSettings: () -> Unit = {},
    /** Current settings/credential state keyed by the engine provider profile. */
    modelProviderStatuses: List<ModelProviderStatus> = emptyList(),
    accountUsage: List<com.lingxi.code.bindings.client.AccountUsageRowDto> = emptyList(),
    accountRepository: com.lingxi.code.settings.ProviderAccountsRepository? = null,
    sessionAccounts: SessionAccountPicker? = null,
    accountModelAvailability: List<ProviderAccountModelAvailability> = emptyList(),
    remoteModelSelection: Boolean = false,
    /** Opens a specific provider editor, or the provider list when id is null. */
    onOpenProviderSettings: (String?) -> Unit = { onOpenModelSettings() },
    /** Fired by the Stop button to cancel the in-flight turn. */
    onStop: () -> Unit = {},
    /** True when a recovered WaitingForUser turn can be discarded. */
    showDiscardRecovery: Boolean = false,
    promptSuggestion: ClientTextDto? = null,
    promptSuggestionNotice: String? = null,
    slashCommands: List<ConversationSlashCommand> = emptyList(),
    commandResult: ConversationCommandOutput? = null,
    onDismissCommandResult: () -> Unit = {},
    suggestionTurnKey: String = "",
    historySessionKey: String = "",
    mentionContext: ComposerMentionContext? = null,
    historyMessages: List<String> = emptyList(),
    onSuggestionFeedback: (String) -> Unit = {},
    onLocalCommandSubmission: (String) -> Unit = {},
    onRunUtility: ((ComposerControlCommand, String) -> Boolean)? = null,
    /** Discards the recovered turn after the host confirms cancellation. */
    onDiscardRecovery: () -> Unit = {},
) {
    val t = LingXiTheme.palette
    val hasText = text.trim().isNotEmpty()
    val promptHistory = remember(historySessionKey) { ComposerPromptHistory() }
    var editorValue by remember { mutableStateOf(TextFieldValue(text, TextRange(text.length))) }
    var editorSession by remember { mutableStateOf(historySessionKey) }
    var awaitingFirstSession by remember { mutableStateOf(false) }
    // Assigning the first ID to a draft being typed keeps its selection. A
    // different established session owns a fresh editor even for identical text.
    val sameDraft = editorSession == historySessionKey ||
        (awaitingFirstSession && historySessionKey.isNotBlank() && inputEnabled)
    val fieldValue = if (sameDraft && editorValue.text == text) editorValue else TextFieldValue(text, TextRange(text.length))
    SideEffect {
        editorSession = historySessionKey
        awaitingFirstSession = historySessionKey == "new" && inputEnabled && !enabled
        if (editorValue != fieldValue) editorValue = fieldValue
    }
    val slashHint = remember(text, fieldValue.selection.end, slashCommands) {
        slashArgumentHint(text, fieldValue.selection.end, slashCommands)
    }
    val textMeasurer = rememberTextMeasurer()
    val composerTextStyle = MaterialTheme.typography.bodyLarge.copy(color = t.text)
    var suggestionShown by remember(suggestionTurnKey) { mutableStateOf(false) }
    var suggestionRejected by remember(suggestionTurnKey) { mutableStateOf(false) }
    val visibleSuggestion = promptSuggestion?.takeIf {
        dictation == null && !suggestionRejected && text.isEmpty() && !isStreaming && enabled
            && attachment == null && attachments.isEmpty() && visualizationChip == null
    }
    LaunchedEffect(promptSuggestion, visibleSuggestion, suggestionTurnKey) {
        if (promptSuggestion != null && !suggestionShown && !suggestionRejected) {
            if (visibleSuggestion != null) {
                suggestionShown = true
                onSuggestionFeedback("shown")
            } else {
                suggestionRejected = true
                onSuggestionFeedback("dismissed")
            }
        }
    }
    val acceptSuggestion: () -> Unit = {
        visibleSuggestion?.let { suggestion ->
            onSuggestionFeedback("accepted")
            onTextChange(suggestion.sourceText())
        }
    }
    var dismissedSlashDraft by rememberSaveable(historySessionKey) { mutableStateOf<String?>(null) }
    val canCompleteSlash = dictation == null && fieldValue.selection.collapsed && fieldValue.selection.end == text.length &&
        fieldValue.composition == null && enabled && !isStreaming && dismissedSlashDraft != text
    val commandSuggestions = remember(text, slashCommands, canCompleteSlash) {
        if (canCompleteSlash) slashCommandSuggestions(text, slashCommands) else emptyList()
    }
    var editorFocused by remember { mutableStateOf(false) }
    var menuMention by remember(mentionContext, text, enabled, inputEnabled) { mutableStateOf<ActiveMention?>(null) }
    val mention = menuMention ?: remember(text, fieldValue.selection, fieldValue.composition, mentionContext, editorFocused, enabled, inputEnabled, dismissedSlashDraft) {
        if (editorFocused && enabled && inputEnabled && mentionContext != null && fieldValue.selection.collapsed &&
            fieldValue.composition == null && dismissedSlashDraft != text) activeMention(text, fieldValue.selection.end)
        else null
    }
    var filesOnly by remember(mentionContext, mention?.start) { mutableStateOf(false) }
    val mentionChoices = if (mention != null && mentionContext != null) rememberMentionChoices(
        mentionContext, mention, filesOnly, slashCommands.any { !it.hidden && it.name == "goal" },
        !isStreaming && attachment == null && attachments.isEmpty() && visualizationChip == null &&
            !text.substring(0, mention.start).trimStart().startsWith('@'),
    ) else null
    var mentionIndex by remember(mentionChoices?.rows, mention) { mutableStateOf(0) }
    fun acceptMention(row: MentionEntry) {
        if (mention == null || !row.enabled || mentionContext?.isCurrent() != true || editorValue != fieldValue) return
        if (row.kind == MentionKind.Files) {
            menuMention = mention.copy(query = "")
            filesOnly = true
            return
        }
        menuMention = null
        val (newText, caret) = mention.insert(text, row)
        promptHistory.reset()
        onDismissCommandResult()
        dismissedSlashDraft = newText
        editorValue = TextFieldValue(newText, TextRange(caret))
        onTextChange(newText)
        when (row.kind) {
            MentionKind.Attach -> onCameraClick()
            MentionKind.Plan -> mentionContext.enablePlan()
            else -> Unit
        }
    }
    var commandIndex by remember(historySessionKey, text, commandSuggestions) { mutableStateOf(0) }
    var modelPickerOpen by remember(historySessionKey) { mutableStateOf(false) }
    var expandEffort by remember(historySessionKey) { mutableStateOf(false) }
    fun acceptCommand(command: ConversationSlashCommand) {
        promptHistory.reset()
        onDismissCommandResult()
        onTextChange(completedSlashDraft(text, command))
    }
    val localCommand = remember(text, slashCommands, remoteModelSelection) {
        if (remoteModelSelection) null else composerControlCommand(text, slashCommands)
    }
    val submitEnabled = enabled && !showDiscardRecovery &&
        !(isStreaming && !remoteModelSelection && slashMustWaitForTurn(text, slashCommands)) &&
        !(localCommand != null && (attachment != null || attachments.isNotEmpty() || visualizationChip != null))
    fun submitDraft() {
        if (!submitEnabled) return
        if (modelSetupRequired) {
            onOpenModelSettings()
            return
        }
        val command = localCommand ?: return onSend()
        onDismissCommandResult()
        when (command) {
            ComposerControlCommand.Model, ComposerControlCommand.Effort -> {
                expandEffort = command == ComposerControlCommand.Effort
                modelPickerOpen = true
            }
            ComposerControlCommand.Permissions -> onOpenPermissionSettings()
            ComposerControlCommand.FastOn, ComposerControlCommand.FastOff, ComposerControlCommand.FastToggle -> {
                if (fastMode == null || model.details?.supportsFastMode != true || onSetFastMode == null) {
                    onSend()
                    return
                }
                if (fastModePending) return
                onSetFastMode(if (command == ComposerControlCommand.FastToggle) !fastMode else command == ComposerControlCommand.FastOn)
            }
            else -> {
                if (onRunUtility == null) {
                    onSend()
                    return
                }
                val submitted = onRunUtility(command, text)
                if (command.usage != null) {
                    // A slash on a later line would otherwise cover the usage message.
                    dismissedSlashDraft = text
                    return
                }
                if (!submitted) return
            }
        }
        onLocalCommandSubmission(text)
        promptHistory.reset()
        onTextChange("")
    }
    val dismissCommandSurface = {
        menuMention = null
        dismissedSlashDraft = text
        onDismissCommandResult()
    }
    val hasPanel = commandResult != null || commandSuggestions.isNotEmpty() || mentionChoices != null
    BackHandler(enabled = hasPanel) { dismissCommandSurface() }
    val commandPanelHeight = (LocalConfiguration.current.screenHeightDp.dp * .3f).coerceIn(100.dp, 260.dp)
    Column(
        modifier = modifier
            .onPreviewKeyEvent { event ->
                if (event.key == Key.Escape && event.type == KeyEventType.KeyDown && hasPanel) {
                    dismissCommandSurface(); true
                } else false
            }
            .fillMaxWidth()
            .padding(horizontal = 14.dp)
            .padding(top = 8.dp, bottom = 4.dp),
    ) {
        if (mentionChoices != null) {
            ComposerMentionPanel(mentionChoices, commandPanelHeight, mentionIndex, ::acceptMention, dismissCommandSurface,
                search = menuMention?.query, onSearch = { menuMention = menuMention?.copy(query = it) })
        } else if (commandSuggestions.isNotEmpty()) {
            SlashCommandSuggestionPanel(commandSuggestions, commandPanelHeight, selectedIndex = commandIndex,
                onSelect = ::acceptCommand, onClose = dismissCommandSurface)
        } else if (commandResult != null) {
            SlashCommandResultPanel(commandResult, commandPanelHeight, onClose = onDismissCommandResult)
        }
        ComposerInputSurface {
            // Captured-photo attachment chip (the device-vision analog of how a
            // voice transcript lands in the draft): a thumbnail + remove button,
            // shown only once a camera capture has surfaced an image.
            if (attachment != null) {
                AttachmentThumb(attachment = attachment, onRemove = onRemoveAttachment)
            }
            if (attachments.isNotEmpty()) {
                Row(Modifier.horizontalScroll(rememberScrollState())) {
                    attachments.forEachIndexed { index, item ->
                        AttachmentThumb(attachment = item, onRemove = { onRemoveAttachmentAt(index) })
                    }
                }
            }
            if (visualizationChip != null) {
                VisualizationContextChipView(chip = visualizationChip, onDismiss = onRemoveVisualizationChip)
            }

            // Text field (1..5 lines), brand-styled with a placeholder.
            BoxWithConstraints(modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp)) {
                // Native Claude clips the suffix to the current line. Measuring
                // the original draft first keeps the hint from growing or
                // scrolling the editor, including on narrow phone layouts.
                val caretAtEnd = fieldValue.selection.collapsed && fieldValue.selection.end == text.length
                val displayedHint = remember(text, slashHint, composerTextStyle, constraints.maxWidth, textMeasurer, caretAtEnd) {
                    fitSlashArgumentHint(text, slashHint, constraints.maxWidth, composerTextStyle, textMeasurer, caretAtEnd)
                }
                val slashTransformation = remember(displayedHint, t.text4, caretAtEnd) {
                    SlashArgumentHintTransformation(displayedHint, t.text4, caretAtEnd)
                }
                if (text.isEmpty() && visibleSuggestion == null && dictation?.state?.partialTranscript.isNullOrEmpty()) {
                    Text(
                        text = stringResource(R.string.composer_placeholder),
                        color = t.text4,
                        style = composerTextStyle,
                    )
                }
                // A partial is a preview. Cancellation and recognition errors must leave
                // the persisted draft and the original selection untouched.
                val partial = dictation?.state?.partialTranscript.orEmpty()
                BasicTextField(
                    value = if (partial.isBlank()) fieldValue else TextFieldValue(
                        text.replaceRange(fieldValue.selection.min, fieldValue.selection.max, partial),
                        TextRange(fieldValue.selection.min + partial.length),
                    ),
                    onValueChange = {
                        editorValue = it
                        if (it.text != text) {
                            promptHistory.reset()
                            dismissedSlashDraft = null
                            onDismissCommandResult()
                            onTextChange(it.text)
                        }
                    },
                    visualTransformation = slashTransformation,
                    enabled = inputEnabled && dictation == null,
                    textStyle = composerTextStyle,
                    cursorBrush = SolidColor(t.accent),
                    maxLines = 5,
                    keyboardActions = androidx.compose.foundation.text.KeyboardActions(
                        // Running submits join Rust's pending-message queue; the
                        // existing reply collector remains the sole turn owner.
                        onSend = { submitDraft() },
                    ),
                    keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(
                        imeAction = ImeAction.Send,
                    ),
                    modifier = Modifier.fillMaxWidth().onFocusChanged { editorFocused = it.isFocused }.onPreviewKeyEvent { event ->
                        if (mentionChoices != null && event.type == KeyEventType.KeyDown &&
                            !event.isShiftPressed && !event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed) {
                            when (event.key) {
                                Key.DirectionUp -> mentionIndex = (mentionIndex - 1).coerceAtLeast(0)
                                Key.DirectionDown -> mentionIndex = (mentionIndex + 1).coerceAtMost(mentionChoices.rows.lastIndex.coerceAtLeast(0))
                                Key.Tab, Key.Enter -> mentionChoices.rows.getOrNull(mentionIndex)?.let(::acceptMention)
                                else -> return@onPreviewKeyEvent false
                            }
                            true
                        } else if (commandSuggestions.isNotEmpty() && event.type == KeyEventType.KeyDown &&
                            !event.isShiftPressed && !event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed) {
                            when (event.key) {
                                Key.DirectionUp -> commandIndex = (commandIndex - 1).coerceAtLeast(0)
                                Key.DirectionDown -> commandIndex = (commandIndex + 1).coerceAtMost(commandSuggestions.lastIndex)
                                Key.Tab, Key.Enter -> acceptCommand(commandSuggestions[commandIndex])
                                else -> return@onPreviewKeyEvent false
                            }
                            true
                        } else if (visibleSuggestion != null && event.type == KeyEventType.KeyDown
                            && !event.isShiftPressed && !event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed
                            && (event.key == Key.Tab || event.key == Key.DirectionRight)) {
                            acceptSuggestion(); true
                        } else if (event.type == KeyEventType.KeyDown && fieldValue.composition == null
                            && !event.isShiftPressed && !event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed
                            && (event.key == Key.DirectionUp || event.key == Key.DirectionDown)) {
                            val recalled = promptHistory.navigate(historyMessages, fieldValue.text,
                                fieldValue.selection.start, fieldValue.selection.end, event.key == Key.DirectionUp)
                            if (recalled == null) false else {
                                editorValue = TextFieldValue(recalled, TextRange(recalled.length))
                                dismissedSlashDraft = recalled
                                onTextChange(recalled)
                                true
                            }
                        } else false
                    },
                )
                if (visibleSuggestion != null) {
                    val caretGap = with(androidx.compose.ui.platform.LocalDensity.current) {
                        textMeasurer.measure(" ", composerTextStyle, softWrap = false).size.width.toDp()
                    }
                    Text(visibleSuggestion.displayText(), color = t.text4, style = composerTextStyle,
                        modifier = Modifier.fillMaxWidth().padding(start = caretGap)
                            .clickable(onClickLabel = "Use suggestion", onClick = acceptSuggestion)
                            .testTag("composer.prompt-suggestion"))
                }
            }

            if (promptSuggestionNotice != null) {
                Text(promptSuggestionNotice, color = t.text4, style = androidx.compose.material3.MaterialTheme.typography.labelSmall)
            }

            val turnActions: @Composable () -> Unit = {
                Row(verticalAlignment = Alignment.CenterVertically) {

                    val stopGeneratingDescription = stringResource(R.string.composer_stop_generating)
                    // The Discard affordance is a DIFFERENT action from Stop: it
                    // throws away a parked background checkpoint rather than
                    // interrupting live generation. It used to announce
                    // "Stop generating" to TalkBack, which is the one thing it does
                    // not do.
                    val discardRecoveryDescription =
                        stringResource(R.string.composer_discard_background_turn)
                    val sendDescription = stringResource(R.string.composer_send)
                    val flowModeOnDescription = stringResource(R.string.voice_close_flow_mode_a11y)
                    val flowModeOffDescription = stringResource(R.string.composer_flow_mode)
                    if (voiceInputSupported) ComposerDictation(
                        session = dictation,
                        enabled = enabled && !flowModeActive,
                        onTap = { onMicClick(fieldValue.selection) },
                        onHold = { onMicHoldStart(fieldValue.selection) },
                        onRelease = onMicHoldRelease,
                    )

                    when {
                        dictation != null -> if (isStreaming) ComposerStopButton(
                            stopGeneratingDescription, UiTags.COMPOSER_STOP, onStop,
                        )
                        // Like iOS, a draft takes precedence so the toolbar keeps one turn action.
                        isStreaming && !hasText -> ComposerStopButton(
                            stopGeneratingDescription, UiTags.COMPOSER_STOP, onStop,
                        )
                        // A recovered checkpoint keeps a separate, correlated discard action.
                        showDiscardRecovery -> ComposerStopButton(
                            discardRecoveryDescription, UiTags.COMPOSER_DISCARD, onDiscardRecovery,
                        )
                        // Idle with text: show Send.
                        hasText -> ComposerSendButton(
                            label = sendDescription,
                            enabled = submitEnabled,
                            modifier = Modifier.testTag(UiTags.COMPOSER_SEND),
                            onClick = ::submitDraft,
                        )
                        // Idle, empty: separate ordinary recording and Flow Mode.
                        else -> Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (enabled && !flowModeActive) recordingAction?.invoke()
                            if (voiceConversationSupported) Box(
                                modifier = Modifier
                                    .size(48.dp)
                                    .clip(CircleShape)
                                    .clickable(enabled = enabled, role = Role.Button, onClick = onFlowModeClick)
                                    .semantics {
                                        contentDescription = if (flowModeActive) {
                                            flowModeOnDescription
                                        } else {
                                            flowModeOffDescription
                                        }
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                ComposerTurnActionIcon(
                                    TurnAction.Voice,
                                    Modifier.alpha(if (!enabled) 0.45f else if (flowModeActive) 0.75f else 1f),
                                )
                            }
                        }
                    }
                }
            }
            val attachmentAction: @Composable () -> Unit = {
                val offersMentions = enabled && inputEnabled && mentionContext != null && fieldValue.composition == null
                IconHit(onClick = {
                    when {
                        !enabled -> Unit
                        !offersMentions -> onCameraClick()
                        menuMention != null -> dismissCommandSurface()
                        else -> {
                            val caret = fieldValue.selection.max
                            menuMention = mention ?: ActiveMention(caret, caret, "")
                        }
                    }
                }, modifier = Modifier.testTag(UiTags.COMPOSER_CAMERA),
                    onLongClick = if (offersMentions) onCameraClick else null) {
                    LXIcon(LXIconName.Plus, size = 20.dp, color = t.text3,
                        contentDescription = stringResource(if (offersMentions) R.string.composer_mentions_title else R.string.composer_camera))
                }
            }
            Row(
                Modifier.fillMaxWidth().testTag("composer.toolbar"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (dictation == null) {
                    attachmentAction()
                    ComposerPermissionButton(effectivePermissionMode, onOpenPermissionSettings)
                    Spacer(Modifier.weight(1f))
                    ComposerContextWindow(contextUsage, model.details?.contextBudget?.effectiveInputBudget, model.details)
                    ModelChip(
                        open = modelPickerOpen, onOpenChange = { modelPickerOpen = it; expandEffort = false },
                        expandEffort = expandEffort,
                        model = model, models = availableModels, modelSetupRequired = modelSetupRequired,
                        modelAvailabilityNotice = modelAvailabilityNotice,
                        onOpenModelSettings = onOpenModelSettings, providerStatuses = modelProviderStatuses,
                        sessionAccounts = sessionAccounts,
                        accountRepository = accountRepository, accountUsage = accountUsage,
                        accountAvailability = accountModelAvailability,
                        remoteModelSelection = remoteModelSelection,
                        onOpenProviderSettings = onOpenProviderSettings, onModelChange = onModelChange,
                        reasoning = reasoning, onReasoningChange = onReasoningChange,
                        fastMode = fastMode, fastModePending = fastModePending, onSetFastMode = onSetFastMode,
                    )
                }
                turnActions()
            }
        }
    }
}

@Composable
internal fun ComposerInputSurface(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val palette = LingXiTheme.palette
    val shape = LXRadius.composer
    var focused by remember { mutableStateOf(false) }
    Column(
        modifier = modifier.fillMaxWidth()
            .onFocusChanged { focused = it.hasFocus }.focusGroup()
            .shadow(2.dp, shape).background(palette.composerBg)
            .border(1.dp, if (focused) palette.borderStrong else palette.border, shape)
            .padding(horizontal = 10.dp).padding(top = 12.dp, bottom = 6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
        content = content,
    )
}

private enum class TurnAction { Voice, Send, Stop }

// Draw the shared 32-unit artwork inside the existing 48dp touch target.
@Composable
private fun ComposerTurnActionIcon(action: TurnAction, modifier: Modifier = Modifier) {
    val dark = LingXiTheme.palette.isDark
    val ink = if (dark) Color.Black else Color.White
    val fill = when {
        action == TurnAction.Stop -> if (dark) Color(0xFFE6E6E6) else Color(0xFF1C1C1C)
        dark -> Color.White
        else -> Color.Black
    }
    Canvas(modifier.size(36.dp).background(fill, CircleShape)) {
        val unit = size.width / 32f
        fun line(x1: Float, y1: Float, x2: Float, y2: Float, width: Float) {
            drawLine(ink, Offset(x1 * unit, y1 * unit), Offset(x2 * unit, y2 * unit), width * unit, StrokeCap.Round)
        }
        when (action) {
            TurnAction.Voice -> {
                line(10f, 14f, 10f, 18f, 1.7f)
                line(14f, 10f, 14f, 22f, 1.7f)
                line(18f, 12f, 18f, 20f, 1.7f)
                line(22f, 14.5f, 22f, 17.5f, 1.7f)
            }
            TurnAction.Send -> {
                line(16f, 22f, 16f, 10f, 1.25f)
                line(10.75f, 15.25f, 16f, 10f, 1.25f)
                line(16f, 10f, 21.25f, 15.25f, 1.25f)
            }
            TurnAction.Stop -> drawRoundRect(
                ink, Offset(11f * unit, 11f * unit), Size(10f * unit, 10f * unit), CornerRadius(1.5f * unit),
            )
        }
    }
}

@Composable
private fun ComposerStopButton(label: String, tag: String, onClick: () -> Unit) {
    Box(
        Modifier.size(48.dp).clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .testTag(tag).semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        ComposerTurnActionIcon(TurnAction.Stop)
    }
}

@Composable
internal fun ComposerSendButton(
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: LXIconName = LXIconName.ArrowUp,
) {
    Box(
        modifier.size(48.dp).clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        if (icon == LXIconName.ArrowUp) {
            ComposerTurnActionIcon(TurnAction.Send, Modifier.alpha(if (enabled) 1f else 0.45f))
        } else {
            val accent = LingXiTheme.palette.accent
            Box(
                Modifier.size(36.dp).background(if (enabled) accent else accent.copy(alpha = 0.45f), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                LXIcon(icon, size = 18.dp, stroke = 2.2f, color = MaterialTheme.colorScheme.onPrimary)
            }
        }
    }
}

/**
 * A photo the user captured via the composer's camera affordance, ready to send.
 *
 * [thumb] is the decoded preview the composer renders; [width]/[height] carry the
 * source dimensions surfaced by the device-vision capture (the `CapturedImageFfi`
 * carrier the engine bridges onto `traits::CapturedImage`).
 */
data class ComposerAttachment(
    val thumb: ImageBitmap,
    val width: Int,
    val height: Int,
    val mediaType: String = "image/jpeg",
    val base64: String = "",
)

/** Convert the reviewed attachment into the exact shared SendPrompt DTO. */
fun ComposerAttachment.toImageRef(): ImageRefDto = ImageRefDto(
    mediaType = mediaType,
    base64 = base64,
)

/** A captured-photo thumbnail chip with a remove (×) affordance. */
@Composable
private fun AttachmentThumb(attachment: ComposerAttachment, onRemove: () -> Unit) {
    val t = LingXiTheme.palette
    val thumbnailShape = RoundedCornerShape(10.dp)
    var preview by remember(attachment) { mutableStateOf(false) }
    if (preview) ImagePreviewDialog(ImagePreviewSource.Encoded(attachment.base64, attachment.mediaType), onDismiss = { preview = false })
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
    ) {
        Image(
            bitmap = attachment.thumb,
            contentDescription = stringResource(R.string.chat_preview_attached_image),
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .size(width = 96.dp, height = 64.dp)
                .clip(thumbnailShape)
                .background(t.surface)
                .border(1.dp, t.borderStrong, thumbnailShape)
                .clickable(role = Role.Button) { preview = true }
                .padding(3.dp),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = stringResource(R.string.chat_attached_image),
                color = t.text2,
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                text = "${attachment.width} × ${attachment.height}",
                color = t.text3,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        IconButton(onClick = onRemove, modifier = Modifier.size(48.dp)) {
            Box(
                modifier = Modifier.size(28.dp).background(t.surfaceHover, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                LXIcon(
                    name = LXIconName.X,
                    size = 12.dp,
                    color = t.text2,
                    stroke = 2f,
                    contentDescription = stringResource(R.string.composer_remove_photo),
                )
            }
        }
    }
}

/** A Material-sized action slot with standard press feedback. */
@Composable
private fun IconHit(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    onLongClick: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    Box(
        modifier = modifier.size(48.dp).combinedClickable(onClick = onClick, onLongClick = onLongClick),
        contentAlignment = Alignment.Center,
    ) { content() }
}

/**
 * Model-selector chip + searchable Material bottom sheet. The engine has already curated
 * the latest common models; this menu groups exactly those rows by provider and
 * keeps the active provider-qualified id highlighted.
 */
@Composable
private fun ModelChip(
    open: Boolean,
    onOpenChange: (Boolean) -> Unit,
    expandEffort: Boolean,
    model: ModelOption,
    models: List<ModelOption>,
    modelSetupRequired: Boolean,
    modelAvailabilityNotice: String?,
    onOpenModelSettings: () -> Unit,
    providerStatuses: List<ModelProviderStatus>,
    accountRepository: com.lingxi.code.settings.ProviderAccountsRepository?, accountUsage: List<com.lingxi.code.bindings.client.AccountUsageRowDto>,
    accountAvailability: List<ProviderAccountModelAvailability>,
    sessionAccounts: SessionAccountPicker?,
    remoteModelSelection: Boolean,
    onOpenProviderSettings: (String?) -> Unit,
    onModelChange: (ModelOption) -> Unit,
    reasoning: ReasoningControl?,
    onReasoningChange: (String) -> Unit,
    fastMode: Boolean?,
    fastModePending: Boolean,
    onSetFastMode: ((Boolean) -> Unit)?,
) {
    val t = LingXiTheme.palette
    val context = LocalContext.current
    val reasoningLabel = effortLabel(reasoning?.selection.orEmpty())
    var query by remember { mutableStateOf("") }
    var selectedDetails by remember { mutableStateOf<CatalogModelDetails?>(null) }
    val availabilityById = remember(accountAvailability) {
        buildMap {
            accountAvailability.forEach { row -> putIfAbsent("${row.executionBindingId}/${row.modelId}", row) }
        }
    }
    val visibleModels = remember(models, providerStatuses, availabilityById) {
        val known = models.mapTo(HashSet()) { it.id }
        val projectedModels = EngineModelCatalog.options(availabilityById.keys.filterNot { it in known })
        val hosts = availabilityById.values.groupBy({ it.executionBindingId }, { it.modelId })
        val visibility = providerStatuses.map { provider ->
            val hostIds = hosts[provider.profileId].orEmpty()
            provider.copy(catalogModelIds = provider.catalogModelIds?.let { (it + hostIds).distinct() })
        }
        EngineModelCatalog.visibleModels(models + projectedModels, visibility)
    }
    val filteredModels = remember(visibleModels, query) { EngineModelCatalog.filter(visibleModels, query) }
    val groups = remember(filteredModels, accountAvailability) {
        EngineModelCatalog.pickerGroups(filteredModels, accountAvailability.filter { it.hasEligibleAccounts }
            .map { "${it.executionBindingId}/${it.modelId}" }.toSet())
    }
    val recentsStore = remember(context) { ModelRecentsStore(context) }
    // Re-read on every open rather than once: a pick made in this composition
    // must be at the top the next time the menu is shown.
    var recentRefs by remember { mutableStateOf(recentsStore.references()) }
    val recents = remember(filteredModels, recentRefs) {
        EngineModelCatalog.recents(filteredModels, recentRefs)
    }

    LaunchedEffect(open) {
        if (open) {
            recentRefs = recentsStore.references()
        } else {
            query = ""
        }
    }

    val firstSetup = modelSetupRequired && modelAvailabilityNotice == null
    val showFastMode = !remoteModelSelection && model.details?.supportsFastMode == true && onSetFastMode != null
    val modelDescription = modelAvailabilityNotice ?: if (firstSetup) stringResource(R.string.composer_setup_model)
        else if (showFastMode && fastMode == true) "${model.name}, $reasoningLabel, ${stringResource(R.string.composer_fast_mode_on)}"
        else "${model.name}, $reasoningLabel"
    Box {
        IconButton(
            onClick = {
                if (firstSetup) onOpenModelSettings() else onOpenChange(true)
            },
            modifier = Modifier
                .size(48.dp)
                .then(
                    if (firstSetup) Modifier.testTag(UiTags.MODEL_SETUP_CHIP)
                    else Modifier.testTag(UiTags.MODEL_PICKER_CHIP),
                )
                .semantics { contentDescription = modelDescription },
        ) {
            androidx.compose.material3.Icon(
                painter = androidx.compose.ui.res.painterResource(R.drawable.ic_model_brain),
                contentDescription = null,
                tint = t.text2,
                modifier = Modifier.size(20.dp),
            )
        }

        if (open) {
            ModelSelectionSheet(
                title = stringResource(R.string.composer_select_model),
                onDismiss = { onOpenChange(false) },
            ) {
                ModelSearchField(query = query, onQueryChange = { query = it })
                LazyColumn(Modifier.weight(1f).selectableGroup()) {
                    if (query.isBlank() && !remoteModelSelection && accountRepository != null) {
                        if (sessionAccounts != null) {
                            item(key = "model-session-account") {
                                SessionAccountMenu(sessionAccounts, accountRepository, visibleModels, providerStatuses) {
                                    recentsStore.record(it)
                                    onOpenChange(false)
                                }
                            }
                        }
                        item(key = "model-accounts") {
                            com.lingxi.code.settings.ModelAccountOverview(
                                model.id.substringBefore('/'), accountRepository, accountUsage,
                            ) {
                                onOpenChange(false)
                                onOpenProviderSettings(EngineModelCatalog.providerStatus(model.providerId, providerStatuses)?.settingsId)
                            }
                        }
                    }
                    if (query.isBlank() && reasoning != null) {
                        item {
                            var expanded by remember { mutableStateOf(expandEffort) }
                            ListItem(
                                headlineContent = { Text(stringResource(R.string.composer_model_options)) },
                                supportingContent = { Text(effortLabel(reasoning.selection)) },
                                trailingContent = { LXIcon(if (expanded) LXIconName.Chevron else LXIconName.ChevronR) },
                                colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                                modifier = Modifier.clickable { expanded = !expanded }.testTag("composer.model.options"),
                            )
                            if (expanded) EffortPicker(control = reasoning, onSelect = onReasoningChange)
                        }
                    }
                    if (query.isBlank() && showFastMode && fastMode != null) {
                        item(key = "model-fast-mode") {
                            ListItem(
                                headlineContent = { Text(stringResource(R.string.composer_fast_mode)) },
                                trailingContent = { Switch(checked = fastMode, enabled = !fastModePending, onCheckedChange = null) },
                                colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                                modifier = Modifier.toggleable(
                                    value = fastMode, enabled = !fastModePending, role = Role.Switch,
                                    onValueChange = onSetFastMode,
                                ).testTag("composer.model.fast-mode"),
                            )
                        }
                    }
                    if (recents.isNotEmpty()) {
                        item {
                            Text(
                                stringResource(R.string.composer_recent_models),
                                color = t.text3,
                                style = androidx.compose.material3.MaterialTheme.typography.titleSmall,
                                modifier = Modifier.padding(horizontal = 24.dp, vertical = 12.dp),
                            )
                        }
                        items(recents, key = { "recent:${it.id}" }) { m ->
                            ModelPickerRow(
                                model = m, active = m.id == model.id,
                                providerStatuses = providerStatuses, canSelect = availabilityById[m.id]?.hasEligibleAccounts == true, remoteModelSelection = remoteModelSelection,
                                onShowDetails = { selectedDetails = it },
                                onSelected = {
                                    onOpenChange(false)
                                    recentsStore.record(m.id)
                                    recentRefs = recentsStore.references()
                                    onModelChange(m)
                                },
                                onOpenProviderSettings = { settingsId -> onOpenChange(false); onOpenProviderSettings(settingsId) },
                            )
                        }
                    }
                    groups.forEach { group ->
                        item(key = "header:${group.id}") {
                            ListItem(
                                headlineContent = { Text(when (group.id) {
                                    "openai-chatgpt" -> "OpenAI · " + stringResource(R.string.provider_account_auth_chatgpt)
                                    "openai" -> "OpenAI · " + stringResource(R.string.provider_account_auth_api_key)
                                    else -> group.name
                                }, style = androidx.compose.material3.MaterialTheme.typography.titleSmall) },
                                colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                            )
                        }
                        items(group.models, key = { "provider:${it.id}" }) { m ->
                            ModelPickerRow(
                                model = m, active = m.id == model.id,
                                providerStatuses = providerStatuses, canSelect = availabilityById[m.id]?.hasEligibleAccounts == true, remoteModelSelection = remoteModelSelection,
                                onShowDetails = { selectedDetails = it },
                                onSelected = {
                                    onOpenChange(false)
                                    recentsStore.record(m.id)
                                    recentRefs = recentsStore.references()
                                    onModelChange(m)
                                },
                                onOpenProviderSettings = { settingsId -> onOpenChange(false); onOpenProviderSettings(settingsId) },
                            )
                        }
                    }
                    if (groups.isEmpty() && recents.isEmpty()) {
                        item {
                            Text(
                                stringResource(if (query.isBlank() && visibleModels.isEmpty()) R.string.composer_no_visible_models else R.string.composer_no_matching_models),
                                color = t.text3,
                                style = androidx.compose.material3.MaterialTheme.typography.bodyMedium,
                                modifier = Modifier.padding(24.dp),
                            )
                        }
                    }
                }
            }
        }
        selectedDetails?.let { details ->
            ModelDetailsDialog(details = details, onDismiss = { selectedDetails = null })
        }
    }
}

/**
 * One selectable model row. Shared by the "recently used" group and the
 * per-provider groups so the two cannot drift apart; the provider connection
 * state is resolved from the model's OWN provider, which the recents group needs
 * because its rows span several providers.
 */
@Composable
private fun ModelPickerRow(
    model: ModelOption,
    active: Boolean,
    providerStatuses: List<ModelProviderStatus>,
    canSelect: Boolean,
    remoteModelSelection: Boolean,
    onShowDetails: (CatalogModelDetails) -> Unit,
    onSelected: () -> Unit,
    onOpenProviderSettings: (String?) -> Unit,
) {
    val t = LingXiTheme.palette
    val currentLabel = stringResource(R.string.composer_current_model)
    ListItem(
        headlineContent = { Text(model.name) },
        supportingContent = {
            Text(model.id.substringAfter('/'), maxLines = 2, overflow = TextOverflow.Ellipsis)
        },
        leadingContent = { RadioButton(selected = active, onClick = null, enabled = canSelect) },
        trailingContent = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                model.details?.let { details -> ModelDetailsInfoButton(onClick = { onShowDetails(details) }) }
                if (!canSelect && !remoteModelSelection) LXIcon(
                    LXIconName.Cog,
                    size = 20.dp,
                    color = t.accent,
                    contentDescription = stringResource(R.string.composer_configure_button),
                )
            }
        },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.fillMaxWidth()
            // Only a local picker can turn an unavailable row into a settings shortcut.
            .selectable(selected = active, enabled = canSelect || !remoteModelSelection, role = Role.RadioButton) {
                if (canSelect) onSelected() else if (!remoteModelSelection) {
                    onOpenProviderSettings(EngineModelCatalog.providerStatus(model.providerId, providerStatuses)?.settingsId)
                }
            }
            .semantics { if (active) contentDescription = currentLabel },
    )
}

@Composable
private fun ModelSearchField(
    query: String,
    onQueryChange: (String) -> Unit,
) {
    OutlinedTextField(
        value = query,
        onValueChange = onQueryChange,
        singleLine = true,
        label = { Text(stringResource(R.string.composer_search_models_placeholder)) },
        leadingIcon = { LXIcon(LXIconName.Search, size = 20.dp) },
        modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 8.dp)
            .testTag(UiTags.MODEL_PICKER_SEARCH),
            colors = lingxiOutlinedColors(),
    )
}
