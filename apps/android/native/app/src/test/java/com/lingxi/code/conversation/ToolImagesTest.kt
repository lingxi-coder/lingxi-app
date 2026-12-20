package com.lingxi.code.conversation

import org.junit.Assert.*
import org.junit.Test

class ToolImagesTest {
    @Test fun capturesSurviveBatchAndReplayAndStayOutsideCollapsedGroups() {
        val bytes = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
        val image = """{"type":"image","file":{"type":"image/png","base64":"$bytes"}}"""
        val live = toolImages("computer", image)
        assertEquals(listOf(ToolImage("image/png", bytes)), live)
        assertEquals(live, toolImages("computer", """[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"$bytes"}}]"""))
        assertEquals(live + live, toolImages("computer", """{"results":[{"result":$image},{"result":$image}]}"""))
        assertNull(toolGroupingKey(ToolCallUi("shot", "computer", images = live)))
        val ref = "00112233-4455-4677-8899-001122334455:e:41:0"
        assertEquals(ref, toolImages("computer", """[{"type":"image","source":{"type":"remote","media_type":"image/png","ref":"$ref"}}]""").single().reference)
        assertTrue(toolImages("computer", image.replace("image/png", "image/svg+xml")).isEmpty())
        assertTrue(toolImages("computer", "malformed").isEmpty())
        assertTrue(toolImages("Edit", image).isEmpty())
    }
}
