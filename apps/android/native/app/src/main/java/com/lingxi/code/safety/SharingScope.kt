package com.lingxi.code.safety

import java.net.URI
import java.security.MessageDigest

internal const val TERMS_VERSION = "2026-12-28"
internal const val AI_VERSION = "2026-12-28.1"

// Use length framing so a custom URL cannot introduce another field. No API keys,
// message text, raw account IDs or URLs are written to the consent store.
internal fun scopeDigest(values: List<String>): String {
    val digest = MessageDigest.getInstance("SHA-256")
    values.forEach { value -> digest.update("${value.length}:$value".toByteArray()) }
    return digest.digest().joinToString("") { "%02x".format(it) }
}

internal fun recipientHost(url: String): String? =
    runCatching { URI(url.trim()).host }.getOrNull()?.takeIf { it.isNotBlank() }

internal data class SharingScope(val owner: String, val routes: String, val recipients: String, val target: SharingTarget = SharingTarget.Local) {
    val termsKey get() = "terms.$TERMS_VERSION.$owner"
    val aiPrefix get() = "ai.$AI_VERSION.$owner."
    val aiKey get() = "$aiPrefix${target.audience}.${target.identity}"
    fun allowed(terms: Boolean, receipt: String?) = terms && receipt == routes
}

internal enum class Audience { LOCAL, REMOTE, BOT, AUTO_REPLY, SYSTEM }

internal data class SharingTarget(val audience: Audience, val identity: String = "", val label: String = "") {
    companion object {
        val Local = SharingTarget(Audience.LOCAL)
        val System = SharingTarget(Audience.SYSTEM)
        fun remote(host: String, session: String, model: String) =
            SharingTarget(Audience.REMOTE, scopeDigest(listOf(host, session, model)), model)
        fun bot(team: String, chat: String, bots: List<String> = emptyList()) =
            SharingTarget(Audience.BOT, scopeDigest(listOf(team, chat) + bots.distinct().sorted()))
    }
}

internal fun mayReport(internal: Boolean, packageName: String, project: String?, origin: String) =
    !internal && packageName in setOf("com.lingxi.code", "com.lingxi.code.direct") &&
        project == "lingxi-5e4b2" && origin == "https://lingxios.net"

internal fun validQueuedGrant(captured: String?, active: String?): Boolean =
    !captured.isNullOrBlank() && captured == active
