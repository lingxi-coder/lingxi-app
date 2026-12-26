package com.lingxi.code.conversation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamingMarkdownTest {
    @Test fun incrementalBlocksMatchFullParserAtEveryCharacterIncludingReplacements() {
        val parser = StreamingMarkdown()
        val corpus = listOf(
            "a\r\nb\r\n\r\n- one\r\n- [ ] two\n\n1. numbered\n2) second\n\n> quote\n> two\n",
            "intro\n\n```kt\nval x = 1\n\n<proposed_plan>\n```\n\nbody\n\n~~~js\nunclosed\n\n",
            "start\nA | B\n---|:---:\n1|2\n3|4\n\n# a | b\n---|---\n**bold**\n\nend",
            "<proposed_plan>\nhello\n\n- hi\n</proposed_plan>\n\n# title\n\nhello\n",
        )
        for (text in corpus) for (index in 0..text.length) {
            val prefix = text.take(index)
            assertEquals(prefix, parseMarkdownBlocks(prefix), parser.update(prefix))
        }
    }

    @Test fun finishedParagraphsDoNotReparse() {
        val parser = StreamingMarkdown()
        val text = "A long paragraph with some **bold** text.\n\n".repeat(200)
        for (i in 1..text.length step 8) parser.update(text.take(i))
        assertEquals(parseMarkdownBlocks(text), parser.update(text))
        assertTrue(parser.parsedChars < text.length * 10L)
    }
}
