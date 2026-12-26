package com.lingxi.code.voice.offline

/** Realtime decoding consumes each frame immediately. Batch decoding needs the utterance. */
internal class SpeechCaptureBuffer(private val streaming: Boolean) {
    companion object {
        const val SAMPLE_RATE = 16_000
        const val FRAME = SAMPLE_RATE / 10
        const val MAX_FRAMES = 120
    }

    private val samples = FloatArray(if (streaming) FRAME else FRAME * MAX_FRAMES)
    var count = 0
        private set
    val hasEnoughAudio: Boolean get() = count >= SAMPLE_RATE / 2

    fun append(input: ShortArray, length: Int): Double {
        require(length in 1..FRAME && length <= input.size && count + length <= FRAME * MAX_FRAMES)
        val start = if (streaming) 0 else count
        var energy = 0.0
        for (i in 0 until length) {
            val sample = input[i] / 32768f
            samples[start + i] = sample
            energy += (sample * sample).toDouble()
        }
        count += length
        return energy
    }

    fun frame(length: Int): FloatArray {
        check(streaming)
        return if (length == FRAME) samples else samples.copyOf(length)
    }

    fun utterance(): FloatArray {
        check(!streaming)
        return if (count == samples.size) samples else samples.copyOf(count)
    }
}
