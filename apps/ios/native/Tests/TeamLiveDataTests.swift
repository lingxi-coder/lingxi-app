import Foundation
import XCTest
@testable import LingxiCode

/// What a phone reads of a cloud live dataset (Data API protocol 4): the table from `describe`, the `queryLive` request for sort, filter and
/// the keyset page, the reply, the provider list, and the message of each refusal.
final class TeamLiveDataTests: XCTestCase {
    private func object(_ json: String) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    }

    private func makeTable(key: String = #"["id"]"#) throws -> LiveTable {
        try LiveTable.parse(describe: object("""
        {"schema":{"title":"Orders","type":"object","properties":{
          "total":{"type":"string","x-lingxi-type":"decimal"},"qty":{"type":["integer","null"]},"id":{"type":"integer"},
          "paid":{"type":"boolean"},"ratio":{"type":"number"},"status":{"type":"string"}}},
         "backing":{"kind":"table","provider":"pg","key":\(key)},"mode":"live","provider":{"id":"pg","name":"Shop","plane":"cloud","online":true}}
        """), dataset: "orders")
    }

    private func json(_ value: Any) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), as: UTF8.self)
    }

    func testTableKeepsTheKeyFirstAndTypesColumns() throws {
        let table = try makeTable()
        XCTAssertEqual(table.title, "Orders")
        XCTAssertEqual(table.columns.map(\.name), ["id", "paid", "qty", "ratio", "status", "total"])
        XCTAssertEqual(table.columns.first { $0.name == "qty" }?.kind, .integer)
        XCTAssertEqual(table.columns.first { $0.name == "ratio" }?.kind, .number)
        XCTAssertEqual(table.columns.first { $0.name == "paid" }?.kind, .boolean)
        XCTAssertEqual(table.columns.first { $0.name == "total" }?.kind, .text)
        XCTAssertTrue(table.pageable)
        XCTAssertFalse(try makeTable(key: #"["missing"]"#).pageable)
        XCTAssertThrowsError(try LiveTable.parse(describe: object(#"{"schema":{"properties":{}}}"#), dataset: "d"))
    }

    func testDefaultQueryOrdersByTheKeyAndSelectsNothing() throws {
        let command = LiveQuery().command(in: try makeTable())
        XCTAssertEqual(try json(command), #"{"orderBy":[{"dir":"asc","field":"id"}]}"#)
    }

    func testSortByAnotherColumnEndsWithTheKey() throws {
        var query = LiveQuery()
        query.sort = "status"
        query.descending = true
        XCTAssertEqual(try json(query.command(in: try makeTable())),
                       #"{"orderBy":[{"dir":"desc","field":"status"},{"dir":"asc","field":"id"}]}"#)
    }

    func testSortByTheKeyKeepsItInPlaceAndCompositeKeysEndWithTheWholeKey() throws {
        var query = LiveQuery()
        query.descending = true
        XCTAssertEqual(try json(query.command(in: try makeTable())), #"{"orderBy":[{"dir":"desc","field":"id"}]}"#)
        let composite = try makeTable(key: #"["status","id"]"#)
        query.sort = "id"
        XCTAssertEqual(try json(query.command(in: composite)),
                       #"{"orderBy":[{"dir":"asc","field":"status"},{"dir":"desc","field":"id"}]}"#)
    }

    func testFilterValuesFollowTheColumnType() throws {
        let table = try makeTable()
        func value(_ column: String, _ text: String) -> Any? {
            LiveQuery(filterColumn: column, filterText: text).filterValue(in: table)
        }
        XCTAssertEqual(value("status", "paid") as? String, "paid")
        XCTAssertNil(value("status", ""))
        XCTAssertEqual(value("qty", " 12 ") as? Int64, 12)
        XCTAssertNil(value("qty", "1.5"))
        XCTAssertEqual(value("ratio", "0.25") as? Double, 0.25)
        XCTAssertNil(value("ratio", "nan"))
        XCTAssertEqual(value("paid", "TRUE") as? Bool, true)
        XCTAssertNil(value("paid", "yes"))
        XCTAssertNil(value("gone", "x"))
        XCTAssertTrue(LiveQuery().valid(in: table))
        XCTAssertFalse(LiveQuery(filterColumn: "qty", filterText: "x").valid(in: table))
    }

    func testFilterAndCursorAreSent() throws {
        var query = LiveQuery()
        query.filterColumn = "status"
        query.filterText = "paid"
        let command = query.command(in: try makeTable(), after: [41])
        XCTAssertEqual(try json(command),
                       #"{"after":[41],"orderBy":[{"dir":"asc","field":"id"}],"where":{"field":"status","op":"eq","value":"paid"}}"#)
        // Without the whole key the order cannot end with it, so no cursor is sent.
        let unkeyed = try makeTable(key: #"["missing"]"#)
        XCTAssertNil(LiveQuery().command(in: unkeyed, after: [1])["after"])
        XCTAssertNil(LiveQuery().command(in: unkeyed)["orderBy"])
    }

    @MainActor
    func testLatePageDoesNotChangeNewQueryAndRevocationRemovesAllRows() async throws {
        let pages = LivePages(), table = try makeTable()
        let a = LiveQuery(filterColumn: "status", filterText: "A")
        let b = LiveQuery(filterColumn: "status", filterText: "B")
        func page(_ id: Int) -> [String: Any] { ["rows": [["id": id]], "after": [id], "truncated": true] }
        await pages.load(table: table, query: a, read: { _ in page(10) })?.value
        var resume: CheckedContinuation<Void, Never>?
        let old = pages.load(table: table, query: a, more: true) { _ in
            await withCheckedContinuation { resume = $0 }
            return page(20)
        }
        while resume == nil { await Task.yield() }
        await pages.load(table: table, query: b, read: { _ in page(30) })?.value
        resume?.resume()
        await old?.value
        XCTAssertEqual(pages.records.rows.count, 1)
        XCTAssertEqual(pages.records.after?.first as? Int, 30)
        XCTAssertFalse(pages.loading)
        await pages.load(table: table, query: b, more: true, read: { _ in throw URLError(.timedOut) })?.value
        XCTAssertEqual(pages.records.rows.count, 1)
        await pages.load(table: table, query: b, more: true, read: { _ in throw TeamMessageFailure(code: "LIVE_GRANT_CHANGED") })?.value
        XCTAssertEqual(pages.failure, .access)
        XCTAssertTrue(pages.records.rows.isEmpty)
        XCTAssertFalse(pages.records.hasMore)
    }

    func testPagesAppendAndStopWhenTheServiceDoes() throws {
        let table = try makeTable()
        var records = LiveRecords()
        try records.append(object(#"{"rows":[{"id":1,"status":"open","qty":null,"paid":false,"zeta":{"a":1}},{"id":2,"status":"paid"}],"after":[2],"truncated":true}"#), table: table)
        XCTAssertEqual(records.rows.map(\.id), [0, 1])
        XCTAssertTrue(records.hasMore)
        XCTAssertEqual(records.after?.first as? Int, 2)
        XCTAssertEqual(records.rows[0].cells.map(\.column), ["id", "paid", "qty", "status", "zeta"])
        XCTAssertEqual(records.rows[0].cells.map(\.value), ["1", "false", nil, "open", #"{"a":1}"#])
        XCTAssertEqual(records.rows[1].cells.map(\.column), ["id", "status"])
        try records.append(object(#"{"rows":[{"zz":"last","aa":null,"qty":null,"id":3}],"truncated":false}"#), table: table)
        XCTAssertEqual(records.rows[2].cells.map(\.column), ["id", "qty", "aa", "zz"])
        XCTAssertEqual(records.rows[2].cells.map(\.value), ["3", nil, nil, "last"])
        XCTAssertEqual(records.rows.map(\.id), [0, 1, 2])
        XCTAssertFalse(records.hasMore)
    }

    func testAMalformedReplyIsRefused() throws {
        let table = try makeTable()
        var records = LiveRecords()
        XCTAssertThrowsError(try records.append(object(#"{"rows":[]}"#), table: table))
        XCTAssertThrowsError(try records.append(object(#"{"rows":[],"truncated":true}"#), table: table))
        XCTAssertThrowsError(try records.append(object(#"{"rows":{},"truncated":false}"#), table: table))
    }

    func testProvidersParseExhaustively() throws {
        let list = try DatasetProvider.parseList(object("""
        {"providers":[
          {"provider":"pg","kind":"postgres","name":"Shop","plane":"cloud","enabled":true,"hint":"app@db.example.com","secretSet":true,"connection":{}},
          {"provider":"mac","kind":"files","name":"Docs","plane":"desktop","enabled":false,"device":"Studio"},
          {"provider":"s3","kind":"objects","name":"Logs","plane":"cloud","enabled":true,"hint":null}]}
        """))
        XCTAssertEqual(list.map(\.kind), [.postgres, .files, .objects])
        XCTAssertEqual(list.map(\.plane), [.cloud, .desktop, .cloud])
        XCTAssertEqual(list[0].hint, "app@db.example.com")
        XCTAssertNil(list[2].hint)
        XCTAssertEqual(list[1].device, "Studio")
        XCTAssertFalse(list[1].enabled)
        for bad in [#"{"provider":"x","kind":"oracle","name":"n","plane":"cloud","enabled":true}"#,
                    #"{"provider":"x","kind":"redis","name":"n","plane":"lan","enabled":true}"#,
                    #"{"provider":"x","kind":"redis","name":"n","plane":"desktop","enabled":true}"#,
                    #"{"provider":"x","kind":"redis","name":"n","plane":"cloud"}"#] {
            XCTAssertThrowsError(try DatasetProvider.parse(object(bad)), bad)
        }
        for kind in ["postgres", "mysql", "sqlite", "mongodb", "redis", "files", "objects"] { XCTAssertNoThrow(try DatasetProviderKind(wire: kind)) }
    }

    func testEachRefusalHasItsMessage() {
        let cases: [(String?, LiveFailure)] = [
            ("PROVIDER_BUSY", .busy), ("PROVIDER_DISABLED", .disabled), ("PROVIDER_CREDENTIAL", .credential),
            ("DATA_ACCESS_REQUIRED", .access), ("LIVE_GRANT_CHANGED", .access), ("PROVIDER_IN_USE", .inUse),
            ("invalid_query", .unreadable), ("limit_exceeded", .unreadable), ("projection_exceeds_grant", .unreadable),
            ("unsupported_by_provider", .unreadable), ("partition_empty", .unreadable), ("scan_budget_exceeded", .unreadable),
            ("provider_unavailable", .unreadable), ("PROVIDER_ADDRESS", .unreadable),
            ("DATA_UNAVAILABLE", .unavailable), (nil, .unavailable),
        ]
        for (code, failure) in cases { XCTAssertEqual(LiveFailure(code: code), failure, code ?? "nil") }
        XCTAssertEqual(LiveFailure(TeamMessageFailure(code: "PROVIDER_BUSY")), .busy)
        XCTAssertEqual(Set(cases.map { $0.1.messageKey }).count, 7)
    }
}

final class TeamDatasetWriteTargetTests: XCTestCase {
    func testCurrentSchemaIsUsedWithoutRewritingHistoricalReferenceOrRevision() throws {
        let historical = DatasetResourceRef.record(dataset: "orders", record: "one", revision: 7, schemaVersion: 1)
        let target = try TeamDatasetWriteTarget(reference: historical,
                                                activeSchemaVersion: TeamDatasetWriteTarget.activeVersion(2), partition: "north")
        let value: [String: Any] = ["qty": 9, "tag": "pending"]
        let command = target.command(value)
        XCTAssertEqual(target.reference, historical)
        XCTAssertEqual(command["action"] as? String, "put")
        XCTAssertEqual(command["record"] as? String, "one")
        XCTAssertEqual(command["partition"] as? String, "north")
        XCTAssertEqual(command["expectedRevision"] as? Int64, 7)
        XCTAssertEqual(command["schemaVersion"] as? Int64, 2)
        let expectedValue: [String: AnyHashable] = ["qty": 9, "tag": "pending"]
        XCTAssertEqual(command["value"] as? [String: AnyHashable], expectedValue)
        XCTAssertEqual(try JSONSerialization.data(withJSONObject: command, options: [.sortedKeys]),
                       try JSONSerialization.data(withJSONObject: target.command(value), options: [.sortedKeys]))
        let unchanged = try TeamDatasetWriteTarget(reference: historical, activeSchemaVersion: 1, partition: "north")
        XCTAssertEqual(unchanged.command(value)["schemaVersion"] as? Int64, 1)
    }

    func testMalformedActiveSchemaAndRowNewerThanDescribeFailClosed() throws {
        for invalid: Any? in [nil, NSNull(), true, "2", 2.5, 0, -1, Int64(9_007_199_254_740_992)] {
            XCTAssertThrowsError(try TeamDatasetWriteTarget.activeVersion(invalid)) {
                XCTAssertEqual(($0 as? TeamMessageFailure)?.code, "INVALID_DATA")
            }
        }
        let newer = DatasetResourceRef.record(dataset: "orders", record: "one", revision: 8, schemaVersion: 3)
        XCTAssertThrowsError(try TeamDatasetWriteTarget(reference: newer, activeSchemaVersion: 2, partition: "north")) {
            XCTAssertEqual(($0 as? TeamMessageFailure)?.code, "DATA_CONFLICT")
        }
    }
}
