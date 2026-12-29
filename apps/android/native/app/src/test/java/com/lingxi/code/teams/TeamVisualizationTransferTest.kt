package com.lingxi.code.teams

import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class TeamVisualizationTransferTest {
    private val key = VisualizationBundleKey("me", "team", 4, 2, "channel", "page", "version")

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun downloadBudgetBoundsBytesAndSlotsAndReleasesCancelledWaiters() = runTest {
        val budget = VisualizationDownloadBudget(bytes = 10, slots = 2)
        val started = mutableListOf<Int>()
        fun start(size: Int) = async {
            budget.download(size) { started += size; awaitCancellation() }
        }
        val first = start(6)
        val blocked = start(5)
        val second = start(3)
        val third = start(1)
        runCurrent()
        assertEquals(listOf(6), started)
        blocked.cancel()
        runCurrent()
        assertEquals(listOf(6, 3), started)
        first.cancel()
        runCurrent()
        assertEquals(listOf(6, 3, 1), started)
        second.cancel()
        third.cancel()
        try { budget.download(10) { throw TeamMessageFailure("INVALID_DATA") } }
        catch (failure: TeamMessageFailure) { assertEquals("INVALID_DATA", failure.code) }
        assertTrue(budget.download(10) { true })
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun retiredReadsCannotClearNewEditsAndConfirmedPatchesRemainExclusive() = runTest {
        val gate = VisualizationEditGate()
        val coldRead = async { gate.edit { awaitCancellation() } }
        runCurrent()
        gate.retire()
        val allowWrite = CompletableDeferred<Unit>()
        var patches = 0
        val replacement = async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
            gate.edit { confirmed { patches++; allowWrite.await() } }
        }
        runCurrent()
        assertTrue(coldRead.isCancelled)
        gate.retire()
        try {
            gate.edit { confirmed { patches++ } }
            fail("Duplicate patch admitted")
        } catch (failure: TeamMessageFailure) { assertEquals("DATA_BUSY", failure.code) }
        allowWrite.complete(Unit)
        replacement.await()
        assertEquals(1, patches)
        assertTrue(gate.edit { true })
    }

    @Test fun draftRetriesReuseManifestAndRecheckPayloadBeforeUpload() = runBlocking {
        val bundle = objectOf("html" to "first", "assets" to JSONObject(), "title" to "demo")
        val draft = VisualizationDraft(bundle)
        val manifests = mutableListOf<JSONObject>()
        repeat(2) {
            draft.publish({ manifests.add(it); objectOf("status" to "building") }) { _, _ -> error("unexpected upload") }
        }
        assertTrue(manifests[0] === manifests[1])
        var uploads = 0
        suspend fun retry() = draft.publish({ objectOf("status" to "uploading") }) { transfer, _ ->
            uploads++
            assertEquals("first", transfer.payload.decodeToString())
            JSONObject()
        }
        retry()
        bundle.put("html", "other")
        try { retry(); fail("Stale manifest allowed changed payload") }
        catch (failure: TeamMessageFailure) { assertEquals("INVALID_DATA", failure.code) }
        assertEquals(1, uploads)
        VisualizationDraft(bundle).publish({ fresh ->
            assertTrue(fresh.toString() != manifests.first().toString())
            objectOf("status" to "building")
        }) { _, _ -> error("unexpected upload") }
        Unit
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun idleCacheReclaimsEntriesAtEachDeadlineWithoutReads() = runTest {
        val cache = VisualizationBundleCache(evictionScope = backgroundScope) { testScheduler.currentTime }
        val content = VisualizationContent("abc", emptyList())
        cache.put(key, "a", content, cache.epoch)
        advanceTimeBy(1_000)
        cache.put(key.copy(page = "b"), "b", content, cache.epoch)
        advanceTimeBy(299_000)
        runCurrent()
        assertEquals(1, cache.size)
        advanceTimeBy(1_000)
        runCurrent()
        assertEquals(0, cache.size)
        cache.put(key, "c", content, cache.epoch)
        cache.clear()
        assertEquals(0, cache.size)
    }

    @Test fun watchReadinessReturnsTheCurrentPageAndRejectsRetiredReaders() = runBlocking {
        val subscription = VisualizationWatchSubscription(42)
        val readers = List(2) {
            async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { subscription.current { true } }
        }
        subscription.snapshot = objectOf("data" to "first")
        subscription.ready.complete(Unit)
        subscription.snapshot = objectOf("data" to "latest")
        assertEquals(listOf("latest", "latest"), readers.awaitAll().map { it.getString("data") })
        try {
            subscription.current { false }
            fail("Retired watcher received a page")
        } catch (error: TeamMessageFailure) { assertEquals("DATA_CANCELLED", error.code) }
        subscription.cancel()
        assertNull(subscription.snapshot)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun firstFrameTimerEndsOnPaintDisposalOrRendererLoss() = runTest {
        val assets = JSONObject()
        val bundle = objectOf("html" to "chart", "assets" to assets)
        assertTrue(surfaceLoad(bundle, dark = true, expanded = true).getBoolean("expanded"))
        assertEquals(10_000L, visualizationFirstFrameTimeout(bundle))
        assets.put("large", objectOf("data" to "A".repeat(TeamVisualizationTransfer.partBytes)))
        assertEquals(50_000L, visualizationFirstFrameTimeout(bundle))
        var failures = 0
        fun mount() = VisualizationSurfaceLifetime { failures++ }.also { it.start(this, 10_000L) }
        val slow = mount()
        val initialization = async { awaitCancellation() }
        slow.initialization = initialization
        val painted = mount()
        val disposed = mount()
        advanceTimeBy(9_999)
        assertEquals(0, failures)
        painted.rendered()
        disposed.close()
        advanceTimeBy(1)
        runCurrent()
        assertEquals(1, failures)
        assertTrue(slow.closed)
        assertTrue(initialization.isCancelled)
        assertTrue(!painted.closed)
        painted.fail(gone = true)
        painted.fail(gone = true)
        assertTrue(painted.rendererGone)
        assertEquals(2, failures)
    }

    @Test fun streamsBoundedUtf8AndStopsOnCancellation() = runBlocking {
        val text = "a".repeat(256 * 1024 - 1) + "🦋中文".repeat(60_000) + "\uD800"
        val output = ByteArrayOutputStream()
        var chunks = 0
        streamVisualizationText(text) { buffer, count ->
            assertTrue(count in 1..256 * 1024)
            output.write(buffer, 0, count)
            chunks++
        }
        assertTrue(chunks >= 3)
        assertTrue(text.toByteArray().contentEquals(output.toByteArray()))
        var sent = 0
        try {
            streamVisualizationText(text) { _, _ -> sent++; throw CancellationException() }
            fail("Stream ignored cancellation")
        } catch (_: CancellationException) { assertEquals(1, sent) }
    }

    @Test fun directAssetEncodingPreservesBytesOrderAndPartHashes() = runBlocking {
        val html = "a".repeat(TeamVisualizationTransfer.partBytes - 1) + "中文🦋"
        val script = "YWJj".repeat(600_000)
        val assets = objectOf("z" to objectOf("mime" to "text/css", "data" to "Zg=="),
            "a" to objectOf("mime" to "text/javascript", "data" to script))
        val prepared = TeamVisualizationTransfer.prepare(objectOf("title" to "plot", "html" to html, "assets" to assets))
        val expected = (html + script + "Zg==").toByteArray()
        assertTrue(expected.contentEquals(prepared.payload))
        val parts = prepared.manifest.getJSONArray("parts")
        for (index in 0 until parts.length()) {
            val start = index * TeamVisualizationTransfer.partBytes
            val bytes = expected.copyOfRange(start, minOf(expected.size, start + TeamVisualizationTransfer.partBytes))
            val digest = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 255) }
            assertEquals(digest, parts.getString(index))
        }
    }

    @Test fun freshOpenAlwaysChecksAccessAndOnlyReusesExactImmutableContent() = runBlocking {
        val cache = VisualizationBundleCache()
        val assets = objectOf("style" to objectOf("mime" to "text/css", "data" to "YQ=="))
        val prepared = TeamVisualizationTransfer.prepare(objectOf("title" to "plot", "html" to "☃", "assets" to assets))
        var opens = 0
        var reads = 0
        suspend fun open(scope: VisualizationBundleKey = key) = TeamVisualizationTransfer.open(scope, cache) { body ->
            if (body.getString("action") == "open") objectOf("package" to prepared.manifest, "state" to ++opens)
            else {
                reads++
                objectOf("data" to Base64.getEncoder().encodeToString(prepared.payload))
            }
        }
        open().getJSONObject("bundle").getJSONObject("assets").remove("style")
        val resumed = open()
        assertEquals(2, resumed.getInt("state"))
        assertEquals("YQ==", resumed.getJSONObject("bundle").getJSONObject("assets").getJSONObject("style").getString("data"))
        assertEquals(1, reads)
        val others = listOf(key.copy(uid = "you"), key.copy(team = "other"), key.copy(generation = 5),
            key.copy(channelGeneration = 3), key.copy(conversation = "other"), key.copy(page = "new"), key.copy(version = "v2"))
        for (scope in others) open(scope)
        assertEquals(1 + others.size, reads)
        prepared.manifest.put("title", "new title")
        assertEquals("new title", open().getJSONObject("bundle").getString("title"))
        assertEquals(2 + others.size, reads)
        try {
            TeamVisualizationTransfer.open(key, cache) { throw TeamMessageFailure("DATA_ACCESS_REQUIRED") }
            fail("Opened cached data after loss of access")
        } catch (error: TeamMessageFailure) { assertEquals("DATA_ACCESS_REQUIRED", error.code) }
        open()
        assertEquals(3 + others.size, reads)
    }

    @Test fun boundedCacheExpiresEvictsAndRejectsLateDownloadsAfterClearing() {
        var now = 0L
        val cache = VisualizationBundleCache(limit = 16) { now }
        val content = VisualizationContent("abc", emptyList())
        fun store(page: String) = cache.put(key.copy(page = page), "m", content, cache.epoch)
        store("a"); store("b")
        assertEquals(content, cache.get(key.copy(page = "a"), "m"))
        store("c")
        assertNull(cache.get(key.copy(page = "b"), "m"))
        now = 300_001
        assertNull(cache.get(key.copy(page = "c"), "m"))
        val epoch = cache.epoch
        cache.clear()
        cache.put(key, "m", content, epoch)
        assertNull(cache.get(key, "m"))
        cache.put(key, "m", VisualizationContent("a".repeat(16), emptyList()), cache.epoch)
        assertNull(cache.get(key, "m"))
    }

    @Test fun cancellingAColdDatasetWatchSettlesTheInitialSnapshot() = runBlocking {
        repeat(24) {
            val subscription = VisualizationWatchSubscription(it.toLong())
            subscription.task = async { awaitCancellation() }
            val reader = async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                try {
                    subscription.ready.await()
                    fail("Cancelled viewer received a page")
                } catch (error: TeamMessageFailure) {
                    assertEquals("DATA_CANCELLED", error.code)
                }
            }
            subscription.cancel()
            subscription.cancel()
            withTimeout(2_000) { reader.await() }
            assertTrue(subscription.task!!.isCancelled)
            assertTrue(!subscription.ready.complete(Unit))
        }
    }

    @Test fun liveDatasetTypeErrorsEndTheSubscription() {
        assertTrue(terminalVisualizationFailure("LIVE_DATASET"))
        assertTrue(terminalVisualizationFailure("LIVE_GRANT_CHANGED"))
        assertTrue(terminalVisualizationFailure("NOT_LIVE_DATASET"))
        assertTrue(terminalVisualizationFailure("MEMBERSHIP_REQUIRED"))
        assertTrue(terminalVisualizationFailure("STALE_CHANNEL_MEMBERSHIP"))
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

    @Test fun uploadsRefillTheSecondSlotWhileFirstIsPending() = runBlocking {
        val (prepared, html) = fixture()
        assertTrue(prepared.payload.contentEquals(html.toByteArray()))
        val third = CompletableDeferred<Unit>()
        val done = mutableListOf<Int>()
        val plan = objectOf("message" to "m", "version" to "v", "missing" to org.json.JSONArray("[0,1,2]"))
        withTimeout(5_000) {
            TeamVisualizationTransfer.upload(prepared, plan) { body ->
                val index = body.getInt("index")
                if (index == 0) third.await()
                if (index == 2) third.complete(Unit)
                done += index
                JSONObject()
            }
        }
        assertEquals(listOf(1, 2, 0), done)
    }

    @Test fun downloadsRefillWhileFirstIsPendingAndReassembleUnicodeAtItsOriginalOffset() = runBlocking {
        val (prepared, html) = fixture()
        val third = CompletableDeferred<Unit>()
        val completed = mutableListOf<Int>()
        var active = 0
        var peak = 0
        val result = withTimeout(5_000) {
            TeamVisualizationTransfer.open { body ->
                if (!body.has("index")) return@open objectOf("package" to prepared.manifest, "state" to "ready")
                val index = body.getInt("index")
                peak = maxOf(peak, ++active)
                if (index == 0) third.await()
                if (index == 2) third.complete(Unit)
                completed += index
                active--
                val start = index * TeamVisualizationTransfer.partBytes
                val end = minOf(start + TeamVisualizationTransfer.partBytes, prepared.payload.size)
                objectOf("data" to Base64.getEncoder().encodeToString(prepared.payload.copyOfRange(start, end)))
            }
        }
        assertEquals(2, peak)
        assertEquals(listOf(1, 2, 0), completed)
        assertEquals(html, result.getJSONObject("bundle").getString("html"))
        assertEquals(prepared.manifest.getInt("htmlBytes"), result.getInt("htmlBytes"))
        assertEquals("ready", result.getString("state"))
    }

    @Test fun invalidHashCancelsSiblingAndStopsBeforeNextPart() = runBlocking {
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
