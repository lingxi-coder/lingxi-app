package com.lingxi.code.drawer

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.delay

/** Only the trailing grip starts a drag. The rest of the list scrolls normally. */
@Composable
internal fun SessionOrderDialog(
    selection: SessionOrder, initial: RecentSession, close: () -> Unit,
    save: (List<String>, List<RecentSession>) -> Unit,
) {
    val t = LingXiTheme.palette
    val state = rememberLazyListState((selection.visible.indexOf(initial) - 1).coerceAtLeast(0))
    val snapshot = remember(selection.rows.map { it.uuid to it.transcriptPath }, selection.visible.map { it.uuid }) { selection }
    var rows by remember(snapshot) { mutableStateOf(snapshot.visible) }
    var moved by remember(snapshot) { mutableStateOf(emptyList<RecentSession>()) }
    var dragging by remember(snapshot) { mutableStateOf<RecentSession?>(null) }
    var y by remember { mutableStateOf(0f) }
    var speed by remember { mutableStateOf(0f) }
    fun update() {
        val from = rows.indexOf(dragging ?: return)
        val visible = state.layoutInfo.visibleItemsInfo
        if (from < 0 || visible.isEmpty()) return
        val to = visible.minByOrNull { kotlin.math.abs(it.offset + it.size * 0.5f - y) }?.index ?: return
        if (from != to && to in rows.indices) rows = rows.toMutableList().apply { add(to, removeAt(from)) }
    }
    LaunchedEffect(dragging, speed) {
        if (dragging != null && speed != 0f) {
            state.scroll {
                while (scrollBy(speed) != 0f) {
                    update()
                    delay(16)
                }
            }
        }
    }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.home_session_reorder)) },
        text = {
            LazyColumn(
                state = state,
                modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp).pointerInput(snapshot) {
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        if (down.position.x < size.width - 48.dp.toPx()) return@awaitEachGesture
                        val index = state.layoutInfo.visibleItemsInfo.firstOrNull {
                            down.position.y >= it.offset && down.position.y < it.offset + it.size
                        }?.index ?: return@awaitEachGesture
                        val before = rows
                        val target = before.getOrNull(index) ?: return@awaitEachGesture
                        var completed = false
                        try {
                            while (true) {
                                val change = awaitPointerEvent(PointerEventPass.Initial).changes.singleOrNull() ?: break
                                if (change.id != down.id || change.isConsumed) break
                                if (dragging == null && kotlin.math.abs(change.position.y - down.position.y) > viewConfiguration.touchSlop) {
                                    dragging = target
                                }
                                if (dragging != null) {
                                    change.consume()
                                    y = change.position.y
                                    speed = when {
                                        y < 28.dp.toPx() -> -6.dp.toPx()
                                        y > size.height - 28.dp.toPx() -> 6.dp.toPx()
                                        else -> 0f
                                    }
                                    update()
                                }
                                if (!change.pressed) {
                                    completed = true
                                    if (rows != before) moved = (moved - target) + target
                                    break
                                }
                            }
                        } finally {
                            if (!completed) rows = before
                            dragging = null
                            speed = 0f
                        }
                    }
                },
            ) {
                itemsIndexed(rows, key = { _, row -> row.uuid }) { _, row ->
                    Row(
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                            .background(if (dragging == row) t.selection else Color.Transparent, LXRadius.field)
                            .padding(horizontal = 12.dp).testTag("home.order.${row.uuid}"),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(row.title, Modifier.weight(1f), color = t.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        LXIcon(LXIconName.Menu, size = 20.dp, color = t.text3, contentDescription = stringResource(R.string.home_session_reorder))
                    }
                }
            }
        },
        confirmButton = {
            TextButton(enabled = rows != snapshot.visible && dragging == null, onClick = {
                snapshot.reorderedIds(rows)?.let { save(it, moved) }
            }) { Text(stringResource(R.string.common_save)) }
        },
        dismissButton = { TextButton(onClick = close) { Text(stringResource(R.string.common_cancel)) } },
    )
}
