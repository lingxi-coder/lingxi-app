package com.lingxi.code.inbox

internal data class TeamUnreadCounts(val count: Int = 0, val manualCount: Int = 0) {
    val badge get() = ConversationUnread(count.coerceIn(0, 100), manualCount > 0)

    operator fun plus(other: TeamUnreadCounts) = TeamUnreadCounts(count + other.count, manualCount + other.manualCount)
    operator fun minus(other: TeamUnreadCounts) = TeamUnreadCounts(count - other.count, manualCount - other.manualCount)

    companion object {
        fun forRow(row: InboxItem?) =
            if (row?.category == "team" && !row.archived) TeamUnreadCounts(row.unreadCount, if (row.manualUnread) 1 else 0)
            else TeamUnreadCounts()
    }
}

internal data class TeamUnreadTotals(
    private val server: Map<String, TeamUnreadCounts>? = null,
    val revision: Long = 0,
    private val confirmed: Map<String, Confirmed> = emptyMap(),
    private val awaitingBaseline: Set<String> = emptySet(),
) {
    val hasBaseline get() = server != null

    internal data class Confirmed(val before: TeamUnreadCounts, val after: InboxItem, val revision: Long)
    internal data class Refresh(val totals: TeamUnreadTotals, val deferred: Set<String>)

    fun acknowledge(ref: InboxRef, before: InboxItem?, after: InboxItem?): TeamUnreadTotals {
        if (after?.ref != ref || after.category != "team") return this
        val previous = before?.takeIf { it.ref == ref }?.let(TeamUnreadCounts::forRow)
        val next = TeamUnreadCounts.forRow(after)
        if (previous == next) return this
        val baseline = confirmed[ref.key]?.takeIf { it.after.ref == ref }?.before ?: previous ?: next
        val updated = Confirmed(baseline, after, revision + 1)
        return copy(revision = updated.revision, confirmed = confirmed + (ref.key to updated))
    }

    fun invalidate(teams: Set<String>): TeamUnreadTotals = copy(
        server = server?.minus(teams),
        confirmed = confirmed.filterValues { it.after.ref.sourceId !in teams },
        awaitingBaseline = awaitingBaseline - teams,
    )

    /** An overlapping write makes only its team's aggregate provisional. */
    fun refresh(updates: Map<String, TeamUnreadCounts>, teams: Set<String>?, since: Long, writing: Set<String> = emptySet()): Refresh {
        val deferred = writing + confirmed.values.filter { it.revision > since }.map { it.after.ref.sourceId }
        val affected = if (teams == null) deferred else deferred.intersect(teams)
        val retained = if (teams == null) server.orEmpty().filterKeys { it in affected } else server.orEmpty() - (teams - affected)
        val remaining = when {
            server == null -> affected
            teams == null -> awaitingBaseline.intersect(affected)
            else -> awaitingBaseline - (teams - affected)
        }
        return Refresh(copy(
            server = retained + (updates - affected),
            confirmed = confirmed.filterValues { entry ->
                val id = entry.after.ref.sourceId
                id in affected || teams != null && id !in teams
            },
            awaitingBaseline = remaining,
        ), affected)
    }

    fun badges(rows: Map<String, InboxItem>, pending: List<InboxOperation>): Map<String, ConversationUnread> {
        val totals = server?.toMutableMap() ?: mutableMapOf()
        val operations = pending.groupBy { it.ref.key }
        val keys = if (server == null) rows.keys else buildSet {
            addAll(operations.keys)
            addAll(confirmed.keys)
            if (awaitingBaseline.isNotEmpty()) {
                for ((key, row) in rows) if (row.ref.sourceId in awaitingBaseline) add(key)
            }
        }
        for (key in keys) {
            val cached = rows[key]
            val acknowledged = confirmed[key]?.takeIf { cached == null || cached.ref == it.after.ref }
            val row = (cached?.mergeTeamSnapshot(acknowledged?.after) ?: acknowledged?.after)
                ?.takeIf { it.category == "team" } ?: continue
            val displayed = operations[key].orEmpty().fold(row) { current, operation -> operation.apply(current) }
            val team = row.ref.sourceId
            val baseline = if (server == null || team in awaitingBaseline) TeamUnreadCounts()
                else acknowledged?.before ?: TeamUnreadCounts.forRow(row)
            totals[team] = (totals[team] ?: TeamUnreadCounts()) + TeamUnreadCounts.forRow(displayed) - baseline
        }
        return totals.mapValues { it.value.badge }.filterValues { it.active }
    }
}
