package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.bindings.client.SessionModeDto
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionHandoffRetryTest {
    private val id = "original"
    private val prepare = ClientCommand.PrepareSessionHandoff(id, SessionModeDto.CODE)
    private val retry = ClientCommand.RetrySessionHandoff(id)
    private val cancel = ClientCommand.CancelSessionHandoff(id)
    private val failed = ClientEvent.SessionHandoffFailed(id, "model failed")
    private val done = ClientEvent.SessionHandoffPrepared(id, "source", SessionModeDto.CHAT,
        SessionModeDto.CODE, "cutoff", ClientTextDto(listOf(65u)))

    @Test fun onlyAnExplicitRetryUsesTheSameCapturedRequest() = runTest {
        val events = MutableSharedFlow<ClientEvent>()
        val commands = mutableListOf<ClientCommand>()
        val prompt = CompletableDeferred<String>()
        val decision = CompletableDeferred<Boolean>()
        val result = async {
            prepareSessionHandoffWithRetry(id, SessionModeDto.CODE, events, { command ->
                commands += command
                events.emit(ClientEvent.SessionHandoffFailed("unrelated", "ignore"))
                events.emit(if (command == prepare) failed else done)
            }, { true }, { prompt.complete(it); decision.await() }, "timeout")
        }
        assertEquals("model failed", prompt.await())
        assertEquals(listOf(prepare), commands)
        decision.complete(true)
        assertEquals(done, result.await())
        assertEquals(listOf(prepare, retry), commands)
    }

    @Test fun dismissalExpiryAndSourceChangesReleaseTheCapture() = runTest {
        for (action in listOf("dismiss", "expire", "stale")) {
            val events = MutableSharedFlow<ClientEvent>()
            val commands = mutableListOf<ClientCommand>()
            var current = true
            val response = prepareSessionHandoffWithRetry(id, SessionModeDto.CODE, events, { command ->
                commands += command
                if (command == prepare) events.emit(failed)
            }, { current }, {
                if (action == "expire") kotlinx.coroutines.delay(301_000L)
                if (action == "stale") current = false
                action != "dismiss"
            }, "timeout")
            assertNull(response)
            assertEquals(listOf(prepare, cancel), commands)
        }
    }

    @Test fun rejectionDoesNotFallBackToAnotherCapture() = runTest {
        val events = MutableSharedFlow<ClientEvent>()
        val commands = mutableListOf<ClientCommand>()
        val failure = runCatching {
            prepareSessionHandoffWithRetry(id, SessionModeDto.CODE, events, { command ->
                commands += command
                if (command == prepare) events.emit(failed)
                if (command == retry) error("evicted")
            }, { true }, { true }, "timeout")
        }.exceptionOrNull()
        assertTrue(failure is IllegalStateException)
        assertEquals("evicted", failure?.message)
        assertEquals(listOf(prepare, retry, cancel), commands)
    }

    @Test fun staleBeforeSubmitDoesNotStartOrCancelAnotherCapture() = runTest {
        val commands = mutableListOf<ClientCommand>()
        val response = prepareSessionHandoffWithRetry(id, SessionModeDto.CODE, MutableSharedFlow(),
            { commands += it }, { false }, { error("unexpected retry") }, "timeout")
        assertNull(response)
        assertTrue(commands.isEmpty())
    }

    @Test fun cancellationAndTimeoutReleaseOnlyTheOriginalCapture() = runTest {
        for (cancelled in listOf(true, false)) {
            val commands = mutableListOf<ClientCommand>()
            val started = CompletableDeferred<Unit>()
            val response = async {
                runCatching {
                    prepareSessionHandoffWithRetry(id, SessionModeDto.CODE, MutableSharedFlow(), {
                        commands += it
                        if (it == prepare) started.complete(Unit)
                    }, { true }, { error("unexpected retry") }, "timeout")
                }
            }
            started.await()
            if (cancelled) {
                response.cancel()
                response.join()
                assertTrue(response.isCancelled)
            } else {
                assertEquals("timeout", response.await().exceptionOrNull()?.message)
            }
            assertEquals(listOf(prepare, cancel), commands)
        }
    }
}
