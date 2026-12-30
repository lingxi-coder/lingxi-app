package com.lingxi.code.voice

import com.lingxi.code.voice.audio.AudioInteraction
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.core.content.ContextCompat
import com.lingxi.code.settings.VersionedAudioConfiguration
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.voice.audio.AudioDriverException
import com.lingxi.code.voice.audio.AudioOperationException
import com.lingxi.code.voice.audio.AudioOwnerKey
import com.lingxi.code.voice.audio.DeviceAudioError
import com.lingxi.code.voice.audio.DeviceAudioErrorKind
import com.lingxi.code.voice.audio.DeviceAudioOperation
import com.lingxi.code.voice.audio.DeviceAudioResult
import com.lingxi.code.voice.audio.DeviceAudioRoutePolicy
import com.lingxi.code.voice.audio.RealtimeSpeechCallbacks
import com.lingxi.code.voice.audio.RealtimeSpeechSession
import com.lingxi.code.voice.audio.RealtimeAgentCallbacks
import com.lingxi.code.voice.audio.NavigationDrainingRealtimeSession
import com.lingxi.code.voice.audio.AndroidAudioSessionContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.forProviderProbe
import com.lingxi.code.voice.audio.readyForAutomatic
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

enum class OrbPhase { Idle, Starting, Listening, Thinking, Speaking }

private sealed interface FlowListenTerminal {
    data class Transcript(val text: String) : FlowListenTerminal
    data class Error(val error: DeviceAudioError) : FlowListenTerminal
    data object NoSpeech : FlowListenTerminal
}

internal interface FlowVoiceAudioService {
    suspend fun openRealtimeAgent(owner: AudioOwnerKey, configuration: com.lingxi.code.voice.audio.AudioConfigurationV4,
        callbacks: RealtimeAgentCallbacks): RealtimeSpeechSession =
        throw AudioOperationException(DeviceAudioErrorKind.Unsupported, "Realtime Agent conversation is unavailable")
    fun configurationSnapshot(): VersionedAudioConfiguration
    suspend fun usesSessionSpeech(owner: AudioOwnerKey, snapshot: VersionedAudioConfiguration): Boolean = false
    suspend fun perform(owner: AudioOwnerKey, operation: DeviceAudioOperation,
        routePolicy: DeviceAudioRoutePolicy = DeviceAudioRoutePolicy.DEFAULT): DeviceAudioResult
    suspend fun openRealtimeListen(
        owner: AudioOwnerKey,
        operation: DeviceAudioOperation.Listen,
        callbacks: RealtimeSpeechCallbacks,
    ): RealtimeSpeechSession
}

private class AndroidFlowVoiceAudioService(private val context: Context) : FlowVoiceAudioService {
    override suspend fun openRealtimeAgent(owner: AudioOwnerKey, configuration: com.lingxi.code.voice.audio.AudioConfigurationV4,
        callbacks: RealtimeAgentCallbacks): RealtimeSpeechSession = AndroidAudioServiceProvider.openRealtimeAgent(context, owner, configuration, callbacks)
    override fun configurationSnapshot(): VersionedAudioConfiguration =
        AndroidAudioServiceProvider.get(context).configurationSnapshot()

    override suspend fun usesSessionSpeech(owner: AudioOwnerKey, snapshot: VersionedAudioConfiguration): Boolean =
        AndroidAudioServiceProvider.probeProvider(
            context, snapshot.configuration.forProviderProbe("speech"), "speech", owner,
        ).readyForAutomatic

    override suspend fun perform(owner: AudioOwnerKey, operation: DeviceAudioOperation, routePolicy: DeviceAudioRoutePolicy): DeviceAudioResult =
        AndroidAudioServiceProvider.perform(context, owner, operation, routePolicy = routePolicy)

    override suspend fun openRealtimeListen(
        owner: AudioOwnerKey,
        operation: DeviceAudioOperation.Listen,
        callbacks: RealtimeSpeechCallbacks,
    ): RealtimeSpeechSession = AndroidAudioServiceProvider.openRealtimeListen(
        context = context,
        owner = owner,
        language = operation.language,
        callbacks = callbacks,
        configuration = operation.configuration,
        configurationRevision = operation.configurationRevision,
    )
}

internal data class FlowVoiceState(
    val phase: OrbPhase = OrbPhase.Idle,
    val realtime: Boolean = false,
    val duplex: Boolean = false,
    val userCaption: String = "",
    val assistantCaption: String = "",
    val didSend: Boolean = false,
    val isFinalizing: Boolean = false,
    val pendingRelisten: Boolean = false,
    val configurationRequired: AudioSetupGuidance? = null,
    val error: DeviceAudioError? = null,
    // Retain the failed operation after the orb returns to Idle.
    val failedDuringSpeech: Boolean = false,
    val configurationRevision: Long? = null,
) {
    val acceptsOrbTap: Boolean get() = when (phase) {
        OrbPhase.Starting -> false
        OrbPhase.Listening -> !duplex && !isFinalizing
        OrbPhase.Thinking, OrbPhase.Speaking -> !realtime
        OrbPhase.Idle -> !pendingRelisten && configurationRequired == null
    }
}

/** Bound only while this exact conversation is visible, resumed and focused. */
internal class ForegroundFlow(
    val canContinue: () -> Boolean,
    val onSend: (String) -> Unit,
    val onCancel: () -> Unit,
)

/** Owns the Flow listen/reply lifecycle and pinned configuration outside Compose. */
internal class FlowVoiceController(
    private val audioService: FlowVoiceAudioService,
    private val hasMicrophonePermission: () -> Boolean,
    private var requestMicrophonePermission: () -> Unit,
    dispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val audioAdmission: Mutex? = null,
    private val interactions: AudioInteraction = AudioInteraction(),
    private val busyMessage: String = "Audio session busy",
    private val inputLimitSeconds: (() -> Int)? = null,
) {
    internal val audioOwner = AudioOwnerKey.ui("flow-mode-${java.util.UUID.randomUUID()}")
    private val owner get() = audioOwner
    private val scope = CoroutineScope(SupervisorJob() + dispatcher)
    private val generation = AtomicLong(0L)
    private val levels = voiceLevelStream()
    val inputLevels: kotlinx.coroutines.flow.SharedFlow<Float> get() = levels
    private val mutableState = MutableStateFlow(FlowVoiceState())
    val state: StateFlow<FlowVoiceState> = mutableState.asStateFlow()
    fun hasAudioWork(): Boolean = operation?.isActive == true || pendingPermissionListen != null ||
        mutableState.value.phase != OrbPhase.Idle

    var ownerLabel: String = ""
    private var claim: AudioInteraction.Claim? = null
    private fun releaseInteraction() {
        val retiring = claim ?: return
        claim = null
        val active = operation
        if (active == null) retiring.release() else active.invokeOnCompletion { retiring.release() }
    }

    private var operation: Job? = null
    private var retiring: Job? = null
    private var replyStream: Channel<ReplySnapshot>? = null
    private data class ReplySnapshot(val text: String, val final: Boolean)
    private var listenSession: RealtimeSpeechSession? = null
    private var listenSessionGeneration: Long? = null
    private var stopRequestedGeneration: Long? = null
    private var pinnedConfiguration: VersionedAudioConfiguration? = null
    private var sessionBinding: Pair<String, String>? = null
    private var pendingPermissionListen: PendingPermissionListen? = null
    private var navigationRequested = false
    private var foreground: ForegroundFlow? = null
    private var turnSurface: ForegroundFlow? = null
    private var relisten: Job? = null
    private var automaticInput = false
    private var openRequested = false

    fun bindForeground(surface: ForegroundFlow?) {
        if (foreground === surface) return
        foreground = surface
        turnSurface = null
        relisten?.cancel()
        // The conversation can be retained behind a different tab. It may drain
        // an admitted turn but must never keep a newly reopened microphone.
        if (automaticInput && mutableState.value.phase in setOf(OrbPhase.Starting, OrbPhase.Listening) &&
            !mutableState.value.isFinalizing) pause()
    }
    private val realtimeAgentActive = AtomicBoolean(false)

    private data class PendingPermissionListen(
        val generation: Long,
        val onSend: (String) -> Unit,
        val onCancel: () -> Unit,
        val cancelCurrentTurn: Boolean,
    )

    fun listen(onSend: (String) -> Unit, onCancel: () -> Unit) {
        val current = mutableState.value
        if (current.configurationRequired != null || (current.realtime && !current.acceptsOrbTap)) return
        listenImpl(onSend, onCancel, cancelCurrentTurn = true)
    }

    private fun listenImpl(
        onSend: (String) -> Unit,
        onCancel: () -> Unit,
        cancelCurrentTurn: Boolean,
        resumeFrom: VersionedAudioConfiguration? = null,
    ) {
        relisten?.cancel()
        relisten = null
        if (claim == null) claim = interactions.acquire(audioAdmission)
        if (claim == null) {
            mutableState.value = FlowVoiceState(error = DeviceAudioError(DeviceAudioErrorKind.Busy, busyMessage))
            return
        }
        val token = generation.incrementAndGet()
        automaticInput = resumeFrom != null
        turnSurface = foreground
        navigationRequested = false
        realtimeAgentActive.set(false)
        cancelListenSession()
        replyStream?.cancel()
        replyStream = null
        operation?.cancel()
        operation = null
        stopRequestedGeneration = null
        pendingPermissionListen = null
        if (!hasMicrophonePermission()) {
            if (automaticInput) {
                mutableState.value = FlowVoiceState()
                releaseInteraction()
                return
            }
            pendingPermissionListen = PendingPermissionListen(token, onSend, onCancel, cancelCurrentTurn)
            mutableState.value = FlowVoiceState(phase = OrbPhase.Starting)
            try {
                requestMicrophonePermission()
            } catch (error: Exception) {
                pendingPermissionListen = null
                releaseInteraction()
                mutableState.value = FlowVoiceState(error = error.toDeviceAudioError())
            }
            return
        }

        mutableState.value = FlowVoiceState(phase = OrbPhase.Starting)
        if (cancelCurrentTurn) onCancel()
        val listenJob = scope.launch(start = CoroutineStart.LAZY) {
            var admissionHeld = false
            try {
                audioAdmission?.lock()
                admissionHeld = audioAdmission != null
                // Drain prior playback on this stable owner before admitting another listen.
                val drained = audioService.perform(owner, DeviceAudioOperation.EndOwner)
                if (drained is DeviceAudioResult.Failed) throw AudioDriverException(drained.error)
                if (!isCurrent(token)) return@launch
                val snapshot = audioService.configurationSnapshot()
                if (resumeFrom != null && (snapshot != resumeFrom || turnSurface?.canContinue?.invoke() != true)) {
                    mutableState.value = FlowVoiceState()
                    return@launch
                }
                pinnedConfiguration = snapshot
                if (navigationRequested && snapshot.configuration.conversation.mode != "realtime" &&
                    stopRequestedGeneration != token) {
                    mutableState.value = FlowVoiceState()
                    return@launch
                }
                val realtime = snapshot.configuration.conversation.mode == "realtime"
                mutableState.value = FlowVoiceState(
                    phase = OrbPhase.Starting,
                    realtime = realtime,
                    duplex = realtime && snapshot.configuration.conversation.interaction == "interruptible",
                    configurationRevision = snapshot.revision,
                )

                if (snapshot.configuration.conversation.mode == "realtime") {
                    val realtimeClosed = CompletableDeferred<Unit>()
                    fun acceptsEvent() = isCurrent(token) && !realtimeClosed.isCompleted
                    val opened = audioService.openRealtimeAgent(owner, snapshot.configuration, object : RealtimeAgentCallbacks {
                        override fun onReady() {
                            if (acceptsEvent() && mutableState.value.phase == OrbPhase.Starting) {
                                mutableState.value = mutableState.value.copy(phase = OrbPhase.Listening)
                            }
                        }
                        override fun onInputLevel(level: Float) {
                            if (acceptsEvent() && mutableState.value.phase == OrbPhase.Listening) levels.tryEmit(level)
                        }
                        override fun onTranscript(text: String, assistant: Boolean, final: Boolean) {
                            if (!acceptsEvent()) return
                            // A provider can deliver transcription after the local Agent terminal.
                            // Captions never change the Agent's authoritative turn state.
                            mutableState.value = if (assistant) mutableState.value.copy(assistantCaption = text)
                            else mutableState.value.copy(userCaption = text, didSend = mutableState.value.didSend || final)
                        }
                        override fun onPlayback(playing: Boolean) { if (acceptsEvent()) mutableState.value = mutableState.value.copy(
                            phase = if (playing) OrbPhase.Speaking else if (realtimeAgentActive.get()) OrbPhase.Thinking else OrbPhase.Listening,
                            isFinalizing = false) }
                        override fun onAgentTurnStarted() { if (acceptsEvent()) {
                            realtimeAgentActive.set(true)
                            mutableState.value = mutableState.value.copy(phase = OrbPhase.Thinking, isFinalizing = false)
                        } }
                        override fun onAgentTurnCompleted() { if (acceptsEvent()) {
                            realtimeAgentActive.set(false)
                            mutableState.value = mutableState.value.copy(phase = OrbPhase.Listening, isFinalizing = false)
                        } }
                        override fun onError(message: String) { if (acceptsEvent()) mutableState.value = mutableState.value.copy(
                            phase = OrbPhase.Idle, error = DeviceAudioError(DeviceAudioErrorKind.Unavailable, message)) }
                        override fun onClosed() {
                            if (isCurrent(token)) {
                                realtimeAgentActive.set(false)
                                mutableState.value = mutableState.value.copy(phase = OrbPhase.Idle, isFinalizing = false)
                            }
                            realtimeClosed.complete(Unit)
                        }
                    })
                    if (!isCurrent(token)) { opened.cancel(); return@launch }
                    listenSession = opened; listenSessionGeneration = token
                    if (stopRequestedGeneration == token) opened.stop()
                    if (navigationRequested) (opened as? NavigationDrainingRealtimeSession)?.finishForNavigation()
                    realtimeClosed.await()
                    return@launch
                }

                val closed = CompletableDeferred<Unit>()
                val closeCallbackHandled = AtomicBoolean(false)
                val terminal = AtomicReference<FlowListenTerminal?>(null)
                // A child of this standard listen, never the realtime Agent lane.
                val limit = inputLimitSeconds?.let { VoiceListenLimit(this, it) }
                val deadline = AtomicReference<Job?>(null)
                fun acceptsInput() = isCurrent(token) && terminal.get() == null && !mutableState.value.isFinalizing
                val callbacks = object : RealtimeSpeechCallbacks {
                    override fun onReady() {
                        if (acceptsInput() && mutableState.value.phase == OrbPhase.Starting) {
                            mutableState.value = mutableState.value.copy(phase = OrbPhase.Listening)
                            deadline.set(limit?.start { if (acceptsInput()) stopListening() })
                        }
                    }

                    override fun onInputLevel(level: Float) {
                        if (acceptsInput()) levels.tryEmit(level)
                    }

                    override fun onPartial(text: String) {
                        if (acceptsInput() && mutableState.value.phase == OrbPhase.Listening) {
                            mutableState.value = mutableState.value.copy(userCaption = text)
                        }
                    }

                    override fun onFinal(text: String) {
                        if (!isCurrent(token)) return
                        terminal.compareAndSet(null, FlowListenTerminal.Transcript(text.trim()))
                    }

                    override fun onError(code: String, message: String, retriable: Boolean) {
                        val error = realtimeListenError(code, message)
                        if (!isCurrent(token)) return
                        terminal.compareAndSet(null, FlowListenTerminal.Error(error))
                    }

                    override fun onClosed() {
                        if (!closeCallbackHandled.compareAndSet(false, true)) return
                        if (!isCurrent(token)) {
                            closed.complete(Unit)
                            return
                        }
                        terminal.compareAndSet(null, FlowListenTerminal.NoSpeech)
                        val result = terminal.get()
                        scope.launch {
                            try {
                                if (isCurrent(token)) {
                                    when (result) {
                                        is FlowListenTerminal.Error -> {
                                            mutableState.value = FlowVoiceState(
                                                error = result.error,
                                                configurationRevision = snapshot.revision,
                                            )
                                        }
                                        is FlowListenTerminal.NoSpeech -> {
                                            mutableState.value = FlowVoiceState(
                                                error = DeviceAudioError(
                                                    DeviceAudioErrorKind.NoSpeech,
                                                    "Speech recognition ended without a result.",
                                                ),
                                                configurationRevision = snapshot.revision,
                                            )
                                        }
                                        is FlowListenTerminal.Transcript -> {
                                            val text = result.text
                                            if (text.isBlank()) {
                                                mutableState.value = FlowVoiceState(configurationRevision = snapshot.revision)
                                            } else {
                                                mutableState.value = FlowVoiceState(
                                                    phase = OrbPhase.Thinking,
                                                    userCaption = text,
                                                    didSend = true,
                                                    configurationRevision = snapshot.revision,
                                                )
                                                onSend(text)
                                            }
                                        }
                                        null -> Unit
                                    }
                                }
                            } finally {
                                closed.complete(Unit)
                            }
                        }
                    }
                }

                try {
                    val openedSession = audioService.openRealtimeListen(
                        owner,
                        DeviceAudioOperation.Listen(
                            language = null,
                            configuration = snapshot.configuration,
                            configurationRevision = snapshot.revision,
                        ),
                        callbacks,
                    )
                    if (!isCurrent(token)) {
                        openedSession.cancel()
                        return@launch
                    }
                    if (!closed.isCompleted) {
                        listenSession = openedSession
                        listenSessionGeneration = token
                        if (stopRequestedGeneration == token) openedSession.stop()
                        closed.await()
                    }
                } finally {
                    deadline.get()?.cancel()
                }
            } catch (cancelled: CancellationException) {
                // The service can invalidate an open without an onClosed callback.
                if (generation.compareAndSet(token, token + 1)) {
                    realtimeAgentActive.set(false)
                    mutableState.value = FlowVoiceState(
                        error = DeviceAudioError(DeviceAudioErrorKind.Cancelled, cancelled.message.orEmpty()),
                    )
                    releaseInteraction()
                }
                throw cancelled
            } catch (error: Throwable) {
                if (isCurrent(token)) {
                    mutableState.value = FlowVoiceState(
                        error = error.toDeviceAudioError(),
                        configurationRevision = pinnedConfiguration?.revision,
                    )
                }
            } finally {
                if (listenSessionGeneration == token) {
                    listenSession = null
                    listenSessionGeneration = null
                }
                // Native listening runs outside this coroutine. A cancelled UI job
                // must drain its exact owner before another start obtains the mutex.
                if (!isCurrent(token) && (admissionHeld || audioAdmission == null)) {
                    kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                        runCatching { audioService.perform(owner, DeviceAudioOperation.EndOwner) }
                    }
                }
                if (admissionHeld) audioAdmission?.unlock()
                if (isCurrent(token) && mutableState.value.phase == OrbPhase.Idle) releaseInteraction()
            }
        }
        operation = listenJob
        listenJob.start()
    }

    fun onMicrophonePermissionResult(granted: Boolean) {
        val pending = pendingPermissionListen ?: return
        pendingPermissionListen = null
        if (!isCurrent(pending.generation)) return
        if (!granted || !hasMicrophonePermission()) {
            releaseInteraction()
            mutableState.value = FlowVoiceState(
                error = DeviceAudioError(DeviceAudioErrorKind.PermissionDenied, "Microphone permission is required to listen."),
            )
            return
        }
        listenImpl(pending.onSend, pending.onCancel, pending.cancelCurrentTurn)
    }

    /** Correlate a rejected send to the listen operation that produced it. */
    internal fun submissionGeneration(): Long = generation.get()
    internal fun rejectSubmission(token: Long) {
        if (isCurrent(token)) updateReply("", false)
    }

    fun updateReply(text: String, streaming: Boolean) {
        if (pinnedConfiguration?.configuration?.conversation?.mode == "realtime") return
        val current = mutableState.value
        if (current.phase != OrbPhase.Thinking && current.phase != OrbPhase.Speaking) return
        val pinned = pinnedConfiguration ?: return
        if (streaming && text.isEmpty()) return
        if (!streaming && text.isBlank()) {
            replyStream?.cancel()
            operation?.cancel()
            mutableState.value = current.copy(phase = OrbPhase.Idle)
            releaseInteraction()
            return
        }
        mutableState.value = current.copy(assistantCaption = text)
        // Never split a provider request into several paid requests.
        if (streaming && pinned.configuration.speech.source == AudioSource.PROVIDER) return
        val stream = replyStream ?: Channel<ReplySnapshot>(Channel.CONFLATED).also {
            replyStream = it
            val token = generation.get()
            operation = scope.launch { playReply(it, pinned, token) }
        }
        stream.trySend(ReplySnapshot(text, !streaming))
        if (!streaming) stream.close()
    }

    /** A snapshot replaces pending text, never audio already admitted to the device. */
    private suspend fun playReply(
        stream: Channel<ReplySnapshot>, pinned: VersionedAudioConfiguration, token: Long,
    ) {
        var spoken = ""
        var playbackConfirmed = false
        var completed = false
        try {
            val speech = pinned.configuration.speech
            val cloud = speech.source == AudioSource.PROVIDER ||
                (speech.source == AudioSource.AUTOMATIC && speech.voice == null && audioService.usesSessionSpeech(owner, pinned))
            // A provider that becomes ready mid-reply must not receive individual local segments.
            val routePolicy = if (cloud) DeviceAudioRoutePolicy.DEFAULT else DeviceAudioRoutePolicy.HOST_CONFIGURED_LOCAL_ONLY
            for (snapshot in stream) {
                if (!isCurrent(token)) return
                if (cloud && !snapshot.final) continue
                // A terminal rewrite cannot safely be concatenated to an audible prefix.
                if (!snapshot.text.startsWith(spoken)) break
                val pending = snapshot.text.substring(spoken.length)
                val segment = if (snapshot.final) pending else firstStableSentence(pending) ?: continue
                if (segment.isBlank()) {
                    completed = snapshot.final && playbackConfirmed
                    continue
                }
                val text = if (cloud) segment
                    else plainSpeechText(segment)
                spoken += segment
                if (text.isBlank()) continue
                suspend fun speak(): DeviceAudioResult {
                    if (!isCurrent(token)) throw CancellationException("superseded reply")
                    mutableState.value = mutableState.value.copy(phase = OrbPhase.Speaking)
                    return audioService.perform(owner, DeviceAudioOperation.Speak(
                        text = text, language = null, rate = null, voice = null,
                        configuration = pinned.configuration, configurationRevision = pinned.revision,
                    ), routePolicy)
                }
                val result = if (audioAdmission == null) speak() else audioAdmission.withLock { speak() }
                if (!isCurrent(token)) return
                if (result is DeviceAudioResult.Failed) {
                    mutableState.value = mutableState.value.copy(error = result.error, failedDuringSpeech = true)
                    break
                }
                if (result !is DeviceAudioResult.PlaybackCompleted) break
                playbackConfirmed = true
                completed = snapshot.final
                mutableState.value = mutableState.value.copy(phase = OrbPhase.Thinking)
            }
        } finally {
            stream.cancel()
            if (isCurrent(token) && stream === replyStream) {
                mutableState.value = mutableState.value.copy(phase = OrbPhase.Idle)
                releaseInteraction()
                if (completed) scheduleRelisten(token, pinned)
            }
        }
    }

    private fun scheduleRelisten(token: Long, pinned: VersionedAudioConfiguration) {
        val surface = turnSurface ?: return
        if (navigationRequested || pinned.configuration.conversation.mode == "realtime") return
        mutableState.value = mutableState.value.copy(pendingRelisten = true)
        relisten = scope.launch {
            try {
                kotlinx.coroutines.delay(350)
                if (!isCurrent(token) || navigationRequested || foreground !== surface ||
                    mutableState.value.phase != OrbPhase.Idle || mutableState.value.error != null ||
                    !surface.canContinue() || !hasMicrophonePermission() ||
                    runCatching { audioService.configurationSnapshot() }.getOrNull() != pinned) return@launch
                relisten = null
                listenImpl(surface.onSend, surface.onCancel, cancelCurrentTurn = false, resumeFrom = pinned)
            } finally {
                if (isCurrent(token) && mutableState.value.pendingRelisten) {
                    mutableState.value = mutableState.value.copy(pendingRelisten = false)
                }
            }
        }
    }

    fun stopListening() {
        // Duplex input is segmented by the native detector, with no pending manual commit.
        val conversation = pinnedConfiguration?.configuration?.conversation
        if (conversation?.mode == "realtime" && conversation.interaction == "interruptible") return
        val current = mutableState.value
        if (current.phase != OrbPhase.Listening || current.isFinalizing) return
        mutableState.value = current.copy(isFinalizing = true)
        if (pinnedConfiguration?.configuration?.conversation?.mode == "realtime") realtimeAgentActive.set(true)
        val token = generation.get()
        stopRequestedGeneration = token
        if (listenSessionGeneration == token) listenSession?.stop()
    }

    fun updateSessionBinding(modelId: String, profileId: String) {
        val previous = sessionBinding
        sessionBinding = modelId to profileId
        if (previous != null && previous != sessionBinding) {
            val current = mutableState.value
            if (current.isFinalizing || current.phase == OrbPhase.Thinking || current.phase == OrbPhase.Speaking) {
                navigationAway()
            } else pause()
        }
    }

    fun updatePermissionRequest(request: () -> Unit) { requestMicrophonePermission = request }

    /** Hide input for this owner while allowing an admitted reply to finish. */
    fun navigationAway() {
        openRequested = false
        navigationRequested = true
        if (mutableState.value.phase == OrbPhase.Starting || pendingPermissionListen != null || (pinnedConfiguration == null && !mutableState.value.isFinalizing)) {
            pause()
        } else if (pinnedConfiguration?.configuration?.conversation?.mode == "realtime") {
            (listenSession as? NavigationDrainingRealtimeSession)?.finishForNavigation()
        } else if (pinnedConfiguration != null && mutableState.value.phase == OrbPhase.Listening &&
            !mutableState.value.isFinalizing) {
            pause()
        }
    }

    /** A retained panel returning to the screen is not a new microphone gesture. */
    fun requestOpen(setup: AudioSetupGuidance? = null, realtime: Boolean = false) {
        if (setup == null) {
            openRequested = true
        } else {
            pause()
            mutableState.value = FlowVoiceState(realtime = realtime, configurationRequired = setup)
        }
    }

    /** Probe/selection updates may enable Retry, but they are never a recording gesture. */
    fun updateSetup(setup: AudioSetupGuidance?, realtime: Boolean) {
        val current = mutableState.value
        if (current.phase != OrbPhase.Idle || current.error != null) return
        if (setup != null) {
            openRequested = false
            relisten?.cancel()
            relisten = null
        }
        if (setup != null || current.configurationRequired != null) {
            mutableState.value = current.copy(realtime = realtime, configurationRequired = setup, pendingRelisten = false)
        }
    }

    fun openIfRequested(onSend: (String) -> Unit, onCancel: () -> Unit) {
        if (!openRequested) return
        openRequested = false
        ensureListening(onSend, onCancel)
    }

    fun ensureListening(onSend: (String) -> Unit, onCancel: () -> Unit) {
        if (operation?.isActive != true && mutableState.value.phase == OrbPhase.Idle &&
            mutableState.value.configurationRequired == null) {
            listenImpl(onSend, onCancel, cancelCurrentTurn = false)
        }
    }

    /** Android pauses the Activity while its own microphone request is on screen.
     * Real backgrounding (ON_STOP) always invalidates the pending request too. */
    fun onForegroundLost() {
        if (pendingPermissionListen == null) pause()
    }

    /** Backgrounding ends device work. The overlay stays visible and waits for an explicit listen. */
    fun pause() {
        openRequested = false
        generation.incrementAndGet()
        relisten?.cancel()
        relisten = null
        turnSurface = null
        automaticInput = false
        operation?.let { retiring = it }
        releaseInteraction()
        realtimeAgentActive.set(false)
        cancelListenSession()
        replyStream?.cancel()
        replyStream = null
        operation?.cancel()
        operation = null
        stopRequestedGeneration = null
        pendingPermissionListen = null
        pinnedConfiguration = null
        mutableState.value = FlowVoiceState()
    }

    fun close() = pause()

    fun dispose() {
        pause()
        scope.launch {
            try { retiring?.join() }
            finally { AndroidAudioSessionContext.release(owner) }
            scope.coroutineContext[kotlinx.coroutines.Job]?.cancel()
        }
    }

    private fun isCurrent(token: Long): Boolean = generation.get() == token

    private fun cancelListenSession() {
        listenSession?.cancel()
        listenSession = null
        listenSessionGeneration = null
    }
}

private fun realtimeListenError(code: String, message: String): DeviceAudioError {
    val kind = when (code) {
        "permission_denied" -> DeviceAudioErrorKind.PermissionDenied
        "busy" -> DeviceAudioErrorKind.Busy
        "cancelled" -> DeviceAudioErrorKind.Cancelled
        "timeout" -> DeviceAudioErrorKind.Timeout
        "no_speech" -> DeviceAudioErrorKind.NoSpeech
        "unavailable", "audio_io_unavailable" -> DeviceAudioErrorKind.Unavailable
        "unsupported" -> DeviceAudioErrorKind.Unsupported
        "model_missing" -> DeviceAudioErrorKind.ModelMissing
        "voice_missing" -> DeviceAudioErrorKind.VoiceMissing
        "invalid_request" -> DeviceAudioErrorKind.InvalidRequest
        else -> DeviceAudioErrorKind.NativeFailure
    }
    return DeviceAudioError(kind, message)
}

private fun Throwable.toDeviceAudioError(): DeviceAudioError = when (this) {
    is AudioOperationException -> DeviceAudioError(kind, message ?: "Audio operation failed.")
    is AudioDriverException -> error
    else -> DeviceAudioError(DeviceAudioErrorKind.NativeFailure, message ?: "Speech recognition failed.")
}

@Composable
internal fun rememberFlowVoiceController(
    owner: Any,
    retained: Boolean,
    pendingPermissionOwner: AtomicReference<FlowVoiceController?>,
    audioAdmission: Mutex,
    obtain: (() -> FlowVoiceController) -> FlowVoiceController,
): FlowVoiceController {
    val context = androidx.compose.ui.platform.LocalContext.current
    val appContext = context.applicationContext
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        pendingPermissionOwner.getAndSet(null)?.onMicrophonePermissionResult(granted)
    }
    val controller = remember(context, owner) {
        obtain { FlowVoiceController(
            audioService = AndroidFlowVoiceAudioService(context.applicationContext),
            hasMicrophonePermission = {
                ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            },
            requestMicrophonePermission = {},
            audioAdmission = audioAdmission,
            interactions = AudioInteraction.shared,
            busyMessage = context.getString(com.lingxi.code.R.string.voice_session_busy_retry),
            inputLimitSeconds = { VoiceInputLimit.seconds(appContext) },
        ).also { AndroidAudioSessionContext.reserve(it.audioOwner) } }
    }
    SideEffect {
        controller.updatePermissionRequest {
            check(pendingPermissionOwner.compareAndSet(null, controller)) { "Microphone permission request pending" }
            try {
                permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            } catch (error: Exception) {
                pendingPermissionOwner.compareAndSet(controller, null)
                throw error
            }
        }
    }
    DisposableEffect(controller) {
        onDispose { if (!retained) controller.dispose() }
    }
    return controller
}
