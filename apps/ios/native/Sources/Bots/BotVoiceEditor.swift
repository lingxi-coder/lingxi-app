import SwiftUI

struct BotVoiceEditor: View {
    @Binding var selection: BotVoice?
    @Environment(\.dismiss) private var dismiss
    @Environment(VoiceCapabilityModel.self) private var capability
    @State private var voice: BotVoice
    @State private var preview: Task<Void, Never>?
    @State private var timeout: Task<Void, Never>?
    @State private var requestID: UUID?
    @State private var stopping = false
    @State private var failed = false
    @State private var manual = false
    @State private var refresh = 0
    @State private var response: (Query, BotVoiceCatalog)?

    private struct Query: Equatable {
        let profile: String
        let model: String
        let revision: UInt64
        let providerRevision: Int
        let accounts: ProviderAccountSnapshot
        let refresh: Int
    }

    init(selection: Binding<BotVoice?>) {
        _selection = selection
        _voice = State(initialValue: selection.wrappedValue ?? BotVoice())
    }

    var body: some View {
        let global = AudioConfigurationStore.shared.snapshot
        let accounts = ProviderAccountRepository.shared.snapshot
        let providers = voice.source == "provider" ? BotVoiceCatalog.unique(
            VoiceProfileOption.choices(capability.cloudProfiles, accounts: accounts.accounts).map {
                BotVoiceCatalog.Option(id: $0.id, label: $0.displayName)
            }) : []
        let query = voice.valid && providers.contains(where: { $0.id == voice.profile })
            ? Query(profile: voice.profile, model: voice.model, revision: global.revision,
                    providerRevision: ProviderRepository.shared.syncRevision, accounts: accounts, refresh: refresh) : nil
        let loading = query != nil && response?.0 != query
        let catalog = voice.source == "provider"
            ? (response?.0 == query ? response?.1 : nil) ?? BotVoiceCatalog(unavailable: !voice.profile.isEmpty)
            : BotVoiceCatalog.local(voice, capability: capability)
        let missing = !loading && catalog.missing(voice)
        let cloud = voice.source == "provider" || voice.source == "inherit" && global.configuration.speech.source == .provider
        Form {
            Section {
                Picker("bot_voice_title", selection: $voice.reply) {
                    Text("bot_voice_follow").tag("follow")
                    Text("bot_voice_always").tag("voice")
                    Text("bot_voice_text").tag("text")
                }.pickerStyle(.segmented)
            } footer: { Text("bot_voice_hint") }
            Section {
                Picker("audio_source_title", selection: Binding(get: { voice.source }, set: { source in
                    if source != voice.source {
                        manual = false
                        voice = BotVoice(reply: voice.reply, source: source)
                    }
                })) {
                    Text("bot_voice_follow").tag("inherit")
                    Text("audio_source_system").tag("system")
                    Text("audio_settings_offline_models").tag("offline")
                    Text("audio_provider_profile").tag("provider")
                }.accessibilityIdentifier("bots.voice.source")
                if voice.source != "inherit" {
                    controls(catalog, providers: providers)
                    if loading { ProgressView() }
                    if missing {
                        Text(verbatim: catalog.issue?.message ?? String(localized: "bot_voice_missing")).foregroundStyle(.orange)
                        if voice.source == "offline" { Text("audio_offline_models_hint").font(.footnote) }
                        else {
                            Button("common_retry") {
                                if voice.source == "provider" { refresh += 1 } else { capability.refreshCapabilities() }
                            }
                        }
                    }
                    DisclosureGroup("bot_voice_manual", isExpanded: $manual) {
                        if voice.source == "provider" { TextField("bot_voice_profile", text: profile) }
                        if voice.source != "system" { TextField("bot_voice_model", text: model) }
                        TextField("bot_voice_id", text: $voice.voice)
                    }
                }
                if !cloud {
                    LabeledContent("voice_speech_rate") {
                        if let rate = voice.rate { Text(verbatim: String(format: "%.2f×", rate)) }
                        else { Text("bot_voice_follow") }
                    }
                    Slider(value: Binding(get: { voice.rate ?? 1 }, set: { voice.rate = $0 }), in: 0.5...2, step: 0.05)
                        .accessibilityLabel(Text("voice_speech_rate"))
                    if voice.rate != nil {
                        Button("bot_voice_follow") { voice.rate = nil }.accessibilityIdentifier("bots.voice.rate.inherit")
                    }
                }
                if !voice.valid { Text("bot_voice_invalid").foregroundStyle(.red) }
            }.textInputAutocapitalization(.never).autocorrectionDisabled()
            Section {
                if requestID != nil {
                    Button(stopping ? "composer_stopping" : "composer_stop") { stop() }.disabled(stopping)
                        .accessibilityIdentifier("bots.voice.stop")
                } else {
                    Button(cloud ? "audio_preview_cloud" : "voice_preview") { play() }
                        .disabled(!voice.valid || loading || missing)
                        .accessibilityIdentifier("bots.voice.preview")
                }
                if failed { Text("voice_preview_interrupted").foregroundStyle(.red) }
                Button("bot_voice_reset") { voice = BotVoice() }
            }
        }
        .navigationTitle("bot_voice_title")
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("common_save") {
                    selection = voice == BotVoice() ? nil : voice
                    dismiss()
                }.disabled(!voice.valid).accessibilityIdentifier("bots.voice.apply")
            }
        }
        .task(id: query) {
            response = nil
            guard let query else { return }
            do {
                try await Task.sleep(for: .milliseconds(220))
                let snapshot = BotVoice(source: "provider", model: query.model, profile: query.profile).resolved(global)
                let result = try await IOSAudioProviderService.shared.speechCatalog(for: snapshot)
                try Task.checkCancellation()
                response = (query, .provider(voice, capability: result))
            } catch where !Task.isCancelled {
                let issue = AudioAccountIssue.displayedIssue(error.localizedDescription)
                response = (query, BotVoiceCatalog(unavailable: true, issue: issue))
            } catch {}
        }
        .onChange(of: voice) { _, _ in failed = false; stop() }
        .onChange(of: query) { _, _ in stop() }
        .onDisappear { stop() }
    }

    private var profile: Binding<String> { Binding(get: { voice.profile }, set: { voice.selectProfile($0) }) }
    private var model: Binding<String> { Binding(get: { voice.model }, set: { voice.selectModel($0) }) }

    @ViewBuilder private func controls(_ catalog: BotVoiceCatalog, providers: [BotVoiceCatalog.Option]) -> some View {
        if voice.source == "provider" {
            BotVoicePicker(title: "audio_provider_profile", automatic: "audio_choose_profile", options: providers, value: profile)
                .accessibilityIdentifier("bots.voice.pick.profile")
        }
        if voice.source != "system" {
            BotVoicePicker(title: "audio_settings_model",
                           automatic: voice.source == "provider" ? "audio_catalog_default" : "audio_language_default_model",
                           options: catalog.models, value: model)
                .accessibilityIdentifier("bots.voice.pick.model")
        }
        BotVoicePicker(title: "bot_voice_choice", automatic: "audio_settings_default", options: catalog.voices,
                       value: Binding(get: { voice.voice }, set: { catalog.select($0, for: &voice) }))
            .accessibilityIdentifier("bots.voice.pick.voice")
    }

    private func stop() {
        guard let id = requestID, !stopping else { return }
        stopping = true
        timeout?.cancel()
        preview?.cancel()
        Task { @MainActor in
            let stopped = await VoicePreviewPlayback.shared.stop(requestID: id)
            guard requestID == id else { return }
            stopping = false
            if stopped { requestID = nil } else { failed = true }
        }
    }

    private func play() {
        let id = UUID()
        requestID = id
        failed = false
        let request = VoiceSpeechRequest.assistantReply(String(localized: "voice_preview_default_text"),
            snapshot: voice.resolved(AudioConfigurationStore.shared.snapshot), owner: nil)
        timeout = Task { @MainActor in
            try? await Task.sleep(for: .seconds(30))
            if !Task.isCancelled, requestID == id { stop() }
        }
        preview = Task { @MainActor in
            do {
                try Task.checkCancellation()
                let outcome = try await VoicePreviewPlayback.shared.play(request, requestID: id)
                if requestID == id && !Task.isCancelled { failed = outcome == .interrupted }
            } catch { if requestID == id && !Task.isCancelled { failed = true } }
            guard requestID == id, !Task.isCancelled else { return }
            timeout?.cancel()
            requestID = nil
        }
    }
}

private struct BotVoicePicker: View {
    let title: LocalizedStringKey
    let automatic: LocalizedStringKey
    let options: [BotVoiceCatalog.Option]
    @Binding var value: String

    var body: some View {
        NavigationLink {
            BotVoiceList(title: title, automatic: automatic, options: options, value: $value)
        } label: {
            LabeledContent(title) {
                if value.isEmpty { Text(automatic) }
                else { Text(verbatim: options.first { $0.id == value }?.label ?? value).lineLimit(2) }
            }
        }.disabled(options.isEmpty && value.isEmpty)
    }
}

private struct BotVoiceList: View {
    @Environment(\.dismiss) private var dismiss
    let title: LocalizedStringKey
    let automatic: LocalizedStringKey
    let options: [BotVoiceCatalog.Option]
    @Binding var value: String
    @State private var search = ""

    var body: some View {
        List {
            item("", Text(automatic))
            ForEach(options.filter { search.isEmpty || $0.label.localizedStandardContains(search) || $0.id.localizedStandardContains(search) }) {
                item($0.id, Text(verbatim: $0.label))
            }
        }
        .searchable(text: $search, prompt: Text("bot_voice_search"))
        .navigationTitle(Text(title))
    }

    private func item(_ id: String, _ label: Text) -> some View {
        Button {
            value = id
            dismiss()
        } label: {
            HStack {
                label.foregroundStyle(.primary)
                Spacer()
                if value == id { Image(systemName: "checkmark") }
            }.contentShape(Rectangle())
        }
        .accessibilityAddTraits(value == id ? .isSelected : [])
    }
}
