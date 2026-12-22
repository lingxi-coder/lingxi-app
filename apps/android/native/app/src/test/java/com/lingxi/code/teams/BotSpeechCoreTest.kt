package com.lingxi.code.teams

import org.junit.Test
import org.junit.Assert.*
import java.nio.ByteBuffer
import java.nio.ByteOrder

class BotSpeechCoreTest {
    private fun wave(seconds: Int): ByteArray {
        val size = seconds * 16000
        return ByteBuffer.allocate(44 + size).order(ByteOrder.LITTLE_ENDIAN).apply {
            putInt(0x46464952); putInt(size + 36); putInt(0x45564157); putInt(0x20746d66)
            putInt(16); putInt(65537); putInt(8000); putInt(16000); putInt(1048578)
            putInt(0x61746164); putInt(size)
        }.array()
    }

    @Test fun boundedWindowsAndPartialRetry() {
        val bytes = wave(51)
        val file = BotWave(bytes)
        assertEquals(3, file.count)
        assertEquals(listOf(800000, 820800, 52800), (0 until file.count).map { file.decode(it).size })
        assertThrows(IllegalArgumentException::class.java) { BotWave(bytes.copyOf(bytes.size - 1)) }
        assertThrows(IllegalArgumentException::class.java) { BotWave(wave(1801)) }
        val rows = SpeechParts(3)
        rows.finish(0, "出发去北京")
        rows.finish(1, null)
        rows.finish(2, "train station home")
        assertNull(rows.joined())
        assertEquals(1, rows.next(1))
        rows.finish(1, "去北京 train station")
        assertEquals("出发去北京\ntrain station\nhome", rows.joined())
        assertNull(rows.next(2))
        assertFalse(validCallText(" /approve"))
        assertFalse(validCallText("字".repeat(2731)))
    }

    @Test fun vadResetBargeAndTimeLimit() {
        val vad = CallDetector()
        var starts = 0
        fun feed(n: Int, sample: Byte) = vad.accept(ByteArray(n * 640) { sample }) { starts++ }
        assertNull(feed(3, 8))
        assertEquals(0, starts)
        vad.reset()
        assertNull(feed(4, 8))
        assertEquals(1, starts)
        assertEquals(37 * 640, feed(33, 0)?.size)
        assertEquals(800000, feed(1250, 8)?.size)
        assertEquals(2, starts)
        assertNull(vad.finish())
    }
}
