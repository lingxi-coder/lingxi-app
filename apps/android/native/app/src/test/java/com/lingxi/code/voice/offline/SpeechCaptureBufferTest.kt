package com.lingxi.code.voice.offline

import org.junit.Assert.*
import org.junit.Test

class SpeechCaptureBufferTest {
    @Test fun twelveSecondsPreserveBatchSamplesAndReuseTheStreamingFrame() {
        val batch = SpeechCaptureBuffer(streaming = false)
        val realtime = SpeechCaptureBuffer(streaming = true)
        val input = ShortArray(SpeechCaptureBuffer.FRAME)
        val recording = FloatArray(SpeechCaptureBuffer.SAMPLE_RATE * 12)
        var previous: FloatArray? = null
        repeat(SpeechCaptureBuffer.MAX_FRAMES) { frame ->
            for (i in input.indices) {
                input[i] = (frame * input.size + i).toShort()
                recording[frame * input.size + i] = input[i] / 32768f
            }
            assertEquals(batch.append(input, input.size), realtime.append(input, input.size), 0.0)
            val samples = realtime.frame(input.size)
            if (previous != null) assertSame(previous, samples)
            previous = samples
            assertArrayEquals(recording.copyOfRange(frame * input.size, (frame + 1) * input.size), samples, 0f)
        }
        assertEquals(recording.size, realtime.count)
        assertArrayEquals(recording, batch.utterance(), 0f)
        assertThrows(IllegalStateException::class.java) { realtime.utterance() }
        assertThrows(IllegalArgumentException::class.java) { batch.append(input, 1) }
    }

    @Test fun partialReadsUseActualSamplesForHalfSecondThreshold() {
        val frame = ShortArray(SpeechCaptureBuffer.FRAME) { Short.MIN_VALUE }
        for (streaming in listOf(false, true)) {
            val buffer = SpeechCaptureBuffer(streaming)
            repeat(4) { buffer.append(frame, frame.size) }
            buffer.append(frame, frame.size - 1)
            assertFalse(buffer.hasEnoughAudio)
            buffer.append(frame, 1)
            assertTrue(buffer.hasEnoughAudio)
            if (streaming) assertArrayEquals(floatArrayOf(-1f), buffer.frame(1), 0f)
            else assertEquals(8000, buffer.utterance().size)
        }
    }
}
