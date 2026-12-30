package com.lingxi.code.safety

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.BuildConfig
import com.lingxi.code.R
import com.lingxi.code.settings.AudioConfigurationRepository
import com.lingxi.code.settings.ProviderEngineLaunchConfig
import com.lingxi.code.settings.ProviderSettingsRepository
import kotlinx.coroutines.flow.MutableStateFlow

/** Admissions always consult durable settings, including cold worker starts. Never
 * queue a denied prompt for replay after a later decision or an account change. */
internal object SharingConsent {
    @Volatile private var app: Context? = null
    private val prefs get() = checkNotNull(app).getSharedPreferences("sharing-consent", Context.MODE_PRIVATE)
    val requested = MutableStateFlow<SharingScope?>(null)
    val revision = MutableStateFlow(0L)

    fun initialize(context: Context) {
        app = context.applicationContext
        if (BuildConfig.INTERNAL_FEATURES) return
        FirebaseAuth.getInstance().addAuthStateListener { revision.value++ }
        for (name in listOf("voice_settings", "provider_settings")) {
            context.getSharedPreferences(name, Context.MODE_PRIVATE).registerOnSharedPreferenceChangeListener(routeChanged)
        }
    }
    private val routeChanged = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> revision.value++ }
    private fun owner() = scopeDigest(listOf(FirebaseAuth.getInstance().currentUser?.uid?.let { "user:$it" } ?: "guest"))
    fun acceptedTerms() = BuildConfig.INTERNAL_FEATURES || (app != null && prefs.getBoolean("terms.$TERMS_VERSION.${owner()}", false))
    fun acceptTerms(uid: String?) {
        if (FirebaseAuth.getInstance().currentUser?.uid != uid) return
        prefs.edit().putBoolean("terms.$TERMS_VERSION.${owner()}", true).apply()
        revision.value++
    }

    fun current(launch: ProviderEngineLaunchConfig? = null, target: SharingTarget = SharingTarget.Local): SharingScope? {
        val context = app ?: return null
        if (target.audience != Audience.LOCAL) {
            return SharingScope(owner(), scopeDigest(listOf(target.audience.name, target.identity)), target.label, target)
        }
        val repo = ProviderSettingsRepository(context)
        val saved = repo.loadProviderState().first
        val config = ProviderSettingsRepository.buildEngineLaunchConfig(saved, repo.visionDelegationEnabled())
        if (launch != null && launch != config) return null // edits must be applied to the engine first
        val audio = AudioConfigurationRepository(context).load().snapshot.configuration
        val providers = saved.filter { it.enabled }
        val hosts = providers.flatMap { row ->
            listOfNotNull(recipientHost(row.url), row.catalogBaseUrl?.let(::recipientHost)) +
                row.connections.mapNotNull { recipientHost(it.url) }
        }.distinct().sorted()
        val routes = scopeDigest(listOf(config.providerProfilesJson, config.routingJson, config.defaultModel,
            config.visionDelegationEnabled.toString(), repo.audioProviderRegion(), repo.audioProviderProfilesJson(),
            audio.recognition.cloud.toString(), audio.speech.cloud.toString(), audio.conversation.cloud.toString()) + hosts)
        return SharingScope(owner(), routes, hosts.joinToString(", "))
    }

    fun granted(scope: SharingScope) = owner() == scope.owner && scope.allowed(acceptedTerms(), prefs.getString(scope.aiKey, null))
    fun admit(prompt: Boolean = true, launch: ProviderEngineLaunchConfig? = null, target: SharingTarget = SharingTarget.Local): Boolean {
        if (BuildConfig.INTERNAL_FEATURES) return true
        val scope = current(launch, target) ?: return false
        if (granted(scope)) return true
        if (prompt) requested.value = scope
        return false
    }

    // A revoked grant must never reactivate old outbox entries on re-consent.
    fun grantId(target: SharingTarget): String? {
        if (BuildConfig.INTERNAL_FEATURES) return "internal"
        val scope = current(target = target) ?: return null
        if (!granted(scope)) return null
        return prefs.getString("${scope.aiKey}.grant", null)
    }

    fun revoke(target: SharingTarget) {
        val key = current(target = target)?.aiKey ?: return
        prefs.edit().remove(key).remove("$key.grant").apply()
        revision.value++
    }

    fun anyGrant(scope: SharingScope) = prefs.all.keys.any { it.startsWith(scope.aiPrefix) }

    fun decide(scope: SharingScope, allow: Boolean) {
        if (allow && (scope != current(target = scope.target) || !acceptedTerms())) { requested.value = null; return }
        val edit = prefs.edit()
        if (allow) {
            edit.putString(scope.aiKey, scope.routes)
            edit.putString("${scope.aiKey}.grant", java.util.UUID.randomUUID().toString())
        } else {
            prefs.all.keys.filter { it.startsWith(scope.aiPrefix) }.forEach { edit.remove(it) }
        }
        edit.apply()
        requested.value = null
        revision.value++
    }
}

@Composable
internal fun TermsGate(uid: String?, exit: () -> Unit): Boolean {
    if (BuildConfig.INTERNAL_FEATURES) return true
    val revision by SharingConsent.revision.collectAsState()
    if (remember(uid, revision) { SharingConsent.acceptedTerms() }) return true
    val browser = LocalUriHandler.current
    AlertDialog(onDismissRequest = exit, title = { Text(stringResource(R.string.safety_terms)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(stringResource(R.string.safety_terms_body, TERMS_VERSION))
                TextButton(onClick = { browser.openUri("https://lingxios.net/terms") }) { Text(stringResource(R.string.safety_terms)) }
                TextButton(onClick = { browser.openUri("https://lingxios.net/privacy") }) { Text(stringResource(R.string.privacy_policy_link)) }
                DeleteAccountLink()
            }
        },
        confirmButton = { TextButton(onClick = { SharingConsent.acceptTerms(uid) }) { Text(stringResource(R.string.safety_accept)) } },
        dismissButton = { TextButton(onClick = exit) { Text(stringResource(R.string.safety_decline)) } })
    return false
}

@Composable
internal fun SharingDialog(uid: String?) {
    val scope by SharingConsent.requested.collectAsState()
    val selected = scope ?: return
    val browser = LocalUriHandler.current
    LaunchedEffect(uid, selected) {
        if (selected != SharingConsent.current(target = selected.target)) SharingConsent.requested.compareAndSet(selected, null)
    }
    val dismiss = { SharingConsent.requested.value = null }
    AlertDialog(onDismissRequest = dismiss, title = { Text(stringResource(R.string.safety_ai)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(stringResource(when (selected.target.audience) {
                    Audience.LOCAL -> R.string.safety_device
                    Audience.REMOTE -> R.string.safety_remote
                    Audience.BOT -> R.string.safety_bot
                    Audience.AUTO_REPLY -> R.string.safety_auto
                    Audience.SYSTEM -> R.string.safety_system
                }))
                Text(stringResource(R.string.safety_ai_body))
                if (selected.recipients.isNotBlank()) Text(stringResource(R.string.safety_ai_hosts, selected.recipients))
                TextButton(onClick = { browser.openUri("https://lingxios.net/privacy") }) { Text(stringResource(R.string.privacy_policy_link)) }
            }
        },
        confirmButton = { TextButton(onClick = { SharingConsent.decide(selected, true) }) { Text(stringResource(R.string.safety_allow)) } },
        dismissButton = { TextButton(onClick = dismiss) { Text(stringResource(R.string.safety_decline)) } })
}

@Composable
internal fun DeleteAccountLink() {
    val browser = LocalUriHandler.current
    TextButton(onClick = { browser.openUri("https://lingxios.net/data-deletion") }) { Text(stringResource(R.string.safety_delete)) }
}

@Composable
internal fun SharingSettings() {
    val browser = LocalUriHandler.current
    TextButton(onClick = { browser.openUri("https://lingxios.net/terms") }) { Text(stringResource(R.string.safety_terms)) }
    if (BuildConfig.INTERNAL_FEATURES) return
    val revision by SharingConsent.revision.collectAsState()
    val scope = SharingConsent.current() ?: return
    val active = remember(scope, revision) { SharingConsent.anyGrant(scope) }
    TextButton(onClick = {
        if (active) SharingConsent.decide(scope, false) else SharingConsent.requested.value = scope
    }) { Text(stringResource(if (active) R.string.safety_revoke else R.string.safety_ai)) }
}
