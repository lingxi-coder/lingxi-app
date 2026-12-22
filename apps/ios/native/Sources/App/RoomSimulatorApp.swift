#if LINGXI_ROOM_FIXTURE && DEBUG && targetEnvironment(simulator)
import SwiftUI
import Foundation

/// Dedicated simulator entry. No account restoration, Firebase, recording,
/// system audio or external networking in the fixture.
@main
struct RoomSimulatorApp: App {
    var body: some Scene {
        WindowGroup {
            VStack {
                Text("LingXi · Team audio")
                TeamRoomButton(enabled: true) { join in
                    if join { return Data(#"{"url":"wss://room.invalid/voice","ticket":"iOS"}"#.utf8) }
                    return Data(#"{"rooms":true}"#.utf8)
                }
            }
        }
    }
}

@MainActor final class SimulatedRoomDevice {
    struct Frame { let pcm16le: Data }
    var botVoiceProcessing = true
    private var heard = false
    private var heardBot = false
    private var stream: AsyncThrowingStream<Frame, Error>.Continuation?
    static func loopback(_ session: URLSession, _ original: URLRequest) -> URLSessionWebSocketTask {
        precondition(original.url?.host == "room.invalid")
        var request = original
        request.url = URL(string: "ws://127.0.0.1:28746/voice")!
        return session.webSocketTask(with: request)
    }
    func startTimestamped(inputSampleRateHz: UInt32, outputSampleRateHz: UInt32) async throws -> AsyncThrowingStream<Frame, Error> {
        return AsyncThrowingStream { stream = $0; $0.yield(Frame(pcm16le: Data(count:640))) }
    }
    func owns<T>(_ event: T) async -> Bool { false }
    func setBotInputEnabled(_ value: Bool) {}
    func admitsBotInput(_ frame: Frame) -> Bool { true }
    func interruptMediaOutput() -> Bool { true }
    func enqueueMediaOutput(pcm16le: Data, sampleRateHz: UInt32, channels: UInt16) throws -> Bool {
        if !heard && pcm16le.contains(where: { $0 != 0 }) {
            heard = true
            try Data("heard".utf8).write(to: FileManager.default.temporaryDirectory.appendingPathComponent("room-mix"))
        }
        // The synthetic Bot emits PCM16 0x0404. Peer speech uses an oscillator.
        if !heardBot && pcm16le.count == 1920 && pcm16le.allSatisfy({ $0 == 4 }) {
            heardBot = true
            try Data("bot".utf8).write(to: FileManager.default.temporaryDirectory.appendingPathComponent("room-bot"))
        }
        return true
    }
    func stop() async -> Bool { stream?.finish(); return true }
}
#endif
