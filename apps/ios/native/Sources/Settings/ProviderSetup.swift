import Foundation
import Observation

/// One "add a model provider" attempt: the configuration and its credential are
/// saved together, so the user never has to visit the editor or account manager.
@MainActor
@Observable
final class ProviderSetup {
    let presetID: String
    /// The preset is already configured; submitting only adds another key to it.
    let extendsExisting: Bool
    var draft: ProviderEditorDraft
    private(set) var working = false
    var error: String?

    private let repository: ProviderRepository
    private let accounts: ProviderAccountRepository
    // Kept across retries so a lost reply cannot create the same account twice.
    private var accountID = UUID().uuidString.lowercased()
    private var needsReconnect = false

    init(presetID: String, repository: ProviderRepository? = nil, accounts: ProviderAccountRepository? = nil) {
        let repository = repository ?? .shared
        self.presetID = presetID
        self.repository = repository
        self.accounts = accounts ?? .shared
        let existing = repository.profiles.first {
            $0.profile.presetID == presetID && $0.profile.connections.isEmpty
                && repository.isOfficialEndpoint(for: $0.profile)
        }
        if let existing, let draft = repository.makeDraft(for: existing.id) {
            self.draft = draft
            extendsExisting = true
        } else {
            draft = repository.makeNewDraft(presetID: presetID)
            extendsExisting = false
            if presetID == "custom" {
                draft.profile.name = ""
                draft.profile.baseURL = ""
            }
        }
    }

    var isCustom: Bool { presetID == "custom" }
    var usesOAuth: Bool { presetID == "openai-chatgpt" }

    func canSubmit(key: String) -> Bool {
        if working { return false }
        if Self.trimmed(draft.profile.baseURL).isEmpty || Self.trimmed(draft.profile.modelID).isEmpty { return false }
        return usesOAuth || !Self.trimmed(key).isEmpty
    }

    /// Returns true once the provider is ready to use.
    func submit(key: String) async -> Bool {
        guard canSubmit(key: key) else { return false }
        working = true
        error = nil
        defer { working = false }
        if Self.trimmed(draft.profile.name).isEmpty {
            draft.profile.name = URL(string: Self.trimmed(draft.profile.baseURL))?.host() ?? repository.preset(for: presetID).name
        }
        // The runtime rejects accounts for a binding it has not loaded, so an
        // endpoint it does not know must be saved first. A built-in one is saved
        // last: a rejected key then leaves no half-configured provider behind.
        let bindingFirst = !extendsExisting && repository.requiresSavedAccountBinding(for: draft.profile)
        if bindingFirst {
            guard await saveProfile() else { return false }
            guard await accounts.refresh() else {
                error = String(localized: "provider_setup_not_ready")
                return false
            }
        }
        guard await saveAccount(key: Self.trimmed(key)) else { return false }
        if usesOAuth {
            guard await signIn() else { return false }
        }
        if !bindingFirst, !extendsExisting {
            guard await saveProfile() else { return false }
        }
        return true
    }

    private func saveProfile() async -> Bool {
        if let saved = repository.state(for: draft.id) {
            draft = ProviderEditorDraft(id: draft.id, isNew: false, profile: draft.profile)
            draft.profile.isDefault = saved.profile.isDefault
        }
        if needsReconnect {
            do { try await repository.reloadAccountBindings() } catch {
                self.error = error.localizedDescription
                return false
            }
            needsReconnect = false
        }
        if await repository.applyDraft(draft) { return true }
        error = repository.lastRepositoryError
        // Persisted, but the engine was not rebuilt; the next try must do that.
        needsReconnect = repository.state(for: draft.id) != nil
        return false
    }

    private func saveAccount(key: String) async -> Bool {
        let exists = accounts.snapshot.accounts.contains { $0.accountId == accountID }
        if exists, usesOAuth { return true }
        let command = exists
            ? ProviderAccountCommand(action: "set_credential", accountId: accountID)
            : ProviderAccountCommand(action: "add",
                providerId: repository.logicalProviderID(for: draft.profile), accountId: accountID,
                displayName: draft.profile.name,
                executionBindingId: repository.executionBindingIDs(for: draft.profile).first,
                authKind: usesOAuth ? "oauth" : "api_key")
        if await accounts.perform(command, credential: usesOAuth ? nil : key) { return true }
        error = accounts.errorMessage ?? String(localized: "provider_account_unconfirmed")
        return false
    }

    /// Waits for the device-code flow the account repository owns. A sign-in the
    /// user abandons must not leave an account that can never be used.
    private func signIn() async -> Bool {
        var failure: String?
        if await accounts.perform(.init(action: "begin_oauth", accountId: accountID)) {
            while accounts.deviceFlow != nil {
                do { try await Task.sleep(for: .milliseconds(200)) } catch { accounts.cancelDeviceOAuth() }
            }
        }
        failure = accounts.errorMessage
        await accounts.refresh()
        if let account = accounts.snapshot.accounts.first(where: { $0.accountId == accountID }),
           accounts.health(for: account)?.status == "ready" { return true }
        if accounts.snapshot.accounts.contains(where: { $0.accountId == accountID }) {
            _ = await accounts.perform(.init(action: "remove", accountId: accountID))
        }
        // The runtime retires removed identifiers.
        accountID = UUID().uuidString.lowercased()
        error = failure
        return false
    }

    private static func trimmed(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
