import Foundation
import XCTest
@testable import LingxiCode

final class BotSpeechCoreTests: XCTestCase {
    private func wave(_ seconds: Int) -> Data {
        var out = Data()
        func u32(_ n: Int) { var v = UInt32(n).littleEndian; withUnsafeBytes(of: &v) { out.append(contentsOf: $0) } }
        let length = 16000 * seconds
        out.append(contentsOf: "RIFF".utf8); u32(36 + length)
        out.append(contentsOf: "WAVEfmt ".utf8); u32(16); u32(65537); u32(8000); u32(16000); u32(1048578)
        out.append(contentsOf: "data".utf8); u32(length)
        out.append(Data(repeating: 1, count: length))
        return out
    }

    func testBoundedWindowsAndPartialRetry() throws {
        let bytes = wave(51)
        let file = try XCTUnwrap(BotWave(bytes))
        XCTAssertEqual(file.count, 3)
        XCTAssertEqual((0..<file.count).map { file.decode($0).count }, [800000, 820800, 52800])
        XCTAssertNil(BotWave(bytes.dropLast()))
        XCTAssertNil(BotWave(wave(1801)))
        var rows = SpeechParts(count: 3)
        rows.finish(0, "出发去北京")
        rows.finish(1, nil)
        rows.finish(2, "train station home")
        XCTAssertNil(rows.joined())
        XCTAssertEqual(rows.next(1), 1)
        rows.finish(1, "去北京 train station")
        XCTAssertEqual(rows.joined(), "出发去北京\ntrain station\nhome")
        XCTAssertNil(rows.next(2))
        XCTAssertFalse(validCallText("  /approve"))
        XCTAssertFalse(validCallText(String(repeating: "字", count: 2731)))
    }

    func testMuteRejectsQueuedFramesAcrossUnmute() throws {
        let gate = IOSRealtimeAudioCallbackFence()
        let before = try XCTUnwrap(gate.enterGeneration())
        gate.setEnabled(false)
        XCTAssertFalse(gate.admits(before))
        XCTAssertNil(gate.enterGeneration())
        gate.setEnabled(true)
        XCTAssertFalse(gate.admits(before))
        gate.leave()
        let after = try XCTUnwrap(gate.enterGeneration())
        XCTAssertTrue(gate.admits(after))
        gate.close()
        XCTAssertFalse(gate.admits(after))
        gate.leave()
    }

    func testVADResetBargeAndTimeLimit() {
        var vad = CallDetector(), starts = 0
        func feed(_ n: Int, _ volume: UInt8) -> Data? {
            vad.accept(Data(repeating: volume, count: n * 640)) { starts += 1 }
        }
        XCTAssertNil(feed(3, 8))
        XCTAssertEqual(starts, 0)
        vad.reset()
        XCTAssertNil(feed(4, 8))
        XCTAssertEqual(starts, 1)
        XCTAssertEqual(feed(33, 0)?.count, 37 * 640)
        XCTAssertEqual(feed(1250, 8)?.count, 800000)
        XCTAssertEqual(starts, 2)
        XCTAssertNil(vad.finish())
    }
}
