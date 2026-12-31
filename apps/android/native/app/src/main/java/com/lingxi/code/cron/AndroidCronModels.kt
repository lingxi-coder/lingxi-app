package com.lingxi.code.cron

import android.content.Context
import com.lingxi.code.R
import com.lingxi.code.bindings.runtime.CronTaskDto

const val GLOBAL_CRON_SCOPE_ID = "global"

/**
 * A validated Android execution scope. A Bot's project ID lets the headless
 * engine resolve its settings without passing a manifest or SAF grants.
 */
data class CronScope(
    val scopeId: String,
    val projectId: String?,
    val projectName: String,
    val workspacePath: String,
    val guestPath: String,
    val personalBotProjectId: String? = null,
) {
    companion object {
        fun global(context: Context): CronScope = CronScope(
            scopeId = GLOBAL_CRON_SCOPE_ID,
            projectId = null,
            projectName = com.lingxi.code.theme.LocaleWrapper.getString(context.applicationContext, R.string.common_none),
            workspacePath = com.lingxi.code.project.MobileUserStorage.directories(context).scheduledCwd,
            guestPath = com.lingxi.code.project.MobileUserStorage.directories(context).scheduledGuestCwd,
        )
    }
}

enum class CronSchedulingMode {
    Exact,
    FifteenMinuteFallback,
    Unsupported,
}

enum class CronRunStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    TimedOut,
    Cancelled,
    Skipped,
    Interrupted,
    OutcomeUnknown,
    ;

    val isTerminal: Boolean
        get() = this in setOf(Succeeded, Failed, TimedOut, Cancelled, Skipped, Interrupted, OutcomeUnknown)
}

data class CronRunRecord(
    val runId: String,
    val taskId: String,
    val scopeId: String,
    val projectId: String?,
    val projectName: String,
    val prompt: String,
    val scheduledAtMs: Long,
    val triggeredAtMs: Long,
    val startedAtMs: Long? = null,
    val finishedAtMs: Long? = null,
    val status: CronRunStatus = CronRunStatus.Queued,
    val attempt: Int = 0,
    val resultText: String? = null,
    val errorMessage: String? = null,
    val manual: Boolean = false,
    val sessionId: String? = null,
    val sessionTranscriptPath: String? = null,
    val sessionMode: String? = null,
    val sessionScopeKey: String? = null,
    val model: String? = null,
    val notificationPolicy: String = "none",
    val notificationDelivered: Boolean = false,
)

data class AndroidCronTask(
    val task: CronTaskDto,
    val scope: CronScope,
    val schedulingMode: CronSchedulingMode,
    val unsupportedReason: String? = null,
    val activeRun: CronRunRecord? = null,
    val lastRun: CronRunRecord? = null,
)

data class AndroidCronRepositoryState(
    val loading: Boolean = true,
    val tasks: List<AndroidCronTask> = emptyList(),
    val scopes: List<CronScope> = emptyList(),
    val activeScopeId: String = GLOBAL_CRON_SCOPE_ID,
    val history: List<CronRunRecord> = emptyList(),
    val generatedSessions: List<CronRunRecord> = emptyList(),
    val exactAlarmAllowed: Boolean = true,
    val schedulingMode: CronSchedulingMode = CronSchedulingMode.Exact,
    val nextScheduledAtMs: Long? = null,
    val activeWorkCount: Int = 0,
    val networkAvailable: Boolean = true,
    val workManagerStateCounts: Map<String, Int> = emptyMap(),
    val lastReconciledAtMs: Long? = null,
    val errorMessage: String? = null,
    val incompleteScopes: Set<String> = emptySet(),
)

internal data class ScopedCronTask(
    val scope: CronScope,
    val task: CronTaskDto,
)

internal data class ScopedCronOccurrence(
    val scope: CronScope,
    val task: CronTaskDto,
    val scheduledAtMs: Long,
)

internal data class CronTaskExecutionBatch(
    val firedJobs: List<com.lingxi.code.bindings.runtime.FiredCronJobDto>,
)

internal fun shouldNotifyCronRun(policy: String, status: CronRunStatus): Boolean =
    status.isTerminal && when (policy) {
        "all" -> true
        "failed" -> status in setOf(CronRunStatus.Failed, CronRunStatus.TimedOut, CronRunStatus.Interrupted, CronRunStatus.OutcomeUnknown)
        else -> false
    }
