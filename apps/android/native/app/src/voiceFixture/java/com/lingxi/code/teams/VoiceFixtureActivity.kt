package com.lingxi.code.teams

import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import com.lingxi.code.bindings.android.uniffiEnsureInitialized
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import org.json.JSONObject

/** Opt-in app overlay. The fixture's manifest omits accounts, providers and device permissions. */
class VoiceFixtureActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        lifecycleScope.launch {
            uniffiEnsureInitialized()
            Log.i("LingXiVoiceFixture", "UniFFI initialized")
            verifyLink()
            val port = BotVoicePort({ true }, false, 1, { error("No tasks") }, { error("No tasks") },
                { error("No tasks") }, raw = { body ->
                    when (JSONObject(body).getString("action")) {
                        "probe" -> """{"model":"Fixture PCM","stamp":"fixture"}"""
                        "start" -> """{"accepted":true}"""
                        "next" -> awaitCancellation()
                        "end" -> {
                            Log.i("LingXiVoiceFixture", "Modal stopped before ready")
                            """{"closed":true}"""
                        }
                        else -> error("Unexpected device action")
                    }
                })
            setContent {
                LingXiTheme {
                    Column(Modifier.padding(40.dp)) {
                        Text("LingXi · Voice fixture")
                        BotSpeechButton("Fixture Bot", true, 8192, port) {}
                    }
                }
            }
        }
    }

    private suspend fun verifyLink() = withTimeout(10000) {
        val inbound = Channel<JSONObject>(8)
        val commands = Channel<String>(12)
        var opened = false
        var played = false
        var move: BotLiveLink.Move? = null
        val link = BotLiveLink({ text ->
            val command = JSONObject(text)
            when (val action = command.getString("action")) {
                "probe" -> """{"model":"Fixture PCM","stamp":"stamp","from":"Desktop"}"""
                "take" -> { commands.send(action); """{"accepted":true}""" }
                "next" -> inbound.receive().put("ticket", command.getString("ticket")).toString()
                "release" -> {
                    check(!opened && !played && command.getBoolean("captureClosed") && command.getBoolean("playbackClosed"))
                    """{"closed":true}"""
                }
                else -> { commands.send(action); """{"ok":true}""" }
            }
        }, { true })
        val ready = CompletableDeferred<Unit>()
        val playback = CompletableDeferred<Unit>()
        val offer = CompletableDeferred<Unit>()
        link.start(this, link.probe(), { opened = true; ready.complete(Unit) }, { move = it; offer.complete(Unit) },
            { pcm, rate -> check(rate == 24000 && pcm.size == 2); played = true; playback.complete(Unit) },
            {}, { played = false }, { error("Unexpected disconnect") })
        check(commands.receive() == "take" && !opened)
        inbound.send(JSONObject("""{"type":"ready","epoch":2,"muted":false}"""))
        ready.await()
        link.feed(ByteArray(2560))
        link.mute(true)
        check(commands.receive() == "input" && commands.receive() == "mute")
        inbound.send(JSONObject("""{"type":"audio","out":0,"rate":24000,"pcm":"AAA="}"""))
        playback.await()
        link.interrupt()
        check(commands.receive() == "interrupt")
        inbound.send(JSONObject("""{"type":"cut","out":1}"""))
        inbound.send(JSONObject("""{"type":"offer","request":"next","device":"Web"}"""))
        offer.await()
        check(!played && move?.device == "Web")
        link.stop()
        opened = false
        check(link.confirmStopped(move))
        Log.i("LingXiVoiceFixture", "Ready, input, mute, playback, cut, transfer verified")
    }
}
