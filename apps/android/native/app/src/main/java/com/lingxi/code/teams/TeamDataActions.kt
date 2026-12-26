package com.lingxi.code.teams

import java.util.UUID
import org.json.JSONObject

/** Enable inserts only when the current read explicitly grants edit and insert access. */
internal fun JSONObject.visualizationPage(localApps: Boolean = false): Any {
    val data = get("data")
    if (data is JSONObject) {
        val managed = optBoolean("requiresLocalApp")
        val access = if (managed && !localApps) "live" else optString("access")
        data.put("access", access)
        data.put("canInsert", !managed && access == "edit" && opt("canInsert") == true)
        data.put("partitions", opt("partitions") ?: JSONObject.NULL)
        data.put("requiresLocalApp", opt("requiresLocalApp") == true)
    }
    return data
}

/** Recheck the trusted open response, including on remount after a lost connection. */
internal fun JSONObject.editableDataset(alias: String): String? {
    val bindings = optJSONArray("bindings") ?: return null
    val binding = (0 until bindings.length()).mapNotNull { bindings.optJSONObject(it) }
        .singleOrNull { it.opt("alias") == alias && it.opt("mode") == "edit" } ?: return null
    val reference = binding.optJSONObject("reference") ?: return null
    return (DatasetResourceRef.parse(reference) as? DatasetResourceRef.Dataset)?.dataset
}

/** The script can suggest a previous revision for conflict display. Only the host read sets the write precondition. */
internal class CardEdit private constructor(
    val alias: String,
    val record: String?,
    private val partition: String?,
    val expectedRevision: Long?,
    private val values: String?,
) {
    companion object {
        fun parse(action: String, alias: String, mode: String?, raw: JSONObject): CardEdit {
            if (mode != "edit") throw TeamMessageFailure("DATA_READ_ONLY")
            val keys = raw.keys().asSequence().toSet()
            val record = raw.opt("record") as? String
            val partition = raw.opt("partition") as? String
            val changes = raw.optJSONObject("changes")
            val expected = raw.opt("expectedRevision") as? Number
            val validRevision = expected != null && expected.toLong() in 1L..9_007_199_254_740_991L && expected.toLong().toDouble() == expected.toDouble()
            if (action == "form") {
                val add = keys == setOf("partition") && partition == "default"
                val edit = keys == setOf("record", "expectedRevision") && record != null &&
                    record.matches(Regex("[A-Za-z0-9_-]{1,64}")) && validRevision
                if (!add && !edit) throw TeamMessageFailure("INVALID_DATA_REQUEST")
                return CardEdit(alias, record, partition, expected?.toLong(), null)
            }
            val valid = when (action) {
                "insert" -> keys == setOf("changes") || keys == setOf("changes", "partition") && !partition.isNullOrBlank()
                "patch" -> record != null && record.matches(Regex("[A-Za-z0-9_-]{1,64}")) &&
                    validRevision && keys == setOf("changes", "record", "expectedRevision")
                else -> false
            }
            if (!valid || changes == null || changes.length() == 0 ||
                changes.keys().asSequence().any { !it.matches(Regex("[A-Za-z0-9_-]{1,64}")) }) {
                throw TeamMessageFailure("INVALID_DATA_REQUEST")
            }
            return CardEdit(alias, record, partition, expected?.toLong(), changes.toString())
        }
    }

    fun prepare(read: JSONObject, localApps: Boolean = false): CardSave {
        if ((values == null || !localApps || record == null) && read.optBoolean("requiresLocalApp")) throw TeamMessageFailure("LOCAL_APP_REQUIRED")
        if (read.opt("access") != "edit") throw TeamMessageFailure("DATA_READ_ONLY")
        val schema = read.getLong("schemaVersion")
        if (schema <= 0) throw TeamMessageFailure("INVALID_DATA_REQUEST")
        val updates = values?.let(::JSONObject)
        if (record == null) {
            if (read.opt("canInsert") != true) throw TeamMessageFailure("DATA_READ_ONLY")
            val permitted = if (read.isNull("partitions")) null else read.getJSONArray("partitions").let { array ->
                List(array.length()) { array.getString(it) }
            }
            if (partition == null && permitted != null && permitted.size > 1) throw TeamMessageFailure("INVALID_DATA_REQUEST")
            val target = partition ?: permitted?.singleOrNull() ?: "default"
            if (permitted != null && target !in permitted) throw TeamMessageFailure("INVALID_DATA_REQUEST")
            val form = if (values == null) CardForm.from(read, null) else null
            return CardSave(alias, null, target, schema, null, null, updates, form)
        }
        val row = read.getJSONObject("data").getJSONArray("records").getJSONObject(0)
        val ref = row.getJSONObject("reference")
        if (row.optBoolean("archived") || ref.opt("record") != record || ref.getLong("revision") <= 0) {
            throw TeamMessageFailure("DATA_READ_ONLY")
        }
        val previous = row.getJSONObject("value")
        val form = if (values == null) CardForm.from(read, previous) else null
        return CardSave(alias, record, row.getString("partition"), schema, ref.getLong("revision"),
            previous, updates, form)
    }
}

/** The same immutable payload and operation are reused after an ambiguous transport failure. */
internal class CardSave(
    val alias: String, val record: String?, val partition: String, private val schema: Long,
    val revision: Long?, val previous: JSONObject?, updates: JSONObject?, val form: CardForm? = null,
) {
    val action = if (record == null) "insert" else "patch"
    val operation = UUID.randomUUID().toString()
    private val values = (form?.changes() ?: updates)?.toString()
    val canSave get() = values != null
    fun fields() = JSONObject(checkNotNull(values))

    private fun withForm(next: CardForm) = CardSave(alias, record, partition, schema, revision, previous, null, next)
    fun update(id: String, input: String) = withForm(checkNotNull(form).update(id, input))
    fun rebase(old: CardSave): CardSave {
        if (old.form == null) return this
        if (form == null || old.record != record || old.alias != alias || old.partition != partition || old.schema != schema) {
            throw TeamMessageFailure("DATA_SHARE_CHANGED")
        }
        return withForm(form.rebase(old.form))
    }
    fun request() = objectOf("schemaVersion" to schema, "partition" to partition, "record" to record,
        "expectedRevision" to revision, (if (record == null) "value" else "changes") to fields())
}

internal fun dataPermissionQuery(messageId: String? = null) = objectOf("action" to "list", "messageId" to messageId)

private val renewalToken = Regex("[A-Za-z0-9_-]{43}")

/** A renewal names the current audience. It is valid only for the single displayed grant. */
internal fun JSONObject.dataRenewal(): String? = (opt("renewal") as? String)?.takeIf {
    opt("canManage") == true && opt("canChangeMode") == true && renewalToken.matches(it)
}

internal fun dataAccessChange(grant: JSONObject, mode: String, operation: String): JSONObject {
    require(grant.opt("canManage") == true && mode in setOf("live", "edit", "revoke"))
    require(mode == "revoke" || grant.opt("canChangeMode") == true)
    val renewal = if (mode != "revoke" && grant.has("renewal")) requireNotNull(grant.dataRenewal()) else null
    return objectOf("action" to "access", "dataset" to grant.getString("dataset"), "grant" to grant.getString("grant"),
        "mode" to mode, "operation" to operation, "renewal" to renewal)
}

/** The owner can resume a journaled handoff even if the old grant is no longer listed. */
internal fun retryDataAccess(row: JSONObject): JSONObject? {
    val mode = row.optString("mode")
    if (mode !in setOf("edit", "live", "revoke")) return null
    val request = objectOf("action" to "access", "mode" to mode)
    for (key in listOf("dataset", "grant", "operation")) {
        val value = row.opt(key) as? String ?: return null
        if (value.isBlank()) return null
        request.put(key, value)
    }
    return request
}

internal fun pendingDataProposals(response: JSONObject, messageId: String?, now: Long): List<JSONObject> {
    if (messageId != null) return emptyList()
    val proposals = response.optJSONArray("proposals") ?: return emptyList()
    return (0 until proposals.length()).mapNotNull { proposals.optJSONObject(it)?.takeIf { row -> row.canDecideData(now) } }
}

internal fun JSONObject.canDecideData(now: Long): Boolean =
    opt("canDecide") == true && optLong("expiresAt") > now &&
        optString("action") in setOf("create", "insert", "patch") && optString("id").isNotBlank() &&
        (optString("action") != "create" || opt("teamOwned") is Boolean &&
            (!optBoolean("saving") || optString("savingMode") in setOf("live", "edit")))

internal fun dataDecision(proposal: JSONObject, approve: Boolean, edit: Boolean, now: Long): JSONObject {
    require(proposal.canDecideData(now))
    val create = proposal.getString("action") == "create"
    val retry = proposal.optBoolean("saving")
    require(!retry || approve)
    val mode = if (approve && create) {
        if (retry) {
            proposal.getString("savingMode").also { require(it in setOf("live", "edit")) }
        } else if (proposal.getBoolean("teamOwned") && !edit) "live" else "edit"
    } else null
    return objectOf("action" to "decide", "id" to proposal.getString("id"),
        "decision" to if (approve) "approve" else "deny", "mode" to mode)
}
