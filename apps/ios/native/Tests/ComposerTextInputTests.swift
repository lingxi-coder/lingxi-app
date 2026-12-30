import SwiftUI
import UIKit
import XCTest

@testable import LingxiCode

@MainActor
final class ComposerTextInputTests: XCTestCase {
    private func input(text: String, width: CGFloat = 220, lines: CGFloat = 5) -> ComposerInputView {
        let view = ComposerInputView()
        let font = UIFont.systemFont(ofSize: 15.5)
        view.textView.font = font
        view.hintLabel.font = font
        view.frame = CGRect(x: 0, y: 0, width: width, height: ceil(font.lineHeight * lines))
        view.textView.text = text
        view.setNeedsLayout()
        view.layoutIfNeeded()
        return view
    }

    func testEscapeDismissesCommandSurfaceWithoutEditingOrTakingFocus() {
        let view = input(text: "Draft remains editable")
        XCTAssertFalse(view.textView.keyCommands?.contains { $0.input == UIKeyCommand.inputEscape } ?? false)
        var dismissed = false
        view.textView.dismissCommandSurface = { dismissed = true }
        let command = view.textView.keyCommands?.first { $0.input == UIKeyCommand.inputEscape }
        XCTAssertNotNil(command)
        if let command { view.textView.perform(command.action, with: command) }
        XCTAssertTrue(dismissed)
        XCTAssertEqual(view.textView.text, "Draft remains editable")
    }

    func testCommandMenuOwnsArrowTabAndReturnWithoutEditingHistory() throws {
        let editor = input(text: "/he").textView
        editor.selectedRange = NSRange(location: 3, length: 0)
        editor.configureHistory(sessionKey: "a", messages: ["earlier message"])
        var directions: [Int] = []
        var completions = 0
        editor.navigateSlash = { directions.append($0) }
        editor.completeSlash = { completions += 1 }
        for key in [UIKeyCommand.inputDownArrow, UIKeyCommand.inputUpArrow, "\t", "\r"] {
            let command = try XCTUnwrap(editor.keyCommands?.first {
                $0.input == key && $0.modifierFlags.isEmpty && $0.wantsPriorityOverSystemBehavior
            })
            editor.perform(command.action, with: command)
        }
        XCTAssertEqual(directions, [1, -1])
        XCTAssertEqual(completions, 2)
        XCTAssertEqual(editor.text, "/he")
    }

    func testArgumentGhostUsesEndCaretAndTruncatesWithoutChangingDraft() {
        let draft = "/code-review "
        let hint = "[low|medium|high|xhigh|max|ultra] [--fix] [--comment] [<pr#>|<branch>|<path>]"
        let view = input(text: draft, lines: 1)
        view.hintLabel.text = hint
        view.textView.selectedRange = NSRange(location: (draft as NSString).length, length: 0)
        view.layoutHint()

        let caret = view.convert(view.textView.caretRect(for: view.textView.endOfDocument), from: view.textView)
        let blank = (" " as NSString).size(withAttributes: [.font: view.hintLabel.font as Any]).width
        XCTAssertEqual(view.textView.text, draft)
        XCTAssertEqual(view.hintLabel.text, hint)
        XCTAssertEqual(view.hintLabel.frame.minX, caret.minX + blank, accuracy: 0.5)
        view.textView.selectedRange = NSRange(location: 1, length: 0)
        view.layoutHint()
        XCTAssertEqual(view.hintLabel.frame.minX, caret.minX, accuracy: 0.5)
        XCTAssertEqual(view.hintLabel.frame.minY, caret.minY, accuracy: 0.5)
        XCTAssertEqual(view.hintLabel.frame.maxX, view.bounds.maxX, accuracy: 0.5)
        XCTAssertEqual(view.hintLabel.numberOfLines, 1)
        XCTAssertEqual(view.hintLabel.lineBreakMode, .byTruncatingTail)
        XCTAssertFalse(view.hintLabel.isHidden)
        XCTAssertEqual(view.textView.accessibilityIdentifier, "composer.input")
        XCTAssertEqual(view.hintLabel.accessibilityIdentifier, "composer.slash-argument-hint")
    }

    func testArgumentGhostFollowsWrappedAndScrolledEditor() {
        let draft = "/deploy \"" + String(repeating: "quoted argument ", count: 35) + "\" "
        let view = input(text: draft)
        view.hintLabel.text = "[region] [tag]"
        view.layoutHint()
        XCTAssertGreaterThan(view.textView.contentSize.height, view.bounds.height)
        XCTAssertTrue(view.hintLabel.isHidden, "The end-of-draft ghost must be clipped while its line is offscreen")

        let bottomOffset = max(0, view.textView.contentSize.height - view.textView.bounds.height)
        view.textView.setContentOffset(CGPoint(x: 0, y: bottomOffset), animated: false)
        view.layoutHint()
        let caret = view.convert(view.textView.caretRect(for: view.textView.endOfDocument), from: view.textView)
        XCTAssertEqual(view.hintLabel.frame.minY, caret.minY, accuracy: 0.5)
        XCTAssertFalse(view.hintLabel.isHidden)
        XCTAssertLessThan(view.hintLabel.frame.minY, view.bounds.maxY)
        XCTAssertEqual(view.textView.text, draft)
    }

    func testHardwareHistoryRecallProtectsDraftAndMultilineSelection() {
        let view = ComposerEditingTextView()
        view.configureHistory(sessionKey: "one", messages: ["oldest", "one\ntwo", "latest"])
        view.text = "draft"
        view.selectedRange = NSRange(location: 0, length: 0)
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "draft")
        view.text = ""
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "latest")
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "one\ntwo")
        view.selectedRange = NSRange(location: 2, length: 0)
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "one\ntwo")
        view.selectedRange = NSRange(location: 0, length: 3)
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "one\ntwo")
        view.selectedRange = NSRange(location: 0, length: 0)
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "oldest")
        view.recallHistory(older: false)
        view.recallHistory(older: false)
        XCTAssertEqual(view.text, "latest")
        view.recallHistory(older: false)
        XCTAssertEqual(view.text, "")
        view.recallHistory(older: true)
        view.text += " edited"
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "latest edited")
        view.configureHistory(sessionKey: "two", messages: ["another session"])
        view.recallHistory(older: false)
        XCTAssertEqual(view.text, "latest edited")
    }

    func testMarkedTextDoesNotRecallHistory() {
        let view = ComposerEditingTextView()
        view.configureHistory(sessionKey: "one", messages: ["old"])
        view.setMarkedText("输入", selectedRange: NSRange(location: 2, length: 0))
        view.recallHistory(older: true)
        XCTAssertEqual(view.text, "输入")
    }

    func testSuggestionHardwareKeysAppearOnlyWhenSuggestionCanBeAccepted() {
        let view = ComposerEditingTextView()
        let before = view.keyCommands?.filter { $0.input == "\t" || $0.input == UIKeyCommand.inputRightArrow }.count ?? 0
        view.acceptSuggestion = {}
        let after = view.keyCommands?.filter { $0.input == "\t" || $0.input == UIKeyCommand.inputRightArrow }.count ?? 0
        XCTAssertEqual(after, before + 2)
    }

    func testReturnSubmitsRawDraftAndPreservesMarkedTextComposition() {
        var draft = "/review "
        var submitted: [String] = []
        let editor = ComposerTextInput(
            text: Binding(get: { draft }, set: { draft = $0 }),
            isFocused: .constant(false), placeholder: "", textColor: .primary, hintColor: .secondary,
            argumentHint: { _, _ in "[instructions]" }, onSubmit: { submitted.append(draft) },
            onAcceptSuggestion: nil
        )
        let coordinator = editor.makeCoordinator()
        let view = input(text: draft)
        coordinator.view = view
        view.textView.delegate = coordinator

        XCTAssertFalse(coordinator.textView(view.textView, shouldChangeTextIn: view.textView.selectedRange, replacementText: "\n"))
        XCTAssertEqual(submitted, ["/review "])
        view.textView.setMarkedText("正在输入", selectedRange: NSRange(location: 4, length: 0))
        XCTAssertNotNil(view.textView.markedTextRange)
        XCTAssertTrue(coordinator.textView(view.textView, shouldChangeTextIn: view.textView.selectedRange, replacementText: "\n"))
        XCTAssertEqual(submitted.count, 1)
    }

    func testShiftReturnInsertsNewlineWithoutSubmitting() throws {
        var draft = "first line"
        var submissions = 0
        let editor = ComposerTextInput(
            text: Binding(get: { draft }, set: { draft = $0 }),
            isFocused: .constant(false), placeholder: "", textColor: .primary, hintColor: .secondary,
            argumentHint: { _, _ in nil }, onSubmit: { submissions += 1 }, onAcceptSuggestion: nil
        )
        let coordinator = editor.makeCoordinator()
        let view = input(text: draft)
        coordinator.view = view
        view.textView.delegate = coordinator
        view.textView.selectedRange = NSRange(location: draft.utf16.count, length: 0)
        let command = try XCTUnwrap(view.textView.keyCommands?.first {
            $0.input == "\r" && $0.modifierFlags == .shift
        })
        _ = view.textView.perform(command.action)
        XCTAssertEqual(view.textView.text, "first line\n")
        XCTAssertEqual(draft, "first line\n")
        XCTAssertEqual(submissions, 0)
    }

    func testAppearanceRefreshPreservesMarkedText() throws {
        let view = input(text: "/review ")
        let font = try XCTUnwrap(view.textView.font)
        view.updateAppearance(font: font, textColor: .label, hintColor: .secondaryLabel, stylesText: false)
        view.textView.selectedRange = NSRange(location: view.textView.text.utf16.count, length: 0)
        view.textView.setMarkedText("正在输入", selectedRange: NSRange(location: 4, length: 0))
        let before = try XCTUnwrap(view.textView.markedTextRange)
        let markedText = view.textView.text(in: before)

        view.updateAppearance(font: font, textColor: .label, hintColor: .tertiaryLabel, stylesText: false)
        let after = try XCTUnwrap(view.textView.markedTextRange)
        XCTAssertEqual(view.textView.text(in: after), markedText)
        XCTAssertEqual(view.textView.text, "/review 正在输入")
    }
    func testFocusChangesWaitForLayoutAndUseLatestRequestWithoutChangingDraft() async throws {
        var focused = true
        var draft = "Keep this external-link draft"
        let editor = ComposerTextInput(
            text: Binding(get: { draft }, set: { draft = $0 }),
            isFocused: Binding(get: { focused }, set: { focused = $0 }),
            placeholder: "", textColor: .primary, hintColor: .secondary,
            argumentHint: { _, _ in nil }, onSubmit: {}, onAcceptSuggestion: nil
        )
        let coordinator = editor.makeCoordinator()
        let view = input(text: draft)
        coordinator.view = view
        view.textView.delegate = coordinator
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        window.rootViewController?.view.addSubview(view)
        window.makeKeyAndVisible()
        defer { window.isHidden = true; previousWindow?.makeKey() }

        coordinator.synchronizeFocus()
        XCTAssertFalse(view.textView.isFirstResponder, "Focus must not change within updateUIView's layout transaction")
        focused = false
        coordinator.synchronizeFocus()
        await drainMainQueue()
        XCTAssertFalse(view.textView.isFirstResponder, "A newer focus request must win over a queued one")

        focused = true
        coordinator.synchronizeFocus()
        XCTAssertFalse(view.textView.isFirstResponder)
        await drainMainQueue()
        XCTAssertTrue(view.textView.isFirstResponder)
        focused = false
        coordinator.synchronizeFocus()
        XCTAssertTrue(view.textView.isFirstResponder)
        await drainMainQueue()
        XCTAssertFalse(view.textView.isFirstResponder)
        focused = true
        coordinator.synchronizeFocus()
        view.removeFromSuperview()
        await drainMainQueue()
        XCTAssertFalse(view.textView.isFirstResponder, "Detached editors must not receive pending focus")
        window.rootViewController?.view.addSubview(view)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        await drainMainQueue()
        XCTAssertTrue(view.textView.isFirstResponder, "Activation must retry the latest focus request")
        XCTAssertEqual(view.textView.text, draft)
        XCTAssertEqual(draft, "Keep this external-link draft")
    }

    private func drainMainQueue() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            DispatchQueue.main.async { continuation.resume() }
        }
    }

}

extension ComposerTextInputTests {
    func testDraftDisplayUsesCodeUnitIdentity() {
        let texts = ["", "A", "e\u{301}", "é", "👩🏽‍💻", String(decoding: [0xd800], as: UTF16.self), "voice append"]
        for lhs in texts {
            for rhs in texts {
                XCTAssertEqual(DraftDisplayText(text: lhs) == DraftDisplayText(text: rhs), Array(lhs.utf16) == Array(rhs.utf16))
            }
        }
        #if canImport(harness_runtimeFFI)
        let owner = RemoteDraftOwner()
        owner.draft.text = "é"
        let initial = owner.draftRevision
        owner.draft.text = "é"
        XCTAssertEqual(owner.draftRevision, initial)
        owner.draft.text = "e\u{301}"
        owner.draft.text = "é"
        owner.draft.sourceCodeUnits = [0xd800]
        XCTAssertEqual(owner.draftRevision, initial + 3)
        #endif
    }
}
