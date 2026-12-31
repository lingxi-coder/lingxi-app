package com.lingxi.code.cron

import com.lingxi.code.safety.SharingConsent

import android.content.Context
import android.util.Log
import com.lingxi.code.bindings.runtime.MobileEngineHandle
import com.lingxi.code.project.ProjectWorkspace
import com.lingxi.code.runtimeintegration.NativeEngineFactory
import com.lingxi.code.runtimeintegration.NativeEngineScenario
import com.lingxi.code.runtimeintegration.resolveEngineEnvironmentOverrides
import com.lingxi.code.settings.ProviderSettingsRepository
import com.lingxi.code.voice.audio.AndroidNativeMediaHostProvider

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

    /** Build a transient headless engine, or `null` if unavailable. */
    fun build(context: Context, scope: CronScope = CronScope.global(context)): MobileEngineHandle? {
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
