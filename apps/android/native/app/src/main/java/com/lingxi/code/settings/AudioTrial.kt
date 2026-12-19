package com.lingxi.code.settings

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.lingxi.code.R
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
        active = input
        val owner = AudioOwnerKey.ui("settings-trial-" + UUID.randomUUID())
        job = scope.launch {
            try {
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
                active = null
            }
        }
    }

    private suspend fun listen(owner: AudioOwnerKey): String {
        val closed = CompletableDeferred<Unit>()
        val value = CompletableDeferred<String>()
        val callbacks = object : RealtimeSpeechCallbacks {
            override fun onFinal(text: String) { value.complete(text.trim()) }
            override fun onError(code: String, message: String, retriable: Boolean) {
                value.completeExceptionally(IllegalStateException(code))
            }
            override fun onClosed() { closed.complete(Unit) }
        }
        val session = AndroidAudioServiceProvider.openRealtimeListen(context, owner, null, callbacks, config, revision)
        try {
            if (withTimeoutOrNull(5_000L) { closed.await() } == null) session.stop()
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
        running -> R.string.composer_stop
        input && cloud -> R.string.audio_try_cloud
        input -> R.string.audio_try_input
        cloud -> R.string.audio_preview_cloud
        else -> R.string.voice_play_sample
    }
    val notice = when {
        cloud && input -> R.string.audio_cloud_input_notice
        cloud -> R.string.audio_cloud_output_notice
        !input -> null
        source == AudioSource.OFFLINE -> R.string.audio_test_local
        else -> R.string.audio_system_notice
    }
    SettingsRow(
        label = stringResource(label), chevron = false,
        sub = notice?.let { stringResource(it) },
        value = trial.result?.takeIf { it.first == input }?.second,
        onTap = when {
            running -> trial::stop
            blocked || trial.active != null -> null
            else -> ({
                if (input && ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    context.getSharedPreferences("voice_permission", Context.MODE_PRIVATE).edit()
                        .putBoolean("requested", true).apply()
                    permission.launch(Manifest.permission.RECORD_AUDIO)
                } else trial.start(input)
            })
        },
    )
}
