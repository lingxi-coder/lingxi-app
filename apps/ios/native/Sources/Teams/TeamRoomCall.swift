import SwiftUI
import Foundation
import LiveKit

struct RoomState: Decodable {
    struct Participant: Decodable { let name: String; let muted: Bool }
    struct Grant: Decodable {
        let version, agreed, total, rawAgreed: Int
        let mine, listening, raw, rawMine, canRemove: Bool
    }
    struct Bot: Decodable, Identifiable {
        let id, name: String
        let invite, rawAvailable, speaking: Bool
        let consent: Grant?
    }
    let members: [Participant]
    let bots: [Bot]
}

private final class RoomRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class TeamRoomCall: NSObject, ObservableObject, RoomDelegate {
    @Published var phase = "idle"
    @Published var state: RoomState?
    @Published var offer: (id: String, platform: String)?
    @Published var failed = false
    @Published var localClosed = false
    var live: Bool { phase == "muted" || phase == "listening" }
    private var media: LiveKit.Room?
    private var enabled = false
    private var confirmedSid: String?
    private var admission: Task<Void, Never>?
    private var connected = false

    // LiveKit assigns the participant SID during signaling. Waiting for
    // connect() to finish first can stall a zero-privilege publisher. Send
    // only the SID here. Capture still requires both transport and admission.
    private func confirmIdentity(_ room: LiveKit.Room) {
        guard media === room, !stopping, let sid = room.localParticipant.sid?.stringValue, !sid.isEmpty else { return }
        if let confirmedSid {
            if confirmedSid != sid { stop(true) }
            return
        }
        confirmedSid = sid
        admission = nil
        send("joined", ["sid": sid])
    }
    // The control socket and LiveKit signal socket are independent. A valid
    // seat can be enabled before the SDK applies its microphone-only grant.
    private func hasMediaGrant(_ room: LiveKit.Room) -> Bool {
        let p = room.localParticipant.permissions
        return p.canPublish && p.canSubscribe && !p.canPublishData &&
            p.canPublishSources == [LiveKit.Track.Source.microphone.rawValue]
    }
    private func startInputIfReady(_ room: LiveKit.Room) {
        guard !stopping, media === room, connected, enabled else { return }
        guard room.localParticipant.sid?.stringValue == confirmedSid else { stop(true); return }
        guard hasMediaGrant(room) else {
            if microphone != nil { stop(true) }
            return
        }
        if microphone == nil { mute(muted) }
    }
    nonisolated func room(_ room: LiveKit.Room, participant: LiveKit.Participant,
                          didUpdatePermissions permissions: LiveKit.ParticipantPermissions) {
        guard participant === room.localParticipant else { return }
        Task { @MainActor [weak self, weak room] in
            if let room { self?.startInputIfReady(room) }
        }
    }
    private var inputReady = false
    private var releasing = false
    private var microphone: Task<Void, Never>?
    nonisolated func room(_ room: LiveKit.Room, didUpdateConnectionState state: LiveKit.ConnectionState, from old: LiveKit.ConnectionState) {
        Task { @MainActor [weak self, weak room] in
            guard let self, let room, self.media === room, !self.stopping else { return }
            switch state {
            case .disconnected: self.stop(true)
            case .connecting:
                guard self.admission == nil, self.confirmedSid == nil else { return }
                self.admission = Task { @MainActor [weak self, weak room] in
                    guard let room else { return }
                    do {
                        // The SDK resolves this after applying the join response
                        // (including localParticipant.sid), before media is ready.
                        _ = try await room.sid()
                        if !Task.isCancelled { self?.confirmIdentity(room) }
                    } catch {
                        // connect() also reports failures and validates the SID.
                    }
                }
            case .reconnecting: self.phase = "connecting"
            case .connected where self.confirmedSid != nil:
                guard room.localParticipant.sid?.stringValue == self.confirmedSid else { self.stop(true); return }
                if self.microphone != nil && !self.hasMediaGrant(room) { self.stop(true); return }
                if self.enabled && self.inputReady {
                    self.deadline?.cancel()
                    self.phase = self.muted ? "muted" : "listening"
                }
            default: break
            }
        }
    }
    private let session = URLSession(configuration: .ephemeral, delegate: RoomRedirectPolicy(), delegateQueue: nil)
    private var wire: URLSessionWebSocketTask?
    private var address: URL?
    private var proof: String?
    private var listener, heartbeat, deadline, sender: Task<Void,Never>?
    private var output: AsyncStream<URLSessionWebSocketTask.Message>.Continuation?
    private var last = ContinuousClock.now
    private var stopping = false
    private var asked = false
    private var muted = false

    func join(_ authorize: @escaping () async throws -> Data) {
        guard phase == "idle" else { return }
        phase = "connecting"
        deadline = Task {
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
            stop(true)
        }
        Task {
            do {
                let bytes = try await authorize()
                if stopping { return }
                guard let response = try JSONSerialization.jsonObject(with: bytes) as? [String:String],
                      let url = response["url"].flatMap(URL.init(string:)), url.scheme == "wss", url.host != nil,
                      url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
                      let ticket = response["ticket"] else { stop(true); return }
                address = url
                open(url, first: ["action":"join","ticket":ticket,"platform":"iOS"])
            } catch { stop(true) }
        }
    }

    private func open(_ url: URL, first: [String:Any]) {
        var request = URLRequest(url: url)
        request.setValue("https://ios.lingxi.invalid", forHTTPHeaderField: "Origin")
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 65536
        wire = socket
        let (stream, sink) = AsyncStream<URLSessionWebSocketTask.Message>.makeStream(bufferingPolicy: .bufferingOldest(36))
        output = sink
        socket.resume()
        sender = Task {
            do {
                for await message in stream {
                    guard socket === wire, !Task.isCancelled else { break }
                    try await socket.send(message)
                }
            } catch { disconnected(socket) }
        }
        Task {
            do {
                while socket === wire {
                    let packet = try await socket.receive()
                    guard socket === wire else { return }
                    switch packet {
                    case let .string(text): try receive(Data(text.utf8))
                    case .data: throw URLError(.badServerResponse)
                    @unknown default: throw URLError(.badServerResponse)
                    }
                }
            } catch { disconnected(socket) }
        }
        write(first)
    }

    private func disconnect() {
        let old = wire
        wire = nil
        output?.finish()
        output = nil
        sender?.cancel()
        old?.cancel(with: .goingAway, reason: nil)
    }
    // If the acknowledgement is lost, replay only the closure proof. A
    // failed recovery stays visible and needs an explicit retry.
    private var recoveringReceipt = false
    private func disconnected(_ socket: URLSessionWebSocketTask) {
        guard socket === wire else { return }
        disconnect()
        if !stopping { stop(true) }
        else if localClosed {
            if recoveringReceipt || proof == nil { phase = "unconfirmed" }
            else { receipt() }
        }
    }

    private func push(_ packet: URLSessionWebSocketTask.Message) {
        guard let output, case .enqueued = output.yield(packet) else {
            if let wire { disconnected(wire) }
            return
        }
    }

    private func write(_ fields: [String:Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: fields) else { stop(true); return }
        push(.string(String(decoding: data, as: UTF8.self)))
    }
    func send(_ action: String, _ fields: [String:Any] = [:]) {
        guard !stopping else { return }
        write(fields.merging(["action":action]) { _, new in new })
    }
    private func receive(_ data: Data) throws {
        guard let e = try JSONSerialization.jsonObject(with: data) as? [String:Any],
              let type = e["type"] as? String else { throw URLError(.badServerResponse) }
        switch type {
        case "ended" where stopping && localClosed: finish()
        case "stopping":
            asked = true
            if !stopping { stop() } else if localClosed { receipt() }
        case "unconfirmed" where stopping: phase = "unconfirmed"
        default:
            if stopping { return }
            switch type {
            case "occupied": phase = "take"
            case "waiting":
                phase = "pending_move"
                deadline?.cancel()
                deadline = Task {
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    stop(true)
                }
            case "offer":
                if let id = e["request"] as? String, let name = e["platform"] as? String { offer = (id,name) }
            case "withdrawn": offer = nil
            case "denied": failed = true
            case "alive": last = .now
            case "state":
                state = try JSONDecoder().decode(RoomState.self, from: data)
                failed = false
            case "ready":
                guard proof == nil, let key = e["proof"] as? String else { throw URLError(.badServerResponse) }
                proof = key
                muted = e["muted"] as? Bool == true
                send("activate")
            case "active":
                guard proof != nil, listener == nil else { throw URLError(.badServerResponse) }
                phase = "connecting"
                last = .now
                heartbeat = Task {
                    while !Task.isCancelled {
                        do { try await Task.sleep(for: .seconds(4)) } catch { return }
                        if last.duration(to: .now) >= .seconds(12) { stop(true); return }
                        send("beat")
                    }
                }
                guard let grant = e["livekit"] as? [String:String], let address = grant["url"],
                      let endpoint = URL(string: address), endpoint.scheme == "wss", endpoint.host != nil,
                      endpoint.user == nil, endpoint.password == nil, endpoint.query == nil, endpoint.fragment == nil,
                      endpoint.path.isEmpty || endpoint.path == "/",
                      let token = grant["token"], !token.isEmpty else { throw URLError(.badServerResponse) }
                let room = LiveKit.Room(
                    delegate: self,
                    roomOptions: LiveKit.RoomOptions(
                        defaultAudioPublishOptions: LiveKit.AudioPublishOptions(encoding: .presetSpeech)
                    )
                )
                media = room
                listener = Task {
                    do {
                        try await room.connect(url: address, token: token)
                        guard !stopping else { return }
                        confirmIdentity(room)
                        guard !stopping, confirmedSid != nil else { stop(true); return }
                        connected = true
                        startInputIfReady(room)
                    } catch { if !stopping { stop(true) } }
                }
            case "enabled":
                guard let confirmedSid, media?.localParticipant.sid?.stringValue == confirmedSid, !enabled else { throw URLError(.badServerResponse) }
                enabled = true
                if let media { startInputIfReady(media) }
            default: break
            }
        }
    }
    func mute(_ value: Bool) {
        guard !stopping, enabled, connected, let room = media else { return }
        inputReady = false
        muted = value
        if value { send("mute", ["muted": true]) }
        let previous = microphone
        microphone = Task {
            await previous?.value
            guard !stopping, muted == value else { return }
            do {
                guard let confirmedSid, room.localParticipant.sid?.stringValue == confirmedSid,
                      hasMediaGrant(room) else { stop(true); return }
                try await room.localParticipant.setMicrophone(enabled: !value)
                guard !stopping, muted == value else { return }
                guard hasMediaGrant(room), room.localParticipant.sid?.stringValue == confirmedSid else { stop(true); return }
                if !value { send("mute", ["muted": false]) }
                inputReady = true
                guard room.connectionState == .connected else { return }
                deadline?.cancel()
                phase = value ? "muted" : "listening"
            } catch { if !stopping { stop(true) } }
        }
    }

    func stop(_ error: Bool = false) {
        guard !stopping || phase == "unconfirmed" else { return }
        stopping = true
        failed = error
        phase = "stopping"
        admission?.cancel()
        admission = nil
        heartbeat?.cancel()
        deadline?.cancel()
        listener?.cancel()
        microphone?.cancel()
        if !asked { write(["action":"stop"]) }
        deadline = Task {
            do { try await Task.sleep(for: .milliseconds(6500)) } catch { return }
            if phase == "stopping" { phase = "unconfirmed" }
        }
        if localClosed { receipt(); return }
        guard !releasing else { return }
        releasing = true
        Task {
            defer { releasing = false }
            await listener?.value
            await microphone?.value
            if let media {
                await media.disconnect()
                guard media.connectionState == .disconnected else { phase = "unconfirmed"; return }
                self.media = nil
            }
            localClosed = true
            receipt()
        }
    }
    private func receipt() {
        if proof == nil && !asked { finish(); return }
        if wire == nil {
            guard let proof, let address else { phase = "unconfirmed"; return }
            recoveringReceipt = true
            open(address, first: ["action":"finish","captureClosed":true,"playbackClosed":true,"proof":proof])
        } else if asked {
            write(["action":"released","captureClosed":true,"playbackClosed":true])
        }
    }
    private func finish() {
        deadline?.cancel()
        phase = "ended"
        disconnect()
        session.invalidateAndCancel()
        proof = nil
    }
}

struct TeamRoomButton: View {
    let enabled: Bool
    let auth: (Bool) async throws -> Data
    @State private var available = false
    @State private var shown = false
    var body: some View {
        Group {
            if available {
                Button { shown = true } label: { Image(systemName: "phone.fill") }
                    .accessibilityLabel(Text("teams_room_title")).disabled(!enabled)
                    .sheet(isPresented: $shown) { TeamRoomPanel(auth: auth) }
            } else { Color.clear.frame(width: 0, height: 0) }
        }.task {
            guard let data = try? await auth(false),
                  let response = try? JSONDecoder().decode([String:Bool].self, from: data) else { return }
            available = response["rooms"] == true
        }
    }
}

private struct TeamRoomPanel: View {
    let auth: (Bool) async throws -> Data
    @StateObject private var call = TeamRoomCall()
    @State private var callScope = UUID()
    @Environment(\.scenePhase) private var scene
    @Environment(\.dismiss) private var dismiss
    private var dismissible: Bool {
        call.phase == "idle" || call.phase == "ended" || (call.phase == "unconfirmed" && call.localClosed)
    }

    var body: some View {
        NavigationStack {
            List {
                if call.phase == "idle" { Text("teams_room_privacy") }
                else { Text(LocalizedStringKey("teams_speech_" + call.phase)) }
                if call.failed { Text("teams_room_blocked").foregroundStyle(.red) }
                if call.phase == "idle" { Button("teams_room_join") { call.join { try await auth(true) } } }
                if call.phase == "take" { Button("teams_speech_take") { call.send("take") } }
                if call.phase == "unconfirmed" { Button("common_retry") { call.stop() } }
                if call.live {
                    if let offer = call.offer {
                        Section("teams_speech_move_hint") {
                            Text(offer.platform)
                            Button("teams_speech_move") { call.send("transfer",["request":offer.id]) }
                            Button("common_cancel") { call.send("decline",["request":offer.id]) }
                        }
                    }
                    if let room = call.state {
                        Section("teams_room_people") {
                            ForEach(Array(room.members.enumerated()), id: \.offset) { _, member in
                                HStack {
                                    Text(member.name)
                                    if member.muted { Text("teams_speech_muted").foregroundStyle(.secondary) }
                                }
                            }
                        }
                        ForEach(room.bots) { bot in botSection(bot) }
                    }
                }
            }
            .navigationTitle("teams_room_title")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if dismissible { Button("common_close") { dismiss() } }
                    else { Button("teams_speech_hangup", role: .destructive) { call.stop() }.disabled(call.phase == "stopping") }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if call.live {
                        Button(LocalizedStringKey(call.phase == "muted" ? "teams_speech_unmute" : "teams_speech_mute")) {
                            call.mute(call.phase != "muted")
                        }
                    }
                }
            }
        }
        .interactiveDismissDisabled(!dismissible)
        .onDisappear { call.stop() }
        .onChange(of: scene) { _, value in if value == .background { call.stop() } }
    }

    @ViewBuilder private func botSection(_ bot: RoomState.Bot) -> some View {
        Section {
            if let grant = bot.consent {
                let key = grant.raw ? "teams_room_original" : grant.listening ? "teams_room_live" : "teams_room_waiting"
                HStack { Text(LocalizedStringKey(key)); Text("\(grant.agreed)/\(grant.total)") }
                Button(LocalizedStringKey(grant.mine ? "teams_room_revoke" : "teams_room_allow")) {
                    choose(bot,grant,"text",!grant.mine)
                }
                if grant.listening && bot.rawAvailable {
                    Button {
                        choose(bot,grant,"raw",!grant.rawMine)
                    } label: {
                        HStack { Text(LocalizedStringKey(grant.rawMine ? "teams_room_no_raw" : "teams_room_raw")); Text("\(grant.rawAgreed)/\(grant.total)") }
                    }
                }
                if grant.canRemove { Button("teams_room_remove") { call.send("remove",["bot":bot.id]) } }
                if bot.speaking { Button("teams_speech_interrupt") { call.send("interrupt") } }
            } else if bot.invite { Button("teams_room_invite") { call.send("invite",["bot":bot.id]) } }
        } header: { Text(bot.name) }
    }
    private func choose(_ bot: RoomState.Bot, _ grant: RoomState.Grant, _ scope: String, _ allow: Bool) {
        guard allow else {
            call.send("consent", ["bot": bot.id, "version": grant.version, "scope": scope, "allow": false])
            return
        }
        Task { @MainActor in
            let route = AISharingRoute(bots: [bot.name, bot.id], scope: callScope.uuidString,
                                       purpose: scope == "raw" ? "roomAudio" : "roomText")
            guard await SafetyConsent.shared.request(route), call.live,
                  let current = call.state?.bots.first(where: { $0.id == bot.id }),
                  current.consent?.version == grant.version,
                  scope != "raw" || (current.rawAvailable && current.consent?.listening == true) else { return }
            call.send("consent", ["bot": bot.id, "version": grant.version, "scope": scope, "allow": true])
        }
    }
}
