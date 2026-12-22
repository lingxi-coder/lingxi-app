package com.lingxi.code.teams

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BotLiveLinkTest {
    @Test fun slowAudioAckAdjustsPacketSizeWithoutReordering() = runBlocking {
        withTimeout(5000) {
            val ready = CompletableDeferred<Unit>()
            val frames = Channel<Pair<Int, Int>>(8)
            val drained = CompletableDeferred<Unit>()
            var first = true
            val link = BotLiveLink({ json ->
                val body = JSONObject(json)
                when (body.getString("action")) {
                    "start" -> """{"accepted":true}"""
                    "next" -> {
                        if (!first) kotlinx.coroutines.awaitCancellation()
                        first = false
                        JSONObject("""{"type":"ready","muted":false,"epoch":1}""")
                            .put("ticket", body.getString("ticket")).toString()
                    }
                    "input" -> {
                        frames.send(body.getInt("seq") to java.util.Base64.getDecoder().decode(body.getString("pcm")).size)
                        kotlinx.coroutines.delay(165)
                        """{"ok":true}"""
                    }
                    "interrupt" -> { drained.complete(Unit); """{"ok":true}""" }
                    "end" -> """{"closed":true}"""
                    else -> error("Unexpected request")
                }
            }, { true })
            link.start(this, BotLiveLink.Offer("mock", "stamp", null), { ready.complete(Unit) },
                {}, { _, _ -> }, {}, {}, { fail("unexpected disconnect") })
            try {
                ready.await()
                link.feed(ByteArray(2560))
                link.interrupt()
                drained.await()
                assertEquals(0 to 2560, frames.receive())
                link.feed(ByteArray(6400))
                assertEquals(1 to 6400, frames.receive())
            } finally { link.stop() }
            assertTrue(link.confirmStopped(null))
        }
    }

    @Test fun waitsForOwnerAndDropsOldPlaybackAfterInterruption() = runBlocking {
        withTimeout(4_000) {
            val events = Channel<JSONObject>(8)
            val commands = Channel<JSONObject>(12)
            val ready = CompletableDeferred<Boolean>()
            val move = CompletableDeferred<BotLiveLink.Move>()
            val rendered = mutableListOf<Int>()
            val link = BotLiveLink({ json ->
                val body = JSONObject(json)
                when (body.getString("action")) {
                    "probe" -> """{"model":"fake","from":"old","stamp":"stamp"}"""
                    "take" -> { commands.send(body); """{"accepted":true}""" }
                    "next" -> events.receive().put("ticket", body.getString("ticket")).toString()
                    "release" -> { commands.send(body); """{"closed":true}""" }
                    else -> { commands.send(body); """{"ok":true}""" }
                }
            }, { true })
            link.start(this, link.probe(), { ready.complete(it) }, { if (it != null) move.complete(it) },
                { _, rate -> rendered += rate }, {}, {}, { fail("unexpected disconnect") })
            assertEquals("take", commands.receive().getString("action"))
            assertFalse(ready.isCompleted)
            events.send(JSONObject("""{"type":"ready","muted":true,"epoch":2}"""))
            assertTrue(ready.await())
            link.mute(false)
            link.feed(ByteArray(2560))
            assertEquals("mute", commands.receive().getString("action"))
            val input = commands.receive()
            assertEquals(2, input.getInt("epoch"))
            assertEquals(0, input.getInt("seq"))
            link.interrupt()
            assertEquals("interrupt", commands.receive().getString("action"))
            events.send(JSONObject("""{"type":"audio","out":0,"pcm":"AAA=","rate":16000}"""))
            events.send(JSONObject("""{"type":"offer","request":"second","device":"next"}"""))
            val transfer = move.await()
            link.stop()
            assertTrue(link.confirmStopped(transfer))
            val receipt = commands.receive()
            assertEquals("second", receipt.getString("request"))
            assertTrue(receipt.getBoolean("captureClosed") && receipt.getBoolean("playbackClosed"))
            assertTrue(rendered.isEmpty())
        }
    }
}
