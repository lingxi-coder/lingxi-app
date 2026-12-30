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
        case "add-dir", "cd", "plugin", "auto-mode-setup", "ide", "keybindings", "release-notes", "skill-doctor", "stickers": return .temporary
        case "help", "status", "usage", "cost", "stats", "recap", "context", "doctor", "model", "permissions", "effort", "fast", "theme", "config", "copy", "clear", "resume", "agents", "mcp", "skills", "tasks", "hooks", "files", "export", "rename", "reload-skills", "reload-plugins", "autocompact", "brief", "diff", "output-style", "powerup", "stop": return .temporary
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
        case source = 6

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

    enum ControlCommand: Equatable {
        case model, effort, permissions, fast(Bool?)
        case copy, help, settings, appearance, plugins, theme(String), usage(String)
    }

    static func latestAssistantReply(_ messages: [Message]) -> String? {
        messages.last {
            $0.role == .ai && $0.loopWakeupStreak == nil && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }?.text
    }

    static func help(_ catalog: [ConversationSlashCommand]) -> String {
        suggestions(for: "/", catalog: catalog).map { row in
            let description = row.command.menuDescription ?? row.command.description
            return description.isEmpty ? row.command.canonicalTrigger : "\(row.command.canonicalTrigger)  \(description)"
        }.joined(separator: "\n")
    }

    /// These actions are initiated only by the foreground composer's Send action.
    static func runUtility(
        _ command: ControlCommand, raw: String, messages: [Message], catalog: [ConversationSlashCommand],
        copy: (String) throws -> Void, openSettings: (SettingsPage) -> Void, setTheme: (String) -> Void,
        showResult: (ConversationCommandOutput) -> Void
    ) -> Bool {
        guard controlCommand(for: raw, catalog: catalog) == command else { return false }
        func result(_ text: String, failed: Bool = false) {
            let token = raw.split(maxSplits: 1, whereSeparator: \.isWhitespace).first.map(String.init) ?? "/"
            showResult(ConversationCommandOutput(id: UUID().uuidString, command: token, text: text, isError: failed))
        }
        switch command {
        case .copy:
            guard let reply = latestAssistantReply(messages) else {
                result(String(localized: "chat_copy_no_reply"), failed: true)
                return true
            }
            do {
                try copy(reply)
                result(String(localized: "chat_message_copied"))
            } catch {
                result(String(localized: "chat_copy_failed"), failed: true)
            }
        case .help: result(help(catalog))
        case .settings: openSettings(.main)
        case .appearance: openSettings(.appearance)
        case .plugins: openSettings(.plugins)
        case let .theme(value): setTheme(value)
        case let .usage(usage):
            result(String(localized: "chat_command_usage") + " " + usage, failed: true)
            return false
        default: return false
        }
        return true
    }

    /// Honor commands and aliases supplied by plugins, projects and MCP before opening a picker.
    static func controlCommand(for text: String, catalog: [ConversationSlashCommand]) -> ControlCommand? {
        let input = text.trimmingCharacters(in: javascriptWhitespace)
        guard let token = commandToken(in: input)?.lowercased() else { return nil }
        let matches = catalog.filter { command in
            command.name.lowercased() == token || command.aliases.contains { $0.lowercased() == token }
        }
        guard !matches.contains(where: { $0.source != "builtin" }), let name = matches.first?.name else { return nil }
        let args = input.drop(while: { !$0.isWhitespace }).trimmingCharacters(in: javascriptWhitespace)
        guard args.split(maxSplits: 1, whereSeparator: \.isWhitespace).first != "(MCP)" else { return nil }
        switch (name, args) {
        case ("model", ""): return .model
        case ("effort", ""): return .effort
        case ("permissions", ""): return .permissions
        case ("copy", ""): return .copy
        case ("help", ""): return .help
        case ("config", ""): return .settings
        case ("plugin", ""): return .plugins
        case ("theme", ""): return .appearance
        case ("theme", "dark"), ("theme", "light"), ("theme", "system"): return .theme(args)
        case ("theme", _): return .usage("/theme [dark|light|system]")
        case ("copy", _), ("help", _), ("config", _), ("plugin", _): return .usage("/\(name)")
        case ("fast", ""): return .fast(nil)
        case ("fast", "on"): return .fast(true)
        case ("fast", "off"): return .fast(false)
        default: return nil
        }
    }

    static func suggestionQuery(in text: String) -> String? {
        let line = text.suffix(from: text.lastIndex(where: { $0 == "\n" || $0 == "\r\n" }).map {
            text.index(after: $0)
        } ?? text.startIndex).drop(while: { $0 == " " || $0 == "\t" })
        guard line.first == "/", line.utf16.count <= 129 else { return nil }
        let token = line.dropFirst()
        guard !token.unicodeScalars.contains(where: { javascriptWhitespace.contains($0) || $0 == "/" }) else { return nil }
        return String(token)
    }

    static func suggestions(
        for text: String,
        catalog: [ConversationSlashCommand]
    ) -> [SlashCommandSuggestion] {
        guard let token = suggestionQuery(in: text)?.lowercased() else { return [] }
        let ranked = catalog.compactMap { command -> SlashCommandSuggestion? in
            let name = command.name.lowercased()
            var alias: String?
            let tier: SlashCommandSuggestion.MatchTier
            if !token.isEmpty && name == token {
                tier = .exactName
            } else if !token.isEmpty, let exact = command.aliases.first(where: { $0.lowercased() == token }) {
                tier = .exactAlias
                alias = exact
            } else if command.hidden {
                return nil
            } else if token.isEmpty || name.hasPrefix(token) {
                tier = .namePrefix
            } else if let prefix = command.aliases.first(where: { $0.lowercased().hasPrefix(token) }) {
                tier = .aliasPrefix
                alias = prefix
            } else if name.contains(token) {
                tier = .fuzzyName
            } else if command.description.lowercased().contains(token)
                        || command.menuDescription?.lowercased().contains(token) == true {
                tier = .fuzzyDescription
            } else if command.source.lowercased().contains(token) {
                tier = .source
            } else {
                return nil
            }
            return SlashCommandSuggestion(command: command, tier: tier, matchedAlias: alias)
        }.sorted { lhs, rhs in
            if lhs.tier != rhs.tier { return lhs.tier < rhs.tier }
            if !token.isEmpty, lhs.command.name.utf16.count != rhs.command.name.utf16.count {
                return lhs.command.name.utf16.count < rhs.command.name.utf16.count
            }
            return lhs.command.name.localizedCaseInsensitiveCompare(rhs.command.name) == .orderedAscending
        }
        // Lossy display strings may represent distinct engine UTF-16 identities.
        var seen = Set<[UInt16]>()
        return Array(ranked.filter { row in
            if let raw = row.command.sourceNameCodeUnits, !raw.elementsEqual(row.command.name.utf16) {
                return seen.insert(raw).inserted
            }
            return seen.insert(Array(row.command.name.lowercased().utf16)).inserted
        }.prefix(100))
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
        guard let token = suggestionQuery(in: text) else { return text }
        let alias = command.aliases.first { $0.lowercased() == token.lowercased() }
        return String(text.dropLast(token.count)) + (alias ?? command.name) + " "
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
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 2) {
                            ForEach(suggestions) { suggestion in
                                suggestionButton(suggestion).id(suggestion.id)
                            }
                        }
                        .padding(6)
                    }
                    .onChange(of: selectedID) { _, id in
                        if let id { proxy.scrollTo(id) }
                    }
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
                    name: output.isError ? .warning : .branch,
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

// MARK: - Composer references

struct ComposerMention: Equatable, Identifiable, Sendable {
    enum Kind: String, Sendable { case files, attach, goal, plan, plugin, skill, file }
    let kind: Kind
    let name: String
    var target = ""
    var detail = ""
    var enabled = true
    var id: String { kind.rawValue + ":" + target }

    func matches(_ query: String) -> Bool {
        query.isEmpty || name.localizedCaseInsensitiveContains(query) || detail.localizedCaseInsensitiveContains(query)
    }

    static func valid(_ value: String, limit: Int = 4096) -> Bool {
        value.utf16.count <= limit && !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !value.utf16.contains { $0 < 32 || $0 == 127 }
    }

    private static func permitted(_ name: String) -> Bool {
        if DistributionFeatures.localApps { return true }
        let key = name.lowercased().prefix { !"@:?".contains($0) }
        return !["local-app-builder", "local-app", "localapp"].contains(String(key))
    }

    static func catalog(plugins: String?, skills: [(String, String)], metadata: String?) -> [Self] {
        // enabled_json is configuration-admin's effective enabledPlugins map.
        let catalog = PluginCatalog.parse(plugins)
        var result = [Self]()
        for plugin in catalog.installed where catalog.isEnabled(plugin) && valid(plugin.id) && permitted(plugin.id) {
            guard let label = [plugin.displayName, plugin.name, plugin.id].first(where: { valid($0, limit: 512) }) else { continue }
            result.append(Self(kind: .plugin, name: label, target: plugin.id,
                               detail: valid(plugin.description) ? plugin.description : plugin.id))
        }
        var details = [String: String]()
        for row in metadata.flatMap(SkillAdminCatalog.parse)?.entries ?? [] {
            guard let directory = row.modelDirectory, details[directory] == nil else { continue }
            details[directory] = [row.description, row.whenToUse].compactMap { $0 }
                .first { valid($0) } ?? directory
        }
        // The admin catalog includes inactive skills. Use it only to enrich the discovered listing.
        for (name, directory) in skills where valid(name, limit: 512) && valid(directory) && permitted(name) {
            var path = directory
            while path.last == "/" || path.last == "\\" { path.removeLast() }
            let target = path + "/SKILL.md"
            guard valid(target) else { continue }
            result.append(Self(kind: .skill, name: name, target: target, detail: details[directory] ?? directory))
        }
        var seen = Set<String>()
        return result.filter { seen.insert($0.id).inserted }
    }

    /// URLSearchParams on Desktop uses form encoding, including '+' for spaces.
    private static func encoded(_ value: String) -> String {
        value.utf8.map { byte in
            switch byte {
            case 65...90, 97...122, 48...57, 42, 45, 46, 95: return String(UnicodeScalar(byte))
            case 32: return "+"
            default: return String(format: "%%%02X", byte)
            }
        }.joined()
    }

    static func escaped(_ value: String) -> String {
        value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
    }

    var markdown: String {
        let label = name.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "[", with: "\\[").replacingOccurrences(of: "]", with: "\\]")
        let url = "lingxi-mention://\(kind.rawValue)?name=\(Self.encoded(name))&target=\(Self.encoded(target))"
        return "[@\(label)](\(url) \"\(Self.escaped(target))\")"
    }
}

/// UIKit, Android and Desktop all express the edited span in UTF-16 code units.
struct ActiveComposerMention: Equatable {
    let start: Int
    let end: Int
    let query: String

    private static func space(_ unit: UInt16) -> Bool {
        unit == 0x200b || unit == 0xfeff || UnicodeScalar(unit).map(CharacterSet.whitespacesAndNewlines.contains) == true
    }

    static func find(in text: String, caret: Int) -> Self? {
        let units = Array(text.utf16)
        guard caret > 0, caret <= units.count else { return nil }
        for offset in stride(from: caret - 1, through: 0, by: -1) where units[offset] == 64 {
            guard offset == 0 || space(units[offset - 1]) || [40, 91, 123].contains(units[offset - 1]) else { continue }
            if offset + 1 < units.count, units[offset + 1] == 34 {
                var parts = [UInt16](), index = offset + 2
                while index < caret {
                    guard ![34, 10, 13].contains(units[index]) else { return nil }
                    if units[index] == 92, index + 1 < caret { index += 1 }
                    parts.append(units[index])
                    index += 1
                }
                let query = String(decoding: parts, as: UTF16.self)
                index = caret
                while index < units.count, units[index] != 10, units[index] != 13 {
                    if units[index] == 34 { return Self(start: offset, end: index + 1, query: query) }
                    index += units[index] == 92 ? 2 : 1
                }
                return Self(start: offset, end: caret, query: query)
            }
            let parts = units[(offset + 1)..<caret]
            guard !parts.contains(where: { space($0) || $0 == 34 || $0 == 64 }) else { return nil }
            var end = caret
            while end < units.count, !space(units[end]), ![41, 93, 125].contains(units[end]) { end += 1 }
            return Self(start: offset, end: end, query: String(decoding: parts, as: UTF16.self))
        }
        return nil
    }

    /// Only a complete leading line of @tokens is an existing attachment block.
    private static func fileTokens(_ units: [UInt16]) -> ([String], Int) {
        guard units.first == 64 else { return ([], 0) }
        var result = [String](), index = 0
        while index < units.count {
            let token = index
            guard units[index] == 64, index + 1 < units.count else { return ([], 0) }
            index += 1
            if units[index] == 34 {
                index += 1
                while index < units.count && units[index] != 34 {
                    index += units[index] == 92 ? 2 : 1
                }
                guard index < units.count, index > token + 2 else { return ([], 0) }
                index += 1
            } else {
                while index < units.count && !space(units[index]) { index += 1 }
                guard index > token + 1 else { return ([], 0) }
            }
            result.append(String(decoding: units[token..<index], as: UTF16.self))
            guard index == units.count || space(units[index]) else { return ([], 0) }
            while index < units.count && space(units[index]) {
                if units[index] == 10, index + 1 < units.count, units[index + 1] == 10 { return (result, index + 2) }
                index += 1
            }
        }
        return (result, index)
    }

    /// Edit the source buffer as well as the display text, preserving unpaired UTF-16 in untouched regions.
    func insert(_ row: ComposerMention, in units: [UInt16]) -> (units: [UInt16], caret: Int) {
        var edited = units
        edited.removeSubrange(start..<end)
        switch row.kind {
        case .file:
            let token = row.target.contains(where: \.isWhitespace) || row.target.first == "\""
                ? "@\"\(ComposerMention.escaped(row.target))\"" : "@\(row.target)"
            let (tokens, offset) = Self.fileTokens(edited)
            var seen = Set<String>()
            let header = (tokens + [token]).filter { seen.insert($0).inserted }.joined(separator: " ") + "\n\n"
            var first = offset
            while first < edited.count && Self.space(edited[first]) { first += 1 }
            return (Array(header.utf16) + edited.dropFirst(first), header.utf16.count + max(0, start - first))
        case .skill, .plugin:
            if String(decoding: edited, as: UTF16.self).contains(row.markdown) { return (edited, start) }
            let link = row.markdown + (end == units.count ? " " : "")
            edited.insert(contentsOf: link.utf16, at: start)
            return (edited, start + link.utf16.count)
        case .goal:
            let command = Array("/goal ".utf16) + edited.drop(while: Self.space)
            return (command, command.count)
        default:
            return (edited, start)
        }
    }
}

extension WorkspaceDirectoryRepository {
    func mentionFiles(cwd: String, query: String) throws -> [ComposerMention] {
        let root = try canonicalDirectory(cwd)
        var queue = [root], index = 0, remaining = 4096, result = [ComposerMention]()
        while index < queue.count && remaining > 0 {
            try Task.checkCancellation()
            let path = queue[index]
            index += 1
            guard path != paths.settingsPath, !path.hasPrefix(paths.settingsPath + "/"),
                  (try? canonicalDirectory(path)) == path,
                  let children = try? entries(at: path, includingHidden: false) else { continue }
            for entry in children {
                guard remaining > 0, result.count < 64 else { return result }
                remaining -= 1
                guard !entry.isSymbolicLink, ComposerMention.valid(entry.name, limit: 512),
                      entry.isDirectory || entry.version.map({ $0.mode & S_IFMT == S_IFREG }) == true else { continue }
                let target = String(entry.path.dropFirst(root.count + 1)) + (entry.isDirectory ? "/" : "")
                guard ComposerMention.valid(target) else { continue }
                if query.isEmpty || target.localizedCaseInsensitiveContains(query) {
                    result.append(ComposerMention(kind: .file, name: entry.name, target: target, detail: target))
                }
                if entry.isDirectory && !["node_modules", "target", "build"].contains(entry.name) { queue.append(entry.path) }
            }
        }
        return result
    }
}

struct ComposerMentionOwner: Equatable {
    let engine: ObjectIdentifier
    let epoch: UInt64
    let workspace: SessionWorkspaceState
}

struct ComposerMentionPanel: View {
    @Environment(\.theme) private var t
    let entries: [ComposerMention]
    let selectedID: String?
    let loading: Bool
    let onSelect: (ComposerMention) -> Void
    let onDismiss: () -> Void
    let search: Binding<String>?

    var body: some View {
        VStack(spacing: 2) {
            HStack {
                Text(String(localized: "composer_mentions_title")).font(.subheadline.weight(.semibold))
                Spacer()
                Button(action: onDismiss) {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }.accessibilityLabel(String(localized: "common_close"))
            }.foregroundStyle(t.text)
            if let search {
                TextField(String(localized: "composer_mentions_files"), text: search)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .textFieldStyle(.plain).padding(10)
                    .background(t.surfaceActive, in: RoundedRectangle(cornerRadius: 10))
                    .accessibilityIdentifier("composer.mentions.search")
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(entries) { item in
                            Button { onSelect(item) } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack {
                                        Text(verbatim: item.name).font(.subheadline.weight(.semibold)).foregroundStyle(t.text)
                                        Spacer()
                                        if let kind = groupLabel(item) {
                                            Text(kind).font(.caption).foregroundStyle(t.text3)
                                        }
                                    }.lineLimit(1)
                                    if !item.detail.isEmpty {
                                        Text(verbatim: item.detail).font(.caption).lineLimit(2).foregroundStyle(t.text3)
                                    }
                                }
                                .padding(.horizontal, 10).padding(.vertical, 7)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .background(item.id == selectedID ? t.surfaceActive : t.surface, in: RoundedRectangle(cornerRadius: 10))
                            }
                            .buttonStyle(.plain)
                            .disabled(!item.enabled)
                            .opacity(item.enabled ? 1 : 0.55)
                            .id(item.id)
                        }
                        if loading { ProgressView().padding(8) }
                        else if entries.isEmpty {
                            Text(String(localized: "composer_mentions_empty")).font(.subheadline).foregroundStyle(t.text3)
                        }
                    }
                }
                .onChange(of: selectedID) { _, id in if let id { proxy.scrollTo(id) } }
                .frame(height: min(218, max(52, CGFloat(entries.count) * 62)))
            }
        }
        .padding(.horizontal, 14)
        .background(t.windowBg)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer.mentions")
    }

    private func groupLabel(_ item: ComposerMention) -> String? {
        switch item.kind {
        case .plugin: return String(localized: "composer_mentions_plugins")
        case .skill: return String(localized: "settings_title_skills")
        case .file: return String(localized: "composer_mentions_files")
        default: return nil
        }
    }
}
