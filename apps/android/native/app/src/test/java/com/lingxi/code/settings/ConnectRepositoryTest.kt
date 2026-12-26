package com.lingxi.code.settings

import com.lingxi.code.bindings.android.AndroidSecureStorage
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ConnectRepositoryTest {
    @Test fun editorRetainsDraftOnlyWithinItsOwnerAndUntilDismissal() {
        val model = ConnectEditorModel()
        model.open("A", null)
        val first = checkNotNull(model.sheet)
        first.selected = catalog.single { it.id == "matrix" }
        first.draft = mapOf("ACCESS_TOKEN" to "fixture")
        model.bindOwner("A")
        assertSame(first, model.sheet)
        assertEquals("fixture", model.sheet?.draft?.get("ACCESS_TOKEN"))
        model.bindOwner("B")
        assertNull(model.sheet)
        assertTrue(first.draft.isEmpty())
        model.open("B", first.selected)
        val second = checkNotNull(model.sheet)
        model.close(first)
        assertSame(second, model.sheet)
        model.close(second)
        assertNull(model.sheet)
    }

    @Test fun hintStopsRequestingASecretWhenAReplacementHasBeenTyped() {
        val fields = mapOf("SERVER" to "https://one.example")
        val saved = ConnectRecord(fields, setOf("ACCESS_TOKEN"))
        val changed = mapOf("SERVER" to "https://two.example")
        assertEquals(com.lingxi.code.R.string.connect_new_server, savedSecretHint("ACCESS_TOKEN", saved, changed))
        assertNull(savedSecretHint("ACCESS_TOKEN", saved, changed + ("ACCESS_TOKEN" to "fixture")))
        assertEquals(com.lingxi.code.R.string.connect_saved, savedSecretHint("ACCESS_TOKEN", saved, fields))
    }

    private val catalog = connectChannels(checkNotNull(javaClass.getResourceAsStream("/channels.json"))
        .bufferedReader().use { it.readText() })

    @Test fun catalogAndFieldValidation() {
        for (channel in listOf("feishu", "lark")) {
            assertTrue(connectValueValid("APP_ID", "cli_0123456789abcdef", channel))
            assertFalse(connectValueValid("APP_ID", "cli_bad", channel))
        }
        assertEquals(17, catalog.map { it.id }.distinct().size)
        assertEquals(listOf("PORT"), catalog.single { it.id == "fakechat" }.fields)
        assertFalse(connectValueValid("PORT", "65536"))
        assertTrue(connectValueValid("PORT", "1024"))
        assertFalse(connectValueValid("ALLOW", "abc, *"))
        assertFalse(connectValueValid("SERVER", "https://example.org/subpath"))
        assertTrue(connectValueValid("SERVER", "https://example.org"))
        assertTrue(connectValueValid("SERVER", "https://Example.org:443/"))
        assertTrue(connectValueValid("SERVER", "https://127.0.0.1:8443"))
        for (host in listOf("https://example.org:0", "https://example.org:", "https://example.org:012", "https://user@example.org",
            "https://010.1.2.3:443/", "https://127.1", "https://0x7f000001", "https://2130706433"))
            assertFalse(host, connectValueValid("SERVER", host))
        assertTrue(connectValueValid("ALLOW", "123, 456", "telegram"))
        assertFalse(connectValueValid("ALLOW", "@nickname", "telegram"))
        assertFalse(connectValueValid("ALLOW", "x".repeat(2049), "slack"))
    }

    private val entries = mutableMapOf<Pair<String, String>, ByteArray>()
    private val storage = object : AndroidSecureStorage {
        override suspend fun store(service: String, account: String, blob: ByteArray) { entries[service to account] = blob.copyOf() }
        override suspend fun retrieve(service: String, account: String) = entries[service to account]?.copyOf()
        override suspend fun delete(service: String, account: String) { entries.remove(service to account) }
        override suspend fun list(service: String) = entries.keys.filter { it.first == service }.map { it.second }
    }

    @Test fun staleOwnerCannotEditOrDeleteAStoredChannel() = runTest {
        var current = true
        val repo = ConnectRepository(storage, "alice") { current }
        val channel = catalog.single { it.id == "fakechat" }
        val values = mapOf("PORT" to "8787")
        repo.save(channel, values, true)
        current = false
        assertTrue(runCatching { repo.save(channel, mapOf("PORT" to "8788"), false) }.isFailure)
        assertTrue(runCatching { repo.remove(channel.id) }.isFailure)
        current = true
        assertEquals(values, repo.load(channel).fields)
    }

    @Test fun unreadableRecordCanBeRemovedAndAddedAgain() = runTest {
        val repo = ConnectRepository(storage, "alice")
        val channel = catalog.single { it.id == "fakechat" }
        val values = mapOf("PORT" to "8787")
        repo.save(channel, values, true)
        entries.values.single().fill(0)
        assertEquals(setOf(channel.id), repo.list())
        assertTrue(runCatching { repo.load(channel) }.isFailure)
        repo.remove(channel.id)
        repo.save(channel, values, true)
        assertEquals(values, repo.load(channel).fields)
    }

    @Test fun credentialsStayIsolatedAndAreNeverReturnedToTheEditor() = runTest {
        val repo = ConnectRepository(storage, "alice")
        val matrix = catalog.single { it.id == "matrix" }
        val draft = mapOf("ALLOW" to "@a:test", "SERVER" to "https://example.org", "ROOMS" to "one",
            "USER" to "test", "ACCESS_TOKEN" to "test-only")
        repo.save(matrix, draft, true)
        assertEquals(setOf(matrix.id), repo.list())
        assertTrue(ConnectRepository(storage, null).list().isEmpty())
        assertTrue(ConnectRepository(storage, "bob").list().isEmpty())
        val record = repo.load(matrix)
        assertFalse("ACCESS_TOKEN" in record.fields)
        assertTrue("ACCESS_TOKEN" in record.saved)
        assertTrue(record.hasChanges(record.fields + ("ACCESS_TOKEN" to "new")))
        assertFalse(record.hasChanges(record.fields + ("ACCESS_TOKEN" to "")))
        assertTrue(record.hasChanges(record.fields + ("SERVER" to "")))
        repo.save(matrix, record.fields + ("ROOMS" to "two"), false)
        assertEquals("test-only", JSONObject(entries.values.single().decodeToString()).getString("ACCESS_TOKEN"))
        assertTrue(runCatching { repo.save(matrix, record.fields + ("SERVER" to "https://new.example.org"), false) }.isFailure)
        assertEquals("two", repo.load(matrix).fields["ROOMS"])
        repo.remove(matrix.id)
        assertTrue(repo.list().isEmpty())
    }
}
