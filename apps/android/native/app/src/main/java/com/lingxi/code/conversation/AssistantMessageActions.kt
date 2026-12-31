package com.lingxi.code.conversation

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CallSplit
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.model.Message
import com.lingxi.code.safety.ReportDialog
import com.lingxi.code.safety.ReportKind
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.delay

private const val TAG = "conversation.message.assistant."
private val ResponseRating.label get() =
    if (this == ResponseRating.Good) R.string.chat_response_good else R.string.chat_response_bad

@Composable
internal fun AssistantMessageActions(message: Message, onShare: (String) -> Unit, onBranch: ((String) -> Unit)? = null) {
    val actions = LocalResponseActions.current ?: rememberResponseActions(message.id)
    val palette = LingXiTheme.palette
    val muted = if (palette.isDark) palette.text3 else Color(0xFF909193)
    val clipboard = LocalClipboardManager.current
    var copied by remember(message.id) { mutableIntStateOf(0) }
    var report by remember(message.id) { mutableStateOf(false) }
    if (copied > 0) LaunchedEffect(copied) {
        delay(1_500)
        copied = 0
    }
    Row(modifier = Modifier.offset(x = (-8).dp), verticalAlignment = Alignment.CenterVertically) {
        ResponseButton("copy", stringResource(if (copied > 0) R.string.chat_message_copied else R.string.chat_message_copy),
            onClick = {
                clipboard.setText(AnnotatedString(message.text))
                copied++
            }) {
            if (copied > 0) Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), palette.text2)
            else Icon(painterResource(R.drawable.ic_response_copy), null, Modifier.size(16.dp), muted)
        }
        val rating = actions.rating(message.id)
        val feedback = stringResource(R.string.chat_response_feedback)
        ResponseMenu("feedback", if (rating == null) feedback else "$feedback · ${stringResource(rating.label)}", icon = {
            if (rating == null) Icon(painterResource(R.drawable.ic_response_rating), null, Modifier.size(18.dp), muted)
            else Thumb(rating, palette.text2, Modifier.size(16.dp))
        }) { close ->
            ResponseRating.entries.forEach { choice ->
                DropdownMenuItem(
                    modifier = Modifier.testTag(TAG + "feedback." + choice.wire).semantics { selected = rating == choice },
                    text = { Text(stringResource(choice.label), color = palette.text) },
                    leadingIcon = { Thumb(choice, palette.text, Modifier.size(20.dp)) },
                    trailingIcon = if (rating == choice) {
                        { Icon(Icons.Outlined.Check, null, Modifier.size(16.dp), palette.text) }
                    } else null,
                    onClick = {
                        close()
                        actions.select(message.id, choice)
                    },
                )
            }
        }
        val playing = actions.isReading(message.id)
        ResponseButton("read", stringResource(if (playing) R.string.chat_response_stop else R.string.audio_settings_output),
            onClick = { actions.toggleReading(message.id, message.text) }) {
            if (playing) Icon(Icons.Outlined.Stop, null, Modifier.size(18.dp), palette.text2)
            else Icon(painterResource(R.drawable.ic_response_read), null, Modifier.size(16.dp), muted)
        }
        ResponseMenu("more", stringResource(R.string.composer_more), icon = {
            Icon(painterResource(R.drawable.ic_response_more), null, Modifier.size(16.dp), muted)
        }) { close ->
            val replyId = message.transcriptUuid
            if (onBranch != null && !replyId.isNullOrBlank()) {
                DropdownMenuItem(
                    modifier = Modifier.testTag(TAG + "branch"),
                    text = { Text(stringResource(R.string.chat_response_branch), color = palette.text) },
                    leadingIcon = { Icon(Icons.Outlined.CallSplit, null, Modifier.size(20.dp), palette.text) },
                    onClick = { close(); onBranch(replyId) },
                )
            }
            DropdownMenuItem(
                text = { Text(stringResource(R.string.chat_share_reply), color = palette.text) },
                leadingIcon = { Icon(Icons.Outlined.Share, null, Modifier.size(20.dp), palette.text) },
                onClick = { close(); onShare(message.text) },
            )
            DropdownMenuItem(
                modifier = Modifier.testTag("safety.report.ai"),
                text = { Text(stringResource(R.string.safety_report_ai), color = palette.text) },
                leadingIcon = { Icon(Icons.Outlined.Flag, null, Modifier.size(20.dp), palette.text) },
                onClick = { close(); report = true },
            )
        }
        message.sentAtMs?.let { time ->
            val clock = android.text.format.DateFormat.getTimeFormat(LocalContext.current).format(java.util.Date(time))
            Text(clock, color = muted, style = MaterialTheme.typography.bodyMedium, maxLines = 1,
                modifier = Modifier.padding(start = 8.dp).testTag(TAG + "time"))
        }
    }
    if (report) ReportDialog(ReportKind.AI, message.id) { report = false }
}

@Composable
private fun Thumb(rating: ResponseRating, tint: Color, modifier: Modifier) {
    Icon(painterResource(R.drawable.ic_response_thumb), null,
        modifier.rotate(if (rating == ResponseRating.Bad) 180f else 0f), tint)
}

@Composable
private fun ResponseButton(tag: String, label: String, expanded: Boolean = false,
    onClick: () -> Unit, icon: @Composable () -> Unit) {
    Box(
        modifier = Modifier.size(36.dp).clip(CircleShape)
            .background(if (expanded) LingXiTheme.palette.surfaceHover else Color.Transparent)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label }
            .testTag(TAG + tag),
        contentAlignment = Alignment.Center,
    ) { icon() }
}

@Composable
private fun ResponseMenu(tag: String, label: String, icon: @Composable () -> Unit,
    content: @Composable ColumnScope.(close: () -> Unit) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        ResponseButton(tag, label, expanded, { expanded = true }, icon)
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            shape = RoundedCornerShape(16.dp),
            containerColor = LingXiTheme.palette.run { if (isDark) surface else windowBg },
            shadowElevation = 6.dp,
            modifier = Modifier.widthIn(min = 180.dp),
        ) {
            content { expanded = false }
        }
    }
}
