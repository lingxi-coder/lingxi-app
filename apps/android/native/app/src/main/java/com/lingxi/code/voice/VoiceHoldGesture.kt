package com.lingxi.code.voice

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput

/** Keep the initiating pointer captured while the toolbar changes shape and callbacks recompose. */
@Composable
internal fun Modifier.voiceHold(
    holdMillis: Long = 600L,
    onTap: () -> Unit,
    onStart: () -> Unit,
    onRelease: () -> Unit,
    onPressed: (Boolean) -> Unit,
): Modifier {
    val tap = rememberUpdatedState(onTap)
    val start = rememberUpdatedState(onStart)
    val release = rememberUpdatedState(onRelease)
    val pressed = rememberUpdatedState(onPressed)
    return pointerInput(holdMillis) {
        awaitEachGesture {
            val down = awaitFirstDown()
            down.consume()
            pressed.value(true)
            try {
                val earlyRelease = withTimeoutOrNull(holdMillis) {
                    while (true) {
                        val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id }
                            ?: return@withTimeoutOrNull false
                        if (change.isConsumed || (change.position - down.position).getDistance() > viewConfiguration.touchSlop) {
                            return@withTimeoutOrNull false
                        }
                        if (!change.pressed) {
                            change.consume()
                            return@withTimeoutOrNull true
                        }
                    }
                    @Suppress("UNREACHABLE_CODE") false
                }
                when (earlyRelease) {
                    true -> tap.value()
                    false -> Unit
                    null -> {
                        start.value()
                        pressed.value(false)
                        while (true) {
                            val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                            change.consume()
                            if (!change.pressed) break
                        }
                        release.value()
                    }
                }
            } finally {
                pressed.value(false)
            }
        }
    }
}
