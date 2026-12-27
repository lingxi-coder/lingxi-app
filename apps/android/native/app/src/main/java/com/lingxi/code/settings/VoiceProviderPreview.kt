package com.lingxi.code.settings

import com.lingxi.code.voice.audio.AudioAccountIssue
import com.lingxi.code.voice.audio.AudioCloudBinding
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.ProviderAudioCapability
import com.lingxi.code.voice.audio.ProviderAudioProfileOption
import com.lingxi.code.voice.audio.forProviderProbe
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONObject

data class VoiceProbeSession(val id: String, val profileId: String, val accountScope: String)

private fun String.matchesAccount(accounts: ProviderAccountsState, row: ProviderAccountRow): Boolean =
    runCatching {
        val scope = JSONObject(this)
        scope.getString("store_scope") == accounts.storeScope &&
            scope.getString("account_id") == row.accountId &&
            scope.getLong("identity_generation") == row.identityGeneration
    }.getOrDefault(false)

// The operation's actual input is the selection key. Dormant manual presets are never probed.
internal fun AudioConfigurationV4.voiceProbeInput(kind: String): AudioConfigurationV4? {
    val config = forProviderProbe(kind)
    val base = AudioConfigurationV4(language = language)
    return when (kind) {
        "recognition" -> if (recognition.source == AudioSource.PROVIDER || recognition.source == AudioSource.AUTOMATIC)
            base.copy(recognition = config.recognition) else null
        "speech" -> if (speech.source == AudioSource.PROVIDER || (speech.source == AudioSource.AUTOMATIC && speech.voice == null))
            base.copy(speech = config.speech, rate = rate) else null
        "realtime" -> if (conversation.mode == "realtime") base.copy(conversation = conversation) else null
        else -> null
    }
}

internal data class VoiceProviderSelection(
    val kind: String,
    val input: AudioConfigurationV4,
    val accounts: ProviderAccountsState,
    val session: VoiceProbeSession?,
) {
    private val cloud = when (kind) {
        "recognition" -> input.recognition.cloud
        "speech" -> input.speech.cloud
        else -> input.conversation.cloud
    }
    private val follows = cloud.binding == "follow_session"
    val profileId = if (follows) session?.profileId else cloud.profileId
    private val pin = session?.accountScope?.takeIf { follows && it != "unbound" }
    private val rows = accounts.accounts.filter { row ->
        row.enabled && (pin == null || pin.matchesAccount(accounts, row)) && when {
            profileId?.startsWith("account.") == true -> profileId == "account.${row.accountId}"
            else -> pin != null || profileId == row.executionBindingId
        }
    }

    fun notice(preview: ProviderAudioCapability?, unavailable: Boolean): VoiceNoticeRoute {
        val matching = preview?.takeIf(::accepts)
        val row = matching?.accountScope?.let { scope -> rows.singleOrNull { scope.matchesAccount(accounts, it) } }
            ?: rows.singleOrNull()?.takeIf { pin != null || profileId?.startsWith("account.") == true }
        val key = VoiceNoticeKey(kind, input, session.takeIf { follows }, accounts.storeScope,
            (row?.let { listOf(it) } ?: rows).associate { it.accountId to it.identityGeneration })
        return VoiceNoticeRoute(key, row?.displayName?.takeIf { it.isNotBlank() },
            unavailable && matching?.accountIssue == AudioAccountIssue.Quota)
    }

    fun nextDeadline(now: Long): Long? =
        rows.mapNotNull { it.cooldownUntilMs?.takeIf { until -> until > now } }.minOrNull()

    // Only a known block is projected before the host replies. A ready account alone cannot
    // establish that the operation, model, voice and credentials are usable.
    fun pending(now: Long): ProviderAudioCapability? {
        if (!accounts.loaded || accounts.error != null || profileId.isNullOrBlank() || rows.isEmpty()) return null
        val reasons = rows.map { row ->
            if (row.cooldownUntilMs != null && row.cooldownUntilMs <= now) return null
            when (row.status) {
                "quota_exhausted" -> AudioAccountIssue.Quota
                "needs_auth" -> AudioAccountIssue.Authentication
                "cooling_down" -> if (row.reason == "rate_limited") AudioAccountIssue.RateLimited else return null
                else -> return null
            }
        }
        val issue = reasons.distinct().singleOrNull() ?: AudioAccountIssue.Unavailable
        return ProviderAudioCapability(true, "unavailable", null, profileId, rows.first().providerId, cloud.modelId, accountIssue = issue,
            sessionId = session?.id.takeIf { follows }, sessionAccountScope = session?.accountScope.takeIf { follows })
    }

    fun resolved(probe: ProviderAudioCapability, now: Long): ProviderAudioCapability? {
        val local = pending(now)
        if (!accepts(probe)) return local
        if (!probe.supported || probe.readiness == "unsupported" || probe.readiness == "needs_configuration") return probe
        // Keep the catalog and the host's explicit reason. A late ready result
        // must not undo a local block observed while the probe was in flight.
        return if (probe.available && local != null) probe.copy(accountIssue = local.accountIssue) else probe
    }

    fun accepts(result: ProviderAudioCapability): Boolean {
        if (profileId.isNullOrBlank() || result.profileId != profileId) return false
        if (follows && (result.sessionId != session?.id || result.sessionAccountScope != session?.accountScope)) return false
        if (accounts.loaded) {
            if (pin != null && rows.isEmpty()) return false
            if (profileId.startsWith("account.") && rows.none { "account.${it.accountId}" == profileId }) return false
            val scope = result.accountScope
            if (scope != null && rows.none { scope.matchesAccount(accounts, it) }) return false
        }
        return true
    }
}

// Operation support can change with identity, credentials or provider configuration.
// Health and cooldowns affect selected readiness only and must not flush the catalog.
internal data class VoiceCatalogAccount(
    val accountId: String, val providerId: String, val bindingId: String, val authKind: String,
    val identityGeneration: Long, val enabled: Boolean, val additionalOpenaiModels: Boolean,
)

internal fun ProviderAccountsState.voiceCatalogAccounts() = accounts.map {
    VoiceCatalogAccount(it.accountId, it.providerId, it.executionBindingId, it.authKind,
        it.identityGeneration, it.enabled, it.additionalOpenaiModels)
}

// Only operation support is cached. Readiness, health, model choices and account scopes
// always come from the selected probe. The owner replaces this cache on directory changes.
internal class VoiceProfileCatalog(private val profiles: List<Pair<String, String>>) {
    private val supported = mutableMapOf<Pair<String, String>, Boolean>()
    private val capacity = Semaphore(3)

    suspend fun options(
        kind: String,
        expanded: Boolean,
        probe: suspend (AudioCloudBinding) -> ProviderAudioCapability,
    ): List<ProviderAudioProfileOption> = coroutineScope {
        suspend fun option(profile: Pair<String, String>): ProviderAudioProfileOption? {
            val (id, label) = profile
            val key = id to kind
            val available = supported[key] ?: capacity.withPermit {
                val result = probe(AudioCloudBinding("explicit_profile", id))
                currentCoroutineContext().ensureActive()
                // A transport failure with no profile is not stable capability metadata.
                if (result.profileId == id || !result.supported) supported[key] = result.supported
                result.supported && result.profileId == id
            }
            return if (available) ProviderAudioProfileOption(id, label) else null
        }
        // A collapsed source chooser only needs to know whether any provider supports it.
        if (expanded) profiles.map { async { option(it) } }.awaitAll().filterNotNull()
        else listOfNotNull(profiles.firstNotNullOfOrNull { option(it) })
    }
}
