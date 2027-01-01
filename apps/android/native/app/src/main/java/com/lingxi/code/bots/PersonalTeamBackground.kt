package com.lingxi.code.bots

import android.content.Context
import android.os.SystemClock
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.R
import com.lingxi.code.bindings.android.runHostedBotTurn
import com.lingxi.code.bindings.runtime.MobileEngineHandle
import com.lingxi.code.cron.HeadlessEngineFactory
import com.lingxi.code.project.MobileUserStorage
import com.lingxi.code.project.ProjectRepository
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.project.ProjectStoreState
import com.lingxi.code.safety.SharingConsent
import com.lingxi.code.safety.SharingTarget
import com.lingxi.code.settings.ProviderEngineLaunchConfig
import com.lingxi.code.settings.ProviderSettingsRepository
import com.lingxi.code.settings.decodeProviderAccounts
import com.lingxi.code.theme.LocaleWrapper
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Only the digest of the local AI consent and its exact route is kept with the deployment.
 * No team name, role, message, Firebase token or provider secret enters WorkManager. */
internal fun backgroundGrant(binding: PersonalTeamBinding, launch: ProviderEngineLaunchConfig? = null): String? {
    if (FirebaseAuth.getInstance().currentUser?.uid != binding.uid) return null
    val scope = SharingConsent.current(launch) ?: return null
    val authorization = SharingConsent.grantId(SharingTarget.Local) ?: return null
    return teamConsentDigest(binding.deploymentId, scope.owner, scope.routes, authorization)
}

internal fun teamConsentDigest(deployment: String, owner: String, routes: String, grantID: String): String =
    teamDigest(listOf(deployment, owner, routes, grantID).joinToString("\u0000"))

/** A failed read grants nothing. After a scheduler failure, resubscribe to the current
 * account and approvals instead of replaying the previously computed switch value. */
internal suspend fun reconcileTeamSchedule(observe: suspend () -> Flow<Boolean>, schedule: (Boolean) -> Unit) {
    var backoff = 1_000L
    while (currentCoroutineContext().isActive) {
        try {
            observe().distinctUntilChanged().collect { enabled ->
                schedule(enabled)
                backoff = 1_000L
            }
            return
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(60_000L)
        }
    }
}

internal object PersonalTeamBackground {
    private const val PERIODIC = "personal-team-host-periodic"
    private const val HANDOFF = "personal-team-host-handoff"
    private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    private fun schedule(app: Context, enabled: Boolean) {
        val manager = WorkManager.getInstance(app)
        if (!enabled) {
            manager.cancelUniqueWork(PERIODIC)
            manager.cancelUniqueWork(HANDOFF)
            return
        }
        val request = PeriodicWorkRequestBuilder<PersonalTeamHostWorker>(15, TimeUnit.MINUTES)
            .setInitialDelay(15, TimeUnit.MINUTES).setConstraints(network).build()
        manager.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, request)
            .result.get(10, TimeUnit.SECONDS)
    }

    suspend fun reconcile(app: Context, store: PersonalTeamBindings) = withContext(Dispatchers.IO) {
        val deployments = PersonalTeamHostIndex(PersonalTeamBinding::deploymentId)
        reconcileTeamSchedule(observe = {
            store.load()
            val auth = FirebaseAuth.getInstance()
            combine(auth.hostUsers(), store.bindings, store.backgroundGrants, SharingConsent.revision) {
                user, bindings, grants, revision ->
                if (user == null) return@combine false
                var enabled = false
                for (binding in deployments.of(bindings).values) {
                    if (binding.uid != user.uid) continue
                    val grant = backgroundGrant(binding)
                    // Redact a withdrawn grant even when there will be no further model
                    // visits. The next authorized host may only cancel these records.
                    val waits = PersonalTeamCheckpoints(app.noBackupFilesDir, grant, current = {
                        deployments.of(store.bindings.value)[it.deploymentId] == it && auth.currentUser === user &&
                            SharingConsent.revision.value == revision && backgroundGrant(it) == grant
                    })
                    try {
                        waits.load(binding, 0L) // No server clock yet.
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        // The runner also validates and redacts under its own grant.
                    }
                    if (grant != null && grants[binding.deploymentId] == grant) enabled = true
                }
                enabled
            }
        }) { enabled -> schedule(app, enabled) }
    }

    /** Enqueue a real attempt on leaving the app. Android decides when it may run. */
    fun onStop(app: Context) {
        if (PersonalTeamHosting.visible.value.isNotEmpty() ||
            PersonalTeamBindings.get(app).backgroundGrants.value.isEmpty()) return
        runCatching {
            WorkManager.getInstance(app).enqueueUniqueWork(HANDOFF, ExistingWorkPolicy.KEEP,
                OneTimeWorkRequestBuilder<PersonalTeamHostWorker>().setConstraints(network).build())
        }
    }

    suspend fun enable(app: Context, binding: PersonalTeamBinding) = withContext(Dispatchers.IO) {
        val store = PersonalTeamBindings.get(app)
        val grant = checkNotNull(backgroundGrant(binding))
        // Ensure the durable scheduler accepted the work before presenting the switch as on.
        schedule(app, true)
        check(grant == backgroundGrant(binding))
        store.background(binding, grant)
    }
}

/** A bounded background visit shares the cron engine factory, never the user's active session.
 * Foreground polling, handoff and periodic work all serialize on the same deployment lease. */
class PersonalTeamHostWorker(appContext: Context, params: WorkerParameters) : CoroutineWorker(appContext, params) {
    private val app: Context get() = applicationContext
    private val deployments = PersonalTeamHostIndex(PersonalTeamBinding::deploymentId)

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        if (!visit.tryLock()) return@withContext Result.success()
        try {
            val started = SystemClock.elapsedRealtime()
            withTimeoutOrNull(480_000) { poll(started) }
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (runAttemptCount < 2) Result.retry() else Result.success()
        } finally {
            visit.unlock()
        }
    }

    private suspend fun poll(started: Long) {
        val auth = FirebaseAuth.getInstance()
        val user = auth.currentUser ?: return
        val store = PersonalTeamBindings.get(app)
        store.load()
        val launch = ProviderSettingsRepository(app).engineLaunchConfig()
        fun polling() = PersonalTeamHosting.visible.value.isEmpty() && SystemClock.elapsedRealtime() - started < 150_000
        if (!polling() || !SharingConsent.admit(prompt = false, launch = launch)) return
        val approvals = store.backgroundGrants.value
        val candidates = deployments.of(store.bindings.value).values.filter { binding ->
            binding.uid == user.uid && approvals[binding.deploymentId]?.let { it == backgroundGrant(binding, launch) } == true
        }
        if (candidates.isEmpty()) return
        val handle = HeadlessEngineFactory.build(app) ?: return
        try {
            // A slow first deployment should not starve every later deployment on the next visit.
            val start = (System.currentTimeMillis() / 900_000).mod(candidates.size)
            for (index in candidates.indices) {
                currentCoroutineContext().ensureActive()
                if (!polling() || auth.currentUser !== user) return
                val binding = candidates[(start + index) % candidates.size]
                try {
                    PersonalTeamHosting.exclusive(binding.deploymentId) {
                        if (polling()) runBinding(user, store, handle, launch, binding, approvals.getValue(binding.deploymentId), ::polling)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // A missing project or unavailable model on one deployment must not starve the others.
                }
            }
        } finally {
            handle.destroy()
        }
    }

    private suspend fun runBinding(
        user: FirebaseUser, store: PersonalTeamBindings, handle: MobileEngineHandle, launch: ProviderEngineLaunchConfig,
        binding: PersonalTeamBinding, grant: String, polling: () -> Boolean,
    ) = coroutineScope {
        val auth = FirebaseAuth.getInstance()
        val consent = SharingConsent.revision.value
        fun permitted() = auth.currentUser === user && SharingConsent.revision.value == consent &&
            deployments.of(store.bindings.value)[binding.deploymentId] == binding &&
            store.backgroundGrants.value[binding.deploymentId] == grant
        suspend fun ready(): Boolean {
            if (!permitted() || grant != backgroundGrant(binding, launch) ||
                ProviderSettingsRepository(app).engineLaunchConfig() != launch) return false
            val snapshot = loadBotProject(app, binding.projectId)
            val accounts = decodeProviderAccounts(handle.providerAccountsSnapshot())
            return permitted() && binding.canHost(user.uid, snapshot, accounts)
        }
        if (!ready() || !polling()) return@coroutineScope
        val task = launch {
            teamRunner(app, binding, PersonalTeamApi(user), grant, ::permitted, polling, true,
                LocaleWrapper.getString(app, R.string.local_bot_host_failed),
                LocaleWrapper.getString(app, R.string.local_bot_host_delegated)) { model, role, prompt, offers ->
                check(model == binding.model && binding.allowsModelTurn(role, offers) && ready() && polling())
                val result = runHostedBotTurn(handle, model, role, prompt, offers)
                check(ready())
                result
            }.run()
        }
        val monitor = launch {
            while (isActive) {
                delay(3_000)
                if (!ready()) {
                    task.cancel()
                    break
                }
            }
        }
        try { task.join() } finally { monitor.cancel() }
    }

    private companion object {
        val visit = Mutex()
    }
}

/** Cold starts have no activity-owned ProjectStore. Read the same canonical, indexed
 * internal project under the same lock before granting any model access. */
internal suspend fun loadBotProject(app: Context, id: String): ProjectStoreState =
    ProjectStore.admissionRepositoryMutex.withLock {
        val roots = MobileUserStorage.directories(app)
        val repository = ProjectRepository(File(roots.projects), userHome = File(roots.home),
            projectsGuestRoot = roots.projectsGuestPath, userHomeGuestPath = roots.guestHome)
        val project = if (id in repository.knownProjectIds()) repository.project(id) else null
        ProjectStoreState(projects = listOfNotNull(project), loading = false)
    }
