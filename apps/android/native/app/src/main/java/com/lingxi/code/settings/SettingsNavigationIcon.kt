package com.lingxi.code.settings

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.AccountTree
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Extension
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Power
import androidx.compose.material.icons.outlined.Route
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable

/** One Material icon family for every settings destination. */
@Composable
internal fun SettingsNavigationIcon(route: String) {
    val icon = when (route) {
        SettingsRoutes.COMPUTER_USE -> return com.lingxi.code.components.LXIcon(com.lingxi.code.components.LXIconName.Computer, color = LocalContentColor.current)
        SettingsRoutes.BROWSER -> return com.lingxi.code.components.LXIcon(com.lingxi.code.components.LXIconName.Globe, color = LocalContentColor.current)
        SettingsRoutes.GENERAL -> Icons.Outlined.Settings
        SettingsRoutes.APPEARANCE -> Icons.Outlined.Palette
        SettingsRoutes.VOICE -> Icons.Outlined.Mic
        SettingsRoutes.CONNECT -> Icons.Outlined.Power
        SettingsRoutes.PROJECTS -> Icons.Outlined.Folder
        SettingsRoutes.CUSTOM_PROVIDERS -> Icons.Outlined.Route
        SettingsRoutes.FUSION, SettingsRoutes.ENGINE_SKILLS -> Icons.Outlined.AutoAwesome
        SettingsRoutes.HOOKS -> Icons.Outlined.AccountTree
        SettingsRoutes.PLUGINS -> Icons.Outlined.Extension
        SettingsRoutes.DIAGNOSTICS -> Icons.Outlined.MonitorHeart
        SettingsRoutes.ACCOUNT -> Icons.Outlined.AccountCircle
        SettingsRoutes.PROVIDER_ACCOUNTS -> Icons.Outlined.Key
        SettingsRoutes.ENGINE_PERMISSIONS -> Icons.Outlined.Security
        SettingsRoutes.ARCHIVED -> Icons.Outlined.Archive
        SettingsRoutes.ENGINE_MCP -> Icons.Outlined.Dns
        SettingsRoutes.TOOLS_AGENT -> Icons.Outlined.Tune
        else -> Icons.Outlined.Info
    }
    Icon(icon, contentDescription = null)
}
