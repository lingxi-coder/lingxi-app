package com.lingxi.code.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import org.junit.Assert.*
import org.junit.Test

/** Validate readability and paired Material roles, rather than prototype RGB literals. */
class DesignTokensTest {
    @Test fun typeRolesKeepHierarchyLeadingAndTrackingTogether() {
        with(LXTypography) {
            assertEquals(20.sp, titleLarge.fontSize)
            assertEquals(18.sp, titleMedium.fontSize)
            assertEquals(16.sp, bodyLarge.fontSize)
            assertEquals(24.sp, bodyLarge.lineHeight)
            assertEquals(14.sp, bodyMedium.fontSize)
            assertEquals(20.sp, bodyMedium.lineHeight)
            assertEquals(13.sp, bodySmall.fontSize)
            assertEquals(12.sp, labelSmall.fontSize)
            assertEquals(18.sp, labelSmall.lineHeight)
            assertEquals(FontWeight.SemiBold, titleLarge.fontWeight)
            assertEquals(FontWeight.SemiBold, titleMedium.fontWeight)
            assertEquals(FontWeight.Medium, labelMedium.fontWeight)
            assertEquals(FontWeight.Normal, bodyLarge.fontWeight)
            for (role in listOf(titleLarge, titleMedium, titleSmall, bodyLarge, bodyMedium, bodySmall, labelMedium, labelSmall)) {
                assertEquals(FontFamily.Default, role.fontFamily)
                assertEquals(0.sp, role.letterSpacing)
                assertTrue(role.lineHeight.value >= role.fontSize.value * 1.2f)
            }
        }
    }

    @Test fun groupedRowsAndFocusedFieldsStayDistinctAndReadable() {
        for (dark in listOf(false, true)) for (accent in Accents.all) {
            val p = resolvePalette(dark, accent.id)
            assertTrue(p.groupedSurface.luminance() > p.groupedBackground.luminance())
            assertNotEquals(p.groupedSurface, p.fieldFill)
            assertNotEquals(p.fieldFill, p.selection)
            for (surface in listOf(p.groupedBackground, p.groupedSurface, p.fieldFill, p.selection)) {
                for (ink in listOf(p.text, p.text2, p.text3, p.accent)) {
                    assertTrue("Unreadable field in dark=$dark for ${accent.id}", contrast(ink, surface) >= 4.5f)
                }
            }
        }
    }

    @Test fun messageSizeScalesLeadingAndLimitsPersistedValues() {
        assertEquals(16f, AppearancePrefs().fontSize, 0f)
        assertEquals(LXTypography.bodyLarge, messageTextStyle(AppearancePrefs().fontSize))
        for (size in listOf(13f, 15f, 16f, 19f)) {
            val style = messageTextStyle(size)
            assertEquals(size.sp, style.fontSize)
            assertEquals((size * 1.5f).sp, style.lineHeight)
            val code = codeTextStyle(style)
            assertEquals(FontFamily.Monospace, code.fontFamily)
            assertEquals((size - 2f).coerceAtLeast(12f).sp, code.fontSize)
            assertEquals((code.fontSize.value * 1.5f).sp, code.lineHeight)
            for ((index, scale) in listOf(1.5f, 1.25f, 1.125f, 1f, 1f, 1f).withIndex()) {
                val title = messageHeadingStyle(style, index + 1)
                assertEquals(FontWeight.SemiBold, title.fontWeight)
                assertEquals((size * scale).sp, title.fontSize)
                assertEquals((size * (scale + 0.5f)).sp, title.lineHeight)
            }
        }
        assertEquals(13.sp, messageTextStyle(1f).fontSize)
        assertEquals(19.sp, messageTextStyle(80f).fontSize)
        assertEquals(16.sp, messageTextStyle(Float.NaN).fontSize)
    }

    @Test fun selectionFollowsTheAccentAndKeepsTitlesAndMetadataReadable() {
        for (dark in listOf(false, true)) {
            val palettes = Accents.all.map { resolvePalette(dark, it.id) }
            assertEquals(Accents.all.size, palettes.map { it.selection }.distinct().size)
            palettes.forEach { p ->
                assertNotEquals(p.sidebarBg, p.selection)
                for (ink in listOf(p.text, p.text4, p.accent)) {
                    assertTrue(contrast(ink, p.selection) >= 4.5f)
                }
            }
        }
    }

    private fun contrast(a: Color, b: Color): Float {
        val x = a.luminance(); val y = b.luminance()
        return (maxOf(x, y) + 0.05f) / (minOf(x, y) + 0.05f)
    }

    @Test fun textRemainsReadableAcrossAllTonalSurfaces() {
        for (palette in listOf(DesignTokens.light, DesignTokens.dark)) {
            for (background in listOf(palette.windowBg, palette.sidebarBg, palette.surface,
                palette.surfaceHover, palette.surfaceActive, palette.composerBg)) {
                for (text in listOf(palette.text, palette.text2, palette.text3, palette.text4)) {
                    assertTrue("Text contrast in dark=${palette.isDark}", contrast(text, background) >= 4.5f)
                }
            }
        }
    }

    @Test fun everyAccentHasReadableMaterialForegroundAndContainerPairs() {
        for (dark in listOf(false, true)) for (accent in Accents.all) {
            val scheme = resolvePalette(dark, accent.id).toColorScheme()
            for ((foreground, background) in listOf(
                scheme.onPrimary to scheme.primary,
                scheme.onPrimaryContainer to scheme.primaryContainer,
                scheme.onSurface to scheme.surface,
                scheme.onSurfaceVariant to scheme.surfaceContainerHighest,
                scheme.onError to scheme.error,
                scheme.onSecondary to scheme.secondary,
                scheme.onTertiary to scheme.tertiary,
            )) assertTrue("Paired contrast dark=$dark accent=${accent.id}", contrast(foreground, background) >= 4.5f)
        }
    }

    @Test fun defaultsFollowSystemAndExplicitPreferencesRemainSupported() {
        assertEquals(ThemeMode.System, ThemeMode.from(null))
        assertEquals(ThemeMode.System, AppearancePrefs().themeMode)
        assertEquals(ThemeMode.Light, ThemeMode.from("light"))
        assertEquals(ThemeMode.Dark, ThemeMode.from("dark"))
        assertEquals(ThemeMode.System, ThemeMode.from("system"))
    }

    @Test fun paletteFactoryAndAccentOverridePreserveAppearance() {
        assertEquals(DesignTokens.dark, DesignTokens.palette(true))
        assertEquals(DesignTokens.light, DesignTokens.palette(false))
        val changed = DesignTokens.dark.withAccent(Color.Red)
        assertEquals(Color.Red, changed.accent)
        assertEquals(DesignTokens.dark.text, changed.text)
        assertTrue(changed.isDark)
        assertNotEquals(DesignTokens.dark.windowBg, DesignTokens.light.windowBg)
        assertEquals(0f, DesignTokens.dark.ambient.top.alpha)
        assertEquals(0f, DesignTokens.light.ambient.top.alpha)
    }
}
