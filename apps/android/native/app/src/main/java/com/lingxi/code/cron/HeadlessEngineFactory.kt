package com.lingxi.code.cron

import com.lingxi.code.safety.SharingConsent

import android.content.Context
import android.util.Log
import com.lingxi.code.bindings.runtime.MobileEngineHandle
import com.lingxi.code.bots.BotMcpChanges
import com.lingxi.code.bots.PersonalBotBusyException
import com.lingxi.code.project.ProjectWorkspace
import com.lingxi.code.runtimeintegration.NativeEngineFactory
import com.lingxi.code.runtimeintegration.NativeEngineScenario
import com.lingxi.code.runtimeintegration.resolveEngineEnvironmentOverrides
import com.lingxi.code.settings.ProviderSettingsRepository
import com.lingxi.code.voice.audio.AndroidNativeMediaHostProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

/** Only a refusal before engine construction is safe for the worker to retry. */
internal class CronBotBusyException : IllegalStateException()

internal class CronEngineLifetime(private val bot: Boolean) {
    var settled = true
        private set

    suspend fun <T> read(block: suspend () -> T): T =
        if (bot) withContext(NonCancellable) { block() } else block()

    /** cancelAndWait closes the owner callback, not an already-admitted
     * model turn. Protect the Bot's UniFFI future from caller cancellation
     * and join it before destroying either native handle. */
    suspend fun <T> runAdmitted(
        cancelAndWait: suspend () -> Unit,
        destroyAdmission: () -> Unit,
        turn: suspend () -> T,
    ): T {
        var native: Deferred<T>? = null
        return try {
            if (bot) {
                val context = currentCoroutineContext()
                context.ensureActive()
                val task = CoroutineScope(context.minusKey(Job)).async(start = CoroutineStart.UNDISPATCHED) { turn() }
                native = task
                task.await()
            } else turn()
        } finally {
            settled = false
            withContext(NonCancellable) {
                try {
                    try { cancelAndWait() }
                    catch (failure: Exception) {
                        if (!bot) throw failure
                        // Retry the same admission after the independent turn
                        // has exited. Only a confirmed barrier can clear its
                        // failed owner reservation. Never repeat the model turn.
                        native?.join()
                        cancelAndWait()
                    }
                    settled = true
                } finally {
                    native?.join()
                    runCatching { destroyAdmission() }
                }
            }
        }
    }
}

internal suspend fun <H, T> withCronEngine(
    scope: CronScope,
    build: () -> H,
    destroy: (H) -> Unit,
    block: suspend CronEngineLifetime.(H) -> T,
): T {
    val lifetime = CronEngineLifetime(scope.personalBotProjectId != null)
    val lease = try {
        BotMcpChanges.acquireCron(scope.projectId, scope.personalBotProjectId)
    } catch (_: PersonalBotBusyException) {
        throw CronBotBusyException()
    }
    val handle = try {
        build()
    } catch (failure: Throwable) {
        lease.close()
        throw failure
    }
    return try {
        lifetime.block(handle)
    } finally {
        destroy(handle)
        // An unconfirmed native barrier keeps just this project's Bot credentials fenced.
        if (lifetime.settled) lease.close()
    }
}

/**
 * Builds a NO-UI [MobileEngineHandle] for the cron background path — the same
 * engine the foreground app builds (current provider settings plus the Rust
 * shared credential store, and a validated execution workspace), but
 * with discarding event / permission sinks because a fired cron job runs
 * headless: its result comes back from the single-task cron FFI, not from
 * streamed events. Rust immediately denies any permission that was not already
 * allowed by persistent policy; a background job never waits for UI approval.
 * Direct builds intentionally expose the Computer Use host to this engine, but
 * the host accepts calls only while the user has an active control session with
 * in-memory app grants. Those grants are never persisted or recreated by a
 * Worker, so stopping, locking, expiry, or process death closes background
 * access immediately.
 *
 * Returns `null` only when the engine is unavailable. Provider credentials stay
 * inside the shared encrypted Rust credential store; no Kotlin preflight reads
 * or exposes them. The caller MUST release the handle (`destroy()`) when done —
 * these are short-lived, per-run instances.
 */
object HeadlessEngineFactory {

    private const val TAG = "CronHeadlessEngine"

    /** Shared team workers have no personal project or Bot authorization. */
    fun build(context: Context): MobileEngineHandle? = build(context, CronScope.global(context))

    internal suspend fun <T> withEngine(
        context: Context,
        scope: CronScope,
        block: suspend CronEngineLifetime.(MobileEngineHandle?) -> T,
    ): T = withCronEngine(scope, { build(context, scope) }, { it?.destroy() }, block)

    private fun build(context: Context, scope: CronScope): MobileEngineHandle? {
        val appContext = context.applicationContext
        val environment = resolveEngineEnvironmentOverrides(System.getenv())
        val providerLaunch = ProviderSettingsRepository(appContext).engineLaunchConfig()
        if (!SharingConsent.admit(prompt = false, launch = providerLaunch)) return null
        val mediaHost = AndroidNativeMediaHostProvider.get(appContext)
        return NativeEngineFactory.build(
            context = appContext,
            scenario = NativeEngineScenario.ScheduledHeadless,
            sessionMode = com.lingxi.code.model.SessionMode.Code,
            apiBase = environment.apiBase,
            model = environment.model.ifBlank { providerLaunch.defaultModel },
            providerProfilesJson = providerLaunch.providerProfilesJson,
            routingJson = providerLaunch.routingJson,
            visionDelegationEnabled = providerLaunch.visionDelegationEnabled,
            mediaHost = mediaHost,
            personalBotProjectId = scope.personalBotProjectId,
            projectWorkspace = run {
                ProjectWorkspace(
                    projectId = scope.projectId ?: "b51bca68-b85f-4caa-8881-07dd33eba24d",
                    hostPath = scope.workspacePath,
                    guestPath = scope.guestPath,
                )
            },
        ).also {
            if (it == null) Log.w(TAG, "headless mobile engine is unavailable")
        }
    }
}
