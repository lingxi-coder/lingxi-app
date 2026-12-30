package com.lingxi.code.conversation

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.lingxi.code.R
import com.lingxi.code.teams.TeamVoiceMessageButton
import com.lingxi.code.theme.lingxiOutlinedColors
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.voice.audio.AudioOwnerKey
import com.lingxi.code.voice.audio.DeviceAudioOperation
import kotlinx.coroutines.*
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import com.lingxi.code.bindings.android.AndroidRealtimeAudioListener
import com.lingxi.code.bindings.android.startAndroidRealtimeAudio
import com.lingxi.code.bindings.android.buildAndroidSessionAudioProviderHost
import com.lingxi.code.bindings.runtime.MobileEngineHandle
import com.lingxi.code.voice.audio.AudioConversationPreference
import com.lingxi.code.voice.audio.ProviderAudioCapability
import com.lingxi.code.voice.audio.AndroidAudioUsageJournal
import com.lingxi.code.voice.audio.DeviceAudioResult
import kotlinx.coroutines.channels.Channel
import org.json.JSONObject

internal class RecordedPrompt(val binding: Pair<String, String>, val model: String, val question: String, val wav: ByteArray)

internal fun chatAudioModel(id: String): Boolean =
    id in setOf("gpt-audio", "gpt-audio-1.5", "glm-4-voice", "qwen3.5-omni-plus", "qwen3.5-omni-flash") ||
        id.matches(Regex("gemini-(2[.]5-(flash(-lite)?|pro)|3-flash-preview|3[.]1-(flash-lite|pro-preview)|3[.][5-8]-flash(-lite)?|4-(argon|carbon|hydrogen)|flash(-lite)?-latest)"))

internal fun validChatWave(bytes: ByteArray): Boolean {
    if (bytes.size !in 46..640044 || bytes.size % 2 != 0) return false
    val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    return b.getInt(0) == 0x46464952 && b.getInt(4) == bytes.size - 8 &&
        b.getInt(8) == 0x45564157 && b.getInt(12) == 0x20746d66 && b.getInt(16) == 16 &&
        b.getInt(20) == 0x10001 && b.getInt(24) == 16000 && b.getInt(28) == 32000 &&
        b.getInt(32) == 0x100002 && b.getInt(36) == 0x61746164 && b.getInt(40) == bytes.size - 44
}

private suspend fun playClip(context: android.content.Context, owner: AudioOwnerKey, audio: DeviceAudioOperation.Play): DeviceAudioResult {
    val claim = com.lingxi.code.voice.audio.AudioInteraction.shared.acquire()
        ?: return DeviceAudioResult.Failed(com.lingxi.code.voice.audio.DeviceAudioError(
            com.lingxi.code.voice.audio.DeviceAudioErrorKind.Busy, context.getString(R.string.voice_session_busy_retry)))
    return try { AndroidAudioServiceProvider.perform(context, owner, audio) } finally { claim.release() }
}

@Composable
internal fun RecordedPromptButton(
    engine: EngineConversationSource, session: String, reference: String, send: (RecordedPrompt, String) -> Unit, native: NativeReplyTarget?,
) {
    val model = reference.substringAfterLast('/')
    if (!chatAudioModel(model) && native == null) return
    key(engine, session, reference, native) {
        var open by remember { mutableStateOf(false) }
        val title = stringResource(if (chatAudioModel(model)) R.string.audio_send_chat else R.string.audio_native_reply)
        IconButton(onClick = { open = true }) { Text("♫", modifier = androidx.compose.ui.Modifier.semantics { contentDescription = title }) }
        if (open) RecordingDialog(engine, session, model, title, send, native) { open = false }
    }
}

@Composable
private fun RecordingDialog(
    engine: EngineConversationSource, session: String, model: String, title: String,
    send: (RecordedPrompt, String) -> Unit, native: NativeReplyTarget?, close: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var target by remember { mutableStateOf<Pair<String, String>?>(null) }
    var clip by remember { mutableStateOf<ByteArray?>(null) }
    var question by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var chatVoice by remember { mutableStateOf(false) }
    val canReply = model in setOf("gpt-audio", "gpt-audio-1.5", "glm-4-voice", "qwen3.5-omni-plus", "qwen3.5-omni-flash")
    var spoken by remember { mutableStateOf(!chatAudioModel(model)) }
    var waiting by remember { mutableStateOf(false) }
    var replyFailed by remember { mutableStateOf(false) }
    val action = if (spoken || chatVoice) stringResource(R.string.audio_native_reply) else title
    val label = stringResource(R.string.audio_recorded_message)
    LaunchedEffect(engine, session) {
        target = runCatching { engine.recordingBinding() }.getOrNull()
        failed = target == null
    }
    var picking by remember { mutableStateOf(false) }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { if (!picking) close() }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        picking = false
        if (uri != null) scope.launch {
            busy = true
            try {
                clip = withContext(Dispatchers.IO) {
                    context.contentResolver.openInputStream(uri)?.use { input ->
                        val buffer = ByteArray(640045)
                        var length = 0
                        while (length < buffer.size) {
                            val count = input.read(buffer, length, buffer.size - length)
                            if (count <= 0) break
                            length += count
                        }
                        buffer.copyOf(length).takeIf(::validChatWave)
                    }
                }
                failed = clip == null
            } catch (_: java.io.IOException) { failed = true; clip = null }
            catch (_: SecurityException) { failed = true; clip = null }
            finally { busy = false }
        }
    }
    AlertDialog(
        onDismissRequest = { close() },
        title = { Text(action) },
        text = {
            Column {
                if (native != null && chatAudioModel(model)) {
                    TextButton(enabled = !busy && question.isBlank(), onClick = { chatVoice = false; spoken = !spoken }) {
                        Text(stringResource(if (spoken) R.string.audio_send_chat else R.string.audio_native_reply))
                    }
                }
                if (canReply && !spoken) {
                    TextButton(enabled = !busy, onClick = { chatVoice = !chatVoice }) {
                        Text(stringResource(if (chatVoice) R.string.audio_send_chat else R.string.audio_native_reply) + " · " + model)
                    }
                }
                if (chatVoice) {
                    Text(listOfNotNull(target?.second, model).joinToString(" · "))
                    Text(stringResource(R.string.audio_independent_notice))
                } else if (spoken && native != null) {
                    Text(native.profile + " · " + native.model)
                    Text(stringResource(R.string.audio_independent_notice))
                } else {
                    Text(listOfNotNull(target?.second, model).joinToString(" · "))
                    Text(stringResource(R.string.audio_chat_disclosure))
                    if (model == "glm-4-voice") Text(stringResource(R.string.audio_chat_no_tools))
                }
                Text("WAV · PCM16 · 16 kHz · ≤ 20 s")
                if (!spoken) OutlinedTextField(value = question, onValueChange = { if (it.length <= 4096) question = it },
                    colors = lingxiOutlinedColors(),
                    placeholder = { Text(stringResource(R.string.audio_optional_question)) })
                TeamVoiceMessageButton(enabled = target != null && !busy, limitSeconds = 20,
                    onBusy = { busy = it }, onFile = { file ->
                        clip = file.bytes.takeIf(::validChatWave)
                        failed = clip == null
                    })
                TextButton(enabled = !busy, onClick = { picking = true; filePicker.launch("audio/*") }) { Text("WAV") }
                clip?.let { wav ->
                    TextButton(enabled = !busy, onClick = {
                        scope.launch {
                            busy = true
                            try {
                                val playback = playClip(context, AudioOwnerKey.ui("preview-" + UUID.randomUUID()),
                                    DeviceAudioOperation.Play(wav.copyOfRange(44, wav.size), 16000))
                                failed = playback is com.lingxi.code.voice.audio.DeviceAudioResult.Failed
                            } finally { busy = false }
                        }
                    }) { Text(stringResource(R.string.voice_preview) + " · " + (wav.size - 44) / 32000.0 + " s") }
                }
                if (waiting) Text(stringResource(R.string.audio_reply_waiting))
                if (replyFailed) Text(stringResource(R.string.audio_reply_failed), color = MaterialTheme.colorScheme.error)
                if (failed) Text(stringResource(R.string.audio_clip_error), color = MaterialTheme.colorScheme.error)
            }
        },
        dismissButton = { TextButton(onClick = { close() }) { Text(stringResource(R.string.common_cancel)) } },
        confirmButton = { TextButton(enabled = !busy && target != null && clip != null, onClick = {
            val bound = target ?: return@TextButton
            val wav = clip ?: return@TextButton
            if (spoken || chatVoice) {
                val destination = if (chatVoice) NativeReplyTarget(bound.second, model, null, question = question.trim())
                    else native ?: return@TextButton
                busy = true
                waiting = true
                replyFailed = false
                scope.launch {
                    try {
                        val pcm = withTimeout(120_000) { engine.nativeVoiceReply(bound, destination, wav) }
                        ensureActive()
                        check(engine.recordingBinding() == bound)
                        waiting = false
                        val playback = playClip(context, AudioOwnerKey.ui("reply-" + UUID.randomUUID()),
                            DeviceAudioOperation.Play(pcm, 24000))
                        check(playback !is DeviceAudioResult.Failed)
                        close()
                    } catch (_: TimeoutCancellationException) { replyFailed = true }
                    catch (error: CancellationException) { throw error }
                    catch (_: Exception) { replyFailed = true }
                    finally { waiting = false; busy = false }
                }
                return@TextButton
            }
            close()
            send(RecordedPrompt(bound, model, question.trim(), wav), if (question.isBlank()) label else "$label · $question")
        }) { Text(action) } },
    )
}

internal data class NativeReplyTarget(val profile: String, val model: String, val voice: String?, val workspaceId: String? = null, val question: String? = null, val accountScope: String? = null) {
    companion object {
        fun from(preference: AudioConversationPreference, capability: ProviderAudioCapability?): NativeReplyTarget? {
            if (preference.mode != "realtime" || preference.interaction !in setOf("turn_based", "interruptible") ||
                capability?.available != true) return null
            val profile = capability.profileId ?: return null
            val model = capability.modelId ?: return null
            if (preference.cloud.binding == "explicit_profile" && preference.cloud.profileId != profile) return null
            if (preference.cloud.modelId?.let { it != model } == true || model !in capability.modelIds) return null
            if (preference.voice?.let { it.modelId != model || it.profileId != profile } == true) return null
            return NativeReplyTarget(profile, model, preference.voice?.id, preference.cloud.workspaceId,
                accountScope = capability.accountScope.takeIf { profile.startsWith("account.") })
        }
    }
}

// A one-shot reply has no capture device. Only the reviewed clip crosses the session boundary.
internal suspend fun collectVoiceReply(
    handle: MobileEngineHandle, sessionId: String, target: NativeReplyTarget, wave: ByteArray,
    stillCurrent: suspend () -> Boolean,
): ByteArray {
    require(validChatWave(wave))
    val op = UUID.randomUUID().toString()
    val request = JSONObject().put("operationId", op).put("kind", "realtime").put("interaction", if (target.question != null) "chat_voice" else "isolated")
        .put("question", target.question).put("timeoutMs", 120000).put("maxPayloadBytes", 8388608)
        .put("cloud", JSONObject().put("binding", "explicit_profile").put("profileId", target.profile).put("modelId", target.model).put("workspaceId", target.workspaceId))
        .put("session", JSONObject().put("sessionId", sessionId).put("profileId", target.profile).put("accountScope", "unbound"))
        .put("expectedAccountScope", target.accountScope)
        .put("voice", target.voice).toString()
    val events = Channel<String>(16)
    val host = buildAndroidSessionAudioProviderHost(handle)
    val output = java.io.ByteArrayOutputStream()
    try {
        val socket = startAndroidRealtimeAudio(handle, host, request, object : AndroidRealtimeAudioListener {
            override suspend fun onEvent(eventJson: String) {
                if (eventJson.length > 1_500_000) events.close(IllegalArgumentException())
                else try {
                    events.send(eventJson)
                } catch (error: CancellationException) {
                    // The receiving UI can close while a UniFFI callback is in flight.
                    currentCoroutineContext().ensureActive()
                }
            }
        })
        try {
            var sent = false
            for (raw in events) {
                val event = JSONObject(raw)
                check(event.getString("sessionId") == sessionId && event.getString("operationId") == op)
                when (event.getString("type")) {
                    "session_ready" -> {
                        check(!sent && event.getBoolean("isolated") && event.getString("model") == target.model &&
                            event.getString("requestedProfileId") == target.profile && stillCurrent())
                        val rate = event.getJSONObject("inputFormat").getInt("sampleRateHz")
                        for (chunk in voiceInputChunks(wave, rate)) {
                            currentCoroutineContext().ensureActive()
                            socket.sendAudio(chunk)
                        }
                        currentCoroutineContext().ensureActive()
                        socket.commitInput()
                        sent = true
                    }
                    "audio_delta" -> {
                        check(sent && event.getInt("channels") == 1 && event.getInt("sampleRateHz") == 24000 &&
                            event.getString("encoding") == "pcm16")
                        val bytes = java.util.Base64.getDecoder().decode(event.getString("audioBase64"))
                        check(bytes.isNotEmpty() && bytes.size % 2 == 0 && output.size() + bytes.size <= 8 * 1024 * 1024)
                        output.write(bytes)
                    }
                    "usage" -> AndroidAudioUsageJournal.record(op, "realtime", event)
                    "agent_turn_completed" -> {
                        check(sent && output.size() > 0)
                        return output.toByteArray()
                    }
                    "closed", "interrupted", "error", "tool_call" -> error("Voice session ended")
                }
            }
            error("Missing voice reply")
        } finally {
            events.cancel()
            withContext(NonCancellable) { socket.abort(); socket.destroy() }
        }
    } finally { host.destroy() }
}

internal fun voiceInputChunks(wave: ByteArray, rate: Int): Sequence<ByteArray> {
    require(validChatWave(wave) && (rate == 16000 || rate == 24000))
    val samples = (wave.size - 44) / 2
    if (rate == 16000) return (44 until wave.size step rate * 2).asSequence().map { offset ->
        wave.copyOfRange(offset, minOf(wave.size, offset + rate * 2))
    }
    val input = ByteBuffer.wrap(wave).order(ByteOrder.LITTLE_ENDIAN)
    val count = samples * 3 / 2
    return (0 until count step rate).asSequence().map { start ->
        val end = minOf(count, start + rate)
        val out = ByteBuffer.allocate((end - start) * 2).order(ByteOrder.LITTLE_ENDIAN)
        // Use global output indices so interpolation sees both sides of a chunk boundary.
        for (index in start until end) {
            val pos = index * 2 / 3
            val weight = index * 2 % 3
            val left = input.getShort(44 + pos * 2).toInt()
            val right = input.getShort(44 + minOf(samples - 1, pos + 1) * 2).toInt()
            out.putShort(((left * (3 - weight) + right * weight) / 3).toShort())
        }
        out.array()
    }
}
