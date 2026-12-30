import SwiftUI

// MARK: - Voice settings

/// Voice settings as a native grouped form, in the same order as the desktop
/// page. Tests use the shared device coordinator and never submit chat messages.
struct VoicePage: View {
    @Environment(\.theme) private var t
    @Environment(VoiceCapabilityModel.self) private var capability
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(VoiceInputLimit.key) private var inputLimit = VoiceInputLimit.defaultSeconds
    @State private var modelsExpanded = false
    @State private var advancedExpanded = false
    @State private var trial: VoiceInteractionController?
    @State private var removal: VoiceOfflineModelStatus?
    @State private var transcript = ""
    @State private var previewTask: Task<Void, Never>?
    private struct PreviewKey: Equatable {
        let revision: UInt64
        let accounts: ProviderAccountSnapshot
    }

    let store: SettingsStore

    var body: some View {
        // Reading cloudProfiles builds a launch snapshot. Share it across all three sections.
        let profiles = VoiceProfileOption.choices(capability.cloudProfiles, accounts: ProviderAccountRepository.shared.snapshot.accounts)
        Form {
            inputSection(profiles)
            outputSection(profiles)
            if let error = capability.errorMessage {
                Section {
                    Text(error).font(.footnote).foregroundStyle(t.danger)
                }
                .listRowBackground(t.surface)
            }
            Section {
                conversationRows(profiles)
                DisclosureGroup(String(localized: "audio_send_chat")) {
                    Text("audio_chat_guide").font(.footnote).foregroundStyle(t.text2)
                }
                .tint(t.accent)
            } header: {
                sectionTitle("audio_conversation_section", icon: "bubble.left.and.bubble.right")
            }
            .listRowBackground(t.surface)
            offlineModelsSection
            advancedSection
        }
        .scrollContentBackground(.hidden)
        .background(t.appBg)
        .onAppear {
            capability.reloadFromDefaults()
            modelsExpanded = capability.mode == .onDevice
                || capability.speechMode == .offline
                || capability.allOfflineModels.contains(where: \.isBusyOrFailed)
            advancedExpanded = capability.microphonePermissionStatus != .granted
        }
        .onChange(of: capability.mode) { _, mode in if mode == .onDevice { modelsExpanded = true } }
        .onChange(of: capability.speechMode) { _, mode in if mode == .offline { modelsExpanded = true } }
        // One owner for the first preview, saved edits and account health changes.
        .task(id: PreviewKey(revision: capability.configurationRevision,
                             accounts: ProviderAccountRepository.shared.snapshot)) {
            guard !Task.isCancelled else { return }
            await capability.refreshCloudCapabilities()
        }
        .onChange(of: capability.configurationRevision) { _, _ in stopTrials() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { stopTrials() }
            guard phase == .active else { return }
            capability.reloadFromDefaults()
        }
        .onDisappear { stopTrials() }
        .alert(removal?.displayName ?? "", isPresented: Binding(
            get: { removal != nil }, set: { if !$0 { removal = nil } }
        ), presenting: removal) { model in
            Button(String(localized: "common_delete"), role: .destructive) {
                capability.removeOfflineModel(model.id)
            }
            Button(String(localized: "common_cancel"), role: .cancel) {}
        } message: { _ in
            Text(String(localized: "audio_remove_notice"))
        }
    }

    private func sectionTitle(_ title: LocalizedStringKey, icon: String) -> some View {
        Label {
            Text(title).foregroundStyle(t.text)
        } icon: {
            Image(systemName: icon).foregroundStyle(t.accent)
        }
        .font(.subheadline.weight(.semibold))
        .textCase(nil)
    }

    private var testingInput: Bool {
        trial?.mode == .dictation && trial?.phase != .failed && trial?.phase != .configurationRequired
    }

    private func stopTrials() {
        trial?.cancelDictation()
        trial = nil
        transcript = ""
        previewTask?.cancel()
        previewTask = nil
        if capability.isPreviewing { Task { await capability.stopPreview() } }
    }

    @ViewBuilder private var inputTrial: some View {
        let cloud = capability.mode == .cloud || capability.recognitionRoutePreview.effective?.source == .provider
        let testing = testingInput
        let offline = capability.mode == .onDevice || capability.recognitionRoutePreview.effective?.source == .offline
        let notice = cloud ? String(localized: "audio_cloud_input_notice")
            : offline ? String(localized: "audio_test_local") : String(localized: "audio_system_notice")
        let title = testing ? String(localized: "common_cancel")
            : cloud ? String(localized: "audio_try_cloud") : String(localized: "audio_try_input")
        trialAction(title, icon: testing ? "xmark" : "mic", notice: notice, input: true) {
            stopTrials()
            guard !testing else { return }
            let controller = VoiceInteractionController(
                voiceCapture: VoiceCapture(), capability: capability,
                speechPlayer: IOSAudioService.shared.speechPlayer, controlsRealtimeSession: false,
                captureLimitOverride: .seconds(5)
            )
            trial = controller
            controller.startDictation(audioOwner: capability.cloudService.selectedFollowSessionOwner()) { [weak controller] text in
                guard let controller, trial === controller else { return }
                transcript = text
                trial = nil
            }
        }
        .disabled(capability.isPreviewing)
        if let trial, !testing {
            Text(trial.statusDetail).font(.footnote).foregroundStyle(t.danger)
        } else if !transcript.isEmpty {
            Text(transcript).textSelection(.enabled)
        }
    }

    private func trialAction(
        _ title: String, icon: String, notice: String?, input: Bool = false, action: @escaping () -> Void
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let notice {
                Text(notice).font(.footnote).foregroundStyle(t.text2).fixedSize(horizontal: false, vertical: true)
            }
            if input, testingInput, let trial {
                if trial.phase == .listening && !trial.isStartingCapture {
                    VoiceInputWaveform(meter: trial.inputMeter)
                } else {
                    Text(trial.statusTitle).font(.footnote).foregroundStyle(t.text2)
                }
            }
            Button(action: action) {
                Label(title, systemImage: icon)
                    .font(.body.weight(.medium))
                    .frame(maxWidth: .infinity, minHeight: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.bordered)
            .tint(t.accent)
            .accessibilityIdentifier(input ? "voice.try-input" : "voice.try-output")
        }
    }

    private func routeDetail(_ route: AudioRouteResolution, profiles: [VoiceProfileOption]) -> String? {
        guard route.status == .ready else { return capability.availabilityLabel(route.reason) }
        guard let effective = route.effective, route.requested.source == .automatic else { return nil }
        switch effective.source {
        case .system: return String(localized: "audio_source_system")
        case .offline:
            return capability.allOfflineModels.first { $0.id == effective.modelId }?.displayName
                ?? String(localized: "voice_mode_on_device_title")
        default:
            let profile = effective.profileId.map { profiles.profileTitle($0) } ?? String(localized: "audio_cloud_source")
            return [profile, effective.modelId].compactMap { $0 }.joined(separator: " · ")
        }
    }

    // MARK: Input

    private var inputLimitRow: some View {
        let seconds = VoiceInputLimit.normalized(inputLimit)
        let format = Duration.UnitsFormatStyle.units(allowed: [.minutes, .seconds], width: .wide)
        return VoiceMenuRow(
            title: String(localized: "desktop_audio_duration"),
            value: Duration.seconds(seconds).formatted(format),
            detail: String(localized: "voice_input_limit_hint"),
            selection: Binding(get: { seconds }, set: { inputLimit = $0 })
        ) {
            ForEach(VoiceInputLimit.options, id: \.self) { option in
                Text(Duration.seconds(option).formatted(format)).tag(option)
            }
        }
        .disabled(testingInput || capability.isPreviewing)
        .accessibilityIdentifier("voice.input-limit")
    }

    private func inputSection(_ profiles: [VoiceProfileOption]) -> some View {
        let route = capability.recognitionRoutePreview
        let automatic = capability.language == VoiceCapabilityModel.automaticLanguageIdentifier
        return Section {
            VoiceMenuRow(title: String(localized: "settings_language_title"),
                         value: automatic ? "\(capability.selectedLanguageLabel) · \(capability.effectiveLanguageIdentifier)" : capability.selectedLanguageLabel,
                         detail: automatic ? String(localized: "audio_language_hint") : nil, selection: Binding(
                get: { capability.language }, set: capability.setLanguage
            )) {
                ForEach(capability.languageOptions) { option in
                    Text(option.title).tag(option.id)
                }
                if !capability.languageOptions.contains(where: { $0.id == capability.language }) {
                    Text(capability.selectedLanguageLabel).tag(capability.language)
                }
            }
            inputLimitRow
            VoiceMenuRow(title: String(localized: "desktop_voice_recognition_source"), value: sourceTitle(capability.mode),
                         detail: routeDetail(route, profiles: profiles), needsAttention: route.status != .ready, selection: Binding(
                get: { capability.mode }, set: capability.setMode
            )) {
                ForEach(capability.recognitionModes) { mode in
                    Text(sourceTitle(mode)).tag(mode)
                }
            }
            .accessibilityIdentifier("voice.recognition-source")
            if capability.mode == .onDevice {
                offlineModelPicker(.stt)
            }
            VoiceCloudRows(capability: capability, kind: .recognition, profiles: profiles)
            inputTrial
        } header: {
            sectionTitle("audio_settings_input", icon: "mic")
        }
        .listRowBackground(t.surface)
    }

    private func sourceTitle(_ mode: VoiceRecognitionMode) -> String {
        mode == .automatic ? String(localized: "settings_voice_mode_automatic") : mode.title
    }

    private func sourceTitle(_ mode: VoiceSpeechMode) -> String {
        mode == .automatic ? String(localized: "settings_voice_mode_automatic") : mode.title
    }

    // MARK: Output

    private func outputSection(_ profiles: [VoiceProfileOption]) -> some View {
        let route = capability.speechRoutePreview
        return Section {
            VoiceMenuRow(title: String(localized: "desktop_voice_speech_source"), value: sourceTitle(capability.speechMode),
                         detail: routeDetail(route, profiles: profiles), needsAttention: route.status != .ready, selection: Binding(
                get: { capability.speechMode }, set: capability.setSpeechMode
            )) {
                ForEach(capability.speechModes) { mode in
                    Text(sourceTitle(mode)).tag(mode)
                }
            }
            .accessibilityIdentifier("voice.speech-source")
            if capability.speechMode == .offline {
                offlineModelPicker(.tts)
            }
            VoiceCloudRows(capability: capability, kind: .speech, profiles: profiles)
            voiceRow
            speedRow
            Toggle(isOn: Binding(get: { capability.autoPlay }, set: capability.setAutoPlay)) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("voice_auto_play").foregroundStyle(t.text)
                    Text("settings_voice_playback_footer").font(.footnote).foregroundStyle(t.text2)
                }
            }
            .tint(t.accent)
            if capability.speechMode != .cloud || capability.cloudPreviewSupported {
                let cloud = capability.speechMode == .cloud || route.effective?.source == .provider
                let title = capability.isPreviewing ? String(localized: "composer_stop")
                    : cloud ? String(localized: "audio_preview_cloud") : String(localized: "voice_preview")
                trialAction(title, icon: capability.isPreviewing ? "stop.fill" : "play.fill",
                            notice: cloud ? String(localized: "audio_cloud_output_notice") : nil) {
                    if capability.isPreviewing {
                        stopTrials()
                    } else {
                        previewTask = Task {
                            guard !Task.isCancelled else { return }
                            await capability.preview()
                        }
                    }
                }
                .disabled(testingInput)
            }
        } header: {
            sectionTitle("audio_settings_output", icon: "waveform")
        }
        .listRowBackground(t.surface)
    }

    @ViewBuilder private var voiceRow: some View {
        if capability.speechMode == .cloud {
            let voices = capability.cloudService.capabilities[.speech]?.voices ?? []
            if !voices.isEmpty || !capability.cloudVoiceID.isEmpty {
                VoiceCatalogRow(title: String(localized: "voice_voice_name"), choices: voices,
                                selection: Binding(get: { capability.cloudVoiceID }, set: capability.setCloudVoice))
            }
        } else {
            let voices = capability.speechVoiceOptions
            let value = voices.first { $0.id == capability.voiceIdentifier }.map { "\($0.name) · \($0.language)" }
            VoiceMenuRow(title: String(localized: "voice_voice_name"), value: value ?? capability.voiceIdentifier,
                         detail: value == nil ? String(localized: "settings_voice_unavailable_short") : nil,
                         needsAttention: value == nil, selection: Binding(
                get: { capability.voiceIdentifier }, set: capability.setVoice
            )) {
                ForEach(voices) { voice in
                    Text("\(voice.name) · \(voice.language)").tag(voice.id)
                }
                if value == nil {
                    Text(capability.voiceIdentifier).tag(capability.voiceIdentifier).disabled(true)
                }
            }
        }
    }

    @ViewBuilder private var speedRow: some View {
        if capability.speechMode == .cloud {
            LabeledContent {
                HStack(spacing: 10) {
                    Text(verbatim: "1.0×").monospacedDigit()
                        .foregroundStyle(t.text3)
                    if capability.speed != 1 {
                        Button(String(localized: "audio_cloud_rate_reset")) { capability.setSpeed(1) }
                            .buttonStyle(.borderless)
                            .tint(t.accent)
                    }
                }
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(String(localized: "voice_speech_rate")).foregroundStyle(t.text)
                    Text("audio_cloud_rate_fixed").font(.footnote).foregroundStyle(t.text2)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(String(localized: "voice_speech_rate")).foregroundStyle(t.text)
                    Spacer(minLength: 8)
                    Text(capability.speed.formatted(.number.precision(.fractionLength(1))) + "×").monospacedDigit()
                        .foregroundStyle(t.text3)
                }
                HStack(spacing: 8) {
                    Button {
                        capability.setSpeed(((capability.speed - 0.1) * 10).rounded() / 10)
                    } label: {
                        Label(String(localized: "voice_rate_decrease"), systemImage: "minus")
                            .labelStyle(.iconOnly)
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .buttonStyle(.borderless)
                    .disabled(capability.speed <= 0.5)
                    .accessibilityIdentifier("voice.rate.decrease")

                    Slider(value: Binding(get: { capability.speed }, set: capability.setSpeed), in: 0.5...2, step: 0.1)
                        .tint(t.accent)
                        .accessibilityLabel(Text("voice_speech_rate"))

                    Button {
                        capability.setSpeed(((capability.speed + 0.1) * 10).rounded() / 10)
                    } label: {
                        Label(String(localized: "voice_rate_increase"), systemImage: "plus")
                            .labelStyle(.iconOnly)
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .buttonStyle(.borderless)
                    .disabled(capability.speed >= 2)
                    .accessibilityIdentifier("voice.rate.increase")
                }
                .tint(t.accent)
            }
        }
    }

    private func offlineModelPicker(_ kind: GeneratedVoiceModelKind) -> some View {
        let configuration = capability.configurationSnapshot.configuration
        let selected = (kind == .stt ? configuration.recognition.offlineModelId : configuration.speech.offlineModelId) ?? ""
        let models = capability.offlineModels(for: kind)
        let model = models.first { $0.id == selected }
        let value = model?.displayName ?? (selected.isEmpty ? String(localized: "audio_language_default_model") : selected)
        let state = model?.state.isReady == true
            ? String(localized: "audio_model_installed") : String(localized: "audio_model_not_installed")
        return VoiceMenuRow(
            title: String(localized: kind == .stt ? "audio_offline_recognition_models" : "audio_offline_speech_models"),
            value: value,
            detail: selected.isEmpty ? nil : state,
            needsAttention: !selected.isEmpty && model?.state.isReady != true,
            selection: Binding(get: { selected }, set: { capability.setOfflineModel($0.isEmpty ? nil : $0, for: kind) })
        ) {
            Text(String(localized: "audio_language_default_model")).tag("")
            if !selected.isEmpty && model == nil { Text(selected).tag(selected).disabled(true) }
            ForEach(models) { status in
                Text("\(status.displayName) · \(status.state.isReady ? String(localized: "audio_model_installed") : String(localized: "audio_model_not_installed"))")
                    .tag(status.id)
            }
        }
        .accessibilityIdentifier(kind == .stt ? "voice.offline-recognition-model" : "voice.offline-speech-model")
    }

    // MARK: Offline models

    private var offlineModelsSection: some View {
        let models = capability.allOfflineModels
        let installed = models.filter { $0.state.isReady }.count
        return Section {
            DisclosureGroup(isExpanded: $modelsExpanded) {
                ForEach(models) { status in
                    offlineModelRow(status)
                }
            } label: {
                LabeledContent {
                    Text(String(localized: "voice_offline_models_installed_count \(installed)"))
                        .foregroundStyle(t.text3)
                } label: {
                    Text(String(localized: "audio_settings_offline_models")).foregroundStyle(t.text)
                }
            }
            .tint(t.accent)
        } footer: {
            if modelsExpanded { Text("audio_offline_models_hint") }
        }
        .listRowBackground(t.surface)
    }

    private func offlineModelRow(_ status: VoiceOfflineModelStatus) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(status.displayName).foregroundStyle(t.text)
                    Text("\(status.model.kind == .stt ? String(localized: "settings_section_voice_input") : String(localized: "audio_settings_output")) · \(status.sizeLabel)")
                        .font(.footnote)
                        .foregroundStyle(t.text2)
                }
                Spacer(minLength: 0)
                Button { perform(status) } label: {
                    Text(actionLabel(status.state)).frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless)
                .tint(status.state.isReady ? t.danger : t.accent)
                .accessibilityLabel("\(actionLabel(status.state)) \(status.displayName)")
            }
            Text(stateLabel(status.state))
                .font(.footnote)
                .monospacedDigit()
                .foregroundStyle(stateColor(status.state))
                .fixedSize(horizontal: false, vertical: true)
            if case let .downloading(received, total) = status.state {
                if total > 0 {
                    ProgressView(value: min(1, max(0, Double(received) / Double(total))))
                        .tint(t.accent)
                        .accessibilityLabel(status.displayName)
                } else {
                    ProgressView().controlSize(.small)
                }
            }
        }
    }

    private func perform(_ status: VoiceOfflineModelStatus) {
        switch status.state {
        case .ready: removal = status
        case .queued, .downloading, .verifying, .extracting: capability.cancelOfflineModel(status.id)
        case .notInstalled, .failed: capability.installOfflineModel(status.id)
        }
    }

    private func actionLabel(_ state: VoiceModelState) -> String {
        switch state {
        case .ready: String(localized: "common_delete")
        case .queued, .downloading, .verifying, .extracting: String(localized: "common_cancel")
        case .failed: String(localized: "common_retry")
        case .notInstalled: String(localized: "voice_offline_download")
        }
    }

    private func stateColor(_ state: VoiceModelState) -> Color {
        switch state {
        case .ready: t.ok
        case .failed: t.danger
        default: t.text2
        }
    }

    private func stateLabel(_ state: VoiceModelState) -> String {
        switch state {
        case .notInstalled: String(localized: "voice_model_state_not_installed")
        case .queued: String(localized: "voice_model_state_queued")
        case let .downloading(received, total):
            total > 0
                ? "\(String(localized: "voice_model_state_downloading")) \(min(100, Int(Double(received) / Double(total) * 100)))%"
                : String(localized: "voice_model_state_downloading")
        case .verifying: String(localized: "voice_model_state_verifying")
        case .extracting: String(localized: "voice_model_state_installing")
        case .ready: String(localized: "voice_model_state_ready")
        case let .failed(message): "\(String(localized: "voice_model_state_failed")): \(message)"
        }
    }

    // MARK: Advanced & permissions

    private var advancedSection: some View {
        Section {
            DisclosureGroup(isExpanded: $advancedExpanded) {
                permissionRows
            } label: {
                Text(String(localized: "audio_settings_advanced")).foregroundStyle(t.text)
            }
            .tint(t.accent)
        } footer: {
            if advancedExpanded { Text("settings_voice_permissions_footer") }
        }
        .listRowBackground(t.surface)
    }

    @ViewBuilder private func conversationRows(_ profiles: [VoiceProfileOption]) -> some View {
        let preference = capability.conversationPreference
        let realtimeSupported = !profiles.isEmpty || capability.cloudService.realtimeCapability?.supported == true || preference.mode == "realtime"
        let isRealtime = preference.mode == "realtime"
        VoiceMenuRow(
            title: String(localized: "desktop_voice_conversation_mode"),
            value: isRealtime ? String(localized: "audio_realtime_conversation") : String(localized: "audio_agent_conversation"),
            detail: isRealtime ? String(localized: "audio_independent_guide") : String(localized: "audio_agent_explanation"),
            selection: Binding(get: { preference.mode }, set: { mode in
                var next = preference
                next.mode = mode
                capability.setConversationPreference(next)
            })
        ) {
            Text("audio_agent_conversation").tag("agent")
            Text("audio_realtime_conversation").tag("realtime")
        }
        .disabled(!realtimeSupported)
        .accessibilityIdentifier("voice.conversation-mode")
        if isRealtime {
            let interruptible = preference.interaction == "interruptible"
            VoiceMenuRow(
                title: String(localized: "audio_realtime_interaction"),
                value: interruptible ? String(localized: "audio_realtime_interruptible") : String(localized: "audio_realtime_turn_based"),
                detail: interruptible ? String(localized: "audio_duplex_hint") : String(localized: "audio_realtime_turn_based_detail"),
                selection: Binding(get: { preference.interaction }, set: { value in
                    var next = preference
                    next.interaction = value
                    capability.setConversationPreference(next)
                })
            ) {
                Text("audio_realtime_turn_based").tag("turn_based")
                Text("audio_realtime_interruptible").tag("interruptible")
            }
            VoiceBindingRow(profiles: profiles, profileID: capability.cloudService.profileID(for: preference.cloud), selection: Binding(get: { preference.cloud.binding }, set: { binding in
                var next = preference; next.cloud = AudioCloudBinding(binding: binding); next.voice = nil; capability.setConversationPreference(next)
            }))
            if preference.cloud.binding == "explicit_profile" {
                VoiceProfileRow(profiles: profiles, selection: Binding(get: { preference.cloud.profileId ?? "" }, set: { profileID in
                    var next = preference; next.cloud.workspaceId = nil; next.cloud.profileId = profileID.isEmpty ? nil : profileID; next.cloud.modelId = nil; next.voice = nil
                    capability.setConversationPreference(next)
                }))
            }
            if (preference.cloud.modelId ?? capability.cloudService.realtimeCapability?.modelID)?.hasPrefix("qwen") == true {
                TextField(String(localized: "audio_qwen_workspace"), text: Binding(get: { preference.cloud.workspaceId ?? "" }, set: { id in
                    var next = preference
                    let value = id.trimmingCharacters(in: .whitespacesAndNewlines)
                    next.cloud.workspaceId = value.isEmpty ? nil : value
                    capability.setConversationPreference(next)
                })).autocorrectionDisabled().textInputAutocapitalization(.never)
            }
            let realtime = capability.cloudService.realtimeCapability
            VoiceCatalogRow(
                title: String(localized: "audio_model"),
                choices: (realtime?.models ?? []).compactMap { $0 },
                defaultID: realtime?.modelID,
                selection: Binding(get: { preference.cloud.modelId ?? "" }, set: { modelID in
                    var next = preference
                    next.cloud.modelId = modelID.isEmpty ? nil : modelID
                    next.voice = nil
                    capability.setConversationPreference(next)
                })
            )
            let voices = realtime?.voices ?? []
            if !voices.isEmpty || preference.voice != nil {
                VoiceCatalogRow(title: String(localized: "voice_voice_name"), choices: voices,
                                selection: Binding(get: { preference.voice?.id ?? "" }, set: { id in
                    var next = preference
                    next.voice = id.isEmpty ? nil : AudioVoiceSelection(
                        source: .provider, id: id,
                        modelId: preference.cloud.modelId ?? capability.cloudService.realtimeCapability?.modelID,
                        profileId: capability.cloudService.profileID(for: preference.cloud)
                    )
                    capability.setConversationPreference(next)
                }))
            }
            if let target = NativeVoiceTarget.current, target.revision == capability.configurationRevision {
                VStack(alignment: .leading, spacing: 4) {
                    LabeledContent("audio_send_recording", value: target.model)
                    Text("audio_independent_notice").font(.footnote).foregroundStyle(t.text2)
                }
            }
            LabeledContent {
                Text(realtime?.accountIssue == nil ? capability.availabilityLabel(realtime?.readiness ?? "unavailable") : String(localized: "settings_voice_unavailable_short"))
                    .foregroundStyle(t.text3)
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(String(localized: "audio_realtime_conversation")).foregroundStyle(t.text)
                    if let reason = realtime?.accountIssue?.message ?? realtime?.reason
                        ?? (IOSRealtimeAudioService.shared.isAttached ? nil : String(localized: "audio_realtime_unavailable")) {
                        Text(reason).font(.footnote).foregroundStyle(t.text4)
                    }
                }
            }
        }
    }

    @ViewBuilder private var permissionRows: some View {
        let issues = capability.configurationReadiness.issues
        if capability.mode == .system || (capability.mode == .automatic && capability.recognitionRoutePreview.effective?.source != .provider) {
            LabeledContent {
                Text(speechPermissionLabel).foregroundStyle(speechPermissionReady ? t.ok : t.text3)
            } label: {
                Text(String(localized: "voice_speech_recognition")).foregroundStyle(t.text)
            }
        }
        LabeledContent {
            Text(capability.microphonePermission.label)
                .foregroundStyle(capability.microphonePermissionStatus == .granted ? t.ok : t.text3)
        } label: {
            Text(String(localized: "voice_microphone")).foregroundStyle(t.text)
        }
        LabeledContent {
            Text(capability.recognizerAvailable
                ? String(localized: "settings_status_available")
                : String(localized: "settings_status_needs_check"))
                .foregroundStyle(capability.recognizerAvailable ? t.ok : t.text3)
        } label: {
            Text(String(localized: "settings_voice_system_recognizer")).foregroundStyle(t.text)
        }
        if !issues.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(String(localized: "settings_voice_blocking_issues")).foregroundStyle(t.text)
                Text(issues.map(\.message).joined(separator: " · "))
                    .font(.footnote)
                    .foregroundStyle(t.danger)
            }
        }
        Button(permissionActionLabel, action: handlePermissionAction)
            .buttonStyle(.plain)
            .foregroundStyle(t.accent)
    }

    private var speechPermissionReady: Bool {
        capability.mode == .onDevice || capability.speechAuthorization == .authorized
    }

    private var speechPermissionLabel: String {
        capability.mode == .onDevice
            ? String(localized: "voice_permission_not_required")
            : capability.speechPermission.label
    }

    private var permissionDenied: Bool {
        let speechDenied = (capability.mode == .system || (capability.mode == .automatic && capability.recognitionRoutePreview.effective?.source != .provider))
            && (capability.speechAuthorization == .denied || capability.speechAuthorization == .restricted)
        return speechDenied || capability.microphonePermissionStatus == .denied
    }

    private var permissionActionLabel: String {
        permissionDenied
            ? String(localized: "voice_system_settings")
            : String(localized: "voice_check_permissions")
    }

    private func handlePermissionAction() {
        if permissionDenied {
            guard let settingsURL = URL(string: UIApplication.openSettingsURLString) else { return }
            openURL(settingsURL)
        } else {
            Task { await capability.requestPermissions() }
        }
    }
}

// MARK: - Cloud provider rows

/// Account, model and availability for a cloud-backed recognition or speech
/// source. Renders nothing unless that source is the selected one.
private struct VoiceCloudRows: View {
    @Environment(\.theme) private var t
    let capability: VoiceCapabilityModel
    let kind: AudioProviderKind
    let profiles: [VoiceProfileOption]

    private var isActive: Bool {
        kind == .recognition ? capability.mode == .cloud : capability.speechMode == .cloud
    }

    private var binding: AudioCloudBinding { capability.cloudBinding(for: kind) }

    var body: some View {
        if isActive {
            VoiceBindingRow(profiles: profiles, profileID: capability.cloudService.profileID(for: binding), selection: Binding(
                get: { binding.binding },
                set: { value in
                    capability.setCloudBinding(
                        AudioCloudBinding(
                            binding: value,
                            profileId: value == "explicit_profile" ? binding.profileId : nil,
                            modelId: nil
                        ),
                        for: kind
                    )
                }
            ))
            if binding.binding == "explicit_profile" {
                VoiceProfileRow(profiles: profiles, selection: Binding(
                    get: { binding.profileId ?? "" },
                    set: {
                        capability.setCloudBinding(
                            AudioCloudBinding(binding: "explicit_profile", profileId: $0.isEmpty ? nil : $0),
                            for: kind
                        )
                    }
                ))
            }
            let route = capability.cloudService.capabilities[kind]?.route
            VoiceCatalogRow(
                title: String(localized: "audio_model"),
                choices: (route?.modelIds ?? []).compactMap { $0 },
                defaultID: route?.defaultModelId,
                selection: Binding(get: { binding.modelId ?? "" }, set: { modelID in
                    capability.setCloudBinding(
                        AudioCloudBinding(binding: binding.binding, profileId: binding.profileId,
                                          modelId: modelID.isEmpty ? nil : modelID),
                        for: kind
                    )
                })
            )
            if let reason = capability.cloudService.capabilities[kind]?.accountIssue?.message ?? capability.cloudService.capabilities[kind]?.reason ?? capability.cloudService.capabilityErrors[kind] {
                Text(reason).font(.footnote).foregroundStyle(t.text4)
            }
        }
    }
}

/// Keep saved choices visible and replaceable when the provider catalog changes.
private struct VoiceCatalogRow: View {
    let title: String
    let choices: [String]
    var defaultID: String?
    @Binding var selection: String

    var body: some View {
        let missing = !selection.isEmpty && !choices.contains(selection)
        let detail = selection.isEmpty ? defaultID : nil
        VoiceMenuRow(
            title: title,
            value: selection.isEmpty ? String(localized: "audio_catalog_default") : selection,
            detail: missing ? String(localized: "settings_voice_unavailable_short") : detail,
            needsAttention: missing,
            selection: $selection
        ) {
            Text(String(localized: "audio_catalog_default")).tag("")
            ForEach(choices, id: \.self) { Text($0).tag($0) }
            if missing { Text(selection).tag(selection).disabled(true) }
        }
    }
}

private struct VoiceBindingRow: View {
    let profiles: [VoiceProfileOption]
    let profileID: String?
    @Binding var selection: String

    var body: some View {
        let followsSession = selection == "follow_session"
        let unknown = !followsSession && selection != "explicit_profile"
        let label = followsSession ? String(localized: "audio_follow_session") : String(localized: "audio_explicit_profile")
        let sessionName = profileID.map { profiles.profileTitle($0) } ?? String(localized: "audio_session_required")
        VoiceMenuRow(
            title: String(localized: "audio_provider_binding"),
            value: unknown ? String(localized: "settings_voice_unavailable_short") : label,
            detail: followsSession ? sessionName : nil,
            needsAttention: unknown || (followsSession && profileID == nil),
            selection: $selection
        ) {
            Text(String(localized: "audio_follow_session")).tag("follow_session")
            Text(String(localized: "audio_explicit_profile")).tag("explicit_profile")
            if unknown { Text(String(localized: "settings_voice_unavailable_short")).tag(selection).disabled(true) }
        }
    }
}

struct VoiceProfileOption: Equatable {
    let id: String
    let displayName: String

    static func choices(_ profiles: [ProviderLaunchProfile], accounts: [ProviderAccount]) -> [Self] {
        let eligible = accounts.filter(\.enabled)
        let groups = Dictionary(grouping: eligible, by: \.executionBindingId)
        return profiles.flatMap { profile -> [Self] in
            let entries = groups[profile.id] ?? []
            let names = Dictionary(grouping: entries, by: \.displayName)
            let scoped = entries.map { account in
                let suffix = names[account.displayName]?.count == 1 ? "" : " · \(account.accountId.suffix(6))"
                return Self(id: "account.\(account.accountId)", displayName: "\(profile.displayName) · \(account.displayName)\(suffix)")
            }
            return [Self(id: profile.id, displayName: profile.displayName)] + scoped
        }
    }
}

private struct VoiceProfileRow: View {
    let profiles: [VoiceProfileOption]
    @Binding var selection: String

    var body: some View {
        let missing = !selection.isEmpty && !profiles.contains { $0.id == selection }
        VoiceMenuRow(
            title: String(localized: "audio_provider_profile"),
            value: profiles.profileTitle(selection),
            detail: missing ? String(localized: "settings_voice_unavailable_short") : nil,
            needsAttention: missing,
            selection: $selection
        ) {
            Text(String(localized: "audio_choose_profile")).tag("")
            ForEach(profiles, id: \.id) { Text($0.displayName).tag($0.id) }
            if missing { Text(selection).tag(selection).disabled(true) }
        }
    }
}

private extension Array where Element == VoiceProfileOption {
    func profileTitle(_ id: String) -> String {
        if id.isEmpty { return String(localized: "audio_choose_profile") }
        return first { $0.id == id }?.displayName ?? id
    }
}

/// Keep the system picker menu and let long selections move below the label.
private struct VoiceMenuRow<Selection: Hashable, Options: View>: View {
    @Environment(\.theme) private var t
    @Environment(\.isEnabled) private var isEnabled
    let title: String
    let value: String
    var detail: String?
    var needsAttention = false
    @Binding var selection: Selection
    @ViewBuilder let options: () -> Options

    var body: some View {
        Menu {
            Picker(title, selection: $selection, content: options)
        } label: {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) {
                            Text(title).foregroundStyle(t.text).fixedSize()
                            Spacer(minLength: 0)
                            Text(value).foregroundStyle(t.text2).fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text(title).foregroundStyle(t.text)
                            Text(value).foregroundStyle(t.text2)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    if let detail, !detail.isEmpty, detail != value {
                        Text(detail).font(.footnote).foregroundStyle(needsAttention ? t.danger : t.text2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if isEnabled {
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.footnote.weight(.medium)).foregroundStyle(t.text3)
                        .accessibilityHidden(true)
                }
            }
            .multilineTextAlignment(.leading)
            .lineLimit(nil)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
        .accessibilityLabel(title)
        .accessibilityValue([value, detail].compactMap { $0 }.joined(separator: ", "))
    }
}
