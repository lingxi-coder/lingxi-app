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

private struct ConnectList: View {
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
                Text("connect_storage_error").foregroundStyle(.red)
                Button("common_retry") { Task { await reload() } }
            } else if saved == nil {
                ProgressView()
            } else {
                Section {
                    if !available.isEmpty {
                        Button { present(nil) } label: {
                            Label("connect_add", systemImage: "plus.circle.fill")
                        }
                        .accessibilityIdentifier("connect.add")
                    }
                    if added.isEmpty {
                        Text("connect_none").foregroundStyle(.secondary)
                    }
                    ForEach(added) { channel in
                        Button { present(channel) } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "bubble.left.and.bubble.right.fill")
                                    .foregroundStyle(.tint).accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(verbatim: channel.label).foregroundStyle(.primary)
                                    Text("connect_configured").font(.footnote).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "chevron.right").font(.footnote).foregroundStyle(.tertiary)
                                    .accessibilityHidden(true)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("connect.row." + channel.id)
                    }
                } footer: {
                    Text("connect_config_only")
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
            .presentationDetents([.medium, .large])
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
    @State private var discard = false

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
                    List(available) { item in
                        Button { selected = item } label: {
                            HStack {
                                Text(verbatim: item.label).foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: "chevron.right").font(.footnote).foregroundStyle(.secondary)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("connect.choose." + item.id)
                    }
                }
            }
            .navigationTitle(channel?.label ?? String(localized: "connect_choose"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_cancel") {
                        if dirty { discard = true } else { dismiss() }
                    }.disabled(busy)
                }
                if let channel, initial != nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("common_save") { submit(channel, remove: false) }
                            .disabled(busy || (existing != nil && !changed) || !invalid.isEmpty)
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
        .confirmationDialog("connect_discard", isPresented: $discard, titleVisibility: .visible) {
            Button("connect_discard_action", role: .destructive) { dismiss() }
            Button("common_cancel", role: .cancel) {}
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
            if failed { Text("connect_storage_error").foregroundStyle(.red) }
            if let initial {
                Section {
                    ForEach(channel.fields, id: \.self) { key in
                        field(key, channel, initial, invalid: invalid.contains(key))
                    }
                } footer: {
                    Text("connect_config_only")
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
        let name = String(localized: String.LocalizationValue(stringLiteral: "connect_\(key.lowercased())"))
        let value = Binding(get: { draft[key] ?? "" }, set: { draft[key] = $0; failed = false })
        let secret = ConnectChannel.secret(key)
        let hint = key == "ALLOW" ? channel.senderHint ?? "" : key == "SERVER" ? "https://…" : ""
        return VStack(alignment: .leading, spacing: 6) {
            Text(name).font(.subheadline.weight(.medium))
            Group {
                if secret {
                    SecureField(name, text: value, prompt: Text(record.saved.contains(key) ? "••••••••" : ""))
                } else {
                    TextField(name, text: value, prompt: Text(verbatim: hint))
                        .keyboardType(key == "PORT" ? .numberPad : key == "SERVER" ? .URL : .default)
                }
            }
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityIdentifier("connect.field." + key)
            if key == "ALLOW" && ConnectChannel.numericSenderChannels.contains(channel.id) {
                Text("connect_numeric_ids").font(.footnote)
                    .foregroundStyle(!value.wrappedValue.isEmpty && invalid ? Color.red : Color.secondary)
            } else if invalid && (key == "PORT" || !value.wrappedValue.isEmpty) {
                Text(key == "PORT" ? "connect_port_range" : "connect_invalid").font(.footnote).foregroundStyle(.red)
            } else if record.saved.contains(key) && value.wrappedValue.isEmpty {
                Text(record.canKeep(key, draft: draft) ? "connect_saved" : "connect_new_server")
                    .font(.footnote).foregroundStyle(.secondary)
            } else if key == "ALLOW" || key == "ROOMS" {
                Text("connect_separate").font(.footnote).foregroundStyle(.secondary)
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
