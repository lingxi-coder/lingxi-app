package com.lingxi.code.teams

import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.lingxi.code.bindings.android.uniffiEnsureInitialized
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.voice.audio.RealtimePcmCaptureFrame
import kotlinx.coroutines.delay
import okhttp3.*
import org.json.JSONObject
import java.net.Proxy

// This source set is included only in the isolated debug build.
class RoomFixtureActivity : ComponentActivity() {
    private val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).followRedirects(false).build()
    private fun newCall() = TeamRoomCall(
        sockets = WebSocket.Factory { request, listener ->
            check(request.url.host == "room.invalid")
            client.newWebSocket(request.newBuilder().url("ws://127.0.0.1:28746/voice").build(),listener)
        },
        openMedia = {
            Log.i("RoomSimulator","capture open")
            object : RoomMedia {
                var heard = false
                var heardBot = false
                override suspend fun nextInput(): RealtimePcmCaptureFrame {
                    delay(20)
                    return RealtimePcmCaptureFrame(ByteArray(640),0,true)
                }
                override suspend fun writeAudio(bytes: ByteArray) {
                    if (!heard && bytes.any { it != 0.toByte() }) {
                        heard=true
                        Log.i("RoomSimulator","heard mix")
                    }
                    // The approval fixture speaks PCM16 0x0404, unlike peer speech.
                    if (!heardBot && bytes.size == 1920 && bytes.all { it == 4.toByte() }) {
                        heardBot = true
                        Log.i("RoomSimulator", "heard approved Bot")
                    }
                }
                override suspend fun flushAudio() {}
                override suspend fun interruptAudio() {}
                override fun setInputEnabled(value: Boolean) {}
                override suspend fun stop() { Log.i("RoomSimulator","capture and playback closed") }
            }
        })
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        uniffiEnsureInitialized()
        setContent {
            LingXiTheme {
                Column(Modifier.padding(48.dp)) {
                    Text("LingXi · Team audio")
                    TeamRoomButton(true, ::newCall) { join ->
                        if (join) JSONObject().put("url","wss://room.invalid/voice").put("ticket","Android")
                        else JSONObject().put("rooms",true)
                    }
                }
            }
        }
    }
}
