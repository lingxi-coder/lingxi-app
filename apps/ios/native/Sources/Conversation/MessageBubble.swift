import SwiftUI
import Nuke
import NukeUI
import UIKit

struct SessionImageLoader: Sendable {
    let cacheKey: String
    let sessionID: String
    let load: @Sendable (String, Bool) async throws -> Data

    func request(for image: MessageImage, thumbnail: Bool) -> Nuke.ImageRequest? {
        let reference = image.url
        guard reference.hasPrefix(sessionID + ":") else { return nil }
        return Nuke.ImageRequest(id: "\(cacheKey):\(thumbnail):\(reference)", data: {
            try await load(reference, thumbnail)
        }, options: [.disableDiskCache])
    }
}

private struct SessionImageLoaderKey: EnvironmentKey {
    static let defaultValue: SessionImageLoader? = nil
}

extension EnvironmentValues {
    var sessionImageLoader: SessionImageLoader? {
        get { self[SessionImageLoaderKey.self] }
        set { self[SessionImageLoaderKey.self] = newValue }
    }
}

struct MessageImages: View {
    @Environment(\.theme) private var t
    @Environment(\.sessionImageLoader) private var loader
    let images: [MessageImage]
    let rowKey: UUID
    var toolPreview = false
    @State private var selectedImage: MessageImage?
    @State private var visible = false

    var body: some View {
        ScrollView(.horizontal) {
            HStack(alignment: .bottom, spacing: 7) {
                ForEach(Array(images.enumerated()), id: \.element.id) { index, image in
                    Button { selectedImage = image } label: { imageView(image, index: index) }
                        .buttonStyle(.plain)
                        .accessibilityLabel(String(localized: "chat_preview_attached_image"))
                        .accessibilityIdentifier("image-preview.open")
                }
            }
        }
        .scrollIndicators(.hidden)
        .frame(maxWidth: 320, alignment: .trailing)
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        .fullScreenCover(item: $selectedImage) { image in
            NativeImagePreview(source: image.url, mediaType: image.mediaType,
                               originalRequest: loader?.request(for: image, thumbnail: false))
        }
    }

    private func imageView(_ image: MessageImage, index: Int) -> some View {
        LazyImage(request: SessionThumbnailRequests.request(for: image, rowKey: rowKey, index: index, loader: loader)) { state in
            if let content = state.image {
                content.resizable().aspectRatio(contentMode: toolPreview ? .fit : .fill)
            } else {
                SessionThumbnailPlaceholder(showProgress: visible && state.isLoading)
            }
        }
        .frame(width: toolPreview ? 134 : 116, height: toolPreview ? 80 : 116)
        .clipped()
        .background(t.surfaceActive)
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11).stroke(t.border, lineWidth: 0.5))
        .accessibilityLabel(String(localized: "chat_attached_image"))
    }

}

private struct SessionThumbnailPlaceholder: View {
    @Environment(\.theme) private var t
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var spinning = false
    let showProgress: Bool

    private var animate: Bool { showProgress && !reduceMotion }

    var body: some View {
        Group {
            if animate && spinning {
                ProgressView().controlSize(.small).tint(t.text3)
            } else {
                Text(String(localized: "chat_image_placeholder"))
                    .font(.caption)
                    .foregroundStyle(t.text3)
            }
        }
        .task(id: animate) {
            spinning = false
            guard animate else { return }
            do { try await Task.sleep(for: .milliseconds(140)) } catch { return }
            if !Task.isCancelled { spinning = true }
        }
    }
}

extension Message {
    func hasResponseActions(detail: ConversationMessageDetail? = nil) -> Bool {
        guard role == .ai, !isNotice, loopWakeupStreak == nil, visualization == nil,
              text.contains(where: { !$0.isWhitespace }) else { return false }
        guard let detail, !detail.blocks.isEmpty else { return true }
        return detail.blocks.contains { block in
            guard case let .text(prose) = block else { return false }
            return prose.contains { !$0.isWhitespace }
        }
    }
}

// MARK: - Message bubble (user right-aligned, AI left)
struct MessageBubble: View, Equatable {
    @Environment(\.theme) private var t
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.messageBodySize) private var bodySize
    private var collapsedHeight: CGFloat { bodySize * LXTypography.messageLeading * 8 }
    let message: Message
    // Message.streamed also stays true after completion to preserve disclosure state.
    var isStreamingTail = false
    var finalReply = true
    var detail: ConversationMessageDetail? = nil
    var expandedToolBlocks: Set<String> = []
    var onToggleToolBlock: (String) -> Void = { _ in }
    /// When the most-recent AI reply is dimmed during voice flow ("上下文已记入").
    var dimmed: Bool = false
    /// Fold state for a long USER bubble, owned by `ConversationTimelineView`.
    /// Row-local `@State` would be discarded when the `LazyVStack` releases an
    /// off-screen row, silently re-collapsing a prompt the user expanded.
    var isUserExpanded: Bool = false
    var onToggleUserExpanded: () -> Void = {}
    var isAssistantExpanded: Bool = false
    var onToggleAssistantExpanded: () -> Void = {}

    static func == (lhs: MessageBubble, rhs: MessageBubble) -> Bool {
        lhs.message == rhs.message &&
            lhs.isStreamingTail == rhs.isStreamingTail && lhs.finalReply == rhs.finalReply &&
            lhs.detail == rhs.detail &&
            lhs.expandedToolBlocks == rhs.expandedToolBlocks &&
            // Without this the fold toggle would change no observed property
            // and SwiftUI would skip the re-render entirely.
            lhs.isUserExpanded == rhs.isUserExpanded &&
            lhs.isAssistantExpanded == rhs.isAssistantExpanded &&
            lhs.dimmed == rhs.dimmed
    }

    var body: some View {
        if message.role == .user {
            VStack(alignment: .trailing, spacing: 4) {
                if let origin = crossSessionMessage(message.text)?.label ?? message.tag {
                    Text(verbatim: origin)
                        .font(.caption)
                        .foregroundStyle(t.text3)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 700, alignment: .trailing)
                        .accessibilityIdentifier("conversation.message.user.origin")
                }
                if let chip = message.visualizationContext {
                    VisualizationContextChipView(chip: chip)
                }
                if !message.images.isEmpty {
                    MessageImages(images: message.images, rowKey: message.transcriptUUID ?? message.id)
                }
                HStack(alignment: .top, spacing: 0) {
                    Spacer(minLength: 0)
                    if !message.text.isEmpty {
                        userContent
                        .messageTypography(size: bodySize)
                        .frame(maxHeight: userIsCollapsed ? collapsedHeight : nil, alignment: .top)
                        .clipped()
                        .foregroundColor(t.text)
                        .padding(.horizontal, 18).padding(.vertical, 12)
                        .background(t.surfaceHover)
                        .clipShape(.rect(cornerRadius: 16))
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
                // Constrain the readable column, not the bubble itself. The
                // bubble keeps its intrinsic width for short prompts while the
                // outer trailing column caps long prompts at Desktop's 700pt.
                .frame(maxWidth: 700, alignment: .trailing)
                // A subagent's prompt arrives as the first USER bubble of its
                // child transcript, and those run to thousands of characters —
                // the whole transcript became a wall of text. Same affordance,
                // same policy, and the same two strings as the assistant side.
                if userIsCollapsible {
                    Button {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                            onToggleUserExpanded()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            LXIcon(name: .chevron, size: 11, color: t.accent, stroke: 2)
                                .rotationEffect(.degrees(isUserExpanded ? 180 : 0))
                            Text(isUserExpanded
                                ? String(localized: "chat_run_collapse")
                                : String(localized: "chat_run_expand"))
                                .font(.footnote.weight(.medium))
                                .foregroundColor(t.accent)
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("conversation.message.user.toggle")
                }
                UserMessageActions(message: message)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("conversation.message.user")
        } else {
            HStack(alignment: .top, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    if let tag = message.tag { Pill(text: tag, color: t.accent) }
                    if !message.images.isEmpty { MessageImages(images: message.images, rowKey: message.transcriptUUID ?? message.id) }
                    assistantContent
                        .environment(\.offersBotProposals, !isStreamingTail && message.hasResponseActions(detail: detail))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(
                            maxHeight: assistantIsCollapsed ? collapsedHeight : nil,
                            alignment: .top
                        )
                        .clipped()
                    if assistantIsCollapsible {
                        Button {
                            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                                onToggleAssistantExpanded()
                            }
                        } label: {
                            HStack(spacing: 4) {
                                LXIcon(name: .chevron, size: 11, color: t.accent, stroke: 2)
                                    .rotationEffect(.degrees(isAssistantExpanded ? 180 : 0))
                                Text(isAssistantExpanded
                                    ? String(localized: "chat_run_collapse")
                                    : String(localized: "chat_run_expand"))
                                    .font(.footnote.weight(.medium))
                                    .foregroundColor(t.accent)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("conversation.message.assistant.toggle")
                    }
                    if !isStreamingTail {
                        if message.hasResponseActions(detail: detail) {
                            if finalReply { AssistantMessageActions(message: message) }
                        } else {
                            SafetyReportButton(kind: .ai, reference: (message.transcriptUUID ?? message.id).uuidString)
                                .labelStyle(.iconOnly)
                                .foregroundStyle(.secondary)
                                .frame(minWidth: 44, minHeight: 44)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .opacity(dimmed ? 0.4 : 1)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("conversation.message.assistant")
        }
    }

    @ViewBuilder
    private var userContent: some View {
        if userDisplayText.contains("\n") {
            AIText(markdown: userDisplayText)
        } else {
            Text(AIText.parseInline(userDisplayText, size: bodySize))
                .textSelection(.enabled)
        }
    }

    @ViewBuilder
    private var assistantContent: some View {
        if let detail, !detail.blocks.isEmpty {
            StructuredAIBlocks(
                detail: detail,
                fallback: message.text,
                expandedToolBlocks: expandedToolBlocks,
                onToggleToolBlock: onToggleToolBlock
            )
        } else {
            PlanAwareText(markdown: message.text)
        }
    }

    private var userDisplayText: String {
        crossSessionMessage(message.text)?.text ?? message.text
    }

    private var userIsCollapsible: Bool {
        AssistantMessageCollapsePolicy.shouldCollapse(userDisplayText, isUser: true)
    }

    private var userIsCollapsed: Bool {
        userIsCollapsible && !isUserExpanded
    }

    private var assistantIsCollapsible: Bool {
         !PlanDocument.segments(message.text).contains { if case .plan = $0 { return true }; return false } && AssistantMessageCollapsePolicy.shouldCollapse(message.text)
    }

    private var assistantIsCollapsed: Bool {
        assistantIsCollapsible && !isAssistantExpanded
    }
}

/// Stable, cross-platform threshold for keeping long streaming replies from
/// taking over the transcript. Character and explicit-line limits complement
/// each other: CJK prose can be visually tall without newline delimiters, while
/// logs and generated code often contain many short lines.
enum AssistantMessageCollapsePolicy {
    static func shouldCollapse(_ text: String, isUser: Bool = false) -> Bool {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        guard !normalized.isEmpty else { return false }
        let characters = normalized.unicodeScalars.count
        let lines = normalized.filter { $0 == "\n" }.count + 1
        return characters > (isUser ? 640 : 8_000) || lines > (isUser ? 8 : 80)
    }
}

private struct StructuredAIBlocks: View {
    @Environment(\.theme) private var t
    let detail: ConversationMessageDetail
    let fallback: String
    let expandedToolBlocks: Set<String>
    let onToggleToolBlock: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(detail.blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case let .text(text):
                    PlanAwareText(markdown: text)
                case .thinking, .redactedThinking:
                    // The timeline owns the ephemeral Thinking indicator.
                    // Restored reasoning remains in the model, never in a bubble.
                    EmptyView()
                case let .compactBoundary(messagesBefore, messagesAfter, _):
                    compactBoundary(before: messagesBefore, after: messagesAfter)
                case let .toolUse(id, tool, inputJson, header):
                    if let plan = PlanDocument.tool(tool, json: inputJson) {
                        PlanDocumentCard(document: plan)
                    } else {
                    StructuredToolBlock(
                        id: id,
                        title: ToolDisplayText.title(header),
                        summary: header.subLine?.text ?? "",
                        detail: inputJson,
                        icon: ToolDisplayText.icon(header: header, tool: tool),
                        iconColor: ToolDisplayText.iconColor(
                            header: header,
                            tool: tool,
                            palette: t
                        ),
                        isExpanded: expandedToolBlocks.contains(id),
                        onToggle: { onToggleToolBlock(id) }
                    )
                    }
                case let .toolResult(id, tool, isError, _, display):
                    StructuredToolBlock(
                        id: id,
                        title: isError
                            ? String(localized: "chat_tool_failed \(tool)")
                            : String(localized: "chat_tool_returned \(tool)"),
                        summary: ToolDisplayText.headline(display) ?? "",
                        detail: display.body,
                        diff: display.diff,
                        detailWasTruncated: display.bodyTruncated,
                        icon: isError ? .warning : ToolDisplayText.icon(header: nil, tool: tool),
                        iconColor: isError
                            ? t.danger
                            : ToolDisplayText.iconColor(header: nil, tool: tool, palette: t),
                        isExpanded: expandedToolBlocks.contains(id),
                        onToggle: { onToggleToolBlock(id) }
                    )
                }
            }
        }
        .overlay {
            if detail.blocks.isEmpty && !fallback.isEmpty {
                AIText(markdown: fallback)
                    .equatable()
            }
        }
    }

    private func compactBoundary(before: Int, after: Int) -> some View {
        HStack(spacing: 8) {
            LXIcon(name: .branch, size: 12, color: t.text3, stroke: 1.7)
            Text(String(localized: "chat_compacted \(before) \(after)"))
                .font(.footnote)
                .foregroundColor(t.text3)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(t.surface)
        .clipShape(Capsule())
    }

}

private struct StructuredToolBlock: View {
    @FocusState private var isFocused: Bool
    @State private var isHovering = false
    @Environment(\.theme) private var t
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let id: String
    let title: String
    let summary: String
    let detail: String?
    let diff: ConversationStructuredDiff?
    let detailWasTruncated: Bool
    let icon: LXIconName
    let iconColor: Color
    let isExpanded: Bool
    let onToggle: () -> Void

    init(
        id: String,
        title: String,
        summary: String,
        detail: String? = nil,
        diff: ConversationStructuredDiff? = nil,
        detailWasTruncated: Bool = false,
        icon: LXIconName,
        iconColor: Color,
        isExpanded: Bool,
        onToggle: @escaping () -> Void
    ) {
        self.id = id
        self.title = title
        self.summary = summary
        self.detail = detail
        self.diff = diff
        self.detailWasTruncated = detailWasTruncated
        self.icon = icon
        self.iconColor = iconColor
        self.isExpanded = isExpanded
        self.onToggle = onToggle
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if hasDetail {
                Button {
                    if reduceMotion {
                        onToggle()
                    } else {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                            onToggle()
                        }
                    }
                } label: {
                    summaryRow(showsDisclosure: true)
                }
                .buttonStyle(.plain)
                .focused($isFocused)
                .onHover { isHovering = $0 }
                .accessibilityIdentifier("conversation.structured-tool.\(id).toggle")
                .accessibilityLabel(accessibilityTitle)
                .accessibilityValue(isExpanded
                    ? String(localized: "chat_tool_show_less")
                    : String(localized: "chat_tool_show_more_label"))
            } else {
                summaryRow(showsDisclosure: false)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("conversation.structured-tool.\(id)")
            }

            if isExpanded {
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.footnote.monospaced())
                        .foregroundStyle(t.text2)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .padding(.leading, 26)
                }
                if let diff {
                    DiffView(diff: diff, showsFilePath: true)
                        .padding(.leading, 26)
                }
                if detailWasTruncated {
                    Text("chat_tool_body_truncated")
                        .font(.footnote)
                        .foregroundStyle(t.text4)
                        .padding(.leading, 26)
                }
            }
        }
        .padding(.vertical, 3)
    }

    private var hasDetail: Bool {
        (detail?.isEmpty == false) || diff != nil || detailWasTruncated
    }

    private var accessibilityTitle: String {
        summary.isEmpty ? title : "\(title), \(summary)"
    }

    private func summaryRow(showsDisclosure: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            LXIcon(name: icon, size: 18, color: iconColor, stroke: 1.65)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(t.text)
                    .multilineTextAlignment(.leading)
                if !summary.isEmpty {
                    Text(summary)
                        .font(.footnote)
                        .foregroundStyle(t.text3)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            Spacer(minLength: 4)
            if showsDisclosure {
                LXIcon(name: .chevron, size: 11, color: t.text4, stroke: 1.8)
                    .rotationEffect(.degrees(isExpanded ? 180 : 0))
                    .padding(.top, 3)
                    .timelineChevron(
                        isHighlighted: isFocused || isHovering,
                        isExpanded: isExpanded,
                        reduceMotion: reduceMotion
                    )
            }
        }
        .contentShape(Rectangle())
    }
}

// AI bubble shape: rounded 18 with one corner sharpened to 6.
struct BubbleShape: Shape {
    var topRightSharp: Bool
    func path(in rect: CGRect) -> Path {
        let big: CGFloat = 18, small: CGFloat = 6
        return Path(roundedRect: rect, cornerRadii: RectangleCornerRadii(
            topLeading: big,
            bottomLeading: big,
            bottomTrailing: big,
            topTrailing: topRightSharp ? small : big))
    }
}

// MARK: - Assistant markdown rendering (PR-4 item 5)
//
// Renders the markdown subset assistant replies actually emit: fenced code
// blocks (```), inline code (`…`), **bold**, bullet / numbered lists, and GFM
// pipe tables — in addition to paragraph breaks. Anything else falls through
// as plain text.
//
// The text is first split into blocks (fenced code, tables, and everything
// else); ordinary text is then rendered line-by-line as a paragraph or list
// item, with `**bold**` + `` `inline code` `` parsed inline.

/// One parsed block of assistant markdown.
enum MDBlock: Equatable {
    /// A fenced code block (``` … ```), `lang` is the optional info string.
    case code(String, lang: String?)
    case botProposal(PersonalBotProposal, source: String)
    case botRequest(BotSuggestion, source: String)
    /// A complete Mermaid fence. Incomplete streaming fences remain code.
    case mermaid(String)
    /// A run of ordinary text lines (paragraphs + list items).
    case text([MDLine])
    /// A GitHub-Flavored Markdown pipe table.
    case table(MDTable)
}

/// One line within a text block.
enum MDLine: Equatable {
    case paragraph(String)
    case bullet(String)
    case numbered(marker: String, String)
    case heading(level: Int, String)
    case quote(String)
    case task(checked: Bool, String)
    case nestedList(indent: Int, marker: String, String)
    case rule
}

struct MDTable: Equatable {
    let headers: [String]
    let alignments: [MDTableAlignment]
    let rows: [[String]]
}

enum MDTableAlignment: Equatable {
    case leading
    case center
    case trailing
}

/// One top-level markdown block, rendered independently.
///
/// `Equatable` on its block value so a streaming message only pays for the
/// block that changed — see `AIText.body`.
private struct MDBlockView: View, Equatable {
    @Environment(\.botSuggestionReview) private var botSuggestionReview
    @Environment(\.reviewPersonalBot) private var reviewPersonalBot
    @Environment(\.theme) private var t
    @Environment(\.messageBodySize) private var bodySize
    let block: MDBlock
    var compact: Bool = false

    static func == (lhs: MDBlockView, rhs: MDBlockView) -> Bool {
        lhs.block == rhs.block && lhs.compact == rhs.compact
    }

    var body: some View {
        switch block {
        case let .code(code, language):
            codeBlock(code, language: language)
        case let .botRequest(proposal, source):
            if let botSuggestionReview {
                BotSuggestionCard(suggestion: proposal, review: botSuggestionReview)
            } else {
                codeBlock(source, language: "lingxi-request")
            }
        case let .botProposal(proposal, source):
            if let reviewPersonalBot {
                VStack(alignment: .leading, spacing: 6) {
                    Text(proposal.name).font(.headline)
                    if !proposal.description.isEmpty {
                        Text(proposal.description).font(.subheadline).foregroundStyle(t.text3)
                    }
                    Button("local_bot_review") { reviewPersonalBot(proposal) }
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("bots.local.review")
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(t.surface, in: .rect(cornerRadius: 12))
            } else {
                codeBlock(source, language: "lingxi-bot")
            }
        case let .mermaid(code):
            codeBlock(code, language: "mermaid", diagram: true)
        case let .text(lines):
            textBlock(lines)
        case let .table(table):
            MDTableView(table: table)
                .equatable()
        }
    }

    // A fenced code block: monospaced, in a tinted rounded panel.
    private func codeBlock(_ code: String, language: String?, diagram: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "drawer_tab_code"))
                    .font(.footnote.monospaced().weight(.medium))
                    .foregroundStyle(t.text3)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                } label: {
                    Label(String(localized: "chat_message_copy"), systemImage: "doc.on.doc")
                        .font(.footnote.weight(.medium))
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(t.accent)
                .accessibilityLabel(String(localized: "chat_copy_code"))
            }
            .padding(.horizontal, 12)
            Divider().overlay(t.border)
            if diagram {
                MermaidDiagram(source: code)
            } else {
                ScrollView(.horizontal) {
                    let size = LXTypography.codeSize(for: bodySize)
                    Text(code)
                        .font(.system(size: size, design: .monospaced))
                        .lineSpacing(LXTypography.lineSpacing(for: size))
                        .foregroundStyle(t.text)
                        .fixedSize(horizontal: true, vertical: false)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                }
            }
        }
        .background(t.surface)
        .clipShape(.rect(cornerRadius: 12))
    }

    // A text block: paragraphs and list items, each with inline spans.
    private func textBlock(_ lines: [MDLine]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            // Per LINE, not per block: `parseBlocks` folds every run of
            // non-fenced lines into a SINGLE `.text` block, so block-level
            // equality alone does nothing for ordinary prose — the one text
            // block changes on every streamed chunk. Line granularity is what
            // actually stops the whole message re-building its
            // `AttributedString`s, and it keeps the layout byte-identical
            // because the spacing still comes from this VStack.
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                MDLineView(line: line, compact: compact).equatable()
            }
        }
    }

}

/// A compact, horizontally scrollable table for narrow phone transcripts.
/// Fixed column widths keep every row aligned while still allowing long tables
/// to scroll instead of compressing their content into unreadable slivers.
private struct MDTableView: View, Equatable {
    @Environment(\.theme) private var t
    let table: MDTable

    @ScaledMetric(relativeTo: .subheadline) private var fontSize = LXTypography.secondarySize
    private static let minimumColumnWidth: CGFloat = 96
    private static let maximumColumnWidth: CGFloat = 220
    private static let cellHorizontalPadding: CGFloat = 10

    static func == (lhs: MDTableView, rhs: MDTableView) -> Bool {
        lhs.table == rhs.table
    }

    var body: some View {
        let widths = columnWidths
        let separators = separatorOffsets(for: widths)
        ScrollView(.horizontal) {
            VStack(alignment: .leading, spacing: 0) {
                tableRow(
                    table.headers,
                    isHeader: true,
                    columnWidths: widths,
                    separatorOffsets: separators
                )
                ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                    tableRow(
                        row,
                        isHeader: false,
                        columnWidths: widths,
                        separatorOffsets: separators
                    )
                }
            }
            .clipShape(.rect(cornerRadius: 9))
            .overlay(
                RoundedRectangle(cornerRadius: 9)
                    .stroke(t.border, lineWidth: 0.5)
            )
        }
        .scrollIndicators(.hidden)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

    private var columnWidths: [CGFloat] {
        table.headers.indices.map { column in
            let cells = [table.headers[column]] + table.rows.map { row in
                column < row.count ? row[column] : ""
            }
            let widest = cells.map(Self.visualCharacterCount).max() ?? 0
            return min(
                Self.maximumColumnWidth,
                max(Self.minimumColumnWidth, CGFloat(widest) * fontSize * 0.53 + 24)
            )
        }
    }

    private func separatorOffsets(for widths: [CGFloat]) -> [CGFloat] {
        var offset: CGFloat = 0
        return widths.dropLast().map { width in
            offset += width + Self.cellHorizontalPadding * 2
            return offset
        }
    }

    private func tableRow(
        _ cells: [String],
        isHeader: Bool,
        columnWidths: [CGFloat],
        separatorOffsets: [CGFloat]
    ) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(table.headers.indices, id: \.self) { column in
                let text = column < cells.count ? cells[column] : ""
                Text(AIText.parseInline(text, size: fontSize))
                    .font(.system(size: fontSize, weight: isHeader ? .semibold : .regular))
                    .lineSpacing(LXTypography.lineSpacing(for: fontSize, leading: LXTypography.secondaryLeading))
                    .foregroundStyle(isHeader ? t.text : t.text2)
                    .multilineTextAlignment(textAlignment(for: column))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(
                        width: columnWidths[column],
                        alignment: frameAlignment(for: column)
                    )
                    .padding(.horizontal, Self.cellHorizontalPadding)
                    .padding(.vertical, 8)
            }
        }
        .background(isHeader ? t.surface : t.windowBg.opacity(0.35))
        .overlay(alignment: .topLeading) {
            GeometryReader { proxy in
                ZStack(alignment: .topLeading) {
                    ForEach(separatorOffsets.indices, id: \.self) { index in
                        Rectangle()
                            .fill(t.border)
                            .frame(width: 0.5, height: proxy.size.height)
                            .offset(x: separatorOffsets[index])
                    }
                }
                .frame(
                    width: proxy.size.width,
                    height: proxy.size.height,
                    alignment: .topLeading
                )
            }
            .allowsHitTesting(false)
        }
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(t.border)
                .frame(height: 0.5)
        }
    }

    private func frameAlignment(for column: Int) -> Alignment {
        switch table.alignments[column] {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }

    private func textAlignment(for column: Int) -> TextAlignment {
        switch table.alignments[column] {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }

    private static func visualCharacterCount(_ text: String) -> Int {
        text.reduce(into: 0) { width, character in
            width += character.unicodeScalars.allSatisfy(\.isASCII) ? 1 : 2
        }
    }
}

/// One rendered markdown line. `Equatable` on the line so a streaming message
/// only rebuilds the `AttributedString` for the line that actually changed.
private struct MDLineView: View, Equatable {
    @Environment(\.theme) private var t
    let line: MDLine
    var compact: Bool = false

    @Environment(\.messageBodySize) private var bodySize
    @ScaledMetric(relativeTo: .subheadline) private var compactSize = LXTypography.secondarySize
    private var textSize: CGFloat { compact ? compactSize : bodySize }

    static func == (lhs: MDLineView, rhs: MDLineView) -> Bool {
        lhs.line == rhs.line && lhs.compact == rhs.compact
    }

    var body: some View {
        switch line {
        case let .paragraph(s):
            inlineText(s)
        case let .bullet(s):
            listRow(marker: "•", s)
        case let .numbered(marker, s):
            listRow(marker: marker, s)
        case let .heading(level, s):
            let size = compact ? textSize : LXTypography.headingSize(level: level, body: textSize)
            Text(AIText.parseInline(s, size: size))
                .font(.system(size: size, weight: .semibold))
                .foregroundStyle(t.text)
                .padding(.top, 8)
                .accessibilityAddTraits(.isHeader)
        case let .quote(s):
            HStack(spacing: 10) {
                Rectangle().fill(t.border).frame(width: 3)
                inlineText(s)
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, 4)
        case let .task(checked, s):
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: checked ? "checkmark.square" : "square")
                    .foregroundStyle(t.text3)
                inlineText(s)
            }
        case let .nestedList(indent, marker, s):
            listRow(marker: marker, s).padding(.leading, CGFloat(min(indent, 12)) * 8)
        case .rule:
            Divider().padding(.vertical, 8)
        }
    }

    private func listRow(marker: String, _ s: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(marker)
                .font(.system(size: textSize))
                .foregroundColor(t.text2)
                .frame(minWidth: 14, alignment: .trailing)
            inlineText(s)
        }
    }

    private func inlineText(_ s: String) -> some View {
        // Pass the scaled size into inline spans as well, so emphasis and
        // code grow together with the surrounding Dynamic Type body.
        Text(AIText.parseInline(s, size: textSize))
            .messageTypography(size: textSize)
            .foregroundColor(t.text)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

}

struct AIText: View, Equatable {
    @Environment(\.offersBotProposals) private var offersBotProposals
    @Environment(\.reviewPersonalBot) private var reviewPersonalBot
    @Environment(\.theme) private var t
    let markdown: String
    var compact: Bool = false

    static func == (lhs: AIText, rhs: AIText) -> Bool {
        lhs.markdown == rhs.markdown && lhs.compact == rhs.compact
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // One Equatable view PER BLOCK, not one view for the whole
            // document. While a message streams, `markdown` changes on every
            // chunk, so this body re-runs — but only the block that actually
            // changed (the last, still-open one) re-evaluates its own body and
            // rebuilds its `AttributedString`s. Every earlier block compares
            // equal and is skipped.
            //
            // Without this, `parseInline` rebuilt an `AttributedString`
            // character by character for every line of the WHOLE message on
            // every chunk — quadratic in the length of the stream. The UI
            // stuttered worse the longer a response ran and went smooth the
            // instant it stopped, which is the signature of per-change work
            // rather than per-scroll work.
            //
            // Splitting on `parseBlocks`' own boundaries is what makes this
            // safe: it closes a fenced code block only at its closing fence,
            // so no block is ever cut through the middle of a construct.
            let blocks = Self.parseBlocks(markdown, botProposals: offersBotProposals && reviewPersonalBot != nil)
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                MDBlockView(block: block, compact: compact).equatable()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: block parsing

    /// Split the source into fenced-code, GFM table, and text blocks.
    static func parseBlocks(_ md: String, botProposals: Bool = false) -> [MDBlock] {
        var blocks: [MDBlock] = []
        let lines = md.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var i = 0
        var pendingText: [String] = []

        func flushText() {
            guard !pendingText.isEmpty else { return }
            // Drop leading/trailing blank lines a fence may have left behind.
            var body = pendingText[...]
            while body.first?.trimmingCharacters(in: .whitespaces).isEmpty == true { body.removeFirst() }
            while body.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { body.removeLast() }
            if !body.isEmpty { blocks.append(.text(body.map(parseLine))) }
            pendingText = []
        }

        while i < lines.count {
            let line = lines[i]
            if let fence = codeFenceStart(line) {
                flushText()
                let lang = fence.language
                var code: [String] = []
                i += 1
                while i < lines.count, !isClosingFence(lines[i], marker: fence.marker, length: fence.length) {
                    code.append(lines[i]); i += 1
                }
                // Skip the closing fence (if present).
                let closed = i < lines.count
                if closed { i += 1 }
                let source = code.joined(separator: "\n")
                if closed && lang.lowercased() == "mermaid" {
                    blocks.append(.mermaid(source))
                } else if closed && botProposals && lang == "lingxi-request", let request = BotSuggestion.parse(source) {
                    blocks.append(.botRequest(request, source: source))
                } else if closed && botProposals && lang == "lingxi-bot", let proposal = PersonalBotProposal.parse(source) {
                    blocks.append(.botProposal(proposal, source: source))
                } else {
                    blocks.append(.code(source, lang: lang.isEmpty ? nil : lang))
                }
            } else if i + 1 < lines.count,
                      let tableHeader = parseTableHeader(line, delimiter: lines[i + 1]) {
                flushText()
                i += 2
                var rows: [[String]] = []
                while i < lines.count,
                      !isTableBodyBoundary(lines[i]),
                      let cells = tableCells(in: lines[i], requiresSeparator: false) {
                    rows.append(normalize(cells, to: tableHeader.headers.count))
                    i += 1
                }
                blocks.append(.table(MDTable(
                    headers: tableHeader.headers,
                    alignments: tableHeader.alignments,
                    rows: rows
                )))
            } else {
                pendingText.append(line)
                i += 1
            }
        }
        flushText()
        return blocks
    }

    private static func codeFenceStart(_ line: String) -> (marker: Character, length: Int, language: String)? {
        let indent = line.prefix(while: { $0 == " " }).count
        guard indent <= 3 else { return nil }
        let text = line.dropFirst(indent)
        guard let marker = text.first, marker == "`" || marker == "~" else { return nil }
        let length = text.prefix(while: { $0 == marker }).count
        guard length >= 3 else { return nil }
        let info = text.dropFirst(length).trimmingCharacters(in: .whitespaces)
        guard marker != "`" || !info.contains("`") else { return nil }
        return (marker, length, info.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? "")
    }

    private static func isClosingFence(_ line: String, marker: Character, length: Int) -> Bool {
        let indent = line.prefix(while: { $0 == " " }).count
        guard indent <= 3 else { return false }
        let text = line.dropFirst(indent).trimmingCharacters(in: .whitespaces)
        return text.count >= length && text.allSatisfy { $0 == marker }
    }

    private static func parseTableHeader(
        _ header: String,
        delimiter: String
    ) -> (headers: [String], alignments: [MDTableAlignment])? {
        guard let headers = tableCells(in: header),
              let delimiterCells = tableCells(in: delimiter),
              !headers.isEmpty,
              headers.count == delimiterCells.count else {
            return nil
        }

        var alignments: [MDTableAlignment] = []
        alignments.reserveCapacity(delimiterCells.count)
        for cell in delimiterCells {
            let marker = cell.trimmingCharacters(in: .whitespaces)
            let hasLeadingColon = marker.first == ":"
            let hasTrailingColon = marker.last == ":"
            let dashes = marker.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard dashes.count >= 3, dashes.allSatisfy({ $0 == "-" }) else {
                return nil
            }
            if hasLeadingColon && hasTrailingColon {
                alignments.append(.center)
            } else if hasTrailingColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return (headers, alignments)
    }

    /// Split one pipe row while preserving escaped `\|` characters inside a
    /// cell. Leading and trailing pipes are optional in GFM table syntax.
    private static func tableCells(
        in line: String,
        requiresSeparator: Bool = true
    ) -> [String]? {
        let source = line.trimmingCharacters(in: .whitespaces)
        let characters = Array(source)
        var cells: [String] = []
        var cell = ""
        var foundSeparator = false
        var pendingBackslashes = 0
        var index = 0

        while index < characters.count {
            let character = characters[index]
            if character == "\\" {
                pendingBackslashes += 1
            } else if character == "|" {
                cell.append(String(repeating: "\\", count: pendingBackslashes / 2))
                if pendingBackslashes.isMultiple(of: 2) {
                    cells.append(cell.trimmingCharacters(in: .whitespaces))
                    cell = ""
                    foundSeparator = true
                } else {
                    cell.append("|")
                }
                pendingBackslashes = 0
            } else {
                cell.append(String(repeating: "\\", count: pendingBackslashes))
                pendingBackslashes = 0
                cell.append(character)
            }
            index += 1
        }
        cell.append(String(repeating: "\\", count: pendingBackslashes))
        cells.append(cell.trimmingCharacters(in: .whitespaces))

        guard foundSeparator || !requiresSeparator else { return nil }
        if source.first == "|", cells.first?.isEmpty == true {
            cells.removeFirst()
        }
        if source.last == "|", cells.last?.isEmpty == true {
            cells.removeLast()
        }
        return cells
    }

    /// GFM tables continue through ordinary non-empty lines (a one-cell row is
    /// valid) and stop when another block-level construct begins.
    private static func isTableBodyBoundary(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return true }
        if line.hasPrefix("    ") || line.hasPrefix("\t") { return true }
        if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") || trimmed.hasPrefix(">") {
            return true
        }

        let hashCount = trimmed.prefix(while: { $0 == "#" }).count
        if (1 ... 6).contains(hashCount) {
            let suffix = trimmed.dropFirst(hashCount)
            if suffix.isEmpty || suffix.first?.isWhitespace == true { return true }
        }

        if let marker = trimmed.first, "-+*".contains(marker) {
            let suffix = trimmed.dropFirst()
            if suffix.isEmpty || suffix.first?.isWhitespace == true { return true }
        }

        let digits = trimmed.prefix(while: \.isNumber)
        if !digits.isEmpty, digits.count <= 9 {
            let suffix = trimmed.dropFirst(digits.count)
            if let marker = suffix.first, marker == "." || marker == ")" {
                let afterMarker = suffix.dropFirst()
                if afterMarker.isEmpty || afterMarker.first?.isWhitespace == true { return true }
            }
        }

        let thematicMarker = trimmed.filter { !$0.isWhitespace }
        if thematicMarker.count >= 3,
           let marker = thematicMarker.first,
           "-_*".contains(marker),
           thematicMarker.allSatisfy({ $0 == marker }) {
            return true
        }
        return false
    }

    private static func normalize(_ cells: [String], to columnCount: Int) -> [String] {
        if cells.count >= columnCount {
            return Array(cells.prefix(columnCount))
        }
        return cells + Array(repeating: "", count: columnCount - cells.count)
    }

    /// Classify one text line as a paragraph, bullet, or numbered item.
    fileprivate static func parseLine(_ raw: String) -> MDLine {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        let indent = raw.prefix(while: { $0 == " " || $0 == "\t" }).reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
        let hashes = trimmed.prefix(while: { $0 == "#" }).count
        if (1...6).contains(hashes), trimmed.dropFirst(hashes).hasPrefix(" ") {
            return .heading(level: hashes, String(trimmed.dropFirst(hashes + 1)))
        }
        if trimmed.hasPrefix("> ") { return .quote(String(trimmed.dropFirst(2))) }
        let markerText = trimmed.filter { !$0.isWhitespace }
        if markerText.count >= 3, let marker = markerText.first, "-_*".contains(marker), markerText.allSatisfy({ $0 == marker }) {
            return .rule
        }
        for marker in ["- [x] ", "- [X] ", "- [ ] "] where trimmed.hasPrefix(marker) {
            return .task(checked: marker != "- [ ] ", String(trimmed.dropFirst(marker.count)))
        }
        // Bullets: -, *, or • followed by a space.
        for marker in ["- ", "* ", "• "] where trimmed.hasPrefix(marker) {
            let text = String(trimmed.dropFirst(marker.count))
            return indent > 0 ? .nestedList(indent: indent, marker: "•", text) : .bullet(text)
        }
        // Numbered: `1.` / `1)` followed by a space.
        if let dot = trimmed.firstIndex(where: { $0 == "." || $0 == ")" }) {
            let head = trimmed[trimmed.startIndex..<dot]
            let afterIdx = trimmed.index(after: dot)
            if !head.isEmpty, head.allSatisfy(\.isNumber),
               afterIdx < trimmed.endIndex, trimmed[afterIdx] == " " {
                let body = String(trimmed[trimmed.index(after: afterIdx)...])
                return indent > 0 ? .nestedList(indent: indent, marker: "\(head).", body) : .numbered(marker: "\(head).", body)
            }
        }
        return .paragraph(trimmed)
    }

    // Foundation's CommonMark parser preserves nested emphasis, links, escaping
    // and inline code; the native Text renderer applies their presentation intents.
    static func parseInline(_ s: String, size: CGFloat) -> AttributedString {
        guard var result = try? AttributedString(markdown: s, options: .init(
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )) else { return AttributedString(s) }
        for run in result.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                result[run.range].font = .system(size: LXTypography.codeSize(for: size), design: .monospaced)
            }
        }
        return result
    }
}


extension Message {
    private static let displayClock: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .autoupdatingCurrent
        formatter.dateFormat = "h:mm a"
        return formatter
    }()

    var displayTime: String? {
        guard let milliseconds = sentAtMs else { return nil }
        return Self.displayClock.string(from: Date(timeIntervalSince1970: Double(milliseconds) / 1_000))
    }
}

private struct UserMessageActions: View {
    @Environment(\.theme) private var t
    let message: Message

    var body: some View {
        HStack(spacing: 8) {
            if let clock = message.displayTime {
                Text(clock)
                    .monospacedDigit()
                    .accessibilityIdentifier("conversation.message.user.time")
            }
            MessageCopyButton(text: message.text) { copied in
                LXIcon(name: copied ? .check : .copy, size: 13, color: t.text3)
                    .frame(width: 28, height: 28)
                    // Keep a 44pt hit region without a tall metadata row.
                    .contentShape(.rect.inset(by: -8))
            }
            .accessibilityIdentifier("conversation.message.user.copy")
        }
        .font(.footnote)
        .foregroundStyle(t.text3)
    }
}

struct MessageCopyButton<Label: View>: View {
    let text: String
    let label: (Bool) -> Label
    @State private var copyRevision = 0
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
            copyRevision += 1
        } label: {
            label(copied)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(String(localized: copied ? "chat_message_copied" : "chat_message_copy")))
        .task(id: copyRevision) {
            guard copyRevision > 0 else { return }
            #if DEBUG && targetEnvironment(simulator)
            // XCTest may spend the entire transient interval waiting for idle.
            // Keep the real tap result visible for the fixture screenshot.
            if ProcessInfo.processInfo.environment["UI_TEST_HOLD_COPY_FEEDBACK"] == "1" { return }
            #endif
            do { try await Task.sleep(for: .milliseconds(1_500)) } catch { return }
            copied = false
        }
    }
}

// Only unwrap complete peer envelopes at the presentation boundary.
private enum CrossSessionEnvelope {
    static let pattern = try! NSRegularExpression(
        pattern: #"^\s*<cross-session-message(?=\s|>)([^>]*)>([\s\S]*)</cross-session-message>\s*$"#
    )
}

func crossSessionMessage(_ text: String) -> (text: String, label: String)? {
    let source = text as NSString
    guard let match = CrossSessionEnvelope.pattern.firstMatch(
        in: text, range: NSRange(location: 0, length: source.length)
    ) else { return nil }
    let attributes = source.substring(with: match.range(at: 1))
    func attribute(_ name: String) -> String? {
        let pattern = #"(?:^|\s)"# + name + #"="([^"]*)""#
        guard let range = attributes.range(of: pattern, options: .regularExpression) else { return nil }
        let assignment = String(attributes[range])
        guard let quote = assignment.firstIndex(of: "\"") else { return nil }
        let value = String(assignment[assignment.index(after: quote)..<assignment.index(before: assignment.endIndex)])
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&apos;", with: "'")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&amp;", with: "&")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
    let sender = attribute("from-name") ?? attribute("from") ?? attribute("from-session")
    return (source.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines),
            sender.map { "来自其他会话 · \($0)" } ?? "来自其他会话")
}
