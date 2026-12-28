package com.lingxi.code.voice.audio

internal fun audioPlaybackTimeoutMs(frameCount: Int, sampleRate: Int): Long {
    val safeSampleRate = sampleRate.coerceAtLeast(1)
    val expectedMs = (
        frameCount.coerceAtLeast(0).toLong() * 1_000L + safeSampleRate - 1
    ) / safeSampleRate
    return (expectedMs + PLAYBACK_TIMEOUT_GRACE_MS)
        .coerceIn(PLAYBACK_TIMEOUT_GRACE_MS, MAX_PLAYBACK_TIMEOUT_MS)
}

private const val PLAYBACK_TIMEOUT_GRACE_MS = 5_000L
private const val MAX_PLAYBACK_TIMEOUT_MS = 10 * 60 * 1_000L
