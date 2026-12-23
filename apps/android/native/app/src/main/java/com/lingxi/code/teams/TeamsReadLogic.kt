package com.lingxi.code.teams

/** When the app marks a conversation read by itself (D12, SPEC-mobile-team-bot-ui section 6.3 and 8.6). */
internal object TeamsReadLogic {
    /** The newest message must stay in the viewport this long. `null` disables automatic mark-read. */
    val AUTO_MARK_READ_MS: Long? = 1000L

    /**
     * The `seq` to send as `lastReadSeq`, or null for "do nothing". Never offline, never from the cache, never in the
     * background, and only when the newest *rendered* message is ahead of the watermark and has been at the bottom
     * of the viewport for at least [thresholdMs] ([atBottomMs] = how long it has been there, null = not at the bottom).
     */
    fun autoMarkReadSeq(online: Boolean, fromCache: Boolean, foreground: Boolean, atBottomMs: Long?, newestRenderedSeq: Long, lastReadSeq: Long, thresholdMs: Long? = AUTO_MARK_READ_MS): Long? {
        if (thresholdMs == null || !online || fromCache || !foreground) return null
        if (atBottomMs == null || atBottomMs < thresholdMs) return null
        return newestRenderedSeq.takeIf { it > lastReadSeq }
    }
}

/** Measure each committed row independently using the caller's monotonic clock. */
internal class MessageDwell<T> {
    private val since = mutableMapOf<T, Long>()

    fun pause() = since.clear()

    fun observe(visible: Set<T>, nowMs: Long, countDepartures: Boolean = false): Set<T> {
        val qualified = since.filter { (id, start) -> (countDepartures || id in visible) && nowMs - start >= 300 }.keys.toSet()
        since.keys.retainAll(visible)
        visible.forEach { since.putIfAbsent(it, nowMs) }
        since.keys.removeAll(qualified)
        return qualified
    }

    fun nextDelay(nowMs: Long): Long? = since.values.minOrNull()?.let { (it + 300 - nowMs).coerceAtLeast(1) }
}

internal class TeamReadVisibility {
    private val dwell = MessageDwell<Long>()
    private val seen = sortedSetOf<Long>()
    private val knownBridges = sortedSetOf<Long>()
    // Compact contiguous non-counting pages without acknowledging their unseen tail.
    private var bridgedThrough = 0L

    private fun extendBridge() {
        bridgedThrough = maxOf(bridgedThrough, through)
        while (bridgedThrough < Long.MAX_VALUE && knownBridges.remove(bridgedThrough + 1)) bridgedThrough++
    }
    private var through = 0L

    fun pause() = dwell.pause()

    fun observe(readThrough: Long, visible: Set<Long>, nowMs: Long, bridges: Set<Long> = emptySet()): Long? {
        through = maxOf(through, readThrough)
        val previous = through
        seen.headSet(through, true).clear()
        // A page can end with a non-counting row. Only a later exposure can consume it.
        knownBridges.addAll(bridges)
        knownBridges.headSet(maxOf(through, bridgedThrough), true).clear()
        extendBridge()
        val eligible = visible.filterTo(mutableSetOf()) {
            it > through && it !in seen && (seen.size < 200 || it < seen.last())
        }
        seen.addAll(dwell.observe(eligible, nowMs, countDepartures = true).filter { it > through })
        for (seq in seen.toList()) {
            if (seq - 1 > bridgedThrough) break
            seen.remove(seq)
            through = seq
            extendBridge()
        }
        while (knownBridges.size > 200) knownBridges.pollLast()
        while (seen.size > 200) seen.pollLast()
        return through.takeIf { it > previous }
    }

    fun nextDelay(nowMs: Long) = dwell.nextDelay(nowMs)
}
