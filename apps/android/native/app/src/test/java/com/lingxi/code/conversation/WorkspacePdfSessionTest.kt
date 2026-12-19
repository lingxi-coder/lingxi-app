package com.lingxi.code.conversation

import com.lingxi.code.project.FileSnapshot
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class WorkspacePdfSessionTest {
    @get:Rule val temporary = TemporaryFolder()
    private data class Raster(val index: Int, val bytes: Long)
    private class Document(
        private val weight: (Int) -> Long = { 1 },
        private val onRender: (Int) -> Unit = {},
        private val onClose: () -> Unit = {},
    ) : WorkspacePdfDocument<Raster> {
        val events = Collections.synchronizedList(mutableListOf<String>())
        val renders = Collections.synchronizedList(mutableListOf<Int>())
        val activePages = AtomicInteger()
        val closes = AtomicInteger()
        override val pageCount = 20
        override fun openPage(index: Int): WorkspacePdfPage<Raster> {
            check(activePages.incrementAndGet() == 1) { "Pages must be serialized" }
            events += "page-open-$index"
            return object : WorkspacePdfPage<Raster> {
                override fun render(): Raster {
                    renders += index
                    onRender(index)
                    return Raster(index, weight(index))
                }
                override fun close() {
                    events += "page-close-$index"
                    activePages.decrementAndGet()
                }
            }
        }
        override fun close() {
            check(activePages.get() == 0) { "Close pages before the document" }
            events += "document-close"
            closes.incrementAndGet()
            onClose()
        }
    }

    @Test fun documentOpensOnceAndRowsReenterFromBoundedLruCache() = runBlocking {
        val document = Document()
        val opens = AtomicInteger()
        val session = WorkspacePdfSession({ opens.incrementAndGet(); document }, Raster::bytes,
            maxCachedPages = 2, dispatcher = Dispatchers.Default)
        try {
            assertEquals(20, session.pageCount()); assertEquals(20, session.pageCount())
            val first = session.renderPage(0)
            session.renderPage(1)
            assertSame(first, session.renderPage(0))
            session.renderPage(2)
            assertSame(first, session.renderPage(0))
            session.renderPage(1)
            assertEquals(listOf(0, 1, 2, 1), document.renders)
            assertEquals(1, opens.get())
        } finally { session.close().await() }
        assertSame(session.close(), session.close())
        assertEquals(1, document.closes.get())
    }

    @Test fun allocationBudgetEvictsPagesAndDoesNotRetainAnOversizedRaster() = runBlocking {
        val document = Document(weight = { if (it == 2) 6 else 3 })
        val session = WorkspacePdfSession({ document }, Raster::bytes, maxCacheBytes = 5, dispatcher = Dispatchers.Default)
        try {
            session.renderPage(0); session.renderPage(1); session.renderPage(1); session.renderPage(0)
            session.renderPage(2); session.renderPage(2); session.renderPage(0)
            assertEquals(listOf(0, 1, 0, 2, 2), document.renders)
        } finally { session.close().await() }
    }

    @Test fun cancelledRowKeepsCompletedRasterForReentry() = runBlocking {
        val started = CountDownLatch(1); val finish = CountDownLatch(1)
        val document = Document(onRender = {
            started.countDown()
            check(finish.await(10, TimeUnit.SECONDS))
        })
        val session = WorkspacePdfSession({ document }, Raster::bytes, dispatcher = Dispatchers.Default)
        val row = async { session.renderPage(0) }
        try {
            assertTrue(withContext(Dispatchers.IO) { started.await(10, TimeUnit.SECONDS) })
            row.cancel()
            finish.countDown()
            row.join()
            assertTrue(row.isCancelled)
            assertEquals(0, session.renderPage(0).index)
            assertEquals(listOf(0), document.renders)
            assertEquals(listOf("page-open-0", "page-close-0"), document.events)
        } finally { finish.countDown(); row.cancelAndJoin(); session.close().await() }
    }

    @Test fun disposalWaitsForNativeRenderThenClosesPageDocumentAndSnapshot() = runBlocking {
        val directory = temporary.newFolder("snapshot")
        val snapshot = FileSnapshot(directory, File(directory, "preview.pdf").apply { writeText("snapshot") })
        val started = CountDownLatch(1); val finish = CountDownLatch(1)
        val lease = snapshot.retain()
        val document = Document(onRender = {
            started.countDown()
            check(finish.await(10, TimeUnit.SECONDS))
        }, onClose = { lease.close() })
        val session = WorkspacePdfSession({ document }, Raster::bytes, dispatcher = Dispatchers.Default)
        val row = async { session.renderPage(0) }
        try {
            assertTrue(withContext(Dispatchers.IO) { started.await(10, TimeUnit.SECONDS) })
            row.cancel()
            val disposal = session.close()
            snapshot.close()
            assertTrue(snapshot.file.exists())
            assertFalse(disposal.isCompleted)
            finish.countDown()
            row.join(); disposal.await()
            assertFalse(snapshot.directory.exists())
            assertEquals(listOf("page-open-0", "page-close-0", "document-close"), document.events)
            assertEquals(1, document.closes.get())
            try { session.renderPage(1); fail("Closed sessions must reject new pages") }
            catch (_: CancellationException) { }
        } finally { finish.countDown(); row.cancelAndJoin(); session.close().await(); snapshot.close(); lease.close() }
    }

    @Test fun concurrentRowsNeverOpenTwoPagesAtOnce() = runBlocking {
        val document = Document()
        val session = WorkspacePdfSession({ document }, Raster::bytes, dispatcher = Dispatchers.Default)
        try {
            coroutineScope { (0 until 20).map { index -> async { session.renderPage(index) } }.awaitAll() }
            assertEquals((0 until 20).toList(), document.renders.sorted())
            assertEquals(0, document.activePages.get())
        } finally { session.close().await() }
    }

    @Test fun failedRasterClosesItsPageBeforeDisposal() = runBlocking {
        val document = Document(onRender = { error("Raster failed") })
        val session = WorkspacePdfSession({ document }, Raster::bytes, dispatcher = Dispatchers.Default)
        try {
            try { session.renderPage(0); fail("Expected rendering failure") }
            catch (error: IllegalStateException) { assertEquals("Raster failed", error.message) }
            assertEquals(0, document.activePages.get())
        } finally { session.close().await() }
        assertEquals(listOf("page-open-0", "page-close-0", "document-close"), document.events)
    }

    @Test fun disposalBeforeInitializationDoesNotOpenTheDocument() = runBlocking {
        val opens = AtomicInteger()
        val session = WorkspacePdfSession({ opens.incrementAndGet(); Document() }, Raster::bytes, dispatcher = Dispatchers.Default)
        session.close().await()
        try { session.pageCount(); fail("Closed sessions must reject initialization") }
        catch (_: CancellationException) { }
        assertEquals(0, opens.get())
    }
}
