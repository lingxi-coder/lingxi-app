package com.lingxi.code.remote

import android.app.Activity
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.bindings.client.PermissionResponseDto
import com.lingxi.code.bindings.android.RemoteSessionPhaseFfi
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.conversation.ChatScreen
import com.lingxi.code.conversation.ChatViewModel
import com.lingxi.code.conversation.ComposerAttachment
import com.lingxi.code.conversation.ConversationBackgroundExecution
import com.lingxi.code.conversation.PermissionPromptDialog
import com.lingxi.code.conversation.PermissionPromptState
import com.lingxi.code.conversation.REMOTE_MAX_PROMPT_IMAGES
import com.lingxi.code.conversation.RemoteConversationSource
import com.lingxi.code.conversation.conversationStrings
import com.lingxi.code.conversation.isTeamApprovalSessionId
import com.lingxi.code.conversation.sessionModeLabel
import com.lingxi.code.model.SessionRef
import com.lingxi.code.theme.LingXiTheme
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.lifecycle.viewmodel.initializer
import kotlinx.coroutines.launch
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.TimeoutCancellationException
import com.lingxi.code.settings.ProviderAccountModelAvailability
import com.lingxi.code.settings.decodeProviderAccounts
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.LocalTabHost

/** Test tags of the session page. */
internal object RemoteSessionTags {
    const val BACK = "remote.session.back"
}

/** A followed session: its source and the view model that renders it. */
class RemoteChat internal constructor(
    val source: RemoteConversationSource,
    val chat: ChatViewModel,
    private val store: ViewModelStore,
) {
    internal var savedDraft by mutableStateOf("")
        private set
    internal var needsReattach: Boolean = false
    private val voiceStops = mutableSetOf<kotlinx.coroutines.CompletableDeferred<Unit>>()

    // Detach can invalidate the only transport that may acknowledge a local stop.
    internal fun retainVoice(): () -> Unit {
        val done = kotlinx.coroutines.CompletableDeferred<Unit>()
        voiceStops.add(done)
        return { voiceStops.remove(done); done.complete(Unit) }
    }

    internal suspend fun drainVoice() {
        val pending = voiceStops.toList()
        kotlinx.coroutines.withTimeoutOrNull(7000) { pending.forEach { it.await() } }
    }
    internal val attachments = mutableStateListOf<ComposerAttachment>()

    private var draftInitialized = false
    internal var persistDraft: (String) -> Unit = {}

    internal suspend fun restoreDraft(load: suspend () -> String) {
        if (draftInitialized) return
        val value = load()
        currentCoroutineContext().ensureActive()
        // An edit followed by a send or clear is authoritative, even when empty.
        if (draftInitialized) return
        draftInitialized = true
        savedDraft = value
    }

    internal fun updateDraft(value: String) {
        if (draftInitialized && value == savedDraft) return
        draftInitialized = true
        savedDraft = value
        // Queue the write before navigation can dispose the screen.
        persistDraft(value)
    }

    internal var restoring by mutableStateOf(false)
        private set

    internal suspend fun restoreFailure(
        failure: com.lingxi.code.conversation.ExternalSendFailure,
        decode: suspend (List<ImageRefDto>) -> List<ComposerAttachment> = ::restoreRemoteImages,
    ) {
        fun current() = !needsReattach && chat.externalSendFailures.value.firstOrNull() === failure &&
            savedDraft.isEmpty() && attachments.isEmpty()
        if (restoring || !current()) return
        restoring = true
        try {
            val restored = decode(failure.images)
            currentCoroutineContext().ensureActive()
            if (!current()) return
            updateDraft(failure.text)
            attachments.addAll(restored)
            chat.acknowledgeExternalSendFailure(failure)
        } finally {
            restoring = false
        }
    }

    /** Stops following (the feed collection ends with the view model) and drops the state. */
    internal fun release() = store.clear()
}

/**
 * Keeps the followed sessions across rotation: an Activity-scoped holder, with one
 * [ViewModelStore] per session so leaving the session clears exactly its view
 * model (and with it the source's feed collection, which detaches the session).
 */
class RemoteSessionHolder : ViewModel() {
    private val open = mutableMapOf<String, RemoteChat>()
    private val releasing = mutableMapOf<String, Job>()

    /** The followed session for [key], made by [create] the first time. [created] is true then. */
    fun open(key: String, create: () -> RemoteConversationSource, onCreated: (RemoteChat) -> Unit, strings: com.lingxi.code.conversation.ConversationStrings): RemoteChat {
        releasing.remove(key)?.cancel()
        return open.getOrPut(key) {
            val source = create()
            val store = ViewModelStore()
            val chat = ViewModelProvider(
                store,
                viewModelFactory {
                    initializer {
                        ChatViewModel(
                            source = source,
                            savedState = null,
                            strings = strings,
                            backgroundExecution = ConversationBackgroundExecution.None,
                        )
                    }
                },
            )[ChatViewModel::class.java]
            RemoteChat(source, chat, store).also(onCreated)
        }.also { it.source.setPageVisible(true) }
    }

    fun release(key: String) {
        val remote = open[key] ?: return
        remote.needsReattach = true
        releasing.remove(key)?.cancel()
        remote.source.setPageVisible(false)
        val cleanup = viewModelScope.launch(start = CoroutineStart.LAZY) {
            runCatching { remote.source.setForeground(false) }
            remote.chat.externalSendInFlight.first { it == 0 }
            remote.drainVoice()
            if (open[key] !== remote || releasing[key] !== coroutineContext[Job]) return@launch
            releasing.remove(key)
            if (remote.savedDraft.isNotEmpty() || remote.attachments.isNotEmpty() ||
                remote.chat.externalSendFailures.value.isNotEmpty()) {
                remote.source.pauseFollowing()
            } else {
                open.remove(key)
                remote.release()
            }
        }
        releasing[key] = cleanup
        cleanup.start()
    }

    override fun onCleared() {
        releasing.values.forEach { it.cancel() }
        releasing.clear()
        open.values.forEach { it.release() }
        open.clear()
    }
}

/**
 * One session of a computer, with the conversation UI of the app. Bot voice requires a known thread.
 * [botName] is the Bot the session is a chat of, if it is one; it is only named under the title. Back leads to
 * what the page was opened from: the tree of computers and Bots, or the Computer page.
 */
@Composable
internal fun RemoteSessionScreen(
    manager: RemoteControlManager,
    hostId: String,
    hostName: String,
    sessionId: String,
    title: String?,
    botName: String?,
    isDark: Boolean,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val t = LingXiTheme.palette
    val ownerUid = manager.uid.collectAsState().value
    // The parent tab's lifecycle-aware account collector can still hold its previous value.
    // Keep source creation safe at this boundary too, including while a retained page leaves.
    if (ownerUid == null) {
        val tabs = LocalTabHost.current
        RemotePage(stringResource(R.string.remote_bots), onBack) {
            RemoteSignedOut { tabs.openSettings(SettingsRoutes.ACCOUNT, origin = AppTab.Bots) }
        }
        return
    }
    val holder: RemoteSessionHolder = viewModel()
    val key = "$ownerUid/$hostId/$sessionId"
    val strings = remember(context) { conversationStrings(context.applicationContext) }
    val deviceName = remember { RemoteControl.deviceName() }
    val inbox = remember(context) { com.lingxi.code.inbox.InboxController.get(context.applicationContext) }
    val remote = remember(key) {
        holder.open(
            key = key,
            create = { RemoteConversationSource(manager.sessionPort(hostId, sessionId), sessionId, deviceName, strings, hostId) },
            onCreated = { owner ->
                owner.persistDraft = { text -> inbox.saveRemoteDraft(ownerUid, hostId, sessionId, text) }
                owner.chat.beginExternalLoading(SessionRef(sessionId, title ?: sessionId))
            },
            strings = strings,
        )
    }
    val inboxState by inbox.state.collectAsState()
    val inboxRow = inboxState.rows.let { inbox.remoteAssistant(hostId, sessionId) }
    LaunchedEffect(key) {
        remote.restoreDraft { inbox.restoreRemoteDraft(ownerUid, hostId, sessionId) }
    }
    val remoteSessions by manager.sessions.collectAsState()
    val assistantActivity = remember(remoteSessions, hostId, sessionId) {
        remoteSessions.sessions?.firstOrNull { it.sessionId == sessionId && remoteSessions.hostId == hostId }?.let {
            com.lingxi.code.inbox.AssistantActivity.parse(it.activityJson)
        }
    }
    val draft = remote.savedDraft
    val attachments = remote.attachments
    val activity = context as? Activity
    DisposableEffect(key) {
        onDispose {
            if (activity?.isChangingConfigurations != true) holder.release(key)
        }
    }

    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var accountAvailability by remember(remote) { mutableStateOf(emptyList<ProviderAccountModelAvailability>()) }
    DisposableEffect(remote, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> scope.launch { runCatching { remote.source.setForeground(true) } }
                Lifecycle.Event.ON_PAUSE -> scope.launch { runCatching { remote.source.setForeground(false) } }
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
        }
    }

    val chat = remote.chat
    val state by chat.state.collectAsState()
    val pendingPermission by chat.pendingPermission.collectAsState()
    val meta by remote.source.meta.collectAsState()
    val approvalOnly = remember(sessionId) { isTeamApprovalSessionId(sessionId) }
    var reattaching by remember(remote) { mutableStateOf(remote.needsReattach) }
    var reattachError by remember(remote) { mutableStateOf<String?>(null) }
    val mayReadAccounts = !approvalOnly && !reattaching && meta.sessionMode != null && meta.phase == RemoteSessionPhaseFfi.LIVE
    LaunchedEffect(remote, lifecycle, mayReadAccounts) {
        if (!mayReadAccounts) {
            accountAvailability = emptyList()
            return@LaunchedEffect
        }
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                try {
                    accountAvailability = decodeProviderAccounts(withTimeout(10_000) { remote.source.providerAccountsSnapshot() }).modelAvailability
                } catch (_: TimeoutCancellationException) {
                    accountAvailability = emptyList()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    accountAvailability = emptyList()
                }
                delay(15_000)
            }
        }
    }
    LaunchedEffect(remote) {
        if (reattaching) {
            remote.source.prepareForReattach()
            chat.beginExternalLoading(SessionRef(sessionId, title ?: sessionId))
            try {
                // Starting a new collector already connects and attaches. A fast
                // reopen while a send is draining still has its previous collector.
                if (!remote.source.resumeFollowing()) manager.reattachSession(hostId, sessionId, ownerUid)
                remote.needsReattach = false
                reattaching = false
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                reattachError = error.message ?: context.getString(R.string.remote_err_generic)
            }
        }
    }

    fun reportPermissionError(error: Throwable) {
        val message = error.message ?: context.getString(R.string.remote_err_generic)
        if (approvalOnly) Toast.makeText(context, message, Toast.LENGTH_LONG).show() else chat.reportHostError(message)
    }
    val approve: (ULong, PermissionResponseDto) -> Unit = { requestId, response ->
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try { chat.approvePermission(requestId, response) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { reportPermissionError(error) }
        }
    }
    val deny: (ULong) -> Unit = { requestId ->
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try { chat.denyPermission(requestId) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { reportPermissionError(error) }
        }
    }

    val failedSends by chat.externalSendFailures.collectAsState()
    val rejected = stringResource(R.string.remote_image_unusable)
    val pick = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(REMOTE_MAX_PROMPT_IMAGES),
    ) { uris ->
        scope.launch {
            for (uri in uris) {
                if (attachments.size >= REMOTE_MAX_PROMPT_IMAGES) break
                try {
                    attachments += shrinkPickedImage(context, uri)
                } catch (_: RemoteImageRejected) {
                    chat.reportHostError(rejected)
                }
            }
        }
    }
    val imagesWhileRunning = stringResource(R.string.remote_images_only_when_idle)
    var modeDialog by remember { mutableStateOf(false) }
    val transcriptVisible = com.lingxi.code.inbox.inboxSurfaceVisible(modeDialog || pendingPermission != null || state.pendingQuestions.isNotEmpty() ||
        reattaching || approvalOnly || meta.preview != null || meta.sessionMode == null)
    com.lingxi.code.inbox.InboxPresence(inbox, inboxRow?.ref?.takeIf { transcriptVisible })

    Column(Modifier.fillMaxSize().background(t.windowBg)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            // Back leads to the tree of computers and Bots (section 4.6), whichever Bot the chat belongs to.
            IconButton(onClick = onBack, modifier = Modifier.testTag(RemoteSessionTags.BACK)) {
                Icon(
                    Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = stringResource(R.string.remote_back),
                    tint = t.text2,
                )
            }
            Column(Modifier.weight(1f)) {
                Text(if (approvalOnly) stringResource(R.string.permission_request_title) else state.session.title,
                    color = t.text, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, maxLines = 1)
                val modeLabel = meta.sessionMode?.let { sessionModeLabel(it) }
                Text(listOfNotNull(botName, hostName, modeLabel).joinToString(" · "), color = t.text3, style = MaterialTheme.typography.bodySmall, maxLines = 1)
                if (!reattaching && !approvalOnly && meta.sessionMode != null && meta.phase != RemoteSessionPhaseFfi.LIVE) {
                    state.statusLine?.let { Text(it, color = t.text3, style = MaterialTheme.typography.bodySmall, maxLines = 2) }
                }
            }
            val bot = manager.botOfThread(hostId, sessionId)
            if (bot != null && botName != null && !approvalOnly && meta.phase == RemoteSessionPhaseFfi.LIVE &&
                meta.sessionMode != null && !reattaching && meta.preview == null) androidx.compose.runtime.key(key, bot, meta.imageRevision) {
                val admittedUid = ownerUid
                val admittedRevision = meta.imageRevision
                fun current() = manager.uid.value == admittedUid && manager.botOfThread(hostId, sessionId) == bot &&
                    remote.source.meta.value.let { it.phase == RemoteSessionPhaseFfi.LIVE && it.imageRevision == admittedRevision }
                var voiceAdmission by remember(key) { mutableStateOf<Long?>(null) }
                val port = com.lingxi.code.teams.BotVoicePort(::current, meta.voiceRunning || meta.voiceWaiting, meta.voiceRevision,
                    { body -> val client = manager.port(admittedUid, hostId)
                        check(current() && remote.source.admitSharing())
                        client.submitVoice(sessionId, body).toString() },
                    { id -> check(current()); manager.port(admittedUid, hostId).cancelVoice(sessionId, id.toULong()) },
                    { id ->
                        check(current())
                        val reply = manager.port(admittedUid, hostId).voiceResult(sessionId, id.toULong())
                        when {
                            reply == null && meta.voiceWaiting -> com.lingxi.code.teams.BotVoiceReply.Approval
                            reply == null -> com.lingxi.code.teams.BotVoiceReply.Thinking
                            reply.isEmpty() -> com.lingxi.code.teams.BotVoiceReply.Finished
                            else -> com.lingxi.code.teams.BotVoiceReply.Personal(reply)
                        }
                    }, raw = { command ->
                        check(current())
                        val client = manager.port(admittedUid, hostId)
                        when (org.json.JSONObject(command).getString("action")) {
                            "start", "take" -> {
                                check(remote.source.admitSharing())
                                voiceAdmission = com.lingxi.code.safety.SharingConsent.revision.value
                            }
                            "input" -> check(voiceAdmission == com.lingxi.code.safety.SharingConsent.revision.value)
                        }
                        client.botVoice(sessionId, command)
                    }, retainUntilStopped = remote::retainVoice)
                com.lingxi.code.teams.BotSpeechButton(botName, true, 8192 - draft.toByteArray().size - 1, port) { body ->
                    if (current()) remote.updateDraft(if (draft.isBlank()) body else draft + "\n" + body)
                }
            }
        }
        com.lingxi.code.inbox.InboxInlineAlert(inbox, inboxRow?.ref, transcriptVisible)
        val preview = meta.preview
        val ownerMode = meta.sessionMode ?: preview?.mode
        if (reattaching) {
            Text(reattachError ?: stringResource(R.string.remote_session_loading), color = t.text3,
                modifier = Modifier.weight(1f).padding(16.dp))
        } else if (approvalOnly) {
            TeamApprovalContent(
                phase = meta.phase,
                statusLine = state.statusLine,
                permission = pendingPermission,
                onApprove = approve,
                onDeny = deny,
                modifier = Modifier.weight(1f),
            )
        } else if (ownerMode == null) {
            Text(state.statusLine ?: stringResource(R.string.remote_session_loading), color = t.text3,
                modifier = Modifier.weight(1f).padding(16.dp))
        } else {
            if (meta.hasOlder) {
                Text(
                    stringResource(if (meta.loadingOlder) R.string.remote_loading_older else R.string.remote_load_older),
                    color = t.accent, style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.fillMaxWidth().clickable(enabled = !meta.loadingOlder) {
                        scope.launch { runCatching { remote.source.loadOlder() } }
                    }.padding(vertical = 8.dp),
                )
            }
            RemoteFilesPanel(manager, hostId, sessionId, remote.source::admitSharing, enabled = meta.phase == com.lingxi.code.bindings.android.RemoteSessionPhaseFfi.LIVE)
            ChatScreen(
                modifier = Modifier.weight(1f),
                state = if (preview == null) state else state.copy(
                    messages = preview.messages, isNew = false, sessionReady = false, sessionTransitioning = false,
                ),
                readOnly = preview != null,
                remoteImageCacheKey = "${remote.source.imageCacheScope}:${meta.imageRevision}",
                loadRemoteImage = if (preview == null) { ref, thumbnail -> remote.source.readImage(ref, thumbnail).bytes } else null,
                inboxReadKey = inboxRow?.ref?.let { "${it.key}:${it.generation}" },
                inboxActivityCursor = inboxRow?.sourceCursor ?: 0,
                inboxReadThrough = inboxRow?.readThrough ?: 0,
                onInboxVisibleMessages = if (transcriptVisible && inboxRow != null && !state.streaming) { rendered ->
                    val current = maxOf(inboxRow.baselineCursor, inboxRow.readThrough, assistantActivity?.baseline ?: 0)
                    val through = if (assistantActivity != null && assistantActivity.cursor == inboxRow.sourceCursor &&
                        inboxRow.sourceCursor == current + 1 && assistantActivity.headMessageId in rendered) {
                        inboxRow.sourceCursor
                    } else {
                        com.lingxi.code.inbox.visibleRemoteAssistantThrough(current, inboxRow.sourceCursor, rendered, remote.source::sessionActivityPage)
                    }
                    if (through > current) inbox.mutate(com.lingxi.code.inbox.InboxOperation.read(inboxRow, through, observeFailure = false), inboxRow, automatic = true)
                } else null,
                onSend = { chat.send(it) },
                onSendWithAttachment = { text, _ ->
                    chat.send(text, images = attachments.map { ImageRefDto(it.mediaType, it.base64) })
                },
                onSendPreflight = { text, _ -> chat.admitComposerSend(text, attachments.isNotEmpty()) },
                onNewChat = {},
                onSelectModel = chat::selectModel,
                remoteModelSelection = true,
                accountModelAvailability = accountAvailability,
                onSelectReasoning = chat::selectReasoning,
                isDark = isDark,
                sessionMode = ownerMode,
                showTopBar = false,
                showNewChatControls = false,
                // Voice belongs to the local engine; a remote session takes typed text.
                voiceInputSupported = false,
                voiceConversationSupported = false,
                draft = draft,
                onDraftChange = remote::updateDraft,
                pendingPermission = pendingPermission != null,
                effectivePermissionMode = meta.controls?.permission?.effective ?: "default",
                onOpenPermissionSettings = { modeDialog = true },
                onCameraClick = {
                    if (state.isStreaming) chat.reportHostError(imagesWhileRunning)
                    else pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                },
                attachments = attachments.toList(),
                onRemoveAttachmentAt = { if (it in attachments.indices) attachments.removeAt(it) },
                onRemoveAttachment = { attachments.clear() },
                hasUnsentDraft = failedSends.isNotEmpty(),
                canRestoreUnsentDraft = !remote.restoring && draft.isEmpty() && attachments.isEmpty(),
                onRestoreUnsentDraft = {
                    failedSends.firstOrNull()?.let { failed ->
                        scope.launch {
                            try { remote.restoreFailure(failed) }
                            catch (cancelled: CancellationException) { throw cancelled }
                            catch (_: Exception) { chat.reportHostError(rejected) }
                        }
                    }
                },
                onStop = chat::cancel,
                onDismissError = chat::dismissError,
                onDismissCommandResult = chat::dismissCommandResult,
                onDismissCompactRejection = chat::dismissCompactRejection,
                onAnswerQuestion = chat::answerQuestion,
                onCancelQuestion = chat::cancelQuestion,
                onToggleToolCall = chat::toggleToolCall,
                onTogglePlan = chat::togglePlanExpanded,
            )
        }
    }

    // Allow once or deny only: the desktop does not take "always allow" from a phone.
    if (!approvalOnly && !reattaching) PermissionPromptDialog(state = pendingPermission, onApprove = approve, onDeny = deny)

    if (modeDialog) {
        RemotePermissionModeDialog(
            current = meta.controls?.permission?.effective,
            available = meta.controls?.permission?.options.orEmpty().filter { it.available }.map { it.mode },
            onSelect = { mode ->
                modeDialog = false
                scope.launch {
                    runCatching { remote.source.setPermissionMode(mode) }.onFailure { chat.reportHostError(it.message ?: it.toString()) }
                }
            },
            onDismiss = { modeDialog = false },
        )
    }
}

/** A Team approval is a capability, so this surface has no composer, files, or session controls. */
@Composable
internal fun TeamApprovalContent(
    phase: RemoteSessionPhaseFfi,
    statusLine: String?,
    permission: PermissionPromptState?,
    onApprove: (ULong, PermissionResponseDto) -> Unit,
    onDeny: (ULong) -> Unit,
    modifier: Modifier = Modifier,
) {
    Text(
        statusLine ?: stringResource(R.string.remote_needs_permission),
        color = LingXiTheme.palette.text3,
        modifier = modifier.fillMaxWidth().padding(16.dp),
    )
    PermissionPromptDialog(
        state = if (phase == RemoteSessionPhaseFfi.LIVE) permission?.copy(suppressAlwaysAllowRule = true) else null,
        onApprove = onApprove,
        onDeny = onDeny,
    )
}

/** The permission modes a phone may pick (never bypass), among those the session offers. */
@Composable
private fun RemotePermissionModeDialog(
    current: String?,
    available: List<String>,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val modes = remoteSelectablePermissionModes(available)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_permission_mode_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                for (mode in modes) {
                    TextButton(onClick = { onSelect(mode) }, modifier = Modifier.fillMaxWidth()) {
                        Text(
                            stringResource(permissionModeLabel(mode)) + if (mode == current) "  ✓" else "",
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        },
        confirmButton = {},
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.common_cancel)) } },
    )
}

/** Mode ids a remote device may select, in a stable order; an empty [available] means all four. */
internal fun remoteSelectablePermissionModes(available: List<String>): List<String> {
    val all = listOf("default", "acceptEdits", "auto", "dontAsk")
    return all.filter { available.isEmpty() || it in available }
}

internal fun permissionModeLabel(mode: String): Int = when (mode) {
    "acceptEdits" -> R.string.settings_permission_mode_accept_edits
    "auto" -> R.string.settings_permission_mode_auto
    "dontAsk" -> R.string.settings_permission_mode_dont_ask
    else -> R.string.settings_permission_mode_default
}
