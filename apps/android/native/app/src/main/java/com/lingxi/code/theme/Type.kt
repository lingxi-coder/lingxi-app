package com.lingxi.code.theme

import androidx.compose.material3.Typography
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.sp

/** Android's system typeface and Material type scale respect font scaling. */
object LXFont {
    val ui: FontFamily = FontFamily.Default
    val mono: FontFamily = FontFamily.Monospace
}

val LXTypography: Typography = Typography()

/** The saved message size is the baseline. Android still applies the system font scale. */
internal fun messageTextStyle(size: Float): TextStyle {
    val body = if (size.isFinite()) size.coerceIn(13f, 19f) else 15f
    return TextStyle(fontSize = body.sp, lineHeight = (body * 1.6f).sp)
}

internal val LocalMessageStyle = staticCompositionLocalOf { messageTextStyle(15f) }
