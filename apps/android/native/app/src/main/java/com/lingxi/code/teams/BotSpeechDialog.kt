package com.lingxi.code.teams

import android.Manifest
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
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.lingxiOutlinedColors
import java.io.ByteArrayOutputStream

@Composable
internal fun BotSpeechButton(name: String, enabled: Boolean, room: Int, port: BotVoicePort?, insert: (String) -> Unit) {
    var shown by remember { mutableStateOf(false) }
    if (!shown) IconButton(onClick = { shown = true }, enabled = enabled, modifier = Modifier.size(40.dp)) {
        LXIcon(LXIconName.AudioWave, contentDescription = stringResource(R.string.teams_speech_title), size = 20.dp)
    }
    if (shown) SpeechPanel(name, enabled, room, port, { shown = false }, insert)
}

@Composable
private fun SpeechPanel(name: String, enabled: Boolean, room: Int, port: BotVoicePort?, dismiss: () -> Unit, insert: (String) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val latest by rememberUpdatedState(port)
    val session = remember { SpeechSession(scope, context.applicationContext) { latest } }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var consent by remember { mutableIntStateOf(0) }
    var confirmStop by remember(session.turn) { mutableStateOf(false) }
    var recording by remember { mutableStateOf(false) }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(), session::permission)
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null && uri.scheme == "content") session.select {
            checkNotNull(context.contentResolver.openInputStream(uri)).use { stream ->
                val out = ByteArrayOutputStream()
                val chunk = ByteArray(65536)
                while (true) {
                    val count = stream.read(chunk)
                    if (count == -1) break
                    check(count > 0 && out.size() + count <= BotWave.MAX)
                    out.write(chunk, 0, count)
                }
                out.toByteArray()
            }
        }
    }
    DisposableEffect(session, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP && (session.phase != 0 || session.busy || session.wave != null || recording)) session.disconnect()
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); session.close() }
    }
    LaunchedEffect(session) { session.probe() }
    LaunchedEffect(port?.revision, session.turn, enabled) {
        if (session.active && port?.current?.invoke() != true) session.disconnect()
        else if (!enabled && session.phase == 0) dismiss()
        else session.turn?.let { session.refresh(it) }
    }
    fun leave() {
        if (session.phase == 0 || session.phase == R.string.teams_speech_ended) dismiss() else session.close()
    }
    if (session.minimizing) {
        TextButton(onClick = { session.minimizing = false }, contentPadding = PaddingValues(3.dp)) {
            Text(stringResource(if (session.active) R.string.teams_speech_muted else session.phase))
        }
        IconButton(onClick = ::leave) { LXIcon(LXIconName.X, contentDescription = stringResource(R.string.teams_speech_hangup)) }
        return
    }
    Dialog(onDismissRequest = ::leave) {
        Surface(shape = MaterialTheme.shapes.extraLarge, tonalElevation = 6.dp) {
            Column(Modifier.imePadding().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(9.dp)) {
                Text(name, style = MaterialTheme.typography.titleMedium)
                if (session.issue != 0) Text(stringResource(session.issue), color = MaterialTheme.colorScheme.error)
                if (session.phase == 0) {
                    val file = session.wave
                    if (file == null && !recording && port != null) {
                        if (session.unavailable) Text(stringResource(R.string.teams_speech_raw_unavailable))
                        session.offer?.let { info ->
                            Text(stringResource(R.string.teams_speech_raw) + " · " + info.model)
                            info.from?.let { Text(it) }
                            Button(onClick = { consent = R.string.teams_speech_raw_hint }, enabled = enabled && !session.busy && !port.busy) {
                                Text(stringResource(if (info.from == null) R.string.teams_speech_raw_go else R.string.teams_speech_take))
                            }
                        }
                        Text(stringResource(R.string.teams_speech_call_hint))
                        Button(onClick = { consent = R.string.teams_speech_allow_call }, enabled = !session.busy && !port.busy) {
                            Text(stringResource(R.string.teams_speech_connect))
                        }
                    }
                    Text(stringResource(R.string.teams_speech_local), style = MaterialTheme.typography.titleSmall)
                    Text(stringResource(R.string.teams_speech_hint))
                    if (file == null) {
                        Text(stringResource(R.string.teams_speech_limits))
                        if (!recording) OutlinedButton(onClick = { picker.launch("audio/*") }, enabled = !session.busy) {
                            Text(stringResource(R.string.teams_speech_pick))
                        }
                        TeamVoiceMessageButton(enabled = !session.busy, onBusy = { recording = it }) { chosen -> session.select { chosen.bytes } }
                    } else {
                        Text("${file.durationMs / 60000}m ${file.durationMs / 1000 % 60}s · ${session.done} / ${file.count}")
                        if (session.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                        if (session.done == file.count) {
                            OutlinedTextField(session.draft, { session.draft = it },
                                colors = lingxiOutlinedColors(), label = { Text(stringResource(R.string.teams_speech_review)) })
                            val text = session.draft.trim()
                            if (text.toByteArray().size > room) Text(stringResource(R.string.teams_speech_selection))
                            Button(onClick = { insert(text); dismiss() }, enabled = enabled && text.isNotEmpty() && text.toByteArray().size <= room) {
                                Text(stringResource(R.string.teams_speech_draft))
                            }
                        } else if (!session.busy && session.pass < 3) {
                            Button(onClick = { if (session.pass == 0) consent = R.string.teams_speech_allow_file else session.transcribe() }) {
                                Text(stringResource(if (session.pass == 0) R.string.teams_speech_start else R.string.teams_speech_retry))
                            }
                        }
                        TextButton(onClick = session::wipe) { Text(stringResource(if (session.busy) R.string.common_cancel else R.string.teams_speech_clear)) }
                    }
                } else {
                    Text(stringResource(if (session.muted && session.phase == R.string.teams_speech_listening) R.string.teams_speech_muted else session.phase))
                    if (session.taskState != 0) Text(stringResource(session.taskState))
                    if (session.active) {
                        if (session.direct) {
                            Text(stringResource(R.string.teams_speech_raw) + " · " + session.offer?.model.orEmpty())
                            if (session.phase == R.string.teams_speech_connecting && session.offer?.from != null)
                                Text(stringResource(R.string.teams_speech_pending_move))
                            session.move?.let { request ->
                                Text(stringResource(R.string.teams_speech_move_hint) + " · " + request.device)
                                Button(onClick = { session.close(request) }) { Text(stringResource(R.string.teams_speech_move)) }
                            }
                        }
                        Row {
                            TextButton(onClick = { session.mute(!session.muted) }, enabled = session.phase != R.string.teams_speech_connecting) {
                                Text(stringResource(if (session.muted) R.string.teams_speech_unmute else R.string.teams_speech_mute))
                            }
                            Button(onClick = ::leave) { Text(stringResource(R.string.teams_speech_hangup)) }
                        }
                        if (session.phase == R.string.teams_speech_review) {
                            OutlinedTextField(session.draft, { session.draft = it },
                                colors = lingxiOutlinedColors(), label = { Text(stringResource(R.string.teams_speech_review)) })
                            Button(onClick = session::confirm, enabled = session.taskState == 0 && validCallText(session.draft)) { Text(stringResource(R.string.teams_speech_confirm)) }
                            TextButton(onClick = session::discard) { Text(stringResource(R.string.teams_speech_discard)) }
                        }
                        if (session.phase == R.string.teams_speech_capturing) Button(onClick = { session.finish() }) { Text(stringResource(R.string.teams_speech_finish)) }
                        if (session.phase == R.string.teams_speech_speaking || session.taskState == R.string.teams_speech_rendering) {
                            Text(stringResource(if (session.duplex && !session.muted) R.string.teams_speech_duplex else R.string.teams_speech_half))
                            Button(onClick = { session.interrupt() }) { Text(stringResource(R.string.teams_speech_interrupt)) }
                        }
                        if (session.taskState == R.string.teams_speech_approval ||
                            session.direct && session.phase != R.string.teams_speech_connecting) TextButton(onClick = {
                            session.mute(true); session.interrupt(); session.minimizing = true
                        }) { Text(stringResource(R.string.teams_speech_approval_open)) }
                        if (session.taskState in listOf(R.string.teams_speech_thinking, R.string.teams_speech_approval)) {
                            TextButton(onClick = { if (confirmStop) session.stopTask() else confirmStop = true }) {
                                Text(stringResource(if (confirmStop) R.string.teams_speech_confirm_stop else R.string.teams_speech_stop_task))
                            }
                        }
                        if (session.reply.isNotBlank()) Text(session.reply)
                        if (!session.direct) Text(stringResource(R.string.teams_speech_call_hint))
                    }
                }
                if (!session.active) TextButton(onClick = ::leave, enabled = session.phase != R.string.teams_speech_stopping) {
                    Text(stringResource(if (session.phase == R.string.teams_speech_unconfirmed) R.string.teams_speech_hangup else R.string.common_close))
                }
            }
        }
    }
    if (consent != 0) AlertDialog(onDismissRequest = { consent = 0 }, title = { Text(name) },
        text = { Text(stringResource(consent) + if (consent == R.string.teams_speech_raw_hint) "\n" + session.offer?.model.orEmpty() else "") },
        dismissButton = { TextButton(onClick = { consent = 0 }) { Text(stringResource(R.string.common_cancel)) } },
        confirmButton = {
            Button(onClick = {
                if (consent == R.string.teams_speech_raw_hint) {
                    session.beginLive { permission.launch(Manifest.permission.RECORD_AUDIO) }
                } else if (consent == R.string.teams_speech_allow_call) {
                    session.begin()
                    if (session.active) permission.launch(Manifest.permission.RECORD_AUDIO)
                } else session.transcribe()
                consent = 0
            }) { Text(stringResource(if (consent == R.string.teams_speech_raw_hint) R.string.teams_speech_raw_go else if (consent == R.string.teams_speech_allow_call) R.string.teams_speech_connect else R.string.teams_speech_start)) }
        })
}
