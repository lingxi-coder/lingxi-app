package com.lingxi.code.bots

import com.lingxi.code.market.MarketException
import com.lingxi.code.project.MARKET_PACKAGE_DIR
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException
import java.util.zip.ZipInputStream

class BotMarketPublisherTest {
    @get:Rule val temp = TemporaryFolder()

    private val draft = BotMarketDraft("Writer", "Polishes text", "先确认读者。\nCheck facts.", license = "Custom",
        licenseText = "Use with attribution.")
    private val complete = draft.copy(
        skills = listOf(
            BotMarketDraftSkill(" polish ", "  保留作者口吻。\r\n\r\n检查段落。\r\n"),
            BotMarketDraftSkill("Check.facts-2", "---\nname: Check.facts-2\n---\nCheck each citation.\n"),
        ),
        resources = listOf(" glossary ", "source_2"),
        examples = listOf("  请润色这段话。 ", "Check the facts.\nInclude sources."),
    )
    private val prepared get() = BotMarketPackage.prepare(draft)

    @Test fun immutablePackageHasTheDesktopAllowlistAndFileChecksums() {
        val release = prepared
        val bytes = release.bytes()
        assertArrayEquals(bytes, prepared.bytes())
        val entries = mutableMapOf<String, ByteArray>()
        ZipInputStream(bytes.inputStream()).use { zip ->
            while (true) {
                val file = zip.nextEntry ?: break
                assertFalse(entries.containsKey(file.name))
                entries[file.name] = zip.readBytes()
            }
        }
        assertEquals(setOf("lingxi-bot.json", "LICENSE", "persona.md"), entries.keys)
        assertEquals(draft.persona, entries.getValue("persona.md").decodeToString())
        assertEquals(draft.licenseText, entries.getValue("LICENSE").decodeToString())
        val manifest = JSONObject(entries.getValue("lingxi-bot.json").decodeToString())
        assertEquals("bot", manifest.getString("kind"))
        assertEquals("persona.md", manifest.getString("entry"))
        assertEquals(1, manifest.getInt("schema"))
        assertEquals(0, manifest.getJSONArray("skills").length())
        assertEquals(0, manifest.getJSONArray("resources").length())
        assertEquals(0, manifest.getJSONArray("examples").length())
        assertEquals(1, manifest.getJSONArray("capabilities").length())
        val inventory = manifest.getJSONArray("files")
        val archiveInventory = JSONArray(release.inventory)
        assertEquals(entries.size, archiveInventory.length())
        val rows = (0 until archiveInventory.length()).map { archiveInventory.getJSONObject(it) }
        assertEquals(entries.keys.sorted(), rows.map { it.getString("path") })
        for (row in rows) {
            val data = entries.getValue(row.getString("path"))
            assertEquals(data.size, row.getInt("sizeBytes"))
            assertEquals(botMarketHash(data), row.getString("sha256"))
            assertFalse(row.getBoolean("executable"))
        }
        assertEquals(2, inventory.length())
        repeat(inventory.length()) { i ->
            val row = inventory.getJSONObject(i)
            assertFalse(row.has("executable"))
            val data = entries.getValue(row.getString("path"))
            assertEquals(row.getInt("sizeBytes"), data.size)
            assertEquals(row.getString("sha256"), botMarketHash(data))
        }
        bytes.fill(0)
        assertEquals(release.sha256, botMarketHash(release.bytes()))
        assertNotEquals(release.reviewDigest, BotMarketPackage.prepare(draft.copy(summary = "Changed")).reviewDigest)
    }

    @Test fun publishedSkillsRoundTripThroughVerificationAndInstallationWithoutResourceBindings() = runBlocking {
        val input = complete.skills.toMutableList()
        val original = BotMarketPackage.prepare(complete.copy(skills = input))
        input.clear()
        assertArrayEquals(original.bytes(), BotMarketPackage.prepare(complete.normalized()).bytes())
        val reviewed = original.draft
        assertEquals(listOf("polish", "Check.facts-2"), reviewed.skills.map { it.name })
        assertEquals(complete.skills.map { it.text }, reviewed.skills.map { it.text })
        assertEquals(listOf("glossary", "source_2"), reviewed.resources)
        assertEquals(listOf("请润色这段话。", "Check the facts.\nInclude sources."), reviewed.examples)
        val record = releaseRecord(original)
        val checked = checkedBotRelease("b1", "v1", reviewed.summary, record)
        val paths = listOf("skills/polish/SKILL.md", "skills/Check.facts-2/SKILL.md")
        assertEquals(listOf("LICENSE", "lingxi-bot.json", "persona.md") + paths.sorted(), checked.files.keys.toList())
        assertEquals(listOf("chat.read_messages", "shared_resource.search"), checked.capabilities)
        val verified = checked.verify(original.bytes())
        assertEquals(original.manifest, verified.text("lingxi-bot.json"))
        val copy = verified.draft { true }
        val source = checkNotNull(copy.profile.market)
        assertEquals(paths, source.skills.map { it.path })
        assertEquals(reviewed.resources, source.resources.map { it.id })
        assertTrue(source.resources.all { it.required && it.text == null })
        assertEquals(reviewed.examples, source.examples)
        assertEquals(emptyList<String>(), copy.profile.skillNames)
        val project = temp.newFolder()
        checkNotNull(copy.install).install(project)
        source.skills.forEachIndexed { index, skill ->
            val text = complete.skills[index].text
            assertEquals(botMarketHash(text.toByteArray()), skill.sha256)
            assertEquals(text, verified.text(skill.path))
            assertEquals(text, project.resolve(MARKET_PACKAGE_DIR).resolve(skill.path).readText())
        }
        val unbound = BotMarketPackage.prepare(complete.copy(resources = emptyList()))
        assertEquals(listOf("chat.read_messages"),
            checkedBotRelease("b1", "v1", draft.summary, releaseRecord(unbound)).capabilities)
    }

    @Test fun rejectsIllegalOrDuplicatePublicExtrasAndPrivateMaterialBeforeUpload() {
        fun rejects(entry: BotMarketDraft, code: String = "INVALID_BOT_EXTRAS") {
            assertEquals(code, assertThrows(MarketException::class.java) { BotMarketPackage.prepare(entry) }.code)
        }
        fun skill(name: String = "writer", text: String = "Check facts.") =
            draft.copy(skills = listOf(BotMarketDraftSkill(name, text)))
        for (name in listOf(" ", "../outside", "a..b", "a/b", "a\\b", ".env", "工作", "_private", "a".repeat(65),
            "memories", "CHAT", "state", "credentials", "sessions", "bindings", "logs", "private-key", "secrets.txt",
            "CON", "Lpt9.md", "trailing.", "cache", "notes.db", "service_account")) rejects(skill(name))
        rejects(complete.copy(skills = complete.skills + BotMarketDraftSkill(" PoLiSh ", "Different")))
        for (text in listOf("", " \t", "\uFEFF \n", "broken\uD800", "a\u0000b")) {
            rejects(skill(text = text))
            rejects(draft.copy(examples = listOf(text)))
        }
        for (id in listOf("", " ", "docs/a", "docs.a", "a".repeat(129))) rejects(draft.copy(resources = listOf(id)))
        rejects(draft.copy(resources = listOf(" docs ", "docs")))
        rejects(draft.copy(examples = listOf("hello", " hello ")))
        val key = "sk-" + "x".repeat(24)
        for (entry in listOf(skill(key), skill(text = "示例${key}密钥"), skill(text = "access_token: test"), skill(text = "/home/me/private"),
            draft.copy(examples = listOf("ownerUid: user")), draft.copy(resources = listOf(key)))) {
            rejects(entry, "SECRET_MATERIAL_FORBIDDEN")
        }
        assertEquals(BotMarketDraftSkill("polish", complete.skills.first().text), complete.skills.first().validated())
        assertEquals("INVALID_BOT_EXTRAS",
            assertThrows(MarketException::class.java) { BotMarketDraftSkill("history", "x").validated() }.code)
    }

    @Test fun enforcesTheDesktopUtf8AndMarketArchiveLimits() {
        val megabyte = "x".repeat(1024 * 1024)
        val limit = draft.copy(
            skills = List(100) { BotMarketDraftSkill("s$it", if (it == 0) megabyte else "Check.") },
            resources = List(100) { "id$it" },
            examples = List(20) { "界".repeat(666) + it.toString().padStart(2, '0') },
        )
        val archive = BotMarketPackage.prepare(limit)
        assertEquals(103, JSONArray(archive.inventory).length())
        for (entry in listOf(
            limit.copy(skills = limit.skills + BotMarketDraftSkill("extra", "One more")),
            limit.copy(resources = limit.resources + "extra"),
            limit.copy(examples = limit.examples + "One more"),
            draft.copy(examples = listOf("界".repeat(667))),
            draft.copy(skills = listOf(BotMarketDraftSkill("large", megabyte.dropLast(2) + "界"))),
            draft.copy(skills = List(25) { BotMarketDraftSkill("large$it", megabyte) }),
        )) assertEquals("INVALID_BOT_EXTRAS",
            assertThrows(MarketException::class.java) { BotMarketPackage.prepare(entry) }.code)
    }

    @Test fun userTextCannotPublishPrivateMaterialOrMalformedMetadata() {
        for (entry in listOf(
            draft.copy(name = "a".repeat(61)), draft.copy(license = ""), draft.copy(version = "1.0"),
            draft.copy(licenseText = " "), draft.copy(summary = "x".repeat(161)), draft.copy(persona = "界".repeat(22_000)),
            draft.copy(persona = "x\u0000"), draft.copy(version = "../1.0.0"),
        )) assertEquals("INVALID_BOT_FIELDS",
            assertThrows(MarketException::class.java) { BotMarketPackage.prepare(entry) }.code)
        for (entry in listOf(
            draft.copy(persona = "sk-" + "z".repeat(24)), draft.copy(licenseText = "/Users/me/notes"),
            draft.copy(summary = "ownerUid: owner"), draft.copy(name = "sessionId = 123"),
            draft.copy(persona = "-----BEGIN PRIVATE KEY-----"), draft.copy(summary = "C:\\Users\\owner"),
        )) assertEquals("SECRET_MATERIAL_FORBIDDEN",
            assertThrows(MarketException::class.java) { BotMarketPackage.prepare(entry) }.code)
    }

    private fun releaseRecord(original: BotMarketPackage) =
        version("published", original).put("publishedAt", "2026-01-01T00:00:00.000Z")
            .put("files", JSONArray(original.inventory)).put("manifest", JSONObject(original.manifest))
            .put("format", "zip").put("downloadPath", "/api/v3/bots/b1/versions/v1/download")
            .put("dependencies", JSONArray())

    @Test fun copyVerifiesTextFilesAndReleaseIdentityThenPreparesOnlyAnUnprivilegedDraft() = runBlocking {
        val original = prepared
        val release = releaseRecord(original)
        fun checked(record: JSONObject) = checkedBotRelease("b1", "v1", draft.summary, record)
        val verified = checked(release).verify(original.bytes())
        val copy = verified.draft { true }
        assertEquals(draft.name, copy.name)
        assertEquals(draft.persona, copy.profile.persona)
        assertEquals("", copy.profile.memory)
        assertEquals("", copy.profile.model)
        assertEquals("default", copy.profile.permissionMode)
        assertEquals(emptyList<String>(), copy.profile.skillNames)
        assertEquals(null, copy.expected)
        assertEquals(draft.licenseText, copy.install!!.licenseText)
        assertThrows(IllegalStateException::class.java) { verified.draft { false } }
        assertThrows(IllegalStateException::class.java) { runBlocking {
            checked(release).verify(original.bytes().also { it[35] = 0 })
        } }
        fun rejects(tamper: (JSONObject) -> Unit) {
            assertThrows(IllegalStateException::class.java) { checked(JSONObject(release.toString()).also(tamper)) }
        }
        rejects { it.put("appId", "other") }
        rejects { it.put("id", "other") }
        rejects { it.put("publishedAt", "") }
        rejects { it.put("releaseDigest", "0".repeat(64)) }
        rejects { it.put("sha256", "0".repeat(64)) }
        rejects { it.put("downloadPath", "https://another.invalid/download") }
        rejects { it.getJSONArray("dependencies").put("executable") }
        rejects { it.getJSONObject("manifest").getJSONArray("skills").put(JSONObject().put("path", "danger")) }
        rejects { it.getJSONArray("files").getJSONObject(0).put("executable", true) }
    }

    private fun version(status: String = "awaiting_upload", artifact: BotMarketPackage = prepared, id: String = "v1") =
        JSONObject().put("id", id).put("expectedBytes", artifact.byteCount)
        .put("appId", "b1").put("status", status).put("resourceKind", "bot").put("schema", 3)
        .apply {
            if (status != "awaiting_upload") put("sha256", artifact.sha256).put("sizeBytes", artifact.byteCount)
            if (status in setOf("pending_review", "published", "rejected")) put("releaseDigest", artifact.releaseDigest())
        }
        .put("upload", JSONObject().put("method", "PUT").put("path", "/api/v3/versions/$id/artifact")
            .put("contentType", "application/octet-stream"))

    private fun listing(summary: String = draft.summary, revision: Long = 3) =
        JSONObject().put("id", "b1").put("resourceKind", "bot").put("revision", revision)
            .put("permissions", JSONObject().put("canEdit", true))
            .put("name", draft.name).put("summary", summary).put("description", "Independent description")

    private fun response(request: BotMarketRequest, artifact: BotMarketPackage = prepared, id: String = "v1") = when (request.path) {
        "/bots/b1" -> listing()
        "/bots" -> JSONObject().put("id", "b1").put("resourceKind", "bot")
        "/bots/b1/versions" -> version(artifact = artifact, id = id)
        "/versions/$id/artifact" -> JSONObject().put("id", id).put("sha256", botMarketHash(request.archive!!))
            .put("sizeBytes", request.archive.size)
        "/versions/$id/publish" -> version("queued", artifact, id)
        "/versions/$id" -> version("pending_review", artifact, id)
        else -> error("Unexpected route")
    }

    private fun publisher(owner: String = "author", bot: String = "local", api: String = "https://market.invalid/api/v3/",
                          verify: () -> Unit = {}, send: suspend (BotMarketRequest) -> JSONObject) =
        BotMarketPublisher(temp.root, api, owner, bot, verify, send)

    @Test fun stalledUploadOnlyBlocksReadersAndWritersOfItsOwnScope() = runBlocking {
        withTimeout(10_000) {
            withContext(Dispatchers.IO) {
                val reviewed = prepared
                val uploading = CompletableDeferred<Unit>()
                val resume = CompletableDeferred<Unit>()
                val writer = publisher { request ->
                    if (request.archive != null) {
                        uploading.complete(Unit)
                        resume.await()
                    }
                    response(request)
                }
                val submission = async { writer.submit(reviewed, reviewed.reviewDigest) }
                uploading.await()
                val sameScope = publisher { response(it) }
                val cancelled = async(start = CoroutineStart.UNDISPATCHED) { sameScope.latest() }
                assertFalse(cancelled.isCompleted)
                cancelled.cancelAndJoin()
                val reader = async(start = CoroutineStart.UNDISPATCHED) { sameScope.latest() }
                val retry = async(start = CoroutineStart.UNDISPATCHED) {
                    sameScope.submit(reviewed, reviewed.reviewDigest)
                }
                val other = publisher(bot = "second") { response(it) }
                assertEquals("queued", other.submit(reviewed, reviewed.reviewDigest).status)
                assertEquals("queued", other.latest()?.status)
                assertEquals(null, publisher(owner = "another") { error("Unexpected network") }.latest())
                assertEquals(null, publisher(api = "https://other.invalid/") { error("Unexpected network") }.latest())
                assertFalse(reader.isCompleted)
                assertFalse(retry.isCompleted)
                resume.complete(Unit)
                assertEquals("queued", submission.await().status)
                assertEquals("queued", reader.await()?.status)
                assertEquals("pending_review", retry.await().status)
            }
        }
    }

    @Test fun confirmedBytesOnlyAndSeparateReceiptsForEveryAccount() = runBlocking {
        val requests = mutableListOf<BotMarketRequest>()
        val writer = publisher { requests += it; response(it) }
        val reviewed = prepared
        assertThrows(IllegalArgumentException::class.java) { runBlocking { writer.submit(reviewed, "stale") } }
        assertTrue(requests.isEmpty())
        assertEquals("queued", writer.submit(reviewed, reviewed.reviewDigest).status)
        assertEquals(listOf("/bots", "/bots/b1/versions", "/versions/v1/artifact", "/versions/v1/publish"),
            requests.map { it.path })
        assertEquals(4, requests.map { it.key }.toSet().size)
        assertArrayEquals(reviewed.bytes(), requests[2].archive)
        assertEquals(reviewed.sha256, requests[1].body!!.getString("sha256"))
        assertEquals("queued", publisher { error("Unexpected network") }.latest()?.status)
        assertEquals(null, publisher("another") { error("Unexpected network") }.latest())
        assertEquals("pending_review", writer.latest(refresh = true)?.status)
    }

    @Test fun changingAnyPublicExtraNeedsFreshConfirmationAndItsOwnVersionReceipt() = runBlocking {
        val requests = mutableListOf<BotMarketRequest>()
        var reviewed = BotMarketPackage.prepare(complete)
        var id = "v1"
        fun writer() = publisher { requests += it; response(it, reviewed, id) }
        assertEquals(id, writer().submit(reviewed, reviewed.reviewDigest).version)
        val changes = listOf(
            complete.copy(skills = complete.skills.map { it.copy(text = it.text + "\n") }),
            complete.copy(resources = complete.resources + "guide"),
            complete.copy(examples = complete.examples + "Proofread this."),
        )
        for ((index, change) in changes.withIndex()) {
            val previous = reviewed
            reviewed = BotMarketPackage.prepare(change)
            id = "v${index + 2}"
            val count = requests.size
            assertThrows(IllegalArgumentException::class.java) { runBlocking {
                writer().submit(reviewed, previous.reviewDigest)
            } }
            assertEquals(count, requests.size)
            assertEquals(id, writer().submit(reviewed, reviewed.reviewDigest).version)
            assertArrayEquals(reviewed.bytes(), requests.last { it.archive != null }.archive)
            assertEquals("pending_review", writer().submit(reviewed, reviewed.reviewDigest).status)
        }
        assertEquals(1, requests.count { it.path == "/bots" })
        assertEquals(4, requests.count { it.archive != null })
        assertEquals(4, requests.filter { it.path == "/bots/b1/versions" }.map { it.key }.toSet().size)
    }

    @Test fun ingestedReceiptsMustMatchTheReviewedManifestAndInventory() = runBlocking {
        val reviewed = BotMarketPackage.prepare(complete)
        publisher { response(it, reviewed) }.submit(reviewed, reviewed.reviewDigest)
        for (state in listOf("pending_review", "published", "rejected")) {
            for (digest in listOf(null, prepared.releaseDigest())) {
                val retry = publisher { request ->
                    if (request.path == "/bots/b1") return@publisher listing()
                    assertEquals("/versions/v1", request.path)
                    version(state, reviewed).put("releaseDigest", digest)
                }
                assertThrows(IllegalStateException::class.java) { runBlocking {
                    retry.submit(reviewed, reviewed.reviewDigest)
                } }
                assertEquals("queued", retry.latest()?.status)
            }
        }
    }

    @Test fun summaryOnlyChangeNeedsReviewAndDoesNotOverwriteDescriptionOrReupload() = runBlocking {
        val requests = mutableListOf<BotMarketRequest>()
        val changed = BotMarketPackage.prepare(draft.copy(summary = "New summary"))
        var current = listing()
        val writer = publisher { request ->
            requests += request
            when {
                request.path != "/bots/b1" -> response(request)
                request.listingRevision == null -> current
                else -> {
                    assertEquals(3L, request.listingRevision)
                    assertEquals(setOf("summary"), request.body!!.keys().asSequence().toSet())
                    assertEquals(changed.draft.summary, request.body.getString("summary"))
                    assertTrue(request.key!!.isNotBlank())
                    current = listing(changed.draft.summary, 4)
                    current
                }
            }
        }
        writer.submit(prepared, prepared.reviewDigest)
        val approval = assertThrows(BotListingApproval::class.java) { runBlocking {
            writer.submit(changed, changed.reviewDigest)
        } }.change
        assertEquals(draft.summary, approval.summary)
        assertEquals(changed.draft.summary, approval.newSummary)
        assertTrue(requests.none { it.listingRevision != null })
        assertEquals("v1", writer.submit(changed, changed.reviewDigest, approval).version)
        assertEquals("v1", writer.submit(changed, changed.reviewDigest).version)
        assertEquals(1, requests.count { it.listingRevision != null })
        assertEquals(1, requests.count { it.path == "/bots/b1/versions" })
        assertEquals(1, requests.count { it.archive != null })
    }

    @Test fun staleListingOrChangedConfirmationCannotSilentlyPatchOrPublish() = runBlocking {
        var current = listing()
        val updates = mutableListOf<BotMarketRequest>()
        val writer = publisher { request ->
            when {
                request.path != "/bots/b1" -> response(request)
                request.listingRevision == null -> current
                else -> {
                    updates += request
                    throw MarketException("REVISION_CONFLICT")
                }
            }
        }
        writer.submit(prepared, prepared.reviewDigest)
        val changed = BotMarketPackage.prepare(draft.copy(name = "New name"))
        val approval = assertThrows(BotListingApproval::class.java) { runBlocking {
            writer.submit(changed, changed.reviewDigest)
        } }.change
        for (snapshot in listOf(listing(revision = 4), listing("Concurrent update"), listing())) {
            current = snapshot
            assertEquals("REVISION_CONFLICT", assertThrows(MarketException::class.java) { runBlocking {
                writer.submit(changed, changed.reviewDigest, approval)
            } }.code)
        }
        assertEquals(3L, updates.single().listingRevision)
        assertEquals(setOf("name"), updates.single().body!!.keys().asSequence().toSet())
        current = listing().put("permissions", JSONObject().put("canEdit", false))
        assertThrows(IllegalStateException::class.java) { runBlocking {
            writer.submit(changed, changed.reviewDigest, approval)
        } }
        assertEquals(1, updates.size)
    }

    @Test fun lostAcknowledgementsReuseTheExactReleaseAndSkipAlreadyUploadedBytes() = runBlocking {
        val calls = mutableListOf<BotMarketRequest>()
        val reviewed = prepared
        var lost = true
        fun writer() = publisher { request ->
            calls += request
            when {
                request.path == "/bots/b1/versions" && lost -> { lost = false; throw IOException() }
                request.path == "/versions/v1/artifact" -> throw IOException()
                request.path == "/versions/v1" -> version("uploaded")
                else -> response(request)
            }
        }
        repeat(2) { assertThrows(IOException::class.java) { runBlocking { writer().submit(reviewed, reviewed.reviewDigest) } } }
        assertEquals("queued", writer().submit(reviewed, reviewed.reviewDigest).status)
        val versionCommands = calls.filter { it.path == "/bots/b1/versions" }
        assertEquals(2, versionCommands.size)
        assertEquals(versionCommands.first().key, versionCommands.last().key)
        assertEquals(1, calls.count { it.archive != null })
        assertEquals(1, calls.count { it.path == "/bots" })
    }

    @Test fun neverFollowUntrustedUploadPathsOrContinueAfterOwnerChanges() {
        val reviewed = prepared
        val writer = publisher { request ->
            if (request.path == "/bots") response(request)
            else version().apply { getJSONObject("upload").put("path", "https://elsewhere.invalid/artifact") }
        }
        assertThrows(IllegalStateException::class.java) { runBlocking { writer.submit(reviewed, reviewed.reviewDigest) } }
        var active = true
        var writes = 0
        val changed = publisher("another", verify = { check(active) }) {
            active = false
            writes++
            response(it)
        }
        assertThrows(IllegalStateException::class.java) { runBlocking { changed.submit(reviewed, reviewed.reviewDigest) } }
        assertEquals(1, writes)
    }

    @Test fun uploadRetriesNeverPublishUnverifiedBytes() {
        val reviewed = prepared
        val original = publisher { request ->
            if (request.archive != null) throw IOException()
            response(request)
        }
        assertThrows(IOException::class.java) { runBlocking { original.submit(reviewed, reviewed.reviewDigest) } }
        for (hash in listOf(null, "0".repeat(64))) {
            val retry = publisher { request ->
                if (request.path == "/bots/b1") return@publisher listing()
                assertEquals("/versions/v1", request.path)
                version("uploaded").put("sha256", hash)
            }
            assertThrows(IllegalStateException::class.java) { runBlocking { retry.submit(reviewed, reviewed.reviewDigest) } }
        }
    }
}
