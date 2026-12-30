package com.lingxi.code.settings

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lingxi.code.R
import com.lingxi.code.model.GenericProvider
import com.lingxi.code.model.ProviderKind
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.net.URI
import java.util.UUID

private const val CHATGPT = "openai-chatgpt"

internal sealed interface ProviderSetupResult {
    data object Done : ProviderSetupResult
    data object Cancelled : ProviderSetupResult
    /** A running conversation keeps the engine from being reloaded. */
    data object Busy : ProviderSetupResult
    /** The endpoint is saved, but its engine did not come up in time. */
    data object NotReady : ProviderSetupResult
    data class Failed(val message: String) : ProviderSetupResult
}

/** The preset's saved provider, when adding it again would only mean another key. */
internal fun List<GenericProvider>.configuredPreset(presetId: String): GenericProvider? =
    firstOrNull { it.preset == presetId && ProviderSettingsRepository.usesBuiltInProfile(it) }

internal fun providerSetupReady(provider: GenericProvider, key: String): Boolean = when (provider.preset) {
    CHATGPT -> true
    "custom" -> key.isNotBlank() && provider.model.isNotBlank() && isHttpUrl(provider.url)
    else -> key.isNotBlank()
}

private fun isHttpUrl(value: String): Boolean = runCatching {
    URI(value.trim()).let { it.scheme?.lowercase() in setOf("http", "https") && !it.host.isNullOrBlank() }
}.getOrDefault(false)

/** One "add a model" attempt: saves the provider and its credential together, in the order the runtime needs. */
internal class ProviderSetup(private val readyTimeoutMs: Long = 60_000) {
    // Kept across retries so a lost reply cannot create the same account twice.
    private var accountId = UUID.randomUUID().toString()

    suspend fun connect(
        store: SettingsStore,
        provider: GenericProvider,
        key: String,
        reconnect: () -> Boolean,
        onDeviceCode: (ProviderDeviceAuthorization?) -> Unit,
    ): ProviderSetupResult {
        val row = provider.copy(
            name = provider.name.trim().ifEmpty { runCatching { URI(provider.url.trim()).host }.getOrNull() ?: provider.preset },
            url = provider.url.trim(), model = provider.model.trim(),
        )
        val saved = store.state.value.llmProviders.firstOrNull { it.id == row.id }
        // The runtime rejects accounts for a binding it has not loaded, so an endpoint it does not know
        // must be saved first. A built-in one is saved last: a rejected key then leaves nothing behind.
        val bindingFirst = !ProviderSettingsRepository.usesBuiltInProfile(row)
        if (bindingFirst) {
            val changed = saved == null || providerLaunchConfigurationChanged(saved, row)
            if (changed || row.id in store.state.value.pendingLlmProviderChanges) {
                val before = store.providerAccounts.state.value.bindingGeneration
                store.saveLlmProvider(row)
                if (!reconnect()) return ProviderSetupResult.Busy
                val ready = withTimeoutOrNull(readyTimeoutMs) {
                    store.providerAccounts.state.first { it.bindingGeneration > before && it.loaded && it.error == null }
                }
                if (ready == null) return ProviderSetupResult.NotReady
            }
        }
        saveCredential(store.providerAccounts, row, key.trim(), onDeviceCode)?.let { return it }
        if (!bindingFirst && (saved == null || row.id in store.state.value.pendingLlmProviderChanges)) {
            store.saveLlmProvider(row)
            // Refused while a conversation runs: the row stays listed as waiting to be applied.
            reconnect()
        }
        return ProviderSetupResult.Done
    }

    private suspend fun saveCredential(
        accounts: ProviderAccountsRepository, row: GenericProvider, key: String,
        onDeviceCode: (ProviderDeviceAuthorization?) -> Unit,
    ): ProviderSetupResult? {
        val binding = ProviderSettingsRepository.profileNameFor(row)
        val oauth = binding == CHATGPT
        fun account() = accounts.state.value.accounts.firstOrNull { it.accountId == accountId }
        val error = when {
            account() == null -> accounts.command(
                "add",
                JSONObject().put("accountId", accountId).put("displayName", row.name)
                    .put("providerId", if (oauth) "openai" else binding)
                    .put("executionBindingId", binding).put("authKind", if (oauth) "oauth" else "api_key"),
                key.takeUnless { oauth },
            )
            oauth -> null
            else -> accounts.command("set_credential", JSONObject().put("accountId", accountId), key)
        }
        if (error != null) return ProviderSetupResult.Failed(error)
        if (!oauth) return null
        // A sign-in the user abandons must not leave an account that can never be used.
        var signedIn = false
        try {
            val target = account()
            val failure = if (target == null) "Account operation failed. Refresh and retry." else accounts.login(target, onDeviceCode)
            signedIn = failure == null
            return failure?.let { ProviderSetupResult.Failed(it) }
        } finally {
            onDeviceCode(null)
            if (!signedIn) withContext(NonCancellable) {
                if (account() != null) accounts.command("remove", JSONObject().put("accountId", accountId))
                // The runtime retires removed identifiers.
                accountId = UUID.randomUUID().toString()
            }
        }
    }
}

/** The one page of adding a model: the service's key, its default model, and "Add". */
@Composable
internal fun ProviderSetupPage(
    presetId: String,
    state: SettingsUiState,
    store: SettingsStore,
    onReloadEngine: () -> Boolean,
    onDone: () -> Unit,
) {
    val t = LingXiTheme.palette
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val existing = remember(presetId) { state.llmProviders.configuredPreset(presetId) }
    val custom = presetId == "custom"
    val oauth = presetId == CHATGPT
    var provider by remember(presetId) {
        mutableStateOf(existing ?: store.draftProvider(ProviderKind.Llm, presetId).let {
            if (custom) it.copy(name = "", url = "", model = "") else it
        })
    }
    val setup = remember(presetId) { ProviderSetup() }
    var key by remember(presetId) { mutableStateOf("") }
    var job by remember(presetId) { mutableStateOf<Job?>(null) }
    var device by remember(presetId) { mutableStateOf<ProviderDeviceAuthorization?>(null) }
    var error by remember(presetId) { mutableStateOf<String?>(null) }
    var choosingModel by remember(presetId) { mutableStateOf(false) }
    var busy by remember(presetId) { mutableStateOf(false) }
    val ready = !busy && providerSetupReady(provider, key)
    val finish by rememberUpdatedState(onDone)
    val reload by rememberUpdatedState(onReloadEngine)
    val preset = remember(presetId) {
        ProviderKind.Llm.presets.firstOrNull { it.id == presetId }
            ?: com.lingxi.code.model.ProviderPreset(presetId, provider.name, "", androidx.compose.ui.graphics.Color(0xFF64748B), provider.url, "", emptyList())
    }
    ReportSettingsDraft("provider-setup", key.isNotEmpty() && !busy)

    fun submit() {
        if (!ready) return
        focus.clearFocus()
        busy = true
        job = store.connectLlmProvider(setup, provider, key, { reload() }, { device = it }) { result ->
            busy = false
            when (result) {
                ProviderSetupResult.Done -> { key = ""; finish() }
                ProviderSetupResult.Cancelled -> Unit
                ProviderSetupResult.Busy -> error = context.getString(R.string.voice_session_busy_retry)
                ProviderSetupResult.NotReady -> error = context.getString(R.string.provider_setup_not_ready)
                is ProviderSetupResult.Failed -> error = result.message
            }
        }
    }

    Column(Modifier.fillMaxWidth()) {
        Column(
            Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 28.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PresetTile(preset = preset, kind = ProviderKind.Llm, size = 64.dp, fontSize = 26.sp)
            Text(
                if (custom) preset.localizedName(ProviderKind.Llm) else existing?.name ?: provider.name,
                style = MaterialTheme.typography.titleLarge, color = t.text,
                modifier = Modifier.semantics { heading() },
            )
        }
        if (custom) {
            SetupField(stringResource(R.string.settings_api_url), provider.url, "https://api.example.com/v1", busy, "url", KeyboardType.Uri) {
                provider = provider.copy(url = it)
            }
            SetupField(stringResource(R.string.settings_provider_model_id), provider.model, "model-name", busy, "model-id", KeyboardType.Ascii) {
                provider = provider.copy(model = it)
            }
        }
        if (!oauth) SetupKeyField(key, busy, onChange = { key = it }, onSubmit = ::submit)
        if (existing != null) FieldHint(stringResource(R.string.provider_setup_existing))
        if (!oauth) providerCredentialManagementUrl(ProviderSettingsRepository.profileNameFor(provider))?.let { url ->
            TextButton(onClick = {
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)) }
                    .onFailure { error = context.getString(R.string.provider_account_device_browser_failed) }
            }) { Text(stringResource(R.string.provider_account_manage_api_key)) }
        }
        val models = state.llmCatalogEntries
            .firstOrNull { it.profileId == ProviderSettingsRepository.profileNameFor(provider) }?.modelDetails.orEmpty()
        if (!custom && existing == null) SettingsSection(Modifier.padding(top = 16.dp)) {
            SettingsRow(
                label = stringResource(R.string.settings_provider_default_model),
                value = models.firstOrNull { it.modelId == provider.model }?.displayName
                    ?: provider.model.ifBlank { stringResource(R.string.settings_provider_unconfigured) },
                onTap = if (busy) null else ({ focus.clearFocus(); choosingModel = true }),
                isLast = true,
                modifier = Modifier.testTag("provider.setup.model"),
            )
        }
        Button(
            onClick = ::submit, enabled = ready, shape = LXRadius.field,
            modifier = Modifier.fillMaxWidth().padding(top = if (custom) 24.dp else 8.dp).heightIn(min = 52.dp).testTag("provider.setup.submit"),
        ) {
            if (busy) {
                CircularProgressIndicator(Modifier.size(18.dp), color = LocalContentColor.current, strokeWidth = 2.dp)
                Spacer(Modifier.width(10.dp))
            }
            Text(
                stringResource(when {
                    busy -> R.string.provider_setup_adding
                    oauth -> R.string.provider_setup_sign_in
                    else -> R.string.workspace_confirm_add
                }),
                fontWeight = FontWeight.SemiBold,
            )
        }
        if (choosingModel) ProviderModelSheet(
            provider = provider, models = models, catalogLoaded = state.llmCatalogLoaded, manageVisibility = false,
            onUpdate = { provider = it },
            onSelect = { model ->
                provider = provider.copy(model = model)
                if (models.any { it.modelId == model }) choosingModel = false
            },
            onDismiss = { choosingModel = false },
        )
    }
    device?.let {
        DeviceAuthorizationDialog(provider.name, it,
            onBrowserFailed = { error = context.getString(R.string.provider_account_device_browser_failed) },
            onCancel = { job?.cancel() })
    }
    error?.let { ProviderMessageDialog(it) { error = null } }
}

@Composable
private fun SetupField(
    label: String, value: String, placeholder: String, busy: Boolean, tag: String, keyboard: KeyboardType, onChange: (String) -> Unit,
) {
    FieldLabel(label)
    OutlinedTextField(
        value = value, onValueChange = onChange, enabled = !busy, singleLine = true,
        placeholder = { Text(placeholder) },
        keyboardOptions = KeyboardOptions(keyboardType = keyboard, imeAction = ImeAction.Next, autoCorrectEnabled = false),
        shape = LXRadius.field, colors = lingxiOutlinedColors(),
        modifier = Modifier.fillMaxWidth().padding(bottom = 16.dp).testTag("provider.setup.$tag")
            .semantics { contentDescription = label },
    )
}

/** Keys are pasted far more often than typed, so an empty field offers the clipboard first. */
@Composable
private fun SetupKeyField(value: String, busy: Boolean, onChange: (String) -> Unit, onSubmit: () -> Unit) {
    val clipboard = LocalClipboardManager.current
    var shown by remember { mutableStateOf(false) }
    val label = stringResource(R.string.settings_provider_api_key)
    FieldLabel(label)
    OutlinedTextField(
        value = value, onValueChange = onChange, enabled = !busy, singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { onSubmit() }),
        visualTransformation = if (shown) VisualTransformation.None else PasswordVisualTransformation('•'),
        trailingIcon = {
            Row(Modifier.padding(end = 4.dp)) {
                TextButton(enabled = !busy, onClick = {
                    if (value.isEmpty()) clipboard.getText()?.text?.trim()?.let(onChange) else shown = !shown
                }) {
                    Text(stringResource(when {
                        value.isEmpty() -> R.string.provider_setup_paste
                        shown -> R.string.settings_provider_hide_key
                        else -> R.string.settings_provider_show_key
                    }))
                }
            }
        },
        shape = LXRadius.field, colors = lingxiOutlinedColors(),
        modifier = Modifier.fillMaxWidth().testTag("provider.setup.api-key").semantics { contentDescription = label },
    )
}
