package com.lingxi.code.teams

import com.lingxi.code.voice.audio.AudioInteraction
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.SystemClock
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.camera.core.CameraSelector
import androidx.camera.core.DynamicRange
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.FileOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.transformer.Composition
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.Transformer
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.conversation.WorkspaceMediaView
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.voice.audio.AudioOwnerKey
import com.lingxi.code.voice.audio.pcm16ToWav
import com.lingxi.code.voice.audio.pcm16InputLevel
import com.lingxi.code.voice.DictationWaveform
import com.lingxi.code.voice.voiceLevelStream
import kotlinx.coroutines.*
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import androidx.compose.ui.unit.dp

private const val VoiceRate = 16_000
private const val VoiceSeconds = 60


@Composable
internal fun TeamVoiceMessageButton(
    enabled: Boolean,
    limitSeconds: Int = VoiceSeconds,
    onBusy: (Boolean) -> Unit,
    onFile: (TeamChosenFile) -> Unit,
) {
    require(limitSeconds in 1..VoiceSeconds)
    val byteLimit = VoiceRate * 2 * limitSeconds
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current
    val receive by rememberUpdatedState(onFile)
    val busy by rememberUpdatedState(onBusy)
    var recording by remember { mutableStateOf<Job?>(null) }
    var finish by remember { mutableStateOf<CompletableDeferred<Unit>?>(null) }
    var beginning by remember { mutableLongStateOf(0) }
    var seconds by remember { mutableIntStateOf(0) }
    val levels = remember { voiceLevelStream() }
    var problem by remember { mutableStateOf<Int?>(null) }
    val stopAndDiscard: () -> Unit = { recording?.cancel(); Unit }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) stopAndDiscard() }
        lifecycle.lifecycle.addObserver(observer)
        onDispose { lifecycle.lifecycle.removeObserver(observer); stopAndDiscard(); busy(false) }
    }

    fun start() {
        if (recording != null) return
        problem = null; seconds = 0
        val done = CompletableDeferred<Unit>()
        finish = done
        busy(true)
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val claim = AudioInteraction.shared.acquire()
            try {
                if (claim == null) { problem = R.string.voice_session_busy_retry; return@launch }
                val port = AndroidAudioServiceProvider.openMediaAudioPort(context, AudioOwnerKey.ui("teams-voice-${UUID.randomUUID()}"),
                    capture = true, playback = false, sampleRateHz = VoiceRate)
                val pcm = ByteArrayOutputStream()
                try {
                    beginning = SystemClock.elapsedRealtime()
                    coroutineScope {
                        val capture = launch {
                            while (pcm.size() < byteLimit) {
                                val frame = port.nextInput() ?: break
                                levels.tryEmit(pcm16InputLevel(frame.pcm16le))
                                val remaining = byteLimit - pcm.size()
                                pcm.write(frame.pcm16le, 0, minOf(remaining, frame.pcm16le.size))
                            }
                            done.complete(Unit)
                        }
                        val timer = launch {
                            while (isActive) {
                                seconds = ((SystemClock.elapsedRealtime() - beginning) / 1000).toInt().coerceIn(0, limitSeconds)
                                delay(150)
                            }
                        }
                        try { withTimeoutOrNull(limitSeconds * 1000L) { done.await() } }
                        finally { capture.cancelAndJoin(); timer.cancel() }
                    }
                } finally { withContext(NonCancellable) { port.stop() } }
                ensureActive()
                if (pcm.size() > 0) receive(TeamChosenFile(
                    "${context.getString(R.string.teams_media_voice)} ${UUID.randomUUID().toString().take(8)}.wav",
                    "audio/wav", pcm16ToWav(pcm.toByteArray(), VoiceRate), voiceMessage = true))
                else problem = R.string.teams_media_record_failed
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { problem = R.string.teams_media_record_failed }
            finally { claim?.release(); beginning = 0; recording = null; finish = null; busy(false) }
        }
        recording = job
        job.start()
    }

    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && enabled) start() else if (!granted) problem = R.string.teams_media_mic_denied
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (recording != null) {
            IconButton(onClick = stopAndDiscard) { LXIcon(LXIconName.X, contentDescription = stringResource(R.string.common_cancel)) }
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                DictationWaveform(levels, Modifier.width(56.dp).height(24.dp))
                Text("%d:%02d".format(seconds / 60, seconds % 60), style = MaterialTheme.typography.labelSmall)
            }
        }
        val live = beginning != 0L && finish?.isCompleted == false
        IconButton(enabled = live || (enabled && recording == null), onClick = {
            if (live) finish?.complete(Unit)
            else if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) start()
            else permission.launch(Manifest.permission.RECORD_AUDIO)
        }) {
            if (live) {
                val label = stringResource(R.string.teams_media_stop)
                Box(Modifier.size(13.dp).clip(RoundedCornerShape(2.dp)).background(MaterialTheme.colorScheme.primary)
                    .semantics { contentDescription = label })
            } else LXIcon(LXIconName.Mic, contentDescription = stringResource(R.string.teams_media_record), size = 18.dp)
        }
        problem?.let { Text(stringResource(it), Modifier.widthIn(max = 150.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error) }
    }
}

@OptIn(UnstableApi::class)
internal suspend fun normalizeTeamVideo(context: Context, name: String, source: File): TeamChosenFile = withContext(Dispatchers.IO) {
    val outputName = name.substringBeforeLast('.') + ".mp4"
    val destination = File(context.cacheDir, "team-video-${UUID.randomUUID()}.mp4")
    try {
        val size = source.length()
        if (size > TeamAttachments.FILE_BYTES) {
            return@withContext TeamChosenFile(outputName, "video/mp4", ByteArray(0), "ATTACHMENT_TOO_LARGE", size)
        }
        if (name.endsWith(".mp4", ignoreCase = true) && compatibleVideo(source)) {
            return@withContext TeamChosenFile(outputName, "video/mp4", source.readBytes())
        }
        withContext(Dispatchers.Main) {
            var transformer: Transformer? = null
            try {
                suspendCancellableCoroutine<Unit> { continuation ->
                    val export = Transformer.Builder(context)
                        .setVideoMimeType(MimeTypes.VIDEO_H264).setAudioMimeType(MimeTypes.AUDIO_AAC)
                        .addListener(object : Transformer.Listener {
                            override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                                if (continuation.isActive) continuation.resume(Unit)
                            }
                            override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                                if (continuation.isActive) continuation.resumeWithException(exportException)
                            }
                        }).build()
                    transformer = export
                    export.start(MediaItem.fromUri(Uri.fromFile(source)), destination.path)
                }
            } finally {
                if (!isActive) transformer?.cancel()
            }
        }
        val outputSize = destination.length()
        if (outputSize > TeamAttachments.FILE_BYTES) TeamChosenFile(outputName, "video/mp4", ByteArray(0), "ATTACHMENT_TOO_LARGE", outputSize)
        else if (!compatibleVideo(destination)) TeamChosenFile(outputName, "video/mp4", ByteArray(0), "ATTACHMENT_TYPE")
        else TeamChosenFile(outputName, "video/mp4", destination.readBytes())
    } catch (cancelled: CancellationException) { throw cancelled }
    catch (_: Exception) { TeamChosenFile(outputName, "video/mp4", ByteArray(0), "ATTACHMENT_TYPE") }
    finally { destination.delete() }
}

private fun compatibleVideo(file: File): Boolean {
    val extractor = MediaExtractor()
    return try {
        extractor.setDataSource(file.path)
        val types = (0 until extractor.trackCount).mapNotNull { extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME) }
        types.any { it == MimeTypes.VIDEO_H264 } &&
            types.all { (!it.startsWith("video/") || it == MimeTypes.VIDEO_H264) && (!it.startsWith("audio/") || it == MimeTypes.AUDIO_AAC) }
    } catch (_: Exception) { false }
    finally { extractor.release() }
}

@Composable
internal fun TeamVideoCamera(onDismiss: () -> Unit, onFile: (TeamChosenFile) -> Unit) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val dismiss by rememberUpdatedState(onDismiss)
    val receive by rememberUpdatedState(onFile)
    val previewView = remember(context) { PreviewView(context) }
    val preview = remember { Preview.Builder().build().also { it.setSurfaceProvider(previewView.surfaceProvider) } }
    val capture = remember {
        val quality = QualitySelector.from(Quality.SD, FallbackStrategy.lowerQualityOrHigherThan(Quality.SD))
        VideoCapture.Builder(Recorder.Builder().setQualitySelector(quality).build())
            .setDynamicRange(DynamicRange.SDR).build()
    }
    val executor = remember(context) { ContextCompat.getMainExecutor(context) }
    var bound by remember { mutableStateOf(false) }
    var active by remember { mutableStateOf<Recording?>(null) }
    var started by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf(false) }
    var current by remember { mutableStateOf<File?>(null) }
    var live by remember { mutableStateOf(true) }

    DisposableEffect(owner) {
        val future = ProcessCameraProvider.getInstance(context)
        var provider: ProcessCameraProvider? = null
        future.addListener({
            if (live) {
                try {
                    val cameraProvider = future.get()
                    provider = cameraProvider
                    val back = CameraSelector.DEFAULT_BACK_CAMERA
                    val selector = if (cameraProvider.hasCamera(back)) back else CameraSelector.DEFAULT_FRONT_CAMERA
                    cameraProvider.bindToLifecycle(owner, selector, preview, capture)
                    bound = true
                } catch (_: Exception) { problem = true }
            }
        }, executor)
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) { live = false; dismiss() } }
        owner.lifecycle.addObserver(observer)
        onDispose {
            live = false; active?.close(); provider?.unbind(preview, capture); current?.delete()
            owner.lifecycle.removeObserver(observer)
        }
    }

    fun start() {
        val output = File(context.cacheDir, "team-capture-${UUID.randomUUID()}.mp4")
        current = output
        val options = FileOutputOptions.Builder(output).setDurationLimitMillis(15_000).setFileSizeLimit(TeamAttachments.FILE_BYTES.toLong()).build()
        try {
            var pending = capture.output.prepareRecording(context, options)
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) pending = pending.withAudioEnabled()
            active = pending.start(executor) onEvent@ { event ->
                when (event) {
                    is VideoRecordEvent.Start -> started = true
                    is VideoRecordEvent.Finalize -> {
                        active = null; started = false
                        current = null
                        if (!live) { output.delete(); return@onEvent }
                        if (event.hasError() && event.error !in setOf(VideoRecordEvent.Finalize.ERROR_FILE_SIZE_LIMIT_REACHED, VideoRecordEvent.Finalize.ERROR_DURATION_LIMIT_REACHED)) {
                            output.delete(); problem = true; return@onEvent
                        }
                        bound = false
                        scope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                            try {
                                val name = "${context.getString(R.string.teams_media_shoot)} ${UUID.randomUUID().toString().take(8)}.mp4"
                                val chosen = normalizeTeamVideo(context, name, output)
                                if (live) { receive(chosen); dismiss() }
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (_: Exception) {
                                if (live) { problem = true; bound = true }
                            } finally {
                                withContext(Dispatchers.IO + NonCancellable) { output.delete() }
                            }
                        }
                    }
                }
            }
        } catch (_: Exception) { current = null; output.delete(); problem = true }
    }

    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface {
            Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                AndroidView(factory = { previewView }, modifier = Modifier.weight(1f).fillMaxWidth())
                if (problem) Text(stringResource(R.string.teams_media_record_failed), color = MaterialTheme.colorScheme.error)
                Row(Modifier.padding(8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = onDismiss) { Text(stringResource(R.string.common_cancel)) }
                    Button(enabled = bound && (active == null || started), onClick = {
                        if (started) { started = false; active?.stop() } else start()
                    }) { Text(stringResource(if (active != null) R.string.teams_media_stop else R.string.teams_media_shoot)) }
                }
            }
        }
    }
}

internal fun teamPlaybackFile(context: Context, video: Boolean) =
    File(context.cacheDir, "team-playback-${UUID.randomUUID()}" + if (video) ".mp4" else ".wav")

@Composable
internal fun TeamDraftVoicePlayback(bytes: ByteArray) {
    val context = LocalContext.current
    var file by remember(bytes) { mutableStateOf<File?>(null) }
    var error by remember(bytes) { mutableStateOf(false) }
    LaunchedEffect(bytes) {
        val target = teamPlaybackFile(context, video = false)
        try {
            withContext(Dispatchers.IO) { target.writeBytes(bytes) }
            file = target
            awaitCancellation()
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { error = true }
        finally { withContext(Dispatchers.IO + NonCancellable) { target.delete() } }
    }
    val target = file
    if (target != null) TeamMediaPlayback(target, video = false)
    else if (!error) LinearProgressIndicator(Modifier.widthIn(max = 240.dp).fillMaxWidth())
    if (error) Text(stringResource(R.string.teams_media_play_failed), color = MaterialTheme.colorScheme.error)
}

@Composable
internal fun TeamMediaPlayback(file: File, video: Boolean, authorizeReplay: (suspend () -> Boolean)? = null) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val player = remember(file) {
        ExoPlayer.Builder(context).build().apply { setMediaItem(MediaItem.fromUri(Uri.fromFile(file))) }
    }
    var error by remember(player) { mutableStateOf(false) }
    var expanded by remember(player) { mutableStateOf(false) }
    var playing by remember(player) { mutableStateOf(false) }
    var elapsed by remember(player) { mutableLongStateOf(0L) }
    var length by remember(player) { mutableLongStateOf(0L) }
    var checking by remember(player) { mutableStateOf(false) }
    val replayScope = rememberCoroutineScope()
    var playbackClaim by remember(player) { mutableStateOf<AudioInteraction.Claim?>(null) }
    fun releasePlayback() {
        playbackClaim?.release()
        playbackClaim = null
    }
    fun play() {
        if (!video && playbackClaim == null) {
            playbackClaim = AudioInteraction.shared.acquire()
            if (playbackClaim == null) { error = true; return }
        }
        error = false
        player.play()
    }
    var firstPlay by remember(file) { mutableStateOf(authorizeReplay != null) }
    DisposableEffect(player, owner) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) player.pause() }
        owner.lifecycle.addObserver(observer)
        val listener = object : Player.Listener {
            override fun onPlayerError(failure: androidx.media3.common.PlaybackException) { releasePlayback(); error = true }
            override fun onEvents(player: Player, events: Player.Events) {
                if (!video) {
                    if (!player.playWhenReady || player.playbackState == Player.STATE_ENDED) releasePlayback()
                    playing = player.isPlaying
                    elapsed = player.currentPosition
                    length = player.duration.coerceAtLeast(0L)
                }
            }
        }
        player.addListener(listener)
        player.prepare()
        // The first tap has just fetched and verified the complete file. Never autoplay a cached remount.
        if (firstPlay) {
            firstPlay = false
            if (owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) play()
        }
        onDispose {
            owner.lifecycle.removeObserver(observer)
            player.removeListener(listener)
            player.release()
            releasePlayback()
        }
    }
    if (video) {
        if (!expanded) WorkspaceMediaView(player,
            Modifier.widthIn(max = 320.dp).fillMaxWidth().aspectRatio(16f / 9f).heightIn(max = 180.dp).clip(MaterialTheme.shapes.medium))
        TextButton(onClick = { player.pause(); expanded = true }) { Text(stringResource(R.string.common_open)) }
        if (expanded) Dialog(onDismissRequest = { player.pause(); expanded = false },
            properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Surface {
                Column(Modifier.fillMaxWidth()) {
                    WorkspaceMediaView(player, Modifier.fillMaxWidth().aspectRatio(16f / 9f))
                    TextButton(onClick = { player.pause(); expanded = false }) { Text(stringResource(R.string.common_close)) }
                }
            }
        }
    } else {
        LaunchedEffect(player, playing) {
            if (!playing) return@LaunchedEffect
            while (isActive && player.isPlaying) {
                elapsed = player.currentPosition
                delay(150)
            }
        }
        Row(Modifier.widthIn(max = 240.dp).fillMaxWidth().clip(MaterialTheme.shapes.small)
            .background(MaterialTheme.colorScheme.surfaceVariant), verticalAlignment = Alignment.CenterVertically) {
            IconButton(enabled = !checking, onClick = {
                if (player.playWhenReady && player.playbackState != Player.STATE_ENDED) player.pause()
                else if (!checking) {
                    checking = true
                    replayScope.launch {
                        try {
                            if (authorizeReplay != null && !authorizeReplay()) return@launch
                            if (!isActive || !owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return@launch
                            if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
                            play()
                        } finally { checking = false }
                    }
                }
            }) { LXIcon(if (playing) LXIconName.Pause else LXIconName.Play,
                contentDescription = stringResource(if (playing) R.string.teams_media_pause else R.string.teams_media_play)) }
            Slider(value = elapsed.coerceIn(0L, length).toFloat(), onValueChange = { player.seekTo(it.toLong()); elapsed = it.toLong() },
                valueRange = 0f..length.coerceAtLeast(1L).toFloat(), modifier = Modifier.weight(1f).padding(end = 8.dp))
        }
    }
    if (error) Text(stringResource(R.string.teams_media_play_failed), color = MaterialTheme.colorScheme.error)
}
