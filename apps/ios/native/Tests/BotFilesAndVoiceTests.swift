import Foundation
import XCTest
@testable import LingxiCode

final class BotFilesAndVoiceTests: XCTestCase {
    func testPublishedTextAcceptsOnlyBoundedUTF8RegularFiles() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let exact = String(repeating: "好", count: 5461) + "!"
        try Data(exact.utf8).write(to: file)
        XCTAssertEqual(try BotFiles.teamText(file), exact)
        for invalid in [Data([0xff]), Data([65, 0]), Data("   ".utf8), Data((exact + "a").utf8)] {
            try invalid.write(to: file)
            XCTAssertThrowsError(try BotFiles.teamText(file))
        }
    }

    func testReviewedSelectionRejectsIncompleteAmbiguousAndOversizedLists() throws {
        func file(_ path: String) -> BotPayloadFile { BotPayloadFile(path: path, bytes: Data([0, 255, 3])) }
        let main = file("SKILL.md"), asset = file("assets/嵌套/ref.png")
        XCTAssertEqual(try BotFiles.checked([main, asset], skill: true).count, 2)
        XCTAssertThrowsError(try BotFiles.checked([asset], skill: true))
        for bad in ["../out", "/abs", "x\\y", "a//b", "a/./b", "skill.md", "bad:stream"] {
            XCTAssertThrowsError(try BotFiles.checked([main, file(bad)], skill: true), bad)
        }
        XCTAssertThrowsError(try BotFiles.checked((0...16).map { file("file\($0)") }, skill: false))
    }

    func testFolderSelectionPreservesBinaryTreeAndWorkspaceSelectionIsExplicit() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let assets = root.appendingPathComponent("assets/refs")
        try FileManager.default.createDirectory(at: assets, withIntermediateDirectories: true)
        try Data("review".utf8).write(to: root.appendingPathComponent("SKILL.md"))
        try Data([0, 254, 3]).write(to: assets.appendingPathComponent("chart.bin"))
        try Data("secret".utf8).write(to: root.appendingPathComponent(".hidden"))
        let skill = try BotFiles.folder(root)
        XCTAssertEqual(skill.first { $0.path == "assets/refs/chart.bin" }?.bytes, Data([0, 254, 3]))
        let grant = try BotFiles.folder(root, skill: false)
        XCTAssertEqual(grant.count, 2)
        XCTAssertFalse(grant.contains { $0.path == ".hidden" })
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("link"), withDestinationURL: assets)
        XCTAssertThrowsError(try BotFiles.folder(root))
        XCTAssertThrowsError(try BotFiles.folder(root, skill: false))
    }

    func testVoiceRouteIsPrivateAndClearsIncompatibleSelections() {
        let configuration = AudioConfigurationV4(recognition: .init(source: .automatic),
            speech: .init(source: .system, voice: .init(source: .system, id: "old")), rate: 1.25)
        let global = AudioConfigurationSnapshot(configuration: configuration, revision: 9)
        XCTAssertEqual(BotVoice().resolved(global), global)
        let offline = BotVoice(reply: "voice", source: "offline", model: "kitten", voice: "1", rate: 0.8)
        let resolved = offline.resolved(global)
        XCTAssertEqual(resolved.revision, 9)
        XCTAssertTrue(resolved.configuration.autoPlayReplies)
        XCTAssertEqual(resolved.configuration.speech.offlineModelId, "kitten")
        XCTAssertEqual(resolved.configuration.rate, 0.8)
        XCTAssertFalse(global.configuration.autoPlayReplies)
        XCTAssertEqual(global.configuration.speech.voice?.id, "old")
        let cloud = BotVoice(reply: "text", source: "provider", model: "tts", voice: "A", profile: "profile")
        let next = cloud.resolved(resolved).configuration
        XCTAssertEqual(next.speech.cloud.profileId, "profile")
        XCTAssertFalse(next.autoPlayReplies)
        XCTAssertNil(next.speech.offlineModelId)
        XCTAssertEqual(next.rate, 1)
        XCTAssertFalse(BotVoice(source: "provider", profile: "profile", rate: 1.5).valid)
        XCTAssertFalse(BotVoice(source: "provider", profile: "https://example.org").valid)
        XCTAssertFalse(BotVoice(source: "offline", voice: "2").valid)
        XCTAssertFalse(BotVoice(rate: .nan).valid)
    }
}
