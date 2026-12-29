package com.lingxi.code.teams

import android.os.Handler
import android.os.Looper
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.account.AccountTokens
import com.lingxi.code.account.InFlightTokens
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
import org.mockito.ArgumentCaptor
import org.mockito.Mockito

class TeamHttpWatchTest {
    @Test fun diskRestoreWaitsForTokenChangeOrTimeoutAndRunsOnlyOnce() {
        Mockito.mockStatic(Looper::class.java).use {
            Mockito.mockConstruction(Handler::class.java).use { handlers ->
                for (timeout in listOf(false, true)) {
                    val auth = Mockito.mock(FirebaseAuth::class.java)
                    val user = Mockito.mock(FirebaseUser::class.java)
                    Mockito.`when`(auth.currentUser).thenReturn(user)
                    AccountTokens.onFirestoreStart(auth)
                    val listener = ArgumentCaptor.forClass(FirebaseAuth.IdTokenListener::class.java)
                    Mockito.verify(auth).addIdTokenListener(listener.capture())
                    val release = ArgumentCaptor.forClass(Runnable::class.java)
                    Mockito.verify(handlers.constructed().last()).postDelayed(release.capture(), Mockito.eq(1000L))
                    var restores = 0
                    AccountTokens.afterStartup(auth) { restores++ }
                    listener.value.onIdTokenChanged(auth)
                    assertTrue(restores == 0)
                    if (timeout) release.value.run() else listener.value.onIdTokenChanged(auth)
                    assertTrue(restores == 1)
                    listener.value.onIdTokenChanged(auth)
                    Mockito.verify(auth).removeIdTokenListener(listener.value)
                    assertTrue(restores == 1)
                    AccountTokens.afterStartup(auth) { restores++ }
                    assertTrue(restores == 2)
                }
            }
        }
    }

    @Test fun onlyPotentiallyStaleRestoresNeedTheStartupWindow() {
        val start = 1_798_502_400_000L
        assertTrue(!AccountTokens.mayNeedRefresh(start, start + 55 * 60_000 - 1))
        assertTrue(AccountTokens.mayNeedRefresh(start, start + 55 * 60_000))
        assertTrue(AccountTokens.mayNeedRefresh(start, start + 86_400_000))
        assertTrue(AccountTokens.mayNeedRefresh(start, start - 1))
        assertTrue(AccountTokens.mayNeedRefresh(0, start))
    }

    @Test fun forcedRetriesCoalesceWithoutReusingAnOrdinaryRead() {
        val login = Any()
        val requests = InFlightTokens<Any, String>()
        val read = com.google.android.gms.tasks.TaskCompletionSource<String>()
        val retry = com.google.android.gms.tasks.TaskCompletionSource<String>()
        requests.request(login) { read.task }
        assertTrue(requests.request(login, true) { retry.task } === retry.task)
        repeat(32) { assertTrue(requests.request(login, true) { error("duplicate") } === retry.task) }
        retry.setResult("fresh")
        assertTrue(requests.request(login) { error("lost") } === read.task)
        read.setResult("done")
    }

    @Test fun concurrentTokensShareOnlyAnUnfinishedRequestFromTheSameLogin() {
        data class User(val uid: String)
        val login = User("a")
        val requests = InFlightTokens<User, String>()
        val first = com.google.android.gms.tasks.TaskCompletionSource<String>()
        val second = com.google.android.gms.tasks.TaskCompletionSource<String>()
        val pending = requests.request(login) { first.task }
        repeat(32) { assertTrue(pending === requests.request(login) { error("duplicate") }) }
        assertTrue(pending !== requests.request(User("a")) { second.task })
        first.setException(IllegalStateException("offline"))
        assertTrue(second.task === requests.request(login) { second.task })
        second.setResult("done")
        assertTrue(second.task !== requests.request(login) { com.google.android.gms.tasks.Tasks.forResult("new") })
    }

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
