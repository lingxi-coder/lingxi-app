package com.lingxi.code.settings

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.lingxi.code.computeruse.ComputerUseFeatureProvider
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.lingxiOutlinedColors

data class DesktopSettingsEntry(val route: String, val title: String, val group: String, val keys: List<String> = emptyList())
val desktopSettingsEntries = listOf(
    DesktopSettingsEntry(SettingsRoutes.GENERAL, "General", "Personal", listOf("language", "notifications", "input")),
    DesktopSettingsEntry(SettingsRoutes.ACCOUNT, "Account", "Personal"),
    DesktopSettingsEntry(SettingsRoutes.APPEARANCE, "Appearance", "Personal", listOf("theme", "dark", "light")),
    DesktopSettingsEntry(SettingsRoutes.VOICE, "Voice", "Personal", listOf("tts", "stt", "audio")),
    DesktopSettingsEntry(SettingsRoutes.ARCHIVED, "Archived chats", "Personal", listOf("restore")),
    DesktopSettingsEntry(SettingsRoutes.PROJECTS, "Projects & trust", "Personal"),
    DesktopSettingsEntry(SettingsRoutes.CONNECT, "Connect", "Personal", connectSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.PROVIDER_ACCOUNTS, "Provider credentials", "Models & services", listOf("api key", "auth")),
    DesktopSettingsEntry(SettingsRoutes.CUSTOM_PROVIDERS, "Custom providers & routing", "Models & services", listOf("providers", "aliases", "fallback", "retry")),
    DesktopSettingsEntry(SettingsRoutes.ENGINE_PERMISSIONS, "Permissions", "Coding", listOf("allow", "deny", "ask")),
    DesktopSettingsEntry(SettingsRoutes.COMPUTER_USE, "Computer use", "Coding", computerUseSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.BROWSER, "Browser", "Coding", listOf("浏览器", "瀏覽器")),
    DesktopSettingsEntry(SettingsRoutes.TOOLS_AGENT, "Tools & agent behavior", "Coding", toolsAgentSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.ENGINE_SKILLS, "Skills", "Coding"),
    DesktopSettingsEntry(SettingsRoutes.ENGINE_MCP, "MCP servers", "Coding"),
    DesktopSettingsEntry(SettingsRoutes.HOOKS, "Hooks", "Coding", listOf("PreToolUse", "PostToolUse")),
    DesktopSettingsEntry(SettingsRoutes.PLUGINS, "Plugins & marketplace", "Coding"),
    DesktopSettingsEntry(SettingsRoutes.DIAGNOSTICS, "Diagnostics", "Advanced", listOf("settings.json", "logs")),
    DesktopSettingsEntry(SettingsRoutes.ABOUT, "About", "Advanced", listOf("version", "licenses")),
)
fun searchDesktopSettings(query: String, computerUseAvailable: Boolean = true): List<DesktopSettingsEntry> {
    val needle = query.trim()
    return desktopSettingsEntries.filter { entry ->
        (computerUseAvailable || entry.route != SettingsRoutes.COMPUTER_USE) &&
            (needle.isEmpty() || (listOf(entry.title, entry.route) + entry.keys).any { it.contains(needle, ignoreCase = true) })
    }
}

/**
 * The wide layout's page list (280 dp, beside the page): a search field and every page by group. The search
 * text is saved, so it survives the Settings tab being left and entered again.
 */
@Composable
fun DesktopSettingsNavigation(onNavigate: (String) -> Unit, selected: String? = null) {
    var query by rememberSaveable { mutableStateOf("") }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(query, { query = it }, label = { Text(settingsLabel("Search settings")) }, singleLine = true, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        val available = ComputerUseFeatureProvider.available
        val matches = searchDesktopSettings(query, available)
        val entries = searchDesktopSettings("", available)
            .map { it to settingsLabel(it.title) }
            .filter { (page, title) -> title.contains(query.trim(), true) || page in matches }
            .map { it.first }
        if (entries.isEmpty()) Text(settingsLabel("No settings match “$query”"), color = LingXiTheme.palette.text4)
        entries.groupBy { it.group }.forEach { (group, pages) ->
            SettingsSection(label = settingsLabel(group)) {
                pages.forEach { page ->
                    Surface(onClick = { onNavigate(page.route) }, color = androidx.compose.ui.graphics.Color.Transparent) {
                        ListItem(
                            headlineContent = { Text(settingsLabel(page.title)) },
                            leadingContent = { SettingsNavigationIcon(page.route) },
                            trailingContent = { if (selected == page.route) com.lingxi.code.components.LXIcon(com.lingxi.code.components.LXIconName.Check) },
                            colors = ListItemDefaults.colors(containerColor = androidx.compose.ui.graphics.Color.Transparent),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}
