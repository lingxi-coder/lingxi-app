package com.lingxi.code.conversation

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AddComment
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Surface
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.bindings.client.AskUserQuestionAnswersDto
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.model.SessionMode
import com.lingxi.code.components.UiTags
import com.lingxi.code.connectivity.OfflineBanner
import com.lingxi.code.model.ModelOption
import com.lingxi.code.model.ModelProviderStatus
import com.lingxi.code.settings.ProviderAccountModelAvailability
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest

/**
 * The conversation surface — the Android analog of the iOS `ChatView`.
 *
 * Composes the top bar (back / session title / new chat / more), a scrolling
 * message list (with the live execution trace and the new-chat empty state),
 * and the [Composer]. The conversation itself is owned by [state]; user
 * intents are hoisted to the caller's [ChatViewModel] via the callbacks.
 *
 * @param isDark current appearance (drives inline visualization theming).
 * @param sessionMode / [workspaceName] the context announced with the title and shown
 *   in the new-chat mode bar.
 * @param onOpenSessionPanel opens the merged session panel; the title is only
 *   tappable when this is non-null.
 * @param dictation the active inline recorder for this conversation, if any.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun ChatScreen(
    state: ChatState,
    remoteImageCacheKey: String = "",
    loadRemoteImage: (suspend (String, Boolean) -> ByteArray)? = null,
    onSend: (String) -> Unit,
    onSendWithAttachment: (String, ComposerAttachment?) -> Unit = { text, _ -> onSend(text) },
    onSendPreflight: (String, ComposerAttachment?) -> Boolean = { _, _ -> true },
    onNewChat: () -> Unit,
    onSelectModel: (ModelOption) -> Unit,
    onSelectReasoning: (String) -> Unit = {},
    onSetFastMode: ((Boolean) -> Unit)? = null,
    isDark: Boolean,
    modifier: Modifier = Modifier,
    sessionMode: SessionMode = SessionMode.Code,
    workspaceName: String = "",
    onOpenSessionPanel: (() -> Unit)? = null,
    onSwitchSpace: ((SessionMode) -> Unit)? = null,
    handoffSourceMode: SessionMode? = null,
    onOpenHandoffSource: (() -> Unit)? = null,
    onContinueInOtherMode: (() -> Unit)? = null,
    onOpenFiles: (() -> Unit)? = null,
    onOpenSideChats: (() -> Unit)? = null,
    showTopBar: Boolean = true,
    showNewChatControls: Boolean = true,
    /** Navigate to the other space without changing this conversation's mode. */
    onSelectNewChatMode: (SessionMode) -> Unit = {},
    modeSelectionEnabled: Boolean = true,
    /** New-chat workspace capsule: choose where the conversation runs. */
    onPickWorkspace: () -> Unit = {},
    dictation: com.lingxi.code.voice.DictationSession? = null,
    onMicClick: (androidx.compose.ui.text.TextRange) -> Unit = {},
    onMicHoldStart: (androidx.compose.ui.text.TextRange) -> Unit = {},
    onMicHoldRelease: () -> Unit = {},
    recordingAction: (@Composable () -> Unit)? = null,
    onFlowModeClick: () -> Unit = {},
    flowModeActive: Boolean = false,
    voiceInputSupported: Boolean = true,
    voiceConversationSupported: Boolean = true,
    audioGuidance: com.lingxi.code.voice.AudioSetupGuidance? = null,
    audioQuotaLabel: String? = null,
    onOpenVoiceSettings: () -> Unit = {},
    onDismissAudioGuidance: () -> Unit = {},
    draft: String = "",
    onDraftChange: (String) -> Unit = {},
    onSuggestionContext: (String, String, Boolean, Boolean) -> Unit = { _, _, _, _ -> },
    onSuggestionFeedback: (String, String, String) -> Unit = { _, _, _ -> },
    onLocalCommandSubmission: (String) -> Unit = {},
    onRunUtility: ((ComposerControlCommand, String) -> Boolean)? = null,
    pendingPermission: Boolean = false,
    onCameraClick: () -> Unit = {},
    attachment: ComposerAttachment? = null,
    onRemoveAttachment: () -> Unit = {},
    hasUnsentDraft: Boolean = false,
    onWithdrawQueuedPrompt: ((Long) -> Unit)? = null,
    canRestoreUnsentDraft: Boolean = false,
    onRestoreUnsentDraft: () -> Unit = {},
    onRetryAuthoring: (() -> Unit)? = null,
    attachments: List<ComposerAttachment> = emptyList(),
    onRemoveAttachmentAt: (Int) -> Unit = {},
    onShare: (String) -> Unit = com.lingxi.code.share.rememberShare(),
    onStop: () -> Unit = {},
    onDiscardRecoveredTurn: () -> Unit = {},
    onDismissError: () -> Unit = {},
    onDismissCommandResult: () -> Unit = {},
    onDismissCompactRejection: () -> Unit = {},
    /** True to surface the dismissible offline banner above the composer. */
    showOfflineBanner: Boolean = false,
    onDismissOffline: () -> Unit = {},
    onRetryOffline: (() -> Unit)? = null,
    /** True when the user has not selected an enabled Provider/model yet. */
    modelSetupRequired: Boolean = false,
    modelAvailabilityNotice: String? = null,
    /** Opens settings directly at the LLM Provider page. */
    onOpenModelSettings: () -> Unit = {},
    effectivePermissionMode: String = "auto",
    onOpenPermissionSettings: () -> Unit = {},
    /** Settings/credential state displayed alongside each provider section. */
    modelProviderStatuses: List<ModelProviderStatus> = emptyList(),
    accountRepository: com.lingxi.code.settings.ProviderAccountsRepository? = null,
    sessionAccounts: SessionAccountPicker? = null,
    accountModelAvailability: List<ProviderAccountModelAvailability> = emptyList(),
    /** Remote choices are validated by the host, independently of local credentials. */
    remoteModelSelection: Boolean = false,
    /** Opens the matching provider editor, or the provider list for null. */
    onOpenProviderSettings: (String?) -> Unit = { onOpenModelSettings() },
    /** Direct-build setup guidance or a live device-control session. */
    computerUseSetup: ComputerUseSetupStatus? = null,
    /** Opens settings directly at the Computer Use configuration page. */
    onOpenComputerUseSettings: (() -> Unit)? = null,
    onStopComputerUse: () -> Unit = {},
    /** Hides the setup banner until readiness changes or a new android_use call needs it. */
    onDismissComputerUseSetup: () -> Unit = {},
    /** Opens the full-screen terminal with [initCommand] prefilled, not run. */
    onOpenTerminal: (sessionId: String, initCommand: String) -> Unit = { _, _ -> },
    /** Submit the answers for the pending questionnaire card. */
    onAnswerQuestion: (requestId: ULong, answers: AskUserQuestionAnswersDto) -> Unit = { _, _ -> },
    /** Dismiss the pending questionnaire card. */
    onCancelQuestion: (requestId: ULong) -> Unit = {},
    mentionContext: ComposerMentionContext? = null,
    turnFileRecovery: TurnFileRecovery? = null,
    readTaskOutput: (suspend (String, ULong) -> com.lingxi.code.bindings.client.ClientEvent.TaskOutputChunk?)? = null,
    onStopBackgroundTask: ((String) -> Unit)? = null,
    sendTaskMessage: (suspend (String, String) -> Boolean)? = null,
    onLoadAgentTranscript: ((String) -> Unit)? = null,
    /**
     * Expand / collapse one tool call's result body or diff, by tool-use id.
     * The expanded set lives in [ChatState] (not row-local state) because every
     * list rendering a tool call recycles its rows.
     */
    onToggleToolCall: (String) -> Unit = {},
    /** Expand / collapse the pinned plan checklist above the composer. */
    onTogglePlan: () -> Unit = {},
    /** Serves inline visualization widgets; null renders them unavailable. */
    visualizationHost: com.lingxi.code.bindings.runtime.VisualizationHost? = null,
    /** Opens the apps `LocalApp` published; null draws their cards without an Open button. */
    localAppCardLinks: LocalAppCardLinks? = null,
    /** A widget drafted a follow-up question for the composer. */
    onVisualizationFollowup: (VisualizationFollowup) -> Unit = {},
    /** The composer took the offered follow-up; its chip rides the next send. */
    onAcceptVisualizationFollowup: (VisualizationFollowup) -> Unit = {},
    onRemoveVisualizationChip: () -> Unit = {},
    linkedDetailKey: String? = null,
    onLinkedDetailHandled: () -> Unit = {},
    linkedMessageUuid: String? = null,
    onMessageLinkHandled: (Boolean) -> Unit = {},
    /** Back to the list or project page the conversation was opened from. */
    onBack: (() -> Unit)? = null,
    onOpenSettings: (() -> Unit)? = null,
    onInboxVisibleMessages: (suspend (Set<String>) -> Unit)? = null,
    inboxReadKey: String? = null,
    inboxActivityCursor: Long = 0,
    inboxReadThrough: Long = 0,
    draftReady: Boolean = true,
    readOnly: Boolean = false,
    onBranch: ((String) -> Unit)? = null,
    onReadAloud: ((String) -> kotlinx.coroutines.Job)? = null,
) {
    val suggestionLifecycle = LocalLifecycleOwner.current.lifecycle
    val suggestionInputEmpty = draftReady && draft.isEmpty() && attachment == null && state.visualizationChip == null
    val currentSuggestionContext by rememberUpdatedState(onSuggestionContext)
    val currentSuggestionInputEmpty by rememberUpdatedState(suggestionInputEmpty)
    val currentSuggestionPermission by rememberUpdatedState(pendingPermission || state.pendingQuestions.isNotEmpty())
    DisposableEffect(suggestionLifecycle, state.session.id) {
        val sessionId = state.session.id
        val observer = LifecycleEventObserver { _, _ ->
            currentSuggestionContext(sessionId,
                if (suggestionLifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) "focused" else "blurred",
                currentSuggestionInputEmpty, currentSuggestionPermission)
        }
        suggestionLifecycle.addObserver(observer)
        onDispose {
            suggestionLifecycle.removeObserver(observer)
            currentSuggestionContext(sessionId, "blurred", currentSuggestionInputEmpty, currentSuggestionPermission)
        }
    }
    LaunchedEffect(state.session.id, suggestionInputEmpty, pendingPermission, state.pendingQuestions.isNotEmpty()) {
        onSuggestionContext(state.session.id,
            if (suggestionLifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) "focused" else "blurred",
            suggestionInputEmpty, pendingPermission || state.pendingQuestions.isNotEmpty())
    }
    val t = LingXiTheme.palette
    val currentDraft by rememberUpdatedState(draft)
    val currentOnDraftChange by rememberUpdatedState(onDraftChange)
    val offeredFollowup = state.visualizationFollowup
    LaunchedEffect(state.session.id, offeredFollowup, draftReady) {
        if (!draftReady) return@LaunchedEffect
        val followup = offeredFollowup ?: return@LaunchedEffect
        currentOnDraftChange(
            if (currentDraft.isBlank()) followup.text else "$currentDraft ${followup.text}",
        )
        onAcceptVisualizationFollowup(followup)
    }
    val listState = key(state.session.id) { rememberLazyListState() }
    var followState by rememberSaveable(state.session.id, stateSaver = TranscriptFollowStateSaver) {
        mutableStateOf(TranscriptFollowState())
    }
    // The ONE ordered transcript list. Every row the LazyColumn shows comes
    // from this builder, so ordering and item keys live in a single testable
    // place (see ChatRenderItem.kt).
    var retainedMessageAnchor by remember(state.session.id) { mutableStateOf<String?>(null) }
    val anchor = linkedMessageUuid ?: retainedMessageAnchor
    val history = remember(state.historyKey(anchor)) { buildChatHistory(state, anchor) }
    val renderItems = remember(history, state.streamingMessage, state.shellTools, state.streaming && state.agentRun == null) {
        history.withTail(state)
    }
    PrefetchChatThumbnails(renderItems, listState, remoteImageCacheKey, loadRemoteImage)
    val slackPx = with(LocalDensity.current) { TranscriptFollow.BOTTOM_SLACK.roundToPx() }
    // Whether the reader is parked at the tail, measured from the real layout.
    // Only the FINAL row's end says anything about the end of the content: the
    // last row on screen always ends at the viewport edge whether or not the
    // transcript does, and a final row taller than the viewport keeps its newest
    // lines below the fold even with its top aligned.
    val isAtBottom by remember(listState, slackPx) {
        derivedStateOf {
            val layout = listState.layoutInfo
            val lastVisible = layout.visibleItemsInfo.lastOrNull()
            TranscriptFollow.isAtBottom(
                totalItemsCount = layout.totalItemsCount,
                lastVisibleIndex = lastVisible?.index,
                lastVisibleEndOffset = lastVisible?.let { it.offset + it.size },
                viewportEndOffset = layout.viewportEndOffset,
                slackPx = slackPx,
                canScrollForward = listState.canScrollForward,
                hasBottomAnchor = true,
                afterContentPadding = layout.afterContentPadding,
            )
        }
    }
    val rearmTail: () -> Unit = { followState = followState.resume() }
    val currentBottomAnchor by rememberUpdatedState(renderItems.size)
    val currentCanFollow by rememberUpdatedState(
        (state.sessionReady || readOnly) && !state.sessionTransitioning && linkedMessageUuid == null,
    )
    val keyboard by rememberUpdatedState(LocalSoftwareKeyboardController.current)
    val keyboardVisible by rememberUpdatedState(!readOnly && WindowInsets.isImeVisible)
    val transcriptGestures = remember(listState) {
        object : NestedScrollConnection {
            private var firstIndex = 0
            private var firstOffset = 0
            private var canDismissKeyboard = false
            private var dismissingKeyboard = false

            fun onPress() {
                // Reaching the first row while reading history is not a dismissal.
                canDismissKeyboard = keyboardVisible && keyboard != null && !listState.canScrollBackward
                dismissingKeyboard = false
            }

            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                firstIndex = listState.firstVisibleItemIndex
                firstOffset = listState.firstVisibleItemScrollOffset
                return Offset.Zero
            }

            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                // A nested tool/terminal can consume the gesture itself. Only
                // scrolling this transcript changes its follow intent.
                if (source == NestedScrollSource.UserInput &&
                    (listState.firstVisibleItemIndex != firstIndex ||
                        listState.firstVisibleItemScrollOffset != firstOffset)
                ) {
                    followState = followState.userScroll(consumed.y)
                } else if (source == NestedScrollSource.UserInput && available.y < 0 && !listState.canScrollForward) {
                    // A user can deliberately rejoin after a collapsed row has
                    // brought the tail into view, even with no distance left.
                    followState = followState.userScroll(available.y)
                }
                // Let Android hide the IME once. Disposing imeNestedScroll during
                // an animation request can resume its continuation twice on cancellation.
                if (source == NestedScrollSource.UserInput && followState.pointerDown) {
                    if (canDismissKeyboard && (!keyboardVisible || listState.canScrollBackward)) {
                        canDismissKeyboard = false
                    }
                    if (canDismissKeyboard && available.y > 0f) {
                        canDismissKeyboard = false
                        dismissingKeyboard = true
                        keyboard?.hide()
                    }
                    // Don't let this same pull also dismiss a surrounding side-chat sheet.
                    if (dismissingKeyboard && available.y > 0f) return Offset(0f, available.y)
                }
                return Offset.Zero
            }

            override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity {
                val dismissing = dismissingKeyboard
                dismissingKeyboard = false
                return if (dismissing && available.y > 0f) Velocity(0f, available.y) else Velocity.Zero
            }
        }
    }
    // Observe measured content, including same-row streaming, image/tool
    // expansion and IME/composer resizing. Measuring a larger bottom gap must
    // not itself detach the reader. collectLatest cancels a pending correction
    // as soon as a touch or a scroll changes the user's intent.
    LaunchedEffect(listState, slackPx) {
        snapshotFlow {
            val layout = listState.layoutInfo
            TranscriptViewport(
                totalItems = layout.totalItemsCount,
                lastVisibleIndex = layout.visibleItemsInfo.lastOrNull()?.index,
                lastVisibleEnd = layout.visibleItemsInfo.lastOrNull()?.let { it.offset + it.size },
                viewportStart = layout.viewportStartOffset,
                viewportEnd = layout.viewportEndOffset,
                afterContentPadding = layout.afterContentPadding,
                canScrollForward = listState.canScrollForward,
                scrolling = listState.isScrollInProgress,
                follow = followState,
                bottomAnchor = currentBottomAnchor,
                canFollow = currentCanFollow,
            )
        }.collectLatest { viewport ->
            followState = followState.measured(
                atBottom = viewport.isAtBottom(slackPx),
                scrolling = viewport.scrolling,
            )
            if (viewport.canFollow && followState.shouldPin(viewport.scrolling) &&
                viewport.totalItems == viewport.bottomAnchor + 1
            ) {
                // The zero-height row after all real rows reaches the true end,
                // including when the final message is taller than the viewport.
                // Explicit send/jump also cancels an old fling; passive layout
                // correction waits until user scrolling has finished.
                if (viewport.canScrollForward || followState.explicitResume) {
                    listState.scrollToItem(viewport.bottomAnchor)
                }
                followState = followState.resumeHandled()
            }
        }
    }

    var linkedRowHighlight by remember(state.session.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(listState, linkedMessageUuid, state.sessionReady, state.sessionTransitioning, state.messages) {
        val uuid = linkedMessageUuid ?: return@LaunchedEffect
        retainedMessageAnchor = uuid
        if (!state.sessionReady || state.sessionTransitioning) return@LaunchedEffect
        val index = messageLinkRenderIndex(renderItems, state.messages, uuid)
        if (index >= 0) {
            followState = followState.navigateToMessage()
            linkedRowHighlight = renderItems[index].key
            listState.scrollToItem(index)
        }
        onMessageLinkHandled(index >= 0)
    }

    ConversationDetailHost(state, linkedDetailKey, onLinkedDetailHandled, modifier = modifier,
        readTaskOutput = readTaskOutput, onStopBackgroundTask = onStopBackgroundTask,
        sendTaskMessage = sendTaskMessage.takeUnless { readOnly || remoteModelSelection },
        onLoadAgentTranscript = onLoadAgentTranscript) {
    val inboxLifecycle by suggestionLifecycle.currentStateFlow.collectAsState()
    val latestVisibleInboxCallback by rememberUpdatedState(onInboxVisibleMessages)
    val visibleInboxRows by remember(listState) {
        derivedStateOf {
            val info = listState.layoutInfo
            info.visibleItemsInfo.filter { it.offset < info.viewportEndOffset && it.offset + it.size > info.viewportStartOffset }
                .mapNotNull { it.key as? String }.toSet()
        }
    }
    val renderedInboxIdentities = if (onInboxVisibleMessages != null) {
        remember(history, visibleInboxRows) {
            history.rows.asSequence().filterIsInstance<ChatRenderItem.Message>().filter { it.key in visibleInboxRows }
                .flatMap { (listOfNotNull(it.message.transcriptUuid) + it.message.transcriptAliases).asSequence() }.toSet()
        }
    } else emptySet()
    val canObserveInbox = onInboxVisibleMessages != null && inboxReadKey != null &&
        inboxLifecycle.isAtLeast(Lifecycle.State.RESUMED) && LocalWindowInfo.current.isWindowFocused && linkedMessageUuid == null
    var confirmedInboxResults by remember(state.session.id, inboxReadKey) { mutableStateOf(emptySet<String>()) }
    if (canObserveInbox) {
        for (uuid in renderedInboxIdentities) key(uuid) {
            LaunchedEffect(state.session.id, inboxReadKey, uuid) {
                if (uuid !in confirmedInboxResults) {
                    kotlinx.coroutines.delay(300)
                    confirmedInboxResults = (confirmedInboxResults + uuid).toList().takeLast(1024).toSet()
                }
            }
        }
    }
    LaunchedEffect(state.session.id, inboxReadKey, confirmedInboxResults, inboxActivityCursor, inboxReadThrough, canObserveInbox) {
        if (canObserveInbox && confirmedInboxResults.isNotEmpty()) {
            latestVisibleInboxCallback?.invoke(confirmedInboxResults)
        }
    }
    Box(modifier = Modifier.fillMaxSize().background(t.windowBg)) {
        Column(modifier = Modifier.fillMaxSize()) {
            // A restored, indexed handoff can be an existing session with no
            // submitted messages. It still needs the source and project picker.
            val isNewChat = renderItems.firstOrNull() is ChatRenderItem.Empty ||
                (handoffSourceMode != null && !state.streaming && state.messages.isEmpty())
            val currentOnVisualizationFollowup by rememberUpdatedState(onVisualizationFollowup)
            val visualizationContext = remember(visualizationHost, state.session.id, isDark) {
                VisualizationScreenContext(
                    host = visualizationHost,
                    sessionId = state.session.id,
                    dark = isDark,
                    onFollowup = { currentOnVisualizationFollowup(it) },
                )
            }
            if (showTopBar) CompositionLocalProvider(LocalAppCardHost provides localAppCardLinks,
                LocalToolImageHost provides ToolImageHost(remoteImageCacheKey, loadRemoteImage),
                LocalVisualizationContext provides visualizationContext) {
                PageTopBar(
                    title = {
                        ConversationTitle(
                            title = state.session.title,
                            context = listOf(sessionModeLabel(sessionMode), workspaceName)
                                .filter(String::isNotBlank).joinToString(" · "),
                            onClick = onOpenSessionPanel?.takeIf { !isNewChat && state.session.id != "new" },
                        )
                    },
                    onBack = onBack,
                    backModifier = Modifier.testTag(UiTags.CONVERSATION_BACK),
                ) {
                    IconButton(onClick = onNewChat) {
                        Icon(Icons.Outlined.AddComment, contentDescription = stringResource(R.string.chat_new_chat))
                    }
                    ConversationSummaryMenu(
                        state = state,
                        onToggleToolCall = onToggleToolCall,
                        onOpenFiles = onOpenFiles,
                        onOpenComputerUseSettings = onOpenComputerUseSettings,
                        turnFileRecovery = turnFileRecovery,
                        onOpenSideChats = onOpenSideChats,
                        onOpenSettings = onOpenSettings,
                        onSwitchSpace = onSwitchSpace?.takeIf { modeSelectionEnabled && !isNewChat },
                        onContinueInOtherMode = onContinueInOtherMode?.takeUnless { isNewChat },
                    )
                }
            }
            OfflineBanner(visible = showOfflineBanner, onDismiss = onDismissOffline, onRetry = onRetryOffline)
            Box(modifier = Modifier.weight(1f)) {
                CompositionLocalProvider(
                    LocalResponseActions provides rememberResponseActions(state.session.id, onReadAloud),
                    LocalToolImageHost provides ToolImageHost(remoteImageCacheKey, loadRemoteImage),
                    LocalVisualizationContext provides visualizationContext,
                    LocalAppCardHost provides localAppCardLinks,
                ) {
                    MessageList(
                        state = state,
                        items = renderItems,
                        replyIds = remember(history, state.isStreaming) { finalReplyIds(history.rows, state.isStreaming) },
                        onBranch = onBranch,
                        listState = listState,
                        onShare = onShare,
                        linkedRowHighlight = linkedRowHighlight,
                        onOpenTerminal = onOpenTerminal,
                        onToggleToolCall = onToggleToolCall,
                        remoteImageCacheKey = remoteImageCacheKey,
                        loadRemoteImage = loadRemoteImage,
                        modifier = Modifier.fillMaxSize()
                            .nestedScroll(transcriptGestures)
                            .pointerInput(listState) {
                                try {
                                    awaitPointerEventScope {
                                        while (true) {
                                            val event = awaitPointerEvent(PointerEventPass.Initial)
                                            if (event.changes.any { it.pressed && !it.previousPressed }) {
                                                if (!followState.pointerDown) transcriptGestures.onPress()
                                                onDismissCommandResult()
                                            }
                                            followState = if (event.changes.any { it.pressed }) {
                                                followState.pointerDown()
                                            } else {
                                                followState.pointerUp()
                                            }
                                        }
                                    }
                                } finally {
                                    followState = followState.pointerUp()
                                }
                            },
                    )
                }
                // The way back for a reader who scrolled up. An empty chat has
                // nothing to jump to, even when its hero overflows a short screen.
                if (!followState.followsLatest && !isAtBottom && !isNewChat) {
                    JumpToLatestButton(
                        onClick = { rearmTail() },
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(end = 16.dp, bottom = 16.dp),
                    )
                }
                Column(
                    modifier = Modifier.align(Alignment.TopCenter),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    state.error?.takeUnless { modelSetupRequired }?.let {
                        ErrorBanner(
                            error = it,
                            onDismiss = onDismissError,
                            modifier = Modifier.widthIn(max = 560.dp),
                        )
                    }
                    state.compactRejectionId?.let { id ->
                        val accessibilityManager = androidx.compose.ui.platform.LocalAccessibilityManager.current
                        LaunchedEffect(id) {
                            delay(accessibilityManager?.calculateRecommendedTimeoutMillis(5_000, containsText = true, containsControls = true) ?: 5_000)
                            onDismissCompactRejection()
                        }
                        CompactRejectionAlert(
                            onDismiss = onDismissCompactRejection,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                        )
                    }
                }
            }
            if (computerUseSetup != null && onOpenComputerUseSettings != null) {
                if (computerUseSetup.sessionActive || computerUseSetup.sessionStarting) {
                    ComputerUseSessionRow(computerUseSetup, onOpenComputerUseSettings, onStopComputerUse)
                } else {
                    ComputerUseSetupBanner(
                        status = computerUseSetup,
                        onOpenComputerUseSettings = onOpenComputerUseSettings,
                        onDismiss = onDismissComputerUseSetup,
                    )
                }
            }
            if (modelSetupRequired) {
                ModelSetupBanner(onOpenModelSettings = onOpenModelSettings, availabilityNotice = modelAvailabilityNotice)
            }
            state.agentRun?.takeIf { it.active }?.let { run ->
                run.retry?.let { ReconnectNotice(it, run.turnId, Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) }
            }
            state.compaction?.let { CompactionProgressRow(it) }
            if (audioGuidance != null) {
                AudioSetupBanner(audioGuidance, onOpenVoiceSettings, onDismissAudioGuidance, audioQuotaLabel)
            }
            if (isNewChat && showNewChatControls) {
                if (handoffSourceMode != null && onOpenHandoffSource != null) {
                    TextButton(
                        onClick = onOpenHandoffSource,
                        enabled = modeSelectionEnabled,
                        modifier = Modifier.padding(horizontal = 10.dp).testTag("conversation.handoff-source"),
                    ) {
                        LXIcon(LXIconName.Share, size = 16.dp, color = t.accent)
                        Text(stringResource(R.string.session_handoff_open_source, sessionModeLabel(handoffSourceMode)),
                            Modifier.padding(start = 6.dp), color = t.accent)
                    }
                }
                NewChatBar(
                    mode = sessionMode,
                    workspaceName = workspaceName,
                    onSelectMode = onSelectNewChatMode,
                    onPickWorkspace = onPickWorkspace,
                    modeSelectionEnabled = modeSelectionEnabled,
                )
            }
            if (onWithdrawQueuedPrompt != null && state.editableQueuedPrompts.isNotEmpty() &&
                !state.sessionTransitioning && !readOnly
            ) {
                Column(Modifier.fillMaxWidth().heightIn(max = 144.dp).verticalScroll(rememberScrollState())) {
                    state.editableQueuedPrompts.forEach { (turnId, preview) ->
                        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(preview, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.bodySmall)
                            TextButton(onClick = { onWithdrawQueuedPrompt(turnId) },
                                enabled = !state.cancellationInFlight && state.withdrawingQueuedPrompt == null) {
                                Text(stringResource(R.string.chat_queued_edit))
                            }
                        }
                    }
                }
            }
            if (hasUnsentDraft && !readOnly) {
                TextButton(onClick = onRestoreUnsentDraft, enabled = draftReady && canRestoreUnsentDraft) {
                    Text(stringResource(R.string.chat_restore_unsent_message))
                }
            }
            if (!state.sessionTransitioning && (state.pluginToast != null || state.pluginStatuses.isNotEmpty())) {
                Column(Modifier.fillMaxWidth().heightIn(max = 100.dp).verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 4.dp)
                    .semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite }) {
                    state.pluginToast?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                    state.pluginStatuses.values.forEach { Text(it, style = MaterialTheme.typography.bodySmall) }
                }
            }
            if (state.creditsExhausted && !state.isStreaming && !state.sessionTransitioning && !readOnly && !remoteModelSelection) {
                Text(stringResource(R.string.provider_account_unavailable_quota),
                    Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
                        .semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodySmall, color = LingXiTheme.palette.danger)
            }
            if (state.storagePaused && !readOnly && !remoteModelSelection) {
                val retryPrompt = stringResource(R.string.chat_storage_resume_prompt)
                val canRetry = draftReady && state.sessionReady && !state.sessionTransitioning && !state.isStreaming &&
                    !state.cancellationInFlight && !state.durableRecoveryBlocked && !pendingPermission &&
                    !modelSetupRequired && draft.isEmpty() && attachment == null && attachments.isEmpty() &&
                    state.visualizationChip == null && state.pendingQuestions.isEmpty()
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)
                    .semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Assertive }
                    .testTag("conversation.storage-paused")) {
                    Text(stringResource(R.string.chat_storage_full), color = LingXiTheme.palette.danger,
                        style = MaterialTheme.typography.titleSmall)
                    Text(stringResource(R.string.chat_storage_hint), style = MaterialTheme.typography.bodySmall)
                    TextButton(enabled = canRetry, onClick = {
                        sendComposerIfAdmitted(
                            admitted = onSendPreflight(retryPrompt, null),
                            send = { onSendWithAttachment(retryPrompt, null) },
                            clearDraft = { onDraftChange("") },
                            removeAttachment = onRemoveAttachment,
                            followTail = rearmTail,
                        )
                    }) { Text(stringResource(R.string.chat_storage_retry)) }
                }
            }
            onRetryAuthoring?.let { retry ->
                TextButton(onClick = retry) { Text(stringResource(R.string.common_retry)) }
            }
            if (!readOnly) Composer(
                mentionContext = mentionContext,
                text = draft,
                historySessionKey = state.session.id,
                historyMessages = if (state.sessionTransitioning) emptyList() else remember(state.messages) {
                    state.messages.filter { it.role == com.lingxi.code.model.Role.User }.map { it.text }
                },
                slashCommands = state.slashCommands,
                commandResult = state.commandResult.takeUnless { state.sessionTransitioning },
                onDismissCommandResult = onDismissCommandResult,
                promptSuggestion = state.promptSuggestion,
                promptSuggestionNotice = state.promptSuggestionNotice,
                onLocalCommandSubmission = onLocalCommandSubmission,
                onRunUtility = onRunUtility,
                suggestionTurnKey = "${state.session.id}:${state.promptSuggestionUuid}",
                onSuggestionFeedback = { action -> state.promptSuggestionUuid?.let { uuid ->
                    onSuggestionFeedback(state.session.id, uuid, action)
                } },
                onTextChange = onDraftChange,
                model = state.model,
                availableModels = state.availableModels,
                contextUsage = state.contextUsage.takeUnless { state.sessionTransitioning },
                effectivePermissionMode = effectivePermissionMode,
                onOpenPermissionSettings = onOpenPermissionSettings,
                onModelChange = onSelectModel,
                reasoning = state.reasoning,
                onReasoningChange = onSelectReasoning,
                fastMode = state.fastMode,
                fastModePending = state.pendingFastMode != null || !state.sessionReady || state.sessionTransitioning,
                onSetFastMode = onSetFastMode,
                onSend = {
                    if (modelSetupRequired) {
                        onOpenModelSettings()
                    } else if (state.sessionReady && !state.sessionTransitioning) {
                        sendComposerIfAdmitted(
                            admitted = onSendPreflight(draft, attachment),
                            send = { onSendWithAttachment(draft, attachment) },
                            clearDraft = { onDraftChange("") },
                            removeAttachment = onRemoveAttachment,
                            followTail = rearmTail,
                        )
                    }
                },
                dictation = dictation,
                onMicClick = onMicClick,
                onMicHoldStart = onMicHoldStart,
                onMicHoldRelease = onMicHoldRelease,
                recordingAction = recordingAction,
                onFlowModeClick = onFlowModeClick,
                flowModeActive = flowModeActive,
                voiceInputSupported = voiceInputSupported,
                voiceConversationSupported = voiceConversationSupported,
                onCameraClick = onCameraClick,
                attachment = attachment,
                onRemoveAttachment = onRemoveAttachment,
                attachments = attachments,
                onRemoveAttachmentAt = onRemoveAttachmentAt,
                visualizationChip = state.visualizationChip,
                onRemoveVisualizationChip = onRemoveVisualizationChip,
                isStreaming = state.isStreaming && sideChatInput(draft) == null,
                showDiscardRecovery = state.durableRecoveryBlocked,
                enabled = draftReady && (sideChatInput(draft) != null || !state.durableRecoveryBlocked) &&
                    (modelSetupRequired || (state.sessionReady && !state.sessionTransitioning)),
                // Keep the editor enabled during engine loading once its draft is known.
                inputEnabled = draftReady && !state.durableRecoveryBlocked,
                modelSetupRequired = modelSetupRequired,
                modelAvailabilityNotice = modelAvailabilityNotice,
                onOpenModelSettings = onOpenModelSettings,
                modelProviderStatuses = modelProviderStatuses,
                sessionAccounts = sessionAccounts,
                accountRepository = accountRepository,
                accountUsage = state.accountUsage,
                accountModelAvailability = accountModelAvailability,
                remoteModelSelection = remoteModelSelection,
                onOpenProviderSettings = onOpenProviderSettings,
                onStop = onStop,
                onDiscardRecovery = onDiscardRecoveredTurn,
            )
        }

    }

    }

    pendingQuestionForSheet(state)?.let { request ->
        val sheetState = rememberModalBottomSheetState(
            confirmValueChange = ::pendingQuestionSheetAllowsTransition,
        )
        ModalBottomSheet(
            onDismissRequest = {},
            sheetState = sheetState,
        ) {
            AskUserQuestionCard(
                request = request,
                onSubmit = onAnswerQuestion,
                onCancel = onCancelQuestion,
                modifier = Modifier
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 24.dp),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
internal fun pendingQuestionSheetAllowsTransition(target: SheetValue): Boolean =
    target != SheetValue.Hidden

/** Setup guidance is scoped to the apps requested by the current tool call. */
data class ComputerUseSetupStatus(
    val accessibilityEnabled: Boolean,
    val appAuthorized: Boolean,
    val sessionActive: Boolean,
    val sessionStarting: Boolean = false,
    val browserRequired: Boolean = false,
    val tierInsufficient: Boolean = false,
) {
    val ready: Boolean
        get() = accessibilityEnabled && appAuthorized && sessionActive

    fun missingSteps(strings: ConversationStrings = DefaultConversationStrings): String =
        buildList {
            if (!accessibilityEnabled) {
                add(strings.resolve(R.string.chat_computer_use_missing_accessibility, "启用 LingXi 无障碍服务"))
            }
            if (!appAuthorized) {
                add(when {
                    tierInsufficient -> strings.resolve(R.string.chat_computer_use_missing_tier, "调整目标应用权限")
                    browserRequired -> strings.resolve(R.string.chat_computer_use_missing_browser, "授权浏览器")
                    else -> strings.resolve(R.string.chat_computer_use_missing_app, "授权目标应用")
                })
            }
            if (!sessionActive) {
                add(if (sessionStarting) {
                    strings.resolve(R.string.settings_cu_state_starting, "启动中")
                } else {
                    strings.resolve(R.string.settings_cu_start_session, "启动控制会话")
                })
            }
        }.joinToString("、")
}

@Composable
private fun ConversationTitle(title: String, context: String, onClick: (() -> Unit)?) {
    val action = if (onClick == null) Modifier else Modifier
        .testTag(UiTags.SESSION_TITLE)
        .clickable(role = Role.Button, onClickLabel = stringResource(R.string.chat_session_panel_a11y), onClick = onClick)
    Row(
        modifier = Modifier.heightIn(min = 48.dp).widthIn(min = 48.dp)
            .semantics(mergeDescendants = true) { heading(); stateDescription = context }
            .then(action),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(title, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.titleMedium,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (onClick != null) {
            Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** Stable key for the zero-height row that marks the end of the transcript. */
private const val TRANSCRIPT_BOTTOM_ANCHOR = "transcript.bottom-anchor"

// LazyListState saves its reading position across Activity recreation. Save
// the matching intent too, without restoring a stale finger/fling interaction.
private val TranscriptFollowStateSaver = Saver<TranscriptFollowState, Boolean>(
    save = { it.followsLatest },
    restore = { TranscriptFollowState(followsLatest = it) },
)

private data class TranscriptViewport(
    val totalItems: Int,
    val lastVisibleIndex: Int?,
    val lastVisibleEnd: Int?,
    val viewportStart: Int,
    val viewportEnd: Int,
    val afterContentPadding: Int,
    val canScrollForward: Boolean,
    val scrolling: Boolean,
    val follow: TranscriptFollowState,
    val bottomAnchor: Int,
    val canFollow: Boolean,
) {
    fun isAtBottom(slackPx: Int) = TranscriptFollow.isAtBottom(
        totalItemsCount = totalItems,
        lastVisibleIndex = lastVisibleIndex,
        lastVisibleEndOffset = lastVisibleEnd,
        viewportEndOffset = viewportEnd,
        slackPx = slackPx,
        canScrollForward = canScrollForward,
        hasBottomAnchor = true,
        afterContentPadding = afterContentPadding,
    )
}

@Composable
private fun MessageList(
    state: ChatState,
    items: List<ChatRenderItem>,
    replyIds: Set<String>,
    onBranch: ((String) -> Unit)?,
    listState: androidx.compose.foundation.lazy.LazyListState,
    onShare: (String) -> Unit = {},
    linkedRowHighlight: String? = null,
    onOpenTerminal: (sessionId: String, initCommand: String) -> Unit = { _, _ -> },
    onToggleToolCall: (String) -> Unit = {},
    remoteImageCacheKey: String,
    loadRemoteImage: (suspend (String, Boolean) -> ByteArray)?,
    modifier: Modifier = Modifier,
) {
    val currentOnShare by rememberUpdatedState(onShare)
    val currentOnToggleToolCall by rememberUpdatedState(onToggleToolCall)
    val stableOnToggleToolCall = remember { { id: String -> currentOnToggleToolCall(id) } }
    val stableOnShare = remember { { text: String -> currentOnShare(text) } }
    val currentOnOpenTerminal by rememberUpdatedState(onOpenTerminal)
    val currentSessionId by rememberUpdatedState(state.session.id)
    val currentUriHandler by rememberUpdatedState(androidx.compose.ui.platform.LocalUriHandler.current)
    val stableOnOpenLink = remember {
        { link: String ->
            val uri = runCatching { android.net.Uri.parse(link) }.getOrNull()
            if (uri?.scheme == "lingxi" && uri.host == "open_terminal") {
                currentOnOpenTerminal(
                    uri.getQueryParameter("sessionId")
                        ?.takeIf(String::isNotBlank)
                        ?: currentSessionId,
                    uri.getQueryParameter("initCommand").orEmpty(),
                )
            } else if (uri?.scheme?.lowercase() in setOf("https", "http", "mailto")) {
                runCatching { currentUriHandler.openUri(link) }
            }
        }
    }
    LazyColumn(
        state = listState,
        modifier = modifier.fillMaxWidth(),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(
            start = 16.dp, end = 16.dp, top = 18.dp, bottom = 8.dp,
        ),
    ) {
        // ONE list, ONE itemsIndexed() block: order and keys come from
        // buildChatRenderItems, which preserves the exact visual order and
        // stable keys of the old hand-stitched blocks.
        itemsIndexed(
            items = items,
            key = { _, item -> item.key },
            contentType = { _, item -> item.contentType },
        ) { index, item ->
            Column(Modifier.fillMaxWidth().padding(top = transcriptSpacingBefore(items.getOrNull(index - 1), item).dp)) {
                when (item) {
                    ChatRenderItem.Empty -> BoxWithConstraints(Modifier.fillParentMaxHeight().fillMaxWidth()) {
                        val fontScale = androidx.compose.ui.platform.LocalDensity.current.fontScale
                        EmptyState(compact = maxHeight < (200 * fontScale).dp,
                            modifier = Modifier.fillMaxWidth().height(minOf(maxHeight, 360.dp)))
                    }
                    is ChatRenderItem.Tools -> Column(Modifier.background(if (item.key == linkedRowHighlight) LingXiTheme.palette.accent.copy(alpha = 0.12f) else androidx.compose.ui.graphics.Color.Transparent)) {
                        ToolGroupView(TranscriptBlock.Tools(item.calls, item.anchor), state.expandedToolCalls, stableOnToggleToolCall, state.sessionAgents)
                    }
                    is ChatRenderItem.SkillInstructions -> SkillInstructionsView(
                        name = item.name, text = item.message.text,
                        expanded = "skill:${item.key}" in state.expandedToolCalls,
                        onToggle = { stableOnToggleToolCall("skill:${item.key}") }, onOpenLink = stableOnOpenLink,
                    )
                    is ChatRenderItem.Message, is ChatRenderItem.Streaming -> Column(Modifier.background(if (item.key == linkedRowHighlight) LingXiTheme.palette.accent.copy(alpha = 0.12f) else androidx.compose.ui.graphics.Color.Transparent)) {
                        MessageBubble(
                            streaming = item is ChatRenderItem.Streaming,
                            finalReply = item.key in replyIds,
                            onBranch = onBranch,
                            message = when (item) {
                                is ChatRenderItem.Message -> item.message
                                is ChatRenderItem.Streaming -> item.message
                                else -> error("Expected a message row")
                            },
                            bottomSpacing = 0.dp,
                            onShare = stableOnShare,
                            onOpenLink = stableOnOpenLink,
                            expandedToolCalls = state.expandedToolCalls,
                            onToggleToolCall = stableOnToggleToolCall,
                            agents = state.sessionAgents,
                            remoteImageCacheKey = remoteImageCacheKey,
                            loadRemoteImage = loadRemoteImage,
                        )
                    }
                    is ChatRenderItem.AgentRun -> {
                        if (item.changes.isNotEmpty()) {
                            val key = "changes:${item.key}"
                            TurnFileChangesView(item.changes, key in state.expandedToolCalls) { stableOnToggleToolCall(key) }
                        }
                        AgentRunTimeline(
                            state = item.run,
                            expandedToolCalls = state.expandedToolCalls,
                            onToggleToolCall = stableOnToggleToolCall,
                            agents = state.sessionAgents,
                        )
                    }
                    is ChatRenderItem.Shell -> ShellToolCard(
                        state = item.shell,
                        onOpenTerminal = onOpenTerminal,
                        modifier = Modifier.padding(vertical = 4.dp),
                    )
                    ChatRenderItem.StreamingIndicator -> StreamingRow()
                    is ChatRenderItem.Visualization -> VisualizationCard(item.status, item.reference)
                }
            }
        }
        // Zero-height anchor past the last real row, so scrolling to the latest
        // reaches the true end of the content. Aligning a tall final row's top
        // is not the same thing: its newest lines stay below the fold.
        item(key = TRANSCRIPT_BOTTOM_ANCHOR) { Spacer(Modifier.height(0.dp)) }
    }
}

/**
 * Floating "back to the newest output" control. Shown only while the reader is
 * detached from the tail, and it is the only path back besides sending a prompt.
 */
@Composable
private fun JumpToLatestButton(onClick: () -> Unit, modifier: Modifier = Modifier) {
    val t = LingXiTheme.palette
    val label = stringResource(R.string.chat_jump_to_latest)
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .size(48.dp)
            .clip(CircleShape)
            .background(t.surface)
            .border(0.5.dp, t.border, CircleShape)
            .clickable(onClick = onClick)
            .semantics {
                role = Role.Button
                contentDescription = label
            }
            .testTag(UiTags.CHAT_JUMP_TO_LATEST),
    ) {
        LXIcon(name = LXIconName.Chevron, size = 16.dp, color = t.text2, stroke = 1.8f)
    }
}

/** The empty chat uses the remaining viewport; configuration banners can shrink it. */
@Composable
private fun EmptyState(compact: Boolean, modifier: Modifier = Modifier) {
    val t = LingXiTheme.palette
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = if (compact) 8.dp else 16.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        if (!compact) {
            LXIcon(name = LXIconName.Sparkle, size = 24.dp, color = t.accent)
            Spacer(Modifier.size(10.dp))
        }
        Text(
            stringResource(R.string.chat_start_new_conversation),
            color = t.text,
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.SemiBold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
        )
        if (!compact) {
            Spacer(Modifier.size(10.dp))
            Text(
                stringResource(R.string.chat_new_chat_hint),
                color = t.text3,
                style = androidx.compose.material3.MaterialTheme.typography.bodyMedium,
                textAlign = TextAlign.Center,
                modifier = Modifier.widthIn(max = 300.dp),
            )
        }
    }
}

@Composable
private fun CompactionProgressRow(progress: CompactionProgressUi) {
    val t = LingXiTheme.palette
    val completed = progress.status == CompactionProgressStatus.Completed
    val startedAt = progress.startedAtMillis
    var elapsedMs by remember(startedAt, progress.phaseStartedAtMillis, progress.status) {
        mutableLongStateOf(startedAt?.let { (compactionClockMillis() - it).coerceAtLeast(0L) } ?: 0L)
    }
    LaunchedEffect(progress.startedAtMillis, progress.phaseStartedAtMillis, progress.status) {
        if (progress.status != CompactionProgressStatus.Running || startedAt == null) return@LaunchedEffect
        while (true) {
            elapsedMs = (compactionClockMillis() - startedAt).coerceAtLeast(0L)
            delay(1_000)
        }
    }
    val percent = compactProgressPercent(if (progress.unknownPhase) "unknown" else progress.phase, (startedAt ?: 0L) + elapsedMs - (progress.phaseStartedAtMillis ?: 0L))
    val color = when (progress.status) {
        CompactionProgressStatus.Running -> t.accent
        CompactionProgressStatus.Completed, CompactionProgressStatus.Skipped -> t.ok
        CompactionProgressStatus.Failed -> t.danger
    }
    val title = when (progress.status) {
        CompactionProgressStatus.Running -> stringResource(when (if (progress.unknownPhase) "unknown" else progress.phase) {
            "queued" -> R.string.chat_compaction_waiting
            "preparing" -> R.string.chat_compaction_preparing
            "summarizing" -> R.string.chat_compaction_summarizing
            "restoring" -> R.string.chat_compaction_restoring
            else -> R.string.chat_compacting_context
        })
        CompactionProgressStatus.Completed -> stringResource(R.string.chat_compacted_label)
        CompactionProgressStatus.Skipped -> stringResource(R.string.chat_compaction_skipped)
        CompactionProgressStatus.Failed -> stringResource(R.string.chat_compaction_failed)
    }
    val detail = when (progress.status) {
        CompactionProgressStatus.Running -> if (percent == null) "" else stringResource(
            R.string.chat_compaction_progress,
            percent,
            elapsedMs / 1_000,
        )
        CompactionProgressStatus.Completed -> if (progress.messagesBefore == null ||
            progress.messagesAfter == null || progress.bytesSaved == null
        ) "" else stringResource(
            R.string.chat_compaction_status,
            progress.messagesBefore ?: 0,
            progress.messagesAfter ?: 0,
            formatCompactBytes(progress.bytesSaved ?: 0L),
        )
        CompactionProgressStatus.Failed -> progress.detail.orEmpty()
        CompactionProgressStatus.Skipped -> ""
    }

    Row(
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(11.dp),
        modifier = Modifier
            .widthIn(max = 560.dp)
            .fillMaxWidth()
            .testTag("conversation.compaction-status")
            .padding(horizontal = 14.dp, vertical = 6.dp)
            .then(if (completed) Modifier
                .background(t.surfaceActive.copy(alpha = 0.32f), RoundedCornerShape(12.dp))
                .border(1.dp, t.border.copy(alpha = 0.4f), RoundedCornerShape(12.dp))
                .padding(12.dp) else Modifier)
            .semantics { contentDescription = "$title. $detail" },
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(22.dp).then(
                if (completed) Modifier.background(t.ok.copy(alpha = 0.12f), CircleShape) else Modifier,
            ),
        ) {
            LXIcon(
                name = when (progress.status) {
                    CompactionProgressStatus.Running -> LXIconName.Book
                    CompactionProgressStatus.Completed, CompactionProgressStatus.Skipped -> LXIconName.Check
                    CompactionProgressStatus.Failed -> LXIconName.X
                },
                size = if (completed) 13.dp else 17.dp,
                color = color,
            )
        }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.weight(1f)) {
            Text(
                title,
                modifier = if (progress.status == CompactionProgressStatus.Running) {
                    Modifier.compactionTextSweep(t.text)
                } else Modifier,
                color = if (completed) t.text else color,
                style = MaterialTheme.typography.bodySmall,
                fontWeight = if (completed) FontWeight.SemiBold else FontWeight.Medium,
            )
            if (detail.isNotEmpty()) {
                Text(detail, color = t.text3, style = MaterialTheme.typography.labelSmall, maxLines = if (completed) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
            }
            progress.summary?.let { summary ->
                var expanded by remember(summary) { mutableStateOf(false) }
                Text(
                    stringResource(if (expanded) R.string.chat_run_collapse else R.string.chat_run_expand),
                    modifier = Modifier.clickable(role = Role.Button) { expanded = !expanded },
                    color = t.text, style = MaterialTheme.typography.labelMedium,
                )
                if (expanded) {
                    androidx.compose.foundation.text.selection.SelectionContainer {
                        Text(summary, Modifier.heightIn(max = 144.dp).verticalScroll(rememberScrollState()),
                            color = t.text, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            if (progress.status == CompactionProgressStatus.Running && percent != null) {
                LinearProgressIndicator(
                    progress = { percent / 100f },
                    color = color,
                    trackColor = t.surfaceActive,
                    modifier = Modifier.fillMaxWidth(),
                )
            } else if (progress.status == CompactionProgressStatus.Running) {
                LinearProgressIndicator(
                    color = color,
                    trackColor = t.surfaceActive,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

@Composable
private fun Modifier.compactionTextSweep(highlight: Color): Modifier {
    val transition = rememberInfiniteTransition(label = "Compaction text sweep")
    val sweep = transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(2_200, easing = LinearEasing)),
        label = "Sweep position",
    )
    return this
        .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
        .drawWithCache {
            val bandWidth = (size.width * 0.2f).coerceAtLeast(1f)
            val transparent = highlight.copy(alpha = 0f)
            val brush = Brush.horizontalGradient(
                colors = listOf(transparent, highlight, transparent),
                startX = 0f,
                endX = bandWidth,
            )
            val bandSize = Size(bandWidth, size.height)
            onDrawWithContent {
                drawContent()
                // Keep the gradient off the text at both ends of the cycle.
                val left = (size.width + bandWidth) * sweep.value - bandWidth
                translate(left = left) {
                    drawRect(brush, size = bandSize, blendMode = BlendMode.SrcAtop)
                }
            }
        }
}

/** An actionable configuration state, kept separate from runtime failures. */
@Composable
private fun ModelSetupBanner(onOpenModelSettings: () -> Unit, availabilityNotice: String?) {
    SetupNotice(
        title = stringResource(if (availabilityNotice == null) R.string.chat_model_not_configured_title else R.string.provider_account_unavailable_title),
        detail = availabilityNotice ?: stringResource(R.string.chat_model_not_configured_detail),
        icon = LXIconName.Cog,
        action = stringResource(if (availabilityNotice == null) R.string.chat_go_to_settings else R.string.provider_accounts_manage),
        onAction = onOpenModelSettings,
        tag = UiTags.MODEL_SETUP_BANNER,
        actionTag = UiTags.MODEL_SETUP_ACTION,
    )
}

/** Keep one-tap stop available even when a new request needs a different grant. */
@Composable
internal fun ComputerUseSessionRow(
    status: ComputerUseSetupStatus,
    onOpenSettings: () -> Unit,
    onStop: () -> Unit,
) {
    val palette = LingXiTheme.palette
    val detail = when {
        status.sessionStarting -> stringResource(R.string.settings_cu_state_starting)
        status.ready -> stringResource(R.string.settings_cu_state_active)
        else -> status.missingSteps(conversationStrings(LocalContext.current))
    }
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier.weight(1f).heightIn(min = 48.dp)
                .clickable(role = Role.Button, onClick = onOpenSettings)
                .testTag("conversation.computer-use.status"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            LXIcon(LXIconName.Computer, size = 18.dp, color = palette.accent)
            Text(
                text = stringResource(R.string.settings_title_computer_use) + " · " + detail,
                color = palette.text,
                style = MaterialTheme.typography.labelLarge,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TextButton(onClick = onStop, modifier = Modifier.testTag("conversation.computer-use.stop")) {
            Text(stringResource(R.string.cron_computer_use_notification_stop), color = palette.danger)
        }
    }
}

/** Direct link from an unavailable Computer Use state to its complete setup page. */
@Composable
internal fun ComputerUseSetupBanner(
    status: ComputerUseSetupStatus,
    onOpenComputerUseSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    SetupNotice(
        title = stringResource(R.string.chat_computer_use_unavailable_title),
        detail = stringResource(
            R.string.chat_computer_use_unavailable_detail,
            status.missingSteps(conversationStrings(LocalContext.current)),
        ),
        icon = LXIconName.Computer,
        action = stringResource(R.string.chat_go_enable),
        onAction = onOpenComputerUseSettings,
        tag = UiTags.COMPUTER_USE_SETUP_BANNER,
        actionTag = UiTags.COMPUTER_USE_SETUP_ACTION,
        onDismiss = onDismiss,
        dismissLabel = stringResource(R.string.chat_computer_use_dismiss),
        dismissTag = UiTags.COMPUTER_USE_SETUP_DISMISS,
    )
}

/** A compact error summary with the complete, copyable diagnostic in a native sheet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ErrorBanner(error: ChatError, onDismiss: () -> Unit, modifier: Modifier = Modifier) {
    val t = LingXiTheme.palette
    val context = LocalContext.current
    val resumeFailure = stringResource(R.string.chat_resume_session_failed)
    val headline = if (error.message.startsWith(resumeFailure)) resumeFailure else when (error.kind) {
        ChatErrorKind.AUTH -> stringResource(R.string.chat_error_auth_headline)
        ChatErrorKind.NETWORK -> stringResource(R.string.chat_error_transport)
        ChatErrorKind.IMAGE_INPUT -> stringResource(R.string.chat_error_image_input)
        ChatErrorKind.GENERIC -> stringResource(R.string.chat_error_generic_headline)
    }
    var showDetails by remember(error) { mutableStateOf(false) }
    var copied by remember(error) { mutableStateOf(false) }
    val shape = RoundedCornerShape(18.dp)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = modifier
            .testTag(UiTags.CHAT_ERROR)
            .semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite }
            .fillMaxWidth()
            .padding(horizontal = 14.dp)
            .padding(top = 8.dp)
            .clip(shape)
            .background(t.surface)
            .border(0.5.dp, t.danger.copy(alpha = 0.18f), shape),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.weight(1f)
                .clickable(role = Role.Button) { showDetails = true }
                .testTag("conversation.runtime-error.details")
                .padding(start = 14.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
        ) {
            Icon(Icons.Outlined.ErrorOutline, contentDescription = null, tint = t.danger,
                modifier = Modifier.size(22.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(headline, color = t.text,
                    style = androidx.compose.material3.MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold)
                Row(verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(stringResource(R.string.chat_error_view_details), color = t.text2,
                        style = androidx.compose.material3.MaterialTheme.typography.bodySmall)
                    LXIcon(LXIconName.ChevronR, size = 11.dp, color = t.text2)
                }
            }
        }
        IconButton(onClick = onDismiss,
            modifier = Modifier.size(48.dp).testTag(UiTags.CHAT_ERROR_DISMISS)) {
            Box(Modifier.size(28.dp).clip(CircleShape).background(t.surfaceHover),
                contentAlignment = Alignment.Center) {
                LXIcon(LXIconName.X, size = 12.dp, color = t.text2,
                    contentDescription = stringResource(R.string.chat_dismiss_error))
            }
        }
    }
    if (showDetails) {
        ModalBottomSheet(
            onDismissRequest = { showDetails = false; copied = false },
            containerColor = t.surface,
            contentColor = t.text,
        ) {
            Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
                Row(Modifier.fillMaxWidth().padding(start = 24.dp, end = 8.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.chat_error_details_title),
                        style = androidx.compose.material3.MaterialTheme.typography.titleMedium,
                        modifier = Modifier.weight(1f))
                    IconButton(onClick = {
                        context.getSystemService(android.content.ClipboardManager::class.java)
                            .setPrimaryClip(android.content.ClipData.newPlainText(headline, error.message))
                        copied = true
                    }, modifier = Modifier.testTag("conversation.runtime-error.copy")) {
                        LXIcon(if (copied) LXIconName.Check else LXIconName.Copy, size = 20.dp,
                            color = t.accent,
                            contentDescription = stringResource(if (copied) R.string.chat_message_copied else R.string.chat_message_copy))
                    }
                    IconButton(onClick = { showDetails = false; copied = false },
                        modifier = Modifier.testTag("conversation.runtime-error.close-details")) {
                        LXIcon(LXIconName.X, size = 20.dp, color = t.text2,
                            contentDescription = stringResource(R.string.common_close))
                    }
                }
                Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    Text(headline, style = androidx.compose.material3.MaterialTheme.typography.titleSmall,
                        color = t.text)
                    androidx.compose.foundation.text.selection.SelectionContainer {
                        Text(error.message, color = t.text2,
                            style = androidx.compose.material3.MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.fillMaxWidth().testTag("conversation.runtime-error.message"))
                    }
                }
            }
        }
    }
}

/** Minimal fallback shown only if a source streams without a run trace. */
@Composable
private fun StreamingRow() {
    val t = LingXiTheme.palette
    val transition = rememberInfiniteTransition(label = "streaming")
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(11.dp),
        modifier = Modifier.fillMaxWidth().padding(bottom = 26.dp),
    ) {
        AssistantAvatar()
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            repeat(3) { i ->
                val alpha by transition.animateFloat(
                    initialValue = 0.35f,
                    targetValue = 0.8f,
                    animationSpec = infiniteRepeatable(
                        animation = tween(durationMillis = 1200, delayMillis = i * 150),
                        repeatMode = RepeatMode.Reverse,
                    ),
                    label = "dot-$i",
                )
                Box(
                    modifier = Modifier
                        .size(5.dp)
                        .alpha(alpha)
                        .clip(CircleShape)
                        .background(t.accent),
                )
            }
        }
    }
}

/** A rejection must not clear either half of the editable composer. */
internal fun sendComposerIfAdmitted(
    admitted: Boolean,
    send: () -> Unit,
    clearDraft: () -> Unit,
    removeAttachment: () -> Unit,
    followTail: () -> Unit,
) {
    if (!admitted) return
    send()
    clearDraft()
    removeAttachment()
    followTail()
}

@Composable
private fun CompactRejectionAlert(onDismiss: () -> Unit, modifier: Modifier = Modifier) {
    val t = LingXiTheme.palette
    Surface(
        modifier = modifier.widthIn(max = 560.dp).testTag("conversation.compact-rejection")
            .semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite },
        color = androidx.compose.ui.graphics.lerp(t.windowBg, t.danger, 0.06f),
        shape = RoundedCornerShape(14.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, t.danger.copy(alpha = 0.22f)),
        shadowElevation = 6.dp,
    ) {
        Row(modifier = Modifier.padding(start = 14.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(Icons.Outlined.ErrorOutline, contentDescription = null, tint = t.danger, modifier = Modifier.size(20.dp))
            Text(stringResource(R.string.chat_compact_during_turn), color = t.danger,
                style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f, fill = false))
            IconButton(onClick = onDismiss) {
                Icon(Icons.Outlined.Close, contentDescription = stringResource(R.string.chat_dismiss_error), tint = t.danger, modifier = Modifier.size(16.dp))
            }
        }
    }
}
