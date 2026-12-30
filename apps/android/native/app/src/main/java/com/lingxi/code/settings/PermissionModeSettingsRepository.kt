package com.lingxi.code.settings

import android.content.Context
import org.json.JSONObject
import java.io.File

/** The engine owns this device's last acknowledged mode. Layer defaults
 * are separate settings and never grant a device-level override. */
class PermissionModeSettingsRepository(context: Context) {
    private val lastMode = File(
        com.lingxi.code.project.MobileUserStorage.directories(context.applicationContext).configHome,
        "last-permission-mode.json",
    )

    fun load(): String = PermissionModeSettingsJson.load(runCatching { lastMode.readText() }.getOrNull())
}

internal object PermissionModeSettingsJson {
    fun load(selection: String?): String {
        val mode = runCatching { selection?.let { JSONObject(it).getString("mode") } }.getOrNull()
        return mode?.takeIf { it in PermissionModeOptions.values } ?: "auto"
    }
}

object PermissionModeOptions {
    val values: Set<String> = linkedSetOf(
        "default",
        "acceptEdits",
        "auto",
        "dontAsk",
        "bypassPermissions",
    )
    val persistable = values - "bypassPermissions"
}
