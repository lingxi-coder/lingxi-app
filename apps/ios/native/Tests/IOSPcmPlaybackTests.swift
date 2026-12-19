import Foundation
import XCTest
@testable import LingxiCode

@MainActor
final class IOSPcmPlaybackTests: XCTestCase {
    func testPcmWavePreservesActualRateAndPayload() throws {
        let pcm = Data([1, 0, 255, 127])
        let wave = try IOSPcmPlayback.wave(pcm: pcm, sampleRateHz: 24_000, maximumBytes: 4)
        XCTAssertEqual(String(decoding: wave.prefix(4), as: UTF8.self), "RIFF")
        XCTAssertEqual(wave.suffix(4), pcm)
        XCTAssertEqual(Array(wave[24 ..< 28]), [192, 93, 0, 0])
        XCTAssertEqual(wave.count, 48)
    }

    func testPcmWaveRejectsOddSamplesAndExcessivePayload() {
        XCTAssertThrowsError(try IOSPcmPlayback.wave(pcm: Data([0]), sampleRateHz: 24_000, maximumBytes: 10))
        XCTAssertThrowsError(try IOSPcmPlayback.wave(pcm: Data([0, 0]), sampleRateHz: 24_000, maximumBytes: 1))
        XCTAssertThrowsError(try IOSPcmPlayback.wave(pcm: Data([0, 0]), sampleRateHz: 0, maximumBytes: 10))
    }

    func testChatRecordingAcceptsOnlyCanonicalShortWaves() throws {
        let wave = try IOSPcmPlayback.wave(pcm: Data(count: 640000), sampleRateHz: 16000, maximumBytes: 640000)
        XCTAssertTrue(AudioPromptDraft.valid(wave))
        for offset in 0..<44 {
            var damaged = wave
            damaged[offset] ^= 1
            XCTAssertFalse(AudioPromptDraft.valid(damaged))
        }
        let long = try IOSPcmPlayback.wave(pcm: Data(count: 640002), sampleRateHz: 16000, maximumBytes: 640002)
        XCTAssertFalse(AudioPromptDraft.valid(long))
        XCTAssertFalse(AudioPromptDraft.valid(Data()))
    }

    func testVoiceReplyInputIsBoundedAndUsesNegotiatedRate() throws {
        let wave = try IOSPcmPlayback.wave(pcm: Data([0, 0, 3, 0]), sampleRateHz: 16000, maximumBytes: 4)
        XCTAssertEqual(try NativeVoiceTarget.input(wave, rate: 16000), Data([0, 0, 3, 0]))
        XCTAssertEqual(try NativeVoiceTarget.input(wave, rate: 24000), Data([0, 0, 2, 0, 3, 0]))
        XCTAssertThrowsError(try NativeVoiceTarget.input(wave, rate: 48000))
    }

    func testChatRecordingRequiresKnownInputModel() {
        for model in ["p/glm-4-voice", "qwen3.5-omni-flash", "qwen3.5-omni-plus", "gpt-audio", "gemini-2.5-flash"] {
            XCTAssertTrue(AudioPromptDraft.supports(model))
        }
        for model in ["glm-4", "qwen3-asr", "gpt-realtime", "deepseek-chat", "kimi-k2", ""] {
            XCTAssertFalse(AudioPromptDraft.supports(model))
        }
    }
}
