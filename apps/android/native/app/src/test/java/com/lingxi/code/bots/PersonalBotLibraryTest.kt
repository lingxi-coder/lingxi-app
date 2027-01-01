package com.lingxi.code.bots

import com.lingxi.code.project.BotPrivateSkill
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.PersonalBotProblem
import java.io.ByteArrayInputStream
import org.junit.Assert.*
import org.junit.Test

class PersonalBotLibraryTest {
    private val skill = BotPrivateSkill("check.v1", "---\ndescription: Check\n---\n正文")
    private val profile = PersonalBotProfile(skillNames = listOf("review", skill.command), privateSkills = listOf(skill))

    @Test fun editsAndDeletionsRevokeOnlyTheChangedGrant() {
        assertSame(profile, profile.changePrivateSkill(skill, skill.copy()))
        val updated = profile.changePrivateSkill(skill, skill.copy(text = "new"))
        assertEquals(listOf("review"), updated.skillNames)
        assertEquals(listOf("review"), profile.changePrivateSkill(skill, null).skillNames)
        assertEquals(profile.skillNames, profile.changePrivateSkill(null, BotPrivateSkill("other", "copy")).skillNames)
        assertThrows(IllegalArgumentException::class.java) { updated.changePrivateSkill(skill, null) }
        assertEquals(PersonalBotProblem.InvalidSkills, profile.copy(privateSkills = emptyList()).validationError("Bot"))
        assertEquals(listOf(skill), PersonalBotProfile().changePrivateSkill(null, skill).privateSkills)
    }

    @Test fun rejectsDuplicateNamesUnsafeTextAndOversizeCatalogs() {
        for (bad in listOf("a..b", "/x", ".x", "x ", "a".repeat(65))) assertFalse(skill.copy(name = bad).valid())
        for (bad in listOf("\uFEFF \n", "a\u0000b", "文".repeat(44000), "\uD800")) assertFalse(skill.copy(text = bad).valid())
        assertFalse(BotPrivateSkill.validCatalog(listOf(skill, skill.copy(name = "CHECK.V1"))))
        assertFalse(BotPrivateSkill.validCatalog(List(65) { skill.copy(name = "s$it") }))
        val large = List(3) { skill.copy(name = "s$it", text = "x".repeat(131072)) }
        assertTrue(BotPrivateSkill.validCatalog(large.take(2)))
        assertFalse(BotPrivateSkill.validCatalog(large))
    }

    @Test fun importReadsOnlyBoundedValidUtf8() {
        assertEquals(skill.text, readSkillDocument(skill.text.byteInputStream()))
        assertThrows(Exception::class.java) { readSkillDocument(ByteArrayInputStream(byteArrayOf(0xc0.toByte()))) }
        assertThrows(IllegalArgumentException::class.java) { readSkillDocument(ByteArrayInputStream(ByteArray(131073))) }
    }

    @Test fun checksMemoryNamesAndByteLength() {
        assertTrue(validMemoryFile("笔记 1.md", "a".repeat(131072)))
        assertTrue(validMemoryFile("MEMORY.md", ""))
        for (name in listOf("../file.md", "a..b.md", "a.txt", ".md", "a/b.md")) assertFalse(validMemoryFile(name, "a"))
        assertFalse(validMemoryFile("ok.md", "文".repeat(44000)))
        assertFalse(validMemoryFile("ok.md", "\u0000"))
    }
}
