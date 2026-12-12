package com.lingxi.code.teams

import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertTrue
import org.junit.Test

class TeamHttpWatchTest {
    @Test
    fun everyWatchWaitsAtOnceAndLeavesCapacityForACommand(): Unit = runBlocking {
        // Three cards with two live data sources each, and more: none may wait behind another.
        val watchCount = 12
        val watching = CountDownLatch(watchCount)
        val release = CountDownLatch(1)
        val workers = Executors.newFixedThreadPool(watchCount + 1)
        val server = ServerSocket(0, watchCount + 1, InetAddress.getByName("127.0.0.1"))
        val serving = thread(isDaemon = true, name = "team-watch-fixture") {
            try {
                while (!server.isClosed) {
                    val socket = server.accept()
                    workers.execute {
                        socket.use { request ->
                            request.soTimeout = 5_000
                            val input = request.getInputStream().bufferedReader(Charsets.US_ASCII)
                            val path = input.readLine()?.split(' ')?.getOrNull(1)
                            while (!input.readLine().isNullOrEmpty()) { /* Read the request headers. */ }
                            val body = if (path?.substringBefore('?') == "/watch") {
                                watching.countDown()
                                release.await(8, TimeUnit.SECONDS)
                                "{}"
                            } else {
                                """{"ok":true}"""
                            }
                            request.getOutputStream().use {
                                it.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                                    "Content-Length: ${body.length}\r\nConnection: close\r\n\r\n" + body)
                                    .toByteArray(Charsets.US_ASCII))
                            }
                        }
                    }
                }
            } catch (error: SocketException) {
                if (!server.isClosed) throw error
            }
        }
        val origin = "http://127.0.0.1:${server.localPort}"
        try {
            val polls = List(watchCount) { async(Dispatchers.IO) { TeamHttp.request("$origin/watch", "test", null, waitForChanges = true) } }
            try {
                assertTrue(withContext(Dispatchers.IO) { watching.await(5, TimeUnit.SECONDS) })
                val response = withTimeout(3_000) { TeamHttp.request("$origin/command", "test", null) }
                assertTrue(response.getBoolean("ok"))
                assertTrue(polls.none { it.isCompleted })
            } finally { release.countDown() }
            polls.awaitAll()
        } finally {
            server.close()
            serving.join()
            workers.shutdownNow()
        }
    }
}
