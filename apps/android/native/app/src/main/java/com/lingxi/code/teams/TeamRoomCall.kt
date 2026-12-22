package com.lingxi.code.teams

import android.Manifest
import android.content.Context
import android.media.*
import android.os.SystemClock
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.lingxi.code.R
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Call
import com.lingxi.code.voice.audio.AndroidAudioServiceProvider
import com.lingxi.code.voice.audio.RealtimePcmCaptureFrame
import com.lingxi.code.voice.audio.AudioOwnerKey
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import okhttp3.*
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.URI
import java.util.UUID

private val roomClient by lazy {
    OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).build()
}

private fun JSONObject.rows(key: String): List<JSONObject> {
    val list = optJSONArray(key) ?: return emptyList()
    return List(list.length()) { list.getJSONObject(it) }
}

internal interface RoomMedia {
    suspend fun nextInput(): RealtimePcmCaptureFrame?
    suspend fun writeAudio(bytes: ByteArray)
    suspend fun flushAudio()
    suspend fun interruptAudio()
    fun setInputEnabled(value: Boolean)
    suspend fun stop()
}

private suspend fun androidRoomMedia(context: Context, lost: () -> Unit): RoomMedia {
        val manager = context.getSystemService(AudioManager::class.java)
        val devices = manager.getDevices(AudioManager.GET_DEVICES_ALL).map { it.id }.toSet()
        val callback = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) { if (added.any { it.id !in devices }) lost() }
            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) { if (removed.isNotEmpty()) lost() }
        }
        manager.registerAudioDeviceCallback(callback,null)
        try {
            val port = AndroidAudioServiceProvider.openMediaAudioPort(context,AudioOwnerKey.ui("room-"+UUID.randomUUID()),
                capture = true, playback = true, sampleRateHz = 16000, voiceCall = true)
            return object : RoomMedia {
                override suspend fun nextInput() = port.nextInput()
                override suspend fun writeAudio(bytes: ByteArray) { port.writeAudio(bytes,48000,1) }
                override suspend fun flushAudio() { port.flushAudio() }
                override suspend fun interruptAudio() { port.interruptAudio() }
                override fun setInputEnabled(value: Boolean) { port.setInputEnabled(value) }
                override suspend fun stop() {
                    runCatching { manager.unregisterAudioDeviceCallback(callback) }
                    port.stop()
                }
            }
        } catch (failure: Throwable) {
            runCatching { manager.unregisterAudioDeviceCallback(callback) }
            throw failure
        }
}

internal class TeamRoomCall(
    private val openMedia: suspend (() -> Unit) -> RoomMedia,
    private val sockets: WebSocket.Factory = roomClient,
    private val clock: () -> Long = { SystemClock.elapsedRealtime() },
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    var phase by mutableIntStateOf(0)
    var room by mutableStateOf(JSONObject())
    var offer by mutableStateOf<JSONObject?>(null)
    var failed by mutableStateOf(false)
    var localClosed by mutableStateOf(false)
    val active get() = phase == R.string.teams_speech_listening || phase == R.string.teams_speech_muted
    private var socket: WebSocket? = null
    private var request: Request? = null
    private var proof: String? = null
    private var permission: (() -> Unit)? = null
    private var media: RoomMedia? = null
    private var input: Job? = null
    private var deadline: Job? = null
    private var heart: Job? = null
    private var ack = 0L
    private var stopping = false
    private var asked = false
    private var activated = false
    private var muted = false
    private var duplex = false
    private var outputFrames = 0
    private val partial = ByteArray(640)
    private var offset = 0
    private val events = Channel<Pair<WebSocket,Any>>(36)

    init {
        scope.launch {
            for ((ws,event) in events) {
                if (socket !== ws) continue
                try {
                    when (event) {
                        is String -> receive(JSONObject(event))
                        is ByteString -> if (active && !stopping && (muted || duplex)) {
                            check(event.size == 1920)
                            media?.writeAudio(event.toByteArray())
                            if (++outputFrames == 20) { media?.flushAudio(); outputFrames = 0 }
                        }
                        else -> lost(ws)
                    }
                } catch (_: Exception) { stop(true) }
            }
        }
    }

    fun join(auth: suspend () -> JSONObject, allow: () -> Unit) {
        if (phase != 0) return
        permission = allow
        phase = R.string.teams_speech_connecting
        deadline = scope.launch { delay(30000); stop(true) }
        scope.launch {
            try {
                val response = auth()
                if (stopping) return@launch
                val address = response.getString("url")
                val url = URI(address)
                check(url.scheme == "wss" && url.host != null && url.userInfo == null && url.query == null && url.fragment == null)
                request = Request.Builder().url(address).header("Origin","https://android.lingxi.invalid").build()
                open(JSONObject().put("action","join").put("platform","Android").put("ticket",response.getString("ticket")))
            } catch (_: Exception) { stop(true) }
        }
    }

    private var recovering = false

    private fun lost(ws: WebSocket) {
        if (socket !== ws) return
        socket = null
        ws.cancel()
        if (!stopping) stop(true)
        else if (localClosed) {
            if (recovering || proof == null) phase = R.string.teams_speech_unconfirmed
            else receipt()
        }
    }

    private fun open(first: JSONObject) {
        socket = sockets.newWebSocket(checkNotNull(request), object : WebSocketListener() {
            private fun event(ws: WebSocket, data: Any) {
                if (events.trySend(ws to data).isFailure) {
                    ws.cancel()
                    // onFailure may also overflow. Fence this transport outside
                    // the saturated queue before attempting the close receipt.
                    scope.launch { lost(ws) }
                }
            }
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (!webSocket.send(first.toString())) scope.launch { lost(webSocket) }
            }
            override fun onMessage(webSocket: WebSocket, text: String) = event(webSocket,text)
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) = event(webSocket,bytes)
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = event(webSocket,Unit)
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000,null)
                event(webSocket,Unit)
            }
        })
    }

    fun send(action: String, params: JSONObject = JSONObject()) {
        if (stopping) return
        val current = socket ?: return stop(true)
        if (!current.send(params.put("action",action).toString())) lost(current)
    }

    private suspend fun receive(e: JSONObject) {
        when (e.getString("type")) {
            "ended" -> if (stopping && localClosed) finish()
            "stopping" -> { asked = true; if (!stopping) stop() else if (localClosed) receipt() }
            "unconfirmed" -> if (stopping) phase = R.string.teams_speech_unconfirmed
            else -> if (!stopping) when (e.getString("type")) {
                "occupied" -> phase = R.string.teams_speech_take
                "waiting" -> {
                    phase = R.string.teams_speech_pending_move
                    deadline?.cancel()
                    deadline = scope.launch { delay(30000); stop(true) }
                }
                "offer" -> offer = e
                "withdrawn" -> offer = null
                "state" -> { room = e; failed = false }
                "cut" -> { media?.interruptAudio(); outputFrames = 0 }
                "denied" -> failed = true
                "ready" -> {
                    check(proof == null)
                    proof = e.getString("proof")
                    muted = e.optBoolean("muted")
                    send("activate")
                }
                "alive" -> ack = clock()
                "active" -> {
                    check(!activated && proof != null)
                    activated = true
                    phase = R.string.teams_speech_connecting
                    ack = clock()
                    heart = scope.launch {
                        while (isActive) {
                            delay(4000)
                            if (clock()-ack >= 12000) { stop(true); break }
                            send("beat")
                        }
                    }
                    permission?.invoke()
                    permission = null
                }
                else -> Unit
            }
        }
    }

    fun granted(ok: Boolean) {
        if (stopping || !activated || input != null) return
        if (!ok) return stop(true)
        input = scope.launch {
            try {
                val port = withContext(NonCancellable) { openMedia { stop(true) }.also { media = it } }
                if (stopping) return@launch
                var initial = true
                while (isActive && !stopping) {
                    val frame = port.nextInput() ?: break
                    if (initial) {
                        duplex = frame.echoCancelled
                        initial = false
                        deadline?.cancel()
                        mute(muted || !duplex)
                    }
                    if (!muted) {
                        val bytes = frame.pcm16le
                        var start = 0
                        while (start < bytes.size && !stopping) {
                            val length = minOf(bytes.size-start,640-offset)
                            bytes.copyInto(partial,offset,start,start+length)
                            offset += length
                            start += length
                            if (offset == 640) {
                                val ws = checkNotNull(socket)
                                check(ws.queueSize() < 32000 && ws.send(partial.toByteString()))
                                offset = 0
                            }
                        }
                    }
                }
            } catch (_: Exception) { /* route closed */ }
            finally {
                if (!stopping) stop(true)
            }
        }
    }

    fun mute(value: Boolean) {
        if (stopping || media == null) return
        muted = value
        partial.fill(0); offset = 0
        try {
            if (!value && !duplex) {
                scope.launch {
                    try {
                        media?.interruptAudio()
                        if (!stopping && !muted) media?.setInputEnabled(true)
                    } catch (_: Exception) { stop(true) }
                }
            } else media?.setInputEnabled(!value)
            phase = if (value) R.string.teams_speech_muted else R.string.teams_speech_listening
            send("mute",JSONObject().put("muted",value))
        } catch (_: Exception) { stop(true) }
    }

    fun stop(error: Boolean = false) {
        if (stopping && phase != R.string.teams_speech_unconfirmed) return
        failed = error
        stopping = true
        permission = null
        phase = R.string.teams_speech_stopping
        heart?.cancel(); deadline?.cancel()
        if (!asked) socket?.let { if (!it.send("""{"action":"stop"}""")) lost(it) }
        deadline = scope.launch {
            delay(6500)
            if (phase == R.string.teams_speech_stopping) phase = R.string.teams_speech_unconfirmed
        }
        partial.fill(0)
        runCatching { media?.setInputEnabled(false) }
        input?.cancel()
        scope.launch {
            input?.join()
            try {
                media?.stop()
                media = null
                localClosed = true
                receipt()
            } catch (_: Exception) { phase = R.string.teams_speech_unconfirmed }
        }
    }
    private fun receipt() {
        if (proof == null && !asked) { finish(); return }
        val data = JSONObject().put("captureClosed",true).put("playbackClosed",true)
        val current = socket
        if (current == null) {
            if (proof == null) { phase = R.string.teams_speech_unconfirmed; return }
            recovering = true
            open(data.put("action","finish").put("proof",proof))
        } else if (asked && !current.send(data.put("action","released").toString())) lost(current)
    }
    private fun finish() {
        phase = R.string.teams_speech_ended
        socket?.close(1000,null)
        socket = null
        proof = null
        scope.cancel()
    }
    fun dispose() {
        stop()
        scope.launch { delay(30000); socket?.cancel(); if (localClosed) scope.cancel() }
    }
}

@Composable
internal fun TeamRoomButton(
    enabled: Boolean,
    simulated: (() -> TeamRoomCall)? = null,
    auth: suspend (Boolean) -> JSONObject,
) {
    var available by remember { mutableStateOf(false) }
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { available = runCatching { auth(false).optBoolean("rooms") }.getOrDefault(false) }
    if (!available) return
    IconButton({ shown = true }, enabled = enabled, modifier = Modifier.size(40.dp)) {
        Icon(Icons.Outlined.Call,contentDescription = stringResource(R.string.teams_room_title),modifier = Modifier.size(20.dp))
    }
    if (!shown) return
    val context = LocalContext.current
    val call = remember { simulated?.invoke() ?: TeamRoomCall(openMedia = { lost -> androidRoomMedia(context.applicationContext,lost) }) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(),call::granted)
    DisposableEffect(call,lifecycle) {
        val observer = LifecycleEventObserver { _,event -> if (event == Lifecycle.Event.ON_STOP) call.stop() }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); call.dispose() }
    }
    val dismiss = {
        if (call.phase == 0 || call.phase == R.string.teams_speech_ended ||
            call.phase == R.string.teams_speech_unconfirmed && call.localClosed) shown = false
        else call.stop()
    }
    AlertDialog(onDismissRequest = dismiss, title = { Text(stringResource(R.string.teams_room_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(stringResource(if (call.phase == 0) R.string.teams_room_privacy else call.phase))
                if (call.failed) Text(stringResource(R.string.teams_room_blocked))
                if (call.active) {
                    call.offer?.let { offer ->
                        Text(stringResource(R.string.teams_speech_move_hint)+" · "+offer.optString("platform"))
                        TextButton({ call.send("transfer",JSONObject().put("request",offer.getString("request"))) }) { Text(stringResource(R.string.teams_speech_move)) }
                        TextButton({ call.send("decline",JSONObject().put("request",offer.getString("request"))) }) { Text(stringResource(R.string.common_cancel)) }
                    }
                    Text(stringResource(R.string.teams_room_people))
                    for (person in call.room.rows("members")) Text(person.optString("name") + if (person.optBoolean("muted")) " · "+stringResource(R.string.teams_speech_muted) else "")
                    for (bot in call.room.rows("bots")) {
                        val id = bot.getString("id")
                        val grant = bot.optJSONObject("consent")
                        Text(bot.getString("name"),style = MaterialTheme.typography.titleMedium)
                        if (grant == null) {
                            if (bot.optBoolean("invite")) TextButton({ call.send("invite",JSONObject().put("bot",id)) }) { Text(stringResource(R.string.teams_room_invite)) }
                        } else {
                            fun choose(scope: String, allow: Boolean) = call.send("consent",JSONObject().put("bot",id)
                                .put("version",grant.getInt("version")).put("scope",scope).put("allow",allow))
                            val live = grant.optBoolean("listening")
                            Text(stringResource(when {
                                grant.optBoolean("raw") -> R.string.teams_room_original
                                live -> R.string.teams_room_live
                                else -> R.string.teams_room_waiting
                            })+" · "+grant.getInt("agreed")+"/"+grant.getInt("total"))
                            val mine = grant.optBoolean("mine")
                            TextButton({ choose("text",!mine) }) { Text(stringResource(if (mine) R.string.teams_room_revoke else R.string.teams_room_allow)) }
                            if (live && bot.optBoolean("rawAvailable")) {
                                val raw = grant.optBoolean("rawMine")
                                TextButton({ choose("raw",!raw) }) { Text(stringResource(if (raw) R.string.teams_room_no_raw else R.string.teams_room_raw)+" · "+grant.getInt("rawAgreed")+"/"+grant.getInt("total")) }
                            }
                            if (grant.optBoolean("canRemove")) TextButton({ call.send("remove",JSONObject().put("bot",id)) }) { Text(stringResource(R.string.teams_room_remove)) }
                            if (bot.optBoolean("speaking")) TextButton({ call.send("interrupt") }) { Text(stringResource(R.string.teams_speech_interrupt)) }
                        }
                    }
                }
            }
        },
        confirmButton = {
            if (call.phase == 0) TextButton({ call.join({ auth(true) }) {
                if (simulated != null) call.granted(true) else permission.launch(Manifest.permission.RECORD_AUDIO)
            } }) { Text(stringResource(R.string.teams_room_join)) }
            if (call.phase == R.string.teams_speech_take) TextButton({ call.send("take") }) { Text(stringResource(R.string.teams_speech_take)) }
            if (call.active) {
                val muted = call.phase == R.string.teams_speech_muted
                TextButton({ call.mute(!muted) }) { Text(stringResource(if (muted) R.string.teams_speech_unmute else R.string.teams_speech_mute)) }
            }
            if (call.phase == R.string.teams_speech_unconfirmed) TextButton({ call.stop() }) { Text(stringResource(R.string.common_retry)) }
        },
        dismissButton = { TextButton(dismiss,enabled = call.phase != R.string.teams_speech_stopping) {
            Text(stringResource(if (call.phase == 0 || call.phase == R.string.teams_speech_ended || call.phase == R.string.teams_speech_unconfirmed) R.string.common_close else R.string.teams_speech_hangup))
        } })
}
