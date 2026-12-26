package com.lingxi.code.settings

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.components.LXToggle
import com.lingxi.code.conversation.ConversationSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private data class PermissionModeChoice(val id: String, val label: String, val detail: String)

/** Plan is session state. Leave the persisted permission choice to the radio list. */
@Composable
internal fun SessionPlanControl(source: ConversationSource, active: Boolean, enabled: Boolean) {
    val scope = rememberCoroutineScope()
    var pending by remember(source) { mutableStateOf(false) }
    var failure by remember(source, active) { mutableStateOf<String?>(null) }
    SettingsSection(footer = failure) {
        SettingsRow(
            label = stringResource(R.string.chat_execution_plan),
            isLast = true,
            trailing = {
                LXToggle(
                    checked = active,
                    enabled = enabled && !pending,
                    modifier = Modifier.testTag("chat.plan"),
                    onCheckedChange = { requested ->
                        pending = true
                        failure = null
                        scope.launch {
                            try {
                                source.submitClientCommand(ClientCommand.SetPlanMode(enabled = requested))
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (error: Exception) {
                                failure = error.message ?: error.toString()
                            } finally {
                                pending = false
                            }
                        }
                    },
                )
            },
        )
    }
}

@Composable
fun PermissionModePage(
    selected: String,
    effective: String,
    error: String? = null,
    onSelect: (String) -> Unit,
) {
    val choices = listOf(
        PermissionModeChoice("default", stringResource(R.string.settings_permission_mode_default), stringResource(R.string.settings_permission_mode_default_detail)),
        PermissionModeChoice("acceptEdits", stringResource(R.string.settings_permission_mode_accept_edits), stringResource(R.string.settings_permission_mode_accept_edits_detail)),
        PermissionModeChoice("auto", stringResource(R.string.settings_permission_mode_auto), stringResource(R.string.settings_permission_mode_auto_detail)),
        PermissionModeChoice("dontAsk", stringResource(R.string.settings_permission_mode_dont_ask), stringResource(R.string.settings_permission_mode_dont_ask_detail)),
        PermissionModeChoice("bypassPermissions", stringResource(R.string.settings_permission_mode_bypass), stringResource(R.string.settings_permission_mode_bypass_detail)),
    )
    var pending by remember { mutableStateOf<String?>(null) }
    SettingsSection(
        label = stringResource(R.string.settings_permission_mode_title),
        footer = stringResource(R.string.settings_permission_mode_footer),
    ) {
        RadioList(
            options = choices.map { RadioOption(it.id, it.label, it.detail) },
            selected = selected,
            onSelect = { id ->
                if (id == "dontAsk" || id == "bypassPermissions") pending = id else onSelect(id)
            },
        )
        if (!error.isNullOrBlank()) {
            Text(error)
        }
    }
    if (effective != selected) {
        Text(stringResource(R.string.settings_permission_mode_effective_fmt, effective))
    }
    pending?.let { mode ->
        AlertDialog(
            onDismissRequest = { pending = null },
            title = { Text(stringResource(R.string.settings_permission_mode_confirm_title)) },
            text = { Text(stringResource(R.string.settings_permission_mode_confirm_detail)) },
            confirmButton = {
                TextButton(onClick = { pending = null; onSelect(mode) }) {
                    Text(stringResource(R.string.settings_permission_mode_confirm))
                }
            },
            dismissButton = {
                TextButton(onClick = { pending = null }) {
                    Text(stringResource(R.string.settings_cancel))
                }
            },
        )
    }
}
