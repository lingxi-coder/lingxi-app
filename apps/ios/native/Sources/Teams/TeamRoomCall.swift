import SwiftUI
import Foundation
@preconcurrency import AVFoundation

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
final class TeamRoomCall: ObservableObject {
    @Published var phase = "idle"
    @Published var state: RoomState?
    @Published var offer: (id: String, platform: String)?
    @Published var failed = false
    @Published var localClosed = false
    var live: Bool { phase == "muted" || phase == "listening" }
    #if LINGXI_ROOM_FIXTURE && DEBUG && targetEnvironment(simulator)
    private let device = SimulatedRoomDevice()
    #else
    private let device = IOSRealtimeAudioDevice()
    #endif
    private let session = URLSession(configuration: .ephemeral, delegate: RoomRedirectPolicy(), delegateQueue: nil)
    private let connect: (URLSession, URLRequest) -> URLSessionWebSocketTask
    init(connect: @escaping (URLSession, URLRequest) -> URLSessionWebSocketTask = { $0.webSocketTask(with: $1) }) {
        self.connect = connect
    }
    private var wire: URLSessionWebSocketTask?
    private var address: URL?
    private var proof: String?
    private var listener, heartbeat, deadline, sender: Task<Void,Never>?
    private var output: AsyncStream<URLSessionWebSocketTask.Message>.Continuation?
    private var last = ContinuousClock.now
    private var stopping = false
    private var asked = false
    private var muted = false
    private var partial = Data()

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
        let socket = connect(session, request)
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
                    case let .data(pcm):
                        if live && !stopping && (muted || device.botVoiceProcessing) {
                            guard pcm.count == 1920 else { throw URLError(.badServerResponse) }
                            _ = try device.enqueueMediaOutput(pcm16le: pcm, sampleRateHz: 48000, channels: 1)
                        }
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
    private func disconnected(_ socket: URLSessionWebSocketTask) {
        guard socket === wire else { return }
        disconnect()
        if !stopping { stop(true) }
        else if localClosed { phase = "unconfirmed" }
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
            case "cut": _ = device.interruptMediaOutput()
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
                listen()
            default: break
            }
        }
    }
    private func listen() {
        listener = Task {
            let changes = await VoiceAudioSessionCoordinator.shared.invalidationEvents()
            guard !stopping else { return }
            do {
                let stream = try await device.startTimestamped(inputSampleRateHz: 16000, outputSampleRateHz: 48000)
                guard !stopping, !Task.isCancelled else { return }
                deadline?.cancel()
                mute(muted || !device.botVoiceProcessing)
                let observe = Task {
                    for await change in changes where await device.owns(change) { stop(true); return }
                }
                defer { observe.cancel() }
                for try await frame in stream {
                    guard !stopping, !Task.isCancelled else { return }
                    if !muted && device.admitsBotInput(frame) {
                        partial.append(frame.pcm16le)
                        while partial.count >= 640 && !stopping {
                            let packet = Data(partial.prefix(640))
                            partial.removeFirst(640)
                            push(.data(packet))
                        }
                    }
                }
                if !stopping { stop(true) }
            } catch { if !stopping { stop(true) } }
        }
    }
    func mute(_ value: Bool) {
        guard !stopping else { return }
        partial.removeAll()
        muted = value
        if !value && !device.botVoiceProcessing { _ = device.interruptMediaOutput() }
        device.setBotInputEnabled(!value)
        phase = value ? "muted" : "listening"
        send("mute", ["muted":value])
    }

    func stop(_ error: Bool = false) {
        guard !stopping || phase == "unconfirmed" else { return }
        stopping = true
        failed = error
        phase = "stopping"
        partial.removeAll()
        heartbeat?.cancel()
        deadline?.cancel()
        listener?.cancel()
        device.setBotInputEnabled(false)
        _ = device.interruptMediaOutput()
        if !asked { write(["action":"stop"]) }
        deadline = Task {
            do { try await Task.sleep(for: .milliseconds(6500)) } catch { return }
            if phase == "stopping" { phase = "unconfirmed" }
        }
        Task {
            guard await device.stop() else { phase = "unconfirmed"; return }
            localClosed = true
            receipt()
        }
    }
    private func receipt() {
        if proof == nil && !asked { finish(); return }
        if wire == nil, let proof, let address {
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
    #if LINGXI_ROOM_FIXTURE && DEBUG && targetEnvironment(simulator)
    @StateObject private var call = TeamRoomCall(connect: SimulatedRoomDevice.loopback)
    #else
    @StateObject private var call = TeamRoomCall()
    #endif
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
        call.send("consent",["bot":bot.id,"version":grant.version,"scope":scope,"allow":allow])
    }
}
