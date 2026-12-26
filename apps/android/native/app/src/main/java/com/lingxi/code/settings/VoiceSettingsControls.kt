package com.lingxi.code.settings

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LingXiTheme

/** Keep the value and the effective route in the same scalable, tappable row. */
@Composable
internal fun VoiceChoiceRow(
    label: String,
    options: List<RadioOption>,
    selected: String,
    detail: String? = null,
    needsAttention: Boolean = false,
    onSelect: (String) -> Unit,
) {
    val t = LingXiTheme.palette
    var expanded by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth()) {
        SettingsRow(
            label = label,
            sub = options.firstOrNull { it.value == selected }?.label ?: stringResource(R.string.audio_guide_configuration_title),
            value = detail,
            valueColor = if (needsAttention) t.danger else t.text3,
            chevron = false,
            trailing = { LXIcon(LXIconName.Chevron, size = 20.dp, color = t.text3) },
            onTap = { expanded = true },
        )
        DropdownMenu(expanded, onDismissRequest = { expanded = false }, modifier = Modifier.heightIn(max = 420.dp)) {
            options.forEach { option ->
                val current = option.value == selected
                DropdownMenuItem(
                    modifier = Modifier.semantics { this.selected = current },
                    text = {
                        Column {
                            Text(option.label, color = if (current) t.accent else t.text)
                            option.sub?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = t.text3) }
                        }
                    },
                    trailingIcon = if (current) {{ LXIcon(LXIconName.Check, color = t.accent, size = 18.dp) }} else null,
                    onClick = { expanded = false; onSelect(option.value) },
                )
            }
        }
    }
}

@Composable
internal fun VoiceDisclosureRow(title: String, expanded: Boolean, onToggle: () -> Unit) {
    SettingsRow(
        label = title, isLast = true, chevron = false,
        trailing = {
            Text(stringResource(if (expanded) R.string.audio_settings_collapse else R.string.audio_settings_expand),
                style = MaterialTheme.typography.labelLarge, color = LingXiTheme.palette.text2)
            LXIcon(if (expanded) LXIconName.Chevron else LXIconName.ChevronR, size = 20.dp)
        },
        onTap = onToggle,
    )
}

@Composable
internal fun VoiceSettingsDisclosure(title: String, initiallyOpen: Boolean = false, content: @Composable () -> Unit) {
    var expanded by rememberSaveable { mutableStateOf(initiallyOpen) }
    LaunchedEffect(initiallyOpen) { if (initiallyOpen) expanded = true }
    Column {
        SettingsSection {
            VoiceDisclosureRow(title, expanded) { expanded = !expanded }
        }
        if (expanded) content()
    }
}
