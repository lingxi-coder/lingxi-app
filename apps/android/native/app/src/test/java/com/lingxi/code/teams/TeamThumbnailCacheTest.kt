package com.lingxi.code.teams

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class TeamThumbnailCacheTest {
    private fun key(id: String, digest: String = "digest") = TeamThumbnailKey(id, digest)

    @Test fun reusesRecentPicturesAndEvictsByBytes() {
        val cache = TeamThumbnailCache<Any>(byteLimit = 10)
        val onscreen = Any()
        cache.store(key("current"), onscreen, 4)
        cache.store(key("older"), Any(), 4)

        assertSame(onscreen, cache.reuse(key("current")))
        cache.store(key("new"), Any(), 6)
        assertNull(cache.peek(key("older")))
        assertSame(onscreen, cache.peek(key("current")))

        val visibleRow = cache.peek(key("current"))
        cache.store(key("large"), Any(), 10)
        assertNull(cache.peek(key("current")))
        assertSame(onscreen, visibleRow)
    }

    @Test fun holdsReusableBytesWithinBudgetAfterReplacement() {
        val cache = TeamThumbnailCache<String>(byteLimit = 10)
        cache.store(key("replace"), "original", 6)
        cache.store(key("keep"), "second", 4)
        cache.store(key("replace"), "smaller", 3)
        cache.store(key("add"), "third", 3)
        cache.store(key("oversized"), "uncached", 11)

        assertEquals("smaller", cache.peek(key("replace")))
        assertEquals("second", cache.peek(key("keep")))
        assertEquals("third", cache.peek(key("add")))
        assertNull(cache.peek(key("oversized")))
    }

    @Test fun isolatesAttachmentDigestsAndConversationCaches() {
        val previous = TeamThumbnailCache<String>(byteLimit = 10)
        val next = TeamThumbnailCache<String>(byteLimit = 10)
        previous.store(key("file", "original"), "first", 4)

        assertNull(previous.reuse(key("file", "replacement")))
        assertNull(next.reuse(key("file", "original")))
        assertEquals("first", previous.reuse(key("file", "original")))
    }
}
