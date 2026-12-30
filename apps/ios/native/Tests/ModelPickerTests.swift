import Foundation
import XCTest

@testable import LingxiCode

/// Pure model-picker and composer presentation policies that can be tested
/// without driving the SwiftUI hierarchy.
final class ModelPickerTests: XCTestCase {
    @MainActor
    func testRemotePickerUsesOnlyRemoteCatalogAndNeverConsultsLocalAccounts() {
        var localFilterCalled = false
        let references = ModelPickerSheet.modelReferences(
            available: ["remote/model", "remote/model", "remote/other"],
            projected: ["local/private"], usesLocalAccountCatalog: false
        ) { values in
            localFilterCalled = true
            return values.filter { $0 != "remote/model" }
        }
        XCTAssertEqual(references, ["remote/model", "remote/other"])
        XCTAssertFalse(localFilterCalled)
    }

    func testPickerBillingChannelsStayAdjacentAndPreserveExecutionReferences() {
        let sections = ModelDisplay.pickerSections(for: ["openai/shared-model", "anthropic/other", "openai-chatgpt/shared-model"],
            eligibleReferences: ["openai-chatgpt/shared-model"])
        XCTAssertEqual(sections.map(\.providerId), ["openai-chatgpt", "openai", "anthropic"])
        XCTAssertEqual(sections[0].models.map(\.reference), ["openai-chatgpt/shared-model"])
        XCTAssertEqual(sections[1].models.map(\.reference), ["openai/shared-model"])
    }

    private let catalog = [
        "anthropic/claude-sonnet-5",
        "anthropic/claude-opus-4-8",
        "openai/gpt-5.5",
        "deepseek/deepseek-flash",
        "openrouter/openrouter/auto",
    ]

    // MARK: composer presentation

    func testComposerShowsUnconfiguredInsteadOfEngineDefaultWithoutAProvider() {
        XCTAssertEqual(
            Composer.modelChipLabel(
                providerConfigured: false,
                availableModels: catalog,
                activeModelId: "anthropic/claude-sonnet-5"
            ),
            String(localized: "settings_provider_unconfigured")
        )
    }

    func testComposerShowsActiveModelWhenAProviderIsConfigured() {
        XCTAssertEqual(
            Composer.modelChipLabel(
                providerConfigured: true,
                availableModels: catalog,
                activeModelId: "anthropic/claude-sonnet-5"
            ),
            "Sonnet"
        )
    }

    func testComposerPrefersEffectiveModelSourceForDisplay() {
        XCTAssertEqual(
            Composer.modelChipLabel(
                providerConfigured: true,
                availableModels: catalog,
                activeModelId: "anthropic/known-route",
                activeModelDisplay: "claude-custom-2026"
            ),
            "claude-custom-2026"
        )
    }

    func testComposerKeepsLoadingStateWhileConfiguredCatalogIsPending() {
        XCTAssertEqual(
            Composer.modelChipLabel(
                providerConfigured: true,
                availableModels: [],
                activeModelId: ""
            ),
            String(localized: "composer_loading_model")
        )
    }

    func testComposerKeepsCurrentModelLabelWhenVisiblePickerRowsAreEmpty() {
        XCTAssertEqual(
            Composer.modelChipLabel(
                providerConfigured: true,
                availableModels: ["openai/gpt-5.6-terra"],
                activeModelId: "openai/gpt-5.6-sol"
            ),
            ModelDisplay.shortName(for: "openai/gpt-5.6-sol")
        )
    }

    // MARK: filter

    func testBlankQueryKeepsEveryReferenceInEngineOrder() {
        XCTAssertEqual(ModelDisplay.filter(catalog, matching: ""), catalog)
        XCTAssertEqual(ModelDisplay.filter(catalog, matching: "   "), catalog)
    }

    func testFilterMatchesFriendlyNameWireIdAndProviderName() {
        // Friendly display name ("Claude Sonnet 5"), not present in the wire id.
        XCTAssertEqual(
            ModelDisplay.filter(catalog, matching: "sonnet"),
            ["anthropic/claude-sonnet-5"])
        // Bare wire id.
        XCTAssertEqual(
            ModelDisplay.filter(catalog, matching: "gpt-5.5"),
            ["openai/gpt-5.5"])
        // Provider display name — "DeepSeek" is the label for provider id
        // "deepseek", and matching it must pull in that provider's models.
        XCTAssertEqual(
            ModelDisplay.filter(catalog, matching: "DeepSeek"),
            ["deepseek/deepseek-flash"])
    }

    func testFilterIsCaseInsensitiveAndPreservesOrder() {
        XCTAssertEqual(
            ModelDisplay.filter(catalog, matching: "CLAUDE"),
            ["anthropic/claude-sonnet-5", "anthropic/claude-opus-4-8"])
    }

    func testFilterReturnsEmptyWhenNothingMatches() {
        XCTAssertEqual(ModelDisplay.filter(catalog, matching: "llama"), [])
    }

    func testModelPickerEmptyStateDistinguishesNoVisibleFromNoMatches() {
        XCTAssertEqual(
            ModelPickerSheet.emptyStateKey(query: "", visibleModels: [], matches: []),
            "composer_no_visible_models"
        )
        XCTAssertEqual(
            ModelPickerSheet.emptyStateKey(query: "terra", visibleModels: ["openai/gpt-5.6-sol"], matches: []),
            "composer_no_matching_models"
        )
        XCTAssertNil(
            ModelPickerSheet.emptyStateKey(query: "", visibleModels: ["openai/gpt-5.6-sol"], matches: ["openai/gpt-5.6-sol"])
        )
    }

    /// An OpenRouter wire id contains a slash of its own, so the qualified
    /// reference has two. Searching for the bare id must still find it.
    func testFilterFindsAnAggregatorModelWhoseWireIdContainsASlash() {
        XCTAssertEqual(
            ModelDisplay.filter(catalog, matching: "openrouter/auto"),
            ["openrouter/openrouter/auto"])
    }

    /// Filtering feeds `sections(for:)`, so a provider whose models all filter
    /// out must disappear along with them.
    func testFilteredReferencesStillGroupByProvider() {
        let sections = ModelDisplay.sections(
            for: ModelDisplay.filter(catalog, matching: "claude"))
        XCTAssertEqual(sections.map(\.providerId), ["anthropic"])
        XCTAssertEqual(sections.first?.models.count, 2)
    }

    // MARK: recents

    private func makeRecents() throws -> (ModelRecents, UserDefaults, String) {
        let suite = "model-recents-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        return (ModelRecents(defaults: defaults), defaults, suite)
    }

    func testRecordMovesTheNewestPickToTheFront() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }

        recents.record("openai/gpt-5.5")
        recents.record("anthropic/claude-sonnet-5")

        XCTAssertEqual(
            recents.references(),
            ["anthropic/claude-sonnet-5", "openai/gpt-5.5"])
    }

    func testRecordingAnExistingReferenceMovesItInsteadOfDuplicating() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }

        recents.record("openai/gpt-5.5")
        recents.record("anthropic/claude-sonnet-5")
        recents.record("openai/gpt-5.5")

        XCTAssertEqual(
            recents.references(),
            ["openai/gpt-5.5", "anthropic/claude-sonnet-5"])
    }

    func testRecentsAreCappedAtTheLimitDroppingTheOldest() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }

        let picks = (0...ModelRecents.limit).map { "p\($0)/m\($0)" }
        picks.forEach(recents.record)

        XCTAssertEqual(recents.references().count, ModelRecents.limit)
        XCTAssertEqual(recents.references().first, picks.last)
        XCTAssertFalse(
            recents.references().contains(picks[0]),
            "the oldest pick must be forgotten")
    }

    func testBlankReferencesAreIgnored() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }

        recents.record("")
        recents.record("   ")

        XCTAssertEqual(recents.references(), [])
    }

    func testUnqualifiedPicksAreNeitherReadNorSaved() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(["unqualified", "/missing-provider", "missing-model/", "openrouter/nested/id"],
                     forKey: "conversation.model.recents")
        recents.record("bare")
        XCTAssertEqual(recents.references(), ["openrouter/nested/id"])
    }

    func testRecentsPersistAcrossInstances() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }

        recents.record("anthropic/claude-sonnet-5")

        XCTAssertEqual(
            ModelRecents(defaults: defaults).references(),
            ["anthropic/claude-sonnet-5"])
    }

    /// A remembered model whose provider was removed is no longer offered by the
    /// engine, so it must not be rendered as an unselectable row.
    func testResolvedDropsReferencesTheEngineNoLongerOffers() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }

        recents.record("deepseek/deepseek-flash")
        recents.record("anthropic/claude-sonnet-5")

        XCTAssertEqual(
            recents.resolved(against: ["anthropic/claude-sonnet-5", "openai/gpt-5.5"]),
            ["anthropic/claude-sonnet-5"])
        XCTAssertEqual(recents.resolved(against: []), [])
    }

    /// `resolved` reports recency order, not the catalog's order.
    func testResolvedKeepsRecencyOrderNotCatalogOrder() throws {
        let (recents, defaults, suite) = try makeRecents()
        defer { defaults.removePersistentDomain(forName: suite) }

        recents.record("openai/gpt-5.5")
        recents.record("deepseek/deepseek-flash")

        XCTAssertEqual(
            recents.resolved(against: catalog),
            ["deepseek/deepseek-flash", "openai/gpt-5.5"])
    }
}

final class SessionAccountPickerTests: XCTestCase {
    private let subscription = "openai-chatgpt"

    private func account(_ id: String, priority: UInt32 = 0, api: Bool = false, enabled: Bool = true,
                         scope: String = "local", generation: UInt64 = 1) -> ProviderAccount {
        ProviderAccount(accountId: id, providerId: "openai", displayName: "Work",
            authKind: api ? "api_key" : "oauth", executionBindingId: api ? "openai" : subscription,
            enabled: enabled, userPriority: priority, configRevision: 8, identityGeneration: generation,
            credentialRef: .init(storeScope: scope))
    }

    private func model(_ id: String, binding: String = "openai-chatgpt", accounts: [String]) -> ProviderAccountModelAvailability {
        .init(providerId: "openai", executionBindingId: binding, modelId: id, eligibleAccountIds: accounts,
              confirmedAccountIds: [], unverifiedAccountIds: accounts, forbiddenAccountIds: [])
    }

    private func directory(_ accounts: [ProviderAccount], selection: SessionAccountSelection? = nil,
                           current: String = "openai-chatgpt/shared", scope: String = "local") -> SessionAccountDirectory {
        let snapshot = ProviderAccountSnapshot(storeScope: scope, configRevision: 8, accounts: accounts, health: [],
            modelAvailability: [model("hidden", accounts: ["a"]), model("other", accounts: ["b"]),
                                model("shared", accounts: ["a", "b", "key", "disabled", "foreign"]),
                                model("nested/model", binding: "openai", accounts: ["key"]),
                                model("shared", binding: "openai", accounts: ["key"])])
        return SessionAccountDirectory(current: current, snapshot: snapshot, selection: selection,
            visible: ["openai-chatgpt/other", "openai/nested/model", "openai/shared"])
    }

    func testAccountRequiresTheCurrentCredentialScope() throws {
        var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(account("a"))) as? [String: Any])
        raw.removeValue(forKey: "credentialRef")
        XCTAssertThrowsError(try JSONDecoder().decode(ProviderAccount.self, from: JSONSerialization.data(withJSONObject: raw)))
        raw["credentialRef"] = ["secretRef": "unused"]
        XCTAssertThrowsError(try JSONDecoder().decode(ProviderAccount.self, from: JSONSerialization.data(withJSONObject: raw)))
    }

    func testOnlyExplicitCurrentSelectionsCanBeRestored() throws {
        let a = account("a"), b = account("b")
        let request = try directory([a, b]).request(.prefer(.init(a)))
        let wire = try JSONEncoder().encode(request)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: wire) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["action", "expectedRevision", "storeScope", "expectedModel",
                                        "targetModel", "confirmMetered", "selection"])
        XCTAssertEqual(json["expectedModel"] as? String, json["targetModel"] as? String)
        XCTAssertEqual(json["confirmMetered"] as? Bool, false)
        let choice = try XCTUnwrap(json["selection"] as? [String: Any])
        XCTAssertTrue(choice["pinned"] is NSNull)
        let decoder = JSONDecoder()
        func read(_ raw: [String: Any]) throws -> SessionAccountSelection {
            try decoder.decode(SessionAccountSelection.self, from: JSONSerialization.data(withJSONObject: raw))
        }
        XCTAssertEqual(try read(choice), request.selection)
        for key in ["storeScope", "providerId", "executionBindingId", "pinned", "order"] {
            var incomplete = choice
            incomplete.removeValue(forKey: key)
            XCTAssertThrowsError(try read(incomplete), key)
        }
        var invalid = choice
        invalid["order"] = [String]()
        XCTAssertThrowsError(try read(invalid))
        let first = try XCTUnwrap((choice["order"] as? [[String: Any]])?.first)
        invalid["order"] = [first, first]
        XCTAssertThrowsError(try read(invalid))
    }

    func testModelsAreBoundToTheExactAccountAndVisibilityWithStableLabels() {
        let rows = directory([account("a"), account("b", priority: 1), account("key", api: true),
                              account("disabled", enabled: false), account("foreign", scope: "elsewhere")]).rows
        XCTAssertEqual(rows.map { $0.account.accountId }, ["a", "b", "key"])
        XCTAssertEqual(rows.map(\.label), ["Work (1)", "Work (2)", "Work"])
        XCTAssertEqual(rows.map(\.models), [["openai-chatgpt/shared"],
                                          ["openai-chatgpt/shared", "openai-chatgpt/other"],
                                          ["openai/shared", "openai/nested/model"]])
    }

    func testMeteredPinCarriesOnlyTheConfirmedRouteAndIdentity() throws {
        let key = account("key", api: true)
        let identity = SessionAccountSelection.Identity(key)
        let catalog = directory([key])
        let action = SessionAccountDirectory.Action.pin(identity, "openai/nested/model")
        XCTAssertThrowsError(try catalog.request(action))
        XCTAssertThrowsError(try catalog.request(.pin(identity, "openai-chatgpt/shared"), confirmed: true))
        XCTAssertThrowsError(try catalog.request(.prefer(identity), confirmed: true))
        let request = try catalog.request(action, confirmed: true)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        XCTAssertEqual(json["action"] as? String, "set_session_account")
        XCTAssertEqual(json["storeScope"] as? String, "local")
        XCTAssertEqual(json["expectedRevision"] as? Int, 8)
        XCTAssertEqual(json["expectedModel"] as? String, "openai-chatgpt/shared")
        XCTAssertEqual(json["targetModel"] as? String, "openai/nested/model")
        XCTAssertEqual(json["confirmMetered"] as? Bool, true)
        let selection = try XCTUnwrap(json["selection"] as? [String: Any])
        let pin = try XCTUnwrap(selection["pinned"] as? [String: Any])
        XCTAssertEqual(Set(pin.keys), ["accountId", "identityGeneration"])
        XCTAssertEqual(pin["accountId"] as? String, "key")
        XCTAssertEqual(selection["executionBindingId"] as? String, "openai")
    }

    func testSelectionRoundTripRestoresOnlyTheMatchingGenerationAndScope() throws {
        let a = account("a")
        let catalog = directory([a])
        let action = SessionAccountDirectory.Action.pin(.init(a), "openai-chatgpt/shared")
        let request = try catalog.request(action)
        XCTAssertFalse(request.confirmMetered)
        let restored = try JSONDecoder().decode(SessionAccountSelection.self, from: JSONEncoder().encode(request.selection))
        XCTAssertEqual(directory([a], selection: restored).pinned?.account, a)
        XCTAssertNil(directory([account("a", generation: 2)], selection: restored).pinned)
        XCTAssertNil(directory([account("a", scope: "other")], selection: restored, scope: "other").pinned)
        XCTAssertNil(directory([a], selection: restored, current: "openai/shared").pinned)
        XCTAssertThrowsError(try directory([account("a", generation: 2)]).request(action))
        XCTAssertThrowsError(try directory([account("a", enabled: false)]).request(action))
        XCTAssertThrowsError(try directory([a]).request(.pin(.init(a), "openai-chatgpt/hidden")))
    }

    func testPreferSubscriptionChangesOnlyThisSessionAndAutomaticClearsWithExplicitNull() throws {
        let a = account("a"), b = account("b", priority: 1), key = account("key", api: true)
        let accounts = [a, b, key]
        let first = directory(accounts)
        let request = try first.request(.prefer(.init(b)))
        let choice = try XCTUnwrap(request.selection)
        XCTAssertNil(choice.pinned)
        XCTAssertEqual(choice.order.map(\.accountId), ["b", "a"])
        let restored = directory(accounts, selection: choice)
        XCTAssertEqual(restored.rows.map(\.label), ["Work (2)", "Work (1)", "Work"])
        XCTAssertEqual(directory(accounts).rows.map(\.label), ["Work (1)", "Work (2)", "Work"])
        let reset = try restored.request(.automatic)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(reset)) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["action", "expectedRevision", "storeScope", "expectedModel",
                                        "targetModel", "confirmMetered", "selection"])
        XCTAssertTrue(json["selection"] is NSNull)
        XCTAssertEqual(json["expectedModel"] as? String, json["targetModel"] as? String)
        XCTAssertEqual(json["confirmMetered"] as? Bool, false)
        XCTAssertEqual(reset.expectedModel, reset.targetModel)
    }
}
