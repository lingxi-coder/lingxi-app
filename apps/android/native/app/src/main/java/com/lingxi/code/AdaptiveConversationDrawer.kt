package com.lingxi.code

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material3.DrawerState
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import com.lingxi.code.tabs.LocalWideLayout

/**
 * Shows an edge-swipe drawer on compact windows and a persistent sidebar on wide windows.
 * [onOpenOrOpeningChange] lets the inbox defer visibility tracking while the drawer covers it.
 */
@Composable
internal fun AdaptiveConversationDrawer(
    modifier: Modifier = Modifier,
    drawerState: DrawerState,
    scrimColor: Color,
    enabled: Boolean = true,
    gesturesEnabled: Boolean = true,
    persistentWidth: Dp = 320.dp,
    onOpenOrOpeningChange: (Boolean) -> Unit = {},
    drawerContent: @Composable () -> Unit,
    content: @Composable () -> Unit,
) {
    val wide = LocalWideLayout.current
    val currentContent by rememberUpdatedState(content)
    val currentDrawer by rememberUpdatedState(drawerContent)
    // Moving between phone and tablet layout must not recreate transcript/composer state.
    val stableContent = remember { movableContentOf { currentContent() } }
    val stableDrawer = remember { movableContentOf { currentDrawer() } }

    // The closed drawer rests at an offset of minus its own width; anything past that is "opening".
    var sheetWidthPx by remember { mutableIntStateOf(0) }
    val openOrOpening by remember(drawerState) {
        derivedStateOf {
            val offset = drawerState.currentOffset
            drawerState.currentValue == DrawerValue.Open ||
                drawerState.targetValue == DrawerValue.Open ||
                drawerState.isAnimationRunning ||
                (offset.isFinite() && sheetWidthPx > 0 && offset > -sheetWidthPx + 1f)
        }
    }
    val reportedOpen = openOrOpening && !wide
    val latestOnChange by rememberUpdatedState(onOpenOrOpeningChange)
    LaunchedEffect(reportedOpen) { latestOnChange(reportedOpen) }

    val scope = rememberCoroutineScope()
    Box(modifier) {
        if (!enabled) {
            stableContent()
        } else if (wide) {
            Row(Modifier.fillMaxSize()) {
                Box(Modifier.width(persistentWidth)) { stableDrawer() }
                Box(Modifier.weight(1f)) { stableContent() }
            }
        } else {
            ModalNavigationDrawer(
                drawerState = drawerState,
                gesturesEnabled = drawerState.isOpen,
                modifier = Modifier.pointerInput(drawerState, gesturesEnabled) {
                    if (!gesturesEnabled) return@pointerInput
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        if (drawerState.isClosed && down.position.x <= 24.dp.toPx()) {
                            val swipe = awaitHorizontalTouchSlopOrCancellation(down.id) { change, distance ->
                                if (distance > 0) change.consume()
                            }
                            if (swipe != null) scope.launch { drawerState.open() }
                        }
                    }
                },
                scrimColor = scrimColor,
                drawerContent = { Box(Modifier.onSizeChanged { sheetWidthPx = it.width }) { stableDrawer() } },
                content = stableContent,
            )
        }
    }
}
