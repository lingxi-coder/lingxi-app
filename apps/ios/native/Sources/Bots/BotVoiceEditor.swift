import SwiftUI

struct BotVoiceEditor: View {
    @Binding var selection: BotVoice?
    @Environment(\.dismiss) private var dismiss
    @State private var voice: BotVoice
    @State private var preview: Task<Void, Never>?
    @State private var requestID: UUID?
    @State private var failed = false

    init(selection: Binding<BotVoice?>) {
        _selection = selection
        _voice = State(initialValue: selection.wrappedValue ?? BotVoice())
    }

    var body: some View {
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
                    if source != voice.source { voice = BotVoice(reply: voice.reply, source: source) }
                })) {
                    Text("bot_voice_follow").tag("inherit")
                    Text("audio_source_system").tag("system")
                    Text("audio_settings_offline_models").tag("offline")
                    Text("audio_provider_profile").tag("provider")
                }
                if voice.source == "provider" { TextField("bot_voice_profile", text: $voice.profile) }
                if ["provider", "offline"].contains(voice.source) { TextField("bot_voice_model", text: $voice.model) }
                if voice.source != "inherit" { TextField("bot_voice_id", text: $voice.voice) }
                if voice.source != "provider" {
                    LabeledContent("voice_speech_rate") {
                        if let rate = voice.rate { Text(verbatim: String(format: "%.2f×", rate)) }
                        else { Text("bot_voice_follow") }
                    }
                    Slider(value: Binding(get: { voice.rate ?? 1 }, set: { voice.rate = $0 }), in: 0.5...2, step: 0.05)
                        .accessibilityLabel(Text("voice_speech_rate"))
                }
                if !voice.valid { Text("bot_voice_invalid").foregroundStyle(.red) }
            }.textInputAutocapitalization(.never).autocorrectionDisabled()
            Section {
                Button("voice_preview") { play() }.disabled(!voice.valid || preview != nil)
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
        .onDisappear {
            preview?.cancel()
            if let requestID { Task { await VoicePreviewPlayback.shared.stop(requestID: requestID) } }
        }
    }

    private func play() {
        let id = UUID()
        requestID = id
        failed = false
        let request = VoiceSpeechRequest.assistantReply(String(localized: "voice_preview_default_text"),
            snapshot: voice.resolved(AudioConfigurationStore.shared.snapshot), owner: nil)
        preview = Task { @MainActor in
            defer { preview = nil }
            do { _ = try await VoicePreviewPlayback.shared.play(request, requestID: id) }
            catch { if !Task.isCancelled { failed = true } }
        }
    }
}
