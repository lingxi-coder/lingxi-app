package com.lingxi.code.teams

import org.junit.Test
import org.junit.Assert.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import java.nio.ByteBuffer
import java.nio.ByteOrder

class BotSpeechCoreTest {
    @Test fun playbackSkipsRecognitionOverlapAndClearsEachChunk() = runBlocking {
        for (seconds in listOf(25, 26, 51)) {
            val bytes = wave(seconds)
            val input = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            for (i in 0 until seconds * 8000) input.putShort(44 + i * 2, (i % 32767).toShort())
            val source = BotWave(bytes)
            val expected = (0 until source.count).map { source.decode(it) }
            var chunks = 0
            var previous: ByteArray? = null
            BotWave.play(bytes) { pcm ->
                previous?.let { assertTrue(it.all { byte -> byte == 0.toByte() }) }
                val window = chunks / 25
                val start = (chunks % 25) * 32000 + if (window == 0) 0 else 20800
                assertArrayEquals(expected[window].copyOfRange(start, start + 32000), pcm)
                previous = pcm
                chunks++
            }
            assertEquals(seconds, chunks)
            assertTrue(bytes.all { it == 0.toByte() })
            assertTrue(checkNotNull(previous).all { it == 0.toByte() })
        }
    }

    @Test fun playbackStopsOnFirstRejectedChunkAndClearsInput() = runBlocking {
        val input = wave(51)
        input.fill(7, 44)
        var writes = 0
        var rejected: ByteArray? = null
        val failure = runCatching {
            BotWave.play(input) { chunk ->
                writes++
                rejected = chunk
                throw CancellationException("reply revoked")
            }
        }.exceptionOrNull()
        assertTrue(failure is CancellationException)
        assertEquals(1, writes)
        assertTrue(checkNotNull(rejected).all { it == 0.toByte() })
        assertTrue(input.all { it == 0.toByte() })
    }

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
