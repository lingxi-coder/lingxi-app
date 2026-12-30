import SwiftUI

struct ConnectPage: View {
    var onPresentation: (UUID, Bool) -> Void = { _, _ in }

    var body: some View {
        let owner = FirebaseAccount.shared.connectOwner
        let repository = ConnectRepository(storage: SecureStorageImpl(), uid: owner.uid) {
            FirebaseAccount.shared.connectOwner == owner
        }
        ConnectList(repository: repository, onPresentation: onPresentation)
            .id(owner.generation)
    }
}

private struct ConnectSelection: Identifiable {
    let existing: ConnectChannel?
    var id: String { existing?.id ?? "add" }
}

enum ConnectFieldGroup: String, CaseIterable {
    case access = "connect_section_access"
    case identity = "connect_section_identity"
    case connection = "connect_section_connection"

    static func group(for key: String) -> Self {
        switch key {
        case "ALLOW", "ROOMS": .access
        case "SERVER", "PORT", "GRAPH_VERSION", "AUDIENCE": .connection
        default: .identity
        }
    }
}

extension ConnectChannel {
    private static let monograms = [
        "fakechat": "FC", "weixin": "WX", "telegram": "TG", "slack": "SL",
        "discord": "DC", "imessage": "iM", "wecom": "WC", "feishu": "FS",
        "lark": "LK", "dingtalk": "DT", "whatsapp": "WA", "messenger": "MS",
        "instagram": "IG", "line": "LN", "viber": "VB", "matrix": "MX", "zulip": "ZU"
    ]

    var monogram: String { Self.monograms[id] ?? label.prefix(2).uppercased() }

    func matches(_ query: String) -> Bool {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return term.isEmpty || id.localizedStandardContains(term) || label.localizedStandardContains(term)
    }

    struct Section: Identifiable {
        let id: ConnectFieldGroup?
        let keys: [String]
    }

    var sections: [Section] {
        guard fields.count >= 4 else { return [Section(id: nil, keys: fields)] }
        return ConnectFieldGroup.allCases.compactMap { group in
            let keys = fields.filter { ConnectFieldGroup.group(for: $0) == group }
            return keys.isEmpty ? nil : Section(id: group, keys: keys)
        }
    }

    func fieldName(_ key: String) -> String {
        let resource = key == "ALLOW" ? "connect_sender_\(id)" : "connect_\(key.lowercased())"
        return String(localized: String.LocalizationValue(stringLiteral: resource))
    }

    func example(_ key: String) -> String {
        switch key {
        case "ALLOW": senderHint ?? ""
        case "SERVER": "https://example.org"
        case "ROOMS": "!room:example.org"
        case "USER": "@bot:example.org"
        case "EMAIL": "bot@example.org"
        case "GRAPH_VERSION": "vXX.X"
        case "APP_ID" where id == "feishu" || id == "lark": "cli_0123456789abcdef"
        case "PAGE_ID", "PHONE_ID", "ACCOUNT_ID": "123456789"
        default: ""
        }
    }

    func keyboard(_ key: String) -> UIKeyboardType {
        switch key {
        case "PORT", "PAGE_ID", "PHONE_ID", "ACCOUNT_ID": .numberPad
        case "SERVER": .URL
        case "EMAIL": .emailAddress
        case "ALLOW" where Self.numericSenderChannels.contains(id): .numbersAndPunctuation
        default: .default
        }
    }
}

private struct ConnectChannelRow: View {
    @Environment(\.theme) private var theme
    let channel: ConnectChannel
    let configured: Bool

    var body: some View {
        HStack(spacing: 12) {
            Text(verbatim: channel.monogram)
                .font(.footnote.weight(.semibold))
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .foregroundStyle(theme.accent)
                .frame(width: 36, height: 36)
                .background(theme.accent.opacity(0.10), in: .rect(cornerRadius: 10))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: channel.label).font(.body).foregroundStyle(theme.text)
                if configured {
                    Text("connect_configured").font(.footnote).foregroundStyle(theme.text2)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.forward")
                .font(.footnote.weight(.semibold)).foregroundStyle(Color(uiColor: .tertiaryLabel))
                .accessibilityHidden(true)
        }
        .frame(minHeight: 44)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

private struct ConnectList: View {
    @Environment(\.theme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize
    let repository: ConnectRepository
    let onPresentation: (UUID, Bool) -> Void
    @State private var owner = UUID()
    @State private var channels: [ConnectChannel] = []
    @State private var saved: Set<String>?
    @State private var selection: ConnectSelection?
    @State private var failed = false

    private var added: [ConnectChannel] { channels.filter { saved?.contains($0.id) == true } }
    private var available: [ConnectChannel] { channels.filter { saved?.contains($0.id) == false } }

    var body: some View {
        List {
            if failed {
                Label("connect_storage_error", systemImage: "exclamationmark.triangle").foregroundStyle(theme.danger)
                Button("common_retry") { Task { await reload() } }
            } else if saved == nil {
                ProgressView()
            } else {
                Section {
                    if !available.isEmpty {
                        Button { present(nil) } label: {
                            Label("connect_add", systemImage: "plus.circle.fill")
                                .frame(minHeight: 44)
                        }
                        .accessibilityIdentifier("connect.add")
                    }
                    if added.isEmpty {
                        Text("connect_none").foregroundStyle(theme.text2)
                    }
                    ForEach(added) { channel in
                        Button { present(channel) } label: {
                            ConnectChannelRow(channel: channel, configured: true)
                        }
                        .buttonStyle(.automatic)
                        .accessibilityIdentifier("connect.row." + channel.id)
                    }
                } footer: {
                    Text("connect_config_only").foregroundStyle(theme.text2)
                }
            }
        }
        .listStyle(.insetGrouped)
        .task { await reload() }
        .onDisappear { onPresentation(owner, false) }
        .sheet(item: $selection, onDismiss: { onPresentation(owner, false) }) { item in
            ConnectSheet(repository: repository, existing: item.existing, available: available) { id, removed in
                if removed { saved?.remove(id) } else { saved?.insert(id) }
                selection = nil
            }
            .presentationDetents(typeSize.isAccessibilitySize || (item.existing?.fields.count ?? 4) >= 4
                                 ? [.large] : [.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    private func present(_ channel: ConnectChannel?) {
        onPresentation(owner, true)
        selection = ConnectSelection(existing: channel)
    }

    private func reload() async {
        failed = false
        do {
            channels = try await ConnectCatalog.shared.load()
            saved = try await repository.list()
        } catch { failed = true }
    }
}

// Cache only the immutable bundle resource. The Keychain stays account-scoped.
private actor ConnectCatalog {
    static let shared = ConnectCatalog()
    private var cached: [ConnectChannel]?

    func load() throws -> [ConnectChannel] {
        if let cached { return cached }
        let result = try ConnectChannel.catalog()
        cached = result
        return result
    }
}

private struct ConnectSheet: View {
    private enum Exit { case picker, dismiss }
    @Environment(\.theme) private var theme
    @FocusState private var focusedField: String?
    let repository: ConnectRepository
    let existing: ConnectChannel?
    let available: [ConnectChannel]
    let onChanged: (String, Bool) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var selected: ConnectChannel?
    @State private var initial: ConnectRecord?
    @State private var draft: [String: String] = [:]
    @State private var busy = false
    @State private var failed = false
    @State private var removing = false
    @State private var query = ""
    @State private var pendingExit: Exit?

    private var channel: ConnectChannel? { existing ?? selected }
    private var dirty: Bool { initial?.hasChanges(draft) == true }
    private var invalidFields: Set<String> {
        guard let channel, let initial else { return [] }
        return Set(channel.fields.filter { !valid($0, initial) })
    }

    var body: some View {
        let invalid = invalidFields
        let changed = dirty
        NavigationStack {
            Group {
                if let channel {
                    editor(channel, invalid: invalid)
                } else {
                    picker
                }
            }
            .navigationTitle(channel?.label ?? String(localized: "connect_choose"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if selected != nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("remote_back", systemImage: "chevron.backward") { requestExit(.picker) }
                            .labelStyle(.iconOnly)
                            .disabled(busy)
                            .accessibilityIdentifier("connect.back")
                    }
                } else {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(role: .cancel) { requestExit(.dismiss) }
                            .disabled(busy)
                            .accessibilityLabel(Text("common_cancel"))
                            .accessibilityIdentifier("connect.cancel")
                    }
                }
                if let channel, initial != nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(role: .confirm) { submit(channel, remove: false) }
                            .disabled(busy || (existing != nil && !changed) || !invalid.isEmpty)
                            .accessibilityLabel(Text("common_save"))
                            .accessibilityIdentifier("connect.save")
                    }
                }
            }
        }
        .interactiveDismissDisabled(changed || busy)
        .task(id: channel?.id) {
            if let channel { await load(channel) }
        }
        .confirmationDialog("connect_remove_device", isPresented: $removing, titleVisibility: .visible) {
            Button("settings_parity_remove", role: .destructive) {
                if let channel { submit(channel, remove: true) }
            }
            Button("common_cancel", role: .cancel) {}
        }
        .confirmationDialog("connect_discard", isPresented: Binding(
            get: { pendingExit != nil }, set: { if !$0 { pendingExit = nil } }
        ), titleVisibility: .visible, presenting: pendingExit) { exit in
            Button("connect_discard_action", role: .destructive) { finishExit(exit) }
                .accessibilityIdentifier("connect.discard")
            Button("common_cancel", role: .cancel) {}
        }
    }

    private var picker: some View {
        let results = available.filter { $0.matches(query) }
        return List(results) { item in
            Button { selected = item } label: {
                ConnectChannelRow(channel: item, configured: false)
            }
            .buttonStyle(.automatic)
            .accessibilityIdentifier("connect.choose." + item.id)
        }
        .listStyle(.insetGrouped)
        .overlay {
            if results.isEmpty {
                ContentUnavailableView("connect_no_results", systemImage: "magnifyingglass")
                    .accessibilityIdentifier("connect.empty")
            }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                    prompt: Text("connect_search_channels"))
        .scrollDismissesKeyboard(.interactively)
    }

    private func requestExit(_ exit: Exit) {
        guard !busy else { return }
        if dirty { pendingExit = exit } else { finishExit(exit) }
    }

    private func finishExit(_ exit: Exit) {
        switch exit {
        case .dismiss:
            dismiss()
        case .picker:
            focusedField = nil
            draft.removeAll()
            initial = nil
            failed = false
            selected = nil
        }
    }

    private func load(_ channel: ConnectChannel) async {
        guard !busy else { return }
        busy = true
        failed = false
        defer { busy = false }
        do {
            let record: ConnectRecord
            if existing == nil {
                record = ConnectRecord(fields: channel.fields.contains("PORT") ? ["PORT": "8787"] : [:], saved: [])
            } else {
                record = try await repository.load(channel)
            }
            initial = record
            draft = record.fields
        } catch { failed = true }
    }

    private func editor(_ channel: ConnectChannel, invalid: Set<String>) -> some View {
        Form {
            if failed { Label("connect_storage_error", systemImage: "exclamationmark.triangle").foregroundStyle(theme.danger) }
            if let initial {
                let sections = channel.sections
                ForEach(sections) { section in
                    Section {
                        ForEach(section.keys, id: \.self) { key in
                            field(key, channel, initial, invalid: invalid.contains(key))
                        }
                    } header: {
                        if let group = section.id { Text(LocalizedStringKey(group.rawValue)) }
                    } footer: {
                        if section.id == sections.last?.id {
                            Text("connect_config_only").foregroundStyle(theme.text2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            } else if failed {
                Button("common_retry") { Task { await load(channel) } }
            } else { ProgressView() }
            if existing != nil && (initial != nil || failed) {
                Button("settings_parity_remove", role: .destructive) { removing = true }
            }
        }
        .disabled(busy)
        .scrollDismissesKeyboard(.interactively)
    }

    private func valid(_ key: String, _ record: ConnectRecord) -> Bool {
        let value = draft[key] ?? ""
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && record.canKeep(key, draft: draft) {
            return true
        }
        return ConnectChannel.valid(key, value, channel: channel?.id ?? "")
    }

    private func field(_ key: String, _ channel: ConnectChannel, _ record: ConnectRecord, invalid: Bool) -> some View {
        let name = channel.fieldName(key)
        let value = Binding(get: { draft[key] ?? "" }, set: { draft[key] = $0; failed = false })
        let secret = ConnectChannel.secret(key)
        return VStack(alignment: .leading, spacing: 6) {
            Text(name)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(focusedField == key ? theme.accent : theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityHidden(true)
            Group {
                if secret {
                    SecureField(name, text: value, prompt: Text(record.saved.contains(key) ? "••••••••" : ""))
                } else {
                    TextField(name, text: value, prompt: Text(verbatim: channel.example(key)))
                        .keyboardType(channel.keyboard(key))
                }
            }
            .focused($focusedField, equals: key)
            .font(.body)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(focusedField == key ? theme.selection : Color(uiColor: .tertiarySystemFill), in: .rect(cornerRadius: 8))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityLabel(Text(verbatim: name))
            .accessibilityIdentifier("connect.field." + key)
            if key == "ALLOW" && ConnectChannel.numericSenderChannels.contains(channel.id) {
                if invalid && !value.wrappedValue.isEmpty {
                    Label("connect_numeric_ids", systemImage: "exclamationmark.circle")
                        .font(.footnote).foregroundStyle(theme.danger)
                } else {
                    Text("connect_numeric_ids").font(.footnote).foregroundStyle(theme.text2)
                }
            } else if invalid && (key == "PORT" || !value.wrappedValue.isEmpty) {
                Label(key == "PORT" ? LocalizedStringKey("connect_port_range") : "connect_invalid", systemImage: "exclamationmark.circle")
                    .font(.footnote).foregroundStyle(theme.danger)
            } else if record.saved.contains(key) && value.wrappedValue.isEmpty {
                Text(record.canKeep(key, draft: draft) ? "connect_saved" : "connect_new_server")
                    .font(.footnote).foregroundStyle(theme.text2)
            } else if key == "ALLOW" || key == "ROOMS" {
                Text("connect_separate").font(.footnote).foregroundStyle(theme.text2)
            }
        }.padding(.vertical, 3)
    }

    private func submit(_ channel: ConnectChannel, remove: Bool) {
        guard !busy else { return }
        busy = true
        failed = false
        Task {
            defer { busy = false }
            do {
                if remove { try await repository.remove(channel.id) }
                else { try await repository.save(channel, draft: draft, creating: existing == nil) }
                try await repository.checkOwner()
                onChanged(channel.id, remove)
            } catch { failed = true }
        }
    }
}
