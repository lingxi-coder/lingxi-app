package com.lingxi.code

/** Set by the installed variant, never by a link, workspace preference, or runtime profile. */
internal class DistributionFeatures(internalBuild: Boolean) {
    val localApps = internalBuild
    val localDataSources = internalBuild
    val datasetManagement = internalBuild

    fun allowsRoute(route: String): Boolean = localApps || when (route.substringBefore('/')) {
        "apps" -> false
        "extensions" -> allowsExtension(route.substringAfterLast('/'))
        "market" -> route.startsWith("market/bot/")
        else -> true
    }

    /** Match canonical command/plugin names and the builder marketplace source, not unrelated MCP tools. */
    fun allowsExtension(idOrSource: String): Boolean {
        if (localApps) return true
        val name = idOrSource.trim().lowercase().substringBefore('?').substringBefore('#')
            .trimEnd('/').substringAfterLast('/').removeSuffix(".git").substringBefore('@').substringBefore(':')
        return name !in setOf("local-app-builder", "local-app", "localapp")
    }

    fun requireLocalApps() = check(localApps) { "Local Apps are disabled in this build" }
}

internal val distribution = DistributionFeatures(BuildConfig.INTERNAL_FEATURES)
