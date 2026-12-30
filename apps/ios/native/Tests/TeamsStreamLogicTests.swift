import XCTest

@testable import LingxiCode

/// Spec §8.2: the rows of a message stream (date separators, the "new messages" divider, author grouping),
/// the rendered window and the time classes of the list, against the shared vectors (`stream`,
/// `visibleStart`, `listTimeKinds`, `dayLabelKinds`) produced by running Desktop's `stream.ts`.
final class TeamsStreamLogicTests: XCTestCase {
    private let utc = TimeZone(identifier: "UTC")!

    private func meta<T>(_ key: String, as _: T.Type = T.self) throws -> T {
        let document = try MobileVectors.document()
        return try XCTUnwrap((try XCTUnwrap(document["_meta"] as? [String: Any]))[key] as? T)
    }

    private func messages(_ rows: [[String: Any]]) throws -> [StreamMessage] {
        try rows.map {
            StreamMessage(id: try XCTUnwrap($0["id"] as? String), seq: try XCTUnwrap($0["seq"] as? Int),
                          authorKind: try XCTUnwrap($0["authorKind"] as? String), authorUid: try XCTUnwrap($0["authorUid"] as? String),
                          authorSharedBotId: $0["authorSharedBotId"] as? String, createdAtMs: ($0["createdAtMs"] as? NSNumber)?.int64Value,
                          recalled: $0["recalled"] as? Bool ?? false)
        }
    }

    /// "date:YYYY-MM-DD:today|yesterday|other", "unread", "message:<id>:head|grouped" (the vectors' encoding).
    private func encode(_ rows: [StreamRow]) -> [String] {
        rows.map {
            switch $0 {
            case let .date(key, _, kind): key + ":" + (kind == .today ? "today" : kind == .yesterday ? "yesterday" : "other")
            case .unread: "unread"
            case let .message(message, grouped): "message:\(message.id):" + (grouped ? "grouped" : "head")
            }
        }
    }

    private func rows(_ list: [StreamMessage], lastReadSeq: Int, uid: String = "u1") throws -> [String] {
        encode(TeamsStreamLogic.buildStreamRows(list, lastReadSeq: lastReadSeq, uid: uid, nowMs: try meta("nowMs"), zone: utc))
    }

    func testTheMainStreamAndItsAllReadVariant() throws {
        let stream = try XCTUnwrap(MobileVectors.section("stream") as? [String: Any])
        let list = try messages(try XCTUnwrap(stream["messages"] as? [[String: Any]]))
        XCTAssertEqual(list.count, 10)
        XCTAssertEqual(try rows(list, lastReadSeq: try XCTUnwrap(stream["lastReadSeq"] as? Int)), stream["expectRows"] as? [String])
        XCTAssertEqual(try rows(list, lastReadSeq: 10), stream["expectRowsAllRead"] as? [String])
        XCTAssertEqual(TeamsStreamLogic.firstUnreadMessage(list, lastReadSeq: 4, uid: "u1")?.id, stream["firstUnreadId"] as? String)
        XCTAssertNil(TeamsStreamLogic.firstUnreadMessage(list.filter(\.recalled), lastReadSeq: 0, uid: "u1"))
        XCTAssertEqual(TeamsStreamLogic.groupWindowMs, (stream["groupWindowMs"] as? NSNumber)?.int64Value)
    }

    func testOnlyOwnMessagesNeverAnchorTheDivider() throws {
        let own = try XCTUnwrap((try XCTUnwrap(MobileVectors.section("stream") as? [String: Any]))["ownOnly"] as? [String: Any])
        let list = try messages(try XCTUnwrap(own["messages"] as? [[String: Any]]))
        XCTAssertEqual(try rows(list, lastReadSeq: try XCTUnwrap(own["lastReadSeq"] as? Int)), own["expectRows"] as? [String])
        XCTAssertNil(TeamsStreamLogic.firstUnreadMessage(list, lastReadSeq: 0, uid: "u1"))
    }

    func testMoreStreamCases() throws {
        let stream = try XCTUnwrap(MobileVectors.section("stream") as? [String: Any])
        let cases = try XCTUnwrap(stream["more"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(cases.count, 6)
        for row in cases {
            let list = try messages(try XCTUnwrap(row["messages"] as? [[String: Any]]))
            XCTAssertEqual(try rows(list, lastReadSeq: try XCTUnwrap(row["lastReadSeq"] as? Int), uid: row["uid"] as? String ?? "u1"), row["expectRows"] as? [String], row["name"] as? String ?? "")
        }
    }

    func testAnEmptyConversationHasNoRows() throws {
        XCTAssertEqual(try rows([], lastReadSeq: 0), [])
    }

    func testScheduledMessagesGroupByTaskEvenWhenNamesMatchAndRunsChange() throws {
        let messages = try ["taskA", "taskB", "taskB"].enumerated().map { index, id in
            let json = """
            {"id":"m\(index)","seq":\(index),"changeSeq":\(index),"changeId":"c\(index)",
             "kind":"text","text":"summary","createdAt":"2026-11-01T12:00:00Z",
             "author":{"kind":"task","taskId":"\(id)","displayName":"Report","logicalRun":"run\(index)"}}
            """
            return StreamMessage(try JSONDecoder().decode(TeamMessage.self, from: Data(json.utf8)))
        }
        let rows = TeamsStreamLogic.buildStreamRows(messages, lastReadSeq: 3, uid: "u1", nowMs: 0, zone: utc)
        XCTAssertEqual(rows.compactMap { row -> Bool? in
            if case .message(_, let grouped) = row { return grouped }
            return nil
        }, [false, false, true])
    }

    // MARK: window

    /// "n1..n150 (150, alternating)" = n1..n150, odd seq by u2 and even by u1; "c1..c600 (600, all u2)" = c1..c600 by u2.
    private func windowMessages(_ description: String) throws -> [StreamMessage] {
        let pattern = try NSRegularExpression(pattern: #"^([a-z])1\.\.\1(\d+) \((\d+), (alternating|all u2)\)$"#)
        let range = NSRange(description.startIndex..., in: description)
        let match = try XCTUnwrap(pattern.firstMatch(in: description, range: range), description)
        func group(_ index: Int) -> String { String(description[Range(match.range(at: index), in: description)!]) }
        let prefix = group(1), count = try XCTUnwrap(Int(group(2))), alternating = group(4) == "alternating"
        XCTAssertEqual(Int(group(3)), count, description)
        return (1...count).map { seq in
            StreamMessage(id: "\(prefix)\(seq)", seq: seq, authorKind: "user", authorUid: alternating && seq % 2 == 0 ? "u1" : "u2", createdAtMs: nil)
        }
    }

    func testVisibleStart() throws {
        let section = try XCTUnwrap(MobileVectors.section("visibleStart") as? [String: Any])
        let constants = try XCTUnwrap(section["constants"] as? [String: Int])
        XCTAssertEqual(TeamsStreamLogic.windowSize, constants["WINDOW_SIZE"])
        XCTAssertEqual(TeamsStreamLogic.windowMax, constants["WINDOW_MAX"])
        XCTAssertEqual(TeamsStreamLogic.unreadContext, constants["UNREAD_CONTEXT"])
        let cases = try XCTUnwrap(section["cases"] as? [[String: Any]])
        XCTAssertEqual(cases.count, 6)
        for row in cases {
            let list = try windowMessages(try XCTUnwrap(row["messages"] as? String))
            let start = TeamsStreamLogic.visibleStart(list, startId: row["startId"] as? String, lastReadSeq: try XCTUnwrap(row["lastReadSeq"] as? Int), uid: "u1")
            XCTAssertEqual(start, row["expect"] as? Int, "\(row)")
        }
    }

    func testAskingForEarlierMessagesExtendsPastTheCapAndNeverBelowZero() throws {
        let list = try windowMessages("c1..c600 (600, all u2)")
        XCTAssertEqual(TeamsStreamLogic.visibleStart(list, startId: "c10", lastReadSeq: 600, uid: "u1"), 9, "the reader's request has no cap")
        XCTAssertEqual(TeamsStreamLogic.visibleStart(list, startId: "c600", lastReadSeq: 600, uid: "u1"), 500, "later than the window: unchanged")
        XCTAssertEqual(TeamsStreamLogic.visibleStart(list, startId: "gone", lastReadSeq: 600, uid: "u1"), 500, "an unknown id is ignored")
        XCTAssertEqual(TeamsStreamLogic.visibleStart([], startId: nil, lastReadSeq: 0, uid: "u1"), 0)
        XCTAssertEqual(TeamsStreamLogic.visibleStart(list, startId: nil, lastReadSeq: 0, uid: "u1", size: 10, max: 50), 550, "max bounds the widening")
    }

    // MARK: time classes

    func testListTimeKinds() throws {
        let nowMs: Int64 = try meta("nowMs")
        let rows = try MobileVectors.rows("listTimeKinds")
        XCTAssertEqual(rows.count, 9)
        for row in rows {
            let at = TeamsStreamLogic.parseInstant(row["at"] as? String)
            XCTAssertEqual(name(TeamsStreamLogic.listTimeKind(atMs: at, nowMs: nowMs, zone: utc)), row["expect"] as? String, "\(row)")
        }
    }

    func testDayLabelKinds() throws {
        let nowMs: Int64 = try meta("nowMs")
        let rows = try MobileVectors.rows("dayLabelKinds")
        XCTAssertEqual(rows.count, 4)
        for row in rows {
            let at = try XCTUnwrap(TeamsStreamLogic.parseInstant(try XCTUnwrap(row["at"] as? String)))
            XCTAssertEqual(name(TeamsStreamLogic.dayLabelKind(atMs: at, nowMs: nowMs, zone: utc)), row["expect"] as? String, "\(row)")
        }
    }

    private func name(_ kind: ListTimeKind) -> String {
        switch kind {
        case .none: "none"
        case .clock: "clock"
        case .yesterday: "yesterday"
        case .weekday: "weekday"
        case .dateThisYear: "dateThisYear"
        case .dateOtherYear: "dateOtherYear"
        }
    }

    private func name(_ kind: DayKind) -> String {
        switch kind {
        case .today: "today"
        case .yesterday: "yesterday"
        case .dateThisYear: "dateThisYear"
        case .dateOtherYear: "dateOtherYear"
        }
    }

    func testDayBoundariesFollowTheViewersZoneNotUTC() throws {
        let shanghai = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
        let losAngeles = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        // 2026-11-01T17:00Z is already 11-02 01:00 in Shanghai (today there), but 11-01 10:00 in Los Angeles (yesterday).
        let at = try XCTUnwrap(TeamsStreamLogic.parseInstant("2026-11-01T17:00:00Z"))
        let now = try XCTUnwrap(TeamsStreamLogic.parseInstant("2026-11-02T10:00:00Z"))
        XCTAssertEqual(TeamsStreamLogic.dayLabelKind(atMs: at, nowMs: now, zone: shanghai), .today)
        XCTAssertEqual(TeamsStreamLogic.dayLabelKind(atMs: at, nowMs: now, zone: losAngeles), .yesterday)
        XCTAssertEqual(TeamsStreamLogic.listTimeKind(atMs: at, nowMs: now, zone: shanghai), .clock)
        // The date row key is the viewer's local day.
        let message = StreamMessage(id: "a", seq: 1, authorKind: "user", authorUid: "u2", createdAtMs: at)
        let inShanghai = TeamsStreamLogic.buildStreamRows([message], lastReadSeq: 1, uid: "u1", nowMs: now, zone: shanghai)
        XCTAssertEqual(inShanghai.first?.key, "date:2026-11-02")
        let inLosAngeles = TeamsStreamLogic.buildStreamRows([message], lastReadSeq: 1, uid: "u1", nowMs: now, zone: losAngeles)
        XCTAssertEqual(inLosAngeles.first?.key, "date:2026-11-01")
    }

    func testTheYearRolloverIsAYesterdayAndAFutureTimeIsADate() throws {
        let now = try XCTUnwrap(TeamsStreamLogic.parseInstant("2026-01-01T09:00:00Z"))
        let lastNight = try XCTUnwrap(TeamsStreamLogic.parseInstant("2025-12-31T23:30:00Z"))
        XCTAssertEqual(TeamsStreamLogic.listTimeKind(atMs: lastNight, nowMs: now, zone: utc), .yesterday)
        XCTAssertEqual(TeamsStreamLogic.dayLabelKind(atMs: lastNight, nowMs: now, zone: utc), .yesterday)
        let earlier = try XCTUnwrap(TeamsStreamLogic.parseInstant("2025-12-20T12:00:00Z"))
        XCTAssertEqual(TeamsStreamLogic.listTimeKind(atMs: earlier, nowMs: now, zone: utc), .dateOtherYear)
        let future = try XCTUnwrap(TeamsStreamLogic.parseInstant("2026-03-05T12:00:00Z"))
        XCTAssertEqual(TeamsStreamLogic.listTimeKind(atMs: future, nowMs: now, zone: utc), .dateThisYear)
    }

    // MARK: ISO-8601 instants

    func testParseInstant() {
        XCTAssertEqual(TeamsStreamLogic.parseInstant("2026-11-02T10:00:00Z"), 1_793_613_600_000)
        XCTAssertEqual(TeamsStreamLogic.parseInstant("2026-11-02T10:00:00.5Z"), 1_793_613_600_500)
        XCTAssertEqual(TeamsStreamLogic.parseInstant("2026-11-02T10:00:00.123456Z"), 1_793_613_600_123)
        XCTAssertEqual(TeamsStreamLogic.parseInstant("2026-11-02T18:00:00+08:00"), 1_793_613_600_000)
        XCTAssertEqual(TeamsStreamLogic.parseInstant("2026-11-02T05:30:00-04:30"), 1_793_613_600_000)
        XCTAssertEqual(TeamsStreamLogic.parseInstant("1970-01-01T00:00:00Z"), 0)
        XCTAssertEqual(TeamsStreamLogic.parseInstant("1969-12-31T23:59:59.999Z"), -1)
        XCTAssertEqual(TeamsStreamLogic.parseInstant("2024-02-29T00:00:00Z"), 1_709_164_800_000, "a leap day")
        for bad in ["nope", "", "2026-11-02", "2026-11-02T10:00:00", "2026-13-02T10:00:00Z", "2026-02-30T10:00:00Z", "2025-02-29T10:00:00Z",
                    "2026-11-02T25:00:00Z", "2026-11-02T10:00:00.Z", "2026-11-02T10:00:00Zjunk", "2026-11-02 10:00:00Z"] {
            XCTAssertNil(TeamsStreamLogic.parseInstant(bad), bad)
        }
        XCTAssertNil(TeamsStreamLogic.parseInstant(nil))
    }

    func testAMessageTimeIsItsCreatedAtString() throws {
        let json = #"{"id":"m","seq":1,"author":{"kind":"user","uid":"u2"},"kind":"text","text":"hi","createdAt":"2026-11-02T10:00:00.250Z","changeSeq":1,"changeId":"c"}"#
        let message = try JSONDecoder().decode(TeamMessage.self, from: Data(json.utf8))
        XCTAssertEqual(message.createdAtMs, 1_793_613_600_250)
        let stream = StreamMessage(message)
        XCTAssertEqual(stream, StreamMessage(id: "m", seq: 1, authorKind: "user", authorUid: "u2", authorSharedBotId: nil, createdAtMs: 1_793_613_600_250, recalled: false))
        let unstamped = try JSONDecoder().decode(TeamMessage.self, from: Data(json.replacingOccurrences(of: #""2026-11-02T10:00:00.250Z""#, with: "null").utf8))
        XCTAssertNil(unstamped.createdAtMs)
    }

    func testABotMessageCarriesItsKeyIntoTheGroupingIdentity() throws {
        let json = #"{"id":"b","seq":2,"author":{"kind":"shared_bot","uid":"o","sharedBotId":"sharedbot_x"},"kind":"text","text":"","recalled":true,"changeSeq":1,"changeId":"c"}"#
        let message = try JSONDecoder().decode(TeamMessage.self, from: Data(json.utf8))
        let stream = StreamMessage(message)
        XCTAssertEqual(stream.authorSharedBotId, "sharedbot_x")
        XCTAssertTrue(stream.recalled)
        XCTAssertNil(stream.createdAtMs)
    }

    /// Separators are punctuation, the same in every language, so they live in code (docs/TEAMS-UI-POLISH.md U12).
    func testALineJoinsOnlyThePartsThatAreThere() {
        XCTAssertEqual(TeamsStreamLogic.joinedLine(["Owner", "3 members"]), "Owner · 3 members")
        XCTAssertEqual(TeamsStreamLogic.joinedLine([nil, "Admin"]), "Admin")
        XCTAssertEqual(TeamsStreamLogic.joinedLine(["", "  ", nil]), "")
        XCTAssertEqual(TeamsStreamLogic.joinedLine(["Online", nil, "Maintainer: Ann"]), "Online · Maintainer: Ann")
        XCTAssertEqual(TeamsStreamLogic.joinedLine([]), "")
    }

    func testASpokenLineJoinsWithPausesAndSkipsBlanks() {
        XCTAssertEqual(TeamsStreamLogic.spokenLine(["Ann", "Bot", "10:32", nil, "Hello there", ""]), "Ann, Bot, 10:32, Hello there")
        XCTAssertEqual(TeamsStreamLogic.spokenLine([nil, nil]), "")
    }
}

@MainActor
final class FirestoreRecoveryTests: XCTestCase {
    private final class Reader {
        var awaitingNetwork = true
    }

    func testVerifiedStartupKeepsAuthorizedDiskCache() async {
        let startup = FirestoreCacheStartup()
        startup.prepare(
            ownerMatches: true, deletionPending: false,
            writeFence: { XCTFail("Unexpected cleanup fence") },
            clear: { XCTFail("Unexpected disk deletion") },
            persistOwner: { XCTFail("Unexpected ownership change"); return false },
            finish: { _ in XCTFail("Unexpected cache replacement") }
        )
        XCTAssertFalse(startup.preparing)
        await startup.wait()
    }

    func testPendingCleanupFencesAllReadersUntilOwnerIsPublished() async {
        let startup = FirestoreCacheStartup()
        var events: [String] = []
        var owner = "previous"
        startup.prepare(
            ownerMatches: true, deletionPending: true,
            writeFence: { events.append("fence") },
            clear: {
                events.append("clear")
                await Task.yield()
                XCTAssertFalse(Task.isCancelled)
                owner = "restored"
            },
            persistOwner: { events.append(owner); return true },
            finish: { safe in events.append(safe ? "disk" : "memory") }
        )
        XCTAssertTrue(startup.preparing)
        XCTAssertEqual(events, ["fence"])
        startup.prepare(
            ownerMatches: false, deletionPending: true,
            writeFence: { XCTFail("Duplicate cleanup") },
            clear: { XCTFail("Duplicate deletion") },
            persistOwner: { XCTFail("Duplicate ownership change"); return false },
            finish: { _ in XCTFail("Duplicate completion") }
        )
        let cancelled = Task { await startup.wait() }
        cancelled.cancel()
        let reader = Task {
            await startup.wait()
            XCTAssertFalse(startup.preparing)
            events.append("read")
        }
        await cancelled.value
        await reader.value
        XCTAssertEqual(events, ["fence", "clear", "restored", "disk", "read"])
    }

    func testColdCleanupFailureNeverReopensUnverifiedDisk() async {
        for clearFails in [true, false] {
            let startup = FirestoreCacheStartup()
            var events: [String] = []
            startup.prepare(
                ownerMatches: false, deletionPending: false,
                writeFence: { events.append("fence") },
                clear: {
                    events.append("clear")
                    if clearFails { throw URLError(.cannotRemoveFile) }
                },
                persistOwner: { events.append("persist"); return false },
                finish: { safe in events.append(safe ? "disk" : "memory") }
            )
            await startup.wait()
            XCTAssertFalse(startup.preparing)
            XCTAssertEqual(events, clearFails ? ["fence", "clear", "memory"] : ["fence", "clear", "persist", "memory"])
        }
    }

    func testSecondOfflineScreenKeepsTheSharedProbeAlive() async {
        let recovery = FirestoreRecovery<Reader>()
        let first = Reader(), second = Reader()
        let probe = recovery.request(first) { readers in
            XCTAssertTrue(readers.stillWaiting { $0.awaitingNetwork })
            second.awaitingNetwork = false
            XCTAssertFalse(readers.stillWaiting { $0.awaitingNetwork })
        }
        recovery.request(second) { _ in XCTFail("Started a second probe") }
        recovery.request(second) { _ in XCTFail("Duplicate request started another probe") }
        first.awaitingNetwork = false
        await probe.value
        withExtendedLifetime(first) {}
    }

    func testLateJoinGetsTheEntireWindowWithoutExtendingTheFirstScreen() async {
        let recovery = FirestoreRecovery<Reader>()
        let first = Reader(), late = Reader()
        let probe = recovery.request(first) { readers in
            for _ in 0..<121 { readers.advance() }
            XCTAssertTrue(readers.hasRequests)
            recovery.request(late) { _ in XCTFail("Started a second probe") }
            readers.advance()
            XCTAssertTrue(readers.stillWaiting { reader in
                XCTAssertTrue(reader === late)
                return true
            })
            for _ in 0..<120 { readers.advance() }
            XCTAssertTrue(readers.hasRequests)
            readers.advance()
            XCTAssertFalse(readers.hasRequests)
        }
        await probe.value
        withExtendedLifetime(first) {}
    }

    func testProbeDoesNotKeepClosedScreensAlive() async {
        let recovery = FirestoreRecovery<Reader>()
        let probe = recovery.request(Reader()) { readers in
            XCTAssertFalse(readers.stillWaiting { _ in true })
        }
        await probe.value
    }

    func testOldProbeCannotClearNewRequestAfterRotation() async {
        let recovery = FirestoreRecovery<Reader>()
        let old = Reader(), current = Reader()
        var replacement: Task<Void, Never>?
        let first = recovery.request(old) { _ in
            recovery.cancel()
            replacement = recovery.request(current) { readers in
                XCTAssertTrue(readers.stillWaiting { reader in
                    XCTAssertTrue(reader === current)
                    return true
                })
                let joined = recovery.request(current) { _ in XCTFail("Lost the new probe") }
                XCTAssertEqual(joined, replacement)
            }
            XCTAssertTrue(Task.isCancelled)
        }
        await first.value
        await replacement?.value
        XCTAssertNotNil(replacement)
    }
}

#if DEBUG
import CryptoKit
import FirebaseCore
import FirebaseAuth
import FirebaseFirestore
#endif

#if DEBUG && !targetEnvironment(simulator)
/// Use the actual device SDK without touching the default app or an existing
/// user's cache. No emulator server, authentication, or server read is needed.
@MainActor
final class DeviceFirestoreStartupTests: XCTestCase {
    func testFirstLaunchClearsTheUnopenedStoreAndKeepsItsListener() async throws {
        let name = "ColdStore" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let options = FirebaseOptions(googleAppID: "1:1234567890:ios:0123456789abcdef", gcmSenderID: "1234567890")
        options.apiKey = "AIza" + String(repeating: "x", count: 35)
        options.projectID = "demo-lingxi-cache-startup"
        options.bundleID = try XCTUnwrap(Bundle.main.bundleIdentifier)
        FirebaseApp.configure(name: name, options: options)
        let app = try XCTUnwrap(FirebaseApp.app(name: name))
        let auth = Auth.auth(app: app)
        auth.useEmulator(withHost: "127.0.0.1", port: 9098)
        let db = Firestore.firestore(app: app)
        let settings = db.settings
        settings.host = "127.0.0.1:8085"
        settings.isSSLEnabled = false
        db.settings = settings
        let key = "firestore-owner." + name + "." + (options.projectID ?? "")
        let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        let marker = URL.applicationSupportDirectory.appendingPathComponent("firestore-cleanup-" + digest)
        let owner = marker.appendingPathExtension("owner")
        defer {
            try? FileManager.default.removeItem(at: marker)
            try? FileManager.default.removeItem(at: owner)
        }
        // A matching preference cannot authorize a cache without an owner
        // file. This unique, in-memory default never touches persisted accounts.
        UserDefaults.standard.register(defaults: [key: ""])
        XCTAssertFalse(FileManager.default.fileExists(atPath: owner.path))
        let cache = AccountFirestoreCache.install(db, auth: auth)
        XCTAssertTrue(cache.clearing)
        let deadline = ContinuousClock.now + .seconds(10)
        while cache.clearing && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertFalse(cache.clearing)
        XCTAssertTrue(cache.current === db)
        XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path))
        XCTAssertEqual(try Data(contentsOf: owner), Data(SHA256.hash(data: Data())))
        // First access starts the SDK token listener, after disk cleanup.
        let documents = try await db.collection("empty").getDocuments(source: .cache)
        XCTAssertTrue(documents.documents.isEmpty)
    }
}
#endif

#if DEBUG && targetEnvironment(simulator)

@MainActor
final class TeamCacheLifecycleTests: XCTestCase {
    func testDiskCacheAcrossProcessLogoutAndRevocation() async throws {
        let phase = ProcessInfo.processInfo.environment["TEAMS_CACHE_PHASE"]
        try XCTSkipUnless(phase == "warm" || phase == "offline", "Local Teams cache emulator only")
        let options = FirebaseOptions(googleAppID: "1:1234567890:ios:0123456789abcdef", gcmSenderID: "1234567890")
        options.apiKey = "AIza" + String(repeating: "x", count: 35)
        options.projectID = "demo-lingxi-teams-t0"
        options.bundleID = Bundle.main.bundleIdentifier!
        FirebaseApp.configure(name: "TeamsCacheTest", options: options)
        let app = try XCTUnwrap(FirebaseApp.app(name: "TeamsCacheTest"))
        let auth = Auth.auth(app: app)
        auth.useEmulator(withHost: "127.0.0.1", port: 9098)
        let db = Firestore.firestore(app: app)
        let settings = db.settings
        settings.host = "127.0.0.1:8085"
        settings.isSSLEnabled = false
        db.settings = settings
        let cache = AccountFirestoreCache.install(db, auth: auth)
        let base = URL(string: "http://127.0.0.1:41791")!
        func request(_ action: String) async throws -> Data {
            let (data, response) = try await URLSession.shared.data(from: URL(string: "/\(action)?client=ios", relativeTo: base)!)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            return data
        }
        func until(line: UInt = #line, _ ready: () -> Bool) async throws {
            let end = ContinuousClock.now + .seconds(25)
            while !ready() {
                if ContinuousClock.now > end {
                    XCTFail("Timed out waiting for cache lifecycle transition", line: line)
                    throw URLError(.timedOut)
                }
                try await Task.sleep(for: .milliseconds(50))
            }
        }
        let data = try await request("fixture")
        let row = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let uid = try XCTUnwrap(row["uid"] as? String)
        let team = try XCTUnwrap(row["teamId"] as? String)
        let chat = try XCTUnwrap(row["conversationId"] as? String)
        let token = try XCTUnwrap(row["customToken"] as? String)
        func count(_ source: FirestoreSource) async throws -> Int {
            try await cache.current.collection("teams/\(team)/conversations/\(chat)/messages").getDocuments(source: source).documents.count
        }
        try await until { !cache.clearing }
        XCTAssertTrue(cache.current === db, "Cold startup must keep the original unopened Firestore instance")
        if phase == "warm" {
            _ = try await auth.signIn(withCustomToken: token)
            let n = try await count(.server)
            XCTAssertEqual(n, 125)
            try await cache.current.terminate()
            return
        }
        XCTAssertEqual(auth.currentUser?.uid, uid)
        try await cache.current.disableNetwork()
        let warm = try await count(.cache)
        XCTAssertEqual(warm, 125)
        let first = cache.current
        try auth.signOut()
        try await until { !cache.clearing && first !== cache.current }
        let empty = try await count(.cache)
        XCTAssertEqual(empty, 0)
        _ = try await auth.signIn(withCustomToken: token)
        let n = try await count(.server)
        XCTAssertEqual(n, 125)
        let model = TeamMessagingModel(apiRoot: base.appendingPathComponent("v1/teams/messages"), auth: auth, db: db)
        model.start(uid: uid, scope: .init(teamId: team, generation: 1))
        model.resumeViewing()
        defer { model.stop() }
        try await until { model.cache?.conversations.contains(where: { $0.id == chat }) == true }
        model.select(chat)
        try await until { !model.offline && model.cache?.threads[chat]?.messages.last?.seq == 125 }
        let prior = cache.current
        AccountFirestoreCache.revoke(db, uid: uid)
        try await until { !cache.clearing && prior !== cache.current }
        try await until { !model.offline && model.cache?.threads[chat]?.messages.last?.seq == 125 }
        let retained = try await count(.cache)
        XCTAssertGreaterThan(retained, 0)
        let second = cache.current
        _ = try await request("revoke")
        try await until { model.revoked && !cache.clearing && second !== cache.current }
        let revoked = try await count(.cache)
        XCTAssertEqual(revoked, 0)
        try await cache.current.terminate()
    }

    func testConcurrentTeamsAndAccountSwitch() async throws {
        let phase = ProcessInfo.processInfo.environment["TEAMS_CACHE_PHASE"]
        try XCTSkipUnless(phase == "multi" || phase == "interrupted" || phase == "resume" || phase == "recovery")
        let options = FirebaseOptions(googleAppID: "1:1234567890:ios:0123456789abcdef", gcmSenderID: "1234567890")
        options.apiKey = "AIza" + String(repeating: "x", count: 35)
        options.projectID = "demo-lingxi-teams-t0"
        options.bundleID = Bundle.main.bundleIdentifier!
        FirebaseApp.configure(name: "CacheSwitch", options: options)
        let app = try XCTUnwrap(FirebaseApp.app(name: "CacheSwitch"))
        let auth = Auth.auth(app: app)
        auth.useEmulator(withHost: "127.0.0.1", port: 9098)
        let db = Firestore.firestore(app: app)
        let settings = db.settings
        settings.host = "127.0.0.1:8085"
        settings.isSSLEnabled = false
        db.settings = settings
        let cache = AccountFirestoreCache.install(db, auth: auth)
        struct Fixture: Decodable { let uid, teamId, conversationId, customToken: String }
        func request(_ action: String, _ client: String) async throws -> Data {
            let url = URL(string: "http://127.0.0.1:41791/\(action)?client=\(client)")!
            let (data,response) = try await URLSession.shared.data(from: url)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            return data
        }
        func fixture(_ client: String) async throws -> Fixture {
            let bytes = try await request("fixture", client)
            return try JSONDecoder().decode(Fixture.self, from: bytes)
        }
        func waitFor(_ line: UInt = #line, _ ready: () -> Bool) async throws {
            let end = ContinuousClock.now + .seconds(25)
            while !ready() {
                if ContinuousClock.now > end { XCTFail("Cache transition timeout", line: line); throw URLError(.timedOut) }
                try await Task.sleep(for: .milliseconds(40))
            }
        }
        func count(_ f: Fixture, _ source: FirestoreSource) async throws -> Int {
            try await cache.current.collection("teams/\(f.teamId)/conversations/\(f.conversationId)/messages")
                .getDocuments(source: source).documents.count
        }
        let a = try await fixture("ios-second")
        try await waitFor { !cache.clearing }
        XCTAssertTrue(cache.current === db, "Cold startup must keep the original unopened Firestore instance")
        if phase == "resume" {
            XCTAssertEqual(auth.currentUser?.uid, a.uid)
            try await cache.current.disableNetwork()
            let n = try await count(a, .cache)
            XCTAssertEqual(n, 0)
            return
        }
        _ = try await auth.signIn(withCustomToken: a.customToken)
        cache.accountChanged()
        try await waitFor { !cache.clearing }
        let loaded = try await count(a, .server)
        XCTAssertEqual(loaded, 125)
        if phase == "recovery" {
            cache.restartTransport()
            try await waitFor { !cache.clearing }
            let preserved = try await count(a, .cache)
            XCTAssertEqual(preserved, 125)
            cache.restartTransport()
            AccountFirestoreCache.revoke(db, uid: a.uid)
            try await waitFor { !cache.clearing }
            let revoked = try await count(a, .cache)
            XCTAssertEqual(revoked, 0)
            let refreshed = try await count(a, .server)
            XCTAssertEqual(refreshed, 125)

            // A directory in place of this fixture's owner file forces a
            // real atomic write failure without filling the host volume.
            let key = "firestore-owner." + app.name + "." + (app.options.projectID ?? "")
            let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
            let marker = URL.applicationSupportDirectory.appendingPathComponent("firestore-cleanup-" + digest)
            let file = marker.appendingPathExtension("owner")
            let fm = FileManager.default
            try fm.removeItem(at: file)
            try fm.createDirectory(at: file, withIntermediateDirectories: false)
            do {
                defer { try? fm.removeItem(at: file) }
                AccountFirestoreCache.revoke(db, uid: a.uid)
                try await waitFor { !cache.clearing }
                XCTAssertTrue(fm.fileExists(atPath: marker.path))
                XCTAssertTrue(cache.current.settings.cacheSettings is MemoryCacheSettings)
                let empty = try await count(a, .cache)
                XCTAssertEqual(empty, 0)
            }
            AccountFirestoreCache.revoke(db, uid: a.uid)
            try await waitFor { !cache.clearing }
            XCTAssertFalse(fm.fileExists(atPath: marker.path))
            XCTAssertFalse(cache.current.settings.cacheSettings is MemoryCacheSettings)
            let cleared = try await count(a, .cache)
            XCTAssertEqual(cleared, 0)
            return
        }
        if phase == "interrupted" {
            AccountFirestoreCache.revoke(db,uid:a.uid)
            XCTAssertTrue(cache.clearing)
            try Data("armed".utf8).write(to: FileManager.default.temporaryDirectory.appendingPathComponent("r8-armed"))
            // Hold the main actor until the external simulator controller terminates the test host.
            let deadline = Date().addingTimeInterval(35)
            while Date() < deadline { usleep(100_000) }
            XCTFail("Host not stopped"); return
        }
        let b = try await fixture("desktop")
        let primary = try await fixture("ios")
        func viewer(_ item: Fixture) -> TeamMessagingModel {
            let model = TeamMessagingModel(apiRoot: URL(string: "http://127.0.0.1:41791/v1/teams/messages")!, auth: auth, db: db)
            model.start(uid: item.uid, scope: .init(teamId: item.teamId, generation: 1))
            model.resumeViewing()
            return model
        }
        let one = viewer(primary), two = viewer(a)
        defer { one.stop(); two.stop() }
        try await waitFor { one.directoryReady && two.directoryReady }
        one.select(primary.conversationId); two.select(a.conversationId)
        try await waitFor { !one.offline && !two.offline }
        let old = cache.current
        _ = try await request("revoke", "ios")
        try await waitFor { one.revoked && !cache.clearing && old !== cache.current && !two.offline }
        let removed = try await count(primary,.cache), retained = try await count(a,.cache)
        XCTAssertEqual(removed,0); XCTAssertGreaterThan(retained,0)
        XCTAssertNil(one.cache)
        for target in [b,a,b,a] {
            let previous = cache.current
            _ = try await auth.signIn(withCustomToken: target.customToken)
            cache.accountChanged()
            try await waitFor { !cache.clearing && previous !== cache.current }
            let other = try await count(target.uid == b.uid ? a : b,.cache)
            XCTAssertEqual(other,0)
            let n = try await count(target,.server)
            XCTAssertEqual(n,125)
        }
        try auth.signOut()
        AccountFirestoreCache.signedOut(db)
        _ = try await auth.signIn(withCustomToken: a.customToken)
        cache.accountChanged()
        try await waitFor { !cache.clearing }
        let after = try await count(a,.cache)
        XCTAssertEqual(after,0)
    }
}
#endif
