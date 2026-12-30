import XCTest
@testable import LingxiCode

final class PromptSuggestionDraftSourceTests: XCTestCase {
    func testDictationInsertsAtCaretOrReplacesSelectionAndAdvancesByUTF16() {
        let draft = "A😃B"
        let insertion = PromptSuggestionDraftSource.DictationTarget(
            draft: draft, revision: 3, selection: NSRange(location: 3, length: 0))
        let inserted = insertion.inserting("声音", into: draft, revision: 3, sourceCodeUnits: nil)
        XCTAssertEqual(inserted.text, "A😃声音B")
        XCTAssertEqual(inserted.caret, 5)
        XCTAssertNil(inserted.sourceCodeUnits)

        let replacement = PromptSuggestionDraftSource.DictationTarget(
            draft: draft, revision: 3, selection: NSRange(location: 1, length: 2))
        let replaced = replacement.inserting("🌊", into: draft, revision: 3, sourceCodeUnits: nil)
        XCTAssertEqual(replaced.text, "A🌊B")
        XCTAssertEqual(replaced.caret, 3)
    }

    func testDictationDoesNotOverwriteEditsOrReuseInvalidUTF16Ranges() {
        let target = PromptSuggestionDraftSource.DictationTarget(
            draft: "é", revision: 2, selection: NSRange(location: 0, length: 1))
        for (text, revision) in [("another draft", 3), ("é", 4), ("e\u{301}", 2)] {
            let result = target.inserting("words", into: text, revision: UInt64(revision), sourceCodeUnits: nil)
            XCTAssertEqual(Array(result.text.utf16), Array("\(text) words".utf16))
            XCTAssertEqual(result.caret, result.text.utf16.count)
        }
        for range in [nil, NSRange(location: 1, length: 0), NSRange(location: NSNotFound, length: 1)] {
            let invalid = PromptSuggestionDraftSource.DictationTarget(draft: "😃", revision: 1, selection: range)
            XCTAssertEqual(invalid.inserting("words", into: "😃", revision: 1, sourceCodeUnits: nil).text, "😃 words")
        }
    }

    func testDictationPreservesUntouchedSuggestionSourceUnits() {
        let original: [UInt16] = [0xD800, 0x61, 0x62]
        let display = String(decoding: original, as: UTF16.self)
        let target = PromptSuggestionDraftSource.DictationTarget(
            draft: display, revision: 1, selection: NSRange(location: 1, length: 1))
        let result = target.inserting("x", into: display, revision: 1, sourceCodeUnits: original)
        XCTAssertEqual(result.text, "\u{FFFD}xb")
        XCTAssertEqual(result.sourceCodeUnits, [0xD800, 0x78, 0x62])
        XCTAssertNil(target.inserting("x", into: display, revision: 1, sourceCodeUnits: [0x61]).sourceCodeUnits)
    }

    func testVoiceTranscriptAppendsToRawDraftWhileItsComposerIsDetached() {
        let original: [UInt16] = [0x61, 0xD800, 0x62]
        let result = PromptSuggestionDraftSource.appendingTranscript(
            "spoken 😃", to: String(decoding: original, as: UTF16.self), sourceCodeUnits: original)
        XCTAssertEqual(result.text, "a\u{FFFD}b spoken 😃")
        XCTAssertEqual(result.sourceCodeUnits, original + [0x20] + Array("spoken 😃".utf16))
    }

    func testVoiceTranscriptDoesNotReuseStaleSourceUnits() {
        let stale = Array("é".utf16)
        let result = PromptSuggestionDraftSource.appendingTranscript(
            "spoken", to: "e\u{301}", sourceCodeUnits: stale)
        XCTAssertEqual(Array(result.text.utf16), Array("e\u{301} spoken".utf16))
        XCTAssertNil(result.sourceCodeUnits)

        let blank = PromptSuggestionDraftSource.appendingTranscript(
            "spoken", to: " \n", sourceCodeUnits: Array(" \n".utf16))
        XCTAssertEqual(blank.text, "spoken")
        XCTAssertNil(blank.sourceCodeUnits)
    }

    func testAppendingAfterDisplayedIsolatedSurrogatePreservesItsSourceUnit() throws {
        let source = [UInt16(0xD800), 0x61]
        let displayed = PromptSuggestionDraftSource.displayCodeUnits(for: source)
        let edited = displayed + [UInt16(0x78)]

        XCTAssertEqual(displayed, [0xFFFD, 0x61])
        let updated = try XCTUnwrap(
            PromptSuggestionDraftSource.applyingEdit(
                sourceCodeUnits: source,
                previousDisplayCodeUnits: displayed,
                newDisplayCodeUnits: edited
            )
        )
        XCTAssertEqual(updated, [UInt16(0xD800), 0x61, 0x78])
    }

    func testEditingDisplayedReplacementReplacesOnlyItsSourceUnit() throws {
        let suffix = Array("😃 tail".utf16)
        let source = [UInt16(0xD800)] + suffix
        let displayed = PromptSuggestionDraftSource.displayCodeUnits(for: source)
        let edited = [UInt16(0x78)] + Array("😃 tail".utf16)

        let updated = try XCTUnwrap(
            PromptSuggestionDraftSource.applyingEdit(
                sourceCodeUnits: source,
                previousDisplayCodeUnits: displayed,
                newDisplayCodeUnits: edited
            )
        )
        XCTAssertEqual(updated, [UInt16(0x78)] + suffix)
    }

    func testDeletingDisplayedReplacementRemovesItsSourceUnit() throws {
        let suffix = Array("tail".utf16)
        let source = [UInt16(0xD800)] + suffix
        let displayed = PromptSuggestionDraftSource.displayCodeUnits(for: source)

        let updated = try XCTUnwrap(
            PromptSuggestionDraftSource.applyingEdit(
                sourceCodeUnits: source,
                previousDisplayCodeUnits: displayed,
                newDisplayCodeUnits: suffix
            )
        )
        XCTAssertEqual(updated, suffix)
    }

    func testCanonicalEquivalentEditUpdatesUtf16SourceUnits() throws {
        let composed = Array("é".utf16)
        let decomposed = Array("e\u{301}".utf16)
        let source = [UInt16(0xD800)] + composed
        let previousDisplay = PromptSuggestionDraftSource.displayCodeUnits(for: source)
        let newDisplay = [UInt16(0xFFFD)] + decomposed

        let updated = try XCTUnwrap(
            PromptSuggestionDraftSource.applyingEdit(
                sourceCodeUnits: source,
                previousDisplayCodeUnits: previousDisplay,
                newDisplayCodeUnits: newDisplay
            )
        )
        XCTAssertEqual(updated, [UInt16(0xD800)] + decomposed)
    }

    func testUtf16EditDoesNotCollapseCanonicalEquivalentStringChanges() throws {
        let source = Array("é".utf16)
        let previousDisplay = source
        let decomposed = Array("e\u{301}".utf16)
        XCTAssertEqual(
            String(decoding: source, as: UTF16.self),
            String(decoding: decomposed, as: UTF16.self)
        )

        let updated = try XCTUnwrap(
            PromptSuggestionDraftSource.applyingEdit(
                sourceCodeUnits: source,
                previousDisplayCodeUnits: previousDisplay,
                newDisplayCodeUnits: decomposed
            )
        )
        XCTAssertEqual(updated, decomposed)
        XCTAssertNotEqual(previousDisplay, updated)
    }

    func testWhitespaceTrimPreservesRawSuffixUnits() throws {
        let source: [UInt16] = [0x20, 0x2F, 0x68, 0x65, 0x6C, 0x70, 0x20, 0xD800, 0x20]
        let display = String(decoding: source, as: UTF16.self)

        let trimmed = try XCTUnwrap(
            PromptSuggestionDraftSource.trimmingWhitespace(
                sourceCodeUnits: source,
                displayText: display
            )
        )
        XCTAssertEqual(trimmed, [0x2F, 0x68, 0x65, 0x6C, 0x70, 0x20, 0xD800])
    }
}
