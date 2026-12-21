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
