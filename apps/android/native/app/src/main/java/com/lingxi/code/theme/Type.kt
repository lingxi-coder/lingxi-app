package com.lingxi.code.theme

import androidx.compose.material3.Typography
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/** Android's system typeface and Material type scale respect font scaling. */
object LXFont {
    val ui: FontFamily = FontFamily.Default
    val mono: FontFamily = FontFamily.Monospace
}

// Keep the system face's natural spacing, including when Latin and CJK mix.
private fun type(size: Int, leading: Int, weight: FontWeight = FontWeight.Normal) =
    TextStyle(
        fontFamily = LXFont.ui, fontSize = size.sp, lineHeight = leading.sp,
        fontWeight = weight, letterSpacing = 0.sp,
    )

val LXTypography = Typography(
    displayLarge = type(48, 56, FontWeight.SemiBold),
    displayMedium = type(40, 48, FontWeight.SemiBold),
    displaySmall = type(34, 42, FontWeight.SemiBold),
    headlineLarge = type(30, 38, FontWeight.SemiBold),
    headlineMedium = type(26, 34, FontWeight.SemiBold),
    headlineSmall = type(24, 32, FontWeight.SemiBold),
    titleLarge = type(20, 28, FontWeight.SemiBold),
    titleMedium = type(18, 24, FontWeight.SemiBold),
    titleSmall = type(16, 22, FontWeight.SemiBold),
    bodyLarge = type(16, 24),
    bodyMedium = type(14, 20),
    bodySmall = type(13, 18),
    labelLarge = type(14, 20, FontWeight.Medium),
    labelMedium = type(13, 18, FontWeight.Medium),
    labelSmall = type(12, 18, FontWeight.Medium),
)

internal const val DEFAULT_MESSAGE_FONT_SIZE = 16f

/** The saved message size is the baseline. Android still applies the system font scale. */
internal fun messageTextStyle(size: Float): TextStyle {
    val body = if (size.isFinite()) size.coerceIn(13f, 19f) else DEFAULT_MESSAGE_FONT_SIZE
    return LXTypography.bodyLarge.copy(fontSize = body.sp, lineHeight = (body * 1.5f).sp)
}

internal fun codeTextStyle(body: TextStyle): TextStyle {
    val size = (body.fontSize.value - 2f).coerceAtLeast(12f)
    return body.copy(fontFamily = LXFont.mono, fontSize = size.sp, lineHeight = (size * 1.5f).sp)
}

internal fun messageHeadingStyle(body: TextStyle, level: Int): TextStyle {
    val scale = when (level) {
        1 -> 1.5f
        2 -> 1.25f
        3 -> 1.125f
        else -> 1f
    }
    val size = body.fontSize.value * scale
    // Preserve the paragraph's space between lines as the heading grows.
    val leading = body.lineHeight.value - body.fontSize.value
    return body.copy(
        fontSize = size.sp,
        lineHeight = (size + leading).sp,
        fontWeight = FontWeight.SemiBold,
    )
}

internal val LocalMessageStyle = staticCompositionLocalOf { LXTypography.bodyLarge }
internal val LocalCodeStyle = staticCompositionLocalOf { codeTextStyle(LXTypography.bodyLarge) }
