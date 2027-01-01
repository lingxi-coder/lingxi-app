package com.lingxi.code.bots

import android.content.Context
import com.lingxi.code.bindings.android.HostedBotCancellation
import com.lingxi.code.bindings.android.evaluateBotReply
import com.lingxi.code.bindings.android.teamBotReplyWav
import com.lingxi.code.project.BotVoice
import com.lingxi.code.secure.AndroidSecureStorageAdapter
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.teams.BotVoiceDelivery
import com.lingxi.code.voice.audio.AudioOwnerKey
import com.lingxi.code.voice.audio.DeviceAudioRoutePolicy
import com.lingxi.code.voice.audio.DeviceAudioOperation
import com.lingxi.code.voice.audio.DeviceAudioResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.util.Base64
import java.util.UUID

/** The publication stores this reference locally. Never put the secret in the draft or a team payload. */
internal data class BotDecisionRoute(val provider: String, val model: String, val id: String) {
    fun valid() = provider in listOf("openai", "jev") && model.matches(Regex("[A-Za-z0-9._:/-]{1,256}")) &&
        "://" !in model && runCatching { UUID.fromString(id).toString() == id }.getOrDefault(false)

    fun json() = JSONObject().put("provider", provider).put("model", model).put("id", id)
    fun account(uid: String, team: String, generation: Long, bot: String) =
        teamDigest(JSONArray(listOf(uid, team, generation, bot, provider, id)).toString())

    companion object {
        const val SERVICE = "bot-decision-v1"
        fun decode(o: JSONObject) = BotDecisionRoute(o.getString("provider"), o.getString("model"), o.getString("id"))
            .also { require(it.valid()) }
    }
}

internal typealias BotDecisionCall = suspend (BotDecisionRoute, String, String, String, Long) -> Double
internal typealias BotSpeechCall = suspend (BotVoice, String, Long) -> ByteArray

internal class BotTeamServices(private val context: Context, private val binding: PersonalTeamBinding,
                               private val current: () -> Boolean) {
    suspend fun decide(route: BotDecisionRoute, policy: String, kind: String, message: String, revision: Long): Double =
        withContext(Dispatchers.IO) {
            check(route.valid() && binding.autoReply?.decision == route && current())
            val slot = route.account(binding.uid, binding.teamId, binding.generation, binding.projectId)
            val key = checkNotNull(AndroidSecureStorageAdapter(context).retrieve(BotDecisionRoute.SERVICE, slot))
            try {
                currentCoroutineContext().ensureActive()
                check(current())
                HostedBotCancellation().use { stop ->
                    try {
                        evaluateBotReply(route.provider, route.model, key.decodeToString(), policy, kind, message, revision, stop)
                    } catch (e: CancellationException) { stop.cancel(); throw e }
                }
            } finally { key.fill(0) }
        }

    suspend fun speak(voice: BotVoice, text: String, budget: Long): ByteArray {
        check(current() && voice == binding.replyVoice && voice.teamEligible())
        val snapshot = AndroidAudioServiceProvider.get(context).configurationSnapshot()
        val operation = DeviceAudioOperation.Synthesize(text, null, null, null,
            voice.resolved(snapshot.configuration), snapshot.revision, requireOnDeviceVoice = true)
        val result = AndroidAudioServiceProvider.perform(context,
            AudioOwnerKey.ui("team-reply-" + UUID.randomUUID()), operation, timeoutBudgetMs = budget,
            routePolicy = DeviceAudioRoutePolicy.HOST_CONFIGURED_LOCAL_ONLY)
        check(current() && result is DeviceAudioResult.Synthesized)
        return teamBotReplyWav(result.pcm, result.sampleRateHz.toUInt())
    }
}

// A publication pins the reviewed route. It must never start sending text to a different global provider.
internal fun BotVoice.teamEligible() = valid() && reply != "text" && source in setOf("system", "offline")
internal fun BotVoice.acceptsTeamInput(input: String?) = input in setOf("voice_message", "text") &&
    BotVoiceDelivery.resolve(1, reply, input.orEmpty(), "approved", teamEligible()) == BotVoiceDelivery.VOICE
internal fun BotVoice.teamSnapshot() = copy(rate = rate ?: 1.0)
internal fun PersonalTeamBinding.voicePreference(): JSONObject? {
    val voice = replyVoice?.takeIf { friendUid == null && !teamId.startsWith("f_") && it.teamEligible() } ?: return null
    val preset = teamDigest(JSONArray(listOf("team-voice-v1", deploymentId, revision, profileRevision,
        voice.source, voice.model, voice.profile, voice.voice, voice.reply, voice.rate)).toString())
    return JSONObject().put("preset", preset).put("mode", voice.reply)
}

internal class TeamVoiceClaim(val task: String, val preset: String, val attempt: String = UUID.randomUUID().toString()) {
    private fun request(binding: PersonalTeamBinding) = binding.hostFields().put("taskId", task).put("attemptId", attempt)
    fun claim(binding: PersonalTeamBinding) = request(binding).put("preset", preset)
    fun admitted(reply: JSONObject): Boolean = reply.optString("taskId") == task &&
        reply.optString("version").matches(Regex("[0-9a-f]{64}")) && reply.optLong("remainingMs") in 1..90000
    fun finish(binding: PersonalTeamBinding, version: String, wav: ByteArray?) =
        request(binding).put("version", version).apply {
            if (wav != null) put("wav", Base64.getEncoder().encodeToString(wav))
        }
}
