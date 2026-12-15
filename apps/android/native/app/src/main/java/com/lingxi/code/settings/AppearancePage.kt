package com.lingxi.code.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.selection.selectable
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextAlign
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.messageTextStyle
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.Accents
import com.lingxi.code.theme.AppearancePrefs
import com.lingxi.code.theme.AppearanceStore
import com.lingxi.code.theme.Density
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.ThemeMode
import com.lingxi.code.theme.onTone
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

/**
 * Appearance page — the live theme switchboard. Reads the resolved palette from
 * the [LingXiTheme] CompositionLocal and writes every choice straight to the
 * DataStore-backed [store]; because `MainActivity` collects the same store and
 * feeds it back into [LingXiTheme], theme / accent / density / text-size update
 * the whole app instantly and persist across launches (the Android analog of the
 * iOS `@AppStorage`-backed `AppState`).
 *
 * @param isDark the currently-resolved appearance (so the theme radio reflects
 *   the live state even when the mode is "system").
 * @param accentId the persisted accent id (drives the grid's checkmark).
 */
@Composable
fun AppearancePage(
    store: AppearanceStore,
    isDark: Boolean,
    accentId: String,
) {
    val t = LingXiTheme.palette
    val scope = rememberCoroutineScope()
    val prefs by store.prefs.collectAsState(initial = AppearancePrefs())

    Column(Modifier.fillMaxWidth()) {
        // 主题 ---------------------------------------------------------------
        SettingsSection(label = stringResource(R.string.settings_section_theme)) {
            RadioList(
                options = listOf(
                    RadioOption("system", stringResource(R.string.settings_appearance_system),
                        stringResource(R.string.settings_appearance_system_sub)),
                    RadioOption(
                        "light",
                        stringResource(R.string.settings_appearance_light),
                        stringResource(R.string.settings_appearance_light_sub),
                    ),
                    RadioOption(
                        "dark",
                        stringResource(R.string.settings_appearance_dark),
                        stringResource(R.string.settings_appearance_dark_sub),
                    ),
                ),
                selected = prefs.themeMode.raw,
                onSelect = { v ->
                    scope.launch { store.setThemeMode(ThemeMode.from(v)) }
                },
            )
        }

        // 强调色 -------------------------------------------------------------
        SettingsSection(label = stringResource(R.string.settings_section_accent_color)) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(t.surface),
            ) {
                AccentGrid(
                    selectedId = accentId,
                    onSelect = { id -> scope.launch { store.setAccent(id) } },
                    modifier = Modifier.padding(14.dp),
                )
            }
        }

        // 密度 ---------------------------------------------------------------
        SettingsSection(label = stringResource(R.string.settings_section_density)) {
            RadioList(
                options = listOf(
                    RadioOption(
                        Density.Compact.raw,
                        stringResource(R.string.settings_density_compact),
                        stringResource(R.string.settings_density_compact_sub),
                    ),
                    RadioOption(
                        Density.Comfortable.raw,
                        stringResource(R.string.settings_density_comfortable),
                        stringResource(R.string.settings_density_comfortable_sub),
                    ),
                    RadioOption(
                        Density.Spacious.raw,
                        stringResource(R.string.settings_density_spacious),
                        stringResource(R.string.settings_density_spacious_sub),
                    ),
                ),
                selected = prefs.density.raw,
                onSelect = { v -> scope.launch { store.setDensity(Density.from(v)) } },
            )
        }

        // 字号 (live preview) -------------------------------------------------
        val fontSize = prefs.fontSize
        val fontLabel = stringResource(R.string.settings_section_font_size)
        SettingsSection(
            label = fontLabel,
            footer = stringResource(R.string.settings_font_size_footer_fmt, fontSize.roundToInt()),
        ) {
            Column(
                verticalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 16.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("A", modifier = Modifier.clearAndSetSemantics {}, color = t.text4, style = androidx.compose.material3.MaterialTheme.typography.labelSmall)
                    Slider(
                        value = fontSize,
                        onValueChange = { v -> scope.launch { store.setFontSize(v.roundToInt().toFloat()) } },
                        valueRange = 13f..19f,
                        steps = 5, // 13..19 inclusive → 7 stops → 5 interior steps
                        colors = SliderDefaults.colors(
                            thumbColor = t.accent,
                            activeTrackColor = t.accent,
                            inactiveTrackColor = t.surfaceActive,
                        ),
                        modifier = Modifier.weight(1f).semantics {
                            contentDescription = fontLabel
                            stateDescription = fontSize.roundToInt().toString()
                        },
                    )
                    Text("A", modifier = Modifier.clearAndSetSemantics {}, color = t.text4, style = androidx.compose.material3.MaterialTheme.typography.titleMedium)
                }
                Text(
                    text = stringResource(R.string.settings_font_size_preview_android),
                    color = t.text,
                    style = messageTextStyle(fontSize),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(LXRadius.bubble)
                        .background(t.surfaceHover)
                        .padding(horizontal = 18.dp, vertical = 12.dp),
                )
            }
        }
    }
}

/** The 6-swatch accent grid — selection uses a contrasting checkmark. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AccentGrid(
    selectedId: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val t = LingXiTheme.palette
    val columns = if (LocalDensity.current.fontScale >= 1.5f) 2 else 3
    FlowRow(
        modifier = modifier.fillMaxWidth(), maxItemsInEachRow = columns,
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Accents.all.forEach { a ->
            val selected = selectedId == a.id
            Column(
                modifier = Modifier.weight(1f).selectable(selected = selected, role = Role.RadioButton, onClick = { onSelect(a.id) }),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                val swatch = Accents.color(a.id, t.isDark)
                Box(
                    modifier = Modifier.size(34.dp).background(swatch, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) LXIcon(LXIconName.Check, size = 18.dp, color = t.onTone(swatch), stroke = 2.5f)
                }
                Text(
                    a.localizedName(),
                    color = if (selected) t.accent else t.text2,
                    textAlign = TextAlign.Center,
                    style = androidx.compose.material3.MaterialTheme.typography.labelMedium,
                )
            }
        }
    }
}

/**
 * [Accents.all]'s [com.lingxi.code.theme.AccentOption.name] stays the literal
 * zh-Hans copy on the model (see its doc); this `id`-keyed lookup resolves
 * the real localized text, reusing the existing `settings_accent_*` keys.
 */
@Composable
private fun com.lingxi.code.theme.AccentOption.localizedName(): String = when (id) {
    Accents.DEFAULT_ID -> stringResource(R.string.settings_badge_default)
    "oklch(70% 0.18 320)" -> stringResource(R.string.settings_accent_rose)
    "oklch(72% 0.16 195)" -> stringResource(R.string.settings_accent_cyan)
    "oklch(72% 0.16 155)" -> stringResource(R.string.settings_accent_teal)
    "oklch(74% 0.16 75)" -> stringResource(R.string.settings_accent_amber)
    "oklch(70% 0.20 30)" -> stringResource(R.string.settings_accent_brick)
    else -> name
}
