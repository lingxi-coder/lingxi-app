package com.lingxi.code.teams

import java.util.Base64
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class TeamVisualizationTransferTest {
    @Test fun liveDatasetTypeErrorsEndTheSubscription() {
        assertTrue(terminalVisualizationFailure("LIVE_DATASET"))
        assertTrue(terminalVisualizationFailure("LIVE_GRANT_CHANGED"))
        assertTrue(!terminalVisualizationFailure("DATA_UNAVAILABLE"))
        assertTrue(!terminalVisualizationFailure(null))
    }

    @Test fun templateIsLoadedOnceForConcurrentSurfaces() = runBlocking {
        val template = VisualizationTemplate()
        val loads = java.util.concurrent.atomic.AtomicInteger()
        val shells = List(12) { async { template.load { loads.incrementAndGet(); "shell" } } }.awaitAll()
        assertEquals(listOf("shell"), shells.distinct())
        assertEquals(1, loads.get())
    }

    @Test fun editorByteSizeMatchesUtf8EncodingForLargeUnicodePastes() {
        for (text in listOf("中文 \uD83E\uDD8B".repeat(40_000), "a\uD800b", "\u0000é€", "")) {
            assertEquals(text.toByteArray().size.toLong(), htmlByteLength(text))
        }
    }

    private suspend fun fixture(): Pair<TeamVisualizationTransfer.Prepared, String> {
        val size = TeamVisualizationTransfer.partBytes
        val html = "a".repeat(size - 1) + "订" + "b".repeat(size)
        return TeamVisualizationTransfer.prepare(objectOf("title" to "Chart", "html" to html, "assets" to JSONObject())) to html
    }

    @Test fun readsTwoPartsOutOfOrderAndReassemblesUnicodeAtItsOriginalOffset() = runBlocking {
        val (prepared, html) = fixture()
        val second = CompletableDeferred<Unit>()
        val completed = mutableListOf<Int>()
        val result = withTimeout(5_000) {
            TeamVisualizationTransfer.open { body ->
                if (!body.has("index")) return@open objectOf("package" to prepared.manifest, "state" to "ready")
                val index = body.getInt("index")
                if (index == 0) second.await()
                if (index == 2) assertEquals(listOf(1, 0), completed)
                completed += index
                if (index == 1) second.complete(Unit)
                val start = index * TeamVisualizationTransfer.partBytes
                val end = minOf(start + TeamVisualizationTransfer.partBytes, prepared.payload.size)
                objectOf("data" to Base64.getEncoder().encodeToString(prepared.payload.copyOfRange(start, end)))
            }
        }
        assertEquals(listOf(1, 0, 2), completed)
        assertEquals(html, result.getJSONObject("bundle").getString("html"))
        assertEquals(prepared.manifest.getInt("htmlBytes"), result.getInt("htmlBytes"))
        assertEquals("ready", result.getString("state"))
    }

    @Test fun invalidHashCancelsSiblingAndStopsBeforeNextWindow() = runBlocking {
        val (prepared, _) = fixture()
        val first = CompletableDeferred<Unit>()
        val started = mutableListOf<Int>()
        var cancelled = false
        try {
            withTimeout(5_000) {
                TeamVisualizationTransfer.open { body ->
                    if (!body.has("index")) return@open objectOf("package" to prepared.manifest, "state" to "ready")
                    val index = body.getInt("index")
                    started += index
                    if (index == 0) {
                        first.complete(Unit)
                        try { awaitCancellation() } finally { cancelled = true }
                    }
                    first.await()
                    objectOf("data" to Base64.getEncoder().encodeToString(ByteArray(TeamVisualizationTransfer.partBytes)))
                }
            }
            fail("A damaged part was accepted")
        } catch (error: TeamMessageFailure) {
            assertEquals("INVALID_DATA", error.message)
        }
        assertEquals(setOf(0, 1), started.toSet())
        assertTrue(cancelled)
    }
}
