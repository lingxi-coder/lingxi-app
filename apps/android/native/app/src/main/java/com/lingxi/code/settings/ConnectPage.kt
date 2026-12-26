package com.lingxi.code.settings

import androidx.compose.foundation.layout.*
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.lifecycle.ViewModel
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import com.lingxi.code.account.AccountViewModel
import com.lingxi.code.components.LXIconName
import com.lingxi.code.secure.AndroidSecureStorageAdapter
import com.lingxi.code.theme.ConfirmDialog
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
    var record by mutableStateOf<ConnectRecord?>(null)
    var draft by mutableStateOf<Map<String, String>>(emptyMap())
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
                if (available.isNotEmpty()) {
                    Button(
                        onClick = { editor.open(uid, null) },
                        modifier = Modifier.align(Alignment.End).testTag("connect.add"),
                    ) { Text(stringResource(R.string.connect_add)) }
                }
                SettingsSection(footer = stringResource(R.string.connect_config_only)) {
                    if (added.isEmpty()) {
                        Text(stringResource(R.string.connect_none), modifier = Modifier.padding(20.dp),
                            color = LingXiTheme.palette.text3)
                    }
                    added.forEachIndexed { index, channel ->
                        SettingsRow(
                            label = channel.label, icon = LXIconName.Message,
                            sub = stringResource(R.string.connect_configured), isLast = index == added.lastIndex,
                            modifier = Modifier.testTag("connect.row." + channel.id),
                            onTap = { editor.open(uid, channel) },
                        )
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
    var discard by remember { mutableStateOf(false) }
    var loadAttempt by remember { mutableIntStateOf(0) }
    fun dirty() = editor.record?.hasChanges(editor.draft) == true
    fun close() {
        if (!busy) {
            if (dirty()) discard = true else onClose()
        }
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
            if (!busy) discard = true
            false
        } else true
    })
    ModalBottomSheet(onDismissRequest = ::close, sheetState = sheetState,
        containerColor = LingXiTheme.palette.surface, modifier = Modifier.testTag("connect.sheet")) {
        Column(Modifier.fillMaxWidth().imePadding().padding(horizontal = 20.dp).padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(channel?.label ?: stringResource(R.string.connect_choose),
                    style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
                TextButton(onClick = ::close, enabled = !busy) { Text(stringResource(R.string.common_close)) }
            }
            if (failed) Text(stringResource(R.string.connect_storage_error), color = LingXiTheme.palette.danger)
            if (channel == null) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    available.forEachIndexed { index, item ->
                        SettingsRow(label = item.label, icon = LXIconName.Message,
                            isLast = index == available.lastIndex, modifier = Modifier.testTag("connect.choose." + item.id),
                            onTap = { editor.selected = item })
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
                    if (initial != null) Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(stringResource(R.string.connect_config_only), color = LingXiTheme.palette.text3,
                            style = MaterialTheme.typography.bodySmall)
                        channel.fields.forEach { field ->
                            val secret = connectSecret(field)
                            val value = draft[field].orEmpty()
                            val badValue = field in invalid && (field == "PORT" || value.isNotEmpty())
                            val hint = when {
                                field == "PORT" && field in invalid -> stringResource(R.string.connect_port_range)
                                field == "ALLOW" && channel.id in numericSenderChannels -> stringResource(R.string.connect_numeric_ids)
                                badValue -> stringResource(R.string.connect_invalid)
                                field in initial.saved -> savedSecretHint(field, initial, draft)?.let { stringResource(it) }
                                field == "ALLOW" -> channel.senderHint + " · " + stringResource(R.string.connect_separate)
                                field == "ROOMS" -> stringResource(R.string.connect_separate)
                                else -> null
                            }
                            OutlinedTextField(
                                value = value, enabled = !busy, singleLine = true, isError = badValue,
                                onValueChange = { editor.draft = editor.draft + (field to it); failed = false },
                                label = { Text(stringResource(connectLabel(field))) },
                                supportingText = if (hint != null || badValue) {
                                    { Text(hint ?: stringResource(R.string.connect_invalid)) }
                                } else null,
                                visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
                                keyboardOptions = KeyboardOptions(keyboardType = when {
                                    secret -> KeyboardType.Password
                                    field == "PORT" -> KeyboardType.Number
                                    field == "SERVER" -> KeyboardType.Uri
                                    else -> KeyboardType.Text
                                }),
                                colors = lingxiOutlinedColors(),
                                modifier = Modifier.fillMaxWidth().testTag("connect.field." + field),
                            )
                        }
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        if (existing != null) {
                            TextButton(enabled = !busy, onClick = { removing = true }) {
                                Text(stringResource(R.string.settings_parity_remove), color = LingXiTheme.palette.danger)
                            }
                        }
                        Spacer(Modifier.weight(1f))
                        if (initial == null) {
                            TextButton(enabled = !busy, onClick = { loadAttempt++ }) { Text(stringResource(R.string.common_retry)) }
                        } else {
                            Button(onClick = { submit(channel, false) },
                                enabled = !busy && invalid.isEmpty() && (existing == null || dirty()),
                                modifier = Modifier.testTag("connect.save")) { Text(stringResource(R.string.common_save)) }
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
    if (discard) ConfirmDialog(
        title = channel?.label.orEmpty(), body = stringResource(R.string.connect_discard),
        confirm = stringResource(R.string.connect_discard_action), destructive = true,
        onConfirm = onClose, onDismiss = { discard = false },
    )
}

private fun connectLabel(field: String) = when (field) {
    "PORT" -> R.string.connect_port
    "ALLOW" -> R.string.connect_allow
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
