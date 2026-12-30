package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.UiSurfaceDto
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

/**
 * Owned by one visible UI composition, never by the background recovery job.
 * A fresh ID prevents late disposal of an old Activity from detaching its
 * replacement. Both operations use the existing authoring admission checks.
 */
internal suspend fun observeMobileSurface(submit: suspend (ClientCommand) -> Unit) {
    currentCoroutineContext().ensureActive()
    val id = UUID.randomUUID().toString()
    try {
        // Settle attach before detach even if focus is lost mid-FFI.
        withContext(NonCancellable) { submit(ClientCommand.UiAttach(UiSurfaceDto.MOBILE, id)) }
        awaitCancellation()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        // The renderer is optional and must not prevent an engine reconnect.
    } finally {
        withContext(NonCancellable) {
            runCatching { submit(ClientCommand.UiDetach(id)) }
        }
    }
}
