package com.lingxi.code.inbox

internal object InboxReadPolicy {
    fun bridge(recalled: Boolean, authorKind: String, authorUid: String, viewer: String) =
        recalled || (authorKind == "user" && authorUid == viewer)

    // Only a server receipt covering the recipient's entire counted range is conclusive.
    fun count(kind: String, messages: Int, confirmed: Long, upper: Long): Int =
        if (kind == "bot_dm" && upper > 0 && confirmed >= upper) 0 else messages

    fun needsTally(count: Int, acknowledged: Boolean, discounted: Boolean) =
        count > 0 && acknowledged && !discounted

    fun unreadStart(kind: String, through: Long, first: Long, last: Long, latest: Long): Long? =
        if (kind == "bot_dm" && through in 0 until latest && (first > through + 1 || last <= through)) through + 1 else null
}
