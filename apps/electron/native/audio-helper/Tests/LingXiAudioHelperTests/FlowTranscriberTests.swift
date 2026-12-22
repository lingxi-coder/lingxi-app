import AVFoundation
import Foundation
import Testing
@testable import LingXiAudioHelper

@Suite struct FlowTranscriberTests {
    @Test func initialTimeoutGivesLateSpeechAndDecoderBacklogBoundedGrace() {
        #expect(!flowInitialSilenceExpired(elapsed: 14, sinceSpeech: 14, decoderBehind: false))
        #expect(flowInitialSilenceExpired(elapsed: 15, sinceSpeech: 15, decoderBehind: false))
        #expect(!flowInitialSilenceExpired(elapsed: 15, sinceSpeech: 0.1, decoderBehind: false))
        #expect(!flowInitialSilenceExpired(elapsed: 15, sinceSpeech: 15, decoderBehind: true))
        #expect(flowInitialSilenceExpired(elapsed: 17, sinceSpeech: 0.1, decoderBehind: true))
    }

    // Use only the two public test clips packaged with the selected Zipformer.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["LINGXI_TEST_ZIPFORMER"] != nil))
    func endpointsKeepListeningAcrossPhrasesAndFlushTheTail() async throws {
        let path = try #require(ProcessInfo.processInfo.environment["LINGXI_TEST_ZIPFORMER"])
        let model = URL(fileURLWithPath: path)
        func clip(_ name: String) throws -> [Float] {
            let audio = try AVAudioFile(forReading: model.appending(path: "test_wavs/\(name).wav"))
            let buffer = try #require(AVAudioPCMBuffer(pcmFormat: audio.processingFormat, frameCapacity: AVAudioFrameCount(audio.length)))
            try audio.read(into: buffer)
            #expect(buffer.format.sampleRate == 16_000)
            return Array(UnsafeBufferPointer(start: try #require(buffer.floatChannelData?.pointee), count: Int(buffer.frameLength)))
        }
        let decoder = FlowTranscriber(directory: model)
        var updates: [FlowTranscriber.Update] = []
        let first = try clip("0")
        let second = try clip("1")
        let silence = [Float](repeating: 0, count: 32_000)
        for block in [silence, first, silence, first, silence, second] {
            for start in stride(from: 0, to: block.count, by: 320) {
                updates += await decoder.accept(Array(block[start..<min(start + 320, block.count)]))
            }
        }
        let finals = updates.filter(\.isFinal)
        #expect(finals.count >= 2)
        #expect(finals.map(\.sequence) == Array(finals.indices))
        #expect(updates.first?.isFinal == false)
        let result = await decoder.finish()
        let lines = result.components(separatedBy: "\n")
        #expect(lines.count == 3)
        #expect(Array(lines.prefix(finals.count)) == finals.map(\.text))
        #expect(lines.last != lines.first)
        #expect(await decoder.finish() == result)
        #expect(await decoder.accept(first).isEmpty)
    }
}
