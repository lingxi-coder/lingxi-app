package com.lingxi.code.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp

/** The radial/linear ambient gradient stops painted behind the chat view. */
data class AmbientStops(val top: Color, val bottom: Color)

/**
 * A resolved palette for one appearance (dark or light). Mirrors the
 * `tokens(dark)` factory in the web prototype and the iOS `Palette` struct.
 *
 * [accent] is intentionally a `var`-style field copied via [withAccent] so the
 * Appearance accent picker can override it on a resolved palette.
 */
data class Palette(
    val appBg: Color,
    val windowBg: Color,
    val sidebarBg: Color,
    val surface: Color,
    val surfaceHover: Color,
    val surfaceActive: Color,
    val border: Color,
    val borderStrong: Color,
    val text: Color,
    val text2: Color,
    val text3: Color,
    val text4: Color,
    val accent: Color,
    val accent2: Color,
    val accent3: Color,
    val ok: Color,
    val composerBg: Color,
    val ambient: AmbientStops,
    // Status dots (shared across dark/light in the prototype)
    val statusConnected: Color, // oklch(70% 0.15 155)
    val statusIdle: Color,      // == text4
    val statusTesting: Color,   // oklch(75% 0.15 75)
    val statusError: Color,     // oklch(65% 0.20 25)
    val danger: Color,          // oklch(65% 0.20 25)
    // MARK: Structured-diff tokens
    //
    // The engine deliberately ships NO diff backgrounds: the terminal's are
    // alpha-over-black blends that are only valid over a black terminal. These
    // are the client-side derivation, keyed off the row kind and the word-diff
    // `emph` flag, and they must stay legible under BOTH appearances.
    /** Ground the diff rows are painted on (a code surface, not the chat surface). */
    val diffSurface: Color,
    /** Added-row wash. */
    val diffAddBg: Color,
    /** Removed-row wash. */
    val diffRemoveBg: Color,
    /** Changed WORD inside an added row — the stronger intra-line emphasis. */
    val diffAddEmphBg: Color,
    /** Changed WORD inside a removed row. */
    val diffRemoveEmphBg: Color,
    /** Line-number gutter foreground. */
    val diffGutter: Color,
    /** The dim `⋯` hunk separator and the diff's hairline rules. */
    val diffRule: Color,
    /** True when this palette is the dark appearance. */
    val isDark: Boolean,
) {
    // Inset groups sit above a neutral canvas in both appearances.
    val groupedBackground: Color get() = if (isDark) windowBg else appBg
    val groupedSurface: Color get() = if (isDark) surface else windowBg
    val fieldFill: Color get() = if (isDark) surfaceHover else surfaceActive
    val selection: Color get() = lerp(sidebarBg, accent, 0.10f)

    /** Return a copy with the accent swapped (Appearance accent override). */
    fun withAccent(newAccent: Color): Palette = copy(accent = newAccent)
}

/** The Android tonal ladder uses the same neutrals as the other workspaces. */
object DesignTokens {
    val dark = workspace(dark = true)
    val light = workspace(dark = false)

    private fun workspace(dark: Boolean): Palette {
        fun tone(day: Long, night: Long) = Color(if (dark) night else day)
        val secondary = tone(0xFF515154, 0xFFC2C2C7)
        val muted = tone(0xFF636366, 0xFFB0B0B5)
        val line = tone(0xFFE1E1E5, 0xFF404043)
        val positive = tone(0xFF276A45, 0xFF8CDAA2)
        val negative = tone(0xFFBA1A1A, 0xFFFF958E)
        return Palette(
            appBg = tone(0xFFF2F2F4, 0xFF272729),
            windowBg = tone(0xFFFFFFFF, 0xFF1E1E20),
            sidebarBg = tone(0xFFF8F8FA, 0xFF2B2B2D),
            surface = tone(0xFFF8F8FA, 0xFF2C2C2E),
            surfaceHover = tone(0xFFF2F2F4, 0xFF363638),
            surfaceActive = tone(0xFFE5E5EA, 0xFF414144),
            border = line, borderStrong = tone(0xFF86868B, 0xFF919196),
            text = tone(0xFF1D1D1F, 0xFFF5F5F7),
            text2 = secondary, text3 = muted, text4 = muted,
            accent = Accents.color(Accents.DEFAULT_ID, dark),
            accent2 = tone(0xFF5745A2, 0xFFC6B7FF),
            accent3 = tone(0xFF00696E, 0xFF80D5D9),
            ok = positive,
            composerBg = tone(0xFFFFFFFF, 0xFF2C2C2E),
            ambient = AmbientStops(Color.Transparent, Color.Transparent),
            statusConnected = positive, statusIdle = muted,
            statusTesting = tone(0xFF815500, 0xFFFFB95C),
            statusError = negative, danger = negative,
            diffSurface = tone(0xFFFFFFFF, 0xFF171719),
            diffAddBg = tone(0x2E2DA44E, 0x3326A641),
            diffRemoveBg = tone(0x2ECF222E, 0x33F85149),
            diffAddEmphBg = tone(0x5C2DA44E, 0x6626A641),
            diffRemoveEmphBg = tone(0x5CCF222E, 0x66F85149),
            diffGutter = secondary, diffRule = line, isDark = dark,
        )
    }

    fun palette(isDark: Boolean): Palette = if (isDark) dark else light
}

// MARK: - Accent options (Appearance screen) -------------------------------

/**
 * One of the 6 accent swatches from the prototype's Appearance page.
 * [id] is the original oklch string and doubles as the persisted selection key.
 */
data class AccentOption(
    val id: String,
    val name: String,
    val color: Color,
)

/**
 * The 6 brand accents offered by the Appearance picker.
 *
 * [AccentOption.name] stays the literal zh-Hans copy — this is a plain data
 * object with no `Context`. The real localized text is resolved at the one
 * render site ([com.lingxi.code.settings.AppearancePage]'s `AccentOption.
 * localizedName()`) via `stringResource`, reusing the existing
 * `settings_accent_*` catalog keys.
 */
object Accents {
    val all: List<AccentOption> = listOf(
        AccentOption("oklch(70% 0.18 268)", "靛紫", Color(red = 0.4340f, green = 0.5865f, blue = 1.0000f)),
        AccentOption("oklch(70% 0.18 320)", "玫红", Color(red = 0.8090f, green = 0.4552f, blue = 0.8891f)),
        AccentOption("oklch(72% 0.16 195)", "青蓝", Color(red = 0.0000f, green = 0.7601f, blue = 0.7664f)),
        AccentOption("oklch(72% 0.16 155)", "青绿", Color(red = 0.2085f, green = 0.7571f, blue = 0.4656f)),
        AccentOption("oklch(74% 0.16 75)", "琥珀", Color(red = 0.8960f, green = 0.6013f, blue = 0.0000f)),
        AccentOption("oklch(70% 0.20 30)", "砖红", Color(red = 1.0000f, green = 0.3802f, blue = 0.3010f)),
    )

    /** Preserve the persisted first swatch ID when the default workspace color changes. */
    const val DEFAULT_ID: String = "oklch(70% 0.18 268)"

    fun color(forId: String, dark: Boolean = true): Color {
        val index = all.indexOfFirst { it.id == forId }.takeIf { it >= 0 } ?: 0
        return (if (dark) darkTones else lightTones)[index]
    }

    private val darkTones = listOf(0xFF86BCFF, 0xFFFFB1C8, 0xFF80D5D9, 0xFF8CDAA2, 0xFFFFB95C, 0xFFFFB4AB).map { Color(it) }
    private val lightTones = listOf(0xFF005CBD, 0xFF9A405D, 0xFF00696E, 0xFF276A45, 0xFF815500, 0xFFBA1A1A).map { Color(it) }
}
