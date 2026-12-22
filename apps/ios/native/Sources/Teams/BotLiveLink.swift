import Foundation

/// Ephemeral connection to the admitted Bot. Only one task may wait for a pushed packet.
@MainActor
final class BotLiveLink {
    struct Offer { let model, stamp: String; let from: String? }
    struct Move: Equatable { let device, request: String }
    enum Event {
        case ready(Bool), move(Move?), audio(Data, UInt32), done(Int), cut, failed
    }
    private let wire: (String) async throws -> String
    private let current: () -> Bool
    private let ticket = UUID().uuidString
    private var epoch = 0, seq = 0, out = 0
    private var stopped = false
    private var block = Data()
    private var packetBytes = 2560
    private var listener, sender, heartbeat, deadline: Task<Void, Never>?
    private let commands = AsyncStream<(String, Bool)>.makeStream(bufferingPolicy: .bufferingOldest(8))
    private var receive: ((Event) -> Void)?

    init(wire: @escaping (String) async throws -> String, current: @escaping () -> Bool) {
        self.wire = wire
        self.current = current
    }

    private func encode(_ action: String, _ fields: [String: Any]) throws -> String {
        var body = fields
        body["action"] = action
        body["ticket"] = ticket
        return String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
    }

    private func send(_ text: String) async throws -> [String: Any] {
        guard current() else { throw CancellationError() }
        let reply = try await wire(text)
        guard let packet = try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any] else { throw CancellationError() }
        return packet
    }

    func probe() async throws -> Offer {
        let reply = try await send(encode("probe", [:]))
        guard let model = reply["model"] as? String, let stamp = reply["stamp"] as? String else { throw CancellationError() }
        return Offer(model: model, stamp: stamp, from: reply["from"] as? String)
    }

    func start(_ offer: Offer, receive: @escaping (Event) -> Void) {
        guard listener == nil, !stopped else { return }
        self.receive = receive
        deadline = Task {
            do { try await Task.sleep(for: .seconds(offer.from == nil ? 60 : 24)) } catch { return }
            if epoch == 0 && !stopped { receive(.failed) }
        }
        sender = Task {
            do {
                for await (command, isAudio) in commands.stream {
                    try Task.checkCancellation()
                    let sent = ContinuousClock.now
                    guard try await send(command)["ok"] as? Bool == true else { throw CancellationError() }
                    if isAudio {
                        // Match a slower input round trip without reordering RPCs.
                        let frames = sent.duration(to: .now) / Duration.milliseconds(20)
                        packetBytes = 640 * min(10, max(4, Int(frames) + 2))
                    }
                }
            } catch { if !stopped { receive(.failed) } }
        }
        listener = Task {
            do {
                let reply = try await send(encode(offer.from == nil ? "start" : "take", ["stamp": offer.stamp]))
                guard reply["accepted"] as? Bool == true else { throw CancellationError() }
                while !stopped {
                    let packet = try await send(encode("next", [:]))
                    guard !stopped, current(), packet["ticket"] as? String == ticket else { throw CancellationError() }
                    try consume(packet)
                }
            } catch { if !stopped { receive(.failed) } }
        }
    }

    private func consume(_ packet: [String: Any]) throws {
        switch packet["type"] as? String {
        case "ready":
            guard epoch == 0, let id = packet["epoch"] as? Int, id > 0, let muted = packet["muted"] as? Bool else { throw CancellationError() }
            epoch = id
            deadline?.cancel()
            heartbeat = Task {
                do {
                    while !stopped {
                        try await Task.sleep(for: .seconds(4))
                        guard try await send(encode("beat", [:]))["ok"] as? Bool == true else { throw CancellationError() }
                    }
                } catch { if !stopped { receive?(.failed) } }
            }
            receive?(.ready(muted))
        case "offer":
            guard let device = packet["device"] as? String, let request = packet["request"] as? String else { throw CancellationError() }
            receive?(.move(Move(device: device, request: request)))
        case "withdrawn": receive?(.move(nil))
        case "cut":
            guard let index = packet["out"] as? Int else { throw CancellationError() }
            out = max(index, out)
            receive?(.cut)
        case "audio", "done":
            guard epoch > 0, let index = packet["out"] as? Int else { throw CancellationError() }
            if index != out { return }
            if packet["type"] as? String == "done" { receive?(.done(index)); return }
            guard let rate = packet["rate"] as? UInt32, (8000...48000).contains(rate),
                  let encoded = packet["pcm"] as? String, let data = Data(base64Encoded: encoded),
                  (2...16000).contains(data.count), data.count.isMultiple(of: 2) else { throw CancellationError() }
            receive?(.audio(data, rate))
        default: throw CancellationError()
        }
    }

    private func enqueue(_ action: String, _ fields: [String: Any]) {
        guard !stopped, epoch > 0 else { return }
        var body = fields
        body["epoch"] = epoch
        guard let text = try? encode(action, body), case .enqueued = commands.continuation.yield((text, action == "input")) else {
            receive?(.failed)
            return
        }
    }

    func feed(_ bytes: Data) {
        guard !stopped, epoch > 0 else { return }
        block.append(bytes)
        while block.count >= packetBytes && !stopped {
            enqueue("input", ["seq": seq, "pcm": block.prefix(packetBytes).base64EncodedString()])
            seq += 1
            if !stopped { block.removeFirst(packetBytes) }
        }
    }

    func mute(_ value: Bool) { block = Data(); enqueue("mute", ["muted": value]) }
    func interrupt() { out += 1; enqueue("interrupt", [:]) }
    func played(_ index: Int) { if index == out { enqueue("played", ["out": index]) } }

    func stop() {
        stopped = true
        block = Data()
        commands.continuation.finish()
        receive = nil
        listener?.cancel()
        sender?.cancel()
        heartbeat?.cancel()
        deadline?.cancel()
    }

    func confirmStopped(_ transfer: Move?) async throws -> Bool {
        guard stopped else { return false }
        var receipt: [String: Any] = ["captureClosed": true, "playbackClosed": true]
        if let transfer { receipt["request"] = transfer.request }
        return try await send(encode(transfer == nil ? "end" : "release", receipt))["closed"] as? Bool == true
    }
}
