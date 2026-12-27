import Foundation
import XCTest
@testable import LingxiCode

final class TeamDataInteractionTests: XCTestCase {
    func testReleaseRoutesAndBridgeShareTheSamePolicy() {
        let allowed = DistributionFeatures.localApps
        DistributionFeatures.configureRuntime()
        #if canImport(harness_runtimeFFI)
        XCTAssertEqual(configureIosDistribution(localApps: !allowed), allowed)
        #endif
        XCTAssertEqual(DistributionFeatures.localDataSources, allowed)
        XCTAssertEqual(DistributionFeatures.datasetManagement, allowed)
        for link in ["lingxi://apps/demo", "https://lingxios.net/open/market/demo",
                     "lingxi://extensions/plugin/local-app-builder"] {
            XCTAssertEqual(CanonicalDeepLink.parse(link) != nil, allowed, link)
        }
        XCTAssertNotNil(CanonicalDeepLink.parse("lingxi://market/bot/demo?versionId=v1"))
        XCTAssertNotNil(CanonicalDeepLink.parse("lingxi://extensions/skill/visualize"))
        if allowed { XCTAssertNoThrow(try DistributionFeatures.requireLocalApps()) }
        else { XCTAssertThrowsError(try DistributionFeatures.requireLocalApps()) }
    }

    private let formFields = [
        ["id": "name", "label": "Item", "type": "string"],
        ["id": "price", "label": "Price", "type": "number"],
        ["id": "qty", "label": "Quantity", "type": "integer"],
        ["id": "paid", "label": "Paid", "type": "boolean"]
    ]

    func testNativeInsertFormStartsEmptyRequiresAllTypedValuesAndUsesOnlyServerFields() throws {
        let draft = try VisualizationDraft(action: "form", input: ["partition": "default"])
        XCTAssertTrue(draft.updates.isEmpty)
        let target = try draft.prepare(["access": "edit", "schemaVersion": 1, "formFields": formFields,
                                        "data": ["records": []], "canInsert": true])
        let fields = try XCTUnwrap(target.form)
        XCTAssertEqual(fields.map(\.id), ["name", "price", "qty", "paid"])
        XCTAssertEqual(fields.first?.label, "Item")
        XCTAssertTrue(fields.allSatisfy { target.text($0, proposed: [:], draft: [:]).isEmpty })
        var input = ["name": "Coffee", "price": "18.50", "qty": "2", "hidden": "ignored"]
        XCTAssertNil(target.formUpdates(proposed: [:], draft: input))
        input["paid"] = "false"
        let values = try XCTUnwrap(target.formUpdates(proposed: [:], draft: input))
        XCTAssertEqual(values.count, 4)
        XCTAssertEqual(values["name"] as? String, "Coffee")
        XCTAssertEqual(values["price"] as? Double, 18.5)
        XCTAssertEqual(values["qty"] as? Int, 2)
        XCTAssertEqual(values["paid"] as? Bool, false)
        XCTAssertNotNil(target.request(values)["value"])
        for (field, value) in [("price", "nan"), ("price", "infinity"), ("qty", "1.5"), ("paid", "yes"), ("name", " ")] {
            var invalid = input
            invalid[field] = value
            XCTAssertNil(target.formUpdates(proposed: [:], draft: invalid))
        }
    }

    func testNativeEditFormRebasesOnlyModifiedFieldsAfterConflict() throws {
        let draft = try VisualizationDraft(action: "form", input: ["record": "r", "expectedRevision": 1])
        func read(_ revision: Int, _ name: String) throws -> VisualizationWriteTarget {
            let row: [String: Any] = ["reference": ["record": "r", "revision": revision], "partition": "default",
                                      "value": ["name": name, "price": 18, "qty": 1, "paid": false]]
            return try draft.prepare(["access": "edit", "schemaVersion": 1, "data": ["records": [row]], "formFields": formFields])
        }
        let first = try read(1, "Coffee")
        XCTAssertNil(first.formUpdates(proposed: [:], draft: [:]))
        let changes = try XCTUnwrap(first.formUpdates(proposed: [:], draft: ["price": "20", "qty": "1"]))
        XCTAssertEqual(Set(changes.keys), ["price"])
        let next = try read(2, "Espresso")
        let fields = try XCTUnwrap(next.form)
        XCTAssertEqual(next.text(fields[0], proposed: changes, draft: [:]), "Espresso")
        XCTAssertEqual(next.text(fields[1], proposed: changes, draft: [:]), "20")
        let retried = try XCTUnwrap(next.formUpdates(proposed: changes, draft: [:]))
        XCTAssertEqual(Set(retried.keys), ["price"])
        XCTAssertEqual(next.request(retried)["expectedRevision"] as? Int, 2)
    }

    func testFormRejectsGuestValuesMissingAuthorityAndMalformedSchemas() throws {
        XCTAssertThrowsError(try VisualizationDraft(action: "form", input: ["partition": "default", "changes": ["price": 99]]))
        XCTAssertThrowsError(try VisualizationDraft(action: "form", input: ["record": "r"]))
        XCTAssertThrowsError(try VisualizationDraft(action: "form", input: ["record": "r", "expectedRevision": true]))
        let draft = try VisualizationDraft(action: "form", input: ["partition": "default"])
        var snapshot: [String: Any] = ["access": "edit", "schemaVersion": 1, "canInsert": true, "data": ["formFields": formFields]]
        XCTAssertThrowsError(try draft.prepare(snapshot))
        for invalid in [[], formFields + formFields, Array(repeating: formFields[0], count: 33),
                        [["id": "unsafe", "label": "Field", "type": "object"]]] {
            snapshot["formFields"] = invalid
            XCTAssertThrowsError(try draft.prepare(snapshot))
        }
        snapshot["formFields"] = formFields
        snapshot["requiresLocalApp"] = true
        XCTAssertThrowsError(try draft.prepare(snapshot))
        snapshot["requiresLocalApp"] = false
        snapshot["access"] = "live"
        XCTAssertThrowsError(try draft.prepare(snapshot))
    }

    func testPartitionChoiceAndInterruptedStop() throws {
        let draft = try VisualizationDraft(action: "insert", input: ["changes": ["price": 18]])
        let chosen = try VisualizationDraft(action: "insert", input: ["changes": ["price": 18], "partition": "west"])
        for allowed in [["east", "west"], ["default", "west"]] {
            let page: [String: Any] = ["access": "edit", "schemaVersion": 1, "canInsert": true,
                                        "partitions": allowed, "data": ["records": []]]
            XCTAssertThrowsError(try draft.prepare(page))
            XCTAssertEqual(try chosen.prepare(page).request(["price": 18])["partition"] as? String, "west")
        }
        let pending = ConversationData.PendingAccess(id: "old", dataset: "d", grant: "g", title: "Lunch", mode: "live")
        let stop = try pending.stopGrant.request(mode: "revoke")
        XCTAssertEqual(stop["grant"] as? String, "g")
        XCTAssertNotEqual(stop["operation"] as? String, pending.id)
        XCTAssertThrowsError(try pending.stopGrant.request(mode: "edit"))
    }

    func testInsertUsesPreflightScopeAndNativeValues() throws {
        let input: [String: Any] = ["changes": ["price": 18], "schemaVersion": 90, "operation": "untrusted"]
        let draft = try VisualizationDraft(action: "insert", input: input)
        var snapshot: [String: Any] = ["access": "edit", "schemaVersion": 4, "canInsert": true,
                                      "partitions": ["north"], "data": ["records": []]]
        let target = try draft.prepare(snapshot)
        let request = target.request(["price": 20])
        XCTAssertEqual(request["partition"] as? String, "north")
        XCTAssertEqual(request["schemaVersion"] as? Int, 4)
        XCTAssertEqual(request["value"] as? [String: Int], ["price": 20])
        XCTAssertNil(request["operation"])
        XCTAssertNil(request["changes"])
        let outside = try VisualizationDraft(action: "insert", input: ["changes": ["price": 10], "partition": "south"])
        XCTAssertThrowsError(try outside.prepare(snapshot))
        snapshot["canInsert"] = false
        XCTAssertThrowsError(try draft.prepare(snapshot))
        snapshot["canInsert"] = true
        snapshot["access"] = "live"
        XCTAssertThrowsError(try draft.prepare(snapshot))
        XCTAssertEqual(try VisualizationDraft.page(snapshot)["canInsert"] as? Bool, false)
        snapshot["access"] = "edit"
        snapshot["requiresLocalApp"] = true
        if !DistributionFeatures.localApps {
            XCTAssertThrowsError(try draft.prepare(snapshot))
            XCTAssertEqual(try VisualizationDraft.page(snapshot)["access"] as? String, "live")
        }
        XCTAssertThrowsError(try VisualizationDraft(action: "insert", input: ["changes": [:]]))
    }

    func testPatchDisplaysCurrentRecordAndUsesItsRevision() throws {
        let draft = try VisualizationDraft(action: "patch", input: ["record": "r", "changes": ["price": 20], "expectedRevision": 2])
        let row: [String: Any] = ["reference": ["record": "r", "revision": 3], "partition": "p", "value": ["price": 19]]
        let snapshot: [String: Any] = ["access": "edit", "schemaVersion": 1, "data": ["records": [row]]]
        let target = try draft.prepare(snapshot)
        XCTAssertEqual(target.before["price"] as? Int, 19)
        XCTAssertEqual(target.fields["expectedRevision"] as? Int, 3)
        XCTAssertEqual(draft.expectedRevision, 2)
        XCTAssertEqual(target.request(draft.updates)["changes"] as? [String: Int], ["price": 20])
        let different = try VisualizationDraft(action: "patch", input: ["record": "other", "expectedRevision": 2, "changes": ["price": 0]])
        XCTAssertThrowsError(try different.prepare(snapshot))
        XCTAssertNil(TeamDataValue.parse("true", like: 19))
        XCTAssertNil(TeamDataValue.parse("1", like: false))
        XCTAssertEqual(TeamDataValue.parse("20", like: 19) as? Int, 20)
        XCTAssertEqual(TeamDataValue.parse("001", like: "original") as? String, "001")
    }

    @MainActor
    func testLostResponseReusesOnlyTheSameUnresolvedIntent() async throws {
        let name = "lingxi.visualization.tests." + UUID().uuidString
        let store = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { store.removePersistentDomain(forName: name) }
        func submission(_ uid: String = "alice", amount: Int = 18) throws -> VisualizationSubmission {
            let key = TeamVisualizationTransfer.CacheKey(uid: uid, teamID: "team", generation: 1, channelGeneration: 2,
                                                        conversation: "channel", message: "message", version: "v")
            return try VisualizationSubmission(card: key, alias: "records", request: ["value": ["price": amount]], defaults: store)
        }
        let first = try submission()
        XCTAssertEqual(try submission().operation, first.operation)
        XCTAssertNotEqual(try submission("bob").operation, first.operation)
        XCTAssertNotEqual(try submission(amount: 19).operation, first.operation)
        first.finish()
        XCTAssertNotEqual(try submission().operation, first.operation)
    }

    func testPermissionsUseServerAuthorityAndIndependentGrants() throws {
        let list: [[String: Any]] = [
            ["dataset": "data", "grant": "a", "mode": "live", "canManage": false],
            ["dataset": "data", "grant": "b", "mode": "edit", "canManage": true, "canChangeMode": false],
            ["dataset": "data", "grant": "c", "mode": "edit", "canManage": true, "canChangeMode": true]
        ]
        let bytes = try JSONSerialization.data(withJSONObject: ["grants": list, "proposals": []])
        let grants = try ConversationData(bytes).grants
        XCTAssertThrowsError(try grants[0].request(mode: "revoke"))
        XCTAssertThrowsError(try grants[1].request(mode: "live"))
        XCTAssertEqual(try grants[1].request(mode: "revoke")["grant"] as? String, "b")
        XCTAssertEqual(try grants[2].request(mode: "live")["grant"] as? String, "c")
    }

    func testRenewalRequiresExplicitAuthorityAndBindsOnlyTheSelectedMode() throws {
        let token = String(repeating: "a", count: 41) + "-_"
        func grant(_ renewal: String?, manage: Bool = true, change: Bool? = true) throws -> ConversationData.Grant {
            var row: [String: Any] = ["grant": "g", "dataset": "d", "mode": "edit", "canManage": manage]
            row["renewal"] = renewal
            row["canChangeMode"] = change
            let bytes = try JSONSerialization.data(withJSONObject: ["grants": [row], "proposals": []])
            let data = try ConversationData(bytes)
            return try XCTUnwrap(data.grants.first)
        }
        let original = try grant(nil)
        XCTAssertThrowsError(try original.request(mode: "edit"))
        XCTAssertNil(try original.request(mode: "live")["renewal"])
        let renewal = try grant(token)
        for mode in ["edit", "live"] {
            let request = try renewal.request(mode: mode)
            XCTAssertEqual(request["mode"] as? String, mode)
            XCTAssertEqual(request["renewal"] as? String, token)
            XCTAssertEqual(request["grant"] as? String, "g")
        }
        XCTAssertNil(try renewal.request(mode: "revoke")["renewal"])
        XCTAssertThrowsError(try grant(token, manage: false).request(mode: "live"))
        XCTAssertThrowsError(try grant(token, change: false).request(mode: "edit"))
        XCTAssertThrowsError(try grant(token, change: nil).request(mode: "live"))
        XCTAssertThrowsError(try grant("invalid"))
        XCTAssertThrowsError(try grant(token + "="))
    }

    func testInterruptedAccessAndCreationResumeOnlyTheSignedOffIntent() throws {
        let change = ["dataset": "d", "grant": "g", "mode": "live", "operation": "original"]
        let row: [String: Any] = ["id": "create", "title": "ledger", "requester": "author", "action": "create",
                                  "teamOwned": true, "canDecide": true, "expiresAt": 4102444800000,
                                  "saving": true, "savingMode": "edit", "fields": [["id": "price", "type": "number"]]]
        let bytes = try JSONSerialization.data(withJSONObject: ["grants": [], "pendingAccess": [change], "proposals": [row]])
        let data = try ConversationData(bytes)
        let access = try XCTUnwrap(data.pendingAccess.first)
        XCTAssertEqual(access.request["operation"] as? String, "original")
        XCTAssertNil(access.request["renewal"])
        XCTAssertEqual(access.request["mode"] as? String, "live")
        let proposal = try XCTUnwrap(data.proposals.first)
        XCTAssertThrowsError(try proposal.decision(approve: false, edit: true))
        XCTAssertThrowsError(try proposal.decision(approve: true, edit: false))
        XCTAssertEqual(try proposal.decision(approve: true, edit: true)["mode"] as? String, "edit")
    }

    func testApprovalModeExpiryAndRecipient() throws {
        func proposal(team: Bool = true, allowed: Bool = true, expires: Double = 4102444800000) throws -> ConversationData.Proposal {
            let row: [String: Any] = ["id": "p", "title": "ledger", "requester": "user", "action": "create",
                                      "teamOwned": team, "canDecide": allowed, "expiresAt": expires, "botName": "Ledger",
                                      "fields": [["id": "price", "label": "Price", "type": "number"]], "value": ["price": 32]]
            let bytes = try JSONSerialization.data(withJSONObject: ["grants": [], "proposals": [row]])
            return try XCTUnwrap(ConversationData(bytes).proposals.first)
        }
        XCTAssertEqual(try proposal().decision(approve: true, edit: false)["mode"] as? String, "live")
        XCTAssertEqual(try proposal().decision(approve: true, edit: true)["mode"] as? String, "edit")
        XCTAssertEqual(try proposal(team: false).decision(approve: true, edit: false)["mode"] as? String, "edit")
        XCTAssertNil(try proposal().decision(approve: false, edit: true)["mode"])
        XCTAssertThrowsError(try proposal(allowed: false).decision(approve: true, edit: true))
        XCTAssertThrowsError(try proposal(expires: 1).decision(approve: true, edit: false))
    }
}
