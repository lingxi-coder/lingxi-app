package com.lingxi.code.voice

import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt

/** One in-window floating control above the entire tab shell. No system overlay or touch-blocking scrim. */
internal class GlobalFlowHost {
    var panel by mutableStateOf<(@Composable () -> Unit)?>(null)
}

@Composable
internal fun GlobalFlowPortal(host: GlobalFlowHost?, content: @Composable () -> Unit) {
    if (host == null) {
        FloatingFlowPlacement(content)
        return
    }
    val latest by rememberUpdatedState(content)
    DisposableEffect(host) {
        val render: @Composable () -> Unit = { latest() }
        host.panel = render
        onDispose { if (host.panel === render) host.panel = null }
    }
}

@Composable
internal fun GlobalFlowHost.RenderGlobalFlow() {
    panel?.let { FloatingFlowPlacement(it) }
}

internal fun flowPanelY(position: Float, available: Int, panelHeight: Int): Float =
    position.coerceIn(0f, (available - panelHeight).coerceAtLeast(0).toFloat())

@Composable
private fun FloatingFlowPlacement(content: @Composable () -> Unit) {
    BoxWithConstraints(
        Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).padding(vertical = 2.dp),
        contentAlignment = Alignment.TopCenter,
    ) {
        val available = constraints.maxHeight
        var height by remember { mutableIntStateOf(0) }
        var position by rememberSaveable { mutableFloatStateOf(0f) }
        fun clamped() = flowPanelY(position, available, height)
        val drag = rememberDraggableState { movement ->
            position = flowPanelY(clamped() + movement, available, height)
        }
        Box(
            Modifier.widthIn(max = 470.dp)
                .offset { IntOffset(0, clamped().roundToInt()) }
                .onSizeChanged { height = it.height }
                .draggable(state = drag, orientation = Orientation.Vertical),
        ) { content() }
    }
}
