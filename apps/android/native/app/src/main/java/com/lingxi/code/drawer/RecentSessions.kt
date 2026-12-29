package com.lingxi.code.drawer

import androidx.compose.runtime.Immutable
import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.Project
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.SessionRow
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
        .distinctBy(RecentSession::uuid)
        .filter { it.mode == mode }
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

private fun RecentSession.matches(normalizedQuery: String): Boolean =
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
