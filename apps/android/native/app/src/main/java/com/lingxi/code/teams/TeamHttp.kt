package com.lingxi.code.teams

import com.lingxi.code.BuildConfig
import com.lingxi.code.account.AccountTokens
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Future
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** The one origin of every Teams HTTP command (`POST /v1/teams`, `/v1/teams/messages`). */
internal const val TEAMS_API_ROOT = BuildConfig.TEAMS_API_ORIGIN

/** Cancellation closes the socket, including while a blocking read is in flight.
 * A deadline and bounded executor also bound transports that ignore interruption. */
internal object TeamHttp {
    suspend fun idToken(auth: FirebaseAuth, user: FirebaseUser): String? {
        if (auth.currentUser !== user) throw TeamMessageFailure("INVALID_SESSION")
        val token = AccountTokens.token(auth, user)
        if (auth.currentUser !== user) throw TeamMessageFailure("INVALID_SESSION")
        return token
    }

    private val threads = ThreadFactory { action -> Thread(action, "teams-http").apply { isDaemon = true } }
    private val requests = ThreadPoolExecutor(4, 4, 0, TimeUnit.SECONDS, ArrayBlockingQueue(32), threads)
    // Change watches get their own executor, so they leave command slots free. A watch thread mostly
    // waits on the network, so every watch gets one at once: up to 32, about a full screen of live
    // data sources. A watch past that fails as unavailable and retries with backoff.
    private val watches = ThreadPoolExecutor(0, 32, 30, TimeUnit.SECONDS, SynchronousQueue(), threads)
    private val closing = ThreadPoolExecutor(4, 4, 0, TimeUnit.SECONDS, ArrayBlockingQueue(32), threads)
    private val deadlines = ScheduledThreadPoolExecutor(1, threads).apply { removeOnCancelPolicy = true }

    private fun fixedLength(body: JSONObject) = when (body.optString("action")) {
        "putUploadParts", "putPart" -> true
        else -> false
    }

    internal fun requestBody(body: JSONObject): ByteArray {
        val json = body.toString()
        // JSONStringer escapes '/' in Base64, including visualization parts.
        val bytes = (if (fixedLength(body)) json.replace("\\/", "/") else json).toByteArray(Charsets.UTF_8)
        if (body.optString("action") == "putPart" && bytes.size > 3 * 1024 * 1024)
            throw TeamMessageFailure("REQUEST_TOO_LARGE", 413)
        return bytes
    }

    /** [seconds] bounds the whole request; a part of a file gets longer than a command does. */
    suspend fun request(url: String, token: String, body: JSONObject?, seconds: Long = 20, waitForChanges: Boolean = false): JSONObject =
        dispatch(url, token, body, seconds, waitForChanges)

    fun requireProductionReports() {
        check(com.lingxi.code.safety.mayReport(BuildConfig.INTERNAL_FEATURES, BuildConfig.APPLICATION_ID,
            com.google.firebase.FirebaseApp.getInstance().options.projectId, TEAMS_API_ROOT))
    }

    suspend fun sendSafetyReport(token: String?, body: JSONObject): JSONObject {
        requireProductionReports()
        require((token == null) == body.optBoolean("anonymous"))
        return dispatch("https://lingxios.net/v1/safety/reports", token, body, 20, false)
    }

    private suspend fun dispatch(url: String, token: String?, body: JSONObject?, seconds: Long, waitForChanges: Boolean): JSONObject =
        suspendCancellableCoroutine { continuation ->
        val executor = if (waitForChanges) watches else requests
        val finished = AtomicBoolean(false)
        val connection = AtomicReference<HttpURLConnection?>()
        val job = AtomicReference<Future<*>?>()
        fun cancelTransport() {
            job.get()?.let { it.cancel(true); executor.remove(it as Runnable) }
            connection.get()?.let { socket ->
                // disconnect can wait for a platform socket lock; keep it off Main.
                try { closing.execute { socket.disconnect() } } catch (_: java.util.concurrent.RejectedExecutionException) { /* The request's finally and read deadline still close it. */ }
            }
        }
        val deadline = deadlines.schedule({
            if (finished.compareAndSet(false, true)) {
                continuation.resumeWithException(TeamMessageFailure("SERVICE_UNAVAILABLE"))
                cancelTransport()
            }
        }, seconds, TimeUnit.SECONDS)
        continuation.invokeOnCancellation { finished.set(true); deadline.cancel(false); cancelTransport() }
        try {
            val task = executor.submit {
                var socket: HttpURLConnection? = null
                try {
                    if (finished.get()) return@submit
                    socket = URL(url).openConnection() as HttpURLConnection
                    connection.set(socket)
                    if (finished.get()) return@submit
                    socket.connectTimeout = 20000; socket.readTimeout = (seconds * 1000).toInt(); socket.instanceFollowRedirects = false; socket.useCaches = false
                    if (token != null) socket.setRequestProperty("Authorization", "Bearer $token")
                    if (body != null) {
                        socket.requestMethod = "POST"; socket.doOutput = true; socket.setRequestProperty("Content-Type", "application/json")
                        val bytes = requestBody(body)
                        if (fixedLength(body)) socket.setFixedLengthStreamingMode(bytes.size)
                        socket.outputStream.use { it.write(bytes) }
                    }
                    val status = socket.responseCode
                    val success = status in 200..299
                    val stream = if (success) socket.inputStream else socket.errorStream
                    val bodyText = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: "{}"
                    if (!success) {
                        val error = runCatching { JSONObject(bodyText) }.getOrNull()
                        val code = error?.optJSONObject("error")?.optString("code")?.takeIf(String::isNotBlank)
                            ?: error?.optString("code")?.takeIf(String::isNotBlank)
                            ?: when (status) { 401 -> "UNAUTHENTICATED"; 403 -> "PERMISSION_DENIED"; else -> "SERVICE_UNAVAILABLE" }
                        val retryAfterMs = error?.optJSONObject("error")?.optLong("retryAfterMs")?.takeIf { it > 0 }
                        throw TeamMessageFailure(code, status, retryAfterMs)
                    }
                    val value = JSONObject(bodyText)
                    if (finished.compareAndSet(false, true)) continuation.resume(value)
                } catch (error: Exception) {
                    if (finished.compareAndSet(false, true)) continuation.resumeWithException(error)
                } finally { deadline.cancel(false); socket?.disconnect() }
            }
            job.set(task)
            if (finished.get()) cancelTransport()
        } catch (error: java.util.concurrent.RejectedExecutionException) {
            deadline.cancel(false)
            if (finished.compareAndSet(false, true)) continuation.resumeWithException(TeamMessageFailure("SERVICE_UNAVAILABLE"))
        }
    }
}
