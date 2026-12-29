package com.lingxi.code.voice.audio

import com.lingxi.code.safety.SharingConsent

import android.content.Context
import com.lingxi.code.bindings.android.buildAndroidSessionAudioProviderHost
import com.lingxi.code.bindings.android.buildAndroidAudioProviderHost
import com.lingxi.code.bindings.runtime.MobileEngineHandle
import com.lingxi.code.secure.AndroidSecureStorageAdapter
import com.lingxi.code.settings.ProviderSettingsRepository
import com.lingxi.code.settings.toStorageMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.util.Base64

data class ProviderAudioCapability(
    val supported: Boolean, val readiness: String, val reason: String?,
    val profileId: String?, val providerId: String?, val modelId: String?,
    val modelIds: List<String?> = emptyList(),
    val voices: List<ProviderAudioVoice> = emptyList(),
    val accountIssue: AudioAccountIssue? = null,
    internal val accountScope: String? = null,
    internal val sessionId: String? = null,
    internal val sessionAccountScope: String? = null,
) {
    val available: Boolean get() = supported && readiness == "ready" && accountIssue == null
}

// Keep provider messages, account identifiers and backend details out of UI errors.
enum class AudioAccountIssue(val message: String) {
    Quota("Audio account quota exhausted. Select another account in audio settings."),
    RateLimited("Audio account rate limited. Try again later."),
    Authentication("Audio account authentication required. Check provider settings."),
    Unavailable("Audio account unavailable. Check provider settings.");

    companion object {
        fun fromCode(code: String?): AudioAccountIssue? = when (code) {
            "quota_exhausted", "insufficient_quota", "quota_exceeded" -> Quota
            "rate_limited", "rate_limit_exceeded" -> RateLimited
            "needs_auth", "authentication", "authentication_failed", "access_denied" -> Authentication
            "accounts_unavailable", "all_accounts_unavailable", "storage_unavailable" -> Unavailable
            else -> null
        }

        fun fromError(error: JSONObject, selectedAccountId: String? = null): AudioAccountIssue? {
            val code = if (error.isNull("reasonCode")) error.optString("code") else error.optString("reasonCode")
            fromCode(code)?.takeUnless { it == Unavailable }?.let { return it }
            val failures = error.optJSONArray("accounts")
            if (failures != null && failures.length() > 0) {
                val rows = (0 until failures.length()).map { failures.optJSONObject(it) }
                val matching = if (selectedAccountId == null) rows else rows.filter { it?.optString("accountId") == selectedAccountId }
                if (matching.isEmpty()) return Unavailable
                return matching.map { fromCode(it?.optString("reasonCode")) ?: Unavailable }
                    .distinct().singleOrNull() ?: Unavailable
            }
            if (code.isNotEmpty() && !error.isNull("reasonCode")) return fromCode(code) ?: Unavailable
            fromCode(error.optString("kind"))?.let { return it }
            val legacy = error.optString("message").lowercase(java.util.Locale.ROOT)
            return when {
                listOf("insufficient_quota", "quota_exhausted", "quota exceeded", "quota exhausted", "out of quota").any(legacy::contains) -> Quota
                "429" in legacy || "rate limit" in legacy -> RateLimited
                "authentication" in legacy || "401" in legacy -> Authentication
                else -> null
            }
        }
    }
}

internal val ProviderAudioCapability.readyForAutomatic: Boolean
    get() = available && !profileId.isNullOrBlank() && modelId in modelIds

// Manual cloud fields are retained in settings when the user switches back to Automatic.
internal fun AudioConfigurationV4.forProviderProbe(kind: String): AudioConfigurationV4 = when {
    kind == "recognition" && recognition.source == AudioSource.AUTOMATIC ->
        copy(recognition = recognition.copy(cloud = AudioCloudBinding()))
    kind == "speech" && speech.source == AudioSource.AUTOMATIC ->
        copy(speech = speech.copy(cloud = AudioCloudBinding(), voice = null))
    else -> this
}

data class ProviderAudioVoice(val selection: AudioVoiceSelection, val label: String)

data class ProviderAudioProfileOption(val profileId: String, val label: String)

/** SDK transport seam: native Kotlin never implements provider protocols or reads API keys. */
internal interface ProviderAudioBridge {
    suspend fun openRealtime(request: DeviceAudioRequest, configuration: AudioConfigurationV4, onEvent: suspend (String) -> Unit): ProviderRealtimeSession =
        throw AudioOperationException(DeviceAudioErrorKind.Unsupported, "Realtime Agent conversation is unavailable")
    suspend fun capabilities(request: DeviceAudioRequest, configuration: AudioConfigurationV4, kind: String): ProviderAudioCapability
    suspend fun transcribe(request: DeviceAudioRequest, configuration: AudioConfigurationV4, capture: DeviceAudioCapture): SttResult
    suspend fun synthesize(request: DeviceAudioRequest, configuration: AudioConfigurationV4, text: String): Pair<ByteArray, Int>
    suspend fun cancel(operationId: String)
}

internal interface ProviderRealtimeSession {
    suspend fun sendAudio(pcm: ByteArray)
    suspend fun commitInput()
    suspend fun interrupt(itemId: String?, audioEndMs: UInt?)
    suspend fun playbackCompleted(itemId: String?)
    suspend fun close()
    suspend fun abort()
}

/** Only a live conversation source attaches here; credentials and headless preview engines cannot replace it. */
internal object AndroidAudioSessionContext {
    private val bindings = OwnerScopedProviderAudioBindings<MobileEngineHandle>()
    fun attach(handle: MobileEngineHandle) = bindings.attach(handle)
    fun clear() = bindings.clear()
    fun currentEngine(): MobileEngineHandle? = bindings.currentEngine()
    fun reserve(owner: AudioOwnerKey) = bindings.reserve(owner)
    fun bind(owner: AudioOwnerKey, handle: MobileEngineHandle) = bindings.bind(owner, handle)
    fun release(owner: AudioOwnerKey) = bindings.release(owner)
    fun releaseIfBound(owner: AudioOwnerKey, handle: MobileEngineHandle) = bindings.releaseIfBound(owner, handle)
    fun isReserved(owner: AudioOwnerKey): Boolean = bindings.isReserved(owner)
    fun engineFor(owner: AudioOwnerKey): MobileEngineHandle? = bindings.engineFor(owner)
    fun detach(handle: MobileEngineHandle) = bindings.detach(handle)
    suspend fun snapshot(owner: AudioOwnerKey, handle: MobileEngineHandle? = engineFor(owner)): ProviderAudioSessionSnapshot? {
        val current = handle ?: return null
        if (bindings.engineFor(owner) !== current) return null
        val json = JSONObject(current.audioSessionContext())
        if (json.isNull("profileId") || json.optString("profileId").isBlank()) return null
        if (owner.kind == AudioOwnerKey.Kind.Session && json.optString("sessionId") != owner.id) return null
        return bindings.context(owner, current, json)
    }
    fun record(owner: AudioOwnerKey, handle: MobileEngineHandle, session: ProviderAudioSessionSnapshot, profileId: String?, accountScope: String?) =
        bindings.record(owner, handle, session, profileId, accountScope)
}

internal class RustProviderAudioBridge(context: Context) : ProviderAudioBridge {
    private val appContext = context.applicationContext
    private data class Host(val profiles: String, val region: String, val accountHome: String, val handle: com.lingxi.code.bindings.android.AndroidAudioProviderHost)
    @Volatile private var cached: Host? = null
    private data class Operation(val host: Host, val json: String, val engine: MobileEngineHandle?, val session: ProviderAudioSessionSnapshot?, val followsSession: Boolean)
    private val operations = java.util.concurrent.ConcurrentHashMap<String, Operation>()

    private fun host(sessionRegion: String?): Host {
        val repository = ProviderSettingsRepository(appContext)
        val (profiles, configuredRegion) = repository.audioProviderProfilesJson() to repository.audioProviderRegion()
        val accountHome = com.lingxi.code.project.MobileUserStorage.directories(appContext).configHome
        val region = when (sessionRegion ?: configuredRegion) {
            "china_mainland" -> "china_mainland"
            "international" -> "international"
            else -> throw AudioOperationException(DeviceAudioErrorKind.InvalidRequest, "Select a supported provider region in provider settings.")
        }
        return synchronized(this) {
            cached?.takeIf { it.profiles == profiles && it.region == region && it.accountHome == accountHome } ?: Host(profiles, region, accountHome,
                buildAndroidAudioProviderHost(profiles, region, accountHome, AndroidSecureStorageAdapter(appContext))).also { cached = it }
        }
    }

    override suspend fun capabilities(request: DeviceAudioRequest, configuration: AudioConfigurationV4, kind: String): ProviderAudioCapability {
        val engine = AndroidAudioSessionContext.engineFor(request.owner)
        val snapshot = AndroidAudioSessionContext.snapshot(request.owner, engine)
        val session = snapshot?.value
        val cloud = when (kind) {
            "recognition" -> configuration.recognition.cloud
            "speech" -> configuration.speech.cloud
            else -> configuration.conversation.cloud
        }
        if (session == null && (cloud.binding == "follow_session" ||
                (kind == "realtime" && AndroidAudioSessionContext.isReserved(request.owner)))) {
            throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "The conversation audio owner is not ready.")
        }
        val sessionPreview = session != null && engine != null && (cloud.binding == "follow_session" || kind == "realtime")
        val selectedHost = if (sessionPreview) {
            // Clone the actual runtime SDK for every admission so profile edits cannot leave a stale host cache.
            Host("session:${session.getString("sessionId")}", session.optionalString("region").orEmpty(), "",
                buildAndroidSessionAudioProviderHost(engine))
        } else host(session?.optionalString("region"))
        val operation = Operation(selectedHost, providerAudioRequestJson(request, configuration, kind, session), engine, snapshot, cloud.binding == "follow_session")
        operations[request.identity.id] = operation
        val preview = if (sessionPreview) sessionPreviewRequest(operation.json,
            com.lingxi.code.project.MobileUserStorage.directories(appContext).configHome) else operation.json
        val response = JSONObject(operation.host.handle.capabilities(preview))
        if (request.operation is DeviceAudioOperation.Status) {
            response.previewAccountFailure(operation.json)?.let { return it }
        }
        response.throwIfError(operation.json)
        val rawVoice = when (val input = request.operation) {
            is DeviceAudioOperation.Speak -> input.voice
            is DeviceAudioOperation.Synthesize -> input.voice
            else -> null
        }
        val scopedVoice = if (rawVoice != null) com.lingxi.code.voice.parseExplicitVoiceSelection(rawVoice)
            else if (kind == "realtime") configuration.conversation.voice else if (kind == "speech" && configuration.speech.source == AudioSource.PROVIDER) configuration.speech.voice else null
        val capability = parseProviderAudioCapability(response).copy(
            sessionId = session?.optionalString("sessionId"),
            sessionAccountScope = session?.optionalString("accountScope"),
        )
        if (cloud.binding == "follow_session" && capability.profileId != session?.optString("profileId")) {
            throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "The current session audio profile is unavailable.")
        }
        if (scopedVoice != null && scopedVoice.modelId != capability.modelId) {
            return capability.copy(readiness = "needs_configuration",
                reason = "The selected voice belongs to another audio model. Select the current model's voice in audio settings.")
        }
        if (capability.available) {
            val exact = cloud.binding == "explicit_profile" && cloud.profileId?.startsWith("account.") == true
            val pinModel = kind != "realtime" && capability.readyForAutomatic && cloud.modelId == null && capability.modelId != null
            if (exact || pinModel) {
                val pinned = JSONObject(operation.json)
                if (pinModel) pinned.getJSONObject("cloud").put("modelId", capability.modelId)
                if (exact) {
                    if (capability.profileId != cloud.profileId || capability.accountScope.isNullOrBlank()) {
                        return capability.copy(accountIssue = AudioAccountIssue.Unavailable)
                    }
                    pinned.put("expectedAccountScope", capability.accountScope)
                }
                operations.replace(request.identity.id, operation, operation.copy(json = pinned.toString()))
            }
        }
        return capability
    }

    override suspend fun transcribe(request: DeviceAudioRequest, configuration: AudioConfigurationV4, capture: DeviceAudioCapture): SttResult {
        val operation = operations[request.identity.id] ?: throw AudioOperationException(DeviceAudioErrorKind.InvalidRequest, "Provider transcription was not admitted.")
        val active = operation.host.handle
        return try {
            if (!SharingConsent.admit()) throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "Review AI sharing before sending.")
            val reply = JSONObject(active.transcribe(operation.json, capture.bytes, capture.mimeType))
            reply.throwIfError(operation.json)
            recordAccountBinding(request.owner, operation, reply.optJSONObject("usageContext"))
            AndroidAudioUsageJournal.record(request.identity.id, "recognition", reply)
            SttResult.Ok(reply.getString("text"), reply.optionalString("language"), null)
        } catch (cancelled: CancellationException) {
            withContext(NonCancellable) { active.cancel(request.identity.id) }
            throw cancelled
        }
    }

    override suspend fun synthesize(request: DeviceAudioRequest, configuration: AudioConfigurationV4, text: String): Pair<ByteArray, Int> {
        val operation = operations[request.identity.id] ?: throw AudioOperationException(DeviceAudioErrorKind.InvalidRequest, "Provider synthesis was not admitted.")
        val active = operation.host.handle
        return try {
            if (!SharingConsent.admit()) throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "Review AI sharing before sending.")
            val reply = JSONObject(active.synthesize(operation.json, text))
            reply.throwIfError(operation.json)
            recordAccountBinding(request.owner, operation, reply.optJSONObject("usageContext"))
            AndroidAudioUsageJournal.record(request.identity.id, "speech", reply)
            val encoded = reply.getString("pcmBase64")
            if (encoded.length.toLong() > ((request.maxPayloadBytes + 2) / 3) * 4) {
                throw AudioOperationException(DeviceAudioErrorKind.MediaTooLarge, "Provider audio exceeds the payload limit.")
            }
            Base64.getDecoder().decode(encoded) to reply.getInt("sampleRateHz")
        } catch (cancelled: CancellationException) {
            withContext(NonCancellable) { active.cancel(request.identity.id) }
            throw cancelled
        }
    }

    private fun recordAccountBinding(owner: AudioOwnerKey, operation: Operation, context: JSONObject?) {
        if (!operation.followsSession || context == null) return
        val engine = operation.engine ?: return
        val session = operation.session ?: return
        AndroidAudioSessionContext.record(owner, engine, session, context.optionalString("profileId"), context.optionalString("accountScope"))
    }

    override suspend fun cancel(operationId: String) { operations.remove(operationId)?.host?.handle?.cancel(operationId) }

    override suspend fun openRealtime(request: DeviceAudioRequest, configuration: AudioConfigurationV4, onEvent: suspend (String) -> Unit): ProviderRealtimeSession {
        val operation = operations[request.identity.id] ?: throw AudioOperationException(DeviceAudioErrorKind.InvalidRequest, "Realtime audio was not admitted.")
        val engine = operation.engine ?: throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "Open a current Agent session before starting realtime conversation.")
        val admittedRevision = SharingConsent.revision.value
        val session = try {
            if (!SharingConsent.admit()) throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "Review AI sharing before sending.")
            com.lingxi.code.bindings.android.startAndroidRealtimeAudio(engine, operation.host.handle,
                operation.json, object : com.lingxi.code.bindings.android.AndroidRealtimeAudioListener {
                    override suspend fun onEvent(eventJson: String) {
                        val event = JSONObject(eventJson)
                        if (event.optString("type") == "session_ready") recordAccountBinding(request.owner, operation, event)
                        onEvent(eventJson)
                    }
                })
        } catch (failure: com.lingxi.code.bindings.runtime.MobileEngineException.Internal) {
            runCatching { JSONObject(failure.v1) }.getOrNull()?.throwIfError(operation.json)
            throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "Realtime conversation failed.")
        }
        val commands = Mutex()
        return object : ProviderRealtimeSession {
            private suspend fun checkSharing() {
                if (admittedRevision != SharingConsent.revision.value) {
                    session.abort()
                    throw AudioOperationException(DeviceAudioErrorKind.Unavailable, "Sharing permissions changed.")
                }
            }
            override suspend fun sendAudio(pcm: ByteArray) = commands.withLock { checkSharing(); session.sendAudio(pcm) }
            override suspend fun commitInput() = commands.withLock { checkSharing(); session.commitInput() }
            override suspend fun interrupt(itemId: String?, audioEndMs: UInt?) = commands.withLock { session.interrupt(itemId, audioEndMs) }
            override suspend fun playbackCompleted(itemId: String?) = commands.withLock { session.playbackCompleted(itemId) }
            override suspend fun close() = session.closeSession()
            override suspend fun abort() = session.abort()
        }
    }
}

// The native app supplies the only accepted directory. Keep this transient
// field out of operation.json, the exact input to the provider transport.
internal fun sessionPreviewRequest(request: String, nativeHome: String): String =
    JSONObject(request).put("previewAccountHome", nativeHome).toString()

internal fun parseProviderAudioCapability(response: JSONObject): ProviderAudioCapability {
    try {
        val supported = response.get("supported") as? Boolean
            ?: throw org.json.JSONException("supported must be a boolean")
        val readiness = response.getString("readiness")
        if (readiness !in listOf("ready", "needs_configuration", "unavailable", "unsupported")) {
            throw org.json.JSONException("readiness is invalid")
        }
        val profileId = response.capabilityString("profileId")
        val modelIds = mutableListOf<String?>()
        val voices = mutableListOf<ProviderAudioVoice>()
        val models = response.getJSONArray("models")
        for (index in 0 until models.length()) {
            val model = models.getJSONObject(index)
            if (!model.has("id")) throw org.json.JSONException("model id is missing")
            val modelId = model.capabilityString("id")
            modelIds.add(modelId)
            val catalogVoices = model.getJSONArray("voices")
            for (voiceIndex in 0 until catalogVoices.length()) {
                val voice = catalogVoices.getJSONObject(voiceIndex)
                val id = voice.getString("id").takeIf(String::isNotBlank)
                    ?: throw org.json.JSONException("voice id is empty")
                voices.add(ProviderAudioVoice(AudioVoiceSelection(AudioSource.PROVIDER, id, modelId, profileId),
                    voice.capabilityString("label") ?: id))
            }
        }
        return ProviderAudioCapability(supported, readiness, response.capabilityString("reason"), profileId,
            response.capabilityString("providerId"), response.capabilityString("modelId"), modelIds, voices,
            response.capabilityString("accountIssue")?.let { AudioAccountIssue.fromCode(it) ?: AudioAccountIssue.Unavailable },
            response.capabilityString("accountScope"))
    } catch (error: org.json.JSONException) {
        throw AudioOperationException(DeviceAudioErrorKind.InvalidRequest,
            "Provider audio capabilities require the current model and voice object format.")
    }
}

private fun JSONObject.capabilityString(key: String): String? =
    if (isNull(key)) null else getString(key).takeIf(String::isNotBlank)

internal fun providerAudioRequestJson(request: DeviceAudioRequest, config: AudioConfigurationV4, kind: String, session: JSONObject?): String {
    val all = JSONObject(config.toStorageMap())
    val preference = all.getJSONObject(if (kind == "realtime") "conversation" else if (kind == "recognition") "recognition" else "speech")
    val language = when (val operation = request.operation) {
        is DeviceAudioOperation.Listen -> operation.language
        is DeviceAudioOperation.Transcribe -> operation.language
        is DeviceAudioOperation.Synthesize -> operation.language
        is DeviceAudioOperation.Speak -> operation.language
        else -> null
    } ?: config.language.takeUnless { it == "auto" }
    val voiceOverride = when (val operation = request.operation) {
        is DeviceAudioOperation.Synthesize -> operation.voice
        is DeviceAudioOperation.Speak -> operation.voice
        else -> null
    }
    val rate = when (val operation = request.operation) {
        is DeviceAudioOperation.Synthesize -> operation.rate?.toDouble()
        is DeviceAudioOperation.Speak -> operation.rate?.toDouble()
        else -> null
    } ?: config.rate
    val cloud = preference.getJSONObject("cloud")
    val explicitVoice = voiceOverride?.let { com.lingxi.code.voice.parseExplicitVoiceSelection(it) }
    val scopedVoice = explicitVoice ?: if (voiceOverride == null) {
        if (kind == "realtime") config.conversation.voice else if (kind == "speech" && config.speech.source == AudioSource.PROVIDER) config.speech.voice else null
    } else null
    if (scopedVoice != null) {
        val profile = if (cloud.optString("binding") == "follow_session") session?.optString("profileId") else cloud.optString("profileId")
        if (scopedVoice.source != AudioSource.PROVIDER || scopedVoice.profileId != profile ||
            (!cloud.isNull("modelId") && scopedVoice.modelId != cloud.optString("modelId"))) {
            throw AudioOperationException(DeviceAudioErrorKind.InvalidRequest, "The requested voice does not match the selected audio provider profile and model.")
        }
    }
    return JSONObject().apply {
        put("operationId", request.identity.id)
        put("kind", kind)
        put("session", session?.let { actual -> JSONObject().apply {
            put("sessionId", actual.getString("sessionId")); put("profileId", actual.getString("profileId")); put("accountScope", actual.getString("accountScope"))
        } } ?: JSONObject.NULL)
        put("cloud", cloud)
        put("language", language ?: JSONObject.NULL)
        put("voice", if (voiceOverride?.lowercase() in listOf("default", "auto")) JSONObject.NULL
            else explicitVoice?.id ?: voiceOverride ?: scopedVoice?.id ?: JSONObject.NULL)
        if (kind == "speech") put("rate", rate)
        if (kind == "realtime") put("interaction", config.conversation.interaction)
        request.timeoutBudgetMs?.let { put("timeoutMs", it) }
        put("maxPayloadBytes", request.maxPayloadBytes)
    }.toString()
}

private fun JSONObject.optionalString(key: String): String? = if (isNull(key)) null else optString(key).takeIf(String::isNotBlank)
private fun JSONObject.failureDetails() =
    optJSONObject("error") ?: (opt("error") as? String)?.let { JSONObject().put("message", it) }

private fun JSONObject.accountFailure(request: JSONObject?): AudioAccountIssue? {
    if (optString("kind") in setOf("cancelled", "timeout")) return null
    val cloud = request?.optJSONObject("cloud")
    val selected = if (cloud?.optString("binding") == "explicit_profile") {
        cloud.optionalString("profileId")?.takeIf { it.startsWith("account.") }?.removePrefix("account.")
    } else {
        request?.optJSONObject("session")?.optionalString("accountScope")?.let { scope ->
            runCatching { JSONObject(scope).optionalString("account_id") }.getOrNull()
        }
    }
    return AudioAccountIssue.fromError(this, selected)
}

// Status failures need the same routing metadata as successful capabilities.
// Otherwise the UI must discard the result as an unidentified late response.
internal fun JSONObject.previewAccountFailure(requestJson: String): ProviderAudioCapability? {
    val error = failureDetails() ?: return null
    val request = JSONObject(requestJson)
    val issue = error.accountFailure(request) ?: return null
    val cloud = request.getJSONObject("cloud")
    val session = request.optJSONObject("session")
    val follows = cloud.optString("binding") == "follow_session"
    val profile = if (follows) session?.optionalString("profileId") else cloud.optionalString("profileId")
    return ProviderAudioCapability(true, "unavailable", issue.message, profile, null, cloud.optionalString("modelId"),
        accountIssue = issue, sessionId = session?.optionalString("sessionId"),
        sessionAccountScope = session?.optionalString("accountScope"))
}

internal fun JSONObject.throwIfError(requestJson: String? = null) {
    val error = failureDetails() ?: return
    error.accountFailure(requestJson?.let { JSONObject(it) })?.let {
        throw AudioOperationException(DeviceAudioErrorKind.Unavailable, it.message)
    }
    throw AudioOperationException(when (error.optString("kind")) {
        "unsupported" -> DeviceAudioErrorKind.Unsupported
        "cancelled" -> DeviceAudioErrorKind.Cancelled
        "timeout" -> DeviceAudioErrorKind.Timeout
        "invalid_request" -> DeviceAudioErrorKind.InvalidRequest
        "media_too_large" -> DeviceAudioErrorKind.MediaTooLarge
        else -> DeviceAudioErrorKind.Unavailable
    }, "Provider audio failed. Open audio and provider settings to recover.")
}
