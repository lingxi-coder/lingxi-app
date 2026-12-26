package com.lingxi.code.teams

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.min
import kotlin.math.roundToInt

/** Mirrors packages/teams/voice-input. Keep only the input and one decoded window. */
internal class BotWave(private val input: ByteArray) {
    companion object {
        const val MAX = 64 * 1024 * 1024
        const val PLAYBACK_RATE = 16_000

        /** The writer consumes each chunk before returning. Wipe even malformed or cancelled input. */
        suspend fun play(input: ByteArray, write: suspend (ByteArray) -> Unit) {
            try {
                val source = BotWave(input)
                // Use one continuous output sample clock. The 650 ms overlap belongs to ASR only.
                val samples = ((source.frames.toLong() * PLAYBACK_RATE + source.hz - 1) / source.hz).toInt()
                for (start in 0 until samples step PLAYBACK_RATE) {
                    val chunk = ByteArray(min(PLAYBACK_RATE, samples - start) * 2)
                    try {
                        withContext(Dispatchers.Default) { source.decodeInto(chunk, 0, start) }
                        write(chunk)
                    } finally { chunk.fill(0) }
                }
            } finally { input.fill(0) }
        }
    }
    private val data = ByteBuffer.wrap(input).order(ByteOrder.LITTLE_ENDIAN)
    private var offset = 0
    private var hz = 0
    private var channels = 0
    private var frames = 0
    val durationMs: Int
    val count: Int
    init {
        fun word(pos: Int) = data.getShort(pos).toInt() and 65535
        require(input.size in 46..MAX && data.getInt(0) == 0x46464952 && data.getInt(4) == input.size - 8 && data.getInt(8) == 0x45564157)
        var pos = 12
        var chunks = 0
        while (pos < input.size) {
            require(++chunks <= 256 && pos + 8 <= input.size)
            val size = data.getInt(pos + 4)
            val start = pos + 8
            require(size in 0..input.size - start && start + size + size % 2 <= input.size)
            when (data.getInt(pos)) {
                0x20746d66 -> {
                    require(hz == 0 && size >= 16 && word(start) == 1 && word(start + 14) == 16)
                    channels = word(start + 2)
                    hz = data.getInt(start + 4)
                    require(channels in 1..2 && hz in 8000..48000 && word(start + 12) == channels * 2 && data.getInt(start + 8) == hz * channels * 2)
                }
                0x61746164 -> {
                    require(offset == 0 && hz > 0 && size > 0 && size % (channels * 2) == 0)
                    offset = start
                    frames = size / (channels * 2)
                }
            }
            pos = start + size + size % 2
        }
        require(hz > 0 && frames * 10 >= hz && frames <= 1800 * hz)
        durationMs = ((frames * 1000L + hz - 1) / hz).toInt()
        count = (durationMs + 24999) / 25000
    }

    fun decode(index: Int): ByteArray {
        require(index in 0 until count)
        val first = ((index * 25000L - 650).coerceAtLeast(0) * hz / 1000).toInt()
        val end = min(frames, ((index + 1) * 25 * hz))
        val size = (((end - first).toLong() * PLAYBACK_RATE + hz - 1) / hz).toInt()
        return ByteArray(size * 2).also { decodeInto(it, first, 0) }
    }

    private fun decodeInto(output: ByteArray, first: Int, sampleOffset: Int) {
        val pcm = ByteBuffer.wrap(output).order(ByteOrder.LITTLE_ENDIAN)
        fun sample(frame: Int): Double {
            val p = offset + min(frame, frames - 1) * channels * 2
            val left = data.getShort(p).toInt()
            return if (channels == 1) left.toDouble() else (left + data.getShort(p + 2)) / 2.0
        }
        for (i in 0 until output.size / 2) {
            val at = first + (sampleOffset + i) * hz.toDouble() / PLAYBACK_RATE
            val n = at.toInt()
            val a = at - n
            pcm.putShort((sample(n) * (1 - a) + sample(n + 1) * a).roundToInt().toShort())
        }
    }

    fun clear() = input.fill(0)
}

/** Local only. No submission, messaging or file access in this state machine. */
internal class SpeechParts(val count: Int) {
    private val rows = arrayOfNulls<String>(count)
    private val tries = IntArray(count)
    val done get() = rows.count { it != null }
    fun next(pass: Int) = rows.indices.firstOrNull { rows[it] == null && tries[it] == pass && pass in 0..2 }
    fun finish(index: Int, text: String?) {
        require(rows[index] == null && tries[index] < 3)
        tries[index]++
        rows[index] = text?.trim()?.takeIf { it.length in 1..8192 }
    }
    fun joined(): String? {
        if (done != count) return null
        var prior = ""
        val result = mutableListOf<String>()
        for (row in rows.filterNotNull()) {
            var value = row
            for (n in min(36, min(prior.length, row.length)) downTo 3) {
                val prefix = row.take(n)
                if (!prior.endsWith(prefix)) continue
                if (prefix.all { it in '\u3400'..'\u9fff' || it in '\u3041'..'\u30ff' } ||
                    n >= 6 && prefix.trim().any { it.isWhitespace() } && (prior.length == n || prior[prior.length - n - 1].isWhitespace())
                    && (row.length == n || row[n].isWhitespace() || row[n] in ".,!?")) {
                    value = row.drop(n).trimStart()
                    break
                }
            }
            if (value.isNotEmpty()) result += value
            prior = row
        }
        return result.joinToString("\n")
    }
}

internal fun validCallText(text: String) = text.trim().let { it.isNotEmpty() && !it.startsWith('/') && it.toByteArray().size <= 8192 }

/** 20 ms at 16 kHz, 240 ms pre-roll, 80 ms speech, 660 ms endpoint. */
internal class CallDetector {
    private val window = ByteArray(800000)
    private val partial = ByteArray(640)
    private var used = 0
    private var fill = 0
    private var loud = 0
    private var quiet = 0
    var capturing = false
        private set
    fun reset() {
        window.fill(0, 0, used)
        partial.fill(0)
        used = 0; fill = 0; loud = 0; quiet = 0; capturing = false
    }
    fun finish(): ByteArray? {
        val result = if (capturing && used >= 3200) window.copyOf(used) else null
        reset()
        return result
    }
    fun accept(bytes: ByteArray, onStart: () -> Unit): ByteArray? {
        for (byte in bytes) {
            partial[fill++] = byte
            if (fill < 640) continue
            fill = 0
            var energy = 0L
            for (n in 0 until 640 step 2) {
                val sample = (partial[n].toInt() and 255) or (partial[n + 1].toInt() shl 8)
                energy += sample.toLong() * sample
            }
            if (energy > 320 * 650L * 650) { loud++; quiet = 0 } else { loud = 0; quiet++ }
            if (!capturing && used == 12 * 640) { window.copyInto(window, 0, 640, used); used -= 640 }
            partial.copyInto(window, used)
            used += 640
            if (!capturing && loud >= 4) { capturing = true; onStart() }
            if (capturing && (used == window.size || quiet >= 33)) return finish()
        }
        return null
    }
}
