package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.CostDto
import com.lingxi.code.bindings.client.ErrorKindDto
import com.lingxi.code.bindings.client.TurnRecoverySnapshotDto
import com.lingxi.code.bindings.client.TurnRecoveryStateDto
import com.lingxi.code.bindings.client.TurnOutcomeDto
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Flow-level coverage of the engine reply stream — the streaming/ordering half of
 * the engine conversation path (the per-event mapping is covered by
 * [ClientEventMapperTest], the reducer by [ChatViewModelReducerTest]).
 *
 * The unit under test is [mapReplyStream], the PURE transform
 * [EngineConversationSource.submit] is built from. These tests have NO engine /
 * Android dependency, so they run on the plain JVM where `buildAndroidEngine` is
 * unavailable — the data-class fixtures only CONSTRUCT generated UniFFI types,
 * never call an exported function, so no native `.so` is loaded.
 *
 * The headline test ([noDeltaDroppedAcrossSubmitWindow]) reproduces the
 * subscribe-before-submit race the prior `flow { submit(); emitAll(events…) }`
 * structure had: with a `replay = 0` SharedFlow, a `TextDelta` emitted in the
 * window between "submit returns" and "the collector subscribes" was dropped. We
 * model the engine's listener thread by emitting the FIRST delta from inside the
 * `onSubscription` action (the same hook `submit` fires the engine command from) —
 * if that delta survives to the collector, the ordering guarantee holds.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class EngineReplyStreamTest {

    private val cost = CostDto(
        totalUsd = 0.0,
        inputTokens = 0u,
        outputTokens = 0u,
        apiCalls = 0u,
        sessionDurationSecs = 0u,
        formatted = "$0.00", byAccount = emptyList()
    )

    @Test fun delayedActivationSpoolsRawDeltasAndControlsWithTheirIngressOwner() = runTest {
        val directory = java.nio.file.Files.createTempDirectory("event-relay").toFile()
        val store = DurableConversationTurnClientStore(FakeSharedPreferences(), "global#code", initialSessionId = "session-a")
        val turns = QueuedConversationTurns(store, { "session-a" }) { _, _ -> emptyList() }
        val spool = ClientEventOverflow(directory, turns)
        val relay = LosslessEventRelay<ClientEvent>(backgroundScope, maxEvents = 2, maxBytes = 64, overflow = spool)
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val events = buildList<ClientEvent> {
            add(ClientEvent.TextDelta("first".toClientTextDto()))
            repeat(70) { add(ClientEvent.TextDelta("text-$it".toClientTextDto())) }
            add(ClientEvent.PermissionRequestResolved(42uL, com.lingxi.code.bindings.client.PermissionResolutionDto.APPROVED))
            add(ClientEvent.ThinkingDelta("reason", null))
            add(ClientEvent.TextDelta("\ud800".toClientTextDto()))
            add(ClientEvent.TurnEnded(TurnOutcomeDto.END_TURN, "end_turn", cost))
        }
        val observed = mutableListOf<ClientEvent>()
        val reader = async {
            relay.events.take(events.size).collect {
                gate.await()
                observed += it
            }
        }
        runCurrent()
        for (event in events) {
            turns.restoreIngress(event, owner = 55L, attach = false, rejected = false)
            relay.send(event)
        }
        assertTrue(spool.pending)
        assertTrue(directory.listFiles()!!.isEmpty())
        assertTrue(observed.isEmpty())
        gate.complete(Unit)
        reader.await()
        assertEquals(events, observed)
        assertTrue(observed.all { turns.rawOwnerFor(it) == 55L })
        assertTrue(!spool.pending)
        relay.close()
        assertTrue(directory.delete())
    }

    @Test fun aPrivateSnapshotTimeoutDoesNotCancelTheProjection() = runTest {
        val relay = LosslessEventRelay<ClientEvent>(backgroundScope)
        val timeout = async { kotlinx.coroutines.withTimeout(5L) { kotlinx.coroutines.awaitCancellation() } }
        val failure = runCatching { relay.awaitSnapshot(timeout) }.exceptionOrNull()
        assertTrue(failure is IllegalStateException && failure !is kotlinx.coroutines.CancellationException)
        assertEquals("next", relay.awaitSnapshot(kotlinx.coroutines.CompletableDeferred("next")))
        relay.close()
    }

    @Test fun aFullSpoolReleasesTheWaitingSnapshotSoControlsCanDrain() = runTest {
        val directory = java.nio.file.Files.createTempDirectory("event-snapshot").toFile()
        val relay = LosslessEventRelay<ClientEvent>(backgroundScope, maxEvents = 1,
            overflow = ClientEventOverflow(directory, limit = 0))
        val snapshot = kotlinx.coroutines.CompletableDeferred<Unit>()
        val values = mutableListOf<ClientEvent>()
        val reader = async {
            relay.events.take(3).collect { event ->
                if (values.isEmpty()) {
                    val error = runCatching { relay.awaitSnapshot(snapshot) }.exceptionOrNull()
                    assertTrue(error is IllegalStateException)
                }
                values += event
            }
        }
        runCurrent()
        val sent = listOf(
            ClientEvent.TextDelta("first".toClientTextDto()),
            ClientEvent.PermissionRequestResolved(55uL, com.lingxi.code.bindings.client.PermissionResolutionDto.APPROVED),
            ClientEvent.TurnEnded(TurnOutcomeDto.END_TURN, "end_turn", cost),
        )
        sent.forEach { relay.send(it) }
        reader.await()
        assertTrue(snapshot.isCancelled)
        assertEquals(sent, values)
        relay.close()
        assertTrue(directory.delete())
    }

    @Test fun fullOverflowBackpressuresAndCloseReleasesWaitingWriter() = runTest {
        val relay = LosslessEventRelay<ClientEvent>(backgroundScope, maxEvents = 1)
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val reader = async { relay.events.take(1).collect { gate.await() } }
        runCurrent()
        var sent = 0
        val writer = async {
            repeat(10) {
                relay.send(ClientEvent.TextDelta("delta".toClientTextDto()))
                sent++
            }
        }
        runCurrent()
        // At most the value being consumed, one pending emission and one queued item.
        assertTrue(sent in 1..3 && !writer.isCompleted)
        relay.close()
        writer.await()
        gate.complete(Unit)
        reader.await()
    }

    @Test fun compactRefusalDoesNotTerminateTheReplyStream() = runTest {
        val replies = mapReplyStream(kotlinx.coroutines.flow.flowOf(
            ClientEvent.TextDelta("before".toClientTextDto()),
            ClientEvent.Error(kind = ErrorKindDto.PROTOCOL, message = "cannot compact the session while a turn is in flight".toClientTextDto()),
            ClientEvent.TextDelta("after".toClientTextDto()),
        )).toList()
        assertEquals(listOf(ReplyEvent.Thinking, ReplyEvent.Delta("before"), ReplyEvent.Delta("after")), replies)
    }

    @Test
    fun losslessRelay_preservesBurstAndTerminalEvent_forSlowCollector() = runTest {
        val relay = LosslessEventRelay<ClientEvent>(backgroundScope)
        val received = async {
            relay.events
                .take(1_001)
                .toList()
        }
        runCurrent() // collector is subscribed before the callback burst starts

        repeat(1_000) { relay.offer(ClientEvent.TextDelta("$it".toClientTextDto())) }
        relay.offer(
            ClientEvent.TurnEnded(
                outcome = TurnOutcomeDto.END_TURN,
                stopReason = "end_turn",
                cost = cost,
            ),
        )
        runCurrent()

        val values = received.await()
        assertEquals(1_001, values.size)
        assertEquals("0", (values.first() as ClientEvent.TextDelta).text.displayText())
        assertEquals("999", (values[999] as ClientEvent.TextDelta).text.displayText())
        assertTrue(values.last() is ClientEvent.TurnEnded)
        relay.close()
    }

    /**
     * The race regression test. A `replay = 0` SharedFlow (exactly the engine
     * source's buffer config) plus `onSubscription` — which is where production
     * code fires `SendPrompt` — means the very first delta, emitted synchronously
     * as the turn is armed, must still reach the collector because the collector
     * is already subscribed before that emission happens.
     */
    @Test
    fun noDeltaDroppedAcrossSubmitWindow() = runTest {
        val events = MutableSharedFlow<ClientEvent>(
            replay = 0,
            extraBufferCapacity = 256,
        )
        // `onSubscription` runs AFTER this collector is registered but BEFORE any
        // upstream value is delivered — the exact ordering submit-before-subscribe
        // would violate. Emitting here models the engine spawning the turn and the
        // listener thread firing the first token in the old race window.
        val stream = mapReplyStream(
            events.onSubscription {
                emit(ClientEvent.TextDelta("first".toClientTextDto())) // the would-be-dropped delta
                emit(ClientEvent.TextDelta("-second".toClientTextDto()))
                emit(ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = "end_turn", cost = cost))
            },
        )

        val replies = stream.toList()

        // Leading Thinking, both deltas IN ORDER, then End. The "first" delta is
        // present — the race is closed.
        assertEquals(
            listOf(
                ReplyEvent.Thinking,
                ReplyEvent.Delta("first"),
                ReplyEvent.Delta("-second"),
                ReplyEvent.End,
            ),
            replies,
        )
    }

    /** The stream always opens with a Thinking beat before any engine event. */
    @Test
    fun streamOpensWithThinking() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val stream = mapReplyStream(
            events.onSubscription {
                emit(ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = null, cost = cost))
            },
        )
        assertEquals(ReplyEvent.Thinking, stream.toList().first())
    }

    /** A terminal Error is followed by a synthesized End, then the stream completes. */
    @Test
    fun errorTerminatesWithTrailingEnd() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val stream = mapReplyStream(
            events.onSubscription {
                emit(ClientEvent.TextDelta("partial".toClientTextDto()))
                emit(ClientEvent.Error(kind = ErrorKindDto.TRANSPORT, message = "boom".toClientTextDto()))
                // Anything after the terminal must NOT appear — the stream has stopped.
                emit(ClientEvent.TextDelta("late".toClientTextDto()))
            },
        )

        val replies = stream.toList()
        assertEquals(
            listOf(
                ReplyEvent.Thinking,
                ReplyEvent.Delta("partial"),
                ReplyEvent.Error("boom"),
                ReplyEvent.End,
            ),
            replies,
        )
        assertTrue("no events after terminal", replies.none { it == ReplyEvent.Delta("late") })
    }

    @Test
    fun localSlashCommandResultTerminatesWithoutTurnEnded() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val stream = mapReplyStream(
            events.onSubscription {
                emit(
                    ClientEvent.SlashCommandResult(
                        turnId = 7uL,
                        display = "Available commands".toClientTextDto(),
                        isError = false,
                    ),
                )
                emit(ClientEvent.TextDelta("must not leak".toClientTextDto()))
            },
            acceptSlashCommandResults = true,
        )

        assertEquals(
            listOf(
                ReplyEvent.Thinking,
                ReplyEvent.CommandOutput("Available commands", isError = false, turnId = 7uL),
            ),
            stream.toList(),
        )
    }

    @Test
    fun slashCommandReplyFlowDropsOtherTurnResultsBeforeTerminalMapping() = runTest {
        val matching = ClientEvent.SlashCommandResult(
            turnId = 7uL,
            display = "current result".toClientTextDto(),
            isError = false,
        )
        val stream = mapReplyStream(
            flowOf(
                ClientEvent.SlashCommandResult(
                    turnId = 8uL,
                    display = "stale result".toClientTextDto(),
                    isError = true,
                ),
                matching,
                ClientEvent.TextDelta("must not leak".toClientTextDto()),
            ).filter { slashCommandEventBelongsToTurn(it, 7L) },
            acceptSlashCommandResults = true,
        )

        assertEquals(
            listOf(ReplyEvent.Thinking, ReplyEvent.CommandOutput("current result", false, 7uL)),
            stream.toList(),
        )
    }

    @Test
    fun promptExpandingSlashCommandContinuesThroughOrdinaryTurnEnd() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val stream = mapReplyStream(
            events.onSubscription {
                emit(
                    ClientEvent.TurnRecoveryState(
                        TurnRecoverySnapshotDto(
                            sessionId = "session-a",
                            turnId = 7uL,
                            state = TurnRecoveryStateDto.RUNNING,
                            firstSequence = 1uL,
                            lastSequence = 1uL,
                            safeToResume = true,
                            reason = null,
                        ),
                    ),
                )
                emit(ClientEvent.TurnStarted(turnId = 7uL))
                emit(ClientEvent.SlashCommandResult(7uL, "started".toClientTextDto(), false))
                emit(ClientEvent.TextDelta("expanded prompt reply".toClientTextDto()))
                emit(ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = null, cost = cost))
            },
            acceptSlashCommandResults = true,
        )

        assertEquals(
            listOf(
                ReplyEvent.Thinking,
                ReplyEvent.Thinking,
                ReplyEvent.Delta("expanded prompt reply"),
                ReplyEvent.End,
            ),
            stream.toList(),
        )
    }

    @Test
    fun slashResultDoesNotTerminateAnOrdinaryPromptStream() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val stream = mapReplyStream(
            events.onSubscription {
                emit(
                    ClientEvent.SlashCommandResult(
                        turnId = 99uL,
                        display = "unrelated command result".toClientTextDto(),
                        isError = false,
                    ),
                )
                emit(ClientEvent.TextDelta("answer".toClientTextDto()))
                emit(ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = null, cost = cost))
            },
        )

        assertEquals(
            listOf(ReplyEvent.Thinking, ReplyEvent.Delta("answer"), ReplyEvent.End),
            stream.toList(),
        )
    }

    /** Live usage appears while out-of-band configuration events stay filtered. */
    @Test
    fun telemetryFlowsWithoutLeakingOutOfBandEvents() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val stream = mapReplyStream(
            events.onSubscription {
                emit(ClientEvent.UsageUpdate(isSnapshot = null, inputTokens = 1u, outputTokens = 2u, cacheReadTokens = 0u, cacheCreationTokens = 0u))
                emit(ClientEvent.TextDelta("hi".toClientTextDto()))
                emit(ClientEvent.ModelChanged(modelSource = null, model = "opus"))
                emit(ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = null, cost = cost))
            },
        )

        assertEquals(
            listOf(
                ReplyEvent.Thinking,
                ReplyEvent.Usage(AgentRunUsage(1, 2, 0, 0)),
                ReplyEvent.Delta("hi"),
                ReplyEvent.End,
            ),
            stream.toList(),
        )
    }

    @Test
    fun messageCompleteDoesNotTerminateBeforeTurnEnded() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val message = com.lingxi.code.bindings.client.MessageDto(
            transcriptUuid = null, role = "assistant",
            blocks = listOf(com.lingxi.code.bindings.client.MessageBlockDto.Text("first".toClientTextDto())),
            images = emptyList(),
        )
        val stream = mapReplyStream(
            events.onSubscription {
                emit(ClientEvent.TextDelta("first".toClientTextDto()))
                emit(ClientEvent.MessageComplete(stopReason = "end_turn", message = message))
                emit(ClientEvent.TextDelta("second".toClientTextDto()))
                emit(ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = "end_turn", cost = cost))
            },
        )

        val replies = stream.toList()
        assertEquals(5, replies.size)
        assertEquals(ReplyEvent.Thinking, replies[0])
        assertEquals(ReplyEvent.Delta("first"), replies[1])
        val complete = replies[2] as ReplyEvent.MessageComplete
        assertEquals("first", complete.message?.text)
        assertEquals(listOf(MessageContent.Text("first")), complete.message?.blocks)
        assertEquals(ReplyEvent.Delta("second"), replies[3])
        assertEquals(ReplyEvent.End, replies[4])
    }

    @Test
    fun durableReplayEnvelopeAcksOnlyAfterRenderableRawEvent() = runTest {
        val events = MutableSharedFlow<ClientEvent>(replay = 0, extraBufferCapacity = 8)
        val stream = mapReplyStream(
            events.onSubscription {
                emit(ClientEvent.TextDelta("live".toClientTextDto()))
                emit(
                    ClientEvent.TurnEventReplay(
                        sessionId = "session-a",
                        turnId = 9u,
                        sequence = 1u,
                        eventJson = """{"type":"text_delta","text":"live"}""",
                    ),
                )
                emit(ClientEvent.ModelChanged(modelSource = null, model = "ignored"))
                emit(
                    ClientEvent.TurnEventReplay(
                        sessionId = "session-a",
                        turnId = 9u,
                        sequence = 2u,
                        eventJson = """{"type":"model_changed","model":"ignored"}""",
                    ),
                )
                emit(ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = null, cost = cost))
            },
        )

        assertEquals(
            listOf(
                ReplyEvent.Thinking,
                ReplyEvent.Delta("live"),
                ReplyEvent.DurableTurnReplayAcknowledged(turnId = 9L, sequence = 1L),
                ReplyEvent.End,
            ),
            stream.toList(),
        )
    }

    @Test
    fun anotherTurnsReplayEnvelopeCannotAdvanceTheCurrentCursor() = runTest {
        val stream = mapReplyStream(kotlinx.coroutines.flow.flowOf(
            ClientEvent.TextDelta("live".toClientTextDto()),
            ClientEvent.TurnEventReplay("session-a", 8u, 50u, """{"type":"text_delta","text":"old"}"""),
            ClientEvent.TurnEventReplay("session-a", 9u, 1u, """{"type":"text_delta","text":"live"}"""),
            ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = null, cost = cost),
        ), expectedTurnId = 9L)
        assertEquals(listOf(ReplyEvent.Thinking, ReplyEvent.Delta("live"),
            ReplyEvent.DurableTurnReplayAcknowledged(9L, 1L), ReplyEvent.End), stream.toList())
    }

    @Test
    fun anotherSessionsReplayEnvelopeCannotAdvanceTheCurrentCursor() = runTest {
        val stream = mapReplyStream(flowOf(
            ClientEvent.TextDelta("live".toClientTextDto()),
            ClientEvent.TurnEventReplay("session-b", 9u, 1u, """{"type":"text_delta","text":"old"}"""),
            ClientEvent.TurnEventReplay("session-a", 9u, 1u, """{"type":"text_delta","text":"live"}"""),
            ClientEvent.TurnEnded(outcome = TurnOutcomeDto.END_TURN, stopReason = null, cost = cost),
        ), expectedTurnId = 9L, expectedSessionId = "session-a")
        assertEquals(listOf(ReplyEvent.Thinking, ReplyEvent.Delta("live"),
            ReplyEvent.DurableTurnReplayAcknowledged(9L, 1L), ReplyEvent.End), stream.toList())
    }
}
