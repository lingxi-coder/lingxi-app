package com.lingxi.code.project

import com.lingxi.code.model.SessionMode
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.file.Files

class BotMarketUpgradeTransactionTest {
    @get:Rule val temp = TemporaryFolder()
    private val root get() = temp.root.resolve("projects")
    private val installer = marketFileDigest("https://market.invalid/\naccount".toByteArray())
    private val oldSkills = mapOf("edit" to "Old text", "retain" to "Keep this.", "remove" to "Retired.")
    private val newSkills = mapOf("edit" to "新技能\r\n", "retain" to "Keep this.", "add" to "Run manually.")
    private fun release(version: String, skills: Map<String, String>) = PersonalBotMarketSource(
        "listing", version, marketFileDigest(version.toByteArray()), "1.0.0", "Custom",
        skills.map { (name, text) -> BotMarketSkill(name, marketFileDigest(text.toByteArray())) },
        listOf(BotMarketResource("notes", true)), listOf("Example for $version"),
    )

    private val old = release("v1", oldSkills)
    private val new = release("v2", newSkills)
    private fun profile(source: PersonalBotMarketSource) = PersonalBotProfile(
        description = "Local description", persona = "Role from ${source.versionId}", memory = "Personal memory",
        permissionMode = "acceptEdits", model = "local-model",
        skillNames = if (source == old) listOf("local", "market:edit", "market:retain") else listOf("local", "market:retain"),
        market = source.copy(resources = listOf(BotMarketResource("notes", true, "Private reference"))),
    )

    private fun files(source: PersonalBotMarketSource = new, owner: String? = installer,
                      authorized: () -> Boolean = { true }, read: (String) -> String = { it }): ReviewedBotFiles {
        val text = if (source == old) oldSkills else newSkills
        val reviewed = ReviewedBotFiles(source, "License ${source.versionId}", {
            ReviewedBotSkills(AutoCloseable {}) { read(text.getValue(it.name)) }
        }, authorized)
        return if (owner == null) reviewed else reviewed.withInstaller(owner)
    }

    private fun repo(path: File = root, writer: ProjectAtomicWriter = DefaultProjectAtomicWriter()) =
        ProjectRepository(path, writer = writer, userHome = temp.root.resolve("home"),
            projectsGuestRoot = "/home/mobile/projects", userHomeGuestPath = "/home/mobile")
    private fun install(owner: String? = installer) =
        repo().installPersonalBot("My local Bot", profile(old), files(old, owner)).record
    private fun packageDir(bot: ProjectRecord, path: File = root) = path.resolve("${bot.id}/$MARKET_PACKAGE_DIR")
    private fun journal(bot: ProjectRecord, path: File = root) = path.resolve(".market-upgrade-${bot.id}")

    private fun assertInstalled(bot: ProjectRecord, path: File = root, upgraded: Boolean = false) {
        val actual = repo(path).load().projects.single { it.record.id == bot.id }
        val version = if (upgraded) new else old
        assertEquals(profile(version).copy(revision = if (upgraded) 2 else 1), actual.record.personalBot)
        assertEquals(bot.name, actual.record.name)
        val pkg = packageDir(bot, path)
        assertEquals("License ${version.versionId}", pkg.resolve("LICENSE").readText())
        assertEquals(version.skills.map { it.name }.toSet(), pkg.resolve("skills").list()!!.toSet())
        for ((name, text) in if (upgraded) newSkills else oldSkills) {
            assertEquals(text, pkg.resolve("skills/$name/SKILL.md").readText())
        }
        assertFalse(journal(bot, path).exists())
    }

    @Test fun upgradePreservesTheLatestSessionWorkspaceAndSettingsAndOnlyChangesTheReviewedTree() {
        val bot = install()
        val repo = repo()
        repo.setActiveProject(bot.id)
        repo.recordStartedSession(bot.id, "session", "Test", SessionMode.Code, 1, transcriptPath = "/test.jsonl")
        val before = repo.project(bot.id)
        val notes = before.workspace.hostDirectory.resolve("notes.txt").apply { writeText("User file") }
        val sessionFile = root.resolve("${bot.id}/$PROJECT_SESSION_INDEX_FILE")
        val bytes = sessionFile.readBytes()
        val upgraded = repo.upgradePersonalBot(bot, profile(new), files())
        assertEquals(before.sessions, upgraded.sessions)
        assertEquals(before.workspace, upgraded.workspace)
        assertEquals("session", upgraded.record.lastActiveSessionId)
        assertEquals(bot.id, repo.load().activeProjectId)
        assertEquals("User file", notes.readText())
        assertArrayEquals(bytes, sessionFile.readBytes())
        assertInstalled(bot, upgraded = true)
        val receipt = packageDir(bot).resolve(MARKET_INSTALLATION_FILE).readText()
        assertFalse(receipt.contains("account") || receipt.contains("Private reference"))
        assertEquals(installer, JSONObject(receipt).getString("installer"))
        assertEquals(new.releaseDigest, JSONObject(receipt).getString("releaseDigest"))
        assertFalse(root.resolve("${bot.id}/$PROJECT_MANIFEST_FILE").readText().contains(installer))
        assertThrows(PersonalBotConflictException::class.java) { repo.upgradePersonalBot(bot, profile(new), files()) }
    }

    @Test fun oldInstallWithoutAnAccountReceiptBindsOnFirstUpgrade() {
        val bot = install(owner = null)
        assertFalse(packageDir(bot).resolve(MARKET_INSTALLATION_FILE).exists())
        val updated = repo().upgradePersonalBot(bot, profile(new), files()).record
        assertInstalled(bot, upgraded = true)
        val different = files(old, "a".repeat(64))
        assertThrows(IllegalStateException::class.java) { repo().upgradePersonalBot(updated,
            profile(old).copy(skillNames = listOf("local", "market:retain")), different) }
        assertInstalled(bot, upgraded = true)
    }

    @Test fun rejectsOtherInstallersSameVersionSwappedReviewsOrExpandedLocalPrivileges() {
        val bot = install()
        val repo = repo()
        for (release in listOf(new.copy(listingId = "other"), new.copy(versionId = old.versionId),
            new.copy(releaseDigest = old.releaseDigest))) {
            assertThrows(IllegalArgumentException::class.java) {
                repo.upgradePersonalBot(bot, profile(release), files(release))
            }
        }
        assertThrows(IllegalStateException::class.java) { repo.upgradePersonalBot(bot, profile(new), files(owner = "f".repeat(64))) }
        assertThrows(IllegalArgumentException::class.java) { repo.upgradePersonalBot(bot, profile(new), files(owner = null)) }
        val next = profile(new)
        for (candidate in listOf(next.copy(model = "changed"), next.copy(permissionMode = "auto"),
            next.copy(memory = ""), next.copy(description = "remote"), next.copy(skillNames = listOf("local", "market:edit")),
            next.copy(skillNames = listOf("local", "market:add")), next.copy(skillNames = emptyList()),
            next.copy(market = new.copy(examples = listOf("different"))),
            next.copy(market = new.copy(resources = listOf(BotMarketResource("notes", true, "injected")))))) {
            assertThrows(IllegalArgumentException::class.java) { repo.upgradePersonalBot(bot, candidate, files()) }
        }
        assertInstalled(bot)
    }

    @Test fun refusesUnknownFilesLocalChangesAndLinksWithoutOverwritingUserData() {
        val bot = install()
        val pkg = packageDir(bot)
        val external = temp.newFile().apply { writeText("Old text") }
        fun rejects() {
            assertThrows(IllegalStateException::class.java) { repo().upgradePersonalBot(bot, profile(new), files()) }
            assertEquals(bot, repo().project(bot.id).record)
            assertFalse(journal(bot).exists())
        }
        for (path in listOf("mine.txt", "skills/edit/extra", "skills/unknown")) {
            val userFile = pkg.resolve(path).apply { writeText("User file") }
            rejects()
            assertEquals("User file", userFile.readText())
            assertTrue(userFile.delete())
        }
        for (path in listOf("skills/edit/SKILL.md", "LICENSE")) {
            val file = pkg.resolve(path)
            val original = file.readText()
            file.writeText("User changes")
            rejects()
            assertEquals("User changes", file.readText())
            assertTrue(file.delete())
            Files.createSymbolicLink(file.toPath(), external.toPath())
            rejects()
            assertTrue(Files.isSymbolicLink(file.toPath()))
            Files.delete(file.toPath())
            file.writeText(original)
        }
        assertEquals("Old text", external.readText())
        assertInstalled(bot)
    }

    @Test fun revocationDuringPreparationOrAtTheManifestCommitRestoresTheOriginalPackage() {
        val bot = install()
        val repo = repo()
        var active = true
        val revoked = files(authorized = { active }) { active = false; it }
        assertThrows(IllegalStateException::class.java) { repo.upgradePersonalBot(bot, profile(new), revoked) }
        assertInstalled(bot)
        val late = files(authorized = { !journal(bot).resolve("previous").exists() })
        assertThrows(IllegalStateException::class.java) { repo.upgradePersonalBot(bot, profile(new), late) }
        assertInstalled(bot)
        assertThrows(IllegalArgumentException::class.java) {
            repo.upgradePersonalBot(bot, profile(new), files { "Corrupt" })
        }
        assertInstalled(bot)
    }

    @Test fun manifestWriterFailureRollsBackUnlessTheAtomicRenameAlreadyCommitted() {
        val bot = install()
        val before = repo(writer = ProjectAtomicWriter { _, _, _ -> throw IOException("before rename") })
        assertThrows(IOException::class.java) { before.upgradePersonalBot(bot, profile(new), files()) }
        assertInstalled(bot)
        val after = repo(writer = ProjectAtomicWriter { target, text, validate ->
            DefaultProjectAtomicWriter().write(target, text, validate)
            throw IOException("after rename")
        })
        assertEquals(2L, after.upgradePersonalBot(bot, profile(new), files()).record.personalBot!!.revision)
        assertInstalled(bot, upgraded = true)
    }

    @Test fun rechecksTheExpectedRecordAndTheLiveTreeAfterReadingReviewedFiles() {
        val bot = install()
        val repo = repo()
        val user = packageDir(bot).resolve("mine.txt")
        assertThrows(IllegalStateException::class.java) {
            repo.upgradePersonalBot(bot, profile(new), files { user.writeText("User work"); it })
        }
        assertEquals("User work", user.readText())
        assertTrue(user.delete())
        assertInstalled(bot)
        val manifest = root.resolve("${bot.id}/$PROJECT_MANIFEST_FILE")
        val changed = JSONObject(manifest.readText()).put("name", "Renamed").toString()
        assertThrows(PersonalBotConflictException::class.java) {
            repo.upgradePersonalBot(bot, profile(new), files { manifest.writeText(changed); it })
        }
        assertEquals("Renamed", repo.project(bot.id).record.name)
        assertInstalled(bot.copy(name = "Renamed"))
    }

    @Test fun processDeathDuringStagingEitherDirectoryMoveAndManifestCommitRecoversIdempotently() {
        val bot = install()
        repo().recordStartedSession(bot.id, "session", "Test", SessionMode.Code, 1, transcriptPath = "/test.jsonl")
        val staging = temp.newFolder()
        val renamed = temp.newFolder()
        val committed = temp.newFolder()
        var captured = false
        val files = files {
            if (!captured) { root.copyRecursively(staging); captured = true }
            it
        }
        repo(writer = ProjectAtomicWriter { target, text, validate ->
            root.copyRecursively(renamed)
            DefaultProjectAtomicWriter().write(target, text, validate)
            root.copyRecursively(committed)
        }).upgradePersonalBot(bot, profile(new), files)
        // The old directory is already in the journal and the new one is still staged.
        val between = temp.newFolder()
        renamed.copyRecursively(between)
        assertTrue(packageDir(bot, between).renameTo(journal(bot, between).resolve(MARKET_PACKAGE_DIR)))
        for (snapshot in listOf(staging, between, renamed, committed)) repeat(2) {
            assertInstalled(bot, snapshot, snapshot == committed)
            assertEquals("session", repo(snapshot).project(bot.id).sessions.single().sessionId)
        }
    }

    @Test fun recoveryRequiresOwnershipOfBothTreesAndNeverDeletesUnknownFiles() {
        val bot = install()
        val before = temp.newFolder()
        val after = temp.newFolder()
        repo(writer = ProjectAtomicWriter { target, text, validate ->
            root.copyRecursively(before)
            DefaultProjectAtomicWriter().write(target, text, validate)
            root.copyRecursively(after)
        }).upgradePersonalBot(bot, profile(new), files())
        val backup = journal(bot, before).resolve("previous")
        val marker = backup.listFiles()!!.single { it.name.startsWith(".swap-") }
        val owned = marker.readBytes()
        marker.writeText("wrong role")
        assertTrue(repo(before).load().projects.isEmpty())
        assertEquals("Old text", backup.resolve("skills/edit/SKILL.md").readText())
        assertEquals(newSkills.getValue("edit"), packageDir(bot, before).resolve("skills/edit/SKILL.md").readText())
        marker.writeBytes(owned)
        assertInstalled(bot, before)

        val unexpected = journal(bot, after).resolve("previous/notes.md").apply { writeText("Keep") }
        repeat(2) {
            assertEquals(new, repo(after).load().projects.single().record.personalBot!!.market!!.withoutGrants())
            assertEquals("Keep", unexpected.readText())
        }
        assertTrue(unexpected.delete())
        assertInstalled(bot, after, upgraded = true)
    }
}
