package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** Read the owning conversation's actual workflow after a successful tool.
 * Never re-enter the native submit loop from its event callback or infer
 * parent state from a child tool's name. */
internal class PlanControlsRefresh(
    private val scope: CoroutineScope,
    private val currentOwner: () -> String?,
    private val submit: suspend (ClientCommand) -> Unit,
) {
    fun onEvent(event: ClientEvent) {
        if (event !is ClientEvent.ToolUseResult || event.isError ||
            (event.tool != "EnterPlanMode" && event.tool != "ExitPlanMode")) return
        val owner = currentOwner() ?: return
        scope.launch {
            if (currentOwner() != owner) return@launch
            try {
                submit(ClientCommand.GetConversationControls)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // A retiring source may reject queries. Keep its last confirmed snapshot.
            }
        }
    }
}
