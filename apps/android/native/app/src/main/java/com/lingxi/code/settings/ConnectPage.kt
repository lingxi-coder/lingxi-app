package com.lingxi.code.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.ViewModel
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import com.lingxi.code.account.AccountViewModel
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.secure.AndroidSecureStorageAdapter
import com.lingxi.code.theme.ConfirmDialog
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// Only the packaged channel definitions are shared. Saved IDs and drafts
// must always be loaded for the current account.
private object ConnectCatalog {
    private var cached: List<ConnectChannel>? = null

    @Synchronized
    fun read(assets: android.content.res.AssetManager): List<ConnectChannel> =
        cached ?: assets.open("channels.json").bufferedReader().use {
            connectChannels(it.readText())
        }.also { cached = it }
}

// An Activity-scoped in-memory editor survives rotation. Credentials never
// enter SavedStateHandle, a Bundle, or the retained Activity context.
internal class ConnectEditorModel : ViewModel() {
    var sheet by mutableStateOf<ConnectEditor?>(null)
        private set

    fun open(uid: String?, existing: ConnectChannel?) { sheet = ConnectEditor(uid, existing) }
    fun bindOwner(uid: String?) { sheet?.takeIf { it.uid != uid }?.let(::close) }
    fun close(editor: ConnectEditor) {
        if (sheet !== editor) return
        editor.draft = emptyMap()
        editor.record = null
        sheet = null
    }
    override fun onCleared() { sheet?.let(::close) }
}

internal class ConnectEditor(val uid: String?, val existing: ConnectChannel?) {
    var selected by mutableStateOf(existing)
    var query by mutableStateOf("")
    var record by mutableStateOf<ConnectRecord?>(null)
    var draft by mutableStateOf<Map<String, String>>(emptyMap())

    fun returnToChooser() {
        check(existing == null)
        draft = emptyMap()
        record = null
        selected = null
    }
}

internal fun savedSecretHint(field: String, record: ConnectRecord, draft: Map<String, String>): Int? {
    if (field !in record.saved || !draft[field].isNullOrBlank()) return null
    return if (record.canKeep(field, draft)) R.string.connect_saved else R.string.connect_new_server
}

@Composable
internal fun ConnectPage(model: AccountViewModel = viewModel(), onSheetChanged: (Boolean) -> Unit = {}) {
    val account by model.state.collectAsStateWithLifecycle()
    val uid = account.user?.uid
    val context = LocalContext.current
    val activity = LocalActivity.current as ComponentActivity
    val editor = viewModel<ConnectEditorModel>(activity)
    key(uid) {
        val repository = remember {
            // Connect is device-only. The Keystore key can't follow a restored backup.
            val store = AndroidSecureStorageAdapter(context.noBackupFilesDir.resolve("connect"))
            ConnectRepository(store, uid) { model.state.value.user?.uid == uid }
        }
        var channels by remember { mutableStateOf<List<ConnectChannel>>(emptyList()) }
        var configured by remember { mutableStateOf<Set<String>?>(null) }
        var failed by remember { mutableStateOf(false) }
        var refresh by remember { mutableIntStateOf(0) }
        val sheet = editor.sheet?.takeIf { it.uid == uid }

        LaunchedEffect(refresh) {
            failed = false
            try {
                channels = withContext(Dispatchers.IO) { ConnectCatalog.read(context.assets) }
                configured = repository.list()
            } catch (error: CancellationException) { throw error }
            catch (_: Exception) { failed = true }
        }
        val ids = configured.orEmpty()
        val (added, available) = remember(channels, ids) { channels.partition { it.id in ids } }
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (failed) {
                Text(stringResource(R.string.connect_storage_error), color = LingXiTheme.palette.danger)
                TextButton(onClick = { refresh++ }) { Text(stringResource(R.string.common_retry)) }
            } else if (configured == null) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
            } else {
                val t = LingXiTheme.palette
                SettingsSection(footer = stringResource(R.string.connect_config_only)) {
                    if (added.isEmpty()) {
                        Text(stringResource(R.string.connect_none), modifier = Modifier.padding(16.dp),
                            color = t.text2, style = MaterialTheme.typography.bodyMedium)
                        HorizontalDivider(Modifier.padding(horizontal = 16.dp), thickness = 0.5.dp, color = t.border)
                    }
                    added.forEachIndexed { index, channel ->
                        SettingsRow(
                            label = channel.label, leading = { ChannelMark(channel) },
                            sub = stringResource(R.string.connect_configured),
                            isLast = index == added.lastIndex && available.isEmpty(),
                            modifier = Modifier.testTag("connect.row." + channel.id),
                            onTap = { editor.open(uid, channel) },
                        )
                    }
                    if (available.isNotEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().testTag("connect.add")
                                .clickable(role = Role.Button) { editor.open(uid, null) }
                                .heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            LXIcon(LXIconName.Plus, color = t.accent)
                            Text(stringResource(R.string.connect_add), color = t.accent,
                                style = MaterialTheme.typography.bodyLarge)
                        }
                    }
                }
            }
        }
        if (sheet != null) {
            DisposableEffect(sheet) {
                onSheetChanged(true)
                onDispose {
                    onSheetChanged(false)
                    if (!activity.isChangingConfigurations) editor.close(sheet)
                }
            }
            ConnectSheet(repository, sheet, available, onClose = { editor.close(sheet) }) { channel, removed ->
                configured = if (removed) ids - channel.id else ids + channel.id
                editor.close(sheet)
            }
        }
    }
}

@Composable
private fun ChannelMark(channel: ConnectChannel) {
    val t = LingXiTheme.palette
    Box(
        Modifier.clearAndSetSemantics {}.sizeIn(minWidth = 34.dp, minHeight = 34.dp)
            .background(t.selection, LXRadius.iconTile).padding(5.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(channel.monogram, color = t.text, style = MaterialTheme.typography.labelMedium)
    }
}

private enum class LeaveEditor { Close, ChooseAnother }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ConnectSheet(
    repository: ConnectRepository, editor: ConnectEditor, available: List<ConnectChannel>,
    onClose: () -> Unit, onChanged: (ConnectChannel, Boolean) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val existing = editor.existing
    val channel = editor.selected
    val record = editor.record
    val draft = editor.draft
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf(false) }
    var discard by remember { mutableStateOf<LeaveEditor?>(null) }
    var loadAttempt by remember { mutableIntStateOf(0) }
    val pickerScroll = rememberScrollState()
    val canGoBack = existing == null && channel != null
    fun dirty() = editor.record?.hasChanges(editor.draft) == true
    fun leave(destination: LeaveEditor) {
        discard = null
        if (destination == LeaveEditor.ChooseAnother) {
            failed = false
            editor.returnToChooser()
        } else {
            onClose()
        }
    }
    fun requestLeave(destination: LeaveEditor) {
        if (busy) return
        if (dirty()) discard = destination else leave(destination)
    }
    LaunchedEffect(channel, loadAttempt) {
        if (channel == null || editor.record != null) return@LaunchedEffect
        failed = false
        try {
            val initial = if (existing != null) repository.load(channel) else {
                val values = if ("PORT" in channel.fields) mapOf("PORT" to "8787") else emptyMap()
                ConnectRecord(values, emptySet())
            }
            editor.record = initial
            editor.draft = initial.fields
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { failed = true }
    }

    fun submit(item: ConnectChannel, remove: Boolean) {
        if (busy) return
        busy = true
        failed = false
        scope.launch {
            try {
                if (remove) repository.remove(item.id) else repository.save(item, draft, existing == null)
                onChanged(item, remove)
            } catch (error: CancellationException) { throw error }
            catch (_: Exception) { failed = true }
            finally { busy = false }
        }
    }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { state ->
        if (state == SheetValue.Hidden && (busy || dirty())) {
            if (!busy) discard = LeaveEditor.Close
            false
        } else true
    })
    val t = LingXiTheme.palette
    ModalBottomSheet(onDismissRequest = { requestLeave(LeaveEditor.Close) }, sheetState = sheetState,
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = !canGoBack),
        containerColor = t.groupedBackground, modifier = Modifier.testTag("connect.sheet")) {
        BackHandler(enabled = canGoBack) { requestLeave(LeaveEditor.ChooseAnother) }
        Column(Modifier.fillMaxWidth().imePadding().padding(horizontal = 16.dp).padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                if (canGoBack) {
                    IconButton(onClick = { requestLeave(LeaveEditor.ChooseAnother) }, enabled = !busy,
                        modifier = Modifier.testTag("connect.back")) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.onboarding_back))
                    }
                }
                Text(channel?.label ?: stringResource(R.string.connect_choose),
                    style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f).semantics { heading() })
                if (!canGoBack) {
                    TextButton(onClick = { requestLeave(LeaveEditor.Close) }, enabled = !busy,
                        modifier = Modifier.testTag("connect.close")) {
                        Text(stringResource(R.string.common_close))
                    }
                }
            }
            if (failed) Text(stringResource(R.string.connect_storage_error), color = LingXiTheme.palette.danger)
            if (channel == null) {
                val focus = LocalFocusManager.current
                val matches = available.filter { it.matchesSearch(editor.query) }
                OutlinedTextField(
                    value = editor.query, onValueChange = { editor.query = it },
                    label = { Text(stringResource(R.string.connect_search_channels)) },
                    leadingIcon = { LXIcon(LXIconName.Search, size = 20.dp) },
                    trailingIcon = if (editor.query.isNotEmpty()) {{
                        IconButton(onClick = { editor.query = "" }, modifier = Modifier.testTag("connect.clear")) {
                            LXIcon(LXIconName.X, size = 18.dp, contentDescription = stringResource(R.string.drawer_clear_search_a11y))
                        }
                    }} else null,
                    singleLine = true, shape = LXRadius.field, colors = lingxiOutlinedColors(),
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search),
                    modifier = Modifier.fillMaxWidth().testTag("connect.search"),
                )
                Column(Modifier.fillMaxWidth().weight(1f).clip(LXRadius.card)
                    .background(t.groupedSurface).verticalScroll(pickerScroll)) {
                    if (matches.isEmpty()) {
                        Text(stringResource(R.string.connect_no_results), color = t.text2,
                            style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(16.dp))
                    }
                    matches.forEachIndexed { index, item ->
                        SettingsRow(label = item.label, leading = { ChannelMark(item) },
                            isLast = index == matches.lastIndex, modifier = Modifier.testTag("connect.choose." + item.id),
                            onTap = { focus.clearFocus(); editor.selected = item })
                    }
                }
            } else {
                val initial = record
                if (initial == null && !failed) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                } else {
                    val invalid = if (initial == null) emptyList() else channel.fields.filter { field ->
                        val text = draft[field].orEmpty()
                        !(text.isBlank() && initial.canKeep(field, draft)) && !connectValueValid(field, text, channel.id)
                    }
                    if (initial != null) {
                        val groups = remember(channel) { channel.fieldGroups() }
                        Column(Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState()),
                            verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            Text(stringResource(R.string.connect_config_only), color = t.text2,
                                modifier = Modifier.padding(horizontal = 8.dp), style = MaterialTheme.typography.bodySmall)
                            groups.forEach { group ->
                                group.label?.let { label ->
                                    Text(stringResource(label), color = t.text2, style = MaterialTheme.typography.titleSmall,
                                        modifier = Modifier.padding(horizontal = 8.dp).semantics { heading() })
                                }
                                Column(Modifier.fillMaxWidth().background(t.groupedSurface, LXRadius.card).padding(16.dp),
                                    verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    group.fields.forEach { field ->
                                        ConnectInput(
                                            channel, field, initial, draft, field in invalid, !busy,
                                            last = field == groups.last().fields.last(),
                                        ) { value ->
                                            editor.draft = editor.draft + (field to value)
                                            failed = false
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        if (existing != null) {
                            TextButton(enabled = !busy, onClick = { removing = true }) {
                                Text(stringResource(R.string.settings_parity_remove), color = LingXiTheme.palette.danger)
                            }
                        }
                        Spacer(Modifier.weight(1f))
                        if (busy) {
                            CircularProgressIndicator(Modifier.padding(end = 12.dp).size(18.dp), strokeWidth = 2.dp)
                        }
                        if (initial == null) {
                            TextButton(enabled = !busy, onClick = { loadAttempt++ }) { Text(stringResource(R.string.common_retry)) }
                        } else {
                            Button(onClick = { submit(channel, false) },
                                enabled = !busy && invalid.isEmpty() && (existing == null || dirty()),
                                shape = LXRadius.field, modifier = Modifier.testTag("connect.save")) { Text(stringResource(R.string.common_save)) }
                        }
                    }
                }
            }
        }
    }
    if (removing && channel != null) ConfirmDialog(
        title = channel.label, body = stringResource(R.string.connect_remove_device),
        confirm = stringResource(R.string.settings_parity_remove), destructive = true,
        onConfirm = { removing = false; submit(channel, true) }, onDismiss = { removing = false },
    )
    discard?.let { destination ->
        ConfirmDialog(
            title = channel?.label.orEmpty(), body = stringResource(R.string.connect_discard),
            confirm = stringResource(R.string.connect_discard_action), destructive = true,
            confirmTag = "connect.discard", onConfirm = { leave(destination) }, onDismiss = { discard = null },
        )
    }
}

@Composable
private fun ConnectInput(
    channel: ConnectChannel, field: String, initial: ConnectRecord, draft: Map<String, String>,
    invalid: Boolean, enabled: Boolean, last: Boolean, onChange: (String) -> Unit,
) {
    val secret = connectSecret(field)
    val value = draft[field].orEmpty()
    val badValue = invalid && (field == "PORT" || value.isNotEmpty())
    val hint = when {
        field == "PORT" && invalid -> stringResource(R.string.connect_port_range)
        field == "ALLOW" && channel.id in numericSenderChannels -> stringResource(R.string.connect_numeric_ids)
        badValue -> stringResource(R.string.connect_invalid)
        field in initial.saved -> savedSecretHint(field, initial, draft)?.let { stringResource(it) }
        field == "ALLOW" -> channel.senderHint + " · " + stringResource(R.string.connect_separate)
        field == "ROOMS" -> stringResource(R.string.connect_separate)
        else -> null
    }
    val example = channel.example(field)?.takeUnless { field == "ALLOW" && it == channel.senderHint }
    val wrap = field == "ALLOW" || field == "ROOMS" || field == "SERVER" || field == "USER" || field == "EMAIL"
    OutlinedTextField(
        value = value, enabled = enabled, singleLine = !wrap, maxLines = if (wrap) 3 else 1,
        isError = badValue, onValueChange = onChange,
        label = { Text(stringResource(connectLabel(field, channel.id))) },
        placeholder = if (example != null) {{ Text(example) }} else null,
        supportingText = if (hint != null) {{ Text(hint) }} else null,
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = KeyboardOptions(
            autoCorrectEnabled = false,
            imeAction = if (last) ImeAction.Done else ImeAction.Next,
            keyboardType = when {
                secret -> KeyboardType.Password
                field == "PORT" || field == "PHONE_ID" || field == "PAGE_ID" || field == "ACCOUNT_ID" -> KeyboardType.Number
                field == "SERVER" -> KeyboardType.Uri
                field == "EMAIL" -> KeyboardType.Email
                else -> KeyboardType.Text
            },
        ),
        shape = LXRadius.field, colors = lingxiOutlinedColors(),
        modifier = Modifier.fillMaxWidth().testTag("connect.field." + field),
    )
}

internal fun connectLabel(field: String, channel: String) = when (field) {
    "PORT" -> R.string.connect_port
    "ALLOW" -> when (channel) {
        "weixin" -> R.string.connect_sender_weixin
        "telegram" -> R.string.connect_sender_telegram
        "slack" -> R.string.connect_sender_slack
        "discord" -> R.string.connect_sender_discord
        "imessage" -> R.string.connect_sender_imessage
        "wecom" -> R.string.connect_sender_wecom
        "feishu" -> R.string.connect_sender_feishu
        "lark" -> R.string.connect_sender_lark
        "dingtalk" -> R.string.connect_sender_dingtalk
        "whatsapp" -> R.string.connect_sender_whatsapp
        "messenger" -> R.string.connect_sender_messenger
        "instagram" -> R.string.connect_sender_instagram
        "line" -> R.string.connect_sender_line
        "viber" -> R.string.connect_sender_viber
        "matrix" -> R.string.connect_sender_matrix
        "zulip" -> R.string.connect_sender_zulip
        else -> R.string.connect_allow
    }
    "BOT_TOKEN" -> R.string.connect_bot_token
    "APP_TOKEN" -> R.string.connect_app_token
    "BOT_ID" -> R.string.connect_bot_id
    "SECRET" -> R.string.connect_secret
    "APP_ID" -> R.string.connect_app_id
    "APP_SECRET" -> R.string.connect_app_secret
    "CLIENT_ID" -> R.string.connect_client_id
    "CLIENT_SECRET" -> R.string.connect_client_secret
    "VERIFY_TOKEN" -> R.string.connect_verify_token
    "ACCESS_TOKEN" -> R.string.connect_access_token
    "GRAPH_VERSION" -> R.string.connect_graph_version
    "PHONE_ID" -> R.string.connect_phone_id
    "PAGE_ID" -> R.string.connect_page_id
    "ACCOUNT_ID" -> R.string.connect_account_id
    "CHANNEL_SECRET" -> R.string.connect_channel_secret
    "DESTINATION" -> R.string.connect_destination
    "SERVER" -> R.string.connect_server
    "USER" -> R.string.connect_user
    "ROOMS" -> R.string.connect_rooms
    "EMAIL" -> R.string.connect_email
    "API_KEY" -> R.string.connect_api_key
    else -> error("Unknown channel field")
}
