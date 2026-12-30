package com.lingxi.code.voice

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.material3.MaterialTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.draw.alpha
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.animation.core.withInfiniteAnimationFrameNanos
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.oklch
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin
import androidx.compose.material3.IconButton
import androidx.compose.material3.TextButton
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.rememberReduceMotion
import kotlinx.coroutines.flow.SharedFlow

/** Delivers chat-turn cancellation once for each visible Flow session. */
internal class FlowCloseCancellation {
    private var wasVisible = false
    private var cancellationDelivered = false

    fun onVisibilityChanged(visible: Boolean, onCancel: () -> Unit) {
        if (visible) {
            wasVisible = true
            cancellationDelivered = false
        } else if (wasVisible) {
            wasVisible = false
            cancelOnce(onCancel)
        }
    }

    fun cancelOnce(onCancel: () -> Unit) {
        if (cancellationDelivered) return
        cancellationDelivered = true
        onCancel()
    }
}

// Onboarding uses the full star field. The inline Flow control uses the smaller
// desktop simulation and responds only to its own microphone's level.
private class OrbParticle(var a: Float, val rad: Float, val sp: Float, val sz: Float, val tw: Float)
private class OrbStar(val x: Float, val y: Float, val z: Float, val tw: Float)

/** Deterministic RNG so the particle/star field is stable across launches. */
private class Lcg(var s: Long = 0x9E3779B97F4A7C15uL.toLong()) {
    fun next(): Float {
        s = s * 6364136223846793005L + 1442695040888963407L
        return ((s ushr 11).toDouble() / (1L shl 53).toDouble()).toFloat()
    }
}

/** Mutable per-frame simulation state (advanced in the frame loop, read in draw). */
private class OrbSim(private val compact: Boolean) {
    private var heard = 0f
    private var level = 0f

    fun hear(rms: Float) {
        heard = maxOf(heard, visibleInputLevel(rms))
    }

    var tm = 0f
    var amp = 0.12f
    var hueShift = 0f
    var baseScale = 1f
    var breath = 0f
    var scale = 1f
    val parts: List<OrbParticle>
    val stars: List<OrbStar>

    init {
        val r = Lcg()
        val tau = (PI * 2).toFloat()
        parts = List(if (compact) 44 else 76) {
            OrbParticle(
                a = r.next() * tau,
                rad = if (compact) 0.75f + r.next() * 0.85f else 0.55f + r.next() * 1.5f,
                sp = (0.1f + r.next() * 0.5f) * (if (r.next() < 0.5f) 1f else -1f),
                sz = 0.6f + r.next() * 1.8f,
                tw = r.next() * tau,
            )
        }
        stars = List(if (compact) 0 else 90) { OrbStar(r.next(), r.next(), 0.25f + r.next() * 0.75f, r.next() * tau) }
    }

    fun advance(dt: Float, phase: OrbPhase) {
        tm += dt
        val baseTarget: Float; val breathDepth: Float; val breathSpeed: Float; val wobTarget: Float
        when (phase) {
            OrbPhase.Starting -> { baseTarget = 1f; breathDepth = 0.03f; breathSpeed = 0.9f; wobTarget = 0.10f }
            OrbPhase.Idle -> { baseTarget = if (compact) 0.92f else 1f; breathDepth = 0.015f; breathSpeed = 0.6f; wobTarget = 0.05f }
            OrbPhase.Listening -> { baseTarget = 1.05f; breathDepth = 0.04f; breathSpeed = 1.5f; wobTarget = 0.16f }
            OrbPhase.Thinking -> { baseTarget = 1.02f; breathDepth = 0.03f; breathSpeed = 1.2f; wobTarget = 0.13f }
            OrbPhase.Speaking -> { baseTarget = 1.16f; breathDepth = 0.035f; breathSpeed = 1.8f; wobTarget = 0.24f }
        }
        hueShift = if (phase == OrbPhase.Thinking) sin(tm * 1.4f) * 34f else 0f
        level += (heard - level) * min(1f, dt * 14f)
        heard *= kotlin.math.exp(-dt * 7f)
        val voice = if (phase == OrbPhase.Listening) level else 0f
        baseScale += (baseTarget - baseScale) * min(1f, dt * 4f)
        breath += dt * breathSpeed
        scale = baseScale + sin(breath) * breathDepth + voice * 0.12f
        amp += (wobTarget + voice * 0.3f - amp) * min(1f, dt * 4f)
        val spd = when (phase) {
            OrbPhase.Idle -> if (compact) 0.12f else 0.4f
            OrbPhase.Thinking -> 2.2f
            OrbPhase.Speaking -> 1.2f
            else -> 1f
        }
        for (p in parts) p.a += p.sp * dt * spd
    }

    private fun blob(cx: Float, cy: Float, base: Float, wob: Float, seed: Float, harm: Float): Path {
        val tau = (PI * 2).toFloat()
        val steps = if (compact) 96 else 132
        val p = Path()
        for (i in 0..steps) {
            val a = i.toFloat() / steps * tau
            val rr = base +
                sin(a * 3 + tm * 1.3f + seed) * wob * 0.5f +
                sin(a * 5 - tm * 1.9f + seed * 1.7f) * wob * 0.32f +
                sin(a * 2 + tm * 0.9f + seed * 0.4f) * wob * 0.42f +
                sin(a * 7 + tm * 2.4f) * wob * 0.16f * harm
            val x = cx + cos(a) * rr; val y = cy + sin(a) * rr
            if (i == 0) p.moveTo(x, y) else p.lineTo(x, y)
        }
        p.close()
        return p
    }

    fun draw(scope: DrawScope, phase: OrbPhase, cyFrac: Float) = with(scope) {
        val w = size.width; val h = size.height
        val cx = w / 2f; val cy = h * cyFrac
        if (min(w, h) <= 0f) return@with
        val baseR = min(w, h) * (if (compact) 0.265f else 0.165f)
        val r = baseR * scale
        val a = if (amp < 0f) 0f else amp

        if (compact) {
            val glow = min(w, h) / 2f
            drawCircle(
                Brush.radialGradient(
                    0f to oklch(0.65f, 0.19f, 255f + hueShift, 0.42f + level * 0.3f),
                    1f to Color.Transparent,
                    center = Offset(cx, cy), radius = glow,
                ),
                radius = glow, center = Offset(cx, cy),
            )
        }

        // deep-space starfield
        for (s in stars) {
            val sx = ((s.x + tm * 0.004f * s.z) % 1f) * w
            val sy = s.y * h
            val twk = 0.35f + 0.65f * (0.5f + 0.5f * sin(tm * (1 + s.z * 2) + s.tw))
            val ss = if (s.z > 0.8f) 1.6f else 1f
            drawRect(oklch(0.78f + s.z * 0.18f, 0.03f, 250f + s.z * 60f, twk * (0.12f + s.z * 0.38f)),
                topLeft = Offset(sx, sy), size = Size(ss, ss))
        }

        // orbiting particle field (additive)
        for (pt in parts) {
            val rr = r * pt.rad * (if (phase == OrbPhase.Thinking) 0.6f else 1f) * (1 + a * 0.25f)
            val x = cx + cos(pt.a) * rr * 1.15f
            val y = cy + sin(pt.a) * rr
            val tw = 0.4f + 0.6f * (sin(tm * 2 + pt.tw) * 0.5f + 0.5f)
            val hue = 250f + 80f * (pt.rad - 0.55f) / 1.5f + hueShift
            drawCircle(oklch(0.85f, 0.16f, hue, tw * (0.5f + a * 0.4f)),
                radius = pt.sz * (0.7f + a * 0.5f), center = Offset(x, y), blendMode = BlendMode.Plus)
        }

        val wob = r * (0.05f + a * 0.24f)

        // blob body: clipped core gradient + inner glow blobs + specular
        val bodyPath = blob(cx, cy, r * 0.94f, wob, 0f, 1f)
        val coreH = if (compact) 250f + 12f * sin(tm * 0.5f) + hueShift else 282f + 30f * sin(tm * 0.5f)
        clipPath(bodyPath) {
            drawRect(
                brush = Brush.radialGradient(
                    0f to oklch(0.97f, 0.04f, coreH, 0.95f),
                    0.32f to oklch(0.80f, 0.18f, coreH, 0.92f),
                    0.7f to oklch(0.58f, 0.21f, coreH + 20f, 0.7f),
                    1f to oklch(0.40f, 0.18f, coreH + 30f, 0.15f),
                    center = Offset(cx, cy - r * 0.28f), radius = r * 1.15f,
                ),
                topLeft = Offset(cx - r * 2, cy - r * 2), size = Size(r * 4, r * 4),
            )
            val glowHues = floatArrayOf(260f, 320f, 195f)
            for (k in 0..2) {
                val ya = cy + sin(tm * (1.1f + k * 0.5f) + k) * r * 0.4f * (0.4f + a)
                drawCircle(
                    brush = Brush.radialGradient(
                        0f to oklch(0.92f, 0.14f, glowHues[k] + hueShift, 0.18f + a * 0.22f),
                        1f to oklch(0.90f, 0.10f, 270f, 0f),
                        center = Offset(cx, ya), radius = r * 0.9f,
                    ),
                    radius = r * 0.9f, center = Offset(cx, ya), blendMode = BlendMode.Plus,
                )
            }
            drawCircle(oklch(0.99f, 0.02f, 270f, 0.5f + a * 0.3f),
                radius = r * 0.14f, center = Offset(cx - r * 0.28f, cy - r * 0.34f))
        }

        // wobbling membrane rings (additive)
        val ringH = floatArrayOf(268f, 322f, 196f)
        for (k in 0..2) {
            val path = blob(cx, cy, r * (1.0f + k * 0.07f), wob * (1 + k * 0.35f), k * 2.3f, 1f)
            drawPath(path, oklch(0.85f, 0.17f, ringH[k] + hueShift * 0.3f, 0.55f - k * 0.14f + a * 0.2f),
                style = Stroke(width = 1.6f - k * 0.45f), blendMode = BlendMode.Plus)
        }

        // thinking arc
        if (phase == OrbPhase.Thinking) {
            val st = tm * 3.2f
            val rad = r * 1.32f
            drawArc(
                color = oklch(0.88f, 0.16f, 260f + hueShift, 0.85f),
                startAngle = Math.toDegrees(st.toDouble()).toFloat(),
                sweepAngle = Math.toDegrees(PI * 1.1).toFloat(),
                useCenter = false,
                topLeft = Offset(cx - rad, cy - rad), size = Size(rad * 2, rad * 2),
                style = Stroke(width = 2f, cap = StrokeCap.Round),
                blendMode = BlendMode.Plus,
            )
        }
    }
}

/** The orb renderer — a frame-driven [Canvas] reading a persistent [OrbSim]. */
@Composable
fun OrbCanvas(
    phase: OrbPhase, modifier: Modifier = Modifier, cyFrac: Float = 0.40f,
    levels: SharedFlow<Float>? = null,
) {
    val sim = remember(levels) { OrbSim(compact = levels != null) }
    val reduced = rememberReduceMotion()
    if (!reduced && levels != null && phase == OrbPhase.Listening) {
        LaunchedEffect(levels) { levels.collect(sim::hear) }
    }
    val phaseState = rememberUpdatedState(phase)
    var tick by remember { mutableLongStateOf(0L) }
    if (!reduced) LaunchedFrameLoop { now, dt ->
        sim.advance(dt, phaseState.value)
        tick = now
    }
    Canvas(modifier) {
        tick // read to invalidate each frame
        sim.draw(this, phaseState.value, cyFrac)
    }
}

/** Run [onFrame] every animation frame with the monotonic time + clamped delta. */
@Composable
private fun LaunchedFrameLoop(onFrame: (now: Long, dt: Float) -> Unit) {
    val cb = rememberUpdatedState(onFrame)
    androidx.compose.runtime.LaunchedEffect(Unit) {
        var last = 0L
        while (true) {
            val motionScale = kotlinx.coroutines.currentCoroutineContext()[androidx.compose.ui.MotionDurationScale]?.scaleFactor ?: 1f
            if (motionScale == 0f) {
                // Match Android's Remove animations setting without spinning
                // a decorative render loop while the orb is static.
                kotlinx.coroutines.delay(200)
                last = 0L
                continue
            }
            withInfiniteAnimationFrameNanos { now ->
                if (last == 0L) last = now
                val dt = ((now - last) / 1_000_000_000.0 / motionScale).coerceAtMost(0.05).toFloat()
                last = now
                cb.value(now, dt)
            }
        }
    }
}

// MARK: - FlowMode overlay

/**
 * The active Flow control floats above the app. A different conversation can
 * return to the owner but must never inherit its microphone or submit its text.
 */
@Composable
internal fun FlowModeOverlay(
    visible: Boolean,
    onShowOwner: (() -> Unit)?,
    onOpenSettings: () -> Unit,
    foregroundSessionId: String?,
    canContinue: () -> Boolean,
    ownerLabel: String,
    assistantName: String,
    inputDialog: Boolean,
    assistantText: String,
    onSend: (String) -> Unit,
    onCancel: () -> Unit,
    controller: FlowVoiceController,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val closeCancellation = remember(controller) { FlowCloseCancellation() }
    val latestOnCancel by rememberUpdatedState(onCancel)
    val latestCanContinue by rememberUpdatedState(canContinue)
    if (visible && foregroundSessionId != null) {
        androidx.compose.runtime.DisposableEffect(controller, foregroundSessionId) {
            controller.bindForeground(ForegroundFlow(
                canContinue = { latestCanContinue() },
                onSend = onSend,
                onCancel = { latestOnCancel() },
            ))
            onDispose { controller.bindForeground(null) }
        }
    }
    LaunchedEffect(visible, controller) {
        closeCancellation.onVisibilityChanged(visible) { latestOnCancel() }
        if (!visible) controller.pause()
    }
    AnimatedVisibility(
        visible = visible,
        enter = fadeIn(tween(150)),
        exit = fadeOut(tween(150)),
        modifier = modifier,
    ) {
        if (visible) FlowModeContent(
            onShowOwner,
            onOpenSettings,
            ownerLabel,
            assistantName,
            inputDialog,
            assistantText,
            onSend,
            onCancel,
            controller,
            closeCancellation,
            onClose,
        )
    }
}

@Composable
private fun FlowModeContent(
    onShowOwner: (() -> Unit)?,
    onOpenSettings: () -> Unit,
    ownerLabel: String,
    assistantName: String,
    inputDialog: Boolean,
    assistantText: String,
    onSend: (String) -> Unit,
    onCancel: () -> Unit,
    controller: FlowVoiceController,
    closeCancellation: FlowCloseCancellation,
    onClose: () -> Unit,
) {
    val voiceState by controller.state.collectAsState()
    val phase = if (voiceState.pendingRelisten) OrbPhase.Starting else voiceState.phase
    val t = LingXiTheme.palette
    val setup = voiceState.configurationRequired
    val failed = voiceState.error != null
    val paused = phase == OrbPhase.Idle
    val finalizing = phase == OrbPhase.Listening && voiceState.isFinalizing
    LaunchedEffect(controller) {
        if (onShowOwner == null) controller.openIfRequested(onSend, onCancel)
    }

    val status = stringResource(when {
        setup != null -> R.string.voice_status_config_required
        failed -> R.string.desktop_flow_phase_retry
        paused -> R.string.desktop_flow_phase_paused
        finalizing -> R.string.voice_status_recognizing
        phase == OrbPhase.Starting -> R.string.desktop_flow_checking
        phase == OrbPhase.Listening -> R.string.voice_status_listening
        phase == OrbPhase.Thinking -> R.string.voice_flow_thinking_label
        else -> R.string.voice_status_speaking
    })
    val title = stringResource(
        if (voiceState.realtime) R.string.audio_realtime_conversation else R.string.audio_agent_conversation,
    )
    val orbAction = stringResource(when {
        onShowOwner != null -> R.string.inbox_open_conversation
        setup != null -> R.string.voice_status_config_required
        failed -> R.string.desktop_flow_orb_retry
        paused -> R.string.desktop_flow_orb_start
        phase == OrbPhase.Starting -> R.string.desktop_flow_checking
        finalizing -> R.string.voice_status_recognizing
        voiceState.duplex -> R.string.audio_duplex_hint
        phase == OrbPhase.Listening -> R.string.desktop_flow_orb_finish
        voiceState.realtime -> R.string.desktop_flow_turn_based_processing
        else -> R.string.desktop_flow_orb_interrupt
    })
    val owner = ownerLabel.ifBlank { assistantName }
    val detail = when {
        onShowOwner != null -> owner
        setup != null -> stringResource(setup.detailRes)
        failed -> voiceState.error?.message?.takeIf { it.isNotBlank() } ?: stringResource(R.string.voice_detail_failed)
        paused -> stringResource(R.string.voice_detail_paused)
        phase == OrbPhase.Starting -> stringResource(R.string.desktop_flow_checking_detail)
        finalizing -> stringResource(R.string.voice_detail_recognizing)
        phase == OrbPhase.Listening && voiceState.userCaption.isNotBlank() -> voiceState.userCaption
        phase == OrbPhase.Listening && voiceState.duplex -> stringResource(R.string.audio_duplex_hint)
        phase == OrbPhase.Listening && voiceState.realtime -> stringResource(R.string.desktop_flow_turn_based_hint)
        phase == OrbPhase.Listening -> stringResource(R.string.voice_flow_listening_hint)
        voiceState.assistantCaption.isNotBlank() -> voiceState.assistantCaption
        phase == OrbPhase.Speaking && assistantText.isNotBlank() -> assistantText
        voiceState.realtime -> stringResource(if (voiceState.duplex) R.string.audio_duplex_hint else R.string.desktop_flow_turn_based_processing)
        phase == OrbPhase.Thinking -> voiceState.userCaption.ifBlank { stringResource(R.string.voice_flow_thinking_hint) }
        else -> stringResource(R.string.voice_flow_speaking_hint)
    }

    fun pressOrb() {
        if (onShowOwner != null) {
            onShowOwner()
            return
        }
        if (!voiceState.acceptsOrbTap) return
        if (phase == OrbPhase.Listening) controller.stopListening() else controller.listen(onSend, onCancel)
    }

    val shape = RoundedCornerShape(38.dp)
    val spokenDetail = if (onShowOwner == null && setup == null && inputDialog && paused) stringResource(R.string.voice_flow_hint_with_input, detail) else detail
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp)
            .shadow(3.dp, shape).background(t.surface, shape)
            .heightIn(min = 76.dp).padding(end = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        OrbCanvas(
            phase = phase,
            cyFrac = 0.5f,
            levels = controller.inputLevels,
            modifier = Modifier.size(76.dp).clip(CircleShape).alpha(if (paused) 0.6f else 1f)
                .clickable(enabled = onShowOwner != null || voiceState.acceptsOrbTap, role = Role.Button, onClick = ::pressOrb)
                .semantics { contentDescription = orbAction },
        )
        Column(
            Modifier.weight(1f)
                .then(if (onShowOwner != null) Modifier.clickable(role = Role.Button, onClick = onShowOwner) else Modifier)
                .padding(vertical = 10.dp)
                .clearAndSetSemantics {
                    liveRegion = LiveRegionMode.Polite
                    contentDescription = listOf(status, title, owner, spokenDetail).filter(String::isNotBlank).distinct().joinToString(", ")
                },
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    status, color = if (failed || setup != null) t.danger else t.text,
                    style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                Text(title, color = t.text2, style = MaterialTheme.typography.bodySmall,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(detail, color = t.text2, style = MaterialTheme.typography.bodySmall,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (setup != null && onShowOwner == null) {
            IconButton(onClick = onOpenSettings, modifier = Modifier.size(48.dp)) {
                Box(Modifier.size(36.dp).background(t.selection, CircleShape), contentAlignment = Alignment.Center) {
                    LXIcon(LXIconName.Cog, size = 19.dp, color = t.accent,
                        contentDescription = stringResource(R.string.audio_guide_settings))
                }
            }
        } else if (paused && onShowOwner == null) {
            TextButton(onClick = ::pressOrb) {
                Text(stringResource(R.string.common_retry), fontWeight = FontWeight.SemiBold)
            }
        }
        IconButton(
            onClick = {
                controller.close()
                closeCancellation.cancelOnce(onCancel)
                onClose()
            },
            modifier = Modifier.size(48.dp),
        ) {
            Box(Modifier.size(34.dp).background(t.surfaceHover, CircleShape), contentAlignment = Alignment.Center) {
                LXIcon(LXIconName.X, size = 16.dp, color = t.text, stroke = 1.8f,
                    contentDescription = stringResource(R.string.voice_close_flow_mode_a11y))
            }
        }
    }
}
