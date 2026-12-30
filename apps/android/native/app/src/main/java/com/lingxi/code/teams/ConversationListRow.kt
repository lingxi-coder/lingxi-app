package com.lingxi.code.teams

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.lingxi.code.inbox.ConversationUnread
import com.lingxi.code.theme.LocalMessageStyle

@Composable
internal fun ConversationListRow(
    title: String, preview: ConversationPreview, time: String, unread: ConversationUnread,
    modifier: Modifier = Modifier, action: (@Composable () -> Unit)? = null, avatar: @Composable (Dp) -> Unit,
) {
    val face = 56.dp
    val gap = 12.dp
    val inset = 16.dp
    val largeText = LocalDensity.current.fontScale >= 1.6f
    Column {
        Row(
            modifier.fillMaxWidth().heightIn(min = 80.dp).padding(start = inset, end = if (action == null) inset else 4.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(face).clip(CircleShape)) { avatar(face) }
            Column(Modifier.weight(1f).padding(start = gap), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(title, Modifier.weight(1f), style = LocalMessageStyle.current,
                        fontWeight = if (unread.active) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = if (largeText) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis)
                    if (!largeText && time.isNotEmpty()) ConversationTime(time)
                }
                if (largeText && time.isNotEmpty()) ConversationTime(time)
                Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Column(Modifier.weight(1f)) {
                        val lines = if (preview.byline == null) 2 else 1
                        preview.byline?.let { Text(it, style = MaterialTheme.typography.bodyMedium, maxLines = if (largeText) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis) }
                        Text(preview.text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            minLines = lines, maxLines = if (largeText) Int.MAX_VALUE else lines, overflow = TextOverflow.Ellipsis)
                    }
                    if (unread.active) UnreadBadge(unread.count, manual = unread.manual, containerColor = Color(0xFF096FC1), contentColor = Color.White)
                }
            }
            action?.invoke()
        }
        HorizontalDivider(Modifier.padding(start = inset + face + gap, end = inset), thickness = Dp.Hairline, color = MaterialTheme.colorScheme.outlineVariant)
    }
}

@Composable
private fun ConversationTime(time: String) {
    Text(time, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
}
