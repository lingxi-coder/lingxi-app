import SwiftUI
import UniformTypeIdentifiers

/// The session outlives the sheet while the user reviews an approval in chat.
struct BotSpeechButton: View {
    let name: String
    let enabled: Bool
    let room: Int
    let port: BotVoicePort?
    let insert: (String) -> Void
    @State private var show = false
    @State private var picker = false
    @State private var consent = false
    @State private var confirmStop = false
    @State private var session = BotSpeechSession()

    var body: some View {
        SpeechHost(name: name, enabled: enabled, room: room, port: port, insert: insert, session: session,
            replaceSession: { session = $0 }, show: $show, picker: $picker, consent: $consent, confirmStop: $confirmStop)
    }
}

private struct SpeechHost: View {
    let name: String
    let enabled: Bool
    let room: Int
    let port: BotVoicePort?
    let insert: (String) -> Void
    @ObservedObject var session: BotSpeechSession
    let replaceSession: (BotSpeechSession) -> Void
    @Binding var show: Bool
    @Binding var picker: Bool
    @Binding var consent: Bool
    @Binding var confirmStop: Bool
    @State private var liveConsent = false
    @Environment(\.scenePhase) private var scene

    var body: some View {
        HStack(spacing: 4) {
            Button {
                if !session.minimized {
                    let next = BotSpeechSession()
                    next.port = port
                    replaceSession(next)
                    picker = false
                    consent = false
                    confirmStop = false
                } else { session.port = port }
                session.minimized = false
                show = true
            } label: {
                if session.minimized { label(session.active ? "muted" : session.phase.rawValue) }
                else { Image(systemName: "waveform").frame(width: 32, height: 36) }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("teams_speech_title"))
            .disabled(!enabled && !session.minimized)
            if session.minimized {
                Button(role: .destructive) { leave() } label: { label(session.phase == .ended ? "back" : "hangup") }
            }
        }
        .sheet(isPresented: $show) { panel.interactiveDismissDisabled(session.phase != .idle && session.phase != .ended) }
        .onChange(of: port?.revision) { _, _ in session.port = port; session.refresh() }
        .onChange(of: enabled) { _, value in if !value && session.phase == .idle { leave() } }
        .onChange(of: session.turn) { _, _ in confirmStop = false }
        .onChange(of: scene) { _, state in
            if state == .background && (show || session.minimized) { session.close("disconnected") }
        }
        .onChange(of: show) { _, value in if !value && !session.minimized { session.close() } }
        .onDisappear { session.close() }
    }

    private func leave() {
        if session.phase == .idle || session.phase == .ended {
            session.minimized = false
            session.close()
            show = false
        } else { session.close() }
    }

    private func label(_ key: String) -> Text {
        Text(LocalizedStringKey(key == "busy" ? "voice_session_busy_retry" : "teams_speech_" + key))
    }

    private var panel: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let issue = session.issue { label(issue).foregroundStyle(.red) }
                    if session.phase == .idle {
                        if session.wave == nil, !session.busy, let port {
                            if session.unavailable { label("raw_unavailable").font(.footnote).foregroundStyle(.secondary) }
                            if let offer = session.offer {
                                label("raw").font(.headline)
                                Text(verbatim: offer.model)
                                if let from = offer.from { Text(verbatim: from).foregroundStyle(.secondary) }
                                Button { liveConsent = true } label: { label(offer.from == nil ? "raw_go" : "take") }
                                    .buttonStyle(.borderedProminent).disabled(port.busy || !enabled)
                                Divider()
                            }
                            label("call").font(.headline)
                            label("call_hint").font(.callout).foregroundStyle(.secondary)
                            Button { consent = true } label: { label("connect") }
                                .buttonStyle(.borderedProminent).disabled(port.busy || !enabled)
                            Divider()
                        }
                        filePanel
                    } else { callPanel }
                }.padding().frame(maxWidth: .infinity, alignment: .leading)
            }
            .navigationTitle(name).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .cancel) { leave() } label: {
                        label(session.phase == .idle || session.phase == .ended ? "common_close" : "hangup")
                    }.disabled(session.phase == .stopping)
                }
            }
            .task { await session.probe() }
            .alert(name, isPresented: $liveConsent) {
                Button("common_cancel", role: .cancel) {}
                Button { session.port = port; session.beginLive() } label: { label("raw_go") }
            } message: {
                Text("\(label("raw_hint"))\n\(Text(verbatim: session.offer?.model ?? ""))")
            }
            .alert(name, isPresented: $consent) {
                Button("common_cancel", role: .cancel) {}
                Button {
                    session.port = port
                    if session.wave == nil { session.begin() } else { session.transcribe() }
                } label: { label(session.wave == nil ? "connect" : "start") }
            } message: { label(session.wave == nil ? "allow_call" : "allow_file") }
            .fileImporter(isPresented: $picker, allowedContentTypes: [.wav]) { result in
                if let url = try? result.get() { session.select(url) }
            }
        }
    }

    @ViewBuilder private var filePanel: some View {
        label("local").font(.headline)
        label("hint").font(.callout).foregroundStyle(.secondary)
        if let wave = session.wave {
            Text(verbatim: "\(wave.durationMs / 60000)m \(wave.durationMs / 1000 % 60)s · \(session.done) / \(wave.count)")
                .monospacedDigit()
            if session.busy { ProgressView(value: Double(session.done), total: Double(wave.count)) }
            if session.done == wave.count {
                editor
                let text = session.draft.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.utf8.count > room { label("selection").foregroundStyle(.secondary) }
                Button { insert(text); leave() } label: { label("draft") }
                    .buttonStyle(.borderedProminent).disabled(!enabled || text.isEmpty || text.utf8.count > room)
            } else if !session.busy && session.pass < 3 {
                Button {
                    if session.pass == 0 { consent = true } else { session.transcribe() }
                } label: { label(session.pass == 0 ? "start" : "retry") }.buttonStyle(.borderedProminent)
            }
            Button { session.reset() } label: { label(session.busy ? "common_cancel" : "clear") }
        } else {
            label("limits").font(.caption)
            if !session.busy {
                Button { picker = true } label: { Label("teams_speech_pick", systemImage: "doc") }
                Button { session.select(nil) } label: { Label("teams_speech_composer_start_recording", systemImage: "mic") }
            } else if session.recording {
                Button(role: .destructive) { session.finishRecording() } label: { label("composer_stop_recording") }
            } else { ProgressView() }
        }
    }

    private var editor: some View {
        TextField("teams_speech_review", text: $session.draft, axis: .vertical)
            .lineLimit(3...8).textFieldStyle(.roundedBorder)
    }

    @ViewBuilder private var callPanel: some View {
        label(session.muted && session.phase == .listening ? "muted" : session.phase.rawValue).font(.headline)
        if session.job != .idle { label(session.job.rawValue) }
        if session.active {
            if session.direct {
                label("raw")
                Text(verbatim: session.offer?.model ?? "")
                if session.phase == .connecting && session.offer?.from != nil { label("pending_move") }
                if let request = session.move {
                    label("move_hint")
                    Text(verbatim: request.device)
                    Button { session.close(transfer: request) } label: { label("move") }.buttonStyle(.bordered)
                }
            }
            HStack {
                Button { session.mute(!session.muted) } label: { label(session.muted ? "unmute" : "mute") }.buttonStyle(.bordered).disabled(session.phase == .connecting)
                Button(role: .destructive) { session.close() } label: { label("hangup") }.buttonStyle(.borderedProminent)
            }
            if session.phase == .capturing { Button { session.finish() } label: { label("finish") } }
            if session.phase == .review {
                editor
                HStack {
                    Button { session.discard() } label: { label("discard") }
                    Button { session.confirm() } label: { label("confirm") }
                        .buttonStyle(.borderedProminent).disabled(session.job != .idle || !validCallText(session.draft))
                }
            }
            if session.phase == .speaking || session.job == .rendering {
                label(session.duplex && !session.muted ? "duplex" : "half")
                Button { session.interrupt() } label: { label("interrupt") }.buttonStyle(.bordered)
            }
            if session.job == .approval || (session.direct && session.phase != .connecting) {
                Button {
                    session.mute(true)
                    session.interrupt()
                    session.minimized = true
                    show = false
                } label: { label("approval_open") }
            }
            if session.job == .thinking || session.job == .approval {
                Button(role: .destructive) {
                    if confirmStop { session.stopTask() } else { confirmStop = true }
                } label: { label(confirmStop ? "confirm_stop" : "stop_task") }
            }
            if !session.reply.isEmpty { Text(verbatim: session.reply) }
            if !session.direct { label("call_hint").font(.footnote).foregroundStyle(.secondary) }
        } else if session.phase == .ended {
            Button { leave() } label: { label("back") }
        }
    }
}
