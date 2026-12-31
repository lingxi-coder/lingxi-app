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
import androidx.compose.ui.unit.sp
import com.lingxi.code.inbox.ConversationUnread
import com.lingxi.code.theme.LocalMessageStyle

@Composable
internal fun ConversationListRow(
    title: String, preview: ConversationPreview, time: String, unread: ConversationUnread,
    modifier: Modifier = Modifier, compact: Boolean = false, divider: Boolean = true,
    attention: Boolean = false, badges: (@Composable () -> Unit)? = null, avatar: @Composable (Dp) -> Unit,
) {
    val face = if (compact) 36.dp else 56.dp
    val gap = if (compact) 8.dp else 12.dp
    val inset = if (compact) 8.dp else 16.dp
    val summaryStyle = if (compact) MaterialTheme.typography.labelSmall.copy(lineHeight = 15.sp, fontWeight = FontWeight.Normal)
        else MaterialTheme.typography.bodyMedium
    val largeText = LocalDensity.current.fontScale >= 1.6f
    @Composable fun Badges() {
        badges?.invoke()
        if (unread.active) UnreadBadge(unread.count, manual = unread.manual, containerColor = Color(0xFF096FC1), contentColor = Color.White)
    }
    Column {
        Row(
            modifier.fillMaxWidth().heightIn(min = if (compact) 58.dp else 80.dp)
                .padding(horizontal = inset, vertical = if (compact) 4.dp else 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(face).clip(CircleShape)) { avatar(face) }
            Column(Modifier.weight(1f).padding(start = gap), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(title, Modifier.weight(1f), style = if (compact) MaterialTheme.typography.labelMedium else LocalMessageStyle.current,
                        fontWeight = if (unread.active) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = if (largeText) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis)
                    if (!largeText && time.isNotEmpty()) ConversationTime(time, compact)
                }
                if (largeText && time.isNotEmpty()) ConversationTime(time, compact)
                Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Column(Modifier.weight(1f)) {
                        val lines = if (preview.byline == null) 2 else 1
                        preview.byline?.let { Text(it, style = summaryStyle, fontWeight = if (compact) FontWeight.Medium else null,
                            maxLines = if (largeText) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis) }
                        Text(preview.text, style = summaryStyle, fontWeight = if (attention) FontWeight.SemiBold else null,
                            color = if (attention) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                            minLines = lines, maxLines = if (largeText) Int.MAX_VALUE else lines, overflow = TextOverflow.Ellipsis)
                    }
                    if (!compact || !largeText) Badges()
                }
                if (compact && largeText && (badges != null || unread.active)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) { Badges() }
                }
            }
        }
        if (divider) HorizontalDivider(Modifier.padding(start = inset + face + gap, end = inset),
            thickness = Dp.Hairline, color = MaterialTheme.colorScheme.outlineVariant)
    }
}

@Composable
private fun ConversationTime(time: String, compact: Boolean) {
    Text(time, style = if (compact) MaterialTheme.typography.labelSmall else MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
}
