package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.TaskStatusDto

/** Rebuilding the source invalidates live work and connection-scoped user requests. */
internal fun ChatState.blocksEngineReconnect(hasPendingPermission: Boolean): Boolean =
    requiresBackgroundExecution || durableRecoveryBlocked || sessionTransitioning || cancellationInFlight ||
        hasPendingPermission || pendingQuestions.isNotEmpty() ||
        backgroundTasks.values.any { it.status == TaskStatusDto.PENDING || it.status == TaskStatusDto.RUNNING } ||
        workflowRuns.values.any { it.status == TaskStatusDto.PENDING || it.status == TaskStatusDto.RUNNING } ||
        sessionAgents.any { it.status.lowercase() in setOf("running", "working", "pending", "queued", "initializing") }

/** The Plan switch affects only its own session, even while another owner is running. */
internal fun ChatState.canChangePlan(hasPendingPermission: Boolean): Boolean =
    sessionReady && !blocksEngineReconnect(hasPendingPermission)

/** Recovery may replace an unconfirmed session transition, never live engine work. */
internal fun ChatState.blocksWorkspaceReplacement(
    hasPendingPermission: Boolean,
    replacePendingTransition: Boolean,
): Boolean = copy(
    sessionTransitioning = sessionTransitioning && !replacePendingTransition,
).blocksEngineReconnect(hasPendingPermission)
