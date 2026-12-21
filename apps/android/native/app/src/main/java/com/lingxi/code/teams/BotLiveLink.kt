package com.lingxi.code.teams

import java.util.Base64
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import org.json.JSONObject

/** One foreground, explicitly admitted direct call. next awaits a pushed event in Rust. */
internal class BotLiveLink(
    private val wire: suspend (String) -> String,
    private val current: () -> Boolean,
) {
    data class Offer(val model: String, val stamp: String, val from: String?)
    data class Move(val device: String, val request: String)
    private val ticket = UUID.randomUUID().toString()
    private val outgoing = Channel<JSONObject>(8)
    private var lifetime: Job? = null
    private var epoch = 0
    private var seq = 0
    private var out = 0
    private var stopped = false
    private var block = ByteArray(2560)
    private var packetBytes = 2560
    private var used = 0

    private suspend fun request(action: String, fields: JSONObject = JSONObject()): JSONObject {
        check(current())
        val result = wire(fields.put("action", action).put("ticket", ticket).toString())
        return JSONObject(result)
    }

    suspend fun probe(): Offer {
        val response = request("probe")
        return Offer(response.getString("model"), response.getString("stamp"), response.optString("from").takeIf { it.isNotBlank() })
    }

    fun start(scope: CoroutineScope, offer: Offer, ready: (Boolean) -> Unit, move: (Move?) -> Unit,
              render: suspend (ByteArray, Int) -> Unit, drain: suspend () -> Unit, cut: suspend () -> Unit,
              failed: () -> Unit) {
        check(lifetime == null && !stopped)
        lifetime = scope.launch {
            try {
                coroutineScope {
                    val reply = request(if (offer.from == null) "start" else "take", JSONObject().put("stamp", offer.stamp))
                    check(reply.getBoolean("accepted"))
                    val expiry = launch { delay(24000); check(epoch > 0) }
                    launch {
                        for (command in outgoing) {
                            val action = command.remove("action") as String
                            val sent = System.nanoTime()
                            check(request(action, command).getBoolean("ok"))
                            if (action == "input") {
                                // Keep ordering and a bounded queue while allowing one
                                // request to cover a slower round trip (80 to 200 ms).
                                val frames = ((System.nanoTime() - sent) / 20_000_000 + 2).coerceIn(4, 10)
                                packetBytes = 640 * frames.toInt()
                            }
                        }
                    }
                    var playback: Job? = null
                    val queue = Channel<JSONObject>(24)
                    fun player() = launch {
                        for (event in queue) {
                            val index = event.getInt("out")
                            if (index != out) continue
                            if (event.getString("type") == "done") {
                                drain()
                                if (isActive && index == out) send("played", JSONObject().put("out", index))
                            } else {
                                val rate = event.getInt("rate")
                                val pcm = Base64.getDecoder().decode(event.getString("pcm"))
                                check(rate in 8000..48000 && pcm.size in 2..16000 && pcm.size % 2 == 0)
                                render(pcm, rate)
                            }
                        }
                    }
                    while (isActive && !stopped) {
                        val event = request("next")
                        ensureActive()
                        check(current() && event.getString("ticket") == ticket)
                        when (event.getString("type")) {
                            "ready" -> {
                                check(epoch == 0)
                                epoch = event.getInt("epoch")
                                check(epoch > 0)
                                expiry.cancel()
                                launch {
                                    while (isActive) {
                                        delay(4000)
                                        check(withTimeoutOrNull(7500) { request("beat").getBoolean("ok") } == true)
                                    }
                                }
                                playback = player()
                                ready(event.getBoolean("muted"))
                            }
                            "offer" -> move(Move(event.getString("device"), event.getString("request")))
                            "withdrawn" -> move(null)
                            "cut" -> {
                                out = maxOf(out, event.getInt("out"))
                                playback?.cancel()
                                cut()
                                playback?.join()
                                playback = player()
                            }
                            "audio", "done" -> {
                                check(epoch > 0)
                                if (event.getInt("out") == out) check(queue.trySend(event).isSuccess)
                            }
                            else -> error("Voice ended")
                        }
                    }
                }
            } catch (_: Exception) { if (!stopped) failed() }
        }
    }

    private fun send(action: String, body: JSONObject) {
        if (epoch > 0 && !stopped) check(outgoing.trySend(body.put("action", action).put("epoch", epoch)).isSuccess)
    }

    fun feed(bytes: ByteArray) {
        if (epoch == 0 || stopped) return
        var offset = 0
        while (offset < bytes.size) {
            if (used == 0 && block.size != packetBytes) block = ByteArray(packetBytes)
            val count = minOf(block.size - used, bytes.size - offset)
            bytes.copyInto(block, used, offset, offset + count)
            used += count
            offset += count
            if (used == block.size) {
                send("input", JSONObject().put("seq", seq++).put("pcm", Base64.getEncoder().encodeToString(block)))
                used = 0
                block.fill(0)
            }
        }
    }

    fun mute(value: Boolean) {
        block.fill(0)
        used = 0
        send("mute", JSONObject().put("muted", value))
    }

    fun interrupt() {
        out++
        send("interrupt", JSONObject())
    }

    fun stop() {
        stopped = true
        block.fill(0)
        lifetime?.cancel()
        outgoing.cancel()
    }

    /** Only called after the media lease has been released. */
    suspend fun confirmStopped(move: Move?): Boolean {
        check(stopped)
        val receipt = JSONObject().put("captureClosed", true).put("playbackClosed", true)
        return if (move != null) request("release", receipt.put("request", move.request)).getBoolean("closed")
        else request("end", receipt).getBoolean("closed")
    }
}
