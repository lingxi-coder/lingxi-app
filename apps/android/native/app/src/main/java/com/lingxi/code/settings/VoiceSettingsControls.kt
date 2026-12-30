package com.lingxi.code.settings

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LingXiTheme

@Composable
internal fun VoiceSection(
    title: String, icon: LXIconName, content: @Composable () -> Unit,
) {
    val t = LingXiTheme.palette
    Row(
        Modifier.semantics(mergeDescendants = true) { heading() }
            .padding(horizontal = 16.dp).padding(bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LXIcon(icon, size = 18.dp, color = t.accent)
        Text(title, color = t.text, style = MaterialTheme.typography.titleSmall)
    }
    SettingsSection(content = content)
}

/** Short choices line up on the right. A long account name gets its own line. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun VoiceChoiceRow(
    label: String,
    options: List<RadioOption>,
    selected: String,
    detail: String? = null,
    needsAttention: Boolean = false,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
    onSelect: (String) -> Unit,
) {
    val t = LingXiTheme.palette
    var expanded by remember { mutableStateOf(false) }
    val value = options.firstOrNull { it.value == selected }?.label
        ?: stringResource(R.string.settings_voice_unavailable_short)
    Box(Modifier.fillMaxWidth()) {
        Row(
            modifier.fillMaxWidth().heightIn(min = 52.dp)
                .clickable(enabled = enabled, role = Role.Button) { expanded = true }
                .padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                FlowRow(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(label, style = MaterialTheme.typography.bodyLarge, color = if (enabled) t.text else t.text3,
                        modifier = Modifier.padding(end = 12.dp))
                    Text(value, style = MaterialTheme.typography.bodyLarge, color = if (enabled) t.text2 else t.text3)
                }
                if (!detail.isNullOrBlank() && detail != value) {
                    Text(detail, style = MaterialTheme.typography.bodySmall, color = if (needsAttention) t.danger else t.text2)
                }
            }
            if (enabled) LXIcon(LXIconName.Chevron, size = 18.dp, color = t.text3)
        }
        DropdownMenu(expanded && enabled, onDismissRequest = { expanded = false }, modifier = Modifier.heightIn(max = 420.dp)) {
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
                    onClick = { expanded = false; if (!current) onSelect(option.value) },
                )
            }
        }
    }
    HorizontalDivider(color = t.border, thickness = 0.5.dp, modifier = Modifier.padding(horizontal = 16.dp))
}

@Composable
internal fun VoiceDisclosureRow(title: String, expanded: Boolean, detail: String? = null, onToggle: () -> Unit) {
    val action = stringResource(if (expanded) R.string.audio_settings_collapse else R.string.audio_settings_expand)
    SettingsRow(
        label = title, sub = detail, isLast = !expanded, chevron = false,
        modifier = Modifier.semantics { onClick(label = action, action = null) },
        trailing = {
            LXIcon(if (expanded) LXIconName.Chevron else LXIconName.ChevronR, size = 18.dp, color = LingXiTheme.palette.text3)
        },
        onTap = onToggle,
    )
}

@Composable
internal fun VoiceSettingsDisclosure(
    title: String,
    initiallyOpen: Boolean = false,
    detail: String? = null,
    footer: String? = null,
    content: @Composable () -> Unit,
) {
    var expanded by rememberSaveable { mutableStateOf(initiallyOpen) }
    LaunchedEffect(initiallyOpen) { if (initiallyOpen) expanded = true }
    SettingsSection(footer = footer.takeIf { expanded }) {
        VoiceDisclosureRow(title, expanded, detail) { expanded = !expanded }
        if (expanded) content()
    }
}
