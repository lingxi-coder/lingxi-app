package com.lingxi.code.drawer

import androidx.compose.ui.graphics.Color
import com.lingxi.code.conversation.ConversationLaunchRequest
import com.lingxi.code.inbox.AssistantCatalogEntry
import com.lingxi.code.inbox.InboxAssistantRoute
import com.lingxi.code.inbox.InboxItem
import com.lingxi.code.inbox.InboxRef
import com.lingxi.code.inbox.InboxState
import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.Project
import com.lingxi.code.model.ProjectSession
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.SessionRow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RecentSessionsTest {

    @Test fun selectedRowRetainsItsOwnScopeModeAndTranscriptPath() {
        val live = row("same-id", mode = SessionMode.Chat).copy(transcriptPath = "/b/same-id.jsonl")
        val selected = build(globalSessions = listOf(live), mode = SessionMode.Chat).single().sessions.single()
        assertEquals(ConversationScope.Global, selected.scope)
        assertEquals(SessionMode.Chat, selected.mode)
        assertEquals("/b/same-id.jsonl", selected.transcriptPath)
        val changedCatalog = live.copy(transcriptPath = "/a/same-id.jsonl")
        assertEquals("/b/same-id.jsonl", selected.transcriptPath)
        assertEquals("/a/same-id.jsonl", build(globalSessions = listOf(changedCatalog), mode = SessionMode.Chat).single().sessions.single().transcriptPath)
    }

    // 2026-10-12 18:00:00 in UTC+8 (the user's zone) = 10:00:00 UTC.
    private val zone = 8 * 3600
    private val now = 1_791_799_200L
    private val day = 86_400L

    private fun row(
        id: String,
        title: String = id,
        mode: SessionMode = SessionMode.Code,
        modified: Long? = now,
        relative: String = "",
    ) = SessionRow(
        uuid = id,
        title = title,
        messageCount = 2,
        relativeTime = relative,
        mode = mode,
        modifiedAtEpochSeconds = modified,
    )

    private fun project(id: String, name: String, vararg sessions: ProjectSession) = Project(
        id = id,
        wsId = "ws",
        name = name,
        icon = "",
        color = Color.Unspecified,
        desc = "",
        sessions = sessions.toList(),
    )

    private fun projectSession(
        id: String,
        mode: SessionMode = SessionMode.Code,
        modified: Long? = now,
    ) = ProjectSession(
        id = id,
        title = id,
        activity = "",
        preview = "",
        msgs = 3,
        mode = mode,
        updatedAtEpochMillis = modified?.times(1000L) ?: 0L,
    )

    private fun build(
        globalSessions: List<SessionRow> = emptyList(),
        projects: List<Project> = emptyList(),
        mode: SessionMode = SessionMode.Code,
        query: String = "",
        pinned: Map<String, Long> = emptyMap(),
        status: (String) -> RecentStatus = { RecentStatus.Idle },
    ) = buildRecentGroups(
        globalName = "全局",
        globalSessions = globalSessions,
        projects = projects,
        mode = mode,
        query = query,
        pinnedSessions = pinned,
        statusFor = status,
        nowEpochSeconds = now,
        utcOffsetSeconds = zone,
    )

    @Test
    fun `buckets follow local calendar days and are ordered pinned first`() {
        val groups = build(
            globalSessions = listOf(
                row("today", modified = now - 3_600L),
                row("yesterday", modified = now - day),
                row("three-days", modified = now - 3 * day),
                row("six-days", modified = now - 6 * day),
                row("seven-days", modified = now - 7 * day),
                row("pinned", modified = now - 30 * day),
            ),
            pinned = mapOf("pinned" to 5L),
        )

        assertEquals(
            listOf(
                RecentBucket.Pinned to listOf("pinned"),
                RecentBucket.Today to listOf("today"),
                RecentBucket.Yesterday to listOf("yesterday"),
                RecentBucket.LastWeek to listOf("three-days", "six-days"),
                RecentBucket.Earlier to listOf("seven-days"),
            ),
            groups.map { group -> group.bucket to group.sessions.map { it.uuid } },
        )
    }

    @Test
    fun `a session just after local midnight is today and one just before is yesterday`() {
        // Local midnight of 2026-10-12 in UTC+8 is 2026-10-11 16:00:00 UTC.
        val localMidnight = now - (18 * 3600L)
        val groups = build(
            globalSessions = listOf(
                row("after", modified = localMidnight + 60L),
                row("before", modified = localMidnight - 60L),
            ),
        )

        assertEquals(
            listOf(
                RecentBucket.Today to listOf("after"),
                RecentBucket.Yesterday to listOf("before"),
            ),
            groups.map { group -> group.bucket to group.sessions.map { it.uuid } },
        )
    }

    @Test
    fun `missing and future timestamps do not break bucketing`() {
        val groups = build(
            globalSessions = listOf(
                row("unknown", modified = null),
                row("future", modified = now + 5 * day),
            ),
        )

        assertEquals(
            listOf(
                RecentBucket.Today to listOf("future"),
                RecentBucket.Earlier to listOf("unknown"),
            ),
            groups.map { group -> group.bucket to group.sessions.map { it.uuid } },
        )
    }

    @Test
    fun `mode filter keeps only that mode across global and project sessions`() {
        val projects = listOf(
            project(
                "p1",
                "lingxi-app",
                projectSession("p-code", SessionMode.Code),
                projectSession("p-chat", SessionMode.Chat),
            ),
        )
        val globalSessions = listOf(
            row("g-code", mode = SessionMode.Code),
            row("g-chat", mode = SessionMode.Chat),
        )

        fun ids(mode: SessionMode) = build(globalSessions, projects, mode)
            .flatMap { it.sessions }
            .map { it.uuid }
            .toSet()

        assertEquals(setOf("g-chat", "p-chat"), ids(SessionMode.Chat))
        assertEquals(setOf("g-code", "p-code"), ids(SessionMode.Code))
    }

    @Test
    fun `rows carry their scope and workspace name`() {
        val groups = build(
            globalSessions = listOf(row("g", modified = now)),
            projects = listOf(project("p1", "lingxi-app", projectSession("p", modified = now - 10L))),
        )
        val byId = groups.flatMap { it.sessions }.associateBy { it.uuid }

        assertEquals(ConversationScope.Global, byId.getValue("g").scope)
        assertEquals("全局", byId.getValue("g").workspaceName)
        assertEquals(ConversationScope.Project("p1"), byId.getValue("p").scope)
        assertEquals("lingxi-app", byId.getValue("p").workspaceName)
    }

    @Test
    fun `query matches title workspace name and relative time case-insensitively`() {
        val globalSessions = listOf(
            row("a", title = "Fix Login Crash", relative = "刚刚"),
            row("b", title = "周末去哪儿玩", relative = "昨天"),
        )
        val projects = listOf(project("p1", "LingXi-App", projectSession("c")))

        fun ids(query: String) = build(globalSessions, projects, query = query)
            .flatMap { it.sessions }
            .map { it.uuid }
            .toSet()

        assertEquals(setOf("a"), ids("login"))
        assertEquals(setOf("c"), ids("lingxi-app"))
        assertEquals(setOf("b"), ids("昨天"))
        assertEquals(setOf("a", "b", "c"), ids("   "))
        assertTrue(ids("nothing-matches").isEmpty())
    }

    @Test
    fun `pinned sessions lead and the most recently pinned comes first`() {
        val groups = build(
            globalSessions = listOf(
                row("old-pin", modified = now - 40 * day),
                row("new-pin", modified = now - 50 * day),
                row("plain", modified = now),
            ),
            pinned = mapOf("old-pin" to 10L, "new-pin" to 20L),
        )

        assertEquals(RecentBucket.Pinned, groups.first().bucket)
        assertEquals(listOf("new-pin", "old-pin"), groups.first().sessions.map { it.uuid })
        assertEquals(listOf("plain"), groups.last().sessions.map { it.uuid })
    }

    @Test
    fun `a session listed in both catalogs appears once`() {
        val groups = build(
            globalSessions = listOf(row("same")),
            projects = listOf(project("p1", "lingxi-app", projectSession("same"))),
        )

        assertEquals(1, groups.sumOf { it.sessions.size })
    }

    @Test fun modeSelectionPrecedesCanonicalUuidDeduplication() {
        val id = "11111111-aaaa-4333-8444-555555555555"
        val groups = build(
            globalSessions = listOf(row(id, mode = SessionMode.Chat)),
            projects = listOf(project("p", "Alpha", projectSession(id), projectSession(id.uppercase()))),
        )
        val row = groups.single().sessions.single()
        assertEquals(id, row.uuid)
        assertEquals(ConversationScope.Project("p"), row.scope)
    }

    @Test fun previewIncludesActiveAndUnreadSessionsWithoutDuplicatingRows() {
        val sessions = build((1..7).map { row("s$it", modified = now - it) }).single().sessions
        val preview = projectSessionPreview(sessions, "s7") { it.uuid in setOf("s2", "s5", "s7") }
        assertEquals(listOf("s1", "s2", "s3", "s5", "s7"), preview.map { it.uuid })
    }

    @Test fun standaloneDragSpansDaysKeepsHiddenRowsAndIgnoresOtherOwners() {
        val rows = build(
            globalSessions = (0..4).map { row("s$it", mode = SessionMode.Chat, modified = now - day * it) },
            projects = listOf(project("p", "Alpha", projectSession("p1", SessionMode.Chat, now - day / 2))),
            mode = SessionMode.Chat,
        ).flatMap { it.sessions }
        val shown = rows.filter { it.uuid in setOf("s0", "s2", "s4", "p1") }
        val choice = rows.sessionOrdersFor(shown).getValue("chat:global")
        val moved = checkNotNull(choice.reorderedIds(listOf(choice.visible[1], choice.visible[2], choice.visible[0])))
        assertEquals(listOf("s2", "s1", "s4", "s3", "s0"), moved)
        val preferences = mapOf("chat:global" to moved, "code:global" to listOf("s4", "s2"))
        assertEquals(listOf("s2", "p1", "s1", "s4", "s3", "s0"), rows.orderedInScopes(preferences).map { it.uuid })
        assertEquals(null, SessionOrder(rows, shown).reorderedIds(shown.reversed()))
        assertEquals(null, choice.reorderedIds(choice.visible.reversed().map { it.copy(transcriptPath = "/stale") }))
    }

    @Test fun manualOrderingPreservesHiddenSlotsAndKeepsNewRowsFirst() {
        val rows = build((1..6).map { row("s$it", modified = now - it) }).single().sessions
        val visible = projectSessionPreview(rows, "") { it.uuid == "s6" }
        val order = reorderedSessionIds(rows, visible, 3, 2)
        assertEquals(listOf("s1", "s2", "s6", "s4", "s5", "s3"), order)
        val newRows = listOf(rows.first().copy(uuid = "new"), rows.first().copy(uuid = "another"))
        assertEquals(listOf("new", "another") + checkNotNull(order),
            (newRows + rows).inSessionOrder(order).map { it.uuid })
        assertEquals(null, reorderedSessionIds(rows, visible, 0, -1))
        assertEquals(null, reorderedSessionIds(rows, visible, 3, 3))
        assertEquals(null, reorderedSessionIds(rows, visible.reversed(), 1, 0))
    }

    @Test fun unreadActionsStayWithTheExactLocalSourceAndTranscript() {
        val path = "/sessions/local.jsonl"
        val session = build(listOf(row("s").copy(transcriptPath = path))).single().sessions.single()
        val local = InboxItem(InboxRef("assistant", "local", "s", 0), "assistant", "Local", manualUnread = true)
        val remote = local.copy(ref = local.ref.copy(sourceId = "remote"), remoteHostId = "host", manualUnread = false)
        val route = ConversationLaunchRequest("s", null, "global", SessionMode.Code, transcriptPath = path)
        val entry = AssistantCatalogEntry(local, InboxAssistantRoute(local = route, sessionId = "s"), false)
        val actions = mutableListOf<InboxItem>()
        val lookup = sessionReadLookup(listOf(entry), InboxState(rows = listOf(remote, local))) { actions += it }
        val result = checkNotNull(lookup(session))
        assertTrue(result.unread)
        result.toggle()
        assertEquals(listOf(local), actions)
        assertEquals(null, lookup(session.copy(scope = ConversationScope.Project("other"))))
        assertEquals(null, lookup(session.copy(mode = SessionMode.Chat)))
        assertEquals(null, lookup(session.copy(transcriptPath = "/sessions/other.jsonl")))
        assertEquals(null, sessionReadLookup(listOf(entry), InboxState(rows = listOf(remote))) {}(session))
        assertEquals(null, sessionReadLookup(listOf(entry), InboxState(rows = listOf(local.copy(archived = true)))) {}(session))
    }

    @Test
    fun `live status is attached by session uuid`() {
        val groups = build(
            globalSessions = listOf(row("busy"), row("waiting"), row("idle")),
            status = {
                when (it) {
                    "busy" -> RecentStatus.Running
                    "waiting" -> RecentStatus.AwaitingConfirmation
                    else -> RecentStatus.Idle
                }
            },
        )
        val byId = groups.flatMap { it.sessions }.associate { it.uuid to it.status }

        assertEquals(RecentStatus.Running, byId["busy"])
        assertEquals(RecentStatus.AwaitingConfirmation, byId["waiting"])
        assertEquals(RecentStatus.Idle, byId["idle"])
    }

    @Test
    fun `empty inputs produce no groups`() {
        assertTrue(build().isEmpty())
    }

    @Test
    fun `the code page lists every entry once with projects and sessions pinned together`() {
        val projects = listOf(
            project("plain", "Plain", projectSession("in-plain", modified = now - 5), projectSession("chat-in-plain", SessionMode.Chat)),
            project("pinned", "Pinned", projectSession("in-pinned"), projectSession("pinned-in-pinned")),
        )
        val groups = build(listOf(row("loose"), row("pinned-loose")), projects, pinned = mapOf("pinned-loose" to 30L, "pinned-in-pinned" to 10L))
        val home = buildCodeHome(groups, projects) { if (it == "project.pinned") 20L else null }

        assertEquals(listOf("pinned-loose", "project:pinned", "pinned-in-pinned"), home.pins.map {
            when (it) {
                is CodePin.ProjectPin -> "project:${it.project.id}"
                is CodePin.SessionPin -> it.session.uuid
            }
        })
        assertEquals(listOf("plain"), home.projects.map { it.id })
        assertEquals(listOf("loose"), home.loose.map { it.uuid })
        assertEquals(mapOf("plain" to listOf("in-plain"), "pinned" to listOf("in-pinned")), home.sessions.mapValues { (_, rows) -> rows.map { it.uuid } })
    }

    @Test fun broadSearchKeepsStableUniqueKeysAndPinnedOrder() {
        for (size in listOf(100, 1_000, 5_000)) {
            val rows = List(size) { row("session-$it", title = "Same title") }
            val sessions = build(rows + rows.last(), query = "same", pinned = mapOf(rows.last().uuid to 10L))
                .flatMap { it.sessions }
            assertEquals(size, sessions.size)
            assertEquals(size, sessions.map { it.uuid }.distinct().size)
            assertEquals(rows.last().uuid, sessions.first().uuid)
        }
    }
}
