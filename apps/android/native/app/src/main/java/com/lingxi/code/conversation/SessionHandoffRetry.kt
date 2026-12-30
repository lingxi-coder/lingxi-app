package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.SessionModeDto
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** A failed summary may retain its exact capture for five minutes on this connection.
 * Never start a fresh capture on retry, including when the retained one was evicted. */
internal suspend fun prepareSessionHandoffWithRetry(
    requestId: String,
    target: SessionModeDto,
    events: Flow<ClientEvent>,
    submit: suspend (ClientCommand) -> Unit,
    isCurrent: suspend () -> Boolean,
    offerRetry: suspend (String) -> Boolean,
    timeoutMessage: String,
): ClientEvent.SessionHandoffPrepared? {
    var command: ClientCommand = ClientCommand.PrepareSessionHandoff(requestId, target)
    var mustCancel = false
    try {
        while (isCurrent()) {
            val event = coroutineScope {
                val response = async(start = CoroutineStart.UNDISPATCHED) {
                    withTimeoutOrNull(120_000L) {
                        events.first {
                            (it is ClientEvent.SessionHandoffPrepared && it.requestId == requestId) ||
                                (it is ClientEvent.SessionHandoffFailed && it.requestId == requestId)
                        }
                    }
                }
                mustCancel = true
                submit(command)
                response.await()
            }
            when (event) {
                is ClientEvent.SessionHandoffPrepared -> {
                    mustCancel = false
                    return event
                }
                is ClientEvent.SessionHandoffFailed -> {
                    if (!isCurrent() || withTimeoutOrNull(300_000L) { offerRetry(event.message) } != true) return null
                    command = ClientCommand.RetrySessionHandoff(requestId)
                }
                else -> error(timeoutMessage)
            }
        }
        return null
    } finally {
        if (mustCancel) withContext(NonCancellable) {
            runCatching { submit(ClientCommand.CancelSessionHandoff(requestId)) }
        }
    }
}
