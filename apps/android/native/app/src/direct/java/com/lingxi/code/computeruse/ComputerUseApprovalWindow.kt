package com.lingxi.code.computeruse

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeoutOrNull

/** A quiet period must start after foreground restoration, even if no event follows. */
internal suspend fun ComputerUseChanges.awaitApprovalWindowIdle(verifyTarget: () -> Unit): Boolean =
    withTimeoutOrNull(2_000L) {
        var before: Long
        do {
            before = version
            awaitAfter(before, 400L)
            currentCoroutineContext().ensureActive()
            verifyTarget()
        } while (version != before)
        true
    } ?: false
