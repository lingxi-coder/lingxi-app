enum InboxReadPolicy {
    static func bridge(recalled: Bool, authorKind: String, authorUID: String?, viewer: String) -> Bool {
        recalled || (authorKind == "user" && authorUID?.utf8.elementsEqual(viewer.utf8) == true)
    }

    // Only a server receipt covering the recipient’s entire counted range is conclusive.
    static func count(kind: String, messages: Int, confirmed: Int, upper: Int) -> Int {
        kind == "bot_dm" && upper > 0 && confirmed >= upper ? 0 : messages
    }

    static func needsTally(count: Int, acknowledged: Bool, discounted: Bool) -> Bool {
        count > 0 && acknowledged && !discounted
    }

    static func unreadStart(kind: String, through: Int, first: Int, last: Int, latest: Int,
                            online: Bool = true, unread: Int = 1, automatic: Bool = true) -> Int? {
        guard online, unread > 0, automatic else { return nil }
        guard kind == "bot_dm", through >= 0, through < latest,
              first > through + 1 || last <= through else { return nil }
        return through + 1
    }
}
