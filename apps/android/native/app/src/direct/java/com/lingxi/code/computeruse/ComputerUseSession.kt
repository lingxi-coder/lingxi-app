package com.lingxi.code.computeruse

import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

// Each service instance creates a fresh token for each START. Android may reuse
// a numeric startId on a different instance, so compare tokens by identity.
internal class ComputerUseServiceStart(val epoch: Long, startId: Int) {
    // Extras alone would make PendingIntent reuse the previous notification's stop action.
    val stopIdentifier = "$epoch/$startId/${UUID.randomUUID()}"
}

private class ComputerUseApprovalWaiter(val epoch: Long, val approval: ComputerUseApproval) {
    val decision = CompletableDeferred<Boolean>()
}

/** The monitor protects ownership transitions only. Never wait for Android or the user under it. */
internal class ComputerUseSession(private val hasGrants: () -> Boolean) {
    // A delayed START intent can outlive the process that issued it.
    val epoch = AtomicLong(UUID.randomUUID().mostSignificantBits ushr 2)
    val state = MutableStateFlow(ComputerUseUiState())
    val approval = MutableStateFlow<ComputerUseApproval?>(null)
    val operationMutex = Mutex()
    private var owner: ComputerUseServiceStart? = null
    private var waiter: ComputerUseApprovalWaiter? = null

    @Synchronized
    fun beginStart(): Long {
        check(state.value.sessionState == ComputerUseSessionState.Inactive) { "已有控制会话，请先停止" }
        val next = epoch.incrementAndGet()
        state.value = ComputerUseUiState(
            serviceEnabled = state.value.serviceEnabled,
            sessionState = ComputerUseSessionState.Starting,
        )
        return next
    }

    @Synchronized
    fun claim(start: ComputerUseServiceStart): Boolean {
        if (start.epoch != epoch.get() || owner != null || !hasGrants() ||
            state.value.sessionState != ComputerUseSessionState.Starting
        ) return false
        owner = start
        return true
    }

    @Synchronized
    fun owns(start: ComputerUseServiceStart): Boolean = start === owner && start.epoch == epoch.get()

    @Synchronized
    fun activate(start: ComputerUseServiceStart): Boolean {
        if (!owns(start) || state.value.sessionState != ComputerUseSessionState.Starting) return false
        state.update { it.copy(sessionState = ComputerUseSessionState.Active, lastError = null) }
        return true
    }

    fun beginStop(expected: Long, message: String?, start: ComputerUseServiceStart? = null): Boolean {
        val previous = synchronized(this) {
            if (epoch.get() != expected || (start != null && !owns(start)) ||
                state.value.sessionState == ComputerUseSessionState.Inactive ||
                state.value.sessionState == ComputerUseSessionState.Stopping
            ) return false
            epoch.incrementAndGet()
            owner = null
            val pending = waiter
            waiter = null
            state.update { it.copy(sessionState = ComputerUseSessionState.Stopping, lastError = message) }
            approval.value = null
            pending
        }
        previous?.decision?.complete(false)
        return true
    }

    @Synchronized
    fun finishStop(serviceEnabled: Boolean) {
        check(state.value.sessionState == ComputerUseSessionState.Stopping)
        state.value = ComputerUseUiState(serviceEnabled = serviceEnabled, lastError = state.value.lastError)
    }

    @Synchronized
    fun requireActiveState(expected: Long) {
        if (expected != epoch.get() || owner == null ||
            !ComputerUseSecurity.hasActiveAuthorization(state.value.sessionState, hasGrants())
        ) throw AndroidComputerUseFfiException.SessionInactive()
    }

    suspend fun awaitApproval(
        expected: Long,
        approval: ComputerUseApproval,
        timeoutMs: Long,
        notifyUser: () -> Unit,
    ): Boolean {
        val request = ComputerUseApprovalWaiter(expected, approval)
        register(request)
        return try {
            if (!request.decision.isCompleted) notifyUser()
            val allowed = withTimeoutOrNull(timeoutMs) { request.decision.await() } ?: false
            allowed && synchronized(this) { waiter === request && expected == epoch.get() }
        } finally {
            clear(request)
        }
    }

    @Synchronized
    private fun register(request: ComputerUseApprovalWaiter) {
        requireActiveState(request.epoch)
        if (waiter != null || state.value.sessionState != ComputerUseSessionState.Active) {
            throw AndroidComputerUseFfiException.SessionInactive()
        }
        waiter = request
        state.update { it.copy(sessionState = ComputerUseSessionState.AwaitingApproval) }
        if (waiter === request) approval.value = request.approval
    }

    fun resolve(id: String, allowed: Boolean, nowMs: Long) {
        val current = synchronized(this) {
            waiter?.takeIf { it.epoch == epoch.get() && it.approval.id == id } ?: return
        }
        current.decision.complete(allowed && nowMs < current.approval.expiresAtMs)
    }

    @Synchronized
    private fun clear(request: ComputerUseApprovalWaiter) {
        if (request !== waiter || request.epoch != epoch.get()) return
        waiter = null
        approval.value = null
        state.update {
            if (it.sessionState == ComputerUseSessionState.AwaitingApproval && epoch.get() == request.epoch) {
                it.copy(sessionState = ComputerUseSessionState.Active)
            } else it
        }
    }

    suspend fun <T> withActiveOperation(
        dispatcher: CoroutineDispatcher?,
        checkActive: suspend (Long) -> Unit,
        block: suspend (Long) -> T,
    ): T {
        // Bind before the first possible dispatch or lock suspension.
        val expected = epoch.get()
        requireActiveState(expected)
        suspend fun runLocked(): T = operationMutex.withLock {
            checkActive(expected)
            val result = block(expected)
            checkActive(expected)
            result
        }
        if (dispatcher == null) return runLocked()
        val result = withContext(dispatcher) { runLocked() }
        requireActiveState(expected)
        return result
    }
}
