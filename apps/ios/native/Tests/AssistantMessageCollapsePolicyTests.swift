import SwiftUI
import UIKit
import XCTest
@testable import LingxiCode

final class AssistantMessageCollapsePolicyTests: XCTestCase {
    @MainActor
    func testCollapsedLocalAppCodeRequirementFitsTheWholeLocalizedMessage() {
        let raw = "local_app_development_requires_code: Local App development requires a Code session."
        func trace(_ tool: String) -> ConversationToolTrace {
            let display = ConversationToolResultDisplay(headline: "Failed", headlineKind: .failed,
                headlineArgs: [], diff: nil, body: raw, bodyLines: 1, bodyTruncated: false, collapsed: true)
            return ConversationToolTrace(id: tool, tool: tool, status: .failed,
                                         inputSummary: nil, elapsedMs: nil, display: display)
        }
        let constrained = CGSize(width: 120, height: 1_000)
        let localized = UIHostingController(rootView: ToolCallView(trace: trace("LocalApp"), compact: true))
        let ordinary = UIHostingController(rootView: ToolCallView(trace: trace("Read"), compact: true))
        let localizedSize = localized.sizeThatFits(in: constrained)
        let ordinarySize = ordinary.sizeThatFits(in: constrained)
        XCTAssertGreaterThan(localizedSize.height, ordinarySize.height,
                             "The collapsed switch-to-Code instruction must wrap rather than be truncated")
    }

    func testFailedLocalAppRequiresCodeIsLocalizedFromHeadlineOrRestoredBody() {
        let raw = "local_app_development_requires_code: Local App development requires a Code session. Switch to Code to continue."
        for headline in [raw, "Failed"] {
            let display = ConversationToolResultDisplay(headline: headline, headlineKind: .failed,
                headlineArgs: [], diff: nil, body: raw, bodyLines: 1, bodyTruncated: false, collapsed: true)
            var trace = ConversationToolTrace(id: "local", tool: "LocalApp", status: .failed,
                                              inputSummary: nil, elapsedMs: nil, display: display)
            let localized = String(localized: "local_app_development_requires_code")
            XCTAssertEqual(ToolDisplayText.headline(display, trace: trace), localized)
            XCTAssertEqual(ToolDisplayText.body(display, trace: trace), localized)
            XCTAssertEqual(trace.display?.body, raw, "Rendering must not rewrite transcript diagnostics")
            trace.tool = "OtherTool"
            XCTAssertEqual(ToolDisplayText.headline(display, trace: trace), headline)
            XCTAssertEqual(ToolDisplayText.body(display, trace: trace), raw)
            trace.tool = "LocalApp"
            trace.status = .completed
            XCTAssertEqual(ToolDisplayText.headline(display, trace: trace), headline)
            XCTAssertEqual(ToolDisplayText.body(display, trace: trace), raw)
        }
        let blockedPath = "path blocked: /tmp/not_local_app_development_requires_code/file"
        let display = ConversationToolResultDisplay(headline: blockedPath, headlineKind: .failed,
            headlineArgs: [], diff: nil, body: blockedPath, bodyLines: 1, bodyTruncated: false, collapsed: false)
        let trace = ConversationToolTrace(id: "blocked", tool: "LocalApp", status: .failed,
                                          inputSummary: nil, elapsedMs: nil, display: display)
        XCTAssertEqual(ToolDisplayText.headline(display, trace: trace), blockedPath)
        XCTAssertEqual(ToolDisplayText.body(display, trace: trace), blockedPath)
    }

    func testLLMActivityStateDistinguishesHiddenRunningStoppingAndPaused() {
        XCTAssertEqual(
            ConversationLLMActivityState.resolve(
                hasConversation: false,
                streaming: false,
                isCancelling: false
            ),
            .hidden
        )
        XCTAssertEqual(
            ConversationLLMActivityState.resolve(
                hasConversation: true,
                streaming: true,
                isCancelling: false
            ),
            .running
        )
        XCTAssertEqual(
            ConversationLLMActivityState.resolve(
                hasConversation: false,
                streaming: true,
                isCancelling: false
            ),
            .running
        )
        XCTAssertEqual(
            ConversationLLMActivityState.resolve(
                hasConversation: true,
                streaming: true,
                isCancelling: true
            ),
            .stopping
        )
        XCTAssertEqual(
            ConversationLLMActivityState.resolve(
                hasConversation: true,
                streaming: false,
                isCancelling: false
            ),
            .paused
        )
    }

    func testShortReplyStaysExpanded() {
        XCTAssertFalse(AssistantMessageCollapsePolicy.shouldCollapse("A concise reply."))
    }

    func testOrdinaryAssistantReplyStaysExpanded() {
        XCTAssertFalse(
            AssistantMessageCollapsePolicy.shouldCollapse(String(repeating: "长", count: 700))
        )
    }

    func testOrdinaryAssistantLinesStayExpanded() {
        let reply = Array(repeating: "step", count: 22).joined(separator: "\n")
        XCTAssertFalse(AssistantMessageCollapsePolicy.shouldCollapse(reply))
    }

    func testDesktopCollapseBoundaries() {
        XCTAssertFalse(AssistantMessageCollapsePolicy.shouldCollapse(String(repeating: "😀", count: 640), isUser: true))
        XCTAssertTrue(AssistantMessageCollapsePolicy.shouldCollapse(String(repeating: "😀", count: 641), isUser: true))
        XCTAssertFalse(AssistantMessageCollapsePolicy.shouldCollapse(String(repeating: "x", count: 8_000)))
        XCTAssertTrue(AssistantMessageCollapsePolicy.shouldCollapse(String(repeating: "x", count: 8_001)))
        XCTAssertFalse(AssistantMessageCollapsePolicy.shouldCollapse(Array(repeating: "x", count: 8).joined(separator: "\r\n"), isUser: true))
        XCTAssertTrue(AssistantMessageCollapsePolicy.shouldCollapse(Array(repeating: "x", count: 9).joined(separator: "\r"), isUser: true))
        XCTAssertFalse(AssistantMessageCollapsePolicy.shouldCollapse(String(repeating: " \r\n", count: 1_000), isUser: true))
    }

    func testMarkdownSupportsNestedEmphasisAndNativeLinks() {
        let parsed = AIText.parseInline("**bold *nested*** and ~~removed~~ [site](https://example.com)", size: 15)
        XCTAssertEqual(String(parsed.characters), "bold nested and removed site")
        XCTAssertTrue(parsed.runs.contains { $0.inlinePresentationIntent?.contains(.emphasized) == true })
        XCTAssertTrue(parsed.runs.contains { $0.link?.absoluteString == "https://example.com" })
    }

    func testMarkdownTrimsLongBlankPrefixesWithoutChangingCodeAndInteriorLines() {
        let blanks = String(repeating: "  \t\n", count: 12_000)
        let code = "~~~text\n\ninside\n\n~~~\n"
        let body = "first\n\nsecond"
        XCTAssertEqual(AIText.parseBlocks(blanks), [])
        XCTAssertEqual(AIText.parseBlocks(code + blanks + body + "\n" + blanks), AIText.parseBlocks(code + body))
    }

    func testMarkdownSupportsHeadingsQuotesTasksAndIndentedLists() {
        XCTAssertEqual(AIText.parseBlocks("## Heading\n> Quote\n- [x] Done\n  - nested"), [
            .text([.heading(level: 2, "Heading"), .quote("Quote"), .task(checked: true, "Done"),
                   .nestedList(indent: 2, marker: "•", "nested")])
        ])
    }

    func testAssistantMarkdownParsesPipeTableAndColumnAlignment() {
        let markdown = """
        | 阶段 | 状态 | Owner |
        | :--- | :---: | ---: |
        | 1. **Design** | 🔄 进行中 | design 子代理 |
        | 2. Dependencies | ⏳ 待执行 | A \\| B |
        """

        XCTAssertEqual(
            AIText.parseBlocks(markdown),
            [
                .table(MDTable(
                    headers: ["阶段", "状态", "Owner"],
                    alignments: [.leading, .center, .trailing],
                    rows: [
                        ["1. **Design**", "🔄 进行中", "design 子代理"],
                        ["2. Dependencies", "⏳ 待执行", "A | B"]
                    ]
                ))
            ]
        )
    }

    func testAssistantMarkdownDoesNotTreatMalformedDividerAsTable() {
        let markdown = """
        Use A | B when comparing values
        | -- | --- |
        """

        XCTAssertEqual(
            AIText.parseBlocks(markdown),
            [
                .text([
                    .paragraph("Use A | B when comparing values"),
                    .paragraph("| -- | --- |")
                ])
            ]
        )
    }

    func testAssistantMarkdownTableAcceptsSingleCellRowsUntilBlockBoundary() {
        let markdown = """
        | Name | Value |
        | --- | --- |
        single cell
        > quote | outside table
        """

        XCTAssertEqual(
            AIText.parseBlocks(markdown),
            [
                .table(MDTable(
                    headers: ["Name", "Value"],
                    alignments: [.leading, .leading],
                    rows: [["single cell", ""]]
                )),
                .text([.quote("quote | outside table")])
            ]
        )
    }

    @MainActor
    func testAssistantMarkdownTableRendersAtPhoneWidth() throws {
        let markdown = """
        | Brief | Details |
        | --- | --- |
        | Short | This deliberately long value wraps across several lines so the neighboring cell must keep its background and divider for the full row height on a narrow phone. |
        """
        let rootView =
            AIText(markdown: markdown)
                .fixedSize(horizontal: false, vertical: true)
                .frame(width: 320, alignment: .leading)
                .padding(16)
                .background(Color.white)
                .environment(\.theme, DesignTokens.dark)
        let controller = UIHostingController(rootView: rootView)
        let fittingSize = controller.sizeThatFits(in: CGSize(width: 352, height: 800))
        let size = CGSize(width: 352, height: fittingSize.height)
        controller.view.bounds = CGRect(origin: .zero, size: size)
        controller.view.backgroundColor = .white
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()

        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            controller.view.drawHierarchy(in: controller.view.bounds, afterScreenUpdates: true)
        }
        XCTAssertGreaterThan(image.size.height, 80)
        XCTAssertTrue(Self.containsVisibleContent(image))
        XCTAssertFalse(Self.hasAsymmetricRowFillGap(image))
        let attachment = XCTAttachment(image: image)
        attachment.name = "Assistant-Markdown-Table"
        attachment.lifetime = .deleteOnSuccess
        add(attachment)
    }

    /// The dark table is rendered over a white test background. When one cell
    /// wraps, every scanline covered by its dark fill must also be filled in the
    /// shorter neighboring cell; a sustained mismatch exposes unequal row chrome.
    private static func hasAsymmetricRowFillGap(_ image: UIImage) -> Bool {
        guard let raster = rgbaPixels(in: image) else { return true }
        let leftBand = 28 ..< min(108, raster.width)
        let rightBand = 156 ..< min(236, raster.width)
        guard !leftBand.isEmpty, !rightBand.isEmpty else { return true }

        var mismatchedRun = 0
        for y in 0 ..< raster.height {
            func darkRatio(in band: Range<Int>) -> Double {
                let darkPixels = band.reduce(into: 0) { count, x in
                    let offset = (y * raster.width + x) * 4
                    if raster.pixels[offset] < 240 ||
                        raster.pixels[offset + 1] < 240 ||
                        raster.pixels[offset + 2] < 240 {
                        count += 1
                    }
                }
                return Double(darkPixels) / Double(band.count)
            }

            if darkRatio(in: rightBand) > 0.8, darkRatio(in: leftBand) < 0.2 {
                mismatchedRun += 1
                if mismatchedRun >= 8 { return true }
            } else {
                mismatchedRun = 0
            }
        }
        return false
    }

    private static func containsVisibleContent(_ image: UIImage) -> Bool {
        guard let raster = rgbaPixels(in: image) else { return false }
        for offset in stride(from: 0, to: raster.pixels.count, by: 4) {
            if raster.pixels[offset] < 245 ||
                raster.pixels[offset + 1] < 245 ||
                raster.pixels[offset + 2] < 245 {
                return true
            }
        }
        return false
    }

    private static func rgbaPixels(in image: UIImage) -> (pixels: [UInt8], width: Int, height: Int)? {
        guard let cgImage = image.cgImage else { return nil }
        let width = cgImage.width
        let height = cgImage.height
        var pixels = [UInt8](repeating: 255, count: width * height * 4)

        let rendered = pixels.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(
                data: buffer.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else {
                return false
            }
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return rendered ? (pixels, width, height) : nil
    }

    func testToolIconsUseDifferentActionsForDifferentVerbs() {
        let read = ConversationToolHeader(
            verb: .read,
            label: "Read",
            primary: "README.md",
            qualifier: nil,
            count: nil,
            subLine: nil,
            title: "Read(README.md)"
        )
        let shell = ConversationToolHeader(
            verb: .shell,
            label: "Shell",
            primary: nil,
            qualifier: nil,
            count: nil,
            subLine: nil,
            title: "Shell"
        )

        XCTAssertEqual(ToolDisplayText.icon(header: read, tool: "Read"), .bookOpen)
        XCTAssertEqual(ToolDisplayText.icon(header: shell, tool: "Shell"), .terminal)
        XCTAssertNotEqual(
            ToolDisplayText.icon(header: read, tool: "Read"),
            ToolDisplayText.icon(header: shell, tool: "Shell")
        )
    }

    func testLegacyToolNamesStillGetSpecificIcons() {
        XCTAssertEqual(ToolDisplayText.icon(header: nil, tool: "WebSearch"), .globe)
        XCTAssertEqual(ToolDisplayText.icon(header: nil, tool: "bash"), .terminal)
        XCTAssertEqual(ToolDisplayText.icon(header: nil, tool: "Write"), .pencil)
        XCTAssertEqual(ToolDisplayText.icon(header: nil, tool: "Search documentation"), .search)
    }

    func testStructuredToolExpansionKeysAreScopedToTheirMessage() {
        let firstMessage = UUID()
        let secondMessage = UUID()
        let firstKey = ConversationToolExpansionKey.structured(
            messageID: firstMessage,
            toolID: "read-1"
        )
        let secondKey = ConversationToolExpansionKey.structured(
            messageID: secondMessage,
            toolID: "read-1"
        )

        XCTAssertNotEqual(firstKey, secondKey)
        XCTAssertEqual(
            ConversationToolExpansionKey.structuredToolIDs(
                in: [firstKey, secondKey, "standalone-tool"],
                messageID: firstMessage
            ),
            ["read-1"]
        )
    }
}

final class MessageOriginTests: XCTestCase {
    func testPeerEnvelopeProjectsSenderAndBody() {
        let result = crossSessionMessage("<cross-session-message from=\"alpha\" from-name=\"设计 &amp; 开发\">\n第一行🙂\n**正文**\n</cross-session-message>")
        XCTAssertEqual(result?.label, "来自其他会话 · 设计 & 开发")
        XCTAssertEqual(result?.text, "第一行🙂\n**正文**")
    }

    func testOrdinaryAndIncompleteEnvelopesRemainUnchanged() {
        XCTAssertNil(crossSessionMessage("Example: <cross-session-message>hi</cross-session-message>"))
        XCTAssertNil(crossSessionMessage("<cross-session-message>hi"))
        XCTAssertNil(crossSessionMessage("<cross-session-messages>hi</cross-session-message>"))
    }
}
