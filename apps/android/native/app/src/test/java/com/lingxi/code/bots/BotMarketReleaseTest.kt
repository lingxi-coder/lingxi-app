package com.lingxi.code.bots

import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.DefaultProjectAtomicWriter
import com.lingxi.code.project.PROJECT_MANIFEST_FILE
import com.lingxi.code.project.PROJECTS_INDEX_FILE
import com.lingxi.code.project.ProjectAtomicWriter
import com.lingxi.code.project.ProjectCatalogUnavailableException
import com.lingxi.code.project.PersonalBotProblem
import com.lingxi.code.project.ProjectRepository
import com.lingxi.code.project.ReviewedBotFiles
import com.lingxi.code.project.ReviewedBotSkills
import kotlinx.coroutines.runBlocking
import org.apache.commons.compress.archivers.zip.ZipFile
import org.apache.commons.compress.utils.SeekableInMemoryByteChannel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class BotMarketReleaseTest {
    @get:Rule val temp = TemporaryFolder()
    private val projects get() = File(temp.root, "projects")
    private fun repository(root: File = projects, writer: ProjectAtomicWriter = DefaultProjectAtomicWriter()) =
        ProjectRepository(root, writer = writer, userHome = File(temp.root, "home"),
            projectsGuestRoot = "/home/mobile/.custom-workspaces/projects", userHomeGuestPath = "/home/mobile")

    private val skill = "\uFEFF---\r\nname: demo\r\n---\r\nKeep this text exactly.\r\n"
    private val license = "License text\n"
    private val skillPath = "skills/demo/SKILL.md"

    /** Rebuild every outer digest so invalid inner declarations must fail independently. */
    private fun fixture(
        mutation: (JSONObject) -> Unit = {},
        mutateArchive: (MutableMap<String, String>) -> Unit = {},
        mutateBytes: (ByteBuffer) -> Unit = {},
        skillText: String = skill,
        skillCount: Int = 1,
    ): Pair<JSONObject, ByteArray> {
        val base = BotMarketPackage.prepare(BotMarketDraft("Writer", "Summary", "Check facts.",
            license = "Custom", licenseText = license))
        val manifest = JSONObject(base.manifest)
        val files = linkedMapOf("persona.md" to "Check facts.", "LICENSE" to license)
        fun metadata(path: String, content: String) = JSONObject().put("path", path)
            .put("sizeBytes", content.toByteArray().size).put("sha256", botMarketHash(content.toByteArray()))
        repeat(skillCount) { index ->
            val path = if (index == 0) skillPath else "skills/demo$index/SKILL.md"
            val text = if (index == 0) skillText else "$skillText$index"
            files[path] = text
            manifest.getJSONArray("files").put(metadata(path, text))
            manifest.getJSONArray("skills").put(JSONObject().put("path", path))
        }
        manifest.getJSONArray("resources").put(JSONObject().put("id", "reference").put("binding", "installer").put("required", true))
        manifest.getJSONArray("capabilities").put(JSONObject().put("tool", "shared_resource.search")
            .put("operations", JSONArray().put("read")))
        manifest.getJSONArray("examples").put("Review this report.")
        mutation(manifest)
        files["lingxi-bot.json"] = botCanonical(manifest)
        val inventory = JSONArray()
        files.toSortedMap().forEach { (path, text) -> inventory.put(metadata(path, text).put("executable", false)) }
        mutateArchive(files)
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { archive ->
            files.forEach { (name, text) ->
                archive.putNextEntry(ZipEntry(name))
                archive.write(text.toByteArray())
                archive.closeEntry()
            }
        }
        val bytes = out.toByteArray()
        mutateBytes(ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN))
        val hash = botMarketHash(bytes)
        val digest = botMarketHash(botCanonical(JSONObject().put("schema", 1).put("artifactSha256", hash)
            .put("manifest", manifest).put("files", inventory).put("dependencies", JSONArray())).toByteArray())
        return JSONObject().put("id", "release1").put("appId", "listing1").put("schema", 3)
            .put("resourceKind", "bot").put("publishedAt", "2026-01-01").put("format", "zip")
            .put("downloadPath", "/api/v3/bots/listing1/versions/release1/download")
            .put("sizeBytes", bytes.size).put("manifest", manifest).put("files", inventory)
            .put("dependencies", JSONArray()).put("sha256", hash).put("releaseDigest", digest) to bytes
    }

    private fun verify(sample: Pair<JSONObject, ByteArray> = fixture()) = runBlocking {
        checkedBotRelease("listing1", "release1", "Summary", sample.first).verify(sample.second)
    }

    private fun countedRelease(count: Int, channels: MutableList<SeekableInMemoryByteChannel>): VerifiedBotRelease {
        val sample = fixture(skillCount = count)
        return VerifiedBotRelease(verify(sample).release) {
            val channel = SeekableInMemoryByteChannel(sample.second)
            channels += channel
            ZipFile.builder().setSeekableByteChannel(channel).setUseUnicodeExtraFields(false).get()
        }
    }

    @Test fun eachInstallOpensAndClosesOneArchiveForAllSkills() {
        for (count in listOf(10, 50, 100)) {
            val channels = mutableListOf<SeekableInMemoryByteChannel>()
            val files = countedRelease(count, channels).draft { true }.install!!
            assertFalse(channels.single().isOpen)
            repeat(2) { attempt ->
                val root = temp.newFolder()
                files.install(root)
                assertEquals(attempt + 2, channels.size)
                assertTrue(channels.none { it.isOpen })
                assertEquals(count, files.source.skills.size)
                files.source.skills.forEachIndexed { index, row ->
                    val expected = if (index == 0) skill else "$skill$index"
                    assertEquals(expected, File(root, "market-package/${row.path}").readText())
                }
            }
        }
    }

    @Test fun revocationBetweenSkillsClosesTheArchiveAndRollsBackTheProject() {
        val channels = mutableListOf<SeekableInMemoryByteChannel>()
        var skillChecks = 0
        val form = countedRelease(10, channels).draft {
            !channels.any { it.isOpen } || ++skillChecks < 2
        }
        val repo = repository()
        assertThrows(IllegalStateException::class.java) { repo.installPersonalBot(form.name, form.profile, form.install!!) }
        assertEquals(2, skillChecks)
        assertEquals(2, channels.size)
        assertTrue(channels.none { it.isOpen })
        assertTrue(repo.load().projects.isEmpty())
        assertTrue(projects.listFiles()!!.none { it.isDirectory })
    }

    @Test fun explicitInstallRetainsExactSkillBytesAndScopesRevocableReferenceTextToTheProject() {
        val verified = verify()
        val draft = verified.draft { true }
        val source = draft.profile.market!!
        assertEquals("market:demo", source.skills.single().command)
        assertEquals(emptyList<String>(), draft.profile.skillNames)
        assertEquals(listOf("Review this report."), source.examples)
        assertNull(source.resources.single().text)
        assertFalse(projects.exists())
        val repo = repository()
        assertThrows(IllegalArgumentException::class.java) { repo.createPersonalBot(draft.name, draft.profile) }
        val bot = repo.installPersonalBot(draft.name, draft.profile, draft.install!!)
        val id = bot.record.id
        val packageRoot = File(projects, "$id/market-package")
        assertEquals(skill, File(packageRoot, skillPath).readText())
        assertEquals(license, File(packageRoot, "LICENSE").readText())
        assertTrue(bot.workspace.hostDirectory.listFiles()!!.isEmpty())
        val granted = source.copy(resources = listOf(source.resources.single().copy(text = "Summary owned by installer")))
        val edit = repo.updatePersonalBot(bot.record, "Changed", draft.profile.copy(
            market = granted, skillNames = listOf("market:demo"), persona = "New persona"))
        assertEquals(granted, repository().project(id).record.personalBot!!.market)
        val revoked = repo.updatePersonalBot(edit.record, "Changed", edit.record.personalBot!!.copy(market = source))
        assertNull(repository().project(id).record.personalBot!!.market!!.resources.single().text)
        assertTrue(verified.text(skillPath) == skill)
        val unrelated = temp.newFolder("external")
        val external = File(unrelated, "keep.txt").apply { writeText("Retain") }
        Files.createSymbolicLink(File(packageRoot, "external").toPath(), unrelated.toPath())
        val userFile = File(bot.workspace.hostDirectory, "data").apply { writeText("User work") }
        repo.removePersonalBot(revoked.record)
        assertFalse(packageRoot.exists())
        assertEquals("Retain", external.readText())
        assertEquals("User work", userFile.readText())
        assertNull(repository().project(id).record.personalBot)
    }

    // Capture the exact on-disk state on either side of a real atomic write.
    // Recover in independent roots so the original call's catch/finally cannot
    // roll back the simulated process death.
    private fun snapshotWriter(name: String, before: File, after: File) = ProjectAtomicWriter { target, text, validate ->
        if (target.name == name) projects.copyRecursively(before)
        DefaultProjectAtomicWriter().write(target, text, validate)
        if (target.name == name) projects.copyRecursively(after)
    }

    private fun ReviewedBotFiles.transformSkills(transform: (String) -> String) =
        ReviewedBotFiles(source, licenseText, {
            val reader = openSkills()
            ReviewedBotSkills(reader) { transform(reader.read(it)) }
        }, authorized)

    @Test fun interruptedInstallIsStagedUntilTheProjectIndexCommits() {
        val existing = repository().createInternal("Existing", SessionMode.Code)
        val staged = temp.newFolder()
        val renamed = temp.newFolder()
        val committed = temp.newFolder()
        val form = verify().draft { true }
        val files = form.install!!
        val captured = files.transformSkills {
            projects.copyRecursively(staged)
            it
        }
        val installed = repository(writer = snapshotWriter(PROJECTS_INDEX_FILE, renamed, committed))
            .installPersonalBot(form.name, form.profile, captured)
        val id = installed.record.id
        assertFalse(File(staged, id).exists())
        assertTrue(File(renamed, "$id/market-package/$skillPath").isFile)
        for (interrupted in listOf(staged, renamed, committed)) {
            val expected = if (interrupted == committed) setOf(existing.record.id, id) else setOf(existing.record.id)
            repeat(2) {
                val repo = repository(interrupted)
                assertEquals(expected, repo.load().projects.map { it.record.id }.toSet())
                assertEquals(expected, repo.knownProjectIds())
                assertEquals(expected, interrupted.listFiles()!!.filter { it.isDirectory }.map { it.name }.toSet())
            }
            repository(interrupted).createInternal("Next", SessionMode.Code)
        }
        assertEquals(skill, File(committed, "$id/market-package/$skillPath").readText())
    }

    @Test fun recoveryDoesNotDeleteAnUnmarkedReplacementStageOrFollowLinks() {
        val draft = verify().draft { true }
        val interrupted = temp.newFolder()
        val files = draft.install!!
        val captured = files.transformSkills {
            projects.copyRecursively(interrupted)
            it
        }
        repository().installPersonalBot(draft.name, draft.profile, captured)
        val stage = File(interrupted.listFiles()!!.single { it.isDirectory }, "staged")
        val holder = temp.newFolder()
        assertTrue(stage.renameTo(File(holder, "owned")))
        assertTrue(stage.mkdir())
        val file = File(stage, "unrelated").apply { writeText("preserve") }
        assertTrue(repository(interrupted).load().projects.isEmpty())
        assertEquals("preserve", file.readText())
        assertTrue(stage.renameTo(File(holder, "unmarked")))
        Files.createSymbolicLink(stage.toPath(), File(holder, "owned").toPath())
        assertTrue(repository(interrupted).load().projects.isEmpty())
        assertTrue(Files.isSymbolicLink(stage.toPath()))
        assertTrue(File(holder, "owned/market-package/LICENSE").isFile)
    }

    @Test fun unindexedProjectRequiresMatchingOwnershipAndAnUnusedWorkspaceToRollBack() {
        repository().load()
        val interrupted = temp.newFolder()
        val draft = verify().draft { true }
        val installed = repository(writer = snapshotWriter(PROJECTS_INDEX_FILE, interrupted, temp.newFolder()))
            .installPersonalBot(draft.name, draft.profile, draft.install!!)
        val id = installed.record.id
        val project = File(interrupted, id)
        val user = File(project, "workspace/preserve").apply { writeText("user file") }
        assertThrows(ProjectCatalogUnavailableException::class.java) { repository(interrupted).load() }
        assertEquals("user file", user.readText())
        assertTrue(user.delete())
        val marker = project.listFiles()!!.single { it.name.startsWith(".market-transaction-") }
        val decoy = temp.newFile().apply { writeBytes(marker.readBytes()) }
        assertTrue(marker.delete())
        Files.createSymbolicLink(marker.toPath(), decoy.toPath())
        assertThrows(ProjectCatalogUnavailableException::class.java) { repository(interrupted).load() }
        assertTrue(File(project, "market-package/$skillPath").isFile)
        assertTrue(decoy.isFile)
    }

    @Test fun removalRecoversOnEitherSideOfTheManifestCommitAndKeepsSessions() {
        val repo = repository()
        val draft = verify().draft { true }
        val installed = repo.installPersonalBot(draft.name, draft.profile, draft.install!!)
        val id = installed.record.id
        File(installed.workspace.hostDirectory, "notes.txt").writeText("preserve")
        repo.recordStartedSession(id, "session", "Test", SessionMode.Code, 1, transcriptPath = "/test.jsonl")
        val before = temp.newFolder()
        val after = temp.newFolder()
        repository(writer = snapshotWriter(PROJECT_MANIFEST_FILE, before, after)).removePersonalBot(repo.project(id).record)
        assertTrue(File(after, "$id/market-package").isDirectory)
        for (interrupted in listOf(before, after)) {
            repeat(2) {
                val retained = repository(interrupted).load().projects.single()
                assertEquals("session", retained.sessions.single().sessionId)
                assertEquals("preserve", File(retained.workspace.hostDirectory, "notes.txt").readText())
                assertEquals(interrupted == before, retained.record.personalBot != null)
                assertEquals(interrupted == before, File(interrupted, "$id/market-package/$skillPath").isFile)
                assertEquals(listOf(id), interrupted.listFiles()!!.filter { it.isDirectory }.map { it.name })
            }
        }
    }

    @Test fun interruptedLastDirectoryRemovalDoesNotLeaveAPermanentCleanupNotice() {
        val draft = verify().draft { true }
        val installed = repository().installPersonalBot(draft.name, draft.profile, draft.install!!)
        val committed = temp.newFolder()
        repository(writer = snapshotWriter(PROJECT_MANIFEST_FILE, temp.newFolder(), committed))
            .removePersonalBot(installed.record)
        val journal = committed.listFiles()!!.single { it.name.startsWith(".market-transaction-") }
        val staging = File(journal, "staged")
        val pkg = File(committed, "${installed.record.id}/market-package")
        assertTrue(pkg.renameTo(File(temp.newFolder(), "retired")))
        assertTrue(staging.mkdir())
        val reader = repository(committed)
        repeat(2) {
            val state = reader.load()
            assertNull(state.errorMessage)
            assertNull(state.projects.single().record.personalBot)
            assertFalse(journal.exists())
        }
    }

    @Test fun deferredPackageCleanupIsSeparateFromSuccessfulRemovalAndDoesNotFreezeProjects() {
        val draft = verify().draft { true }
        val installed = repository().installPersonalBot(draft.name, draft.profile, draft.install!!)
        val id = installed.record.id
        lateinit var blocker: File
        val writer = ProjectAtomicWriter { target, text, validate ->
            DefaultProjectAtomicWriter().write(target, text, validate)
            if (target.name == PROJECT_MANIFEST_FILE) {
                val journal = projects.listFiles()!!.single { it.name.startsWith(".market-transaction-") }
                blocker = File(journal, "staged").apply { writeText("do not remove") }
            }
        }
        repository(writer = writer).removePersonalBot(installed.record)
        val pending = repository().load()
        assertFalse(pending.storageUnavailable)
        assertNotNull(pending.errorMessage)
        assertNull(pending.projects.single().record.personalBot)
        assertTrue(File(projects, "$id/market-package").isDirectory)
        assertEquals("do not remove", blocker.readText())
        repository().recordStartedSession(id, "new-session", "Test", SessionMode.Code, 1, transcriptPath = "/test.jsonl")
        assertTrue(blocker.delete())
        val cleaned = repository().load()
        assertNull(cleaned.errorMessage)
        assertFalse(File(projects, "$id/market-package").exists())
        assertEquals("new-session", cleaned.projects.single().sessions.single().sessionId)
    }

    @Test fun packageMetadataCannotBeReplacedByNormalEditsAndGrantsAreBounded() {
        val form = verify().draft { true }
        val source = form.profile.market!!
        assertEquals(PersonalBotProblem.InvalidSkills, form.profile.copy(skillNames = null).validationError("Writer"))
        assertEquals(PersonalBotProblem.InvalidSkills,
            form.profile.copy(skillNames = listOf("market:other")).validationError("Writer"))
        assertNull(form.profile.copy(skillNames = listOf("market:demo")).validationError("Writer"))
        fun validation(text: String, count: Int = 1) = form.profile.copy(market = source.copy(
            resources = List(count) { source.resources.single().copy(id = "r$it", text = text) })).validationError("Writer")
        assertNull(validation("a".repeat(16 * 1024), 4))
        assertEquals(PersonalBotProblem.InvalidResources, validation("a".repeat(16 * 1024), 5))
        assertEquals(PersonalBotProblem.InvalidResources, validation("文".repeat(5500)))
        assertEquals(PersonalBotProblem.InvalidResources, validation("a\u0000"))
        val repo = repository()
        val record = repo.installPersonalBot(form.name, form.profile, form.install!!).record
        assertThrows(IllegalArgumentException::class.java) {
            repo.updatePersonalBot(record, "Edited", form.profile.copy(market = source.copy(listingId = "other")))
        }
        assertThrows(IllegalArgumentException::class.java) { repo.updatePersonalBot(record, "Edited", form.profile.copy(market = null)) }
        assertEquals(source, repo.project(record.id).record.personalBot!!.market)
    }

    @Test fun missingOrModifiedFilesAndUnexpectedZipEntriesAreRejectedEvenAfterArchiveRehashing() {
        val changes = listOf<(MutableMap<String, String>) -> Unit>(
            { it[skillPath] = "Changed" }, { it.remove("LICENSE") },
            { it["extra.txt"] = "Extra" }, { it["../outside.md"] = "Outside" },
            { it["lingxi-bot.json"] = "{}" }, { it["skills/DEMO/SKILL.md"] = "Duplicate" },
        )
        changes.forEach { assertThrows(Exception::class.java) { verify(fixture(mutateArchive = it)) } }
        assertThrows(Exception::class.java) { verify(fixture(skillText = "sessionId: private")) }
        assertThrows(Exception::class.java) { verify(fixture(skillText = "bad\u0000text")) }
        assertThrows(Exception::class.java) { verify(fixture(skillText = "\uFEFF \r\n")) }
    }

    @Test fun installerReferencesDoNotRequireGrantingASearchTool() {
        val result = verify(fixture(mutation = { it.put("capabilities", JSONArray()) }))
        val resource = result.draft { true }.profile.market!!.resources.single()
        assertTrue(resource.required)
        assertNull(resource.text)
    }

    @Test fun exampleLimitUsesMarketUtf16Units() {
        fun sample(text: String) = fixture(mutation = { it.put("examples", JSONArray().put(text)) })
        val example = "文".repeat(2_000)
        assertEquals(example, verify(sample(example)).draft { true }.profile.market!!.examples.single())
        assertThrows(Exception::class.java) { verify(sample(example + "字")) }
    }

    @Test fun manifestCannotCreateBindingsOrAddUnapprovedTools() {
        val changes = listOf<(JSONObject) -> Unit>(
            { it.getJSONArray("resources").getJSONObject(0).put("text", "Injected") },
            { it.getJSONArray("resources").getJSONObject(0).put("binding", "owner") },
            { it.getJSONArray("resources").getJSONObject(0).put("id", "../other") },
            { it.getJSONArray("capabilities").getJSONObject(1).put("operations", JSONArray().put("write")) },
            { it.getJSONArray("capabilities").getJSONObject(1).put("tool", "shell") },
            { it.getJSONArray("skills").getJSONObject(0).put("path", "skills/../SKILL.md") },
            { it.getJSONArray("skills").put(it.getJSONArray("skills").getJSONObject(0)) },
            { it.getJSONObject("runtime").put("memberClients", JSONArray().put("ios")) },
            { it.put("permissionMode", "auto") },
        )
        changes.forEach { assertThrows(Exception::class.java) { verify(fixture(mutation = it)) } }
    }

    @Test fun encryptedExecutableAndAmbiguousHeadersAreRejectedBeforeCreatingAnyFiles() {
        fun central(bytes: ByteBuffer) = bytes.getInt(bytes.capacity() - 6)
        val mutations = listOf<(ByteBuffer) -> Unit>(
            { it.putShort(it.capacity() - 12, 4001) },
            { it.put(30, 'z'.code.toByte()) },
            { it.putShort(6, 1) },
            { it.putShort(central(it) + 40, 0xa000.toShort()) },
            { it.putShort(central(it) + 40, 0x81c0.toShort()) },
        )
        mutations.forEach { assertThrows(Exception::class.java) { verify(fixture(mutateBytes = it)) } }
        assertFalse(projects.exists())
    }

    @Test fun changedAccountOrAlteredSkillRollsBackTheWholeProject() {
        val repo = repository()
        var active = true
        val form = verify().draft { active }
        val reviewed = form.install!!
        for (files in listOf(
            reviewed.transformSkills { "Replaced" },
            reviewed.transformSkills { active = false; it },
        )) {
            assertThrows(Exception::class.java) { repo.installPersonalBot(form.name, form.profile, files) }
            assertTrue(repo.load().projects.isEmpty())
            assertTrue(projects.listFiles()!!.none { it.isDirectory })
        }
    }
}
