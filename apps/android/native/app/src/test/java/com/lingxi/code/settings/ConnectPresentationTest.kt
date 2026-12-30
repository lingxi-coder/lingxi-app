package com.lingxi.code.settings

import com.lingxi.code.R
import org.junit.Assert.*
import org.junit.Test

class ConnectPresentationTest {
    private val catalog = connectChannels(checkNotNull(javaClass.getResourceAsStream("/channels.json"))
        .bufferedReader().use { it.readText() })

    @Test fun eachChannelIsSearchableByNameAndId() {
        assertEquals(17, catalog.size)
        assertEquals(catalog.size, catalog.map { it.monogram }.distinct().size)
        for (channel in catalog) {
            assertTrue(channel.matchesSearch("  " + channel.id.uppercase() + " "))
            assertTrue(channel.matchesSearch(channel.label.lowercase()))
            assertTrue(channel.matchesSearch(" "))
            assertFalse(channel.matchesSearch("not-a-channel"))
        }
        assertEquals("feishu", catalog.single { it.matchesSearch("飞书") }.id)
        assertEquals("whatsapp", catalog.single { it.matchesSearch("Business") }.id)
    }

    @Test fun everyFieldIsDisplayedOnceAndCredentialsHaveNoExamples() {
        for (channel in catalog) {
            val groups = channel.fieldGroups()
            val displayed = groups.flatMap { it.fields }
            assertEquals(channel.id, channel.fields.sorted(), displayed.sorted())
            assertTrue(groups.none { it.fields.isEmpty() })
            if (channel.fields.size < 4) {
                assertNull(groups.single().label)
            } else {
                assertEquals(listOf(R.string.connect_section_access, R.string.connect_section_identity,
                    R.string.connect_section_connection), groups.map { it.label })
            }
            if ("ALLOW" in displayed) {
                assertEquals("ALLOW", displayed.first())
                assertNotEquals(R.string.connect_allow, connectLabel("ALLOW", channel.id))
            }
            for (field in displayed) {
                assertTrue(connectLabel(field, channel.id) != 0)
                if (connectSecret(field)) assertNull(channel.example(field))
                channel.example(field)?.let { assertTrue(channel.id + " " + field, connectValueValid(field, it, channel.id)) }
            }
        }
    }

    @Test fun returningToChooserKeepsSearchAndDropsThePriorDraft() {
        val editor = ConnectEditor("alice", null)
        editor.query = "di"
        editor.selected = catalog.single { it.id == "discord" }
        editor.record = ConnectRecord(emptyMap(), emptySet())
        editor.draft = mapOf("BOT_TOKEN" to "test-only")
        editor.returnToChooser()
        assertEquals("di", editor.query)
        assertNull(editor.selected)
        assertNull(editor.record)
        assertTrue(editor.draft.isEmpty())
    }
}
