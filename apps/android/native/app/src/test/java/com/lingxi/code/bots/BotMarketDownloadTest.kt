package com.lingxi.code.bots

import com.lingxi.code.market.MarketClient
import com.lingxi.code.market.MarketException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

class BotMarketDownloadTest {
    private val limit = 25 * 1024 * 1024

    private class Download(val body: InputStream, val status: Int = 200) : HttpURLConnection(
        URL("https://market.invalid/api/v3/bots/listing/versions/release/download")
    ) {
        var disconnected = false
        override fun connect() = Unit
        override fun usingProxy() = false
        override fun disconnect() { disconnected = true }
        override fun getResponseCode() = status
        override fun getInputStream(): InputStream {
            assertEquals(200, status)
            return body
        }
        override fun getErrorStream(): InputStream = error("Download errors must not buffer a response body")
    }

    private suspend fun Download.fetch(size: Int): ByteArray {
        val client = object : MarketClient("https://market.invalid/api/v3/") {
            override fun directConnection(address: String): HttpURLConnection {
                assertEquals(url.toString(), address)
                return this@fetch
            }
        }
        return client.botArchive("listing", "release", size, "token")
    }

    @Test fun partialReadsFillTheReturnedArrayDirectlyUpToTheLimit() = runBlocking {
        val expected = ByteArray(limit)
        expected[0] = 1
        expected[limit - 1] = 2
        val body = object : ByteArrayInputStream(expected) {
            var target: ByteArray? = null
            var closed = false
            override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
                if (target == null) target = bytes
                assertSame(target, bytes)
                return super.read(bytes, offset, minOf(length, 8191))
            }
            override fun close() { closed = true }
        }
        val request = Download(body)
        val bytes = request.fetch(limit)
        assertSame(body.target, bytes)
        assertArrayEquals(expected, bytes)
        assertEquals("Bearer token", request.getRequestProperty("Authorization"))
        assertFalse(request.instanceFollowRedirects)
        assertTrue(body.closed && request.disconnected)
    }

    @Test fun rejectsInvalidSizesShortAndLongBodiesAndNonSuccessWithoutReadingErrorData() {
        for (size in listOf(0, limit + 1)) {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { Download(ByteArray(0).inputStream()).fetch(size) } }
        }
        fun reject(expected: String, received: Int, status: Int = 200) {
            val request = Download(ByteArray(received).inputStream(), status)
            val error = assertThrows(MarketException::class.java) { runBlocking { request.fetch(3) } }
            assertEquals(expected, error.code)
            assertTrue(request.disconnected)
        }
        reject("INVALID_BOT_DOWNLOAD", 2)
        reject("RESPONSE_TOO_LARGE", 4)
        for (status in listOf(206, 302, 500)) reject("INVALID_BOT_DOWNLOAD", 3, status)
    }

    @Test fun cancellationStopsBeforeTheNextChunkAndClosesTheConnection() = runBlocking {
        lateinit var job: Job
        val body = object : ByteArrayInputStream(ByteArray(3)) {
            var reads = 0
            var closed = false
            override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
                reads++
                job.cancel()
                return super.read(bytes, offset, 1)
            }
            override fun close() { closed = true }
        }
        val request = Download(body)
        job = launch(start = CoroutineStart.LAZY) { request.fetch(3) }
        job.join()
        assertTrue(job.isCancelled)
        assertEquals(1, body.reads)
        assertTrue(body.closed && request.disconnected)
    }
}
