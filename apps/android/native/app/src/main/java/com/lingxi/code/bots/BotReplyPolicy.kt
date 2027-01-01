package com.lingxi.code.bots

import java.text.Normalizer
import java.time.Instant
import java.time.ZoneId
import kotlin.math.roundToInt
import org.json.JSONObject

/** The publication carries the daily cap only. Routing rules stay on the owning host. */
internal data class BotReplyPolicy(
    val daily: String = "10", val keywords: String = "", val policy: String = "",
    val start: String = "", val end: String = "", val zone: String = ZoneId.systemDefault().id,
    val cooldown: String = "0", val low: String = "0.30", val high: String = "0.75",
    val approval: String = "never",
    val decision: BotDecisionRoute? = null,
) {
    private val words get() = keywords.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }
    private fun folded(s: String) = Normalizer.normalize(s, Normalizer.Form.NFKC).lowercase()
    private fun matches(text: String, word: String): Boolean {
        if (word.isEmpty()) return false
        fun letter(c: Char) = c.isDigit() || when (Character.UnicodeScript.of(c.code)) {
            Character.UnicodeScript.LATIN, Character.UnicodeScript.GREEK, Character.UnicodeScript.CYRILLIC -> true
            else -> false
        }
        var at = text.indexOf(word)
        while (at >= 0) {
            val end = at + word.length
            if ((at == 0 || !letter(word.first()) || !letter(text[at - 1])) &&
                (end == text.length || !letter(word.last()) || !letter(text[end]))) return true
            at = text.indexOf(word, at + 1)
        }
        return false
    }

    fun valid(): Boolean {
        val clock = Regex("([01][0-9]|2[0-3]):[0-5][0-9]")
        val floor = low.toDoubleOrNull() ?: return false
        val ceiling = high.toDoubleOrNull() ?: return false
        return decision?.valid() != false && (daily.toIntOrNull() ?: 0) in 1..10000 && (cooldown.toIntOrNull() ?: -1) in 0..86400 &&
            policy.length <= 4000 && zone.length <= 64 && keywords.length <= 2080 && '\u0000' !in policy && '\u0000' !in keywords &&
            words.size <= 32 && words.all { it.length <= 64 } && floor in 0.0..ceiling && ceiling <= 1.0 &&
            approval in listOf("never", "uncertain", "always") &&
            (start.isEmpty() && end.isEmpty() || clock.matches(start) && clock.matches(end) &&
                start != end && runCatching { ZoneId.of(zone) }.isSuccess)
    }

    val decisionInstructions: String get() = policy.take(1000).dropLastWhile { it.isHighSurrogate() }

    fun hold(uncertain: Boolean) = approval == "always" || approval == "uncertain" && uncertain

    fun decide(dm: Boolean, addressed: Boolean, text: String, created: Long?, previous: Long?,
               probability: Double? = null): BotVerdict {
        if (addressed) return BotVerdict("run", "rule", "addressed")
        if (!dm) {
            if (created == null && (start.isNotEmpty() || cooldown.toInt() > 0))
                return BotVerdict("decline", "fallback", "message_unavailable")
            if (start.isNotEmpty()) {
                val now = Instant.ofEpochMilli(checkNotNull(created)).atZone(ZoneId.of(zone)).toLocalTime().toString().take(5)
                if (if (start < end) now >= start && now < end else now >= start || now < end)
                    return BotVerdict("decline", "quiet", "quiet_hours")
            }
            if (cooldown.toInt() > 0 && previous != null && previous > checkNotNull(created) - cooldown.toLong() * 1000)
                return BotVerdict("decline", "cooldown", "cooldown")
        }
        val content = folded(text)
        if (words.any { matches(content, folded(it)) }) return BotVerdict("run", "rule", "keyword")
        if (probability == null || probability !in 0.0..1.0)
            return BotVerdict(if (dm) "run" else "decline", "fallback", "decision_unavailable")
        val score = (probability * 1000).roundToInt() / 1000.0
        return when {
            score < low.toDouble() -> BotVerdict("decline", "decision", "below_threshold", score)
            score < high.toDouble() -> BotVerdict("run_may_decline", "decision", "between_thresholds", score)
            else -> BotVerdict("run", "decision", "above_threshold", score)
        }
    }

    fun json(): JSONObject = JSONObject().put("daily", daily).put("keywords", keywords).put("policy", policy)
        .put("start", start).put("end", end).put("zone", zone).put("cooldown", cooldown)
        .put("low", low).put("high", high).put("approval", approval).put("decision", decision?.json())

    companion object {
        fun decode(v: JSONObject) = BotReplyPolicy(v.getString("daily"), v.getString("keywords"), v.getString("policy"),
            v.getString("start"), v.getString("end"), v.getString("zone"), v.getString("cooldown"),
            v.getString("low"), v.getString("high"), v.getString("approval"),
            if (v.has("decision")) BotDecisionRoute.decode(v.getJSONObject("decision")) else null).also { require(it.valid()) }
    }
}

internal data class BotVerdict(val action: String, val source: String, val reason: String, val probability: Double? = null) {
    val tier get() = when {
        action == "decline" -> "decline"
        reason == "addressed" -> "addressed"
        source == "rule" -> "rule"
        action == "run_may_decline" -> "may_decline"
        else -> "run"
    }
}
