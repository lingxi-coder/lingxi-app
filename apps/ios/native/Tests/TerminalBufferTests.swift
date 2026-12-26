import XCTest
@testable import LingxiCode

@MainActor
final class TerminalBufferTests: XCTestCase {
    func testScrollbackWrapsAndRetainsLogicalIndicesAndSnapshots() {
        var buffer = TerminalScreenBuffer(maxScrollback: 3)
        var parser = TerminalANSIParser()
        for i in 0..<10_000 { parser.consume(text: "\(i)\n", buffer: &buffer) }
        let snapshot = buffer
        XCTAssertEqual(buffer.lines.map(\.id), [9998, 9999, 10000])
        XCTAssertEqual(buffer.lines.map(\.text), ["9998", "9999", ""])
        XCTAssertEqual(buffer.cursorRow, 2)
        buffer.setCursor(row: 1, column: 0)
        buffer.clearScreen(mode: 1)
        XCTAssertEqual(buffer.plainText, "\n\n")
        XCTAssertEqual(snapshot.plainText, "9998\n9999\n")
        buffer.setCursor(row: 6)
        XCTAssertEqual(buffer.lines.map(\.id), [10002, 10003, 10004])
        buffer.clearScreen(mode: 2)
        XCTAssertEqual(buffer.lines.map(\.id), [0])
        var one = TerminalScreenBuffer(maxScrollback: 0)
        parser.consume(text: "A\nB\nC", buffer: &one)
        XCTAssertEqual(one.plainText, "C")
        XCTAssertEqual(one.cursorRow, 0)
    }

    func testLongLineKeepsStylesAndSnapshotAcrossTabAndOverwrite() {
        var buffer = TerminalScreenBuffer()
        var parser = TerminalANSIParser()
        let text = String(repeating: "x", count: 65_536)
        parser.consume(text: "\u{1B}[31m" + text, buffer: &buffer)
        let snapshot = buffer
        parser.consume(text: "\r\u{1B}[0mA\tB", buffer: &buffer)

        XCTAssertEqual(snapshot.plainText, text)
        XCTAssertEqual(buffer.lines[0].id, snapshot.lines[0].id)
        XCTAssertEqual(buffer.lines[0].cells.count, text.count)
        XCTAssertEqual(buffer.plainText.prefix(6), "A   Bx")
        XCTAssertEqual(buffer.cursorColumn, 5)
        XCTAssertEqual(buffer.lines[0].cells[3].style, TerminalTextStyle())
        XCTAssertEqual(buffer.lines[0].cells[5].style.foreground, .named(.red))
    }

    func testClearLineAndStyledGapKeepCursorAndLineIdentity() {
        var buffer = TerminalScreenBuffer()
        var parser = TerminalANSIParser()
        parser.consume(text: "\u{1B}[32mabcde\u{1B}[3G\u{1B}[1K", buffer: &buffer)
        XCTAssertEqual(buffer.plainText, "  cde")
        XCTAssertEqual(buffer.lines[0].cells[1].style, TerminalTextStyle())
        parser.consume(text: "\u{1B}[K", buffer: &buffer)
        XCTAssertEqual(buffer.plainText, "  ")
        parser.consume(text: "\u{1B}[2KZ", buffer: &buffer)
        XCTAssertEqual(buffer.plainText, "  Z")
        XCTAssertTrue(buffer.lines[0].cells.allSatisfy { $0.style.foreground == .named(.green) })
        XCTAssertEqual(buffer.cursorColumn, 3)
        XCTAssertEqual(buffer.lines[0].id, 0)
    }

    func testBufferTrimsScrollback() {
        var buffer = TerminalScreenBuffer(maxScrollback: 3)
        let style = TerminalTextStyle()

        for value in ["1", "2", "3", "4"] {
            buffer.put(Character(value), style: style)
            buffer.newline()
        }

        XCTAssertEqual(buffer.lines.count, 3)
        XCTAssertEqual(buffer.lines.map(\.text), ["3", "4", ""])
    }

    func testBufferSupportsBackspaceAndOverwrite() {
        var buffer = TerminalScreenBuffer(maxScrollback: 8)
        let style = TerminalTextStyle()

        buffer.put("a", style: style)
        buffer.put("b", style: style)
        buffer.backspace()
        buffer.put("c", style: style)

        XCTAssertEqual(buffer.lines[0].text, "ac")
    }

    func testHistoryNavigationReturnsPreviousAndNextCommand() {
        let descriptor = TerminalRuntimeDescriptor(
            config: nil,
            workspace: TerminalWorkspaceDescriptor(hostPath: nil, guestPath: "/home/lingxi/lingxi/demo", displayName: "Demo")
        )
        let model = TerminalSessionModel(descriptor: descriptor, client: FakeTerminalRuntimeClient())
        model.history = ["ls", "pwd", "git status"]

        model.previousHistory()
        XCTAssertEqual(model.inputText, "git status")
        model.previousHistory()
        XCTAssertEqual(model.inputText, "pwd")
        model.nextHistory()
        XCTAssertEqual(model.inputText, "git status")
        model.nextHistory()
        XCTAssertEqual(model.inputText, "")
    }
}
