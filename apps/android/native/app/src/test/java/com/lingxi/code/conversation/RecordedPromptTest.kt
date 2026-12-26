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
        for (n in listOf(2, 31998, 32000, 32002, 640000)) {
            val bytes = wave(n)
            val data = ByteArray(n).also { java.util.Random(123).nextBytes(it) }
            data.copyInto(bytes, 44)
            val pcm = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN)
            val expected = ByteBuffer.allocate(n / 2 * 3 / 2 * 2).order(ByteOrder.LITTLE_ENDIAN)
            for (i in 0 until expected.capacity() / 2) {
                val pos = 2 * i / 3
                val weight = 2 * i % 3
                val left = pcm.getShort(2 * pos).toInt()
                val right = pcm.getShort(2 * minOf(n / 2 - 1, pos + 1)).toInt()
                expected.putShort(((left * (3 - weight) + right * weight) / 3).toShort())
            }
            for (rate in listOf(16000, 24000)) {
                val output = java.io.ByteArrayOutputStream()
                for (chunk in voiceInputChunks(bytes, rate)) {
                    assertTrue(chunk.size in 1..rate * 2)
                    output.write(chunk)
                }
                assertArrayEquals(if (rate == 16000) data else expected.array(), output.toByteArray())
            }
        }
        assertThrows(IllegalArgumentException::class.java) { voiceInputChunks(wave(4), 44100) }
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
