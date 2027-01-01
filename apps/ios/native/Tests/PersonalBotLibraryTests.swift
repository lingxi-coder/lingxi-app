import XCTest
@testable import LingxiCode

final class PersonalBotLibraryTests: XCTestCase {
    let skill = BotPrivateSkill(name: "review", text: "---\ndescription: Check\n---\n正文")

    func testPrivateGrantRevocationAndReplacement() throws {
        var profile = PersonalBotProfile(skillNames: ["other", skill.command], privateSkills: [skill])
        try profile.changePrivateSkill(skill, to: skill)
        XCTAssertEqual(profile.skillNames, ["other", skill.command])
        XCTAssertThrowsError(try profile.changePrivateSkill(nil, to: skill))
        var updated = skill
        updated.text = "changed"
        try profile.changePrivateSkill(skill, to: updated)
        XCTAssertEqual(profile.skillNames, ["other"])
        XCTAssertThrowsError(try profile.changePrivateSkill(skill, to: nil))
        profile.skillNames = [skill.command]
        try profile.changePrivateSkill(updated, to: nil)
        XCTAssertEqual(profile.skillNames, [])
        profile.skillNames = [skill.command]
        XCTAssertNotNil(profile.validationError(name: "Bot"))
    }

    func testInvalidCatalogs() {
        for bad in ["../x", "a..b", "_a", "x ", String(repeating: "a", count: 65)] {
            XCTAssertFalse(BotPrivateSkill(name: bad, text: "text").valid)
        }
        for bad in ["\u{feff} \n", "\0", String(repeating: "文", count: 44000)] {
            XCTAssertFalse(BotPrivateSkill(name: "valid", text: bad).valid)
        }
        XCTAssertFalse(BotPrivateSkill.validCatalog([skill, .init(name: "REVIEW", text: "other")]))
        XCTAssertFalse(BotPrivateSkill.validCatalog((1...65).map { .init(name: "test\($0)", text: "body") }))
        let entries = (1...3).map { BotPrivateSkill(name: "test\($0)", text: String(repeating: "x", count: 131072)) }
        XCTAssertTrue(BotPrivateSkill.validCatalog(Array(entries.prefix(2))))
        XCTAssertFalse(BotPrivateSkill.validCatalog(entries))
    }

    func testImportLiteralDocumentAndRejectBadBytes() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let sample = "---\nname: 'review'\n---\n! literal"
        try Data(sample.utf8).write(to: url)
        XCTAssertEqual(try PersonalBotLibrary.document(url), BotPrivateSkill(name: "review", text: sample))
        for bytes in [Data([0xc0]), Data(repeating: 65, count: 131073)] {
            try bytes.write(to: url)
            XCTAssertThrowsError(try PersonalBotLibrary.document(url))
        }
    }

    func testMemoryNamesAndSize() {
        XCTAssertTrue(PersonalBotLibrary.validMemory("笔记 1.md", String(repeating: "a", count: 131072)))
        XCTAssertTrue(PersonalBotLibrary.validMemory("MEMORY.md", ""))
        for name in ["../file.md", "a..b.md", "a.txt", ".md", "a/b.md"] {
            XCTAssertFalse(PersonalBotLibrary.validMemory(name, "x"))
        }
        XCTAssertFalse(PersonalBotLibrary.validMemory("ok.md", String(repeating: "文", count: 44000)))
        XCTAssertFalse(PersonalBotLibrary.validMemory("ok.md", "\0"))
    }
}
