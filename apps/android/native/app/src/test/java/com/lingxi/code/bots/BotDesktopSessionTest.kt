package com.lingxi.code.bots

import com.lingxi.code.bindings.android.BotDesktopGrantInterface
import com.lingxi.code.bindings.android.BotDesktopStateFfi
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Test

class BotDesktopSessionTest {
    private val ready = BotDesktopStateFfi(3u, null, "Mac Bot", 0u, "ready", false, true, 0u, true, false, false)
    private val running = ready.copy(change = 4u, seq = 1u, canStart = false, canStop = true, phase = "working")

    private class Link : BotDesktopGrantInterface {
        val states = Channel<BotDesktopStateFfi>(Channel.UNLIMITED)
        val actions = mutableListOf<String>()
        var revoked = false
        override suspend fun nextState(after: ULong) = states.receive()
        override fun revoke() { revoked = true }
        override suspend fun startTask(botId: String, hostId: String, change: ULong, task: String, observeOnly: Boolean): Boolean {
            actions += "start $botId $hostId $change $task $observeOnly"
            return true
        }
        override suspend fun stopTask(botId: String, hostId: String, seq: ULong): Boolean {
            actions += "stop $botId $hostId $seq"
            return true
        }
    }

    @Test fun taskIsSingleLineAndUsesDesktopUtf16Limits() {
        assertTrue(validDesktopTask("📓".repeat(600)))
        for (text in listOf("  ", "📓".repeat(601), "two\nlines", "a\u202Eb", "a\u0000b"))
            assertFalse(validDesktopTask(text))
    }

    @Test fun closingWhileConnectingRejectsALateGrant() = runTest {
        val session = BotDesktopSession("a", "mac") { true }
        val link = Link()
        val wait = CompletableDeferred<Unit>()
        val job = launch(start = CoroutineStart.UNDISPATCHED) { session.watch { wait.await(); link } }
        session.revoke()
        wait.complete(Unit)
        job.join()
        assertTrue(link.revoked)
        assertNull(session.state)
        assertFalse(session.open)
    }

    @Test fun staleReviewsAndStopButtonsCannotCrossGrantOrAccount() = runTest {
        var owner = true
        val session = BotDesktopSession("a", "mac") { owner }
        val first = Link()
        val job = launch(start = CoroutineStart.UNDISPATCHED) { session.watch { first } }
        first.states.send(ready)
        yield()
        assertFalse(session.start(ready.copy(change = 1u), "Find", false))
        assertTrue(session.start(ready, "Find", true))
        first.states.send(running)
        yield()
        val ticket = requireNotNull(session.ticket)
        assertFalse(session.stop(ticket, 2u))
        assertTrue(session.stop(ticket, 1u))
        assertEquals(listOf("start a mac 3 Find true", "stop a mac 1"), first.actions)
        job.cancelAndJoin()
        assertTrue(first.revoked)

        val second = Link()
        val next = launch(start = CoroutineStart.UNDISPATCHED) { session.watch { second } }
        second.states.send(ready.copy())
        yield()
        assertFalse(session.start(ready, "old task", false))
        owner = false
        assertFalse(session.start(session.state!!, "other owner", false))
        owner = true
        second.states.send(running)
        yield()
        assertFalse(session.stop(ticket, 1u))
        assertTrue(second.actions.isEmpty())
        next.cancelAndJoin()
        assertTrue(second.revoked)
    }
}
