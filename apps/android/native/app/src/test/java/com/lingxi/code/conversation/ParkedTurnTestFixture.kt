package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.TurnRecoverySnapshotDto
import com.lingxi.code.bindings.client.TurnRecoveryStateDto
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.emptyFlow

/** Records every resource id the ViewModel resolves, then returns the fallback. */
private fun recordingStrings(ids: MutableList<Int>) = ConversationStrings { id, fallback, args ->
    ids += id
    if (args.isEmpty()) {
        fallback
    } else {
        String.format(java.util.Locale.ROOT, fallback, *args)
    }
}

/** A ViewModel holding one inactive `WaitingForUser` checkpoint on `session-a`/turn 93. */
internal fun parkedViewModel(source: ParkedTurnSource, ids: MutableList<Int>): ChatViewModel {
    val vm = ChatViewModel(source, strings = recordingStrings(ids))
    vm.applyActivatedSession(
        ActivatedSession("session-a", emptyList(), SessionActivationKind.Started, com.lingxi.code.model.SessionMode.Code),
    )
    // Attach's snapshot arms the recovered token; ResumeTurn's repeat is what
    // marks the checkpoint inactive-and-parked.
    vm.reduceClientEvent(
        ClientEvent.TurnRecoveryState(recoverySnapshot(TurnRecoveryStateDto.WAITING_FOR_USER)),
    )
    vm.reduceClientEvent(
        ClientEvent.TurnRecoveryState(recoverySnapshot(TurnRecoveryStateDto.WAITING_FOR_USER)),
    )
    ids.clear()
    return vm
}

internal fun recoverySnapshot(state: TurnRecoveryStateDto) = TurnRecoverySnapshotDto(
    sessionId = "session-a",
    turnId = 93u,
    state = state,
    firstSequence = 0u,
    lastSequence = 1u,
    safeToResume = false,
    reason = null,
)

internal class ParkedTurnSource(
    private val discardError: Throwable? = null,
) : ConversationSource {
    val active = MutableStateFlow<ActivatedSession?>(null)
    val submitted = mutableListOf<String>()
    val discarded = mutableListOf<Long>()
    val sessionOperations = mutableListOf<String>()

    override val activeSessionState = active.asStateFlow()

    override fun submit(text: String): Flow<ReplyEvent> {
        submitted += text
        return emptyFlow()
    }

    override suspend fun discardDurableTurn(turnId: Long) {
        discarded += turnId
        discardError?.let { throw it }
    }

    override suspend fun resumeSession(uuid: String) {
        sessionOperations += "resume:$uuid"
    }

    override suspend fun newSession() {
        sessionOperations += "new"
    }
}
