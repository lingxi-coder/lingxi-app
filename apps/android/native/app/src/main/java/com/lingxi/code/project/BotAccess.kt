package com.lingxi.code.project

import org.json.JSONArray
import org.json.JSONObject

/** Only identifiers and ceilings travel with the profile. The account, installed
 * release and service's current access are rechecked on every operation. */
data class BotAppGrant(val id: String, val revision: Long)
data class BotDatasetGrant(val id: String, val write: Boolean = false, val reportReview: Boolean = false) {
    fun permits(action: String, access: String, mode: String): Boolean = when (action) {
        "describe", "query" -> access in setOf("pinned", "live", "edit")
        "put", "patch", "openReportReview" -> mode == "stored" && access == "edit" &&
            write && (action != "openReportReview" || reportReview)
        else -> false
    }
}

data class BotAccess(
    val sandbox: Boolean = true,
    val domains: List<String> = emptyList(),
    val localApps: List<BotAppGrant> = emptyList(),
    val datasets: List<BotDatasetGrant> = emptyList(),
    val account: String? = null,
) {
    fun valid(): Boolean = domains.size <= 64 && domains.distinct().size == domains.size &&
        domains.all(::validDomain) && localApps.size <= 64 && datasets.size <= 64 &&
        localApps.distinctBy { it.id }.size == localApps.size && localApps.all { appIdentifier.matches(it.id) && it.revision > 0 } &&
        datasets.distinctBy { it.id }.size == datasets.size &&
        datasets.all { identifier.matches(it.id) && (!it.reportReview || it.write) } &&
        if (datasets.isEmpty()) account == null else !account.isNullOrBlank() && account.length <= 256

    fun dataset(uid: String?, id: String) =
        datasets.singleOrNull { !uid.isNullOrEmpty() && account == uid && it.id == id }

    fun json() = JSONObject().put("sandbox", sandbox).put("domains", JSONArray(domains))
        .put("account", account).put("localApps", JSONArray(localApps.map {
            JSONObject().put("id", it.id).put("revision", it.revision)
        })).put("datasets", JSONArray(datasets.map {
            JSONObject().put("id", it.id).put("write", it.write).put("reportReview", it.reportReview)
        }))

    companion object {
        private val identifier = Regex("[A-Za-z0-9_-]{1,64}")
        private val appIdentifier = Regex("[A-Za-z0-9._:-]{1,128}")
        fun validDomain(text: String): Boolean = text.length in 1..253 && text.removePrefix("*.").split('.').all { label ->
            label.length in 1..63 && !label.startsWith('-') && !label.endsWith('-') &&
                label.all { it in 'a'..'z' || it in '0'..'9' || it == '-' }
        }

        fun decode(value: JSONObject): BotAccess {
            fun <T> rows(key: String, parse: (JSONObject) -> T): List<T> {
                val a = value.getJSONArray(key)
                require(a.length() <= 64)
                return List(a.length()) { parse(a.getJSONObject(it)) }
            }
            val domains = value.getJSONArray("domains")
            require(domains.length() <= 64)
            return BotAccess(
                sandbox = value.get("sandbox") as Boolean,
                domains = List(domains.length()) { domains.get(it) as String },
                localApps = rows("localApps") {
                    val revision = it.get("revision")
                    require(revision is Int || revision is Long)
                    BotAppGrant(it.get("id") as String, it.getLong("revision"))
                },
                datasets = rows("datasets") {
                    BotDatasetGrant(it.get("id") as String, it.get("write") as Boolean, it.get("reportReview") as Boolean)
                },
                account = if (value.has("account")) value.get("account") as String else null,
            ).also { require(it.valid()) }
        }
    }
}
