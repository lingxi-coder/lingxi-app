package com.lingxi.code.conversation

import com.lingxi.code.project.WorkspaceDirectoryRepository
import com.lingxi.code.settings.SkillAdminCatalog
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ComposerMentionsTest {
    @get:Rule val home = TemporaryFolder()

    @Test fun triggerRespectsUtf16CaretQuotedPathsAndWordBoundaries() {
        assertNull(activeMention("me@example", 10))
        assertNull(activeMention("@a@b", 4))
        assertNull(activeMention("@\"file name\"", 12))
        assertNull(activeMention("@item", 6))
        assertEquals(ActiveMention(4, 13, "src"), activeMention("👋 (@src/file)", 8))
        assertEquals(ActiveMention(0, 12, "a \"b"), activeMention("@\"a \\\"b.txt\" end", 7))
        assertEquals("query", activeMention("x\u200b@query", 8)?.query)
    }

    @Test fun selectionWritesTheDesktopWireFormatAndRetainsSurroundingDraft() {
        val text = "👋 @ask tail"
        val item = MentionEntry(MentionKind.Skill, "A[文]", "/a b/SKILL.md")
        val (edited, caret) = activeMention(text, 5)!!.insert(text, item)
        assertEquals("👋 [@A\\[文\\]](lingxi-mention://skill?name=A%5B%E6%96%87%5D&target=%2Fa+b%2FSKILL.md \"/a b/SKILL.md\") tail", edited)
        assertEquals(edited.length - 5, caret)
        val plugin = MentionEntry(MentionKind.Plugin, "P", "p@acme")
        assertEquals("[@P](lingxi-mention://plugin?name=P&target=p%40acme \"p@acme\") ",
            activeMention("@p", 2)!!.insert("@p", plugin).first)
    }

    @Test fun filesAreQuotedDeduplicatedAndKeptInSelectionOrder() {
        val file = MentionEntry(MentionKind.File, "a b", "dir/a b")
        val folder = MentionEntry(MentionKind.File, "src", "src/")
        fun add(text: String, row: MentionEntry): String = activeMention(text, text.length)!!.insert(text, row).first
        val first = add("Read @a", file)
        assertEquals("@\"dir/a b\"\n\nRead ", first)
        val again = add(first + "@a", file)
        assertEquals(first, again)
        assertEquals("@\"dir/a b\" @src/\n\nRead ", add(again + "@src", folder))
        assertEquals("@src/\n\n", add("@src", folder))
    }

    @Test fun effectiveFlagsAndDiscoveredSourceDirectoriesAreAuthoritative() {
        val plugins = """{"installed":[{"id":"a","name":"A"},{"id":"b","name":"B","default_enabled":false}],
            "enabled_json":"{\"a\":false,\"b\":true}","available":[{"id":"extra","name":"Other"}]}"""
        val metadata = """{"entries":[{"id":"/native/testing","name":"test","source":"user","writable":true,"directory":"/native/testing","modelDirectory":"/testing","description":"About"},{"id":"/native/project","name":"test","source":"project","writable":true,"directory":"/inactive","description":"Private host path"}],"trash":[]}"""
        val catalog = mentionCatalog(plugins, listOf("test" to "/testing", "duplicate" to "/testing", "bad\n" to "/x"), metadata)
        assertEquals(listOf("b", "/testing/SKILL.md"), catalog.map { it.target })
        assertEquals("About", catalog.last().detail)
        val entries = requireNotNull(SkillAdminCatalog.parse(metadata))
        assertEquals(2, entries.matching("test", null).size)
        assertEquals("/native/project", entries.matching("test", "project").single().id)
        assertTrue(entries.matching("/native/project", "user").isEmpty())
        assertEquals("/inactive", mentionCatalog(null, listOf("test" to "/inactive"), metadata).single().detail)
        assertTrue(mentionCatalog("malformed", emptyList(), metadata).isEmpty())
    }

    @Test fun workspaceSearchSkipsHiddenFilesSymlinksAndFilesOutsideCwd() = runBlocking {
        val cwd = home.newFolder("work")
        val directory = File(cwd, "src").apply { mkdirs() }
        File(directory, "Hello.txt").writeText("hello")
        File(cwd, ".hidden").writeText("secret")
        val outside = home.newFile("other.txt")
        Files.createSymbolicLink(File(cwd, "link").toPath(), outside.toPath())
        val repo = WorkspaceDirectoryRepository(home.root, "/home/test", "/home/test/work",
            "/home/test/projects", File(home.root, ".settings"), emptyList())
        assertEquals(listOf("src/", "src/Hello.txt"), repo.mentionFiles("/home/test/work", "").map { it.target })
        assertEquals(listOf("src/Hello.txt"), repo.mentionFiles("/home/test/work", "HELLO").map { it.target })
        assertTrue(runCatching { repo.mentionFiles("/home/test/../", "") }.isFailure)
    }
}
