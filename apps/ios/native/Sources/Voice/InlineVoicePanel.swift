import SwiftUI

private struct GlobalVoiceFlowKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var hasGlobalVoiceFlow: Bool {
        get { self[GlobalVoiceFlowKey.self] }
        set { self[GlobalVoiceFlowKey.self] = newValue }
    }
}

/// The host holds only the presentation. All actions go to the original
/// retained voice controller, including after a tab or conversation switch.
struct GlobalVoiceFlowPanel: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    let controller: VoiceInteractionController
    let onConfigure: () -> Void

    @State private var panelSize = CGSize.zero
    @State private var position = CGSize.zero
    @GestureState private var translation = CGSize.zero

    static func clamped(_ offset: CGSize, panel: CGSize, within bounds: CGSize) -> CGSize {
        let dx = max(0, (bounds.width - panel.width) / 2)
        let dy = max(0, bounds.height - panel.height)
        return CGSize(width: min(dx, max(-dx, offset.width)), height: min(dy, max(0, offset.height)))
    }

    var body: some View {
        GeometryReader { geometry in
            let safeArea = geometry.safeAreaInsets
            let bounds = CGSize(width: max(0, geometry.size.width - safeArea.leading - safeArea.trailing),
                                height: max(0, geometry.size.height - safeArea.top - safeArea.bottom - 8))
            let origin = Self.clamped(position, panel: panelSize, within: bounds)
            let offset = Self.clamped(CGSize(width: origin.width + translation.width,
                                             height: origin.height + translation.height),
                                      panel: panelSize, within: bounds)
            InlineVoicePanel(controller: controller, onConfigure: {
                controller.close()
                onConfigure()
            }, ownerLabel: controller.flowOwnerLabel)
            .frame(maxWidth: min(628, bounds.width))
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { panelSize = $0 }
            .gesture(DragGesture(minimumDistance: 5, coordinateSpace: .global)
                .updating($translation) { value, state, _ in state = value.translation }
                .onEnded { value in
                    position = Self.clamped(CGSize(width: origin.width + value.translation.width,
                                                   height: origin.height + value.translation.height),
                                            panel: panelSize, within: bounds)
                })
            .disabled(scenePhase != .active)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("voice.global-flow")
            .frame(width: bounds.width, alignment: .top)
            .offset(x: safeArea.leading + offset.width, y: safeArea.top + 8 + offset.height)
        }
        .transition(reduceMotion ? .opacity : .scale(scale: 0.98, anchor: .top).combined(with: .opacity))
    }
}

struct VoiceStatusPanel: View {
    let controller: VoiceInteractionController
    let onConfigure: () -> Void

    var body: some View {
        if let guidance = AudioSetupGuidance.forPhase(controller.phase, message: controller.statusDetail,
                                                      realtime: controller.usesRealtimeConversation),
           guidance != .retry {
            AudioSetupBanner(guidance: guidance, onConfigure: onConfigure, onDismiss: controller.close,
                             accountName: controller.quotaAccountName)
        } else {
            InlineVoicePanel(controller: controller, onConfigure: onConfigure, ownerLabel: controller.flowOwnerLabel)
        }
    }
}

/// Desktop's Flow control, bound to its owning conversation.
/// Chat embeds ordinary dictation in the composer. Teams uses the same controls
/// here because it has its own composer.
struct InlineVoicePanel: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.theme) private var theme

    let controller: VoiceInteractionController
    let onConfigure: () -> Void
    var ownerLabel: String = ""

    private var setupGuidance: AudioSetupGuidance? {
        guard !controller.isStartingCapture,
              let guidance = AudioSetupGuidance.forPhase(controller.phase, message: controller.statusDetail,
                                                         realtime: controller.usesRealtimeConversation),
              guidance != .retry else { return nil }
        return guidance
    }

    var body: some View {
        Group {
            if controller.showsDictationBar {
                HStack(spacing: 8) {
                    DictationControls(meter: controller.inputMeter, phase: controller.capturePhase,
                                      onCancel: controller.cancelDictation)
                    Button(action: controller.finishListening) {
                        DictationFinishIcon(finishing: controller.capturePhase == .finishing)
                    }
                    .buttonStyle(ComposerActionButtonStyle())
                    .disabled(controller.capturePhase == .finishing)
                    .accessibilityLabel("desktop_chat_stop_dictation")
                    .accessibilityIdentifier("voice.finish")
                }
                .padding(6)
            } else if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 8) {
                        indicator
                        Spacer(minLength: 0)
                        actions
                    }
                    status
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
            } else {
                HStack(spacing: 6) {
                    indicator
                    status
                    actions
                }
                .padding(.trailing, 10)
                .frame(minHeight: 76)
            }
        }
        .frame(maxWidth: 600)
        .background {
            let shape = RoundedRectangle(cornerRadius: typeSize.isAccessibilitySize ? 24 : 38, style: .continuous)
            if reduceTransparency || contrast == .increased {
                shape.fill(theme.surface)
            } else {
                shape.fill(.regularMaterial)
            }
        }
        .shadow(color: .black.opacity(theme.isDark ? 0.16 : 0.07), radius: 10, y: 3)
        .padding(.horizontal, 14)
        .padding(.bottom, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation.voice-panel")
        .transition(.opacity)
    }

    @ViewBuilder
    private var indicator: some View {
        if controller.mode == .flow {
            Button(action: controller.handleOrbTap) {
                OrbCanvas(phase: controller.orbPhase, meter: controller.inputMeter)
                    .frame(width: 76, height: 76)
                    .contentShape(Circle())
            }
            .buttonStyle(VoicePanelButtonStyle())
            .disabled(!controller.orbEnabled)
            .accessibilityLabel(controller.orbAccessibilityLabel)
            .accessibilityHint(controller.orbAccessibilityHint)
            .accessibilityIdentifier("voice.orb")
        } else {
            Image(systemName: "mic.fill")
                .font(.title3)
                .foregroundStyle(theme.text2)
                .frame(width: 48, height: 48)
                .padding(.leading, 6)
                .accessibilityHidden(true)
        }
    }

    private var status: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(setupGuidance?.title ?? controller.statusTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(controller.phase == .failed && !controller.isStartingCapture ? theme.danger : theme.text)
                    .layoutPriority(1)
                if controller.mode == .flow {
                    Text(controller.usesRealtimeConversation ? String(localized: "audio_realtime_conversation") : String(localized: "audio_agent_conversation"))
                        .font(.caption)
                        .foregroundStyle(theme.text2)
                        .lineLimit(1)
                }
            }
            if controller.mode == .flow && !ownerLabel.isEmpty {
                Text(verbatim: ownerLabel)
                    .font(.caption)
                    .foregroundStyle(theme.text2)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .accessibilityIdentifier("voice.owner")
            }
            Text(detail)
                .font(.caption)
                .foregroundStyle(contrast == .increased ? theme.text : theme.text2)
                .lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 6)
    }

    private var detail: String {
        if controller.isStartingCapture { return controller.statusDetail }
        if let setupGuidance {
            if setupGuidance == .quota, let account = controller.quotaAccountName, !account.isEmpty {
                return account + " · " + setupGuidance.detail
            }
            return setupGuidance.detail
        }
        // Keep raw provider errors out of the retry control.
        if controller.phase == .failed { return AudioSetupGuidance.retry.detail }
        return controller.caption.isEmpty ? controller.statusDetail : controller.caption
    }

    private var actions: some View {
        HStack(spacing: 4) {
            if setupGuidance != nil {
                Button(action: onConfigure) {
                    Image(systemName: "gearshape")
                        .font(.body.weight(.medium))
                        .frame(width: 34, height: 34)
                        .background(theme.selection, in: Circle())
                }
                .accessibilityLabel("audio_guide_settings")
                .accessibilityIdentifier("conversation.audio-setup.configure")
            } else if !controller.isStartingCapture && (controller.phase == .failed || controller.phase == .paused) {
                Button("common_retry", action: controller.retry)
                    .accessibilityIdentifier("voice.retry")
            }
            Button(action: controller.close) {
                Image(systemName: "xmark")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(theme.text)
                    .frame(width: 34, height: 34)
                    .background(theme.surfaceActive, in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .accessibilityLabel(controller.mode == .flow ? String(localized: "voice_close_flow_mode_a11y") : String(localized: "voice_close_voice_input_a11y"))
            .accessibilityIdentifier(setupGuidance == nil ? "voice.close" : "conversation.audio-setup.dismiss")
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(theme.accent)
        .fixedSize(horizontal: true, vertical: false)
        .buttonStyle(VoicePanelButtonStyle())
    }
}

private struct VoicePanelButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.rect)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1)
            .opacity(configuration.isPressed ? 0.84 : 1)
            .animation(configuration.isPressed || reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 1), value: configuration.isPressed)
    }
}

struct DictationControls: View {
    @Environment(\.theme) private var theme
    let meter: VoiceInputMeter?
    let phase: VoiceCapturePhase
    var cancelling = false
    let onCancel: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Button(action: onCancel) {
                Image(systemName: "xmark")
                    .font(.body.weight(.medium))
                    .foregroundStyle(cancelling ? theme.danger : theme.text)
                    .frame(width: 40, height: 40)
                    .background(cancelling ? theme.danger.opacity(0.14) : theme.surfaceHover, in: Circle())
            }
            .buttonStyle(ComposerActionButtonStyle())
            .accessibilityLabel("desktop_chat_cancel_dictation")
            .accessibilityIdentifier("voice.close")
            if phase == .finishing {
                Text("voice_status_recognizing")
                    .font(.footnote)
                    .foregroundStyle(theme.text2)
                    .frame(maxWidth: .infinity)
            } else {
                VoiceInputWaveform(meter: meter)
                    .accessibilityValue(phase == .idle ? String(localized: "desktop_flow_checking") : String(localized: "voice_status_listening"))
            }
        }
    }
}

struct DictationFinishIcon: View {
    @Environment(\.theme) private var theme
    let finishing: Bool

    var body: some View {
        Group {
            if finishing {
                ProgressView().tint(theme.text2)
            } else {
                RoundedRectangle(cornerRadius: 2)
                    .fill(theme.text)
                    .frame(width: 14, height: 14)
            }
        }
        .frame(width: 40, height: 40)
        .background(theme.surfaceHover, in: Circle())
    }
}

/// Keep the display refresh local to this view, including during settings trials.
struct VoiceInputWaveform: View {
    @Environment(\.theme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    let meter: VoiceInputMeter?

    var body: some View {
        TimelineView(.animation(minimumInterval: reduceMotion ? 0.2 : 0.04, paused: meter == nil)) { _ in
            Canvas { context, size in
                let count = max(1, min(160, Int(size.width / 7)))
                let levels = meter?.history(count: count) ?? Array(repeating: 0, count: count)
                let start = (size.width - CGFloat(count - 1) * 7) / 2
                for (index, level) in levels.enumerated() {
                    let height = 2.5 + CGFloat(level) * max(0, size.height - 8)
                    let x = start + CGFloat(index) * 7
                    let color = level > 0.02 ? theme.text2 : theme.text4
                    let rect = CGRect(x: x - 1.25, y: (size.height - height) / 2, width: 2.5, height: height)
                    context.fill(Path(roundedRect: rect, cornerRadius: 1.25), with: .color(contrast == .increased ? theme.text : color))
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 36)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("desktop_chat_microphone_amplitude")
        .accessibilityIdentifier("voice.waveform")
    }
}
