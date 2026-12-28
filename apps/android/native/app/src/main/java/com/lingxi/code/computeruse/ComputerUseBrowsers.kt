package com.lingxi.code.computeruse

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri

/** Use Android's actual web handlers, including browsers installed by device vendors. */
internal fun resolveBrowserPackages(context: Context, candidatePackages: Set<String>): Set<String> {
    if (candidatePackages.isEmpty()) return emptySet()
    val webIntent = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com"))
        .addCategory(Intent.CATEGORY_BROWSABLE)
    return selectBrowserPackages(
        candidatePackages,
        queryHandlers = {
            // Ask for non-preferred handlers too when the user has a default browser.
            context.packageManager.queryIntentActivities(
                webIntent,
                PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_ALL,
            ).mapNotNullTo(hashSetOf()) { it.activityInfo?.packageName }
        },
        resolvePackage = { packageName ->
            context.packageManager.resolveActivity(
                Intent(webIntent).setPackage(packageName),
                PackageManager.MATCH_DEFAULT_ONLY,
            ) != null
        },
    )
}

internal inline fun selectBrowserPackages(
    candidates: Set<String>,
    queryHandlers: () -> Set<String>,
    resolvePackage: (String) -> Boolean,
): Set<String> {
    if (candidates.size > 1) {
        val handlers = try {
            queryHandlers()
        } catch (_: RuntimeException) {
            null
        }
        if (handlers != null) return candidates.filterTo(linkedSetOf()) { it in handlers }
    }
    // A single chat target needs just one lookup. Retain scoped resolution
    // for devices on which the bulk query throws.
    return candidates.filterTo(linkedSetOf()) { packageName ->
        try {
            resolvePackage(packageName)
        } catch (_: RuntimeException) {
            false
        }
    }
}

/** An active session's grants are authoritative; a saved choice grants no live access. */
internal fun browserControlTier(
    state: ComputerUseUiState,
    configuration: ComputerUseConfiguration,
    packageName: String,
): ComputerUseTier? = if (state.sessionState == ComputerUseSessionState.Inactive) {
    configuration.appSelections[packageName]
} else {
    state.grants.firstOrNull { it.packageName == packageName }?.tier
}

internal fun browserAppSelection(
    configuration: ComputerUseConfiguration,
    sessionState: ComputerUseSessionState,
    browserPackages: Set<String>,
    packageName: String,
    tier: ComputerUseTier?,
): ComputerUseConfiguration {
    require(packageName in browserPackages) { "Select an installed browser" }
    if (sessionState != ComputerUseSessionState.Inactive || configuration.appSelections[packageName] == tier) {
        return configuration
    }
    val selections = configuration.appSelections.toMutableMap()
    if (tier == null) selections.remove(packageName) else selections[packageName] = tier
    return configuration.copy(appSelections = selections)
}
