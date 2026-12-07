package com.lingxi.code.teams

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.time.ZoneId

private val teamTimeZone = Regex("^[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)*$")
private val teamScheduleCursor = Regex("^[0-9]{1,16}:[A-Za-z0-9_-]{8,64}$")

internal fun validTeamScheduleCursor(value: Any?): Boolean =
    value is String && teamScheduleCursor.matches(value) && value.substringBefore(':').toLong() <= 9007199254740991L

internal fun validTeamTimeZone(value: Any?): Boolean =
    value is String && value.length <= 128 && teamTimeZone.matches(value)

internal fun validChatScheduleField(key: String, raw: Any?): Boolean {
    if (raw !is String || '\u0000' in raw) return false
    val value = raw.trim()
    return when (key) {
        "title" -> value.length in 1..120
        "prompt" -> value.toByteArray(Charsets.UTF_8).size in 1..8192
        "cron" -> value.toByteArray(Charsets.UTF_8).size in 1..160
        "timeZone" -> validTeamTimeZone(raw)
        else -> false
    }
}

internal data class TeamChatScheduleScope(val conversationId: String, val channelGeneration: Long?) {
    fun payload() = JSONObject().put("conversationId", conversationId).apply {
        channelGeneration?.let { put("channelGeneration", it) }
    }
}

internal fun TeamMessageConversation.chatScheduleScope(uid: String): TeamChatScheduleScope? {
    if ("user:$uid" !in participants) return null
    return when (kind) {
        "bot_dm" -> TeamChatScheduleScope(id, null).takeIf { sharedBotIds.size == 1 }
        "channel" -> channelGeneration("user:$uid").takeIf { it > 0 }?.let { TeamChatScheduleScope(id, it) }
        else -> null
    }
}

/** A schedule's zone as this device knows it. The service takes any name Intl knows, in any case, so names match without case. */
internal fun teamScheduleZone(name: String): ZoneId? =
    runCatching { ZoneId.of(name) }.getOrNull()
        ?: ZoneId.getAvailableZoneIds().firstOrNull { it.equals(name, ignoreCase = true) }?.let { ZoneId.of(it) }

internal fun teamSubmitTimeZone(conversation: TeamMessageConversation?, uid: String, targets: List<String>): String? {
    if (targets.isEmpty() || conversation?.chatScheduleScope(uid) == null) return null
    val zone = ZoneId.systemDefault().id
    return zone.takeIf { validTeamTimeZone(it) && it in ZoneId.getAvailableZoneIds() }
}

internal enum class TeamChatScheduleAction(val wireValue: String) {
    Update("update"),
    Pause("pause"),
    Resume("resume"),
    Cancel("cancel"),
}

/** An unchanged revision and payload are the same intent, even if the previous response was lost. */
internal fun teamScheduleChangeCommandId(uid: String, teamId: String, generation: Long, payload: JSONObject): String {
    val key = JSONArray().put("changeChatSchedule").put(uid).put(teamId).put(generation)
    payload.keys().asSequence().sorted().forEach { field -> key.put(field).put(payload.get(field)) }
    return MessageDigest.getInstance("SHA-256").digest(key.toString().toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }
}

internal data class TeamChatSchedulePage(val schedules: List<TeamChatSchedule>, val nextCursor: String?) {
    fun replace(schedule: TeamChatSchedule) =
        copy(schedules = schedules.map { if (it.id == schedule.id) schedule.summary() else it })
}

internal data class TeamChatScheduleDraft(val title: String, val prompt: String, val cron: String, val timeZone: String) {
    fun trimmed() = TeamChatScheduleDraft(title.trim(), prompt.trim(), cron.trim(), timeZone.trim())

    fun isValid() = validChatScheduleField("title", title) && validChatScheduleField("prompt", prompt) &&
        validChatScheduleField("cron", cron) && validChatScheduleField("timeZone", timeZone)

    fun writeTo(payload: JSONObject): JSONObject = payload.put("title", title.trim()).put("prompt", prompt.trim())
        .put("cron", cron.trim()).put("timeZone", timeZone.trim())
}

internal data class TeamChatScheduleRun(val scheduledFor: Long, val state: String, val reason: String?, val resultText: String? = null) {
    companion object {
        fun parse(value: JSONObject) = TeamChatScheduleRun(
            value.getLong("scheduledFor"), value.getString("state"), value.stringOrNull("reason"),
            (value.opt("resultText") as? String)?.takeIf(String::isNotBlank),
        )
    }
}

internal data class TeamChatScheduleMiss(val from: Long, val through: Long, val reason: String) {
    companion object {
        fun parse(value: JSONObject) = TeamChatScheduleMiss(value.getLong("from"), value.getLong("through"), value.getString("reason"))
    }
}

internal data class TeamChatSchedule(
    val id: String,
    val sharedBotId: String,
    val conversationId: String,
    val details: TeamChatScheduleDraft,
    val status: String,
    val revision: Long,
    val nextRunAt: Long?,
    val lastRun: TeamChatScheduleRun?,
    val canManage: Boolean,
    val canDisable: Boolean,
    val lastMissed: TeamChatScheduleMiss? = null,
    val pendingRun: TeamChatScheduleRun? = null,
    val pauseReason: String? = null,
) {
    fun summary() = copy(details = details.copy(prompt = ""))

    val distinctPendingRun get() = pendingRun?.takeUnless {
        it.scheduledFor == lastRun?.scheduledFor && it.state == lastRun.state
    }

    fun actions(): List<TeamChatScheduleAction> = when (status) {
        "active" -> buildList {
            if (canManage) add(TeamChatScheduleAction.Update)
            if (canManage || canDisable) {
                add(TeamChatScheduleAction.Pause)
                add(TeamChatScheduleAction.Cancel)
            }
        }
        "paused" -> buildList {
            if (canManage) {
                add(TeamChatScheduleAction.Update)
                add(TeamChatScheduleAction.Resume)
            }
            if (canManage || canDisable) add(TeamChatScheduleAction.Cancel)
        }
        else -> emptyList()
    }

    companion object {
        fun parse(value: JSONObject) = TeamChatSchedule(
            id = value.getString("id"),
            sharedBotId = value.getString("sharedBotId"),
            conversationId = value.getString("conversationId"),
            details = TeamChatScheduleDraft(
                value.getString("title"), value.getString("prompt"), value.getString("cron"), value.getString("timeZone"),
            ),
            status = value.getString("status"),
            revision = value.getLong("revision"),
            nextRunAt = value.opt("nextRunAt").let { (it as? Number)?.toLong() },
            pauseReason = value.opt("pauseReason") as? String,
            lastRun = value.optJSONObject("lastRun")?.let(TeamChatScheduleRun::parse),
            canManage = value.getBoolean("canManage"),
            canDisable = value.getBoolean("canDisable"),
            lastMissed = value.optJSONObject("lastMissed")?.let(TeamChatScheduleMiss::parse),
            pendingRun = value.optJSONObject("pendingRun")?.let(TeamChatScheduleRun::parse)
                ?.takeIf { it.state == "offline" || it.state == "busy" },
        )
    }
}
