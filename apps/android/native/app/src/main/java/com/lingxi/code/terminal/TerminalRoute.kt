/*
 * Copyright (C) 2025 OpenMinis contributors
 * Copyright (C) 2026 LingXi contributors
 * SPDX-License-Identifier: GPL-3.0-only
 */
package com.lingxi.code.terminal

import androidx.compose.foundation.layout.widthIn
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import com.lingxi.code.R

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.KeyboardTab
import androidx.compose.material.icons.automirrored.filled.Backspace
import androidx.compose.material.icons.filled.CleaningServices
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.KeyboardHide
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.terminal.emulator.TerminalEmulator
import com.lingxi.code.terminal.view.TerminalInputView
import com.lingxi.code.terminal.view.TerminalNativeView
import com.lingxi.code.terminal.view.rememberTerminalInputController
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.lingxiOutlinedColors

private val TerminalBackground = Color.Black
private val TerminalForeground = Color(0xffd4d4d4)
private val TerminalAccent = Color(0xff34c759)
private val AccessoryBackground = Color(0xff1f1f1f)
private val KeyBackground = Color(0xff404040)

@Composable
fun TerminalRoute(
    args: TerminalRouteArgs,
    instanceKey: String,
    launchGeneration: Int,
    gateway: TerminalSessionGateway,
    onBack: () -> Unit,
    onOpenUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
    viewModel: TerminalViewModel = viewModel(
        key = "terminal:$instanceKey",
        factory = TerminalViewModel.Factory(args, gateway),
    ),
) {
    val state by viewModel.uiState.collectAsState()
    val emulator = viewModel.emulator
    val currentOpenUrl by rememberUpdatedState(onOpenUrl)

    LaunchedEffect(viewModel, launchGeneration) {
        viewModel.acceptLaunch(launchGeneration, args.initCommand)
        viewModel.dispatch(TerminalAction.Start)
    }
    DisposableEffect(viewModel) {
        emulator.onOpenUrl = { viewModel.dispatch(TerminalAction.OpenUrl(it)); currentOpenUrl(it) }
        onDispose {
            emulator.onOpenUrl = null
        }
    }
    BackHandler { onBack() }

    TerminalScreen(
        state = state.copy(title = emulator.title.ifBlank { state.title }),
        emulator = emulator,
        onAction = { action ->
            if (action == TerminalAction.Close) onBack()
            if (action is TerminalAction.OpenUrl) onOpenUrl(action.url)
            viewModel.dispatch(action)
        },
        modifier = modifier,
    )
}

@Composable
fun TerminalScreen(
    state: TerminalUiState,
    emulator: TerminalEmulator,
    onAction: (TerminalAction) -> Unit,
    modifier: Modifier = Modifier,
) {
    state.commandDraft?.let { draft ->
        AlertDialog(
            onDismissRequest = { onAction(TerminalAction.DismissCommand) },
            title = { Text(stringResource(R.string.terminal_review_command)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.workspace_browser_current_folder) + ": " + state.args.cwd)
                    OutlinedTextField(value = draft, onValueChange = { onAction(TerminalAction.EditCommand(it)) },
                        label = { Text(stringResource(R.string.terminal_command)) },
                        colors = lingxiOutlinedColors())
                }
            },
            confirmButton = { TextButton(enabled = state.connectionState == TerminalConnectionState.CONNECTED && draft.isNotBlank(), onClick = { onAction(TerminalAction.ConfirmCommand) }) { Text(stringResource(R.string.terminal_run)) } },
            dismissButton = { TextButton(onClick = { onAction(TerminalAction.DismissCommand) }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }
    val input = rememberTerminalInputController()
    val send: (ByteArray) -> Unit = {
        emulator.scrollOffset = 0
        onAction(TerminalAction.SendBytes(it))
    }

    LaunchedEffect(state.keyboardVisible) {
        if (state.keyboardVisible) input.showKeyboard() else input.hideKeyboard()
    }

    val barHeight = maxOf(56.dp, (44 * LocalDensity.current.fontScale).dp)
    Box(modifier.fillMaxSize().background(TerminalBackground)) {
        Column(
            Modifier.fillMaxSize()
                .windowInsetsPadding(WindowInsets.systemBars)
                .imePadding()
                .padding(top = barHeight, bottom = 48.dp),
        ) {
            TerminalNativeView(
                emulator = emulator,
                onResize = { columns, rows ->
                    emulator.resize(columns, rows)
                    onAction(TerminalAction.Resize(columns, rows))
                },
                onTap = { onAction(TerminalAction.ToggleKeyboard) },
                onOpenUrl = { onAction(TerminalAction.OpenUrl(it)) },
                modifier = Modifier.fillMaxSize(),
            )
            TerminalInputView(
                onInput = send,
                applicationCursorKeys = emulator.applicationCursorKeys,
                controller = input,
                modifier = Modifier.size(1.dp),
            )
        }

        TerminalTopBar(
            title = state.title,
            connection = state.connectionState,
            onClose = { onAction(TerminalAction.Close) },
            onClear = {
                emulator.reset()
                onAction(TerminalAction.Clear)
            },
            modifier = Modifier.align(Alignment.TopCenter)
                .windowInsetsPadding(WindowInsets.systemBars).height(barHeight),
        )
        TerminalAccessoryBar(
            ctrlActive = state.ctrlActive,
            keyboardVisible = state.keyboardVisible,
            appCursor = emulator.applicationCursorKeys,
            onAction = onAction,
            modifier = Modifier.align(Alignment.BottomCenter)
                .imePadding()
                .windowInsetsPadding(WindowInsets.navigationBars),
        )
        state.errorMessage?.let {
            Text(
                text = it,
                color = MaterialTheme.colorScheme.onErrorContainer,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.align(Alignment.TopCenter)
                    .windowInsetsPadding(WindowInsets.systemBars)
                    .padding(horizontal = 16.dp)
                    .padding(top = barHeight + 2.dp)
                    .background(MaterialTheme.colorScheme.errorContainer, LXRadius.field)
                    .padding(8.dp),
            )
        }
    }
}

@Composable
private fun TerminalTopBar(
    title: String,
    connection: TerminalConnectionState,
    onClose: () -> Unit,
    onClear: () -> Unit,
    modifier: Modifier,
) {
    Row(
        modifier.fillMaxWidth().background(TerminalBackground).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RoundIcon(Icons.Default.Close, stringResource(R.string.terminal_close), onClose)
        Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(title, color = TerminalForeground, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                stringResource(when (connection) {
                    TerminalConnectionState.IDLE -> R.string.terminal_status_idle
                    TerminalConnectionState.CONNECTING -> R.string.terminal_status_connecting
                    TerminalConnectionState.CONNECTED -> R.string.terminal_status_connected
                    TerminalConnectionState.FAILED -> R.string.terminal_status_failed
                    TerminalConnectionState.CLOSED -> R.string.terminal_status_closed
                }),
                color = if (connection == TerminalConnectionState.CONNECTED) TerminalAccent else Color(0xffb0b0b5),
                maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        RoundIcon(Icons.Default.CleaningServices, stringResource(R.string.terminal_clear), onClear, TerminalAccent)
    }
}

@Composable
private fun RoundIcon(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
    tint: Color = TerminalForeground,
) {
    Box(
        Modifier.size(48.dp).clip(CircleShape).clickable(onClick = onClick)
            .padding(6.dp).background(KeyBackground, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, description, tint = tint, modifier = Modifier.size(18.dp))
    }
}

@Composable
private fun TerminalAccessoryBar(
    ctrlActive: Boolean,
    keyboardVisible: Boolean,
    appCursor: Boolean,
    onAction: (TerminalAction) -> Unit,
    modifier: Modifier,
) {
    val send = { bytes: ByteArray -> onAction(TerminalAction.SendBytes(bytes)) }
    val arrow = { direction: Char ->
        send(if (appCursor) "\u001bO$direction".toByteArray() else "\u001b[$direction".toByteArray())
    }
    Row(
        modifier.fillMaxWidth().height(48.dp).background(AccessoryBackground)
            .horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TerminalKey(stringResource(if (keyboardVisible) R.string.terminal_dismiss_keyboard else R.string.terminal_show_keyboard), if (keyboardVisible) Icons.Default.KeyboardHide else Icons.Default.Keyboard) {
            onAction(TerminalAction.ToggleKeyboard)
        }
        TerminalKey("Esc") { send(byteArrayOf(0x1b)) }
        TerminalKey("Tab", Icons.AutoMirrored.Filled.KeyboardTab) { send(byteArrayOf(9)) }
        TerminalKey("Enter") { send(byteArrayOf(0x0d)) }
        TerminalKey("Ctrl", active = ctrlActive) { onAction(TerminalAction.ToggleCtrl) }
        TerminalKey("↑", Icons.Default.KeyboardArrowUp) { arrow('A') }
        TerminalKey("↓", Icons.Default.KeyboardArrowDown) { arrow('B') }
        TerminalKey("←", Icons.AutoMirrored.Filled.KeyboardArrowLeft) { arrow('D') }
        TerminalKey("→", Icons.AutoMirrored.Filled.KeyboardArrowRight) { arrow('C') }
        TerminalKey("C-c") { send(byteArrayOf(3)) }
        TerminalKey("C-d") { send(byteArrayOf(4)) }
        TerminalKey("⌫", Icons.AutoMirrored.Filled.Backspace) { send(byteArrayOf(0x7f)) }
    }
}

@Composable
private fun TerminalKey(
    label: String,
    icon: ImageVector? = null,
    active: Boolean = false,
    onClick: () -> Unit,
) {
    Row(
        Modifier.height(48.dp).widthIn(min = 48.dp).clip(LXRadius.field)
            .clickable(onClick = onClick).padding(vertical = 4.dp)
            .background(if (active) MaterialTheme.colorScheme.primary else KeyBackground, LXRadius.field)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        icon?.let { Icon(it, null, tint = TerminalAccent, modifier = Modifier.size(13.dp)) }
        Text(label, color = if (active) MaterialTheme.colorScheme.onPrimary else TerminalAccent, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
    }
}
