package com.lingxi.code.settings

import com.lingxi.code.bindings.android.AndroidSecureStorage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

internal data class ConnectChannel(
    val id: String,
    val label: String,
    val fields: List<String>,
    val senderHint: String,
)

internal fun connectChannels(json: String): List<ConnectChannel> {
    val array = JSONArray(json)
    return List(array.length()) { index ->
        val item = array.getJSONObject(index)
        val fields = item.getJSONArray("fields")
        ConnectChannel(item.getString("id"), item.getString("label"), List(fields.length()) { fields.getString(it) },
            item.optString("senderHint"))
    }
}

internal fun connectSecret(field: String) =
    field.endsWith("TOKEN") || field.endsWith("SECRET") || field == "API_KEY"

internal val numericSenderChannels = setOf("telegram", "discord", "zulip")
private val serverOrigin = Regex("https://(?:[A-Za-z0-9.-]+|\\[[A-Fa-f0-9:.]+])(?::[1-9][0-9]{0,4})?/?")
private val numericLabel = Regex("(?:[0-9]+|0[xX][0-9A-Fa-f]*)")
private val graphVersion = Regex("v[0-9]+\\.[0-9]+")
private val larkAppId = Regex("cli_[0-9a-fA-F]{16}")

// Some URL parsers expand shortened, octal or hexadecimal IPv4 literals.
// Require the displayed address to match the four decimal octets used on the wire.
private fun canonicalHost(host: String): Boolean {
    if (host.startsWith('[') || !numericLabel.matches(host.trimEnd('.').substringAfterLast('.'))) return true
    val parts = host.split('.')
    return parts.size == 4 && parts.all { part ->
        val n = part.toIntOrNull()
        n != null && n in 0..255 && n.toString() == part
    }
}

internal fun connectValueValid(field: String, value: String, channel: String = ""): Boolean {
    val text = value.trim()
    if (text.isEmpty() || text.length > 8192 || text.any { it == '\u0000' || it == '\r' || it == '\n' }) return false
    return when (field) {
        "PORT" -> text.all { it in '0'..'9' } && (text.toIntOrNull() ?: 0) in 1024..65535
        "ROOMS", "ALLOW" -> text.split(',').all {
            val id = it.trim()
            id.length in 1..2048 && id != "*" &&
                (field != "ALLOW" || channel !in numericSenderChannels || id.all { ch -> ch in '0'..'9' })
        }
        "PAGE_ID", "ACCOUNT_ID", "PHONE_ID" -> text.all { it in '0'..'9' }
        "GRAPH_VERSION" -> graphVersion.matches(text)
        "APP_ID" -> (channel != "feishu" && channel != "lark") || larkAppId.matches(text)
        "SERVER" -> runCatching {
            val url = URI(text)
            serverOrigin.matches(text) && url.host != null && canonicalHost(url.host) && url.userInfo == null &&
                url.path in listOf("", "/") && url.query == null && url.fragment == null && url.port <= 65535
        }.getOrDefault(false)
        else -> true
    }
}

// Keep encrypted credentials out of Compose state. An empty secret preserves the saved
// value only for the same server, matching the desktop channel editor.
internal data class ConnectRecord(val fields: Map<String, String>, val saved: Set<String>) {
    fun hasChanges(draft: Map<String, String>): Boolean =
        fields.any { (key, value) -> value != draft[key].orEmpty() } ||
            draft.any { (key, value) -> key !in fields && value.isNotEmpty() }

    fun canKeep(field: String, draft: Map<String, String>): Boolean =
        field in saved && fields["SERVER"] == draft["SERVER"]?.trim()
}

internal class ConnectRepository(
    private val storage: AndroidSecureStorage, uid: String?, private val isCurrent: () -> Boolean = { true },
) {
    private val service = "connect.v1." + (uid?.let { "user.$it" } ?: "guest")

    private suspend fun checkOwner() {
        currentCoroutineContext().ensureActive()
        check(isCurrent())
    }

    suspend fun list() = withContext(Dispatchers.IO) { storage.list(service).toSet() }

    private suspend fun read(id: String): JSONObject? {
        val bytes = storage.retrieve(service, id) ?: return null
        return try { JSONObject(bytes.decodeToString()) } finally { bytes.fill(0) }
    }

    suspend fun load(channel: ConnectChannel): ConnectRecord = withContext(Dispatchers.IO) {
        val json = checkNotNull(read(channel.id))
        val visible = channel.fields.filterNot(::connectSecret).associateWith { json.getString(it) }
        val saved = channel.fields.filter { connectSecret(it) && json.optString(it).isNotEmpty() }
        ConnectRecord(visible, saved.toSet())
    }

    suspend fun save(channel: ConnectChannel, draft: Map<String, String>, creating: Boolean) = withContext(Dispatchers.IO) {
        val previous = read(channel.id)
        check(creating == (previous == null))
        val values = JSONObject()
        channel.fields.forEach { key ->
            var value = draft[key].orEmpty().trim()
            if (value.isEmpty() && connectSecret(key) && previous != null &&
                previous.optString("SERVER") == draft["SERVER"].orEmpty().trim()) {
                value = previous.optString(key)
            }
            require(connectValueValid(key, value, channel.id))
            values.put(key, value)
        }
        val bytes = values.toString().encodeToByteArray()
        try {
            checkOwner()
            storage.store(service, channel.id, bytes)
        } finally { bytes.fill(0) }
    }

    suspend fun remove(id: String) = withContext(Dispatchers.IO) {
        checkOwner()
        storage.delete(service, id)
    }
}
