package com.lingxi.code.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.computeruse.ComputerUseFeatureProvider
import com.lingxi.code.theme.LingXiTheme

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
    DesktopSettingsEntry(SettingsRoutes.CUSTOM_PROVIDERS, "Custom providers & routing", "Models & services", providerRoutingSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.ENGINE_PERMISSIONS, "Permissions", "Coding", permissionSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.COMPUTER_USE, "Computer use", "Coding", computerUseSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.BROWSER, "Browser", "Coding", listOf("浏览器", "瀏覽器")),
    DesktopSettingsEntry(SettingsRoutes.TOOLS_AGENT, "Tools & agent behavior", "Coding", toolsAgentSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.ENGINE_SKILLS, "Skills", "Coding", listOf("reload", "sync", "同步")),
    DesktopSettingsEntry(SettingsRoutes.ENGINE_MCP, "MCP servers", "Coding", listOf("mcpServers", "server", "服务器")),
    DesktopSettingsEntry(SettingsRoutes.HOOKS, "Hooks", "Coding", hookSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.PLUGINS, "Plugins & marketplace", "Coding", pluginSearchKeys),
    DesktopSettingsEntry(SettingsRoutes.DIAGNOSTICS, "Diagnostics", "Advanced", diagnosticsSearchKeys),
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
    val t = LingXiTheme.palette
    Column(Modifier.fillMaxWidth().background(t.groupedBackground).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SettingsSearchField(query, { query = it })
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
                    val active = selected == page.route
                    ListItem(
                        headlineContent = { Text(settingsLabel(page.title), color = if (active) t.accent else t.text) },
                        leadingContent = { SettingsNavigationIcon(page.route) },
                        trailingContent = if (active) {{ LXIcon(LXIconName.Check, color = t.accent, size = 18.dp) }} else null,
                        colors = ListItemDefaults.colors(
                            containerColor = if (active) t.selection else Color.Transparent,
                            leadingIconColor = if (active) t.accent else t.text2,
                        ),
                        modifier = Modifier.fillMaxWidth().selectable(
                            selected = active, role = Role.Tab, onClick = { onNavigate(page.route) }),
                    )
                }
            }
        }
    }
}
