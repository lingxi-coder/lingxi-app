package com.lingxi.code.conversation

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.ui.graphics.asImageBitmap
import com.lingxi.code.vision.rememberCameraCapture
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalConfiguration
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import com.lingxi.code.model.ModelProviderStatus
import com.lingxi.code.settings.ProviderAccountModelAvailability
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ReasoningSelectionDto
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun SideChatSheet(
    manager: SideChatManager,
    isDark: Boolean,
    onCreate: () -> Unit,
    modelProviderStatuses: List<ModelProviderStatus> = emptyList(),
    onOpenProviderSettings: (String?) -> Unit = {},
    accountRepository: com.lingxi.code.settings.ProviderAccountsRepository? = null,
    accountModelAvailability: List<ProviderAccountModelAvailability> = emptyList(),
) {
    val chats by manager.chats.collectAsState()
    val selected by manager.selected.collectAsState()
    val visible by manager.visible.collectAsState()
    val error by manager.error.collectAsState()
    val creating by manager.isCreating.collectAsState()
    val scope = rememberCoroutineScope()
    var controlsOpen by remember(selected) { mutableStateOf(false) }
    if (!visible) return
    val compactKeyboard = WindowInsets.isImeVisible && LocalConfiguration.current.screenHeightDp < 480
    ModalBottomSheet(onDismissRequest = { manager.visible.value = false }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        dragHandle = if (compactKeyboard) null else { { BottomSheetDefaults.DragHandle() } },
    ) {
        // Material's sheet consumes IME insets. Short windows reserve the remaining height for editing.
        Column(Modifier.fillMaxHeight(if (compactKeyboard) 1f else 0.94f).testTag("side-chat.sheet")) {
            var selectorOpen by remember { mutableStateOf(false) }
            if (!compactKeyboard) TopAppBar(
                title = { Text(selected?.let { stringResource(R.string.side_chat_number, chats.indexOf(it) + 1) }
                    ?: stringResource(R.string.side_chats_title), maxLines = 1,
                    style = MaterialTheme.typography.titleMedium) },
                navigationIcon = {
                    Box {
                        IconButton(onClick = { selectorOpen = true }, enabled = chats.isNotEmpty(), modifier = Modifier.testTag("side-chat.select")) {
                            LXIcon(LXIconName.SideChat, size = 22.dp,
                                contentDescription = stringResource(R.string.side_chats_title))
                        }
                        DropdownMenu(expanded = selectorOpen, onDismissRequest = { selectorOpen = false }) {
                            chats.forEachIndexed { index, entry ->
                                DropdownMenuItem(text = { Text(stringResource(R.string.side_chat_number, index + 1)) },
                                    onClick = { manager.selected.value = entry; selectorOpen = false })
                            }
                        }
                    }
                },
                actions = {
                    IconButton(onClick = onCreate, enabled = !creating, modifier = Modifier.testTag("side-chat.create")) {
                        LXIcon(LXIconName.Plus, size = 22.dp, contentDescription = stringResource(R.string.side_chat_new))
                    }
                    selected?.let { SideChatControls(it, manager, controlsOpen, { controlsOpen = it }) }
                    IconButton(onClick = { manager.visible.value = false }, modifier = Modifier.testTag("side-chat.hide")) {
                        LXIcon(LXIconName.X, size = 22.dp, contentDescription = stringResource(R.string.side_chat_hide))
                    }
                },
                windowInsets = WindowInsets(0, 0, 0, 0),
            )
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(12.dp)) }
            selected?.let { entry ->
                key(entry) {
                    val state by entry.viewModel.state.collectAsState()
                    val closing by entry.closing.collectAsState()
                    val controls by entry.source.controls.collectAsState()
                    val permission by entry.viewModel.pendingPermission.collectAsState()
                    val draft by entry.draft.collectAsState()
                    val attachment by entry.attachment.collectAsState()
                    val rejected by entry.rejected.collectAsState()
                    val onCameraClick = rememberCameraCapture { image ->
                        // Capture belongs to the entry that opened the camera, never the current selector.
                        if (entry in manager.chats.value && !entry.closing.value) {
                            BitmapFactory.decodeByteArray(image.jpegBytes, 0, image.jpegBytes.size)?.let { bitmap ->
                                entry.updateAttachment(ComposerAttachment(
                                    thumb = bitmap.asImageBitmap(), width = image.width, height = image.height,
                                    mediaType = "image/jpeg", base64 = Base64.encodeToString(image.jpegBytes, Base64.NO_WRAP),
                                ))
                            }
                        }
                    }
                    ChatScreen(
                        state = if (closing) state.copy(sessionReady = false) else state,
                        onSend = { entry.submit(it, null) },
                        onSendWithAttachment = { text, image -> entry.submit(text, image) },
                        attachment = attachment,
                        onCameraClick = onCameraClick,
                        onRemoveAttachment = {
                            entry.updateAttachment(null)
                            entry.pendingRestore?.cleared()
                            entry.pendingRestore = null
                        },
                        hasUnsentDraft = rejected.isNotEmpty(),
                        canRestoreUnsentDraft = draft.isEmpty() && attachment == null && state.visualizationChip == null,
                        onRestoreUnsentDraft = entry::restoreRejected,
                        onSendPreflight = { text, attachment -> entry.viewModel.admitComposerSend(text, attachment != null) },
                        onNewChat = { manager.visible.value = false },
                        onSelectModel = entry.viewModel::selectModel,
                        onSelectReasoning = entry.viewModel::selectReasoning,
                        modelProviderStatuses = modelProviderStatuses,
                        onOpenProviderSettings = { id -> manager.visible.value = false; onOpenProviderSettings(id) },
                        accountRepository = accountRepository,
                        accountModelAvailability = accountModelAvailability,
                        isDark = isDark, modifier = Modifier.weight(1f), showTopBar = false, showNewChatControls = false,
                        effectivePermissionMode = controls?.permission?.effective ?: "auto",
                        onOpenPermissionSettings = { controlsOpen = true },
                        draft = draft, onDraftChange = entry::updateDraft,
                        pendingPermission = permission != null,
                        voiceInputSupported = false, voiceConversationSupported = false,
                        onStop = entry.viewModel::cancel,
                        onAnswerQuestion = entry.viewModel::answerQuestion,
                        onCancelQuestion = entry.viewModel::cancelQuestion,
                        onToggleToolCall = entry.viewModel::toggleToolCall,
                        onTogglePlan = entry.viewModel::togglePlanExpanded,
                        onDismissError = entry.viewModel::dismissError,
                        onDismissCommandResult = entry.viewModel::dismissCommandResult,
                    onDismissCompactRejection = entry.viewModel::dismissCompactRejection,
                    )
                    PermissionPromptDialog(state = permission,
                        onApprove = { id, response -> scope.launch { entry.viewModel.approvePermission(id, response) } },
                        onDeny = { id -> scope.launch { entry.viewModel.denyPermission(id) } })
                }
            }
        }
    }
}

@Composable
private fun SideChatControls(entry: SideChatEntry, manager: SideChatManager, open: Boolean, onOpenChange: (Boolean) -> Unit) {
    val controls by entry.source.controls.collectAsState()
    val closing by entry.closing.collectAsState()
    val scope = rememberCoroutineScope()
    Box {
        IconButton(onClick = { onOpenChange(true) }) {
            Icon(Icons.Outlined.MoreHoriz, contentDescription = stringResource(R.string.side_chat_controls), modifier = Modifier.size(22.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { onOpenChange(false) }) {
            controls?.let { current ->
                val state by entry.viewModel.state.collectAsState()
                val canChangePlan = !closing && state.sessionReady && !state.sessionTransitioning && !state.streaming
                DropdownMenuItem(
                    modifier = Modifier.testTag("side-chat.plan"),
                    text = { Text(stringResource(R.string.chat_execution_plan)) },
                    trailingIcon = { Switch(checked = current.planActive, onCheckedChange = null, enabled = canChangePlan) },
                    enabled = canChangePlan,
                    onClick = {
                        onOpenChange(false)
                        scope.launch {
                            runCatching { entry.source.submitClientCommand(ClientCommand.SetPlanMode(enabled = !current.planActive)) }
                                .onFailure { manager.error.value = it.message }
                        }
                    },
                )
                HorizontalDivider()
                current.reasoning.spec.options.forEach { option ->
                    DropdownMenuItem(text = { Text(reasoningLabel(option.selection)) },
                        enabled = current.reasoning.spec.editable && !closing,
                        onClick = { onOpenChange(false); scope.launch {
                            runCatching { entry.source.submitClientCommand(ClientCommand.SetReasoningSelection(option.selection)) }
                                .onFailure { manager.error.value = it.message }
                        } })
                }
                current.permission.options.forEach { option ->
                    DropdownMenuItem(text = { Text(option.mode) }, enabled = option.available && !closing,
                        onClick = { onOpenChange(false); scope.launch {
                            runCatching { entry.source.setPermissionMode(option.mode) }
                                .onFailure { manager.error.value = it.message }
                        } })
                }
                HorizontalDivider()
            }
            DropdownMenuItem(text = { Text(stringResource(if (closing) R.string.side_chat_retry_end else R.string.side_chat_end),
                color = MaterialTheme.colorScheme.error) }, onClick = { onOpenChange(false); manager.end(entry) })
        }
    }
}

private fun reasoningLabel(selection: ReasoningSelectionDto): String = when (selection) {
    is ReasoningSelectionDto.Automatic -> "Automatic"
    is ReasoningSelectionDto.Disabled -> "Thinking off"
    is ReasoningSelectionDto.Enabled -> "Thinking on"
    is ReasoningSelectionDto.Level -> selection.id
    is ReasoningSelectionDto.TokenBudget -> "${selection.tokens} tokens"
}
