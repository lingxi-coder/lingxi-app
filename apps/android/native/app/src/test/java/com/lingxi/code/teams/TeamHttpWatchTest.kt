package com.lingxi.code.teams

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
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
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            executor = workers
            createContext("/watch") { request ->
                watching.countDown()
                release.await(8, TimeUnit.SECONDS)
                val body = "{}".toByteArray()
                request.sendResponseHeaders(200, body.size.toLong())
                request.responseBody.use { it.write(body) }
            }
            createContext("/command") { request ->
                val body = "{\"ok\":true}".toByteArray()
                request.sendResponseHeaders(200, body.size.toLong())
                request.responseBody.use { it.write(body) }
            }
            start()
        }
        val origin = "http://127.0.0.1:" + server.address.port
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
            server.stop(0)
            workers.shutdownNow()
        }
    }
}
