package com.lingxi.code.teams

import com.lingxi.code.R
import com.lingxi.code.voice.audio.RealtimePcmCaptureFrame
import java.util.concurrent.Executors
import kotlinx.coroutines.*
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TeamRoomCallTest {
    @Test fun rejectedStopOrReleaseUsesOnlyTheOriginalProof() {
        val dispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
        Dispatchers.setMain(dispatcher)
        try {
            runBlocking(dispatcher) {
                for (rejected in listOf("stop", "released", "overflow")) {
                    val connections = mutableListOf<Pair<WebSocket, WebSocketListener>>()
                    val sent = mutableListOf<JSONObject>()
                    val sockets = WebSocket.Factory { request, listener ->
                        object : WebSocket {
                            override fun request() = request
                            override fun queueSize() = 0L
                            override fun send(text: String): Boolean {
                                val body = JSONObject(text)
                                sent.add(body)
                                return body.getString("action") != rejected
                            }
                            override fun send(bytes: okio.ByteString) = false
                            override fun cancel() {}
                            override fun close(code: Int, reason: String?) = true
                        }.also { connections.add(it to listener) }
                    }
                    val call = TeamRoomCall({ error("Never activated") }, sockets, { 0L })
                    call.join({ JSONObject().put("url","wss://room.invalid/voice").put("ticket","guest") }) {}
                    suspend fun settle(expected: () -> Boolean) = withTimeout(2500) { while (!expected()) yield() }
                    settle { connections.size == 1 }
                    val (first, listener) = connections.single()
                    listener.onMessage(first, """{"type":"ready","proof":"fixture-proof"}""")
                    settle { sent.isNotEmpty() }
                    if (rejected == "overflow") {
                        repeat(48) { listener.onMessage(first, """{"type":"alive"}""") }
                    } else {
                        call.stop()
                        if (rejected == "released") listener.onMessage(first, """{"type":"stopping"}""")
                    }
                    settle { connections.size == 2 }
                    assertTrue(call.localClosed)
                    val (next, receiver) = connections.last()
                    val response = Response.Builder().request(next.request()).code(101)
                        .protocol(Protocol.HTTP_1_1).message("connected").build()
                    receiver.onOpen(next, response)
                    val receipt = sent.last()
                    assertEquals("finish", receipt.getString("action"))
                    assertEquals("fixture-proof", receipt.getString("proof"))
                    assertTrue(receipt.getBoolean("captureClosed") && receipt.getBoolean("playbackClosed"))
                    assertFalse(receipt.has("ticket"))
                    listener.onFailure(first, IllegalStateException("old"), null)
                    receiver.onMessage(next, """{"type":"ended"}""")
                    settle { call.phase == R.string.teams_speech_ended }
                    assertEquals(2, connections.size)
                }
            }
        } finally {
            Dispatchers.resetMain()
            dispatcher.close()
        }
    }

    @Test fun isolatedRoom() {
        val port = System.getenv("LINGXI_ROOM_TEST_PORT")?.toIntOrNull()
        assumeTrue(port != null && port in 1024..65535)
        val dispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
        Dispatchers.setMain(dispatcher)
        val client = OkHttpClient.Builder().followRedirects(false).build()
        val factory = WebSocket.Factory { request, listener ->
            check(request.url.host == "room.invalid")
            client.newWebSocket(request.newBuilder().url("ws://127.0.0.1:$port/voice").build(),listener)
        }
        try {
            runBlocking(dispatcher) {
                var opens = 0
                var closed = false
                var played = false
                val call = TeamRoomCall(openMedia = {
                    opens++
                    object : RoomMedia {
                        override suspend fun nextInput(): RealtimePcmCaptureFrame {
                            delay(20)
                            return RealtimePcmCaptureFrame(ByteArray(640),0,true)
                        }
                        override suspend fun writeAudio(bytes: ByteArray) { if(bytes.any { it != 0.toByte() }) played = true }
                        override suspend fun flushAudio() {}
                        override suspend fun interruptAudio() {}
                        override fun setInputEnabled(value: Boolean) {}
                        override suspend fun stop() { closed = true }
                    }
                },sockets=factory,clock={System.nanoTime()/1000000})
                suspend fun until(check: () -> Boolean) = withTimeout(7000) { while (!check()) delay(10) }
                fun grant() = call.room.optJSONArray("bots")?.optJSONObject(0)?.optJSONObject("consent")
                fun choose(allow: Boolean) = call.send("consent",JSONObject().put("bot","bot_test").put("scope","text")
                    .put("version",grant()!!.getInt("version")).put("allow",allow))
                try {
                    call.join({JSONObject().put("url","wss://room.invalid/voice").put("ticket","Android")}) { call.granted(true) }
                    until { call.phase == R.string.teams_speech_take }
                    assertEquals(0,opens)
                    call.send("take")
                    until { call.phase == R.string.teams_speech_pending_move }
                    assertEquals(0,opens)
                    until { call.active && played }
                    assertEquals(1,opens)
                    call.send("invite",JSONObject().put("bot","bot_test"))
                    until { grant()?.optInt("agreed")==1 }
                    choose(true)
                    until { grant()?.optBoolean("listening")==true }
                    choose(false)
                    until { grant()?.optBoolean("listening")==false }
                    call.mute(true)
                    call.stop()
                    until { call.phase == R.string.teams_speech_ended }
                    assertTrue(closed)
                } finally { call.dispose() }
            }
        } finally {
            Dispatchers.resetMain()
            dispatcher.close()
            client.dispatcher.executorService.shutdown()
            client.connectionPool.evictAll()
        }
    }
}
