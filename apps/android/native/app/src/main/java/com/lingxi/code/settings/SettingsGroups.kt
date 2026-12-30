package com.lingxi.code.settings

import androidx.annotation.StringRes
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.model.ProviderKind

/**
 * The groups of the phone settings home: 账户卡片 + 分组 + 搜索 instead of the
 * desktop's sixteen-row list. A group page lists the existing settings pages
 * unchanged; nothing here adds or edits a page.
 *
 * A group with a [directRoute] has no list page of its own: the home row opens
 * that page straight away (the model hub and the voice page are pages, not
 * menus of one or two rows).
 */
internal enum class SettingsGroup(
    val key: String,
    @StringRes val title: Int,
    @StringRes val summary: Int,
    val icon: LXIconName,
    val directRoute: String? = null,
) {
    Models(
        "models", R.string.settings_group_models_hub, R.string.settings_group_models_hub_summary, LXIconName.Sparkle,
        directRoute = SettingsRoutes.providerList(ProviderKind.Llm.name),
    ),
    Voice(
        "voice", R.string.settings_group_voice, R.string.settings_group_voice_summary, LXIconName.Mic,
        directRoute = SettingsRoutes.VOICE,
    ),
    Connect("connect", R.string.settings_group_connect, R.string.settings_group_connect_summary, LXIconName.Plug,
        directRoute = SettingsRoutes.CONNECT),
    Modes("modes", R.string.settings_group_modes, R.string.settings_group_modes_summary, LXIconName.Branch),
    Phone("phone", R.string.settings_group_phone, R.string.settings_group_phone_summary, LXIconName.Terminal),
    General("general", R.string.settings_group_general, R.string.settings_group_general_summary, LXIconName.Cog),
    Data("data", R.string.settings_group_data, R.string.settings_group_data_summary, LXIconName.Folder),
    About("about", R.string.settings_group_about, R.string.settings_group_about_summary, LXIconName.Book),
    ;

    companion object {
        fun fromKey(key: String?): SettingsGroup? = entries.firstOrNull { it.key == key }
    }
}

/**
 * One settings page reachable from a group.
 *
 * [title] is the English page title; the UI localises it through [settingsLabel],
 * so the group page and the desktop navigation name a page the same way.
 * [keys] are extra search terms (the engine settings keys the page edits).
 */
internal data class SettingsGroupEntry(
    val group: SettingsGroup,
    val route: String,
    val title: String,
    val keys: List<String> = emptyList(),
)

internal val connectSearchKeys = listOf("IM connections", "IM 连接", "channels", "渠道", "Fakechat", "微信 · Weixin", "Telegram",
    "Slack", "Discord", "iMessage", "企业微信 · WeCom", "飞书", "Feishu", "Lark", "钉钉 · DingTalk", "WhatsApp Business",
    "Messenger", "Instagram", "LINE", "Viber", "Matrix", "Zulip")

internal val computerUseSearchKeys = listOf(
    "computer-use", "android_use", "accessibility", "app control", "phone control",
    "无障碍", "無障礙", "手机控制", "手機控制", "应用控制", "應用程式控制", "电脑操控", "电脑控制",
    "用户界面", "ユーザー補助", "アプリ操作", "접근성", "앱 제어",
)

internal val providerRoutingSearchKeys = listOf(
    "providers", "routing", "baseUrl", "models", "aliases", "fallback", "retry",
    "maxAttempts", "backoffMs", "providerRegion", "connections", "apiKeyEnv", "credentialIds",
)
internal val permissionSearchKeys = listOf("allow", "deny", "ask", "additionalDirectories", "defaultMode", "bypassPermissions")
internal val pluginSearchKeys = listOf("enabledPlugins", "pluginConfigs", "extraKnownMarketplaces", "marketplace")
internal val hookSearchKeys = listOf("ConfigChange", "PreToolUse", "PostToolUse")
internal val diagnosticsSearchKeys = listOf("settings.json", "logs", "doctor", "status", "export", "json")

internal val toolsAgentSearchKeys = listOf(
    "agents", "queue", "排队", "中断", "消息优先级",
    "Now", "Next", "Later", "pendingMessagePriority", "Pending messages", "待发送消息", "待傳送訊息",
    "送信待ちのメッセージ", "대기 중인 메시지", "promptSuggestionEnabled", "enabledTools", "thinking", "outputStyle",
    "modelOverrides", "disableAllHooks", "skipWebFetchPreflight", "disableArtifact", "disableAgentView",
    "alwaysThinkingEnabled", "showThinkingSummaries", "visionDelegationEnabled",
)

/**
 * Each settings page appears once in display order. Scheduled tasks live in the drawer.
 */
private val allEntries = listOf(
    SettingsGroupEntry(SettingsGroup.Models, SettingsRoutes.providerList(ProviderKind.Llm.name), "Models & providers", listOf("model", "llm", "provider", "vision")),
    SettingsGroupEntry(SettingsGroup.Models, SettingsRoutes.PROVIDER_ACCOUNTS, "Provider credentials", listOf("api key", "auth")),
    SettingsGroupEntry(SettingsGroup.Models, SettingsRoutes.CUSTOM_PROVIDERS, "Custom providers & routing", providerRoutingSearchKeys),
    SettingsGroupEntry(SettingsGroup.Models, SettingsRoutes.providerList(ProviderKind.Search.name), "Web search providers", listOf("search")),
    SettingsGroupEntry(SettingsGroup.Models, SettingsRoutes.providerList(ProviderKind.Fetch.name), "Web fetch providers", listOf("fetch")),

    SettingsGroupEntry(SettingsGroup.Voice, SettingsRoutes.VOICE, "Voice & audio", listOf("tts", "stt", "audio", "speech", "microphone")),
    SettingsGroupEntry(SettingsGroup.Connect, SettingsRoutes.CONNECT, "Connect", connectSearchKeys),

    SettingsGroupEntry(SettingsGroup.Modes, SettingsRoutes.ENGINE_SKILLS, "Skills", listOf("reload", "sync", "同步")),
    SettingsGroupEntry(SettingsGroup.Modes, SettingsRoutes.PLUGINS, "Plugins & marketplace", pluginSearchKeys),
    SettingsGroupEntry(SettingsGroup.Modes, SettingsRoutes.ENGINE_MCP, "MCP servers", listOf("mcpServers", "server", "服务器")),
    SettingsGroupEntry(SettingsGroup.Modes, SettingsRoutes.HOOKS, "Hooks", hookSearchKeys),
    SettingsGroupEntry(SettingsGroup.Modes, SettingsRoutes.TOOLS_AGENT, "Tools & agent behavior", toolsAgentSearchKeys),
    SettingsGroupEntry(SettingsGroup.Modes, SettingsRoutes.ENGINE_PERMISSIONS, "Permissions", permissionSearchKeys),
    SettingsGroupEntry(SettingsGroup.Modes, SettingsRoutes.PERMISSION_MODE, "Permission mode"),

    SettingsGroupEntry(SettingsGroup.Phone, SettingsRoutes.LINUX_RUNTIME, "Linux runtime", listOf("terminal", "rootfs")),
    SettingsGroupEntry(SettingsGroup.Phone, SettingsRoutes.COMPUTER_USE, "Computer use", computerUseSearchKeys),
    SettingsGroupEntry(SettingsGroup.Phone, SettingsRoutes.BROWSER, "Browser", listOf("browser", "浏览器", "瀏覽器", "chrome", "chromium", "edge", "brave", "firefox", "samsung", "computer use", "extension", "扩展")),
    SettingsGroupEntry(SettingsGroup.Phone, SettingsRoutes.TYPESCRIPT_LSP, "TypeScript language server", listOf("lsp")),

    SettingsGroupEntry(SettingsGroup.General, SettingsRoutes.APPEARANCE, "Appearance", listOf("theme", "dark", "light")),
    SettingsGroupEntry(SettingsGroup.General, SettingsRoutes.LANGUAGE, "Language"),
    SettingsGroupEntry(SettingsGroup.General, SettingsRoutes.NOTIFICATIONS, "Notifications", listOf("background")),
    SettingsGroupEntry(SettingsGroup.General, SettingsRoutes.INPUT, "Keyboard & input", listOf("keyboard")),

    SettingsGroupEntry(SettingsGroup.Data, SettingsRoutes.ARCHIVED, "Archived chats", listOf("restore")),
    SettingsGroupEntry(SettingsGroup.Data, SettingsRoutes.PROJECTS, "Projects & trust", listOf("trust")),
    SettingsGroupEntry(SettingsGroup.Data, SettingsRoutes.PRIVACY, "Data & privacy"),
    SettingsGroupEntry(SettingsGroup.Data, SettingsRoutes.DIAGNOSTICS, "Diagnostics", diagnosticsSearchKeys),

    SettingsGroupEntry(SettingsGroup.About, SettingsRoutes.ABOUT, "About", listOf("version")),
    SettingsGroupEntry(SettingsGroup.About, SettingsRoutes.OPEN_SOURCE, "Open-source licenses", listOf("licenses")),
)

/**
 * The pages to list. Computer use is dropped when the device cannot offer it,
 * exactly like the device-capabilities page did before the regrouping.
 */
internal fun settingsGroupEntries(computerUseAvailable: Boolean): List<SettingsGroupEntry> =
    allEntries.filter { it.route != SettingsRoutes.COMPUTER_USE || computerUseAvailable }

/**
 * Case-insensitive search over the localised title, the English title, the
 * group's own name and the entry's search keys. A blank [query] keeps
 * everything. Pure: the caller resolves the localised labels.
 */
internal fun searchSettingsEntries(
    entries: List<SettingsGroupEntry>,
    query: String,
    labelOf: (SettingsGroupEntry) -> String,
    groupLabelOf: (SettingsGroup) -> String,
): List<SettingsGroupEntry> {
    val needle = query.trim()
    if (needle.isEmpty()) return entries
    return entries.filter { entry ->
        labelOf(entry).contains(needle, ignoreCase = true) ||
            entry.title.contains(needle, ignoreCase = true) ||
            groupLabelOf(entry.group).contains(needle, ignoreCase = true) ||
            entry.keys.any { it.contains(needle, ignoreCase = true) }
    }
}
