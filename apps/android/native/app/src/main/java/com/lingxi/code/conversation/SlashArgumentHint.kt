package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.slashCommandArgumentCount
import com.lingxi.code.bindings.client.SlashCommandDto
import com.lingxi.code.BuildConfig

internal fun unavailableFusionCommand(text: String): Boolean =
    !BuildConfig.FUSION_AVAILABLE && text.trimStart().takeWhile { !it.isWhitespace() }.equals("/fusion", ignoreCase = true)

/** Presentation metadata stays independent from native FFI loading in the editor. */
data class ConversationSlashCommand(
    val name: String,
    val aliases: List<String> = emptyList(),
    val argumentHint: String? = null,
    val argumentNames: List<String> = emptyList(),
    val description: String = "",
    val source: String = "builtin",
    val hidden: Boolean = false,
    val menuDescription: String? = null,
)

internal fun slashCatalog(
    commands: List<SlashCommandDto>,
    sideChat: Boolean = false,
    sideDescription: String? = null,
): List<ConversationSlashCommand> {
    val catalog = commands.mapNotNull { command ->
        val name = command.name.displayText()
        if (unavailableFusionCommand("/$name")) return@mapNotNull null
        if (sideChat && (name == "side" || command.source == "builtin" && name !in setOf("help", "model", "compact"))) {
            return@mapNotNull null
        }
        ConversationSlashCommand(
            name = name,
            aliases = command.aliases.map { it.displayText() },
            argumentHint = command.argumentHint?.displayText(),
            argumentNames = command.argumentNames.map { it.displayText() },
            description = command.description.displayText(),
            menuDescription = command.menuDescription,
            source = command.source,
            hidden = command.hidden,
        )
    }
    if (sideChat || sideDescription == null || catalog.any { it.name == "side" }) return catalog
    return catalog + ConversationSlashCommand("side", argumentHint = "[input]", description = sideDescription)
}

/** Local commands must never become queued model prompts while a turn owns the engine. */
internal fun slashMustWaitForTurn(raw: String, catalog: List<ConversationSlashCommand>): Boolean {
    if (!isSlashCommandLine(raw) || sideChatInput(raw) != null) return false
    val token = raw.substringAfter('/').takeWhile { !it.isWhitespace() && it != '\uFEFF' }
    if (token.equals("compact", ignoreCase = true)) return false // Dedicated compact rejection alert.
    if (isGoalClearCommand(raw)) {
        return catalog.any { it.source != "builtin" && (it.name == "goal" || "goal" in it.aliases) }
    }
    return catalog.any { it.name.equals(token, true) || it.aliases.any { alias -> alias.equals(token, true) } }
}

/** Claude Code's suffix is a display hint; it is never part of the sent draft. */
internal fun slashArgumentHint(
    draft: String,
    cursorOffset: Int,
    commands: List<ConversationSlashCommand>,
    argumentCount: (String) -> Int? = { slashCommandArgumentCount(it)?.toInt() },
): String? {
    if (cursorOffset <= 0 || !draft.startsWith('/') || !draft.endsWith(' ')) return null
    val separator = draft.indexOf(' ')
    if (separator < 0) return null
    val token = draft.substring(1, separator)
    if (!token.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in ".:_-" }) return null
    val command = commands.firstOrNull { it.name == token }
        ?: commands.firstOrNull { token in it.aliases }
        ?: return null
    if (separator == draft.lastIndex && !command.argumentHint.isNullOrEmpty()) {
        if (command.source == "bundled" && command.name == "code-review") {
            return "[low|medium|high|xhigh|max] [<pr#>|<branch>|<path>]"
        }
        return command.argumentHint
    }
    if (command.argumentNames.isEmpty()) return null
    val count = argumentCount(draft.substring(separator + 1)) ?: return null
    return command.argumentNames.drop(count).joinToString(" ") { "[$it]" }.takeIf { it.isNotEmpty() }
}

data class ConversationCommandOutput(val command: String, val text: String, val isError: Boolean)

/** Echo task controls immediately; unknown commands wait for TurnStarted. */
internal fun slashCommandEchoesRequest(raw: String): Boolean {
    val parts = raw.trim().split(Regex("\\s+"), limit = 2)
    val name = parts.firstOrNull()?.lowercase()
    val args = parts.getOrNull(1).orEmpty().trim()
    return name in setOf("/compact", "/goal", "/fusion") ||
        (name == "/plan" && args.isNotEmpty() && args !in setOf("open", "share"))
}

internal enum class SlashMessagePlacement { Messages, Temporary, Conditional }
internal fun ConversationSlashCommand.messagePlacement(): SlashMessagePlacement {
    if (source != "builtin") return SlashMessagePlacement.Conditional
    return when (name.lowercase()) {
        "compact", "goal", "fusion", "init", "insights", "security-review", "team-onboarding" -> SlashMessagePlacement.Messages
        "help", "status", "usage", "cost", "stats", "recap", "context", "doctor", "model", "permissions", "effort", "fast", "theme", "config", "copy", "clear", "resume", "agents", "mcp", "skills", "tasks", "hooks", "files", "export", "rename", "reload-skills", "reload-plugins", "autocompact", "brief", "diff", "output-style", "powerup", "stop" -> SlashMessagePlacement.Temporary
        "add-dir", "cd", "plugin", "auto-mode-setup", "ide", "keybindings", "release-notes",
        "skill-doctor", "stickers" -> SlashMessagePlacement.Temporary
        else -> SlashMessagePlacement.Conditional
    }
}

/** The token being completed is the last line's leading slash, never a path. */
internal fun slashSuggestionQuery(raw: String): String? {
    val line = raw.substringAfterLast('\n').trimStart(' ', '\t')
    if (!line.startsWith('/') || line.length > 129) return null
    return line.drop(1).takeUnless { query -> query.any { it.isWhitespace() || it == '\uFEFF' || it == '/' } }
}

internal fun completedSlashDraft(raw: String, command: ConversationSlashCommand): String {
    val query = slashSuggestionQuery(raw) ?: return raw
    val trigger = command.aliases.firstOrNull { it.equals(query, ignoreCase = true) } ?: command.name
    return raw.dropLast(query.length) + trigger + " "
}

internal fun slashCommandSuggestions(raw: String, commands: List<ConversationSlashCommand>): List<ConversationSlashCommand> {
    val query = slashSuggestionQuery(raw)?.lowercase() ?: return emptyList()
    return commands.mapNotNull { command ->
        val name = command.name.lowercase()
        val score = when {
            query.isNotEmpty() && name == query -> 0
            query.isNotEmpty() && command.aliases.any { it.equals(query, true) } -> 1
            command.hidden -> return@mapNotNull null
            name.startsWith(query) -> 2
            command.aliases.any { it.startsWith(query, true) } -> 3
            name.contains(query) -> 4
            command.description.contains(query, true) || command.menuDescription?.contains(query, true) == true -> 5
            command.source.contains(query, true) -> 6
            else -> return@mapNotNull null
        }
        command to score
    }.sortedWith(compareBy<Pair<ConversationSlashCommand, Int>> { it.second }
        .thenBy { if (query.isEmpty()) 0 else it.first.name.length }
        .thenBy { it.first.name.lowercase() })
        .distinctBy { it.first.name.lowercase() }.take(100).map { it.first }
}

enum class ComposerControlCommand(val usage: String? = null) {
    Model, Effort, Permissions, FastOn, FastOff, FastToggle,
    Settings, Plugins, Appearance, Dark, Light, System, Help, Copy,
    HelpUsage("/help"), CopyUsage("/copy"), SettingsUsage("/config"), PluginsUsage("/plugin"),
    ThemeUsage("/theme [dark|light|system]"),
}

internal fun latestAssistantReply(messages: List<com.lingxi.code.model.Message>): String? =
    messages.lastOrNull { it.role == com.lingxi.code.model.Role.Ai && it.loopWakeupStreak == null && it.text.isNotBlank() }?.text

internal fun slashHelp(catalog: List<ConversationSlashCommand>): String =
    slashCommandSuggestions("/", catalog).joinToString("\n") { command ->
        "/${command.name}  ${command.menuDescription ?: command.description}".trimEnd()
    }

/** Utility commands run on an explicit Send action, never on text change or selection. */
internal fun executeComposerUtility(
    command: ComposerControlCommand,
    raw: String,
    state: ChatState,
    string: (Int) -> String,
    copy: (String) -> Unit,
    openSettings: (String) -> Unit,
    setTheme: (com.lingxi.code.theme.ThemeMode) -> Unit,
    showResult: (ConversationCommandOutput) -> Unit,
): Boolean {
    if (!state.sessionReady || state.sessionTransitioning || state.isStreaming ||
        composerControlCommand(raw, state.slashCommands) != command) return false
    fun result(text: String, failed: Boolean = false) =
        showResult(ConversationCommandOutput(raw.trim().takeWhile { !it.isWhitespace() }, text, failed))
    val usage = command.usage
    if (usage != null) {
        result(string(com.lingxi.code.R.string.chat_command_usage) + " " + usage, true)
        return false
    }
    when (command) {
        ComposerControlCommand.Copy -> {
            val reply = latestAssistantReply(state.messages)
            if (reply == null) result(string(com.lingxi.code.R.string.chat_copy_no_reply), true)
            else {
                val copied = runCatching { copy(reply) }.isSuccess
                result(string(if (copied) com.lingxi.code.R.string.chat_message_copied else com.lingxi.code.R.string.chat_copy_failed), !copied)
            }
        }
        ComposerControlCommand.Help -> result(slashHelp(state.slashCommands))
        ComposerControlCommand.Settings -> openSettings(com.lingxi.code.settings.SettingsRoutes.MAIN)
        ComposerControlCommand.Appearance -> openSettings(com.lingxi.code.settings.SettingsRoutes.APPEARANCE)
        ComposerControlCommand.Plugins -> openSettings(com.lingxi.code.settings.SettingsRoutes.PLUGINS)
        ComposerControlCommand.Dark -> setTheme(com.lingxi.code.theme.ThemeMode.Dark)
        ComposerControlCommand.Light -> setTheme(com.lingxi.code.theme.ThemeMode.Light)
        ComposerControlCommand.System -> setTheme(com.lingxi.code.theme.ThemeMode.System)
        else -> return false
    }
    return true
}

/** A project, plugin or MCP entry shadowing a native control always goes to the engine. */
internal fun composerControlCommand(raw: String, commands: List<ConversationSlashCommand>): ComposerControlCommand? {
    val text = raw.trim()
    if (!text.startsWith('/')) return null
    val token = text.drop(1).takeWhile { !it.isWhitespace() }
    val args = text.drop(token.length + 1).trim()
    if (args == "(MCP)" || (args.startsWith("(MCP)") && args.getOrNull(5)?.isWhitespace() == true)) return null
    val matches = commands.filter { it.name.equals(token, true) || it.aliases.any { alias -> alias.equals(token, true) } }
    if (matches.any { it.source != "builtin" }) return null
    return when (matches.firstOrNull()?.name) {
        "model" -> ComposerControlCommand.Model.takeIf { args.isEmpty() }
        "effort" -> ComposerControlCommand.Effort.takeIf { args.isEmpty() }
        "permissions" -> ComposerControlCommand.Permissions.takeIf { args.isEmpty() }
        "copy" -> if (args.isEmpty()) ComposerControlCommand.Copy else ComposerControlCommand.CopyUsage
        "help" -> if (args.isEmpty()) ComposerControlCommand.Help else ComposerControlCommand.HelpUsage
        "config" -> if (args.isEmpty()) ComposerControlCommand.Settings else ComposerControlCommand.SettingsUsage
        "plugin" -> if (args.isEmpty()) ComposerControlCommand.Plugins else ComposerControlCommand.PluginsUsage
        "theme" -> when (args) {
            "" -> ComposerControlCommand.Appearance
            "light" -> ComposerControlCommand.Light
            "dark" -> ComposerControlCommand.Dark
            "system" -> ComposerControlCommand.System
            else -> ComposerControlCommand.ThemeUsage
        }
        "fast" -> when (args) {
            "" -> ComposerControlCommand.FastToggle
            "on" -> ComposerControlCommand.FastOn
            "off" -> ComposerControlCommand.FastOff
            else -> null
        }
        else -> null
    }
}
