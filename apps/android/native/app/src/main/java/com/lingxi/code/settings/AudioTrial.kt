package com.lingxi.code.settings

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.LXRadius
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.lingxi.code.R
import com.lingxi.code.voice.DictationWaveform
import com.lingxi.code.voice.voiceLevelStream
import com.lingxi.code.voice.audio.*
import java.util.UUID
import kotlinx.coroutines.*

/** Page-owned test. Never attaches to a chat or submits the transcript. */
internal class AudioTrial(
    private val context: Context,
    private val scope: CoroutineScope,
    private val config: AudioConfigurationV4,
    private val revision: Long,
) {
    var active by mutableStateOf<Boolean?>(null)
        private set
    var result by mutableStateOf<Pair<Boolean, String>?>(null)
        private set
    val levels = voiceLevelStream()
    var recognizing by mutableStateOf(false)
        private set
    private var job: Job? = null

    fun permissionDenied() {
        result = true to context.getString(R.string.voice_issue_mic_permission_off)
    }

    fun stop() {
        job?.cancel()
        result = null
    }

    fun start(input: Boolean) {
        if (active != null) return
        result = null
        recognizing = false
        active = input
        val owner = AudioOwnerKey.ui("settings-trial-" + UUID.randomUUID())
        job = scope.launch {
            val claim = com.lingxi.code.voice.audio.AudioInteraction.shared.acquire()
            try {
                if (claim == null) {
                    result = input to context.getString(R.string.voice_session_busy_retry)
                    return@launch
                }
                val text = if (input) listen(owner) else {
                    val played = AndroidAudioServiceProvider.perform(
                        context, owner, DeviceAudioOperation.Speak(
                            context.getString(R.string.voice_preview_default_text), null, null, null,
                            configuration = config, configurationRevision = revision,
                        ), timeoutBudgetMs = 30_000L,
                    )
                    check(played is DeviceAudioResult.PlaybackCompleted)
                    null
                }
                ensureActive()
                if (text != null) result = input to text.ifBlank { context.getString(R.string.voice_no_speech_recognized) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                ensureActive()
                result = input to context.getString(R.string.audio_test_error)
            } finally {
                claim?.release()
                active = null
            }
        }
    }

    private suspend fun listen(owner: AudioOwnerKey): String {
        val closed = CompletableDeferred<Unit>()
        val value = CompletableDeferred<String>()
        val callbacks = object : RealtimeSpeechCallbacks {
            override fun onInputLevel(level: Float) { levels.tryEmit(level) }
            override fun onFinal(text: String) { value.complete(text.trim()) }
            override fun onError(code: String, message: String, retriable: Boolean) {
                value.completeExceptionally(IllegalStateException(code))
            }
            override fun onClosed() { closed.complete(Unit) }
        }
        val session = AndroidAudioServiceProvider.openRealtimeListen(context, owner, null, callbacks, config, revision)
        try {
            if (withTimeoutOrNull(5_000L) { closed.await() } == null) {
                recognizing = true
                session.stop()
            }
            check(withTimeoutOrNull(15_000L) { closed.await() } != null)
            return if (value.isCompleted) value.await() else ""
        } finally {
            if (!closed.isCompleted) session.cancel()
            session.close()
        }
    }
}

@Composable
internal fun rememberAudioTrial(
    voice: AudioConfigurationV4, revision: Long, capability: VoiceCapabilitySnapshot,
): AudioTrial {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val trial = remember(context, voice, revision, capability.providerRecognition, capability.providerSpeech) {
        AudioTrial(context, scope, voice, revision)
    }
    DisposableEffect(trial) { onDispose { trial.stop() } }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { trial.stop() }
    return trial
}

@Composable
internal fun AudioTrialRow(trial: AudioTrial, input: Boolean, source: AudioSource, blocked: Boolean) {
    val context = LocalContext.current
    // Granting permission never starts a late recording after navigation or a route change.
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (!granted) trial.permissionDenied()
    }
    val cloud = source == AudioSource.PROVIDER
    val running = trial.active == input
    val label = when {
        running && input -> R.string.common_cancel
        running -> R.string.composer_stop
        input && cloud -> R.string.audio_try_cloud
        input -> R.string.audio_try_input
        cloud -> R.string.audio_preview_cloud
        else -> R.string.voice_preview
    }
    val notice = when {
        cloud && input -> R.string.audio_cloud_input_notice
        cloud -> R.string.audio_cloud_output_notice
        !input -> null
        source == AudioSource.OFFLINE -> R.string.audio_test_local
        else -> R.string.audio_system_notice
    }
    val t = LingXiTheme.palette
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        notice?.let {
            Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = t.text2)
        }
        if (running && input) {
            if (trial.recognizing) {
                Text(stringResource(R.string.voice_status_recognizing), style = MaterialTheme.typography.bodySmall, color = t.text2)
            } else {
                DictationWaveform(trial.levels, Modifier.fillMaxWidth())
            }
        }
        FilledTonalButton(
            enabled = running || (!blocked && trial.active == null),
            onClick = {
                if (running) trial.stop()
                else if (input && ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    context.getSharedPreferences("voice_permission", Context.MODE_PRIVATE).edit()
                        .putBoolean("requested", true).apply()
                    permission.launch(Manifest.permission.RECORD_AUDIO)
                } else trial.start(input)
            },
            shape = LXRadius.field,
            colors = ButtonDefaults.filledTonalButtonColors(
                containerColor = if (running) t.surfaceActive else t.selection,
                contentColor = if (running) t.text else t.accent,
            ),
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        ) {
            LXIcon(if (running) LXIconName.X else if (input) LXIconName.Mic else LXIconName.Play,
                size = 18.dp, color = LocalContentColor.current)
            Spacer(Modifier.width(8.dp))
            Text(stringResource(label))
        }
        trial.result?.takeIf { it.first == input }?.let {
            Text(it.second, style = MaterialTheme.typography.bodyMedium, color = t.text)
        }
    }
}
