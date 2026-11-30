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

/** Dwell is per committed message, so a row entering the viewport does not restart its neighbours' clocks. */
internal class TeamReadVisibility {
    private val visibleSince = mutableMapOf<Long, Long>()
    private val seen = sortedSetOf<Long>()
    private var through = 0L

    fun pause() = visibleSince.clear()

    fun observe(readThrough: Long, visible: Set<Long>, nowMs: Long): Long? {
        through = maxOf(through, readThrough)
        val previous = through
        seen.headSet(through, true).clear()
        val iterator = visibleSince.iterator()
        while (iterator.hasNext()) {
            val (seq, since) = iterator.next()
            val qualified = nowMs - since >= 300
            if (seq > through && qualified) seen.add(seq)
            if (seq <= through || qualified || seq !in visible) iterator.remove()
        }
        while (seen.remove(through + 1)) through++
        // Match the retained message window, keeping the nearest gaps while browsing ahead.
        while (seen.size > 200) seen.pollLast()
        for (seq in visible) {
            if (seq > through && seq !in seen && (seen.size < 200 || seq < seen.last())) visibleSince.putIfAbsent(seq, nowMs)
        }
        return through.takeIf { it > previous }
    }

    fun nextDelay(nowMs: Long): Long? = visibleSince.values.minOrNull()?.let { (it + 300 - nowMs).coerceAtLeast(1) }
}
