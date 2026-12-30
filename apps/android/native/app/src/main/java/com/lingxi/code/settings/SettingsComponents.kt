package com.lingxi.code.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.LocalControlLabel
import com.lingxi.code.theme.LXFont
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.lingxiOutlinedColors

/** Shared native settings surfaces, with scalable rows and accessible controls. */
@Composable
fun SettingsSection(
    modifier: Modifier = Modifier, label: String? = null,
    footer: String? = null, content: @Composable () -> Unit,
) {
    val t = LingXiTheme.palette
    Column(modifier.fillMaxWidth().padding(bottom = 22.dp)) {
        if (label != null) Text(label, color = t.text2,
            style = MaterialTheme.typography.titleSmall,
            modifier = Modifier.semantics { heading() }.padding(horizontal = 16.dp).padding(bottom = 8.dp))
        Surface(color = t.groupedSurface,
            shape = LXRadius.card) {
            Column(Modifier.fillMaxWidth()) { content() }
        }
        if (footer != null) Text(footer, color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(horizontal = 16.dp).padding(top = 8.dp))
    }
}

@Composable
fun SettingsRow(
    label: String, modifier: Modifier = Modifier,
    icon: LXIconName? = null, iconColor: Color? = null,
    sub: String? = null, value: String? = null, valueColor: Color? = null,
    chevron: Boolean = true, danger: Boolean = false, isLast: Boolean = false,
    onTap: (() -> Unit)? = null, leading: (@Composable () -> Unit)? = null, trailing: (@Composable () -> Unit)? = null,
) {
    val t = LingXiTheme.palette
    Column(modifier.fillMaxWidth()) {
        Surface(color = Color.Transparent, contentColor = t.text) {
            // Keep values with the text instead of squeezing the title between
            // a value and an accessory when Android's large fonts are enabled.
            ListItem(
                headlineContent = { Text(label, color = if (danger) t.danger else t.text) },
                supportingContent = if (sub != null || value != null) {{
                    Column {
                        sub?.let { Text(it, color = t.text2, style = MaterialTheme.typography.bodySmall) }
                        value?.let { Text(it, color = valueColor ?: t.text2) }
                    }
                }} else null,
                leadingContent = leading ?: icon?.let {{ LXIcon(it, color = iconColor ?: t.text2) }},
                trailingContent = if (trailing != null || (chevron && onTap != null)) {{
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        CompositionLocalProvider(LocalControlLabel provides label) { trailing?.invoke() }
                        if (chevron && onTap != null) LXIcon(LXIconName.ChevronR, size = 18.dp, color = t.text3)
                    }
                }} else null,
                colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                modifier = Modifier.fillMaxWidth().then(if (onTap != null) Modifier.clickable(role = Role.Button, onClick = onTap) else Modifier),
            )
        }
        if (!isLast) HorizontalDivider(color = t.border, thickness = 0.5.dp,
            modifier = Modifier.padding(start = if (icon != null || leading != null) 56.dp else 16.dp, end = 16.dp))
    }
}

data class RadioOption(val value: String, val label: String, val sub: String? = null)

@Composable
fun RadioList(options: List<RadioOption>, selected: String, onSelect: (String) -> Unit,
    modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth().selectableGroup()) {
        options.forEach { option ->
            Row(verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .background(if (selected == option.value) LingXiTheme.palette.selection else Color.Transparent)
                    .selectable(
                    selected = selected == option.value, role = Role.RadioButton,
                    onClick = { onSelect(option.value) }).padding(horizontal = 16.dp, vertical = 8.dp)) {
                Column(Modifier.weight(1f).padding(vertical = 4.dp)) {
                    Text(option.label, style = MaterialTheme.typography.bodyLarge)
                    option.sub?.let { Text(it, style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant) }
                }
                Box(Modifier.width(32.dp), contentAlignment = Alignment.CenterEnd) {
                    if (selected == option.value) LXIcon(LXIconName.Check, size = 20.dp, color = LingXiTheme.palette.accent)
                }
            }
        }
    }
}

@Composable
fun Blurb(text: String, modifier: Modifier = Modifier) {
    Text(text, color = LingXiTheme.palette.text2, style = MaterialTheme.typography.bodyMedium,
        modifier = modifier.fillMaxWidth().padding(bottom = 16.dp))
}

@Composable
fun DashedAddButton(title: String, modifier: Modifier = Modifier, onClick: () -> Unit = {}) {
    FilledTonalButton(onClick, modifier.fillMaxWidth().heightIn(min = 48.dp), shape = LXRadius.field) {
        LXIcon(LXIconName.Plus, color = LocalContentColor.current)
        Spacer(Modifier.width(8.dp))
        Text(title)
    }
}

@Composable
internal fun SettingsSearchField(query: String, onChange: (String) -> Unit, modifier: Modifier = Modifier) {
    OutlinedTextField(
        value = query,
        onValueChange = onChange,
        label = { Text(settingsLabel("Search settings")) },
        leadingIcon = { LXIcon(LXIconName.Search, size = 20.dp) },
        trailingIcon = if (query.isNotEmpty()) {{
            IconButton(onClick = { onChange("") }) {
                LXIcon(LXIconName.X, size = 18.dp, contentDescription = stringResource(R.string.drawer_clear_search_a11y))
            }
        }} else null,
        singleLine = true,
        shape = LXRadius.field,
        modifier = modifier.fillMaxWidth(),
        colors = lingxiOutlinedColors(),
    )
}

@Composable
fun SettingsField(value: String, onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier, placeholder: String = "", mono: Boolean = true) {
    OutlinedTextField(value, onValueChange, modifier.fillMaxWidth(),
        placeholder = { Text(placeholder) }, singleLine = true,
        textStyle = MaterialTheme.typography.bodyLarge.copy(fontFamily = if (mono) LXFont.mono else LXFont.ui),
        colors = lingxiOutlinedColors())
}

/**
 * A self-contained toggle seeded with [seed]. Used for the prototype's
 * `.constant(...)`/local-only demo switches (auto-suggest, auto-start, per-tool
 * permissions) that have no store binding — they flip locally for fidelity but
 * are not persisted, matching the iOS shell.
 */
@Composable
fun LocalToggle(seed: Boolean, enabled: Boolean = true) {
    var on by remember { mutableStateOf(seed) }
    com.lingxi.code.components.LXToggle(checked = on, onCheckedChange = { on = it }, enabled = enabled)
}

/** Field labels and hints share Material's readable type scale. */
@Composable
fun FieldLabel(text: String, modifier: Modifier = Modifier) {
    Text(text, color = LingXiTheme.palette.text2, style = MaterialTheme.typography.labelLarge,
        modifier = modifier.fillMaxWidth().padding(bottom = 8.dp))
}

@Composable
fun FieldHint(text: String, modifier: Modifier = Modifier) {
    Text(text, color = LingXiTheme.palette.text2, style = MaterialTheme.typography.bodySmall,
        modifier = modifier.fillMaxWidth().padding(top = 4.dp, bottom = 16.dp))
}
