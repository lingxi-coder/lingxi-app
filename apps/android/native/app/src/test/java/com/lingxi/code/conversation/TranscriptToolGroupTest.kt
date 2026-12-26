package com.lingxi.code.conversation

import org.junit.Assert.*
import org.junit.Test

class TranscriptToolGroupTest {
    @Test fun hostSkillIdentitySurvivesRevisedTextAndMissingAdjacentCall() {
        val dto = com.lingxi.code.bindings.client.MessageDto(
            transcriptUuid = "skill-row", role = "user", skillName = "lingxi-api",
            blocks = listOf(com.lingxi.code.bindings.client.MessageBlockDto.Text(com.lingxi.code.bindings.client.ClientTextDto("# Renamed guide\n\nRevised instructions.".map { it.code.toUShort() }))))
        val restored = transcriptFromDtos(listOf(dto)).single()
        assertEquals("lingxi-api", restored.skillName)
        val row = buildChatRenderItems(state(restored)).single() as ChatRenderItem.SkillInstructions
        assertEquals("lingxi-api", row.name)
        assertTrue(buildChatRenderItems(state(restored.copy(skillName = null))).single() is ChatRenderItem.Message)
    }

    @Test fun routineActivitiesMergeWithoutReorderingAcrossSpecialTools() {
        val calls = listOf("Read", "Read", "Edit", "Read", "mcp__a__search", "mcp__b__search", "Skill", "skill", "Read", "Skill")
            .mapIndexed { index, name -> ToolCallUi(index.toString(), name) }
        assertEquals(listOf(listOf("0", "1", "2", "3"), listOf("4"), listOf("5"), listOf("6", "7"), listOf("8"), listOf("9")),
            consecutiveToolGroups(calls).map { group -> group.map { it.id } })
        assertEquals(calls, consecutiveToolGroups(calls).flatten())
    }

    @Test fun questionsAndForkedSkillsRemainIndividuallyReachable() {
        for (name in listOf("AskUserQuestion", "PermissionRequest")) {
            assertEquals(2, consecutiveToolGroups(listOf(ToolCallUi("a", name), ToolCallUi("b", name))).size)
        }
        val skill = ToolCallUi("skill", "Skill")
        assertEquals(2, consecutiveToolGroups(listOf(skill, skill.copy(id = "fork", spawnedAgentId = "child"))).size)
    }
    @Test fun agentLaunchesAndTaskCoordinationFoldOnlyWhenAdjacent() {
        val calls = listOf("Agent", "Task", "Read", "TaskList", "TaskUpdate", "SendMessage", "AskUserQuestion", "TaskOutput")
            .mapIndexed { index, name -> ToolCallUi(index.toString(), name) }
        assertEquals(listOf(listOf("0", "1"), listOf("2"), listOf("3", "4", "5"), listOf("6"), listOf("7")),
            consecutiveToolGroups(calls).map { group -> group.map { it.id } })
        assertEquals(calls, consecutiveToolGroups(calls).flatten())
        assertFalse(isTaskProgressTool("Task"))
        assertFalse(isTaskProgressTool("TaskStop"))
        assertEquals(com.lingxi.code.components.LXIconName.ListChecks, toolIconName(null, "TaskList"))
        assertEquals(com.lingxi.code.components.LXIconName.Send, toolIconName(null, "SendMessage"))
        assertEquals(com.lingxi.code.components.LXIconName.Apps, toolIconName(ToolVerbUi.Generic, "LocalApp"))
        assertEquals(com.lingxi.code.components.LXIconName.Globe, toolIconName(ToolVerbUi.Generic, "browser"))
    }

    @Test fun structuredAgentIdentitySupportsBothWireSpellings() {
        assertEquals("child", spawnResultAgentId("Agent", "{\"agentId\":\"child\"}"))
        assertEquals("agent:child", spawnResultAgentId("Task", "{\"agent_id\":\"agent:child\"}"))
        assertNull(spawnResultAgentId("Read", "{\"agentId\":\"child\"}"))
        assertNull(spawnResultAgentId("Agent", "invalid"))
    }

    private fun tool(id: String, status: AgentToolStatus = AgentToolStatus.Completed) =
        MessageContent.Tool(ToolCallUi(id, "Read", status = status))

    @Test fun consecutiveToolsUseStableFirstIdAndLastSummary() {
        val group = transcriptBlocks(listOf(tool("a"), tool("b"))).single() as TranscriptBlock.Tools
        assertEquals("tool-group:a", group.id)
        assertEquals("b", group.summary.id)
        assertEquals(2, group.visibleTools.size)
    }

    @Test fun prosePreservesToolBoundaries() {
        val rows = transcriptBlocks(listOf(tool("a"), MessageContent.Text("Result"), tool("b")))
        assertEquals(3, rows.size)
        assertTrue(rows[1] is TranscriptBlock.Prose)
    }

    @Test fun runningGroupShowsOnlyActiveTools() {
        val group = transcriptBlocks(listOf(tool("done"), tool("live", AgentToolStatus.Running)))
            .single() as TranscriptBlock.Tools
        assertTrue(group.running)
        assertEquals(listOf("live"), group.visibleTools.map { it.id })
        assertEquals(2, group.calls.size)
    }

    @Test fun blankBoundaryDoesNotSplitGroup() {
        assertEquals(1, transcriptBlocks(listOf(tool("a"), MessageContent.Text("  "), tool("b"))).size)
    }

    @Test fun historicalReasoningDoesNotDivideWireToolGroups() {
        val message = messageDtoToMessage(com.lingxi.code.bindings.client.MessageDto(
            transcriptUuid = null, role = "assistant", blocks = listOf(
                com.lingxi.code.bindings.client.MessageBlockDto.ToolUse("a", "Read", "{}", currentToolHeaderFixture()),
                com.lingxi.code.bindings.client.MessageBlockDto.Thinking("private reasoning", null),
                com.lingxi.code.bindings.client.MessageBlockDto.RedactedThinking("opaque"),
                com.lingxi.code.bindings.client.MessageBlockDto.ToolUse("b", "Read", "{}", currentToolHeaderFixture()),
            )))
        val group = transcriptBlocks(message.blocks).single() as TranscriptBlock.Tools
        assertEquals(listOf("a", "b"), group.calls.map { it.id })
        assertEquals("", message.text)
    }

    private fun state(vararg messages: com.lingxi.code.model.Message) = ChatState(
        session = com.lingxi.code.model.SessionRef("s", "Session"),
        messages = messages.toList(), model = com.lingxi.code.model.EngineModelCatalog.pending,
    )
    private fun message(id: String, vararg blocks: MessageContent) = com.lingxi.code.model.Message(
        role = com.lingxi.code.model.Role.Ai, text = "", id = id, blocks = blocks.toList())

    @Test fun streamingDeltasReuseSettledRowsAndOnlyRelevantChangesInvalidateTheKey() {
        val messages = List(1000) { index -> message("m$index", MessageContent.Text("settled $index")) }
        val run = AgentRunState(7)
        val start = state().copy(messages = messages, streaming = true, agentRun = run)
        val key = start.historyKey(null)
        val history = buildChatHistory(start, null)
        val live = message("live")
        repeat(100) { index ->
            val next = start.copy(streamingMessage = live.copy(text = "delta $index"),
                agentRun = run.copy(revision = index, reasoning = "reason $index"))
            assertEquals(key, next.historyKey(null))
            val rows = history.withTail(next)
            assertEquals(1001, rows.size)
            assertSame(history.rows.last(), rows[999])
            assertEquals("delta $index", (rows.last() as ChatRenderItem.Streaming).message.text)
            if (index == 99) assertEquals(buildChatRenderItems(next), rows)
        }
        assertNotEquals(key, start.historyKey("anchor"))
        assertNotEquals(key, start.copy(session = start.session.copy(id = "other")).historyKey(null))
        assertNotEquals(key, start.copy(messages = messages + live).historyKey(null))
        assertNotEquals(key, start.copy(agentRunsByMessageId = mapOf("m0" to run)).historyKey(null))
        assertNotEquals(key, start.copy(agentRun = run.copy(active = false)).historyKey(null))
        assertNotEquals(key, start.copy(agentRun = run.copy(tools = listOf(
            AgentToolRunState("tool", "Read", status = AgentToolStatus.Running)))).historyKey(null))
    }

    @Test fun foldIndexAppliesToTheDynamicTailAndLinkAnchorsExposeOnlyTheirMessage() {
        val one = message("a", MessageContent.Text("first")).copy(transcriptUuid = "anchor")
        val two = message("b", MessageContent.Text("second")).copy(loopFoldedItemIds = setOf("a", "live"))
        val current = state(one, two).copy(streamingMessage = message("live").copy(text = "hidden"))
        assertEquals(listOf("b"), buildChatRenderItems(current).map { it.key })
        assertEquals(listOf("a", "b"), buildChatRenderItems(current, "anchor").map { it.key })
    }

    @Test fun skillPromptIsCollapsedWithoutReclassifyingAnUnrelatedUserMessage() {
        val text = "# LingXi API guide\n\nFull instructions."
        val call = ToolCallUi("skill", "Skill", status = AgentToolStatus.Completed, skillBody = text)
        val user = com.lingxi.code.model.Message(com.lingxi.code.model.Role.User, text, id = "injected")
        val rows = buildChatRenderItems(state(message("assistant", MessageContent.Tool(call)), user))
        assertEquals("injected", rows.filterIsInstance<ChatRenderItem.SkillInstructions>().single().key)
        val ordinary = buildChatRenderItems(state(message("assistant", MessageContent.Tool(call)), user.copy(text = "Another request")))
        assertTrue(ordinary.last() is ChatRenderItem.Message)
    }

    @Test fun currentLocalAppTitleMatchesWithoutToolBody() {
        val call = ToolCallUi("skill", "Skill", status = AgentToolStatus.Completed,
            header = ToolHeaderUi(ToolVerbUi.Skill, "Skill", primary = "local-app", title = "Skill(local-app)"))
        for (title in listOf("Local apps", "Desktop Local Apps")) {
            for (newline in listOf("\n", "\r\n")) {
                val text = "# $title\n\nCreate an application project.".replace("\n", newline)
                assertTrue(matchesSkillInstructions(call, text))
                assertFalse(matchesSkillInstructions(call.copy(header = call.header?.copy(primary = "other")), text))
                assertFalse(matchesSkillInstructions(call.copy(status = AgentToolStatus.Failed), text))
            }
        }
    }

    @Test fun skillDirectoryPreamblesMatchWithoutFoldingUnrelatedUserText() {
        val text = "# LingXi API guide\n\nFull instructions."
        val call = ToolCallUi("skill", "Skill", status = AgentToolStatus.Completed, skillBody = text)
        val directory = "Base directory for this skill: /skills/lingxi-api\n"
        val resolution = "Resolve relative references and assets from this directory; use their exact paths instead of searching the application home directory. Use read-only file tools for skill assets; keep project writes in the project directory.\n"
        for (preamble in listOf("", "$directory\n", "$directory$resolution\n")) {
            for (newline in listOf("\n", "\r\n")) {
                val prompt = (preamble + text).replace("\n", newline)
                assertTrue(matchesSkillInstructions(call, prompt))
                assertEquals(text, skillInstructionText(prompt))
                val user = com.lingxi.code.model.Message(com.lingxi.code.model.Role.User, prompt, id = "injected")
                assertTrue(buildChatRenderItems(state(message("assistant", MessageContent.Tool(call)), user)).last() is ChatRenderItem.SkillInstructions)
            }
        }
        assertFalse(matchesSkillInstructions(call, "$directory$resolution\n# My request"))
        assertFalse(matchesSkillInstructions(call.copy(status = AgentToolStatus.Failed), text))
    }

    @Test fun groupsSpanAssistantEnvelopesButStopAtProseAndUserMessages() {
        val rows = buildChatRenderItems(state(
            message("m1", MessageContent.Text("Before"), tool("a")),
            message("m2", tool("b"), MessageContent.Text("After"), tool("c")),
            com.lingxi.code.model.Message(com.lingxi.code.model.Role.User, "Next"),
            message("m3", tool("d")),
        ))
        val groups = rows.filterIsInstance<ChatRenderItem.Tools>()
        assertEquals(listOf(listOf("a", "b"), listOf("c"), listOf("d")), groups.map { it.calls.map { call -> call.id } })
        assertEquals("tool-group:m1:1:a", groups.first().key)
        assertEquals(rows.size, rows.map { it.key }.toSet().size)
    }

    @Test fun durableMessageLinkSeparatesItsExactToolEnvelopeWithoutChangingNormalGrouping() {
        val uuid = "f4e89fba-1c3d-4a5c-9a6d-1b75d92ca85f"
        val messages = listOf(message("before", tool("a")), message("target", tool("b")).copy(transcriptUuid = uuid), message("after", tool("c")))
        assertEquals(1, buildChatRenderItems(state(*messages.toTypedArray())).filterIsInstance<ChatRenderItem.Tools>().size)
        val anchored = buildChatRenderItems(state(*messages.toTypedArray()), uuid)
        assertEquals(listOf(listOf("a"), listOf("b"), listOf("c")), anchored.filterIsInstance<ChatRenderItem.Tools>().map { it.calls.map { call -> call.id } })
        assertEquals(1, messageLinkRenderIndex(anchored, messages, uuid))
    }

    @Test fun repeatedToolIdsKeepDistinctRowsAndExpansionState() {
        val messages = arrayOf(
            message("m1", tool("repeated"), MessageContent.Text("Between"), tool("repeated")),
            com.lingxi.code.model.Message(com.lingxi.code.model.Role.User, "Next", id = "user"),
            message("m2", tool("repeated")),
        )
        val rows = buildChatRenderItems(state(*messages))
        val groups = rows.filterIsInstance<ChatRenderItem.Tools>()
        assertEquals(3, groups.size)
        assertEquals(rows.size, rows.map { it.key }.toSet().size)
        assertEquals(groups.map { it.key }, groups.map { TranscriptBlock.Tools(it.calls, it.anchor).id })
        val prepended = buildChatRenderItems(state(message("older", MessageContent.Text("History")), *messages))
        assertEquals(groups.map { it.key }, prepended.filterIsInstance<ChatRenderItem.Tools>().map { it.key })
    }

    @Test fun extendingToolGroupPreservesItsSourceAnchor() {
        val first = message("first", tool("a"))
        val initial = buildChatRenderItems(state(first)).filterIsInstance<ChatRenderItem.Tools>().single()
        val extended = buildChatRenderItems(state(first, message("second", tool("b"))))
            .filterIsInstance<ChatRenderItem.Tools>().single()
        assertEquals(initial.key, extended.key)
        assertEquals(listOf("a", "b"), extended.calls.map { it.id })
    }

    @Test fun pinnedTerminalTurnStillSeparatesAdjacentToolGroups() {
        val first = message("m1", tool("a"))
        val terminal = AgentRunState(1, active = false, outcome = AgentRunOutcome.Completed, activeWorkers = 1)
        val rows = buildChatRenderItems(state(first, message("m2", tool("b"))).copy(
            agentRun = terminal, agentRunsByMessageId = mapOf(first.id to terminal)))
        assertEquals(2, rows.filterIsInstance<ChatRenderItem.Tools>().size)
    }

    @Test fun syntheticRestoredFootersDoNotSplitProviderEnvelopes() {
        val messages = listOf(message("m1", tool("a")), message("m2", tool("b")))
        val rows = buildChatRenderItems(state(*messages.toTypedArray()).copy(
            agentRunsByMessageId = reconstructTerminalAgentRuns(messages)))
        assertEquals(listOf("tool_group", "agent_run"), rows.map { it.contentType })
        assertEquals(listOf("a", "b"), (rows.first() as ChatRenderItem.Tools).calls.map { it.id })
    }

    @Test fun incompleteHistoryIsNeutralWithoutChangingPersistedCalls() {
        val recorded = message("incomplete", tool("missing", AgentToolStatus.Running))
        val group = buildChatRenderItems(state(recorded)).single() as ChatRenderItem.Tools
        assertEquals(AgentToolStatus.Unknown, group.calls.single().status)
        assertFalse(TranscriptBlock.Tools(group.calls).running)
        assertEquals(AgentToolStatus.Running, (recorded.blocks.single() as MessageContent.Tool).call.status)
    }

    @Test fun authoritativeRecoveryKeepsOnlyItsActuallyRunningToolActive() {
        val recorded = message("incomplete", tool("old", AgentToolStatus.Running), tool("recovering", AgentToolStatus.Running))
        val recovering = state(recorded).copy(streaming = true, agentRun = AgentRunState(7,
            tools = listOf(AgentToolRunState("recovering", "Read", status = AgentToolStatus.Running))))
        val group = buildChatRenderItems(recovering).filterIsInstance<ChatRenderItem.Tools>().single()
        assertEquals(listOf(AgentToolStatus.Unknown, AgentToolStatus.Running), group.calls.map { it.status })
        assertEquals(listOf("recovering"), TranscriptBlock.Tools(group.calls).visibleTools.map { it.id })
        val resolved = recovering.copy(agentRun = recovering.agentRun!!.copy(tools = listOf(
            AgentToolRunState("recovering", "Read", status = AgentToolStatus.Completed))))
        assertEquals(AgentToolStatus.Completed,
            buildChatRenderItems(resolved).filterIsInstance<ChatRenderItem.Tools>().single().calls.last().status)
    }

    @Test fun inactiveTraceCannotRestartAnIncompleteHistoricalTool() {
        val recorded = message("incomplete", tool("missing", AgentToolStatus.Running))
        val stale = AgentRunState(1, active = false, outcome = AgentRunOutcome.Finished,
            tools = listOf(AgentToolRunState("missing", "Read", status = AgentToolStatus.Running)))
        val group = buildChatRenderItems(state(recorded).copy(agentRun = stale))
            .filterIsInstance<ChatRenderItem.Tools>().single()
        assertEquals(AgentToolStatus.Unknown, group.calls.single().status)
    }

    @Test fun toolSearchUsesCurrentHeaderAndStableWorkflowBoundaries() {
        fun search(text: String) = ToolCallUi("search", "ToolSearch", header =
            ToolHeaderUi(ToolVerbUi.Generic, label = "Search", primary = text, title = "Search"))
        val task = ToolCallUi("task", "TaskList")
        val selected = search("SeLeCt: +Task_Get,  Send_Message")
        assertTrue(sameToolGroup(task, selected))
        assertFalse(sameToolGroup(task, search("select: Task_Get, Read")))
        val tools = listOf(task, selected, ToolCallUi("other", "Bash"), ToolCallUi("read", "Read"))
        assertEquals(listOf(2, 2), consecutiveToolGroups(tools).map { it.size })
        assertEquals(listOf(2, 2), transcriptBlocks(tools.map { MessageContent.Tool(it) })
            .filterIsInstance<TranscriptBlock.Tools>().map { it.calls.size })
    }
}
