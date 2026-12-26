package com.lingxi.code.cron

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * Recomputes the one global earliest exact alarm across global and Project
 * scopes. Every entry point also ensures the 15-minute recovery watchdog.
 */
internal class CronCoordinator(
    context: Context,
    private val repository: AndroidCronRepository = AndroidCronRepository.get(context),
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val appContext = context.applicationContext

    suspend fun reconcile(reason: String, dueFailures: Set<String> = emptySet()): Boolean =
        withContext(Dispatchers.IO) {
            scheduling.withLock {
                CronWorkScheduler.ensureWatchdog(appContext)
                try {
                    CronWorkScheduler.submitQueued(appContext, repository.historyStore)
                    val time = now()
                    val snapshot = repository.refreshNow(lastReconciledAtMs = time)
                    snapshot.errorMessage?.let { error(it) }
                    val incomplete = snapshot.incompleteScopes.isNotEmpty() || dueFailures.isNotEmpty()
                    val next = snapshot.tasks.asSequence()
                        .filter { it.activeRun == null && it.task.isActive() && it.task.mobileSupported }
                        .filterNot { it.scope.scopeId in dueFailures }
                        .mapNotNull { it.task.nextFireMs?.toLong() }.minOrNull()
                    val prefs = appContext.getSharedPreferences("cron-alarm", Context.MODE_PRIVATE)
                    val retained = cronNextAlarm(next, prefs.getLong("next", 0L), incomplete, time)
                    if (!CronAlarmScheduler.canScheduleExact(appContext) || (!incomplete && retained == null)) {
                        CronAlarmScheduler.cancel(appContext)
                        prefs.edit().remove("next").commit()
                    } else if (retained != null) {
                        CronAlarmScheduler.arm(appContext, retained)
                        prefs.edit().putLong("next", retained).commit()
                    }
                    if (incomplete && reason != "recheck") CronWorkScheduler.enqueueRecheck(appContext)
                    Log.i(TAG, "cron reconciled: reason=$reason next=$retained incomplete=$incomplete")
                    incomplete
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (error: Throwable) {
                    Log.w(TAG, "cron reconcile failed: reason=$reason", error)
                    repository.refresh()
                    if (reason != "recheck") runCronCatching { CronWorkScheduler.enqueueRecheck(appContext) }
                    throw error
                }
            }
        }

    companion object {
        private val scheduling = Mutex()
        private const val TAG = "CronCoordinator"
    }
}

internal fun cronNextAlarm(next: Long?, previous: Long, incomplete: Boolean, now: Long): Long? {
    if (!incomplete || previous <= now) return next
    return minOf(previous, next ?: previous)
}
