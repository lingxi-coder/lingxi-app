import SwiftUI

struct DesktopSkillsAdminPage: View {
    var initialID: String? = nil
    var initialScope: String? = nil
    var onBrowseSkills: (() -> Void)? = nil
    @State private var confirmBrowse = false
    @State private var initialSkillError: String?
    @State private var openedInitialID = false
    @State private var repository = DesktopSettingsRepository.shared
    @State private var target: SkillAdminIdentity?
    @State private var scope = "user"
    @State private var name = ""
    @State private var markdown = ""
    @State private var revision: String?
    @State private var writable = false
    private var entries: [SkillAdminCatalogEntry] { repository.skillCatalog?.entries ?? [] }
    private var trash: [SkillAdminTrashEntry] { repository.skillCatalog?.trash ?? [] }
    private var canSave: Bool {
        writable && repository.connected && !repository.saving &&
            !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    private var hasSkillChanges: Bool {
        guard let target else { return !name.isEmpty || !markdown.isEmpty }
        guard let document = repository.skillDocument, document.matches(selectedIdentity: target) else { return false }
        return name != document.name.displayValue || markdown != document.markdown
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SettingsConnectionStatus()
            if initialID != nil, repository.skillCatalog != nil, !openedInitialID {
                ContentUnavailableView(String(localized: "skills_unavailable"), systemImage: "link", description: Text(initialSkillError ?? String(localized: "skills_local_missing")))
            }
            HStack {
                if let onBrowseSkills {
                    Button("skills_browse_store") {
                        if hasSkillChanges { confirmBrowse = true } else { onBrowseSkills() }
                    }
                    .accessibilityIdentifier("settings.skills.browse")
                }
                Button("settings_parity_refresh_catalog") { Task { await load() } }.disabled(!repository.connected)
                Button("settings_parity_create_skill") { target = nil; name = ""; markdown = ""; revision = nil; writable = true }
                    .accessibilityIdentifier("settings.skill.create")
                    .disabled(!repository.connected)
            }
            ForEach(entries) { entry in
                Button {
                    open(entry.identity)
                } label: {
                    HStack { Text(entry.name.displayValue); Spacer(); Text(entry.source).foregroundStyle(.secondary) }
                }
            }
            if writable || target != nil {
                Picker(String(localized: "skills_source_label"), selection: $scope) { Text(String(localized: "settings_parity_user_layer")).tag("user"); Text(String(localized: "settings_parity_project_layer")).tag("project") }
                    .disabled(target != nil)
                TextField("settings_parity_skill_name", text: $name).textFieldStyle(.roundedBorder).disabled(!writable)
                TextEditor(text: $markdown).font(.system(.body, design: .monospaced)).frame(minHeight: 260)
                    .disabled(!writable || repository.saving).autocorrectionDisabled().textInputAutocapitalization(.never)
                if !writable { Label(String(localized: "skills_readonly_sources"), systemImage: "lock") }
                if target != nil && writable {
                    Menu(String(localized: "skills_move")) {
                        Button("settings_parity_user_layer") { move(to: "user") }.disabled(scope == "user")
                        Button("settings_parity_project_layer") { move(to: "project") }.disabled(scope == "project")
                    }.disabled(repository.saving)
                    Button("settings_parity_skill_trash", role: .destructive) {
                        Task { await repository.admin(domain: "skill", action: "trash_skill", skillTarget: target, scope: scope, revision: revision, mutation: true) }
                    }.disabled(repository.saving)
                }
            }
            if !trash.isEmpty {
                Text(String(localized: "skills_trash_title")).font(.headline)
                ForEach(trash) { entry in
                    Button(String(localized: "skills_restore_name \(entry.name.displayValue)")) {
                        Task { await repository.admin(domain: "skill", action: "restore_skill", skillTarget: entry.identity,
                                                      scope: entry.source, mutation: true) }
                    }.disabled(repository.saving)
                }
            }
        }
        .toolbar {
            if writable {
                SettingsConfirmAction(id: "settings.skill.save", label: "settings_parity_save_skill",
                                      enabled: canSave, action: save)
            }
        }
        .task(id: repository.sourceGeneration) { await load() }
        .onChange(of: repository.sourceGeneration) { _, _ in
            target = nil; name = ""; markdown = ""; revision = nil
            writable = false; confirmBrowse = false; openedInitialID = false; initialSkillError = nil
        }
        .onChange(of: repository.skillCatalog) { _, catalog in
            openInitialSkill()
            if let target, catalog?.entries.contains(where: { $0.identity == target }) != true {
                self.target = nil; writable = false; markdown = ""; revision = nil
            }
        }
        .onChange(of: repository.skillDocument) { _, _ in applySelectedDocument() }
        .alert(String(localized: "cron_discard_title"), isPresented: $confirmBrowse) {
            Button("cron_discard", role: .destructive) {
                if let target, let document = repository.skillDocument, document.identity == target {
                    name = document.name.displayValue
                    markdown = document.markdown
                } else {
                    name = ""
                    markdown = ""
                }
                onBrowseSkills?()
            }
            Button("common_cancel", role: .cancel) { }
        }
    }
    private func load() async { await repository.admin(domain: "skill", action: "get_catalog"); openInitialSkill() }
    private func openInitialSkill() {
        guard !openedInitialID, let initialID else { return }
        let candidates = repository.skillCatalog?.matching(link: initialID, scope: initialScope) ?? []
        guard candidates.count == 1, let entry = candidates.first else {
            initialSkillError = candidates.count > 1 ? String(localized: "skills_link_ambiguous") : String(localized: "skills_local_missing")
            return
        }
        openedInitialID = true
        open(entry.identity)
    }
    private func open(_ identity: SkillAdminIdentity) {
        guard target != identity || !writable else { return }
        target = identity
        writable = false
        name = ""; markdown = ""; revision = nil
        applySelectedDocument()
        Task { await repository.admin(domain: "skill", action: "get_document", skillTarget: identity) }
    }
    private func applySelectedDocument() {
        guard let target, let document = repository.skillDocument, document.identity == target else { return }
        name = document.name.displayValue
        markdown = document.markdown
        scope = document.source
        revision = document.revision
        writable = document.writable
    }
    private func move(to destination: String) {
        let id = target
        let expectedRevision = revision
        target = nil; writable = false
        Task { await repository.admin(domain: "skill", action: "move_skill", skillTarget: id, scope: destination, revision: expectedRevision, mutation: true) }
    }
    private func save() {
        guard canSave else { return }
        let generation = repository.sourceGeneration
        let payload = DesktopSettingsRepository.json(["name": name, "markdown": markdown])
        Task { [target, scope, revision] in
            guard generation == repository.sourceGeneration else { return }
            await repository.admin(domain: "skill", action: target == nil ? "create_skill" : "save_document",
                                   skillTarget: target, scope: scope, revision: revision, payload: payload, mutation: true)
        }
    }
}
