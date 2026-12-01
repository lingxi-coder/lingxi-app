package com.lingxi.code.teams

import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.net.Uri
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.conversation.MediaPlaybackFocus
import com.lingxi.code.conversation.WorkspaceMediaView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Base64
import kotlin.math.roundToInt

private val shape = RoundedCornerShape(10.dp)
private val waveformPlaceholder = List(48) { 0 }
private val frameDecoders = Semaphore(2)

internal fun teamMediaRatio(presentation: TeamAttachmentPresentation?, video: Boolean): Float {
    val width = presentation?.width
    val height = presentation?.height
    return if (width != null && height != null) (width.toFloat() / height).coerceIn(0.75f, 2.4f)
        else if (video) 16f / 9f else 4f / 3f
}

internal fun Modifier.teamMediaFrame(ratio: Float): Modifier = width(minOf(320, (240 * ratio).roundToInt()).dp)
    .aspectRatio(ratio).clip(shape)

internal fun teamVideoPoster(file: File): String? {
    val bitmap = videoFrame(file.absolutePath, remote = false) ?: return null
    try {
        val output = ByteArrayOutputStream()
        for (quality in listOf(78, 55, 35)) {
            output.reset()
            if (bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output) && output.size() <= 24 * 1024) {
                return Base64.getEncoder().encodeToString(output.toByteArray())
            }
        }
    } finally { bitmap.recycle() }
    return null
}

private fun videoFrame(source: String, remote: Boolean): Bitmap? = runCatching {
    MediaMetadataRetriever().use { retriever ->
        if (remote) retriever.setDataSource(source, emptyMap()) else retriever.setDataSource(source)
        val width = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 320
        val height = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 180
        val scale = minOf(1f, 320f / maxOf(width, height, 1))
        retriever.getScaledFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
            (width * scale).roundToInt().coerceAtLeast(1), (height * scale).roundToInt().coerceAtLeast(1))
    }
}.getOrNull()

internal suspend fun teamPosterFrame(media: TeamAttachmentMedia): Bitmap? {
    withContext(Dispatchers.Default) { decodeTeamPoster(media.poster) }?.let { return it }
    return frameDecoders.withPermit { withContext(Dispatchers.IO) { videoFrame(media.url, remote = true) } }
}

private fun decodeTeamPoster(poster: String?): Bitmap? = poster?.let {
    runCatching { TeamPictures.small(Base64.getDecoder().decode(it), 320) }.getOrNull()
}

@Composable
internal fun TeamDraftMedia(file: TeamDraftFile, bytes: ByteArray) {
    val video = file.mime == "video/mp4"
    val voice = file.mime == "audio/wav"
    if (!video && !voice) {
        val picture by produceState<Bitmap?>(null, file.uploadId) {
            value = withContext(Dispatchers.Default) { TeamPictures.small(bytes, 320) }
        }
        Box(Modifier.teamMediaFrame(teamMediaRatio(null, false)).background(MaterialTheme.colorScheme.surfaceVariant),
            contentAlignment = Alignment.Center) {
            picture?.let { Image(it.asImageBitmap(), file.name, Modifier.fillMaxSize(), contentScale = ContentScale.Fit) }
                ?: CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        }
        return
    }
    val context = LocalContext.current
    val poster by produceState<Bitmap?>(null, file.uploadId) {
        if (video) value = withContext(Dispatchers.Default) { decodeTeamPoster(file.poster) }
    }
    val info by produceState<TeamAttachmentPresentation?>(null, file.uploadId) {
        if (voice) value = withContext(Dispatchers.Default) { TeamAttachmentPresentation.voice(bytes) }
    }
    val target = remember(file.uploadId) { teamPlaybackFile(context, video) }
    DisposableEffect(target) { onDispose { target.delete() } }
    TeamPlaybackCard(file.name, video, info, poster, load = {
        try {
            withContext(Dispatchers.IO) { if (!target.exists()) target.writeBytes(bytes) }
            Uri.fromFile(target)
        } catch (error: CancellationException) {
            target.delete()
            throw error
        }
    })
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun TeamPlaybackCard(
    name: String,
    video: Boolean,
    presentation: TeamAttachmentPresentation?,
    poster: Bitmap?,
    load: suspend (Boolean) -> Uri,
    onLongClick: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val focus = remember { Any() }
    var source by remember { mutableStateOf<Uri?>(null) }
    var expanded by remember { mutableStateOf(false) }
    var requests by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var playing by remember { mutableStateOf(false) }
    var length by remember { mutableLongStateOf(0L) }
    var position by remember { mutableLongStateOf(0L) }
    val player = remember(source) {
        source?.let { uri ->
            MediaPlaybackFocus.player(context, voice = !video).apply { setMediaItem(MediaItem.fromUri(uri)) }
        }
    }

    fun play() {
        if (!video && player?.playWhenReady == true) { player.pause(); return }
        MediaPlaybackFocus.claim(focus)
        requests++
        busy = true
    }

    LaunchedEffect(requests) {
        if (requests == 0) return@LaunchedEffect
        try {
            val next = load(error != null)
            if (!MediaPlaybackFocus.owns(focus)) return@LaunchedEffect
            error = null
            if (video) expanded = true
            if (source == next && player != null) {
                if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
                if (player.playbackState == Player.STATE_IDLE) player.prepare()
                MediaPlaybackFocus.claim(focus, player)
                player.play()
            } else {
                source = next
            }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (failure: Exception) {
            error = (failure as? TeamMessageFailure)?.code ?: "ATTACHMENT_UNREADABLE"
            MediaPlaybackFocus.release(focus)
        } finally { busy = false }
    }

    DisposableEffect(player, lifecycle) {
        if (player == null) return@DisposableEffect onDispose {}
        val listener = object : Player.Listener {
            override fun onPlayerError(failure: PlaybackException) {
                error = "PLAYBACK_FAILED"
                expanded = false
                MediaPlaybackFocus.release(focus)
            }
            override fun onEvents(player: Player, events: Player.Events) {
                playing = player.playWhenReady && player.playbackState != Player.STATE_ENDED
                if (player.duration > 0) length = player.duration
                if (player.playbackState == Player.STATE_ENDED) position = 0
            }
        }
        val focusListener = MediaPlaybackFocus.listen(focus, player)
        player.addListener(listener)
        player.addListener(focusListener)
        player.prepare()
        if (position > 0) player.seekTo(position)
        if (MediaPlaybackFocus.owns(focus)) {
            MediaPlaybackFocus.claim(focus, player)
            player.play()
        }
        onDispose {
            player.removeListener(listener)
            player.removeListener(focusListener)
            MediaPlaybackFocus.detach(focus, player)
            player.release()
        }
    }
    DisposableEffect(focus, lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) MediaPlaybackFocus.release(focus) }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); MediaPlaybackFocus.release(focus) }
    }
    LaunchedEffect(player, playing) {
        if (player == null || !playing) return@LaunchedEffect
        while (player.playWhenReady && player.playbackState != Player.STATE_ENDED) {
            if (player.isPlaying) position = player.currentPosition
            delay(120)
        }
    }

    val duration = length.takeIf { it > 0 } ?: presentation?.durationMs?.toLong() ?: 0L
    val errorLabel = error?.let { stringResource(if (it == "PLAYBACK_FAILED") R.string.teams_media_play_failed else teamsErrorRes(it)) }
    val ratio = teamMediaRatio(presentation, video)
    val playLabel = stringResource(if (error != null) R.string.common_retry else if (playing) R.string.teams_media_pause else R.string.teams_media_play)
    if (video) {
        Box(Modifier.teamMediaFrame(ratio).background(Color(0xff22252a)).combinedClickable(
            enabled = !busy, onClickLabel = playLabel, onClick = ::play, onLongClick = onLongClick,
        ).semantics { contentDescription = name }, contentAlignment = Alignment.Center) {
            poster?.let { Image(it.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit) }
            Box(Modifier.size(48.dp).background(Color.Black.copy(alpha = .68f), CircleShape), contentAlignment = Alignment.Center) {
                if (busy) CircularProgressIndicator(Modifier.size(18.dp), color = Color.White, strokeWidth = 2.dp)
                else LXIcon(LXIconName.Play, color = Color.White)
            }
            if (duration > 0) Text(mediaTime(duration), Modifier.align(Alignment.TopStart).padding(8.dp)
                .background(Color.Black.copy(alpha = .72f), shape).padding(horizontal = 6.dp, vertical = 3.dp),
                color = Color.White, style = MaterialTheme.typography.labelSmall)
            errorLabel?.let { CardProblem(it, Modifier.align(Alignment.BottomCenter)) }
        }
        if (expanded && player != null) {
            TeamVideoDialog(player, ratio) {
                player.pause()
                expanded = false
                MediaPlaybackFocus.release(focus)
            }
        }
    } else {
        val samples = presentation?.waveform ?: waveformPlaceholder
        Box(Modifier.width(264.dp).clip(shape).background(MaterialTheme.colorScheme.surfaceVariant)) {
            Row(Modifier.fillMaxWidth().heightIn(min = 58.dp).padding(start = 4.dp, end = 10.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                IconButton(onClick = ::play, enabled = !busy) {
                    if (busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    else LXIcon(if (playing) LXIconName.Pause else LXIconName.Play,
                        color = MaterialTheme.colorScheme.primary, contentDescription = "$playLabel · $name")
                }
                Column(Modifier.weight(1f)) {
                    Box(Modifier.fillMaxWidth().height(27.dp), contentAlignment = Alignment.Center) {
                        val active = MaterialTheme.colorScheme.primary
                        val inactive = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = .55f)
                        Canvas(Modifier.fillMaxSize()) {
                            val bar = size.width / samples.size
                            val progress = if (duration > 0) position.toFloat() / duration else 0f
                            samples.forEachIndexed { index, amplitude ->
                                val x = bar * (index + .5f)
                                val radius = (1 + 10 * amplitude.coerceIn(0, 31) / 31f).dp.toPx()
                                drawLine(if ((index + 1f) / samples.size <= progress) active else inactive,
                                    Offset(x, center.y - radius), Offset(x, center.y + radius),
                                    strokeWidth = minOf(2.dp.toPx(), bar * .58f), cap = StrokeCap.Round)
                            }
                        }
                        val scrubberLabel = stringResource(R.string.teams_media_progress)
                        Slider(position.coerceIn(0, duration).toFloat(), onValueChange = {
                            position = it.toLong(); player?.seekTo(position)
                        }, valueRange = 0f..duration.coerceAtLeast(1).toFloat(), enabled = duration > 0,
                            modifier = Modifier.fillMaxWidth().graphicsLayer(alpha = 0f)
                                .semantics { contentDescription = "$scrubberLabel · $name" })
                    }
                    Text(mediaTime(position.takeIf { it > 0 } ?: duration), style = MaterialTheme.typography.labelSmall)
                }
            }
            errorLabel?.let { CardProblem(it, Modifier.align(Alignment.BottomCenter)) }
        }
    }
}

@Composable
private fun TeamVideoDialog(player: ExoPlayer, ratio: Float, close: () -> Unit) {
    var fullscreen by remember { mutableStateOf(false) }
    Dialog(
        onDismissRequest = { if (fullscreen) fullscreen = false else close() },
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        if (fullscreen && window != null) {
            DisposableEffect(window) {
                val insets = WindowCompat.getInsetsController(window, window.decorView)
                val behavior = insets.systemBarsBehavior
                val systemBars = WindowInsetsCompat.Type.systemBars()
                insets.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                insets.hide(systemBars)
                onDispose {
                    insets.systemBarsBehavior = behavior
                    insets.show(systemBars)
                }
            }
        }
        Surface(
            modifier = if (fullscreen) Modifier.fillMaxSize() else Modifier.fillMaxWidth(),
            color = if (fullscreen) Color.Black else MaterialTheme.colorScheme.surface,
        ) {
            Column {
                WorkspaceMediaView(
                    player,
                    modifier = if (fullscreen) Modifier.weight(1f) else Modifier.aspectRatio(ratio),
                    fullscreen = fullscreen,
                    onFullscreenChange = { fullscreen = it },
                )
                if (!fullscreen) TextButton(onClick = close) { Text(stringResource(R.string.common_close)) }
            }
        }
    }
}

@Composable
private fun CardProblem(problem: String, modifier: Modifier) {
    Text(problem, modifier.padding(4.dp).clip(shape).background(MaterialTheme.colorScheme.inverseSurface)
        .padding(horizontal = 6.dp, vertical = 3.dp), maxLines = 1, overflow = TextOverflow.Ellipsis,
        color = MaterialTheme.colorScheme.inverseOnSurface, style = MaterialTheme.typography.labelSmall)
}

private fun mediaTime(ms: Long): String {
    val seconds = ms / 1000
    return "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"
}
