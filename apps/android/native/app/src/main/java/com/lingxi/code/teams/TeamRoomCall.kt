package com.lingxi.code.teams

import android.Manifest
import android.content.Context
import io.livekit.android.LiveKit
import io.livekit.android.RoomOptions
import io.livekit.android.room.participant.AudioPresets
import io.livekit.android.room.participant.AudioTrackPublishDefaults
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.util.flow
import io.livekit.android.room.Room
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.lingxi.code.theme.LingXiTheme
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.lingxi.code.R
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Call
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import okhttp3.*
import okio.ByteString
import org.json.JSONObject
import java.net.URI

private val roomClient by lazy {
    OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).build()
}

private fun JSONObject.rows(key: String): List<JSONObject> {
    val list = optJSONArray(key) ?: return emptyList()
    return List(list.length()) { list.getJSONObject(it) }
}

internal class TeamRoomCall(
    private val context: Context,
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
    private var media: Room? = null
    private var connection: Job? = null
    private var enabled = false
    private var confirmedSid: String? = null
    private var inputAuthorized = false
    private var inputReady = false
    private var releasing = false
    private var input: Job? = null
    private var deadline: Job? = null
    private var heart: Job? = null
    private var ack = 0L
    private var stopping = false
    private var asked = false
    private var activated = false
    private var muted = false
    private val events = Channel<Pair<WebSocket,Any>>(36)

    init {
        scope.launch {
            for ((ws,event) in events) {
                if (socket !== ws) continue
                try {
                    when (event) {
                        is String -> receive(JSONObject(event))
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
                    val grant = e.getJSONObject("livekit")
                    val address = grant.getString("url")
                    val url = URI(address)
                    check(url.scheme == "wss" && url.host != null && url.userInfo == null && url.fragment == null && url.query == null)
                    check(url.rawPath.isNullOrEmpty() || url.rawPath == "/")
                    val token = grant.getString("token")
                    check(token.isNotBlank())
                    val host = LiveKit.create(
                        context,
                        options = RoomOptions(
                            audioTrackPublishDefaults = AudioTrackPublishDefaults(audioBitrate = AudioPresets.SPEECH.maxBitrate),
                        ),
                    )
                    media = host
                    // Room events are gated on connection. Observe the SDK's
                    // local state directly, including the grant already in force.
                    scope.launch {
                        host.localParticipant::permissions.flow.collect { requestInputIfReady(host) }
                    }
                    scope.launch {
                        host.events.collect { event ->
                            if (!stopping) when (event) {
                                is RoomEvent.Disconnected -> stop(true)
                                is RoomEvent.Reconnecting -> phase = R.string.teams_speech_connecting
                                // SDK signaling and microphone publication can finish
                                // before ICE. Either event can make this seat ready.
                                is RoomEvent.Connected, is RoomEvent.Reconnected -> {
                                    if (confirmedSid != null && host.localParticipant.sid.value != confirmedSid) stop(true)
                                    else if (enabled && permission == null && !hasMediaGrant(host)) stop(true)
                                    else if (enabled && inputReady && host.state == Room.State.CONNECTED) {
                                        deadline?.cancel()
                                        phase = if (muted) R.string.teams_speech_muted else R.string.teams_speech_listening
                                    }
                                }
                                else -> Unit
                            }
                        }
                    }
                    connection = scope.launch {
                        try {
                            host.connect(address,token)
                            if (!stopping) {
                                val sid = host.localParticipant.sid.value
                                check(sid.isNotBlank())
                                confirmedSid = sid
                                send("joined",JSONObject().put("sid",sid))
                            }
                        } catch (_: Exception) { if (!stopping) stop(true) }
                    }
                }
                "enabled" -> {
                    check(activated && !enabled && confirmedSid != null && media?.localParticipant?.sid?.value == confirmedSid)
                    enabled = true
                    requestInputIfReady(checkNotNull(media))
                }
                else -> Unit
            }
        }
    }

    private fun hasMediaGrant(host: Room): Boolean {
        val grant = host.localParticipant.permissions ?: return false
        return grant.canPublish && grant.canSubscribe && !grant.canPublishData &&
            grant.canPublishSources.singleOrNull() == io.livekit.android.room.track.Track.Source.MICROPHONE
    }

    // Either the control grant or the SDK permission update can arrive first.
    private fun requestInputIfReady(host: Room) {
        if (stopping || !enabled || media !== host) return
        if (host.localParticipant.sid.value != confirmedSid) return stop(true)
        if (!hasMediaGrant(host)) {
            if (permission == null) stop(true)
            return
        }
        val request = permission ?: return
        permission = null
        request()
    }

    fun granted(ok: Boolean) {
        if (stopping || !enabled || input != null) return
        val host = media ?: return stop(true)
        if (!ok || permission != null || !hasMediaGrant(host) || host.localParticipant.sid.value != confirmedSid) return stop(true)
        inputAuthorized = true
        mute(muted)
    }

    fun mute(value: Boolean) {
        if (stopping || !enabled || !inputAuthorized) return
        val host = media ?: return
        inputReady = false
        muted = value
        if (value) send("mute",JSONObject().put("muted",true))
        val previous = input
        input = scope.launch {
            previous?.join()
            if (stopping || muted != value) return@launch
            try {
                check(hasMediaGrant(host) && host.localParticipant.sid.value == confirmedSid)
                if (!value || host.localParticipant.isMicrophoneEnabled) {
                    check(host.localParticipant.setMicrophoneEnabled(!value))
                }
                if (stopping || muted != value) return@launch
                check(hasMediaGrant(host) && host.localParticipant.sid.value == confirmedSid)
                if (!value) send("mute",JSONObject().put("muted",false))
                inputReady = true
                if (host.state != Room.State.CONNECTED) return@launch
                deadline?.cancel()
                phase = if (value) R.string.teams_speech_muted else R.string.teams_speech_listening
            } catch (_: Exception) { if (!stopping) stop(true) }
        }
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
        if (localClosed) return receipt()
        if (releasing) return
        releasing = true
        connection?.cancel()
        input?.cancel()
        scope.launch {
            connection?.join()
            input?.join()
            try {
                media?.let { host ->
                    host.disconnect()
                    check(host.state == Room.State.DISCONNECTED)
                    host.release()
                }
                media = null
                localClosed = true
                receipt()
            } catch (_: Exception) { phase = R.string.teams_speech_unconfirmed }
            finally { releasing = false }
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
    auth: suspend (Boolean) -> JSONObject,
) {
    var available by remember { mutableStateOf(false) }
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        // One recovery for a transient transport failure during discovery.
        // Never replay admission, retry a denial or continue after disposal.
        suspend fun discover() = auth(false).optBoolean("rooms")
        available = try {
            try {
                discover()
            } catch (_: java.io.IOException) {
                delay(1000)
                discover()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }
    }
    if (!available) return
    val title = stringResource(R.string.teams_room_title)
    IconButton(
        onClick = { shown = true },
        enabled = enabled,
        modifier = Modifier.size(40.dp).semantics { contentDescription = title },
        colors = IconButtonDefaults.iconButtonColors(contentColor = LingXiTheme.palette.text2),
    ) {
        Icon(Icons.Outlined.Call, contentDescription = null, modifier = Modifier.size(20.dp))
    }
    if (!shown) return
    val context = LocalContext.current
    val call = remember { TeamRoomCall(context.applicationContext) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(),call::granted)
    DisposableEffect(call,lifecycle) {
        val observer = LifecycleEventObserver { _,event -> if (event == Lifecycle.Event.ON_STOP) call.stop() }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); call.dispose() }
    }
    val canClose = call.phase == 0 || call.phase == R.string.teams_speech_ended ||
        (call.phase == R.string.teams_speech_unconfirmed && call.localClosed)
    val dismiss = {
        if (canClose) shown = false else call.stop()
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
                            fun choose(scope: String, allow: Boolean) {
                                if (allow && !com.lingxi.code.safety.SharingConsent.admit(
                                        target = com.lingxi.code.safety.SharingTarget.bot("room", id, listOf(scope)),
                                    )) return
                                call.send("consent", JSONObject().put("bot", id)
                                    .put("version", grant.getInt("version")).put("scope", scope).put("allow", allow))
                            }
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
                permission.launch(Manifest.permission.RECORD_AUDIO)
            } }) { Text(stringResource(R.string.teams_room_join)) }
            if (call.phase == R.string.teams_speech_take) TextButton({ call.send("take") }) { Text(stringResource(R.string.teams_speech_take)) }
            if (call.active) {
                val muted = call.phase == R.string.teams_speech_muted
                TextButton({ call.mute(!muted) }) { Text(stringResource(if (muted) R.string.teams_speech_unmute else R.string.teams_speech_mute)) }
            }
            if (call.phase == R.string.teams_speech_unconfirmed) TextButton({ call.stop() }) { Text(stringResource(R.string.common_retry)) }
        },
        dismissButton = { TextButton(dismiss,enabled = call.phase != R.string.teams_speech_stopping) {
            Text(stringResource(if (canClose) R.string.common_close else R.string.teams_speech_hangup))
        } })
}
