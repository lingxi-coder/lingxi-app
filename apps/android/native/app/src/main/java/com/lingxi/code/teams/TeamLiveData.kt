package com.lingxi.code.teams

import com.lingxi.code.R
import org.json.JSONArray
import org.json.JSONObject

// What a phone knows of a live dataset and of the account's data providers (Data API protocol 5): the plane a provider runs on, the table a
// cloud live dataset reads, the `queryLive` request for one page of it, and the reply. Pure logic; the screens are in
// TeamLiveRecords.kt and TeamProviders.kt.

private fun invalid(): Nothing = throw TeamMessageFailure("INVALID_DATA")

/** Where a provider runs. A desktop provider is read through its owner's Mac, which a phone cannot do; a cloud provider is read by the service. */
internal enum class DatasetProviderPlane {
    Desktop, Cloud;

    companion object {
        fun parse(wire: Any?): DatasetProviderPlane = when (wire) {
            "desktop" -> Desktop
            "cloud" -> Cloud
            else -> invalid()
        }
    }
}

/** What a provider reads from: the kinds of `providers.kinds` in the contract. */
internal enum class DatasetProviderKind {
    Postgres, Mysql, Sqlite, Mongodb, Redis, Files, Objects;

    companion object {
        fun parse(wire: Any?): DatasetProviderKind = when (wire) {
            "postgres" -> Postgres
            "mysql" -> Mysql
            "sqlite" -> Sqlite
            "mongodb" -> Mongodb
            "redis" -> Redis
            "files" -> Files
            "objects" -> Objects
            else -> invalid()
        }
    }
}

/** One row of the owner's `listProviders` reply. The credential is never in it; a cloud provider shows only a hint of where it points. */
internal data class DatasetProvider(
    val id: String,
    val kind: DatasetProviderKind,
    val name: String,
    val plane: DatasetProviderPlane,
    /** The machine of a desktop provider. */
    val device: String?,
    /** The host and user, or the bucket, of a cloud provider. */
    val hint: String?,
    val enabled: Boolean,
) {
    companion object {
        fun parse(json: JSONObject): DatasetProvider {
            val plane = DatasetProviderPlane.parse(json.opt("plane"))
            val device = json.optString("device").takeIf { it.isNotEmpty() && !json.isNull("device") }
            if (plane == DatasetProviderPlane.Desktop && device == null) invalid()
            if (!json.has("enabled") || json.opt("enabled") !is Boolean) invalid()
            return DatasetProvider(
                id = json.opt("provider") as? String ?: invalid(),
                kind = DatasetProviderKind.parse(json.opt("kind")),
                name = json.opt("name") as? String ?: invalid(),
                plane = plane,
                device = device,
                hint = (json.opt("hint") as? String)?.takeIf { it.isNotEmpty() },
                enabled = json.getBoolean("enabled"),
            )
        }

        fun parseList(json: JSONObject): List<DatasetProvider> {
            val rows = json.optJSONArray("providers") ?: invalid()
            return (0 until rows.length()).map { parse(rows.optJSONObject(it) ?: invalid()) }
        }
    }
}

/** A column a person can sort by or filter on, with what a typed filter value has to be for it. */
internal data class LiveColumn(val name: String, val kind: Kind) {
    enum class Kind { Text, Integer, Number, Boolean }
}

/** The table a live dataset reads, as `describe` tells a reader: its columns (already cut to what the reader may see) and its key. */
internal data class LiveTable(val title: String, val columns: List<LiveColumn>, val key: List<String>) {
    /** Keyset paging needs `orderBy` to end with the whole key, so it is on only when the reader sees every key column. */
    val pageable: Boolean get() = key.isNotEmpty() && key.all { name -> columns.any { it.name == name } }

    companion object {
        fun parse(describe: JSONObject, dataset: String): LiveTable {
            val schema = describe.optJSONObject("schema") ?: invalid()
            val properties = schema.optJSONObject("properties") ?: invalid()
            val keys = describe.optJSONObject("backing")?.optJSONArray("key") ?: invalid()
            val key = (0 until keys.length()).map { (keys.opt(it) as? String)?.takeIf { name -> name.isNotEmpty() } ?: invalid() }
            val columns = properties.keys().asSequence().map { name ->
                LiveColumn(name, kind(properties.optJSONObject(name) ?: invalid()))
            }.sortedWith(compareBy<LiveColumn>({ key.indexOf(it.name).let { index -> if (index < 0) Int.MAX_VALUE else index } }, { it.name })).toList()
            val title = schema.optString("title").takeIf { it.isNotEmpty() } ?: dataset
            return LiveTable(title, columns, key)
        }

        private fun kind(shape: JSONObject): LiveColumn.Kind {
            val type = shape.opt("type")
            val names = when (type) {
                is String -> listOf(type)
                is JSONArray -> (0 until type.length()).map { type.optString(it) }
                else -> emptyList()
            }
            return when (names.firstOrNull { it != "null" }) {
                "integer" -> LiveColumn.Kind.Integer
                "number" -> LiveColumn.Kind.Number
                "boolean" -> LiveColumn.Kind.Boolean
                else -> LiveColumn.Kind.Text
            }
        }
    }
}

/**
 * What a person asked of the rows: one column to sort by and one "equals" filter on one column. Nothing here picks the columns that come
 * back; the service answers with the ones the reader's projection allows.
 */
internal data class LiveQuery(
    val sort: String? = null,
    val descending: Boolean = false,
    val filterColumn: String? = null,
    val filterText: String = "",
) {
    /** The typed value of the filter, or null when there is no filter or the text does not fit the column. */
    fun filterValue(table: LiveTable): Any? {
        val column = table.columns.firstOrNull { it.name == filterColumn } ?: return null
        val text = filterText.trim()
        return when (column.kind) {
            LiveColumn.Kind.Text -> filterText.takeIf { it.isNotEmpty() }
            LiveColumn.Kind.Integer -> text.toLongOrNull()
            LiveColumn.Kind.Number -> text.toDoubleOrNull()?.takeIf { it.isFinite() }
            LiveColumn.Kind.Boolean -> when (text.lowercase()) {
                "true" -> true
                "false" -> false
                else -> null
            }
        }
    }

    /** Whether the filter is off or well formed. */
    fun valid(table: LiveTable): Boolean = filterColumn == null || filterValue(table) != null

    /**
     * The `query` of a `queryLive` command: no `select` (the service gives every column the reader may have), the filter, the order with the
     * key last, and the cursor of the page before when there is one.
     */
    fun command(table: LiveTable, after: JSONArray? = null): JSONObject {
        val query = JSONObject()
        val value = filterValue(table)
        if (value != null && filterColumn != null) {
            query.put("where", JSONObject().put("field", filterColumn).put("op", "eq").put("value", value))
        }
        val direction = if (descending) "desc" else "asc"
        val primary = sort ?: table.key.firstOrNull()?.takeIf { table.pageable }
        val order = JSONArray()
        fun entry(field: String, dir: String) = order.put(JSONObject().put("field", field).put("dir", dir))
        if (table.pageable) {
            // The key ends the order. A key column sorted on keeps its place in the key, so a composite key is sorted from its first column.
            if (primary != null && primary !in table.key) entry(primary, direction)
            table.key.forEach { entry(it, if (it == primary) direction else "asc") }
        } else if (primary != null) {
            entry(primary, direction)
        }
        if (order.length() > 0) query.put("orderBy", order)
        if (table.pageable && after != null) query.put("after", after)
        return query
    }
}

internal data class LiveRow(val id: Int, val cells: List<Cell>) {
    /** [value] is null for a null. */
    data class Cell(val column: String, val value: String?)
}

/** The rows read so far and where the next page starts. */
internal data class LiveRecords(val rows: List<LiveRow> = emptyList(), val after: JSONArray? = null) {
    val hasMore: Boolean get() = after != null

    /** Adds one `queryLive` reply. Only the columns the reply carries are shown, the table's columns first. */
    fun afterFailure(failure: LiveFailure): LiveRecords = if (failure == LiveFailure.Access) LiveRecords() else this

    fun append(reply: JSONObject, table: LiveTable): LiveRecords {
        val objects = reply.optJSONArray("rows") ?: invalid()
        if (reply.opt("truncated") !is Boolean) invalid()
        val truncated = reply.getBoolean("truncated")
        val cursor = reply.optJSONArray("after")
        if (truncated && table.pageable && (cursor == null || cursor.length() == 0)) invalid()
        val known = table.columns.map { it.name }
        val knownNames = known.toHashSet()
        val added = (0 until objects.length()).map { index ->
            val row = objects.optJSONObject(index) ?: invalid()
            val names = known.filter { row.has(it) } + row.keys().asSequence().filter { it !in knownNames }.sorted().toList()
            LiveRow(rows.size + index, names.map { LiveRow.Cell(it, text(row.opt(it))) })
        }
        return LiveRecords(rows + added, if (truncated && table.pageable) cursor else null)
    }

    companion object {
        fun text(value: Any?): String? = when {
            value == null || value == JSONObject.NULL -> null
            else -> value.toString()
        }
    }
}

/** What a failed read or removal tells a person. The service's codes are the contract's `providers.errors`, `live.errors` and `query.errors`. */
internal enum class LiveFailure(val message: Int) {
    /** `PROVIDER_BUSY`: at the provider's limit, so try again shortly. */
    Busy(R.string.teams_live_busy),
    /** `PROVIDER_DISABLED`: its owner turned the provider off. */
    Disabled(R.string.teams_live_disabled),
    /** `PROVIDER_CREDENTIAL`: the provider refused the stored credential. */
    Credential(R.string.teams_live_credential),
    /** `DATA_ACCESS_REQUIRED` and `LIVE_GRANT_CHANGED`: the share is gone or was changed. */
    Access(R.string.teams_live_access),
    /** A query code (lowercase) or an address the provider may no longer be reached on: this table cannot be read. */
    Unreadable(R.string.teams_live_unreadable),
    /** `PROVIDER_IN_USE`: a live dataset still reads through the provider. */
    InUse(R.string.teams_providers_in_use),
    Unavailable(R.string.teams_providers_failed);

    companion object {
        private val queryCodes = setOf(
            "invalid_query", "limit_exceeded", "unsupported_by_provider",
            "scan_budget_exceeded", "provider_unavailable",
        )

        fun of(code: String?): LiveFailure = when {
            code == "PROVIDER_BUSY" -> Busy
            code == "PROVIDER_DISABLED" -> Disabled
            code == "PROVIDER_CREDENTIAL" -> Credential
            code in setOf("DATA_ACCESS_REQUIRED", "LIVE_GRANT_CHANGED", "projection_exceeds_grant", "partition_empty",
                "DATA_NOT_FOUND", "STALE_MEMBERSHIP", "STALE_CHANNEL_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED", "CONVERSATION_REQUIRED") -> Access
            code == "PROVIDER_ADDRESS" -> Unreadable
            code == "PROVIDER_IN_USE" -> InUse
            code in queryCodes -> Unreadable
            else -> Unavailable
        }

        fun of(error: Throwable): LiveFailure {
            val failure = error as? TeamMessageFailure
            return if (failure?.status == 401 || failure?.status == 403) Access else of(failure?.code)
        }
    }
}
