import Foundation
import SwiftUI

enum FusionAvailability {
    static let enabled = Bundle.main.url(forResource: "fusion-enabled", withExtension: "json")
        .flatMap { try? Data(contentsOf: $0) }
        .flatMap { try? JSONDecoder().decode(Bool.self, from: $0) } ?? false

    static func blocks(_ text: String) -> Bool {
        !enabled && text.split(maxSplits: 1, whereSeparator: \.isWhitespace).first?.lowercased() == "/fusion"
    }
}

struct ConversationSlashCommand: Identifiable, Equatable, Hashable {
    let name: String
    /// Original catalog identity. `name` is only the display-safe projection.
    var sourceNameCodeUnits: [UInt16]? = nil
    let description: String
    let aliases: [String]
    /// Original alias identities, indexed like `aliases`.
    var sourceAliasCodeUnits: [[UInt16]]? = nil
    let argumentHint: String?
    var argumentNames: [String] = []
    let menuDescription: String?
    let source: String
    let hidden: Bool

    var id: String {
        guard let sourceNameCodeUnits else { return name }
        return "utf16:" + sourceNameCodeUnits
            .map { String($0, radix: 16) }
            .joined(separator: "-")
    }
    var canonicalTrigger: String { "/\(name)" }

    func matchesExactToken(_ token: String) -> Bool {
        token == name || aliases.contains(token)
    }

    func matchedAlias(for token: String) -> String? {
        aliases.first(where: { $0 == token })
    }

    func sourceCodeUnits(for token: String) -> [UInt16]? {
        if token == name {
            return sourceNameCodeUnits
        }
        guard let index = aliases.firstIndex(of: token) else { return nil }
        guard let sourceAliasCodeUnits, sourceAliasCodeUnits.indices.contains(index) else {
            return nil
        }
        return sourceAliasCodeUnits[index]
    }
}

enum SlashMessagePlacement {
    case messages, temporary, conditional
    var label: String {
        switch self {
        case .messages: String(localized: "slash_placement_messages")
        case .temporary: String(localized: "slash_placement_temporary")
        case .conditional: String(localized: "slash_placement_conditional")
        }
    }

    static func echoesRequest(_ raw: String) -> Bool {
        let parts = raw.trimmingCharacters(in: .whitespacesAndNewlines).split(maxSplits: 1, whereSeparator: \.isWhitespace)
        guard let name = parts.first?.lowercased() else { return false }
        let args = parts.dropFirst().first.map(String.init)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return ["/compact", "/goal", "/fusion"].contains(name)
            || (name == "/plan" && !args.isEmpty && !["open", "share"].contains(args))
    }

    static func forCommand(_ command: ConversationSlashCommand) -> Self {
        guard command.source == "builtin" else { return .conditional }
        switch command.name.lowercased() {
        case "compact", "goal", "fusion", "init", "insights", "security-review", "team-onboarding": return .messages
        case "help", "status", "usage", "cost", "stats", "recap", "context", "doctor", "model", "permissions", "effort", "fast", "theme", "config", "copy", "clear", "resume", "agents", "mcp", "skills", "tasks", "hooks", "files", "workflows", "export", "rename", "reload-skills", "reload-plugins", "autocompact", "brief", "diff", "output-style", "powerup", "stop": return .temporary
        default: return .conditional
        }
    }
}

struct SlashCommandSuggestion: Identifiable, Equatable {
    enum MatchTier: Int, Comparable {
        case exactName = 0
        case exactAlias = 1
        case namePrefix = 2
        case aliasPrefix = 3
        case fuzzyName = 4
        case fuzzyDescription = 5

        static func < (lhs: MatchTier, rhs: MatchTier) -> Bool {
            lhs.rawValue < rhs.rawValue
        }
    }

    let command: ConversationSlashCommand
    let tier: MatchTier
    let matchedAlias: String?

    var id: String { command.id }
}

enum SlashCommandMatcher {
    private static let javascriptWhitespace = CharacterSet(charactersIn:
        "\u{0009}\u{000A}\u{000B}\u{000C}\u{000D}\u{0020}\u{00A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}"
    )

    static func isGoalClear(_ raw: String) -> Bool {
        let text = raw.trimmingCharacters(in: javascriptWhitespace)
        guard let boundary = text.unicodeScalars.firstIndex(where: javascriptWhitespace.contains),
              text[..<boundary] == "/goal" else { return false }
        let argument = text[boundary...].trimmingCharacters(in: javascriptWhitespace).lowercased()
        switch argument {
        case "clear", "stop", "off", "reset", "none", "cancel": return true
        default: return false
        }
    }

    static func exactCommand(
        in text: String,
        catalog: [ConversationSlashCommand]
    ) -> ConversationSlashCommand? {
        guard let token = commandToken(in: text) else { return nil }
        return catalog.first(where: { $0.name == token })
            ?? catalog.first(where: { $0.aliases.contains(token) })
    }

    static func argumentHint(
        for text: String,
        catalog: [ConversationSlashCommand],
        cursor: Int? = nil
    ) -> String? {
        // A literal space completes an ASCII command
        // token. Tabs/newlines, a leading space, and cursor zero do not qualify.
        let bytes = Array(text.utf8)
        guard (cursor ?? text.count) > 0, bytes.first == 47, bytes.last == 32,
              let boundary = bytes.firstIndex(of: 32)
        else { return nil }
        let tokenBytes = bytes[1..<boundary]
        guard tokenBytes.allSatisfy({
            (65...90).contains($0) || (97...122).contains($0)
                || (48...57).contains($0) || [46, 58, 95, 45].contains($0)
        }) else { return nil }
        let token = String(decoding: tokenBytes, as: UTF8.self)
        guard
            let command = catalog.first(where: { $0.name == token })
                ?? catalog.first(where: { $0.aliases.contains(token) })
        else { return nil }

        let argumentsStart = boundary + 1
        if argumentsStart == bytes.count, let hint = command.argumentHint, !hint.isEmpty {
            if command.source == "bundled", command.name == "code-review" {
                return "[low|medium|high|xhigh|max] [<pr#>|<branch>|<path>]"
            }
            return hint
        }
        guard !command.argumentNames.isEmpty else { return nil }

        #if canImport(clientFFI)
            // Use the runtime's prompt argument grammar, including unfinished quotes.
            guard let count = slashCommandArgumentCount(args: String(decoding: bytes[argumentsStart...], as: UTF8.self)),
                  Int(count) < command.argumentNames.count else { return nil }
            return command.argumentNames.dropFirst(Int(count)).map { "[\($0)]" }.joined(separator: " ")
        #else
            return nil
        #endif
    }

    static func suggestions(
        for text: String,
        catalog: [ConversationSlashCommand]
    ) -> [SlashCommandSuggestion] {
        guard let token = commandToken(in: text), !hasArgumentBoundary(in: text) else {
            return []
        }

        if token.isEmpty {
            return catalog
                .filter { !$0.hidden }
                .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                .map {
                    SlashCommandSuggestion(command: $0, tier: .namePrefix, matchedAlias: nil)
                }
        }

        return catalog.compactMap { command in
            let exactAlias = command.matchedAlias(for: token)
            if command.hidden && command.name != token && exactAlias == nil { return nil }
            let tier: SlashCommandSuggestion.MatchTier?

            if command.name == token {
                tier = .exactName
            } else if exactAlias != nil {
                tier = .exactAlias
            } else if command.name.hasPrefix(token) {
                tier = .namePrefix
            } else if let alias = command.aliases.first(where: { $0.hasPrefix(token) }) {
                return makeSuggestion(command: command, tier: .aliasPrefix, matchedAlias: alias)
            } else if command.name.localizedStandardContains(token) {
                tier = .fuzzyName
            } else if searchableText(for: command).localizedStandardContains(token) {
                tier = .fuzzyDescription
            } else {
                tier = nil
            }

            guard let tier else { return nil }
            return SlashCommandSuggestion(command: command, tier: tier, matchedAlias: exactAlias)
        }
        .sorted { lhs, rhs in
            if lhs.tier != rhs.tier { return lhs.tier < rhs.tier }
            return lhs.command.name.localizedStandardCompare(rhs.command.name) == .orderedAscending
        }
    }

    static func shouldAcceptSuggestion(
        for text: String,
        catalog: [ConversationSlashCommand]
    ) -> Bool {
        guard text.first == "/" else { return false }
        guard !hasArgumentBoundary(in: text) else { return false }
        return exactCommand(in: text, catalog: catalog) == nil
    }

    static func completedInput(for command: ConversationSlashCommand, in text: String) -> String {
        let matchedAlias = suggestions(for: text, catalog: [command]).first?.matchedAlias
        return "/\(matchedAlias ?? command.name) "
    }

    static func commandToken(in text: String) -> String? {
        guard text.first == "/" else { return nil }
        let commandSlice = text.dropFirst().prefix { !$0.isWhitespace && !$0.isNewline }
        return String(commandSlice)
    }

    static func hasArgumentBoundary(in text: String) -> Bool {
        guard text.first == "/" else { return false }
        return text.dropFirst().contains(where: { $0.isWhitespace || $0.isNewline })
    }

    private static func searchableText(for command: ConversationSlashCommand) -> String {
        [command.description, command.menuDescription, command.aliases.joined(separator: " ")]
            .compactMap { $0 }
            .joined(separator: " ")
    }

    private static func makeSuggestion(
        command: ConversationSlashCommand,
        tier: SlashCommandSuggestion.MatchTier,
        matchedAlias: String?
    ) -> SlashCommandSuggestion {
        SlashCommandSuggestion(
            command: command,
            tier: tier,
            matchedAlias: matchedAlias
        )
    }
}

struct SlashCommandSuggestionPanel: View {
    @Environment(\.theme) private var t
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let suggestions: [SlashCommandSuggestion]
    let isLoading: Bool
    let selectedID: String?
    let onSelect: (ConversationSlashCommand) -> Void

    var body: some View {
        Group {
            if isLoading {
                HStack(spacing: 8) {
                    ProgressView()
                        .tint(t.accent)
                    Text(String(localized: "skills_loading_state"))
                        .font(.subheadline)
                        .foregroundStyle(t.text3)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            } else if !suggestions.isEmpty {
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(suggestions) { suggestion in
                            suggestionButton(suggestion)
                        }
                    }
                    .padding(6)
                }
                // A ScrollView has no useful intrinsic height. With only a
                // max-height constraint, the chat/composer VStack can compress
                // it to almost zero as soon as the keyboard appears. Give the
                // palette an explicit, content-aware viewport so several rows
                // remain visible while longer catalogs still scroll.
                .frame(height: suggestionListHeight)
                .layoutPriority(1)
                .scrollIndicators(.visible)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("composer.slash-command-list")
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .background(t.windowBg)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("slash_commands_title")
    }

    private var suggestionListHeight: CGFloat {
        let rowHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 112 : 76
        let minimumHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 280 : 240
        let maximumHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 420 : 360
        let contentHeight = CGFloat(suggestions.count) * rowHeight + 12
        return min(max(contentHeight, minimumHeight), maximumHeight)
    }

    private func suggestionButton(_ suggestion: SlashCommandSuggestion) -> some View {
        let command = suggestion.command
        let isSelected = selectedID == command.id
        let description = command.menuDescription ?? command.description

        return Button {
            onSelect(command)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(command.canonicalTrigger)
                            .font(.body.monospaced().weight(.semibold))
                            .foregroundStyle(t.text)
                        if let matchedAlias = suggestion.matchedAlias, matchedAlias != command.name {
                            Text("/\(matchedAlias)")
                                .font(.caption.monospaced())
                                .foregroundStyle(isSelected ? t.text2 : t.text3)
                        }
                    }
                    if !description.isEmpty {
                        Text(description)
                            .font(.subheadline)
                            .foregroundStyle(t.text3)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    Text(SlashMessagePlacement.forCommand(command).label)
                        .font(.caption2)
                        .foregroundStyle(t.text3)
                }
                Spacer(minLength: 0)
                if let hint = command.argumentHint,
                   !hint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(hint)
                        .font(.caption.monospaced())
                        .foregroundStyle(t.text)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(isSelected ? t.surfaceActive : t.surface)
            .clipShape(.rect(cornerRadius: 12))
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .stroke(t.borderStrong, lineWidth: 0.5)
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(commandAccessibilityLabel(command))
        .accessibilityHint("slash_command_select_hint")
        .accessibilityIdentifier("composer.slash-command.\(command.id)")
    }

    private func commandAccessibilityLabel(_ command: ConversationSlashCommand) -> String {
        let description = command.menuDescription ?? command.description
        let aliases = command.aliases.isEmpty
            ? ""
            : String(localized: "slash_command_aliases") + ": " + command.aliases.joined(separator: ", ")
        return [command.canonicalTrigger, description, aliases, SlashMessagePlacement.forCommand(command).label]
            .filter { !$0.isEmpty }
            .joined(separator: ", ")
    }
}

struct ConversationCommandOutput: Identifiable, Equatable {
    let id: String
    let command: String
    let text: String
    let isError: Bool
}

struct SlashCommandOutputCard: View {
    @Environment(\.theme) private var t

    let output: ConversationCommandOutput

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                LXIcon(
                    name: output.isError ? .warning : .workflow,
                    size: 12,
                    color: output.isError ? t.danger : t.accent,
                    stroke: 1.8
                )
                Text(output.command)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(t.text)
                    .textSelection(.enabled)
                Spacer(minLength: 0)
            }

            if !output.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(output.text)
                    .font(.footnote)
                    .foregroundStyle(output.isError ? t.danger : t.text2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background((output.isError ? t.danger.tint(0.08) : t.surface.opacity(0.72)))
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay {
            RoundedRectangle(cornerRadius: 14)
                .stroke((output.isError ? t.danger : t.borderStrong).opacity(0.45), lineWidth: 0.5)
        }
        .padding(.bottom, 14)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("slash_command_output_title")
        .accessibilityIdentifier("conversation.slash-command-output")
    }
}

/// A non-modal utility result attached to the composer; it never enters history.
struct SlashCommandResultPanel: View {
    @Environment(\.theme) private var t
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast
    let output: ConversationCommandOutput
    let onClose: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(output.command.isEmpty ? String(localized: "slash_command_output_title") : output.command)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(t.text)
                    .lineLimit(2)
                Spacer(minLength: 0)
                Button(action: onClose) {
                    LXIcon(name: .x, size: 16, color: t.text3)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                    .buttonStyle(.plain)
                    .accessibilityLabel("common_close")
            }
            .padding(.leading, 14).padding(.trailing, 4)
            ScrollView {
                Text(output.text)
                    .font(.footnote)
                    .foregroundStyle(output.isError ? t.danger : t.text2)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14).padding(.vertical, 8)
            }
            .frame(maxHeight: 180)
            .fixedSize(horizontal: false, vertical: true)
            Text(String(localized: "slash_result_temporary"))
                .font(.caption2).foregroundStyle(t.text3)
                .padding(14)
        }
        .background {
            let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
            if reduceTransparency || contrast == .increased { shape.fill(t.composerBg) }
            else { shape.fill(.regularMaterial) }
        }
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(t.borderStrong, lineWidth: contrast == .increased ? 1 : 0.5) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer.command-result")
        .accessibilityAction(.escape, onClose)
    }
}
