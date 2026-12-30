package com.lingxi.code.drawer

import androidx.compose.runtime.Immutable
import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.Project
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.SessionRow
import com.lingxi.code.model.canonicalSessionId
import com.lingxi.code.model.persistenceKey
import com.lingxi.code.project.projectWorkspaceKey
import com.lingxi.code.project.sortProjectsForList

/** The bucket a recent session is listed under. Declaration order is display order. */
enum class RecentBucket {
    Pinned,
    Today,
    Yesterday,
    LastWeek,
    Earlier,
}

/**
 * What a session list can honestly say about a session's live state. The engine is
 * bound to a single session at a time, so only the visible session can be
 * running or waiting for the user.
 */
enum class RecentStatus {
    Idle,
    Running,
    AwaitingConfirmation,
}

/** One row of a session list. */
@Immutable
data class RecentSession(
    val uuid: String,
    val title: String,
    val mode: SessionMode,
    val scope: ConversationScope,
    val workspaceName: String,
    val messageCount: Int,
    val relativeTime: String,
    val modifiedAtEpochSeconds: Long?,
    val pinnedAtEpochMillis: Long?,
    val status: RecentStatus = RecentStatus.Idle,
    val transcriptPath: String? = null,
)

@Immutable
data class RecentGroup(
    val bucket: RecentBucket,
    val sessions: List<RecentSession>,
)

/**
 * Flatten the global and per-project session catalogs into the recent list of
 * one [mode]: pinned first, then today / yesterday / within seven
 * days / earlier, newest first inside each bucket.
 *
 * PURE (no Android/engine types, the clock and zone are parameters) so the
 * bucket boundaries are unit-testable on the plain JVM.
 *
 * @param query case-insensitive substring over title, workspace name and the
 *   relative-time label; blank means no filtering.
 * @param statusFor live state per session uuid.
 * @param utcOffsetSeconds the local zone's offset at [nowEpochSeconds], so
 *   "today" and "yesterday" are local calendar days.
 */
internal fun buildRecentGroups(
    globalName: String,
    globalSessions: List<SessionRow>,
    projects: List<Project>,
    mode: SessionMode,
    query: String,
    pinnedSessions: Map<String, Long>,
    statusFor: (String) -> RecentStatus,
    nowEpochSeconds: Long,
    utcOffsetSeconds: Int,
): List<RecentGroup> {
    val normalizedQuery = query.trim().lowercase()
    val all = buildList {
        globalSessions.forEach { row ->
            add(row.toRecent(ConversationScope.Global, globalName, pinnedSessions, statusFor))
        }
        projects.forEach { project ->
            val scope = ConversationScope.Project(project.id)
            project.sessions.forEach { session ->
                add(
                    RecentSession(
                        uuid = session.id,
                        title = session.title,
                        mode = session.mode,
                        scope = scope,
                        workspaceName = project.name,
                        messageCount = session.msgs,
                        relativeTime = session.activity,
                        modifiedAtEpochSeconds = session.updatedAtEpochMillis.takeIf { it > 0L }?.div(1000L),
                        pinnedAtEpochMillis = pinnedSessions[session.id],
                        status = statusFor(session.id),
                        transcriptPath = session.transcriptPath,
                    ),
                )
            }
        }
    }
    val visible = all
        .filter { it.mode == mode }
        .distinctBy { canonicalSessionId(it.uuid) }
        .filter { normalizedQuery.isEmpty() || it.matches(normalizedQuery) }
        .sortedWith(
            compareByDescending<RecentSession> { it.pinnedAtEpochMillis != null }
                .thenByDescending { it.pinnedAtEpochMillis ?: Long.MIN_VALUE }
                .thenByDescending { it.modifiedAtEpochSeconds ?: Long.MIN_VALUE }
                .thenBy(String.CASE_INSENSITIVE_ORDER) { it.title }
                .thenBy { it.uuid },
        )
    val today = localDay(nowEpochSeconds, utcOffsetSeconds)
    return visible
        .groupBy { it.bucket(today, utcOffsetSeconds) }
        .toSortedMap()
        .map { (bucket, sessions) -> RecentGroup(bucket, sessions) }
}

/** A pinned entry of the Code page. */
internal sealed interface CodePin {
    val pinnedAtEpochMillis: Long

    data class ProjectPin(val project: Project, override val pinnedAtEpochMillis: Long) : CodePin
    data class SessionPin(val session: RecentSession, override val pinnedAtEpochMillis: Long) : CodePin
}

/** The Code page: what is pinned, then the other projects, then the sessions outside every project. An entry is in one place only. */
internal data class CodeHome(
    val pins: List<CodePin>,
    val projects: List<Project>,
    val loose: List<RecentSession>,
    /** The unpinned sessions of every project, newest first. */
    val sessions: Map<String, List<RecentSession>>,
)

/** A short preview must never hide the selected conversation or unread replies. */
internal fun projectSessionPreview(
    sessions: List<RecentSession>,
    activeSession: String,
    unread: (RecentSession) -> Boolean,
): List<RecentSession> = sessions.filterIndexed { index, row ->
    index < 3 || row.uuid == activeSession || unread(row)
}

/** Apply the saved order within a section. Unranked sessions stay ahead in their existing newest-first order. */
internal fun List<RecentSession>.inSessionOrder(saved: List<String>?): List<RecentSession> {
    if (saved.isNullOrEmpty() || size < 2) return this
    val ranks = saved.withIndex().associate { it.value to it.index }
    return sortedBy { ranks[it.uuid] ?: -1 }
}

internal val RecentSession.orderKey: String get() = "${mode.wireValue}:${scope.persistenceKey()}"

/** Keep the positions of other workspaces when Chat or search interleaves them. */
internal fun List<RecentSession>.orderedInScopes(orders: Map<String, List<String>>): List<RecentSession> {
    val grouped = groupBy { it.orderKey }.mapValues { (key, rows) ->
        rows.inSessionOrder(orders[key]).iterator()
    }
    return map { grouped.getValue(it.orderKey).next() }
}

internal data class SessionOrder(val rows: List<RecentSession>, val visible: List<RecentSession>) {
    fun reorderedIds(sorted: List<RecentSession>): List<String>? {
        if (visible == sorted || visible.isEmpty()) return null
        val ids = visible.mapTo(mutableSetOf()) { it.uuid }
        if (ids.size != visible.size || visible.size != sorted.size || sorted.toSet() != visible.toSet() ||
            rows.any { it.orderKey != visible.first().orderKey } || rows.filter { it.uuid in ids } != visible) return null
        val updates = sorted.iterator()
        return rows.map { if (it.uuid in ids) updates.next().uuid else it.uuid }
    }
}

/** Search and collapsed project previews leave hidden rows in their original slots. */
internal fun List<RecentSession>.sessionOrdersFor(visible: List<RecentSession>): Map<String, SessionOrder> {
    val shown = visible.groupBy { it.orderKey }
    return groupBy { it.orderKey }.mapValues { (key, rows) -> SessionOrder(rows, shown[key].orEmpty()) }
}

internal fun reorderedSessionIds(
    rows: List<RecentSession>, visible: List<RecentSession>, from: Int, to: Int,
): List<String>? {
    if (from == to || from !in visible.indices || to !in visible.indices) return null
    val sorted = visible.toMutableList()
    sorted.add(to, sorted.removeAt(from))
    return SessionOrder(rows, visible).reorderedIds(sorted)
}

/** Arrange [groups] (Code sessions) and [projects]; pins are ordered together, the latest first. */
internal fun buildCodeHome(groups: List<RecentGroup>, projects: List<Project>, projectPinnedAt: (String) -> Long?): CodeHome {
    val (pinnedProjects, otherProjects) = sortProjectsForList(projects, projectPinnedAt)
        .partition { projectPinnedAt(projectWorkspaceKey(it.id)) != null }
    val (pinned, rest) = groups.flatMap { it.sessions }.partition { it.pinnedAtEpochMillis != null }
    val pins = pinnedProjects.map { CodePin.ProjectPin(it, projectPinnedAt(projectWorkspaceKey(it.id)) ?: 0L) } +
        pinned.map { CodePin.SessionPin(it, it.pinnedAtEpochMillis ?: 0L) }
    return CodeHome(
        pins = pins.sortedByDescending(CodePin::pinnedAtEpochMillis),
        projects = otherProjects,
        loose = rest.filter { it.scope !is ConversationScope.Project },
        sessions = rest.filter { it.scope is ConversationScope.Project }.groupBy { (it.scope as ConversationScope.Project).projectId },
    )
}

private fun SessionRow.toRecent(
    scope: ConversationScope,
    workspaceName: String,
    pinnedSessions: Map<String, Long>,
    statusFor: (String) -> RecentStatus,
): RecentSession = RecentSession(
    uuid = uuid,
    title = title,
    mode = mode,
    scope = scope,
    workspaceName = workspaceName,
    messageCount = messageCount,
    relativeTime = relativeTime,
    modifiedAtEpochSeconds = modifiedAtEpochSeconds,
    pinnedAtEpochMillis = pinnedSessions[uuid],
    status = statusFor(uuid),
    transcriptPath = transcriptPath,
)

internal fun RecentSession.matches(normalizedQuery: String): Boolean =
    title.lowercase().contains(normalizedQuery) ||
        workspaceName.lowercase().contains(normalizedQuery) ||
        relativeTime.lowercase().contains(normalizedQuery)

private fun RecentSession.bucket(today: Long, utcOffsetSeconds: Int): RecentBucket {
    if (pinnedAtEpochMillis != null) return RecentBucket.Pinned
    val modified = modifiedAtEpochSeconds ?: return RecentBucket.Earlier
    return when (today - localDay(modified, utcOffsetSeconds)) {
        // A stamp from the future (clock skew) reads as today.
        in Long.MIN_VALUE..0L -> RecentBucket.Today
        1L -> RecentBucket.Yesterday
        in 2L..6L -> RecentBucket.LastWeek
        else -> RecentBucket.Earlier
    }
}

private fun localDay(epochSeconds: Long, utcOffsetSeconds: Int): Long =
    Math.floorDiv(epochSeconds + utcOffsetSeconds, 86_400L)
