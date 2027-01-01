package com.lingxi.code.bots

import com.lingxi.code.bindings.android.BotPayloadFile
import com.lingxi.code.project.BotVoice
import com.lingxi.code.voice.audio.AudioConfigurationV4
import com.lingxi.code.voice.audio.AudioSource
import com.lingxi.code.voice.audio.AudioSpeechPreference
import com.lingxi.code.voice.audio.AudioVoiceSelection
import org.junit.Assert.*
import org.junit.Test

class BotPreferencesTest {
    @Test fun validatesFoldersAttachmentsAndAmbiguousNamesBeforePassingBytesToRust() {
        fun file(path: String) = BotPayloadFile(path, byteArrayOf(0, -1, 3))
        val main = file("SKILL.md")
        val asset = file("assets/嵌套/ref.png")
        assertEquals(2, checkedBotFiles(listOf(main, asset), true).size)
        assertThrows(IllegalArgumentException::class.java) { checkedBotFiles(listOf(asset), true) }
        for (bad in listOf("../out", "/abs", "x\\y", "a//b", "a/./b", "skill.md", "bad:stream")) {
            assertThrows(IllegalArgumentException::class.java) { checkedBotFiles(listOf(main, file(bad)), true) }
        }
        assertThrows(IllegalArgumentException::class.java) { checkedBotFiles(List(17) { file("file$it") }, false) }
    }

    @Test fun voiceOverridesOnlyThisReplyAndClearsIncompatibleReferences() {
        val global = AudioConfigurationV4(rate = 1.25, speech = AudioSpeechPreference(AudioSource.SYSTEM,
            voice = AudioVoiceSelection(AudioSource.SYSTEM, "old")))
        assertEquals(global, BotVoice().resolved(global))
        val offline = BotVoice("voice", "offline", "kitten", "1", rate = 0.8)
        val result = offline.resolved(global)
        assertTrue(result.autoPlayReplies)
        assertEquals("kitten", result.speech.offlineModelId)
        assertEquals(0.8, result.rate, 0.001)
        assertFalse(global.autoPlayReplies)
        assertEquals("old", global.speech.voice!!.id)
        val cloud = BotVoice("text", "provider", "tts", "A", "profile")
        assertEquals(cloud, BotVoice.decode(cloud.json()))
        assertEquals("profile", cloud.resolved(result).speech.cloud.profileId)
        assertFalse(cloud.resolved(result).autoPlayReplies)
        assertNull(cloud.resolved(result).speech.offlineModelId)
        assertEquals(1.0, cloud.resolved(result).rate, 0.001)
        assertFalse(cloud.copy(rate = 1.5).valid())
        assertFalse(cloud.copy(profile = "https://example.org").valid())
        assertFalse(offline.copy(model = "").valid())
        assertFalse(BotVoice(rate = Double.NaN).valid())
    }

    @Test fun addressedOverridesQuietAndCooldownAndThresholdsUseRoundedScores() {
        val rules = BotReplyPolicy(start = "22:00", end = "06:00", zone = "UTC", cooldown = "20",
            approval = "uncertain", keywords = "help，消息")
        assertEquals(rules, BotReplyPolicy.decode(rules.json()))
        val noon = 12 * 3600000L
        fun decide(t: Long, text: String = "", previous: Long? = null, p: Double? = null) =
            rules.decide(false, false, text, t, previous, p)
        assertEquals("quiet_hours", decide(22 * 3600000L, "help").reason)
        assertEquals("quiet_hours", decide(1).reason)
        assertEquals("keyword", decide(noon / 2, "Ｈｅｌｐ").reason)
        assertEquals("decline", decide(noon, "helper").tier)
        assertEquals("rule", decide(noon, "收到消息了").tier)
        assertEquals("cooldown", decide(noon, "help", noon - 19999).reason)
        assertEquals("keyword", decide(noon, "help", noon - 20000).reason)
        assertEquals("addressed", rules.decide(false, true, "", 1, 1).tier)
        assertEquals("run", rules.decide(true, false, "", 1, 1).action)
        assertEquals("decline", decide(noon, p = 0.299).tier)
        assertEquals("may_decline", decide(noon, p = 0.2996).tier)
        assertEquals("run", decide(noon, p = 0.75).tier)
        assertEquals("decline", decide(noon, p = Double.NaN).tier)
        assertTrue(rules.hold(true))
        assertFalse(rules.hold(false))
        assertFalse(rules.copy(low = "0.9").valid())
        assertFalse(rules.copy(start = "24:00").valid())
        assertFalse(rules.copy(zone = "Not/AZone").valid())
    }
}
