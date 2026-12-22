// Compile with TeamRoomCall.swift only. No AVAudioSession or physical microphone.
import Foundation
@MainActor final class VoiceAudioSessionCoordinator {
    static let shared = VoiceAudioSessionCoordinator()
    func invalidationEvents() async -> AsyncStream<Int> { AsyncStream { $0.finish() } }
}
struct Frame { let pcm16le: Data }
@MainActor final class IOSRealtimeAudioDevice {
    static var opens = 0, stopped = false, played = false
    var botVoiceProcessing = true
    var stream: AsyncThrowingStream<Frame,Error>.Continuation?
    func startTimestamped(inputSampleRateHz: UInt32, outputSampleRateHz: UInt32) async throws -> AsyncThrowingStream<Frame,Error> {
        Self.opens += 1
        return AsyncThrowingStream { stream = $0; $0.yield(Frame(pcm16le: Data(count:640))) }
    }
    func owns(_ event: Int) async -> Bool { false }
    func setBotInputEnabled(_ value: Bool) {}
    func admitsBotInput(_ frame: Frame) -> Bool { true }
    func interruptMediaOutput() -> Bool { true }
    func enqueueMediaOutput(pcm16le: Data, sampleRateHz: UInt32, channels: UInt16) throws -> Bool {
        if pcm16le.contains(where: { $0 != 0 }) { Self.played = true }
        return true
    }
    func stop() async -> Bool { stream?.finish(); Self.stopped=true; return true }
}
@main struct NativeLoop {
    @MainActor static func main() async throws {
        guard let port=Int(ProcessInfo.processInfo.environment["LINGXI_ROOM_TEST_PORT"] ?? ""), (1024...65535).contains(port) else { throw URLError(.badURL) }
        let call = TeamRoomCall { session, original in
            precondition(original.url?.host=="room.invalid")
            var request = original
            request.url=URL(string:"ws://127.0.0.1:\(port)/voice")!
            return session.webSocketTask(with:request)
        }
        func until(_ label:String,_ check:()->Bool) async throws {
            let end=Date().addingTimeInterval(7)
            while !check() {
                if Date()>end { print("Failed",label,call.phase); throw URLError(.timedOut) }
                try await Task.sleep(for:.milliseconds(10))
            }
        }
        func grant()->RoomState.Grant? { call.state?.bots.first?.consent }
        func choose(_ allow:Bool) {
            call.send("consent",["bot":"bot_test","version":grant()!.version,"scope":"text","allow":allow])
        }
        call.join { Data(#"{"url":"wss://room.invalid/voice","ticket":"iOS"}"#.utf8) }
        try await until("take"){call.phase=="take"}
        precondition(IOSRealtimeAudioDevice.opens==0)
        call.send("take")
        try await until("waiting"){call.phase=="pending_move"}
        precondition(IOSRealtimeAudioDevice.opens==0)
        try await until("audio"){call.live && IOSRealtimeAudioDevice.played}
        call.send("invite",["bot":"bot_test"])
        try await until("invite"){grant()?.agreed==1}
        choose(true)
        try await until("allow"){grant()?.listening==true}
        choose(false)
        try await until("revoke"){grant()?.listening==false}
        call.mute(true)
        call.stop()
        try await until("hangup"){call.phase=="ended"}
        precondition(IOSRealtimeAudioDevice.stopped && IOSRealtimeAudioDevice.opens==1)
        print("Swift native controller handoff, audio, consent, revoke and shutdown passed")
    }
}
