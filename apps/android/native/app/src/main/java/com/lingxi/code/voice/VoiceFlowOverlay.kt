package com.lingxi.code.voice

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.flow.SharedFlow
import kotlin.math.sqrt

/** Only the active conversation can finish/cancel its own microphone. */
data class DictationSession(
    val state: VoiceCaptureUiState,
    val levels: SharedFlow<Float>,
    val cancel: () -> Unit,
    val finish: () -> Unit,
)

/** Match the desktop waveform and orb's noise floor and speech compression. */
internal fun visibleInputLevel(rms: Float): Float =
    if (!rms.isFinite() || rms <= 0.004f) 0f else sqrt((rms - 0.004f) / 0.12f).coerceAtMost(1f)

@Composable
internal fun DictationWaveform(levels: SharedFlow<Float>, modifier: Modifier = Modifier) {
    val palette = LingXiTheme.palette
    val label = stringResource(R.string.desktop_chat_microphone_amplitude)
    val samples = remember(levels) { FloatArray(160) }
    var cursor by remember(levels) { mutableIntStateOf(0) }
    LaunchedEffect(levels) {
        levels.collect { level ->
            samples[cursor] = visibleInputLevel(level)
            cursor = (cursor + 1) % samples.size
        }
    }
    Canvas(modifier.height(36.dp).semantics { contentDescription = label }) {
        val spacing = 7.dp.toPx()
        val stroke = 2.5.dp.toPx()
        val count = (size.width / spacing).toInt().coerceIn(1, samples.size)
        val start = (size.width - (count - 1) * spacing) / 2f
        val offset = cursor + samples.size - count
        repeat(count) { index ->
            val level = samples[(offset + index) % samples.size]
            val halfHeight = (stroke + level * (size.height - 8.dp.toPx()).coerceAtLeast(0f)) / 2f
            val x = start + index * spacing
            drawLine(
                color = if (level > 0.02f) palette.text3.copy(alpha = 0.82f) else palette.text4.copy(alpha = 0.48f),
                start = Offset(x, center.y - halfHeight),
                end = Offset(x, center.y + halfHeight),
                strokeWidth = stroke,
                cap = StrokeCap.Round,
            )
        }
    }
}

/** Keep the same gesture node mounted when the mic turns into Stop, even during a hold. */
@Composable
internal fun RowScope.ComposerDictation(
    session: DictationSession?,
    enabled: Boolean,
    onTap: () -> Unit,
    onHold: () -> Unit,
    onRelease: () -> Unit,
) {
    val t = LingXiTheme.palette
    val stopping = session?.state?.phase == VoiceCapturePhase.Stopping
    val available = if (session != null) !stopping else enabled
    var pressed by remember { mutableStateOf(false) }
    if (session != null) {
        BackHandler(onBack = session.cancel)
        IconButton(onClick = session.cancel, modifier = Modifier.size(48.dp)) {
            Box(Modifier.size(40.dp).background(t.surfaceHover, CircleShape), contentAlignment = Alignment.Center) {
                LXIcon(LXIconName.X, size = 17.dp, color = t.text, stroke = 1.8f,
                    contentDescription = stringResource(R.string.desktop_chat_cancel_dictation))
            }
        }
        val center = Modifier.weight(1f).padding(horizontal = 8.dp)
        if (stopping) {
            Text(
                stringResource(R.string.voice_status_recognizing),
                modifier = center.semantics { liveRegion = LiveRegionMode.Polite },
                color = t.text2, style = MaterialTheme.typography.bodyMedium,
                textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
        } else DictationWaveform(session.levels, center)
    }

    val label = stringResource(if (session == null) R.string.composer_record else R.string.desktop_chat_stop_dictation)
    val action = stringResource(if (session == null) R.string.composer_start_recording else R.string.desktop_chat_stop_dictation)
    val activate = { if (available) (session?.finish ?: onTap)() }
    Box(
        Modifier.size(48.dp)
            .voiceHold(
                onTap = activate,
                onStart = { if (enabled && session == null) onHold() },
                onRelease = { if (!stopping) onRelease() },
                onPressed = { pressed = it },
            )
            .semantics {
                role = Role.Button
                contentDescription = label
                if (!available) disabled()
                onClick(label = action) { activate(); available }
            },
        contentAlignment = Alignment.Center,
    ) {
        val background = when {
            pressed && available -> t.surfaceActive
            session != null -> t.surfaceHover
            else -> androidx.compose.ui.graphics.Color.Transparent
        }
        Box(Modifier.size(40.dp).background(background, CircleShape), contentAlignment = Alignment.Center) {
            if (session != null) {
                Box(Modifier.size(14.dp).background(if (stopping) t.text4 else t.text, RoundedCornerShape(2.dp)))
            } else {
                LXIcon(LXIconName.Mic, size = 18.dp, color = if (available) t.text2 else t.text4, stroke = 1.8f)
            }
        }
    }
}
