package com.lingxi.code.teams

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import androidx.compose.runtime.*
import com.lingxi.code.R
import com.lingxi.code.voice.offline.GeneratedModelKind
import com.lingxi.code.voice.offline.GeneratedVoiceModelCatalog
import com.lingxi.code.voice.offline.SherpaVoice
import kotlinx.coroutines.*
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.voice.audio.AndroidMediaAudioPortSession
import com.lingxi.code.voice.audio.AudioOwnerKey
import java.util.UUID

/** One dialog owns the audio devices. Only confirm() can create a task. */
internal class SpeechSession(
    private val scope: CoroutineScope,
    private val context: Context,
    private val port: () -> BotVoicePort?,
) {
    private val lang = context.resources.configuration.locales[0].language
    private val entry = GeneratedVoiceModelCatalog.packFor(lang).firstOrNull { it.kind == GeneratedModelKind.Stt }
    var phase by mutableIntStateOf(0)
    var issue by mutableIntStateOf(0)
    var taskState by mutableIntStateOf(0)
    var turn by mutableStateOf<String?>(null)
    var reply by mutableStateOf("")
    var draft by mutableStateOf("")
    var muted by mutableStateOf(false)
    var busy by mutableStateOf(false)
    var pass by mutableIntStateOf(0)
    var done by mutableIntStateOf(0)
    var wave by mutableStateOf<BotWave?>(null)
    var minimizing by mutableStateOf(false)
    private var parts: SpeechParts? = null
    private var lifetime: Job? = null
    private var finishVoice: (() -> Unit)? = null
    private var expiry: Job? = null
    private var work: Job? = null
    private var input: Job? = null
    private var output: Job? = null
    private var waitAudio: Job? = null
    private var speaking: BotVoiceReply? = null
    private var media: AndroidMediaAudioPortSession? = null
    private var mediaClaim: com.lingxi.code.voice.audio.AudioInteraction.Claim? = null
    private var cancelRequested = false
    private var suppress = false
    private var closed = false
    private var epoch = 0
    private val detector = CallDetector()
    val active get() = !closed && phase != 0
    var duplex by mutableStateOf(false)
        private set

    fun wipe() {
        epoch++
        work?.cancel()
        lifetime?.cancel()
        lifetime = null
        expiry?.cancel()
        wave?.clear()
        wave = null
        parts = null
        draft = ""
        busy = false
        issue = 0
        done = 0
        pass = 0
        detector.reset()
    }

    fun select(read: () -> ByteArray) {
        if (closed || active || busy) return
        wipe()
        val version = epoch
        busy = true
        work = scope.launch {
            try {
                val value = withContext(Dispatchers.IO) { BotWave(read()) }
                if (version != epoch) return@launch
                wave = value
                parts = SpeechParts(value.count)
            } catch (_: Exception) { if (version == epoch) issue = R.string.teams_speech_invalid }
            finally { if (version == epoch) busy = false }
        }
    }

    private suspend fun recognize(pcm: ByteArray): String? = try {
        withTimeoutOrNull(40_000) {
            withContext(Dispatchers.Default) { SherpaVoice.transcribePcm(lang, checkNotNull(entry).id, pcm, 16000)?.trim() }
        }
    } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
    finally { pcm.fill(0) }

    private fun ready(): Boolean {
        if (closed || (port()?.current?.invoke() == false)) { issue = R.string.teams_speech_disconnected; return false }
        if (entry == null || !SherpaVoice.sttReady(lang)) { issue = R.string.teams_speech_unavailable; return false }
        if (lifetime == null) lifetime = scope.launch {
            delay(1_800_000)
            if (active) close() else wipe()
            issue = R.string.teams_speech_denied
        }
        return true
    }

    fun transcribe() {
        val source = wave ?: return
        val rows = parts ?: return
        if (busy || active || pass >= 3 || !ready()) return
        val version = epoch
        busy = true
        issue = 0
        work = scope.launch {
            while (version == epoch) {
                val index = rows.next(pass) ?: break
                val pcm = withContext(Dispatchers.Default) { source.decode(index) }
                val text = recognize(pcm)
                if (version != epoch) return@launch
                rows.finish(index, text)
                done = rows.done
            }
            pass++
            busy = false
            draft = rows.joined().orEmpty()
            if (draft.isEmpty()) issue = R.string.teams_speech_failed
            else { source.clear(); parts = null }
        }
    }

    var offer by mutableStateOf<BotLiveLink.Offer?>(null)
    var move by mutableStateOf<BotLiveLink.Move?>(null)
    var direct by mutableStateOf(false)
    var unavailable by mutableStateOf(false)
    private var live: BotLiveLink? = null

    suspend fun probe() {
        val target = port() ?: return
        val raw = target.raw ?: return
        val link = BotLiveLink(raw, target.current)
        val info = runCatching { link.probe() }.getOrNull() ?: run { unavailable = true; return }
        if (!closed && phase == 0 && target.current()) { live = link; offer = info }
    }

    fun beginLive(requestPermission: () -> Unit) {
        val link = live ?: return
        val info = offer ?: return
        val target = port() ?: return
        if (closed || phase != 0 || wave != null || target.busy || busy || !target.current()) return
        finishVoice = target.retainUntilStopped?.invoke()
        direct = true
        phase = R.string.teams_speech_connecting
        link.start(scope, info, ready = {
            if (active && target.current()) { muted = it; requestPermission() } else disconnect()
        }, move = { move = it }, render = { pcm, rate ->
            val player = media
            if (active && !minimizing && player != null && target.current()) {
                if (phase != R.string.teams_speech_speaking) {
                    detector.reset()
                    phase = R.string.teams_speech_speaking
                    pause(muted || !duplex)
                }
                player.writeAudio(pcm, rate, 1)
            }
        }, drain = {
            media?.flushAudio()
            resumeLive()
        }, cut = {
            media?.interruptAudio()
            resumeLive()
        }, failed = ::disconnect)
    }

    private fun resumeLive() {
        if (active && phase == R.string.teams_speech_speaking) {
            detector.reset()
            phase = R.string.teams_speech_listening
            pause(muted)
        }
    }

    fun begin() { if (phase == 0 && wave == null && !busy && ready()) phase = R.string.teams_speech_connecting }
    fun permission(granted: Boolean) {
        if (closed || input != null || phase != R.string.teams_speech_connecting) return
        if (!granted || port()?.current?.invoke() != true) { close(); issue = R.string.teams_speech_permission; return }
        val system = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val devices = system.getDevices(AudioManager.GET_DEVICES_ALL).map { it.id }.toSet()
        val changes = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) {
                if (added.any { it.id !in devices }) disconnect()
            }
            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) { if (removed.isNotEmpty()) disconnect() }
        }
        input = scope.launch {
            val claim = com.lingxi.code.voice.audio.AudioInteraction.shared.acquire()
            if (claim == null) {
                close()
                issue = R.string.voice_session_busy_retry
                return@launch
            }
            mediaClaim = claim
            try {
                system.registerAudioDeviceCallback(changes, null)
                val lease = AndroidAudioServiceProvider.openMediaAudioPort(context,
                    AudioOwnerKey.ui("bot-call-${UUID.randomUUID()}"), capture = true, playback = true,
                    sampleRateHz = 16000, voiceCall = true)
                media = lease
                if (!active || port()?.current?.invoke() != true) return@launch
                phase = R.string.teams_speech_listening
                pause(muted)
                while (isActive && active) {
                    val frame = lease.nextInput() ?: break
                    duplex = frame.echoCancelled
                    feed(frame.pcm16le)
                }
            } catch (_: Exception) { /* A lost route or lease ends this call. */ }
            finally {
                runCatching { system.unregisterAudioDeviceCallback(changes) }
                if (!closed) disconnect()
                // Composition may have been disposed. Stop the owner even if
                // the UI scope was cancelled, retaining the lease for retries.
                withContext(NonCancellable) { releaseMedia() }
            }
        }
    }
    private suspend fun releaseMedia() {
        val current = media
        if (current != null && (runCatching { current.stop() }.isFailure || current !== media)) return
        media = null
        mediaClaim?.release()
        mediaClaim = null
    }

    private fun pause(value: Boolean) { media?.setInputEnabled(!value) }
    private fun feed(bytes: ByteArray) {
        if (!active || muted || phase == R.string.teams_speech_speaking && !duplex ||
            phase !in listOf(R.string.teams_speech_listening, R.string.teams_speech_capturing, R.string.teams_speech_speaking)) return
        if (port()?.current?.invoke() != true) { disconnect(); return }
        if (direct) {
            if (phase == R.string.teams_speech_speaking) {
                var started = false
                detector.accept(bytes) { started = true }
                if (started) interrupt()
            }
            if (active) live?.feed(bytes)
            return
        }
        val pcm = detector.accept(bytes) {
            suppress = true
            interrupt(clear = false)
            if (active) phase = R.string.teams_speech_capturing
        }
        if (pcm != null) finish(pcm)
    }

    fun finish(pcm: ByteArray? = detector.finish()) {
        if (!active || phase != R.string.teams_speech_capturing) return
        if (pcm == null) { discard(); return }
        phase = R.string.teams_speech_recognizing
        pause(true)
        issue = if (pcm.size == 800000) R.string.teams_speech_limit else 0
        work = scope.launch {
            val text = recognize(pcm)
            if (!active) return@launch
            if (text.isNullOrBlank() || text.length > 8192) { discard(); issue = R.string.teams_speech_recognition; return@launch }
            draft = text
            phase = R.string.teams_speech_review
            expiry = scope.launch { delay(120000); discard() }
        }
    }

    fun discard() {
        expiry?.cancel()
        detector.reset()
        draft = ""
        if (active) { phase = R.string.teams_speech_listening; pause(muted) }
    }
    fun mute(value: Boolean) {
        if (!active || phase == R.string.teams_speech_connecting) return
        muted = value
        if (direct && runCatching { live?.mute(value) }.isFailure) { disconnect(); return }
        if (value) {
            detector.reset()
            if (phase == R.string.teams_speech_capturing || phase == R.string.teams_speech_recognizing) {
                work?.cancel()
                discard()
            }
        }
        pause(muted || phase == R.string.teams_speech_review || phase == R.string.teams_speech_recognizing ||
            phase == R.string.teams_speech_speaking && !duplex)
    }
    fun confirm() {
        val target = port() ?: return
        val text = draft.trim()
        if (!active || taskState != 0 || phase != R.string.teams_speech_review || !target.current() || !validCallText(text)) return
        discard()
        issue = 0
        reply = ""
        suppress = false
        cancelRequested = false
        taskState = R.string.teams_speech_submitting
        scope.launch {
            try {
                val id = target.submit(text)
                if (active) { taskState = R.string.teams_speech_thinking; turn = id }
            } catch (_: Exception) { if (active) taskState = R.string.teams_speech_unknown }
        }
    }
    fun stopTask() {
        val key = turn ?: return
        val target = port() ?: return
        if (!active || !target.current() || cancelRequested) return
        cancelRequested = true
        taskState = R.string.teams_speech_stopping
        scope.launch {
            val ok = runCatching { target.cancel(key) }.isSuccess
            if (ok) delay(15000)
            if (active && turn == key) { issue = R.string.teams_speech_stop; taskState = R.string.teams_speech_unknown }
        }
    }

    suspend fun refresh(key: String) {
        val target = port() ?: return
        if (!active || turn != key) return
        if (!target.current()) { disconnect(); return }
        val update = try { target.read(key) } catch (e: CancellationException) { throw e } catch (_: Exception) { disconnect(); return }
        if (turn != key || !active) return
        if (speaking != null) {
            if (update != speaking) interrupt()
            return
        }
        if (cancelRequested && (update == BotVoiceReply.Thinking || update == BotVoiceReply.Approval)) return
        when (update) {
            BotVoiceReply.Approval -> taskState = R.string.teams_speech_approval
            BotVoiceReply.Thinking -> taskState = R.string.teams_speech_thinking
            BotVoiceReply.Finished -> { if (!cancelRequested) issue = R.string.teams_speech_task; complete() }
            else -> {
                val team = update as? BotVoiceReply.Team
                reply = team?.message?.text ?: (update as BotVoiceReply.Personal).text
                if (suppress || cancelRequested || phase != R.string.teams_speech_listening || minimizing) { complete(); return }
                if (team?.message?.voiceReply?.state == "pending") {
                    taskState = R.string.teams_speech_rendering
                    if (waitAudio == null) waitAudio = scope.launch { delay(45000); if (turn == key) complete() }
                } else if (team != null && team.file == null) complete()
                else speak(update, key, target)
            }
        }
    }
    private fun complete() {
        waitAudio?.cancel()
        waitAudio = null
        turn = null
        taskState = 0
        speaking = null
    }
    private fun speak(update: BotVoiceReply, key: String, target: BotVoicePort) {
        waitAudio?.cancel()
        speaking = update
        phase = R.string.teams_speech_speaking
        taskState = 0
        detector.reset()
        pause(muted || !duplex)
        output = scope.launch {
            try {
                val player = checkNotNull(media)
                var queued = 0
                suspend fun write(chunk: ByteArray, rate: Int) {
                    currentCoroutineContext().ensureActive()
                    check(active && key == turn && target.current() && media === player)
                    if (update is BotVoiceReply.Team || queued == 0) {
                        if (update != target.read(key)) throw CancellationException("Speech reply changed")
                        currentCoroutineContext().ensureActive()
                        check(active && key == turn && target.current() && media === player)
                    }
                    player.writeAudio(chunk, rate, 1)
                    // The media port retains normalized PCM until its write receipts settle.
                    if (++queued % PLAYBACK_BATCH == 0) player.flushAudio()
                }
                try {
                    when (update) {
                        is BotVoiceReply.Team -> BotWave.play(target.audio(update.message, checkNotNull(update.file))) {
                            write(it, BotWave.PLAYBACK_RATE)
                        }
                        is BotVoiceReply.Personal -> playPersonal(update.text, ::write)
                        else -> error("No speech")
                    }
                    if (queued % PLAYBACK_BATCH != 0) player.flushAudio()
                } catch (error: Exception) {
                    if (active && key == turn && media === player) player.interruptAudio()
                    throw error
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (isActive && active && key == turn) issue = R.string.teams_speech_playback
            } finally {
                if (active && key == turn) { complete(); discard() }
            }
        }
    }

    private suspend fun playPersonal(text: String, write: suspend (ByteArray, Int) -> Unit) {
        val (pcm, rate) = withContext(Dispatchers.Default) {
            check(text.length <= 4096 && SherpaVoice.ttsReady(lang))
            checkNotNull(SherpaVoice.renderToPcm(lang, text = text, maxPcmBytes = 4_000_000))
        }
        try {
            for (start in pcm.indices step 32000) {
                val chunk = pcm.copyOfRange(start, minOf(start + 32000, pcm.size))
                try { write(chunk, rate) } finally { chunk.fill(0) }
            }
        } finally { pcm.fill(0) }
    }

    private companion object { const val PLAYBACK_BATCH = 4 }

    fun interrupt(clear: Boolean = true) {
        if (direct) {
            if (active && phase == R.string.teams_speech_speaking) {
                resumeLive()
                scope.launch(start = CoroutineStart.UNDISPATCHED) {
                    try {
                        live?.interrupt()
                        media?.interruptAudio()
                    } catch (_: Exception) { disconnect() }
                }
            }
            return
        }
        if (taskState == R.string.teams_speech_rendering || speaking != null) {
            suppress = true
            complete()
            output?.cancel()
            val player = media
            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                try { player?.interruptAudio() } catch (_: Exception) { disconnect() }
            }
            if (active && phase == R.string.teams_speech_speaking) {
                phase = R.string.teams_speech_listening
                pause(muted)
                if (clear) detector.reset()
            }
        }
    }
    fun disconnect() { if (!closed) { close(); issue = R.string.teams_speech_disconnected } }
    fun close(transfer: BotLiveLink.Move? = null) {
        if (transfer != null && (move != transfer || !direct || !active)) return
        if (closed && phase != R.string.teams_speech_unconfirmed) return
        val retry = closed
        closed = true
        live?.stop()
        move = null
        wipe()
        pause(true)
        input?.cancel()
        output?.cancel()
        waitAudio?.cancel()
        complete()
        reply = ""
        phase = R.string.teams_speech_stopping
        // Cleanup must outlive a disposed sheet. Never issue a handoff without both device receipts.
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            withContext(NonCancellable) {
                val released = withTimeoutOrNull(6500) {
                    input?.join()
                    output?.join()
                    if (retry) releaseMedia()
                    media == null && (!direct || runCatching { live?.confirmStopped(transfer) == true }.getOrDefault(false))
                }
                finishVoice?.invoke()
                finishVoice = null
                phase = if (released == true) R.string.teams_speech_ended else R.string.teams_speech_unconfirmed
            }
        }
    }
}
