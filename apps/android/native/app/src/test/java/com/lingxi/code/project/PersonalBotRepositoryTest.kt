package com.lingxi.code.project

import com.lingxi.code.model.SessionMode
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class PersonalBotRepositoryTest {
    @get:Rule val temp = TemporaryFolder()

    private val projects get() = File(temp.root, "projects")
    private fun repository() = ProjectRepository(
        projectsRoot = projects, userHome = File(temp.root, "home"),
        projectsGuestRoot = "/home/mobile/.custom-workspaces/projects", userHomeGuestPath = "/home/mobile",
    )

    @Test fun accessDoesNotLeakAcrossProjectsAndIsRevokedOnEdit() {
        val scope = BotAccess(localApps = listOf(BotAppGrant("app:notes", 4)),
            datasets = listOf(BotDatasetGrant("notes", write = true)), account = "alice")
        val profile = PersonalBotProfile(botAccess = scope)
        val first = repository().createPersonalBot("Review", profile).record
        val peer = repository().createPersonalBot("Review", PersonalBotProfile()).record
        assertNull(repository().project(peer.id).record.personalBot?.botAccess)
        assertEquals(scope, repository().project(first.id).record.personalBot?.botAccess)
        repository().updatePersonalBot(first, first.name, profile.copy(botAccess = null))
        val after = repository().project(first.id).record.personalBot!!
        assertNull(after.botAccess)
        assertEquals(first.personalBot!!.revision + 1, after.revision)
    }

    @Test fun privateSkillsAndSourcePolicyRoundTripWithoutBroadeningOldProfiles() {
        val source = repository().createPersonalBot("Source", PersonalBotProfile()).record
        assertNull(source.personalBot!!.delegationSources)
        val skill = BotPrivateSkill("review", "SKILL\n! literal", "a".repeat(64))
        val profile = PersonalBotProfile(privateSkills = listOf(skill), skillNames = listOf(skill.command),
            delegationSources = listOf(source.id), voice = BotVoice("voice", "system", voice = "local", rate = 0.9))
        val target = repository().createPersonalBot("Target", profile).record
        fun reloaded() = repository().load().projects.single { it.record.id == target.id }.record.personalBot
        assertEquals(profile, reloaded())
        val updated = profile.changePrivateSkill(skill, null).copy(delegationSources = emptyList())
        repository().updatePersonalBot(target, "Target", updated)
        assertEquals(updated.copy(revision = 2), reloaded())
        assertFalse(reloaded()!!.permitsDelegation(source.id))
    }

    private fun manifest(id: String) = File(projects, "$id/$PROJECT_MANIFEST_FILE")

    @Test fun creationPreservesSelectionAndUsesDistinctBrandedWorkspacesEvenForEqualNames() {
        val repo = repository()
        val old = repo.createInternal("Project", SessionMode.Chat)
        repo.setActiveProject(old.record.id)
        val draft = PersonalBotProfile("  Review ", " Check\n", "Remember  ", " cloud/model ", "auto", 90)
        val first = repo.createPersonalBot("  Bot  ", draft)
        val second = repo.createPersonalBot("Bot", PersonalBotProfile())
        val state = repository().load()
        assertEquals(old.record.id, state.activeProjectId)
        assertFalse(JSONObject(manifest(old.record.id).readText()).has("personalBot"))
        assertEquals(first, state.projects.single { it.record.id == first.record.id })
        assertNotEquals(first.workspace.hostPath, second.workspace.hostPath)
        assertEquals("/home/mobile/.custom-workspaces/projects/${first.record.id}/workspace", first.workspace.guestPath)
        assertEquals(setOf(SessionMode.Code), first.record.visibleModes)
        assertEquals("Bot", first.record.name)
        assertEquals(draft.copy(description = "Review", model = "cloud/model", revision = 1), first.record.personalBot)
        assertEquals(PersonalBotProfile(), second.record.personalBot)
    }

    @Test fun editMergesSessionChangesAndRemovalLeavesHistoryAndFilesInPlace() {
        val repo = repository()
        val original = repo.createPersonalBot("Reviewer", PersonalBotProfile(persona = "Inspect"))
        val id = original.record.id
        val file = File(original.workspace.hostDirectory, "notes.txt").apply { writeText("Retain") }
        File(original.workspace.hostDirectory, "src").mkdir()
        val path = "/guest/review.jsonl"
        val cwd = original.record.directory + "/src"
        repo.recordStartedSession(id, "session", "Review", SessionMode.Code, initialMessageCount = 1, transcriptPath = path)
        repo.recordWorkspace(id, SessionWorkspaceState("session", cwd, original.record.directory, listOf(cwd), path))
        val updated = repo.updatePersonalBot(original.record, " Renamed ", PersonalBotProfile(memory = "New", revision = 7))
        assertEquals("Renamed", updated.record.name)
        assertEquals(PersonalBotProfile(memory = "New", revision = 2), updated.record.personalBot)
        assertEquals("session", updated.record.lastActiveSessionId)
        assertEquals(cwd, updated.sessions.single().workspaceDirectory)
        assertEquals(original.workspace, updated.workspace)
        assertThrows(PersonalBotConflictException::class.java) {
            repo.updatePersonalBot(original.record, "Stale", PersonalBotProfile())
        }
        assertThrows(PersonalBotConflictException::class.java) { repo.removePersonalBot(original.record) }
        assertEquals(updated, repository().project(id))
        repo.removePersonalBot(updated.record)
        val retained = repository().project(id)
        assertNull(retained.record.personalBot)
        assertFalse(JSONObject(manifest(id).readText()).has("personalBot"))
        assertEquals(updated.sessions, retained.sessions)
        assertEquals("Retain", file.readText())
        assertThrows(PersonalBotConflictException::class.java) {
            repo.updatePersonalBot(updated.record, "Restore", PersonalBotProfile())
        }
    }

    @Test fun normalProjectUpdatesCannotInstallOrReplaceABot() {
        val repo = repository()
        val ordinary = repo.createInternal("Ordinary", SessionMode.Code)
        val bot = repo.createPersonalBot("Bot", PersonalBotProfile())
        assertThrows(PersonalBotConflictException::class.java) {
            repo.updatePersonalBot(ordinary.record, "Converted", PersonalBotProfile())
        }
        assertThrows(IllegalArgumentException::class.java) {
            repo.updateProject(ordinary.record.copy(personalBot = bot.record.personalBot))
        }
        assertThrows(IllegalArgumentException::class.java) {
            repo.updateProject(bot.record.copy(personalBot = null))
        }
        assertEquals(ordinary, repository().project(ordinary.record.id))
        assertEquals(bot, repository().project(bot.record.id))
    }

    @Test fun automaticSkillChoicesRoundTripWithoutWideningAnEmptySelection() {
        val repo = repository()
        val original = repo.createPersonalBot("Bot", PersonalBotProfile()).record
        fun profileJson() = JSONObject(manifest(original.id).readText()).getJSONObject("personalBot")
        assertFalse(profileJson().has("skillNames"))
        val limited = repo.updatePersonalBot(original, original.name,
            PersonalBotProfile(skillNames = listOf("read", "plugin:edit", "read"))).record
        assertEquals(listOf("read", "plugin:edit"), limited.personalBot?.skillNames)
        assertEquals(limited, repository().project(original.id).record)
        val none = repo.updatePersonalBot(limited, limited.name, PersonalBotProfile(skillNames = emptyList())).record
        assertEquals(0, profileJson().getJSONArray("skillNames").length())
        assertEquals(emptyList<String>(), repository().project(original.id).record.personalBot?.skillNames)
        repo.updatePersonalBot(none, none.name, PersonalBotProfile())
        assertFalse(profileJson().has("skillNames"))
    }

    @Test fun skillNamesAreBoundedAfterDeduplicationAndRejectInvalidIdentifiers() {
        val names = (1..128).map { "name-$it" }
        fun error(values: List<String>) = PersonalBotProfile(skillNames = values).validationError("Bot")
        assertNull(error(names + names))
        assertNull(error(listOf("🙂".repeat(128))))
        assertEquals(PersonalBotProblem.InvalidSkills, error(names + "one_more"))
        for (name in listOf("", " a", "a b", "a\u0085b", "x\u007f", "a\u0000", "\ud800", "a".repeat(257))) {
            assertEquals(PersonalBotProblem.InvalidSkills, error(listOf(name)))
        }
    }

    @Test fun invalidProfilesOrForeignWorkspacesAreNotLoadedAsBots() {
        val repo = repository()
        val ordinary = repo.createInternal("Ordinary", SessionMode.Code)
        val bot = repo.createPersonalBot("Bot", PersonalBotProfile())
        val file = manifest(bot.record.id)
        val stored = file.readText()
        fun rejects(tamper: (JSONObject) -> Unit) {
            file.writeText(JSONObject(stored).also(tamper).toString())
            assertEquals(listOf(ordinary), repository().load().projects)
        }
        rejects { it.put("directory", ordinary.record.directory) }
        rejects { it.put("activeDirectory", ordinary.record.directory) }
        rejects { it.put("storageKind", "saf-mirror") }
        rejects { it.getJSONObject("personalBot").put("model", " stale ") }
        rejects { it.getJSONObject("personalBot").put("permissionMode", "bypassPermissions") }
        rejects { it.getJSONObject("personalBot").put("revision", 0) }
        rejects { it.getJSONObject("personalBot").put("revision", "2") }
        rejects { it.getJSONObject("personalBot").put("skillNames", JSONObject.NULL) }
        rejects { it.getJSONObject("personalBot").put("skillNames", JSONArray().put(9)) }
        rejects { it.getJSONObject("personalBot").put("skillNames", JSONArray().put("not valid")) }
        rejects { it.getJSONObject("personalBot").put("skillNames", JSONArray().put("same").put("same")) }
    }

    @Test fun validationUsesDesktopTextAndFileLimitsAndRejectsUnsupportedPermissions() {
        val draft = PersonalBotProfile(
            description = "🙂".repeat(250), persona = "🙂".repeat(16384),
            memory = "🙂".repeat(32768), model = "m".repeat(256), permissionMode = "acceptEdits",
        )
        val name = "🙂".repeat(40)
        assertNull(draft.validationError(name))
        assertEquals(PersonalBotProblem.NameRequired, draft.validationError("  "))
        assertEquals(PersonalBotProblem.InvalidName, draft.validationError(name + "a"))
        assertEquals(PersonalBotProblem.InvalidName, draft.validationError("a\nb"))
        assertEquals(PersonalBotProblem.InvalidDescription, draft.copy(description = draft.description + "!").validationError(name))
        assertEquals(PersonalBotProblem.InvalidPersona, draft.copy(persona = draft.persona + "!").validationError(name))
        assertEquals(PersonalBotProblem.InvalidMemory, draft.copy(memory = draft.memory + "!").validationError(name))
        assertEquals(PersonalBotProblem.InvalidModel, draft.copy(model = draft.model + "!").validationError(name))
        assertEquals(PersonalBotProblem.InvalidMemory, draft.copy(memory = "a\u0000b").validationError(name))
        val repo = repository()
        assertThrows(IllegalArgumentException::class.java) {
            repo.createPersonalBot(name, draft.copy(permissionMode = "bypassPermissions"))
        }
        assertTrue(repo.load().projects.isEmpty())
    }
}
