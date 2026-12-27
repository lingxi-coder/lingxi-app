package com.lingxi.code.teams

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/**
 * What a phone reads of a cloud live dataset (Data API protocol 5): the table from `describe`, the `queryLive` request for sort, filter and
 * the keyset page, the reply, the provider list, and the message of each refusal. The iOS twin is `TeamLiveDataTests`.
 */
class TeamLiveDataTest {
    private fun table(key: String = """["id"]""") = LiveTable.parse(JSONObject("""
        {"schema":{"title":"Orders","type":"object","properties":{
          "total":{"type":"string","x-lingxi-type":"decimal"},"qty":{"type":["integer","null"]},"id":{"type":"integer"},
          "paid":{"type":"boolean"},"ratio":{"type":"number"},"status":{"type":"string"}}},
         "backing":{"kind":"table","provider":"pg","key":$key},"mode":"live","provider":{"id":"pg","name":"Shop","plane":"cloud","online":true}}
    """), "orders")

    /** The order of a command as `field:dir` pairs. */
    private fun order(command: JSONObject): List<String> = command.optJSONArray("orderBy")?.let { array ->
        (0 until array.length()).map { array.getJSONObject(it).let { entry -> entry.getString("field") + ":" + entry.getString("dir") } }
    } ?: emptyList()

    @Test fun `the table keeps the key first and types its columns`() {
        val table = table()
        assertEquals("Orders", table.title)
        assertEquals(listOf("id", "paid", "qty", "ratio", "status", "total"), table.columns.map { it.name })
        fun kind(name: String) = table.columns.first { it.name == name }.kind
        assertEquals(LiveColumn.Kind.Integer, kind("qty"))
        assertEquals(LiveColumn.Kind.Number, kind("ratio"))
        assertEquals(LiveColumn.Kind.Boolean, kind("paid"))
        assertEquals(LiveColumn.Kind.Text, kind("total"))
        assertTrue(table.pageable)
        assertFalse(table("""["missing"]""").pageable)
        assertThrows(TeamMessageFailure::class.java) { LiveTable.parse(JSONObject("""{"schema":{"properties":{}}}"""), "d") }
    }

    @Test fun `the default query orders by the key and selects nothing`() {
        val command = LiveQuery().command(table())
        assertEquals(listOf("id:asc"), order(command))
        assertFalse(command.has("select"))
        assertFalse(command.has("where"))
    }

    @Test fun `sorting by another column ends with the key`() {
        val command = LiveQuery(sort = "status", descending = true).command(table())
        assertEquals(listOf("status:desc", "id:asc"), order(command))
    }

    @Test fun `sorting by the key keeps it in place and a composite key ends the order`() {
        assertEquals(listOf("id:desc"), order(LiveQuery(descending = true).command(table())))
        assertEquals(listOf("status:asc", "id:desc"), order(LiveQuery(sort = "id", descending = true).command(table("""["status","id"]"""))))
    }

    @Test fun `filter values follow the column type`() {
        val table = table()
        fun value(column: String, text: String) = LiveQuery(filterColumn = column, filterText = text).filterValue(table)
        assertEquals("paid", value("status", "paid"))
        assertNull(value("status", ""))
        assertEquals(12L, value("qty", " 12 "))
        assertNull(value("qty", "1.5"))
        assertEquals(0.25, value("ratio", "0.25"))
        assertNull(value("ratio", "NaN"))
        assertEquals(true, value("paid", "TRUE"))
        assertNull(value("paid", "yes"))
        assertNull(value("gone", "x"))
        assertTrue(LiveQuery().valid(table))
        assertFalse(LiveQuery(filterColumn = "qty", filterText = "x").valid(table))
    }

    @Test fun `the filter and the cursor are sent`() {
        val command = LiveQuery(filterColumn = "status", filterText = "paid").command(table(), JSONArray("[41]"))
        val where = command.getJSONObject("where")
        assertEquals(listOf("status", "eq", "paid"), listOf(where.getString("field"), where.getString("op"), where.getString("value")))
        assertEquals("[41]", command.getJSONArray("after").toString())
        assertEquals(listOf("id:asc"), order(command))
        // Without the whole key the order cannot end with it, so no cursor is sent.
        val unkeyed = table("""["missing"]""")
        assertFalse(LiveQuery().command(unkeyed, JSONArray("[1]")).has("after"))
        assertFalse(LiveQuery().command(unkeyed).has("orderBy"))
    }

    @Test fun `pages append and stop when the service does`() {
        val table = table()
        val first = LiveRecords().append(JSONObject("""{"rows":[{"id":1,"status":"open","qty":null,"paid":false,"zeta":{"a":1}},{"id":2,"status":"paid"}],"after":[2],"truncated":true}"""), table)
        assertEquals(listOf(0, 1), first.rows.map { it.id })
        assertTrue(first.hasMore)
        assertEquals("[2]", first.after.toString())
        assertEquals(listOf("id", "paid", "qty", "status", "zeta"), first.rows[0].cells.map { it.column })
        assertEquals(listOf("1", "false", null, "open", """{"a":1}"""), first.rows[0].cells.map { it.value })
        assertEquals(listOf("id", "status"), first.rows[1].cells.map { it.column })
        val last = first.append(JSONObject("""{"rows":[{"zz":"last","aa":null,"qty":null,"id":3}],"truncated":false}"""), table)
        assertEquals(listOf("id", "qty", "aa", "zz"), last.rows.last().cells.map { it.column })
        assertEquals(listOf("3", null, null, "last"), last.rows.last().cells.map { it.value })
        assertEquals(listOf(0, 1, 2), last.rows.map { it.id })
        assertFalse(last.hasMore)
    }

    @Test fun `a malformed reply is refused`() {
        val table = table()
        for (bad in listOf("""{"rows":[]}""", """{"rows":[],"truncated":true}""", """{"rows":{},"truncated":false}""")) {
            assertThrows(bad, TeamMessageFailure::class.java) { LiveRecords().append(JSONObject(bad), table) }
        }
    }

    @Test fun `providers parse exhaustively`() {
        val list = DatasetProvider.parseList(JSONObject("""
            {"providers":[
              {"provider":"pg","kind":"postgres","name":"Shop","plane":"cloud","enabled":true,"hint":"app@db.example.com","secretSet":true,"connection":{}},
              {"provider":"mac","kind":"files","name":"Docs","plane":"desktop","enabled":false,"device":"Studio"},
              {"provider":"s3","kind":"objects","name":"Logs","plane":"cloud","enabled":true,"hint":null}]}
        """))
        assertEquals(listOf(DatasetProviderKind.Postgres, DatasetProviderKind.Files, DatasetProviderKind.Objects), list.map { it.kind })
        assertEquals(listOf(DatasetProviderPlane.Cloud, DatasetProviderPlane.Desktop, DatasetProviderPlane.Cloud), list.map { it.plane })
        assertEquals("app@db.example.com", list[0].hint)
        assertNull(list[2].hint)
        assertEquals("Studio", list[1].device)
        assertFalse(list[1].enabled)
        for (bad in listOf(
            """{"provider":"x","kind":"oracle","name":"n","plane":"cloud","enabled":true}""",
            """{"provider":"x","kind":"redis","name":"n","plane":"lan","enabled":true}""",
            """{"provider":"x","kind":"redis","name":"n","plane":"desktop","enabled":true}""",
            """{"provider":"x","kind":"redis","name":"n","plane":"cloud"}""",
        )) assertThrows(bad, TeamMessageFailure::class.java) { DatasetProvider.parse(JSONObject(bad)) }
        for (kind in listOf("postgres", "mysql", "sqlite", "mongodb", "redis", "files", "objects")) DatasetProviderKind.parse(kind)
    }

    @Test fun `each refusal has its message`() {
        val cases = listOf(
            "PROVIDER_BUSY" to LiveFailure.Busy, "PROVIDER_DISABLED" to LiveFailure.Disabled, "PROVIDER_CREDENTIAL" to LiveFailure.Credential,
            "DATA_ACCESS_REQUIRED" to LiveFailure.Access, "LIVE_GRANT_CHANGED" to LiveFailure.Access, "PROVIDER_IN_USE" to LiveFailure.InUse,
            "invalid_query" to LiveFailure.Unreadable, "limit_exceeded" to LiveFailure.Unreadable, "projection_exceeds_grant" to LiveFailure.Access,
            "unsupported_by_provider" to LiveFailure.Unreadable, "partition_empty" to LiveFailure.Access,
            "scan_budget_exceeded" to LiveFailure.Unreadable, "provider_unavailable" to LiveFailure.Unreadable,
            "PROVIDER_ADDRESS" to LiveFailure.Unreadable, "DATA_UNAVAILABLE" to LiveFailure.Unavailable,
        )
        for ((code, failure) in cases) assertEquals(code, failure, LiveFailure.of(code))
        assertEquals(LiveFailure.Unavailable, LiveFailure.of(null as String?))
        assertEquals(LiveFailure.Busy, LiveFailure.of(TeamMessageFailure("PROVIDER_BUSY")))
        val records = LiveRecords(listOf(LiveRow(0, listOf(LiveRow.Cell("id", "private")))), org.json.JSONArray().put(1))
        for (error in listOf(TeamMessageFailure("DATA_ACCESS_REQUIRED"), TeamMessageFailure("LIVE_GRANT_CHANGED"),
                TeamMessageFailure("projection_exceeds_grant"), TeamMessageFailure("FORBIDDEN", 403))) {
            assertEquals(LiveRecords(), records.afterFailure(LiveFailure.of(error)))
        }
        assertEquals(records, records.afterFailure(LiveFailure.of(java.io.IOException())))
        assertEquals(LiveFailure.entries.size, LiveFailure.entries.map { it.message }.toSet().size)
    }
}

class TeamDatasetWriteTargetTest {
    // Compare the command and its nested row without depending on key order
    // or JSONObject.similar, which is absent from the Android API.
    private fun JSONObject.fields(): Map<String, Any> = keys().asSequence().associateWith { key ->
        val field = get(key)
        if (field is JSONObject) field.fields() else field
    }

    @Test fun `current schema is used without rewriting historical reference or revision`() {
        val historical = DatasetResourceRef.Record("orders", "one", 7, 1)
        val target = TeamDatasetWriteTarget(historical, TeamDatasetWriteTarget.activeVersion(2), "north")
        val value = JSONObject("""{"qty":9,"tag":"pending"}""")
        val command = target.command(value)
        assertEquals(historical, target.reference)
        assertEquals(1L, target.reference.schemaVersion)
        assertEquals("put", command.getString("action"))
        assertEquals("one", command.getString("record"))
        assertEquals("north", command.getString("partition"))
        assertEquals(7L, command.getLong("expectedRevision"))
        assertEquals(2L, command.getLong("schemaVersion"))
        assertEquals(mapOf("qty" to 9, "tag" to "pending"), command.getJSONObject("value").fields())
        assertEquals(command.fields(), target.command(value).fields())
        assertEquals(1L, TeamDatasetWriteTarget(historical, 1, "north").command(value).getLong("schemaVersion"))
    }

    @Test fun `malformed active schema and row newer than describe fail closed`() {
        for (invalid in listOf(null, JSONObject.NULL, true, "2", 2.5, 0, -1, 9_007_199_254_740_992L)) {
            assertEquals("INVALID_DATA", assertThrows(TeamMessageFailure::class.java) {
                TeamDatasetWriteTarget.activeVersion(invalid)
            }.code)
        }
        val newer = DatasetResourceRef.Record("orders", "one", 8, 3)
        assertEquals("DATA_CONFLICT", assertThrows(TeamMessageFailure::class.java) {
            TeamDatasetWriteTarget(newer, 2, "north")
        }.code)
    }
}
