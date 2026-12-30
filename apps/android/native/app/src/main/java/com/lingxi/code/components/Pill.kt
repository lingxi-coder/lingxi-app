package com.lingxi.code.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme

/**
 * Pill (chip) — ported from the iOS `Pill`. A small rounded label used for
 * counts, tags and status chips. When [color] is given it tints itself; with no
 * color it falls back to the neutral fill and secondary text.
 */
@Composable
fun Pill(
    text: String,
    modifier: Modifier = Modifier,
    color: Color? = null,
) {
    val t = LingXiTheme.palette
    val fg = color ?: t.text3
    val bg = color?.tint(0.10f) ?: t.surfaceHover

    Text(
        text = text,
        color = fg,
        style = androidx.compose.material3.MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.Medium,
        modifier = modifier
            .background(bg, LXRadius.pill)
            .padding(horizontal = 9.dp, vertical = 3.dp),
    )
}
