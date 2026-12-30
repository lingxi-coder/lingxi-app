package com.lingxi.code.conversation

import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalContext
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import com.lingxi.code.teams.TeamHttp
import com.lingxi.code.voice.audio.VoiceSpeechPlayer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

internal fun Message.hasResponseActions() =
    role == Role.Ai && !isNotice && loopWakeupStreak == null && text.isNotBlank() &&
        (blocks.isEmpty() || blocks.any { it is MessageContent.Text && it.text.isNotBlank() })

internal enum class ResponseRating(val wire: String) { Good("good"), Bad("bad") }

/** An opaque, per-reply identifier is minted only on the first vote. A cleared
 * vote retains its revision so out-of-order delivery cannot restore a stale vote. */
internal data class ResponseReaction(val responseId: UUID, val revision: Int, val rating: ResponseRating?) {
    fun payload(): JSONObject = JSONObject()
        .put("response_id", responseId.toString())
        .put("revision", revision)
        .put("rating", rating?.wire ?: "none")
        .put("platform", "android")
}

internal val LocalResponseActions = staticCompositionLocalOf<ResponseActions?> { null }

/** Owned by the conversation rather than the recycled rows. The local message key
 * never reaches the sender. */
internal class ResponseActions(
    private val readAloud: (String) -> Job,
    private val submit: (ResponseReaction) -> Unit,
) {
    private val reactions = mutableStateMapOf<String, ResponseReaction>()
    private var playback by mutableStateOf<Pair<String, Job>?>(null)

    fun rating(id: String) = reactions[id]?.rating

    fun select(id: String, choice: ResponseRating) {
        val previous = reactions[id]
        val current = previous?.takeIf { it.revision < Int.MAX_VALUE }
        val next = ResponseReaction(
            responseId = current?.responseId ?: UUID.randomUUID(),
            revision = (current?.revision ?: 0) + 1,
            rating = choice.takeUnless { it == previous?.rating },
        )
        reactions[id] = next
        submit(next)
    }

    fun isReading(id: String) = playback?.first == id

    fun toggleReading(id: String, text: String) {
        val stop = isReading(id)
        stopReading()
        if (stop) return
        val job = readAloud(text)
        playback = id to job
        job.invokeOnCompletion { if (playback?.second === job) playback = null }
    }

    fun stopReading() {
        playback?.second?.cancel()
        playback = null
    }
}

@Composable
internal fun rememberResponseActions(sessionId: String, onReadAloud: ((String) -> Job)? = null): ResponseActions {
    val scope = rememberCoroutineScope()
    val auth = remember { runCatching { FirebaseAuth.getInstance() }.getOrNull() }
    var owner by remember(auth) { mutableStateOf(auth?.currentUser) }
    DisposableEffect(auth) {
        val listener = FirebaseAuth.AuthStateListener { owner = it.currentUser }
        auth?.addAuthStateListener(listener)
        onDispose { auth?.removeAuthStateListener(listener) }
    }

    // Remote and read-only views have no engine-bound speech player. Give them
    // their own lazy audio owner, never the currently visible engine's identity.
    val context = LocalContext.current.applicationContext
    val read by rememberUpdatedState(onReadAloud)
    val user = owner
    val player = remember(sessionId, user) { lazy { VoiceSpeechPlayer(context) } }
    val actions = remember(sessionId, user) {
        ResponseActions(readAloud = { text ->
            read?.invoke(text) ?: player.value.speakAsync(text, foregroundUserInitiated = true, onError = {
                Toast.makeText(context, R.string.chat_response_read_failed, Toast.LENGTH_SHORT).show()
            })
        }) { reaction ->
            if (auth != null && user != null && !user.isAnonymous && auth.currentUser === user) {
                scope.launch {
                    try {
                        TeamHttp.requireProductionReports()
                        val token = TeamHttp.idToken(auth, user)?.takeIf { it.isNotBlank() } ?: return@launch
                        if (auth.currentUser !== user) return@launch
                        TeamHttp.request("https://lingxios.net/v1/telemetry/reaction", token, reaction.payload(), 5)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        // Offline, non-production and rejected submissions leave the local choice intact.
                    }
                }
            }
        }
    }
    DisposableEffect(actions) {
        onDispose {
            actions.stopReading()
            if (player.isInitialized()) player.value.dispose()
        }
    }
    return actions
}
