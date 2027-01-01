package com.lingxi.code.cron

import android.util.Log
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.WorkManager
import com.lingxi.code.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Process-level Android cron source of truth for UI surfaces. Durable tasks stay
 * in each Engine scope; durable run state stays in [CronRunHistoryStore].
 */
class AndroidCronRepository private constructor(
    context: Context,
    private val scopeScanner: CronScopeScanner,
    private val gateway: CronEngineGateway,
    internal val historyStore: CronRunHistoryStore,
) {
    private val appContext = context.applicationContext
    private val repositoryScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val refreshMutex = Mutex()
    private val mutationMutex = Mutex()
    private val _state = MutableStateFlow(AndroidCronRepositoryState())
    val state: StateFlow<AndroidCronRepositoryState> = _state.asStateFlow()

    init {
        refresh()
        repositoryScope.launch {
            WorkManager.getInstance(appContext)
                .getWorkInfosByTagFlow(CronWorkNames.TAG_EXECUTION)
                .map { infos ->
                    infos
                        .groupingBy { it.state.name }
                        .eachCount()
                }
                .distinctUntilChanged()
                .collectLatest { counts ->
                    _state.update { current ->
                        if (current.workManagerStateCounts == counts) {
                            current
                        } else {
                            current.copy(workManagerStateCounts = counts)
                        }
                    }
                }
        }
    }

    /** Release watchers owned by a repository whose host lifecycle has ended. */
    internal fun dispose() { repositoryScope.cancel() }

    /** Strictly scan all known scheduler stores before admitting a new owner. */
    internal suspend fun strictOwnerReceipts(projectIds: Set<String>): List<CronRunRecord> {
        val scopes = scopeScanner.scan()
        val found = scopes.mapNotNull { it.projectId }.toSet()
        val missing = (projectIds - found).map { "project.$it" }.sorted()
        if (scopes.count { it.scopeId == GLOBAL_CRON_SCOPE_ID } != 1 || found != projectIds) {
            throw com.lingxi.code.project.ProjectCatalogUnavailableException(missing.ifEmpty { listOf("scheduled") },
                "Scheduled project stores are unavailable: ${((found - projectIds) + (projectIds - found)).sorted()}")
        }
        val receipts = scopes.flatMap { scope ->
            try {
                val ledger = gateway.listOwnerReservationsStrict(scope).map { reservation ->
                    val identity = CronOwnerIdentity(reservation.sessionId, reservation.sessionTranscriptPath,
                        reservation.sessionMode, reservation.sessionScopeKey)
                    validateCronOwnerIdentity(identity)
                    val id = com.lingxi.code.model.canonicalSessionId(identity.sessionId)
                    CronRunRecord("ledger:${scope.scopeId}:$id", "ledger", scope.scopeId,
                        scope.projectId, scope.projectName, "", 0L, 0L,
                        sessionId = id, sessionTranscriptPath = identity.transcriptPath,
                        sessionMode = identity.mode, sessionScopeKey = identity.scopeKey)
                }
                ledger + gateway.listStrict(scope).flatMap { sdkCronReceipts(scope, it) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                val owner = scope.projectId?.let { "project.$it" } ?: "scheduled"
                throw com.lingxi.code.project.ProjectCatalogUnavailableException(listOf(owner),
                    "Scheduled task store is unavailable for $owner", failure)
            }
        }
        return receipts
    }

    fun refresh() {
        repositoryScope.launch { refreshNow() }
    }

    /**
     * Reconcile from process scope so a Compose destination leaving the
     * composition cannot cancel alarm/work scheduling halfway through.
     */
    fun requestReconcile(reason: String = "ui") {
        repositoryScope.launch {
            try {
                reconcile(reason)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Throwable) {
                // CronCoordinator already logs the failure and refreshes the
                // repository state so UI surfaces can display the error.
            }
        }
    }

    internal suspend fun refreshNow(lastReconciledAtMs: Long? = null): AndroidCronRepositoryState =
        refreshMutex.withLock {
            _state.value = _state.value.copy(loading = true, errorMessage = null)
            val next = runCronCatching {
                // Terminal results are self-contained. Recover their pending notifications
                // even when the original project or its current task is unavailable.
                postPendingNotifications()
                val scopes = scopeScanner.scan()
                val scan = scanCronScopes(scopes) { scope ->
                    gateway.list(scope).map { task ->
                        CronAutomation.from(task)
                        ScopedCronTask(scope, task)
                    }
                }
                val scopedTasks = scan.rows
                historyStore.records().filterNot { it.status.isTerminal }.forEach { record ->
                    scopedTasks.firstOrNull { it.scope.scopeId == record.scopeId && it.task.id == record.taskId }?.let {
                        recoverNativeTerminal(record, it.task)
                    }
                }
                val history = historyStore.records()
                val exactAllowed = CronAlarmScheduler.canScheduleExact(appContext)
                val activeByTask = history
                    .filterNot { it.status.isTerminal }
                    .associateBy { it.scopeId to it.taskId }
                val supportedNext = scopedTasks
                    .filter { it.task.mobileSupported && it.task.isActive() }
                    .filterNot { activeByTask.containsKey(it.scope.scopeId to it.task.id) }
                    .mapNotNull { it.task.nextFireMs?.toLong() }
                    .minOrNull()
                val latestByTask = history
                    .filter { it.status.isTerminal }
                    .sortedBy(CronRunRecord::triggeredAtMs)
                    .associateBy { it.scopeId to it.taskId }
                AndroidCronRepositoryState(
                    loading = false,
                    scopes = scopes,
                    incompleteScopes = scan.failed,
                    activeScopeId = GLOBAL_CRON_SCOPE_ID,
                    tasks = scopedTasks.map { scoped ->
                        val supported = scoped.task.mobileSupported
                        AndroidCronTask(
                            task = scoped.task,
                            scope = scoped.scope,
                            schedulingMode = when {
                                !supported -> CronSchedulingMode.Unsupported
                                exactAllowed -> CronSchedulingMode.Exact
                                else -> CronSchedulingMode.FifteenMinuteFallback
                            },
                            unsupportedReason = scoped.task.unsupportedReason,
                            activeRun = activeByTask[scoped.scope.scopeId to scoped.task.id],
                            lastRun = latestByTask[scoped.scope.scopeId to scoped.task.id],
                        )
                    }.sortedWith(
                        compareBy<AndroidCronTask> { it.scope.scopeId }
                            .thenBy { it.task.nextFireMs?.toLong() ?: Long.MAX_VALUE },
                    ),
                    history = history.sortedByDescending(CronRunRecord::triggeredAtMs),
                    generatedSessions = historyStore.generatedSessions(),
                    exactAlarmAllowed = exactAllowed,
                    schedulingMode = if (exactAllowed) {
                        CronSchedulingMode.Exact
                    } else {
                        CronSchedulingMode.FifteenMinuteFallback
                    },
                    nextScheduledAtMs = supportedNext,
                    activeWorkCount = history.count { !it.status.isTerminal },
                    networkAvailable = hasConnectedNetwork(),
                    workManagerStateCounts = _state.value.workManagerStateCounts,
                    lastReconciledAtMs = lastReconciledAtMs
                        ?: _state.value.lastReconciledAtMs,
                )
            }.getOrElse { error ->
                _state.value.copy(
                    loading = false,
                    errorMessage = error.message
                        ?: com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_load_failed_default),
                    exactAlarmAllowed = CronAlarmScheduler.canScheduleExact(appContext),
                    networkAvailable = hasConnectedNetwork(),
                    workManagerStateCounts = _state.value.workManagerStateCounts,
                    lastReconciledAtMs = lastReconciledAtMs
                        ?: _state.value.lastReconciledAtMs,
                )
            }
            _state.value = next
            next
        }

    internal fun recoverNativeTerminal(record: CronRunRecord, task: com.lingxi.code.bindings.runtime.CronTaskDto): Boolean {
        val automation = CronAutomation.from(task)
        val terminal = automation.terminalFor(record) ?: return false
        historyStore.attachExecution(record.runId, terminal.sessionId, terminal.model,
            sessionTranscriptPath = terminal.sessionTranscriptPath, sessionMode = terminal.sessionMode,
            sessionScopeKey = terminal.sessionScopeKey)
        historyStore.markTerminal(record.runId, terminal.status, terminal.summary, terminal.error, terminal.finishedAtMs)
        postPendingNotifications(record.runId)
        return true
    }

    internal fun postPendingNotifications(runId: String? = null) {
        historyStore.postPendingNotifications(runId, onFailure = { error ->
            if (error is CancellationException) throw error
            Log.w("AndroidCronRepository", "Pending cron notification could not be delivered", error)
        }) { record ->
            val delivered = CronNotifications.postResult(
                context = appContext,
                title = record.prompt.lineSequence().firstOrNull()?.take(40)?.ifBlank { null }
                    ?: com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_result_title_default),
                body = record.resultText ?: record.errorMessage
                    ?: com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.chat_status_completed),
                tag = "cron-${record.runId}",
                runId = record.runId,
            )
            // POST_NOTIFICATIONS can be denied (Android 13+), in which case
            // nothing was shown. Give the durable claim back so the result is
            // still recoverable once the user grants the permission.
            if (!delivered) historyStore.releaseNotificationClaim(record.runId)
        }
    }

    suspend fun create(
        scopeId: String,
        cron: String,
        prompt: String,
        recurring: Boolean,
        automation: CronAutomation,
        expiresAtMs: Long?,
    ): com.lingxi.code.bindings.runtime.CronTaskDto = mutateAndReconcile(
        reason = "create",
        scopeId = scopeId,
    ) { scope ->
        gateway.create(scope, cron.trim(), prompt.trim(), recurring, automation, expiresAtMs)
    }

    suspend fun update(
        scopeId: String,
        taskId: String,
        cron: String,
        prompt: String,
        recurring: Boolean,
        automation: CronAutomation,
        expiresAtMs: Long?,
    ): com.lingxi.code.bindings.runtime.CronTaskDto = mutateAndReconcile(
        reason = "update",
        scopeId = scopeId,
    ) { scope ->
        val previous = requireNotNull(gateway.listStrict(scope).singleOrNull { it.id == taskId }) {
            com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_task_not_in_project)
        }
        gateway.update(scope, taskId, cron.trim(), prompt.trim(), recurring, automation, expiresAtMs).also {
            if (!it.isActive() || previous.isExpired()) historyStore.cancelQueued(scope.scopeId, taskId)
        }
    }

    /** A status-only change must preserve the task's creation time and occurrence anchor.
     * Read the latest settings under the mutation lock and never flip a completed task. */
    suspend fun setPaused(scopeId: String, taskId: String, paused: Boolean, archivedSessionId: String? = null) =
        mutateAndReconcile(reason = if (paused) "pause" else "resume", scopeId = scopeId) { scope ->
            val task = gateway.listStrict(scope).singleOrNull { it.id == taskId }
            require(task?.automationJson != null) {
                com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_task_not_in_project)
            }
            val current = CronAutomation.from(task)
            if (archivedSessionId != null && !current.usesSession(archivedSessionId)) return@mutateAndReconcile null
            val next = current.withPauseState(paused, archivedSessionId?.let { "The associated chat was archived" })
                ?: return@mutateAndReconcile null
            gateway.updateAutomation(scope, taskId, next)
            if (paused) historyStore.cancelQueued(scopeId, taskId)
            next
        }

    suspend fun pauseForArchivedSession(scopeId: String, sessionId: String) {
        val scope = requireScope(scopeId)
        gateway.list(scope).filter { task ->
            val config = CronAutomation.from(task)
            config.status == "active" && config.usesSession(sessionId)
        }.forEach { task ->
            val automation = setPaused(scopeId, task.id, paused = true, archivedSessionId = sessionId) ?: return@forEach
            if (automation.notificationPolicy != "none") {
                CronNotifications.postResult(appContext,
                    automation.name.ifBlank { "Scheduled task paused" },
                    "The associated chat was archived. Select another chat to resume this task.",
                    tag = "cron-paused-$scopeId-${task.id}")
            }
        }
    }

    suspend fun delete(scopeId: String, taskId: String): Boolean =
        mutateAndReconcile(
            reason = "delete",
            scopeId = scopeId,
        ) { scope ->
            gateway.delete(scope, taskId).also { deleted ->
                if (deleted) {
                    historyStore.cancelUnfinished(
                        scope.scopeId,
                        taskId,
                        com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_task_deleted_message),
                    )
                }
            }
        }

    suspend fun runNow(scopeId: String, taskId: String): CronRunRecord =
        withContext(Dispatchers.IO) {
            mutationMutex.withLock {
                val scope = requireScope(scopeId)
                val task = gateway.list(scope).firstOrNull { it.id == taskId }
                    ?: throw IllegalArgumentException(
                        com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_task_not_in_project),
                    )
                require(!task.isExpired()) { com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_expired) }
                require(task.isActive()) { com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_resume_before_running) }
                val now = System.currentTimeMillis()
                val record = historyStore.enqueue(
                    scope = scope,
                    taskId = taskId,
                    prompt = task.prompt,
                    scheduledAtMs = now,
                    triggeredAtMs = now,
                    manual = true,
                    notificationPolicy = CronAutomation.from(task).notificationPolicy,
                ) ?: throw IllegalStateException(
                    com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_task_already_running),
                )
                CronCoordinator(appContext, this@AndroidCronRepository).reconcile("run-now")
                record
            }
        }

    suspend fun reconcile(reason: String = "ui") {
        CronCoordinator(appContext, this).reconcile(reason)
    }

    private suspend fun <T> mutateAndReconcile(
        reason: String,
        scopeId: String,
        operation: suspend (CronScope) -> T,
    ): T = withContext(Dispatchers.IO) {
        mutationMutex.withLock {
            val scope = requireScope(scopeId)
            val result = operation(scope)
            CronCoordinator(appContext, this@AndroidCronRepository).reconcile(reason)
            result
        }
    }

    internal suspend fun loadDueOccurrences(nowMs: Long): CronScopeScan<ScopedCronOccurrence> =
        withContext(Dispatchers.IO) {
            scanCronScopes(scopeScanner.scan()) { scope ->
                val tasks = gateway.list(scope).associateBy { it.id }
                gateway.dueOccurrences(scope, nowMs).mapNotNull { (taskId, scheduledAtMs) ->
                    tasks[taskId]?.takeIf { it.mobileSupported && it.isActive() }
                        ?.let { ScopedCronOccurrence(scope, it, scheduledAtMs) }
                }
            }
        }

    internal fun scope(scopeId: String): CronScope? = scopeScanner.find(scopeId)

    /** Both catalog and account eligibility come from this project's scheduler.
     * The foreground conversation may use a different provider or model. */
    internal suspend fun projectModels(scope: CronScope): com.lingxi.code.model.EngineModelState? = withContext(Dispatchers.IO) {
        if (scopeScanner.find(scope.scopeId) != scope) return@withContext null
        HeadlessEngineFactory.withEngine(appContext, scope) { handle ->
            if (handle == null) return@withEngine null
            read {
                val snapshot = com.lingxi.code.settings.decodeProviderAccounts(handle.providerAccountsSnapshot())
                val catalog = com.lingxi.code.conversation.reduceModelEvent(
                    com.lingxi.code.model.EngineModelState(), handle.scheduledModelCatalog(),
                )
                cronProjectCatalog(catalog, cronProjectModels(snapshot))
                    .takeIf { scopeScanner.find(scope.scopeId) == scope }
            }
        }
    }

    private fun requireScope(scopeId: String): CronScope =
        scope(scopeId) ?: throw IllegalArgumentException(
            com.lingxi.code.theme.LocaleWrapper.getString(appContext, R.string.cron_workspace_unavailable),
        )

    private fun hasConnectedNetwork(): Boolean {
        val manager = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return false
        val active = manager.activeNetwork ?: return false
        val capabilities = manager.getNetworkCapabilities(active) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    companion object {
        @Volatile
        private var instance: AndroidCronRepository? = null

        fun get(context: Context): AndroidCronRepository =
            instance ?: synchronized(this) {
                instance ?: create(context.applicationContext).also { instance = it }
            }

        internal fun create(
            context: Context,
            scopeScanner: CronScopeScanner = CronScopeScanner(context),
            gateway: CronEngineGateway = MobileCronEngineGateway(context),
            historyStore: CronRunHistoryStore = CronRunHistoryStore(
                File(context.applicationContext.filesDir, "cron/history"),
            ),
        ): AndroidCronRepository = AndroidCronRepository(
            context.applicationContext,
            scopeScanner,
            gateway,
            historyStore,
        )
    }
}

/**
 * `runCatching` catches [CancellationException], which must never be converted
 * into repository error state. Doing so changes normal Compose cancellation
 * into a later non-cancellation exception on the main thread.
 */
internal inline fun <T> runCronCatching(block: () -> T): Result<T> = try {
    Result.success(block())
} catch (cancel: CancellationException) {
    throw cancel
} catch (error: Throwable) {
    Result.failure(error)
}

internal data class CronScopeScan<T>(val rows: List<T>, val failed: Set<String>)

internal suspend fun <T> scanCronScopes(
    scopes: List<CronScope>,
    load: suspend (CronScope) -> List<T>,
): CronScopeScan<T> {
    val rows = mutableListOf<T>()
    val failed = mutableSetOf<String>()
    for (scope in scopes) {
        try {
            rows += load(scope)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            failed += scope.scopeId
        }
    }
    return CronScopeScan(rows, failed)
}
