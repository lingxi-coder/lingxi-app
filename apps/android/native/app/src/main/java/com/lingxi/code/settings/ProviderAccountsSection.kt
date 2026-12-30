package com.lingxi.code.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.material3.ListItem
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.ui.Alignment
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.ListItemDefaults
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import com.lingxi.code.bindings.client.AccountUsageRowDto
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.size
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.zIndex
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Button
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.imePadding
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.lingxi.code.R
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.ConfirmDialog
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date
import com.lingxi.code.theme.lingxiOutlinedColors

/** Official credential pages; custom providers intentionally have no inferred destination. */
internal fun providerCredentialManagementUrl(providerId: String): String? = when (providerId) {
    "anthropic" -> "https://console.anthropic.com/settings/keys"
    "openai" -> "https://platform.openai.com/api-keys"
    "xai" -> "https://console.x.ai"
    "deepseek" -> "https://platform.deepseek.com/api_keys"
    "kimi" -> "https://platform.kimi.com/console/api-keys"
    "kimi-code" -> "https://www.kimi.com/code/console"
    "gemini" -> "https://aistudio.google.com/app/apikey"
    "openrouter" -> "https://openrouter.ai/settings/keys"
    "zai" -> "https://z.ai/manage-apikey/apikey-list"
    "glm-coding" -> "https://bigmodel.cn/usercenter/proj-mgmt/apikeys"
    "github-copilot" -> "https://github.com/settings/tokens"
    else -> null
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SwipeAccount(enabled: Boolean, requestRemoval: () -> Unit, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val palette = LingXiTheme.palette
    val swipe = rememberSwipeToDismissBoxState()
    LaunchedEffect(swipe.settledValue) {
        if (swipe.settledValue == SwipeToDismissBoxValue.EndToStart) {
            if (enabled) requestRemoval()
            swipe.reset()
        }
    }
    SwipeToDismissBox(
        modifier = modifier, state = swipe, enableDismissFromStartToEnd = false, gesturesEnabled = enabled,
        backgroundContent = {
            if (swipe.dismissDirection == SwipeToDismissBoxValue.EndToStart) {
                Box(Modifier.fillMaxSize().background(palette.danger.copy(alpha = 0.12f)).padding(horizontal = 16.dp),
                    contentAlignment = Alignment.CenterEnd) {
                    Text(stringResource(R.string.provider_account_remove), color = palette.danger)
                }
            }
        },
    ) { content() }
}

@Composable
internal fun DeviceAuthorizationDialog(
    name: String, authorization: ProviderDeviceAuthorization, onBrowserFailed: () -> Unit, onCancel: () -> Unit,
) {
    val context = LocalContext.current
    val palette = LingXiTheme.palette
    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text(stringResource(R.string.provider_account_device_instructions, name)) },
        text = {
            Column {
                SelectionContainer { Text(authorization.userCode, color = palette.accent) }
                Text(authorization.verificationUrl, color = palette.text3)
                Text(stringResource(R.string.provider_account_device_enable_hint), color = palette.text3)
            }
        },
        confirmButton = { TextButton(onClick = {
            runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(authorization.verificationUrl)).addCategory(Intent.CATEGORY_BROWSABLE)) }
                .onFailure { onBrowserFailed() }
        }) { Text(stringResource(R.string.provider_account_device_open_browser)) } },
        dismissButton = { TextButton(onClick = onCancel) { Text(stringResource(R.string.provider_account_cancel_signin)) } },
    )
}

private fun Int.requiresAccountAuth() = this == R.string.provider_account_auth_invalid ||
    this == R.string.provider_account_key_invalid || this == R.string.provider_account_needs_auth

/** Stable user order is rendered directly; the Host owns temporary health and request scheduling. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ProviderAccountsSection(bindingId: String, repository: ProviderAccountsRepository, onChanged: () -> Unit, canAddAccounts: Boolean = true, providerName: String = bindingId, overviewUsage: List<AccountUsageRowDto>? = null) {
    val context = LocalContext.current
    val state by repository.state.collectAsState()
    val scope = rememberCoroutineScope()
    val lifecycleOwner = LocalLifecycleOwner.current
    val logicalProviderId = if (bindingId == "openai-chatgpt") "openai" else bindingId
    val rendered = state
    val stored = if (overviewUsage != null) {
        state.providerAccounts(bindingId).sortedWith(compareBy({ it.userPriority }, { it.accountId }))
    } else state.accounts.filter { it.providerId == logicalProviderId }
    val orderKey = stored.map { it.accountId to it.identityGeneration }
    var pendingOrder by remember(bindingId, state.bindingGeneration, orderKey) { mutableStateOf<List<String>?>(null) }
    val accounts = pendingOrder?.let { ids -> stored.sortedBy { ids.indexOf(it.accountId) } } ?: stored
    val heights = remember(bindingId, orderKey) { mutableStateMapOf<String, Int>() }
    var dragging by remember(bindingId, orderKey) { mutableStateOf<Int?>(null) }
    var dragOffset by remember(bindingId, orderKey) { mutableFloatStateOf(0f) }
    var destination by remember(bindingId, orderKey) { mutableStateOf(0) }
    var busy by remember(bindingId) { mutableStateOf(false) }
    var message by remember(bindingId, state.bindingGeneration) { mutableStateOf<String?>(null) }
    var edit by remember(bindingId, state.bindingGeneration, state.storeScope, orderKey) { mutableStateOf<ProviderAccountRow?>(null) }
    var showAccountOptions by remember(bindingId) { mutableStateOf(false) }
    var adding by remember(bindingId) { mutableStateOf(false) }
    var oauth by remember(bindingId) { mutableStateOf(false) }
    var confirmRemove by remember(bindingId, state.bindingGeneration, state.storeScope, orderKey) { mutableStateOf<ProviderAccountRow?>(null) }
    var detailMessage by remember(bindingId) { mutableStateOf<String?>(null) }
    var dismissedError by remember(bindingId, state.error) { mutableStateOf(false) }
    var confirmMetered by remember(bindingId) { mutableStateOf(false) }
    var name by remember(bindingId) { mutableStateOf("") }
    var key by remember(bindingId, state.bindingGeneration, state.storeScope, edit?.accountId, edit?.identityGeneration) { mutableStateOf("") }
    var loginJob by remember(bindingId) { mutableStateOf<Job?>(null) }
    var deviceAuthorization by remember(bindingId, state.bindingGeneration) { mutableStateOf<ProviderDeviceAuthorization?>(null) }
    val palette = LingXiTheme.palette
    ReportSettingsDraft("provider-account-$bindingId", key.isNotEmpty() || adding || edit != null)
    LaunchedEffect(bindingId, state.bindingGeneration, lifecycleOwner) {
        edit = null; adding = false; key = ""; confirmMetered = false; confirmRemove = null
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                repository.refresh()
                delay(15_000)
            }
        }
    }
    fun execute(action: String, fields: JSONObject, credential: String? = null, after: (() -> Unit)? = null) {
        busy = true
        message = null
        dismissedError = true
        scope.launch {
            try {
                message = repository.command(action, fields, credential, rendered)
                if (message == null) { onChanged(); after?.invoke() }
            } finally {
                if (action == "reorder") pendingOrder = null
                busy = false
            }
        }
    }
    fun reconnect(account: ProviderAccountRow) {
        if (busy || accounts.none { it.accountId == account.accountId && it.identityGeneration == account.identityGeneration }) return
        if (account.authKind == "api_key") {
            edit = account; name = account.displayName; key = ""; adding = false; oauth = false
            return
        }
        busy = true
        message = null
        loginJob = scope.launch {
            try {
                message = repository.login(account) { deviceAuthorization = it }
                if (message == null) onChanged()
            } finally { busy = false; loginJob = null; deviceAuthorization = null }
        }
    }
    fun move(from: Int, to: Int) {
        if (busy || from == to || to !in accounts.indices) return
        val ids = accounts.map { it.accountId }.toMutableList()
        ids.add(to, ids.removeAt(from))
        pendingOrder = ids
        execute("reorder", JSONObject().put("providerId", logicalProviderId).put("accountIds", JSONArray(ids)))
    }
    val guidance = listOfNotNull(
        if (accounts.size > 1) stringResource(R.string.provider_accounts_order_hint) else null,
        if (!canAddAccounts) stringResource(R.string.provider_account_apply_configuration_first) else null,
        if (!state.oauthSupported && logicalProviderId == "openai") stringResource(R.string.provider_account_remote_oauth_hint) else null,
        if (state.allAccountsUnavailable) stringResource(R.string.provider_account_all_unavailable) else null,
        if (logicalProviderId == "openai") stringResource(R.string.provider_account_metered_fee_hint) else null,
    )
    if (overviewUsage != null) {
        OverviewRows(accounts, repository, state, overviewUsage, busy, ::reconnect) { confirmRemove = it }
        if (loginJob != null && deviceAuthorization == null) TextButton(onClick = { loginJob?.cancel() }) {
            Text(stringResource(R.string.provider_account_cancel_signin))
        }
    } else SettingsSection(label = stringResource(R.string.provider_accounts_title)) {
        if (!state.loaded && state.error == null) Text(stringResource(R.string.provider_accounts_loading), color = palette.text3)
        if (state.loaded && accounts.isEmpty()) Text(stringResource(R.string.provider_accounts_empty), color = palette.text3)
        if (guidance.isNotEmpty()) TextButton(onClick = { detailMessage = guidance.joinToString("\n\n") }) {
            Text(stringResource(R.string.session_details_button))
        }
        accounts.forEachIndexed { index, account ->
            key(state.bindingGeneration, state.storeScope, account.accountId, account.identityGeneration) {
                var menu by remember { mutableStateOf(false) }
                val active = dragging == index
                val from = dragging
                val shift = when {
                    from == null -> 0f
                    active -> 0f
                    index in (from + 1)..destination -> -(heights[accounts[from].accountId] ?: 0).toFloat()
                    index in destination until from -> (heights[accounts[from].accountId] ?: 0).toFloat()
                    else -> 0f
                }
                val limits = rememberAccountLimits(repository, state, account)
                val status = accountStatus(account, limits)
                SwipeAccount(!busy && dragging == null, { confirmRemove = account },
                    Modifier.fillMaxWidth().onSizeChanged { heights[account.accountId] = it.height }
                        .zIndex(if (active) 1f else 0f).graphicsLayer { translationY = if (active) dragOffset else shift }) {
                    Column(Modifier.fillMaxWidth().background(if (active) palette.surfaceActive else palette.surface)) {
                        SettingsRow(
                            label = "${index + 1}. ${account.displayName}",
                            sub = stringResource(when {
                                account.authKind == "api_key" -> R.string.provider_account_auth_api_key
                                account.executionBindingId == "openai-chatgpt" -> R.string.provider_account_auth_chatgpt
                                else -> R.string.provider_account_auth_oauth
                            }),
                            value = stringResource(status) + account.cooldownUntilMs?.takeIf { it > System.currentTimeMillis() }
                                ?.let { " · " + DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(it)) }.orEmpty(),
                            valueColor = when (status) {
                                R.string.provider_account_ready -> palette.ok
                                R.string.provider_account_quota -> palette.statusTesting
                                R.string.provider_account_disabled, R.string.provider_account_inactive, R.string.provider_account_status_unknown -> palette.text2
                                else -> palette.danger
                            },
                            isLast = true, chevron = false,
                            onTap = if (!busy && status.requiresAccountAuth()) ({ reconnect(account) }) else null,
                            leading = {
                                if (accounts.size == 1) ProviderBrandMark(logicalProviderId, 32.dp) { Text(providerName.take(1), color = palette.text2) }
                                else Box {
                                    IconButton(onClick = { menu = true }, enabled = !busy,
                                        modifier = Modifier.size(48.dp).pointerInput(orderKey, busy, state.configRevision, state.storeScope) {
                                            if (!busy) awaitEachGesture {
                                                val down = awaitFirstDown(requireUnconsumed = false)
                                                var distance = 0f
                                                try {
                                                    while (true) {
                                                        // Include the release sample even if a fast swipe was coalesced.
                                                        val event = awaitPointerEvent(PointerEventPass.Initial)
                                                        val change = event.changes.singleOrNull { it.id == down.id } ?: break
                                                        if (change.isConsumed || event.changes.size != 1) break
                                                        distance += change.position.y - change.previousPosition.y
                                                        if (dragging == null && kotlin.math.abs(distance) > viewConfiguration.touchSlop) {
                                                            dragging = index
                                                        }
                                                        if (dragging == index) {
                                                            change.consume()
                                                            dragOffset = distance
                                                            destination = accountDropIndex(accounts.map { heights[it.accountId] ?: 0 }, index, distance)
                                                            if (!change.pressed) move(index, destination)
                                                        }
                                                        if (!change.pressed) break
                                                    }
                                                } finally {
                                                    dragging = null
                                                }
                                            }
                                        }) {
                                        LXIcon(LXIconName.Menu, size = 20.dp, color = palette.text2, contentDescription = stringResource(R.string.provider_accounts_priority))
                                    }
                                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                                        if (index > 0) DropdownMenuItem(text = { Text(stringResource(R.string.provider_account_move_first)) }, onClick = { menu = false; move(index, 0) })
                                        if (index > 1) DropdownMenuItem(text = { Text(stringResource(R.string.provider_account_up)) }, onClick = { menu = false; move(index, index - 1) })
                                        if (index < accounts.lastIndex) DropdownMenuItem(text = { Text(stringResource(R.string.provider_account_down)) }, onClick = { menu = false; move(index, index + 1) })
                                    }
                                }
                            },
                            trailing = { com.lingxi.code.components.LXToggle(checked = account.enabled, enabled = !busy,
                                onCheckedChange = { execute("set_enabled", JSONObject().put("accountId", account.accountId).put("enabled", it)) }) },
                        )
                        Column(Modifier.padding(horizontal = 16.dp)) {
                            limits?.takeUnless { it.needsAuth }?.let { report ->
                                AccountMeters(report)
                                if (report.hours == null && report.week == null) Text(stringResource(R.string.provider_account_usage_unavailable), style = MaterialTheme.typography.bodySmall, color = palette.danger)
                            }
                            if (state.lastSelectedAccountId == account.accountId) Text(
                                stringResource(R.string.provider_account_last_selected) + state.lastSelectedModel?.let { " · $it" }.orEmpty(),
                                color = palette.text2, style = MaterialTheme.typography.bodySmall)
                            if (account.enabled && account.status != "disabled") state.scopedHealth.filter { it.accountId == account.accountId && it.identityGeneration == account.identityGeneration &&
                                (it.unavailableUntilMs ?: Long.MAX_VALUE) > System.currentTimeMillis() }.forEach { health ->
                                val reason = stringResource(when (health.reason) {
                                    "rate_limited" -> R.string.provider_account_rate_limited
                                    "quota_exhausted" -> R.string.provider_account_quota
                                    "model_permission_denied" -> R.string.provider_account_model_forbidden
                                    "authentication_rejected", "credential_missing", "authentication_required" -> R.string.provider_account_needs_auth
                                    else -> R.string.provider_account_temporarily_unavailable
                                })
                                val model = if (health.scopeKind == "model") health.scopeId + " · " else ""
                                Text(model + reason + health.unavailableUntilMs?.let { " · " + DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(it)) }.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall, color = if (health.reason == "quota_exhausted") palette.statusTesting else palette.text2)
                            }
                        }
                        FlowRow(Modifier.padding(horizontal = 8.dp)) {
                            TextButton(enabled = !busy, onClick = { edit = account; name = account.displayName; key = ""; adding = false; oauth = account.authKind == "oauth" }) {
                                Text(stringResource(R.string.provider_account_edit))
                            }
                            TextButton(enabled = !busy, onClick = { execute("test", JSONObject().put("accountId", account.accountId)) { message = context.getString(R.string.provider_account_test_success) } }) {
                                Text(stringResource(R.string.settings_provider_test_connection))
                            }
                            if (account.authKind == "oauth" && state.oauthSupported) TextButton(enabled = !busy, onClick = {
                                reconnect(account)
                            }) { Text(stringResource(R.string.provider_account_signin)) }
                        }
                        HorizontalDivider(color = palette.border, modifier = Modifier.padding(horizontal = 16.dp))
                    }
                }
            }
        }
        FlowRow {
            if (bindingId != "openai-chatgpt") TextButton(enabled = !busy && state.loaded && canAddAccounts, onClick = {
                adding = true; oauth = false; edit = null; name = ""; key = ""; showAccountOptions = false
            }) { Text(stringResource(R.string.provider_account_add_key)) }
            if (logicalProviderId == "openai" && state.oauthSupported) TextButton(enabled = !busy && state.loaded && canAddAccounts, onClick = {
                adding = true; oauth = true; edit = null; name = ""; key = ""; showAccountOptions = false
            }) { Text(stringResource(R.string.provider_account_add_oauth)) }
        }
        if (logicalProviderId == "openai") {
            SettingsRow(
                label = stringResource(R.string.provider_account_allow_metered),
                chevron = false,
                trailing = {
                    com.lingxi.code.components.LXToggle(
                        checked = state.providerPolicies[logicalProviderId]?.allowSubscriptionToMetered == true,
                        enabled = !busy && state.loaded,
                        onCheckedChange = { allow ->
                            if (allow) confirmMetered = true
                            else execute("set_policy", JSONObject().put("providerId", logicalProviderId).put("allowSubscriptionToMetered", false))
                        },
                    )
                },
            )
        }
        if (loginJob != null && deviceAuthorization == null) TextButton(onClick = { loginJob?.cancel() }) {
            Text(stringResource(R.string.provider_account_cancel_signin))
        }
        TextButton(enabled = !busy, onClick = {
            dismissedError = false
            scope.launch { repository.refresh() }
        }) { Text(stringResource(R.string.provider_accounts_refresh)) }
    }
    deviceAuthorization?.let { authorization ->
        val displayName = accounts.firstOrNull { it.accountId == authorization.accountId }?.displayName.orEmpty()
        DeviceAuthorizationDialog(displayName, authorization,
            onBrowserFailed = { message = context.getString(R.string.provider_account_device_browser_failed) },
            onCancel = { loginJob?.cancel() })
    }
    confirmRemove?.let { account ->
        AlertDialog(
            onDismissRequest = { confirmRemove = null },
            title = { Text(stringResource(R.string.provider_account_remove)) },
            text = { Text(stringResource(R.string.provider_account_remove_confirmation, account.displayName)) },
            confirmButton = { TextButton(enabled = !busy, onClick = {
                confirmRemove = null
                execute("remove", JSONObject().put("accountId", account.accountId)) { edit = null; key = "" }
            }) { Text(stringResource(R.string.provider_account_remove), color = palette.danger) } },
            dismissButton = { TextButton(onClick = { confirmRemove = null }) { Text(stringResource(android.R.string.cancel)) } },
        )
    }
    if (confirmMetered) AlertDialog(
        onDismissRequest = { confirmMetered = false },
        title = { Text(stringResource(R.string.provider_account_allow_metered)) },
        text = { Text(stringResource(R.string.provider_account_metered_consent)) },
        confirmButton = { TextButton(onClick = {
            confirmMetered = false
            execute("set_policy", JSONObject().put("providerId", logicalProviderId).put("allowSubscriptionToMetered", true))
        }) { Text(stringResource(R.string.provider_account_accept_api_fees)) } },
        dismissButton = { TextButton(onClick = { confirmMetered = false }) { Text(stringResource(android.R.string.cancel)) } },
    )
    if (adding || edit != null) {
        var confirmDiscard by remember(bindingId, state.bindingGeneration, state.storeScope, edit?.accountId, adding) {
            mutableStateOf(false)
        }
        fun closeSheet() {
            adding = false
            edit = null
            key = ""
            name = ""
        }
        fun allowDismiss(): Boolean {
            if (busy) return false
            if (key.isEmpty() && name == edit?.displayName.orEmpty()) return true
            confirmDiscard = true
            return false
        }
        val accountSheetState = rememberModalBottomSheetState(
            skipPartiallyExpanded = true,
            confirmValueChange = { target -> target != SheetValue.Hidden || allowDismiss() },
        )
        ModalBottomSheet(
            onDismissRequest = { if (allowDismiss()) closeSheet() },
            sheetState = accountSheetState,
            containerColor = palette.surface,
        ) {
            Column(Modifier.fillMaxWidth().imePadding()) {
                SettingsModalHeader(
                    title = stringResource(if (adding) R.string.provider_account_add_title else R.string.provider_account_edit),
                    action = stringResource(R.string.common_cancel),
                    onAction = { if (allowDismiss()) closeSheet() },
                    enabled = !busy,
                )
                Column(
                    Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState())
                        .padding(horizontal = 24.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (adding) Text(providerName, color = palette.text3)
                    if (busy) androidx.compose.material3.LinearProgressIndicator(Modifier.fillMaxWidth())
                    if (!adding) OutlinedTextField(modifier = Modifier.fillMaxWidth(), value = name, onValueChange = { name = it }, enabled = !busy, singleLine = true,
                        label = { Text(stringResource(R.string.settings_display_name)) },
                        colors = lingxiOutlinedColors())
                    if (!oauth) OutlinedTextField(modifier = Modifier.fillMaxWidth(), value = key, onValueChange = { key = it }, enabled = !busy, singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        label = { Text(stringResource(R.string.settings_provider_api_key)) },
                        colors = lingxiOutlinedColors())
                    if (!oauth) providerCredentialManagementUrl(bindingId)?.let { url ->
                        TextButton(onClick = {
                            runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)) }
                                .onFailure { message = context.getString(R.string.provider_account_device_browser_failed) }
                        }) { Text(stringResource(R.string.provider_account_manage_api_key)) }
                    }
                    if (adding) TextButton(enabled = !busy, onClick = { showAccountOptions = !showAccountOptions }) {
                        Text(stringResource(R.string.settings_section_advanced))
                    }
                    if (adding && showAccountOptions) OutlinedTextField(
                        modifier = Modifier.fillMaxWidth(),
                        value = name, onValueChange = { name = it }, enabled = !busy, singleLine = true,
                        placeholder = { Text(providerName) },
                        label = { Text(stringResource(R.string.provider_account_optional_name)) },
                        colors = lingxiOutlinedColors(),
                    )
                    edit?.let { account ->
                        if (account.providerId == "openai" && account.executionBindingId == "openai" && account.authKind == "api_key") {
                            SettingsRow(
                                label = stringResource(R.string.provider_account_additional_openai_models),
                                sub = stringResource(R.string.provider_account_additional_openai_models_desc),
                                chevron = false,
                                trailing = {
                                    com.lingxi.code.components.LXToggle(
                                        checked = accounts.firstOrNull { it.accountId == account.accountId }?.additionalOpenaiModels ?: account.additionalOpenaiModels,
                                        enabled = !busy,
                                        onCheckedChange = { enabled ->
                                            execute("set_additional_openai_models",
                                                JSONObject().put("accountId", account.accountId).put("enabled", enabled))
                                        },
                                    )
                                },
                            )
                        }
                        TextButton(enabled = !busy, onClick = {
                            execute("clear_credential", JSONObject().put("accountId", account.accountId)) { edit = null; key = "" }
                        }) { Text(stringResource(if (oauth) R.string.provider_account_logout else R.string.settings_provider_clear_key)) }
                        TextButton(enabled = !busy, onClick = {
                            confirmRemove = account
                        }) { Text(stringResource(R.string.provider_account_remove), color = palette.danger) }
                    }
                }
                Button(
                    enabled = !busy && (adding || name.isNotBlank()) && (!adding || oauth || key.isNotBlank()),
                    modifier = Modifier.align(Alignment.End).padding(horizontal = 24.dp, vertical = 12.dp),
                    onClick = {
                        val account = edit
                        if (account == null) {
                            val fields = JSONObject().put("displayName", name.trim().ifEmpty { providerName }).put("providerId", logicalProviderId)
                                .put("executionBindingId", if (oauth) "openai-chatgpt" else bindingId).put("authKind", if (oauth) "oauth" else "api_key")
                            execute("add", fields, key.takeIf { it.isNotBlank() }) { adding = false; edit = null; key = "" }
                        } else {
                            busy = true
                            scope.launch {
                                try {
                                    message = repository.saveAccount(account, name.trim(), key.takeIf { it.isNotBlank() })
                                    if (message == null) { edit = null; key = ""; onChanged() }
                                } finally { busy = false }
                            }
                        }
                    },
                ) {
                    Text(stringResource(when {
                        !adding -> R.string.common_save
                        oauth -> R.string.provider_account_add_oauth
                        else -> R.string.provider_account_add_key
                    }))
                }
            }
        }
        if (confirmDiscard) ConfirmDialog(
            title = stringResource(R.string.cron_discard_title),
            confirm = stringResource(R.string.cron_discard),
            cancel = stringResource(R.string.cron_keep_editing),
            destructive = true,
            enabled = !busy,
            onConfirm = { if (!busy) closeSheet() },
            onDismiss = { confirmDiscard = false },
        )
    }
    val feedback = message ?: detailMessage ?: state.error.takeUnless { dismissedError }
    if (feedback != null && confirmRemove == null && !confirmMetered) ProviderMessageDialog(feedback) {
        when {
            message != null -> message = null
            detailMessage != null -> detailMessage = null
            else -> dismissedError = true
        }
    }
}

@Composable
internal fun accountModelPermissionLabel(status: String): String = stringResource(when (status) {
    "confirmed" -> R.string.provider_account_model_confirmed
    "forbidden" -> R.string.provider_account_model_forbidden
    else -> R.string.provider_account_model_unverified
})

@Composable
internal fun accountAvailabilityProblemLabel(problem: ProviderAccountAvailabilityProblem): String = stringResource(when (problem) {
    ProviderAccountAvailabilityProblem.CoolingDown -> R.string.provider_account_unavailable_cooldown
    ProviderAccountAvailabilityProblem.NeedsAuthentication -> R.string.provider_account_unavailable_auth
    ProviderAccountAvailabilityProblem.QuotaExhausted -> R.string.provider_account_unavailable_quota
    ProviderAccountAvailabilityProblem.Disabled -> R.string.provider_account_unavailable_disabled
    ProviderAccountAvailabilityProblem.StorageUnavailable -> R.string.provider_account_unavailable_storage
    ProviderAccountAvailabilityProblem.ModelForbidden -> R.string.provider_account_unavailable_model
    ProviderAccountAvailabilityProblem.NoEligibleAccount -> R.string.provider_account_unavailable_generic
})

@Composable
internal fun providerConfigurationLabel(status: String): String =
    stringResource(when (status) {
        "read_failed" -> R.string.provider_accounts_read_failed
        "loading" -> R.string.provider_accounts_loading
        "unconfigured" -> R.string.settings_provider_unconfigured
        "configured" -> R.string.settings_provider_status_configured
        "disabled" -> R.string.provider_account_disabled
        "needs_auth" -> R.string.provider_account_needs_auth
        "temporarily_unavailable" -> R.string.provider_account_temporarily_unavailable
        "storage_unavailable" -> R.string.provider_account_storage_unavailable
        else -> R.string.provider_account_status_unknown
    })

/** Cross a neighbour at its midpoint regardless of its quota or warning rows. */
internal fun accountDropIndex(heights: List<Int>, start: Int, offset: Float): Int {
    val step = if (offset < 0) -1 else 1
    var remaining = kotlin.math.abs(offset)
    var target = start
    while (target + step in heights.indices) {
        val height = heights[target + step]
        if (height <= 0 || remaining < height / 2f) break
        remaining -= height
        target += step
    }
    return target
}

@Composable
private fun LimitMeter(window: LimitWindow, modifier: Modifier = Modifier) {
    val palette = LingXiTheme.palette
    val number = java.text.NumberFormat.getNumberInstance()
    val title = window.minutes?.let { stringResource(R.string.provider_account_usage_hours_fmt, number.format(it / 60.0)) }
        ?: stringResource(R.string.provider_account_usage_week)
    val used = stringResource(R.string.provider_account_usage_used_fmt, number.format(window.used) + "%")
    Column(modifier.fillMaxWidth().padding(vertical = 4.dp)) {
        Text("$title · $used", color = palette.text, style = MaterialTheme.typography.labelMedium)
        LinearProgressIndicator(progress = { window.used.toFloat() / 100f }, modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
            color = if (window.used == 100.0) palette.statusTesting else palette.accent, trackColor = palette.border)
        window.reset?.let {
            Text(stringResource(R.string.provider_account_usage_reset_fmt, DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(it))),
                style = MaterialTheme.typography.bodySmall, color = palette.text2)
        }
    }
}

@Composable
private fun rememberAccountLimits(repository: ProviderAccountsRepository, state: ProviderAccountsState, account: ProviderAccountRow): AccountLimits? {
    val lifecycleOwner = LocalLifecycleOwner.current
    val query = state.oauthSupported && account.canQueryLimits()
    var limits by remember(query, state.storeScope) { mutableStateOf<AccountLimits?>(null) }
    LaunchedEffect(query, lifecycleOwner, state.storeScope) {
        if (query) lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                limits = limits?.live(System.currentTimeMillis())
                val report = repository.limits(account, state.storeScope)
                limits = report
                if (report?.needsAuth == true) break
                delay(report?.refreshDelay(System.currentTimeMillis()) ?: 60_000L)
            }
        }
    }
    return limits
}

private fun accountStatus(account: ProviderAccountRow, limits: AccountLimits?): Int {
    val inactive = account.reason in listOf("inactive", "account_inactive")
    return when {
        !account.enabled -> R.string.provider_account_disabled
        inactive -> R.string.provider_account_inactive
        limits?.needsAuth == true || (account.status == "needs_auth" && account.reason != "credential_missing") ->
            if (account.authKind == "oauth") R.string.provider_account_auth_invalid else R.string.provider_account_key_invalid
        limits?.hours?.used == 100.0 || limits?.week?.used == 100.0 -> R.string.provider_account_quota
        account.status == "ready" -> R.string.provider_account_ready
        account.status == "needs_auth" -> R.string.provider_account_needs_auth
        account.status == "cooling_down" -> R.string.provider_account_cooldown
        account.status == "quota_exhausted" -> R.string.provider_account_quota
        account.status == "disabled" -> R.string.provider_account_disabled
        account.status == "storage_unavailable" -> R.string.provider_account_storage_unavailable
        else -> R.string.provider_account_status_unknown
    }
}

@Composable
private fun AccountMeters(report: AccountLimits) {
    val windows = listOfNotNull(report.hours, report.week)
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        if (windows.size == 2 && maxWidth >= 280.dp * LocalDensity.current.fontScale) {
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                windows.forEach { LimitMeter(it, Modifier.weight(1f)) }
            }
        } else Column { windows.forEach { LimitMeter(it) } }
    }
}

@Composable
internal fun ModelAccountOverview(
    binding: String, repository: ProviderAccountsRepository,
    usage: List<AccountUsageRowDto>, manage: () -> Unit,
) {
    val state by repository.state.collectAsState()
    val accounts = state.providerAccounts(binding).sortedWith(compareBy({ it.userPriority }, { it.accountId }))
    if (accounts.isEmpty()) return
    var expanded by remember(binding, state.bindingGeneration, state.storeScope) { mutableStateOf(false) }
    val palette = LingXiTheme.palette
    ListItem(
        headlineContent = { Text(stringResource(R.string.provider_accounts_title)) },
        supportingContent = { Text(accounts.joinToString(" · ") { it.displayName }, maxLines = 1,
            overflow = TextOverflow.Ellipsis) },
        trailingContent = { Text(if (expanded) "−" else "+", color = palette.text2, style = MaterialTheme.typography.titleLarge) },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.clickable { expanded = !expanded },
    )
    if (!expanded) return
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
        ProviderAccountsSection(binding, repository, onChanged = {}, overviewUsage = usage)
        TextButton(onClick = manage) { Text(stringResource(R.string.provider_accounts_manage)) }
    }
}

@Composable
private fun OverviewRows(
    accounts: List<ProviderAccountRow>, repository: ProviderAccountsRepository, state: ProviderAccountsState,
    usage: List<AccountUsageRowDto>, busy: Boolean, reconnect: (ProviderAccountRow) -> Unit, remove: (ProviderAccountRow) -> Unit,
) {
    val palette = LingXiTheme.palette
    accounts.forEachIndexed { index, account ->
        key(state.bindingGeneration, state.storeScope, account.accountId, account.identityGeneration) {
            val limits = rememberAccountLimits(repository, state, account)
            val auth = if (account.authKind == "api_key") R.string.provider_account_auth_api_key
                else if (account.executionBindingId == "openai-chatgpt") R.string.provider_account_auth_chatgpt else R.string.provider_account_auth_oauth
            val status = accountStatus(account, limits)
            SwipeAccount(!busy, { remove(account) }) {
                Column(Modifier.fillMaxWidth().background(palette.surface)
                    .then(if (!busy && status.requiresAccountAuth()) Modifier.clickable { reconnect(account) } else Modifier)
                    .padding(vertical = 8.dp)) {
                    Text("${index + 1}. ${account.displayName}", style = MaterialTheme.typography.titleSmall, color = palette.text)
                    val statusText = stringResource(status)
                    val statusColor = when (status) {
                        R.string.provider_account_auth_invalid, R.string.provider_account_key_invalid -> palette.danger
                        R.string.provider_account_quota -> palette.statusTesting
                        else -> palette.text2
                    }
                    val method = stringResource(auth)
                    Text(buildAnnotatedString {
                        append(method)
                        append(" · ")
                        withStyle(SpanStyle(color = statusColor)) { append(statusText) }
                    }, style = MaterialTheme.typography.bodySmall, color = palette.text2)
                    if (account.authKind == "api_key") {
                        val totals = remember(usage, account) { account.chatUsage(usage) }
                        val value = totals?.let {
                            stringResource(R.string.teams_usage_tokens_total_fmt, "%,d".format(it.tokens.toLong())) +
                                " · " + "$%.4f".format(it.nanoUsd.toDouble() / 1e9)
                        } ?: "—"
                        Text(stringResource(R.string.provider_account_chat_usage) + " · " + value,
                            style = MaterialTheme.typography.bodySmall, color = palette.text2)
                    } else if (limits == null && state.oauthSupported && account.canQueryLimits()) {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), color = palette.accent)
                    } else if (limits != null && !limits.needsAuth) {
                        AccountMeters(limits)
                        if (limits.hours == null && limits.week == null)
                            Text(stringResource(R.string.provider_account_usage_unavailable), style = MaterialTheme.typography.bodySmall, color = palette.danger)
                    }
                }
            }
        }
    }
}
