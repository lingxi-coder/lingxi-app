package com.lingxi.code.push

import java.io.InputStream
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject

internal data class PushResponse(val status: Int, val code: String? = null) {
    val successful get() = status in 200..299

    companion object {
        fun from(status: Int, error: InputStream?): PushResponse {
            if (error == null) return PushResponse(status)
            val code = runCatching {
                error.bufferedReader().use { reader ->
                    val data = CharArray(8192)
                    var size = 0
                    while (size < data.size) {
                        val read = reader.read(data, size, data.size - size)
                        if (read <= 0) break
                        size += read
                    }
                    JSONObject(String(data, 0, size)).getJSONObject("error").getString("code")
                }
            }.getOrNull()
            return PushResponse(status, code)
        }
    }
}

/** Null means the account or installation revision changed. Never retry on behalf of a new owner. */
internal suspend fun bindPushInstallation(
    initialized: Boolean,
    current: () -> Boolean,
    token: suspend (force: Boolean) -> String,
    markBound: () -> Boolean,
    send: suspend (initialize: Boolean, bearer: String) -> PushResponse,
): PushResponse? {
    currentCoroutineContext().ensureActive()
    if (!current()) return null
    var bearer = token(false)
    var refreshed = false
    var initialize = !initialized
    var recovered = false
    var marked = false
    while (true) {
        currentCoroutineContext().ensureActive()
        if (!current()) return null
        if (!initialize && !marked) {
            // A PUT whose response is lost may still bind this device. Persist before sending it.
            if (!markBound()) return null
            marked = true
        }
        val result = send(initialize, bearer)
        currentCoroutineContext().ensureActive()
        if (!current()) return null
        when {
            result.successful && initialize -> initialize = false
            result.status == 401 && result.code == "INVALID_SESSION" && !refreshed -> {
                refreshed = true
                bearer = token(true)
            }
            !initialize && result.status == 409 && result.code == "INSTALLATION_NOT_INITIALIZED" && !recovered -> {
                recovered = true
                initialize = true
            }
            else -> return result
        }
    }
}
