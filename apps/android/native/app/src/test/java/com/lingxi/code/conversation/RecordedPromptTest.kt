package com.lingxi.code.conversation

import org.junit.Assert.*
import org.junit.Test
import com.lingxi.code.voice.audio.AudioConversationPreference
import com.lingxi.code.voice.audio.AudioCloudBinding
import com.lingxi.code.voice.audio.ProviderAudioCapability
import java.nio.ByteBuffer
import java.nio.ByteOrder

class RecordedPromptTest {
    @Test fun checksDurationAndFormat() {
        fun wave(n: Int) = ByteBuffer.allocate(n + 44).order(ByteOrder.LITTLE_ENDIAN)
            .put("RIFF".toByteArray()).putInt(n + 36).put("WAVEfmt ".toByteArray())
            .putInt(16).putInt(65537).putInt(16000).putInt(32000).putInt(1048578)
            .put("data".toByteArray()).putInt(n).array()
        assertTrue(validChatWave(wave(640000)))
        assertEquals(640000, voiceInput(wave(640000), 16000).size)
        assertEquals(960000, voiceInput(wave(640000), 24000).size)
        assertThrows(IllegalArgumentException::class.java) { voiceInput(wave(4), 44100) }
        for (n in listOf(0, 1, 640002)) assertFalse(validChatWave(wave(n)))
        for (i in 0..43) assertFalse(validChatWave(wave(1024).also { it[i]++ }))
    }

    @Test fun independentReplyPinsReadyModelAndProfile() {
        val id = "qwen3.8-omni-flash-realtime"
        val prefs = AudioConversationPreference(mode = "realtime", cloud = AudioCloudBinding("explicit_profile","p",id))
        val cap = ProviderAudioCapability(true,"ready",null,"p","qwen",id,listOf(id))
        assertEquals(NativeReplyTarget("p", id, null), NativeReplyTarget.from(prefs,cap))
        assertNull(NativeReplyTarget.from(prefs,cap.copy(profileId = "other")))
        assertNull(NativeReplyTarget.from(prefs,cap.copy(readiness = "unsupported")))
        assertNull(NativeReplyTarget.from(prefs,cap.copy(modelId = "other")))
        assertNull(NativeReplyTarget.from(prefs.copy(mode = "agent"),cap))
    }

    @Test fun onlyChatInputModels() {
        for (id in listOf("glm-4-voice", "qwen3.5-omni-plus", "gpt-audio", "gemini-2.5-pro")) assertTrue(chatAudioModel(id))
        for (id in listOf("glm-4", "qwen3-asr", "kimi-k2", "deepseek-chat", "gpt-realtime")) assertFalse(chatAudioModel(id))
    }
}
