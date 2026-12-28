package com.lingxi.code.settings

import android.graphics.Bitmap
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.graphics.drawable.toBitmap
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.computeruse.ComputerUseApp
import com.lingxi.code.computeruse.ComputerUseGrant
import com.lingxi.code.computeruse.ComputerUseTier
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Build a request from installed apps only. Saved choices are never live grants. */
internal fun requestedComputerUseGrants(
    apps: List<ComputerUseApp>,
    choices: Map<String, ComputerUseTier>,
): List<ComputerUseGrant> = apps.mapNotNull { app ->
    choices[app.packageName]?.let { tier ->
        ComputerUseGrant(app.packageName, app.label, tier, app.systemUi)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ComputerUseAppPermissions(
    grants: List<ComputerUseGrant>,
    active: Boolean,
    onAdd: () -> Unit,
    onChange: (String, ComputerUseTier?) -> Unit,
) {
    SettingsSection(
        label = stringResource(if (active) R.string.settings_cu_live_grants else R.string.settings_cu_app_access),
        footer = stringResource(if (active) R.string.settings_cu_live_hint else R.string.settings_cu_tiers_hint),
    ) {
        if (!active) {
            SettingsRow(
                label = stringResource(R.string.settings_cu_add_app),
                sub = stringResource(R.string.settings_cu_selection_note),
                icon = LXIconName.Plus,
                onTap = onAdd,
                isLast = grants.isEmpty(),
            )
        }
        grants.forEach { grant ->
            key(grant.packageName) {
                SettingsRow(
                    label = grant.label,
                    sub = grant.packageName.takeUnless { grant.systemUi },
                    value = if (active) grant.tier.label() else null,
                    leading = { ComputerUseAppIcon(grant.packageName, grant.systemUi) },
                    chevron = false,
                    isLast = !active || grant == grants.last(),
                ) {
                    if (!active) {
                        TextButton(onClick = { onChange(grant.packageName, null) }) {
                            Text(stringResource(R.string.settings_parity_remove))
                        }
                    }
                }
                if (!active) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 8.dp),
                    ) {
                        ComputerUseTier.entries.forEach { tier ->
                            FilterChip(
                                selected = grant.tier == tier,
                                onClick = { if (grant.tier != tier) onChange(grant.packageName, tier) },
                                label = { Text(tier.label()) },
                                modifier = Modifier.sizeIn(minHeight = 48.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Keep Android system controls last without disturbing the launcher's label order. */
internal fun availableComputerUseApps(
    apps: List<ComputerUseApp>,
    selectedPackages: Set<String>,
): List<ComputerUseApp> = apps.filterNot { it.packageName in selectedPackages }.sortedBy { it.systemUi }

@Composable
internal fun ComputerUseAppPicker(
    apps: List<ComputerUseApp>,
    selectedPackages: Set<String>,
    onSelect: (ComputerUseApp) -> Unit,
    onDismiss: () -> Unit,
) {
    var query by rememberSaveable { mutableStateOf("") }
    val available = remember(apps, selectedPackages) { availableComputerUseApps(apps, selectedPackages) }
    val needle = query.trim()
    val matches = remember(available, needle) {
        if (needle.isEmpty()) available else available.filter { app ->
            app.label.contains(needle, ignoreCase = true) || app.packageName.contains(needle, ignoreCase = true)
        }
    }
    // A new inventory, density or resource configuration gets its own cache.
    val icons = remember(apps, LocalDensity.current, LocalConfiguration.current, LocalContext.current) {
        ComputerUseIconCache()
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_cu_add_app)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it },
                    label = { Text(stringResource(R.string.settings_cu_search_apps)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    colors = lingxiOutlinedColors(),
                )
                if (matches.isEmpty()) Text(stringResource(R.string.settings_cu_no_apps))
                LazyColumn(Modifier.heightIn(max = 360.dp)) {
                    items(matches, key = { it.packageName }) { app ->
                        SettingsRow(
                            label = app.label,
                            sub = app.packageName.takeUnless { app.systemUi },
                            leading = { ComputerUseAppIcon(app.packageName, app.systemUi, icons) },
                            onTap = { onSelect(app) },
                            chevron = false,
                            isLast = true,
                        )
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.common_cancel)) }
        },
    )
}

/** Scoped to a single picker. Evicted bitmaps may still be drawn by a visible row. */
internal class ComputerUseIconCache(maxBytes: Int = 1024 * 1024) : LruCache<String, Bitmap>(maxBytes) {
    override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount

    fun load(packageName: String, decode: () -> Bitmap): Bitmap =
        get(packageName) ?: decode().also { put(packageName, it) }
}

@Composable
private fun ComputerUseAppIcon(packageName: String, systemUi: Boolean, cache: ComputerUseIconCache? = null) {
    if (systemUi) {
        LXIcon(LXIconName.Computer, size = 32.dp)
        return
    }
    val context = LocalContext.current
    val pixels = with(LocalDensity.current) { 32.dp.roundToPx() }
    val icon by key(packageName, pixels, context, cache) {
        produceState<ImageBitmap?>(null) {
            value = withContext(Dispatchers.IO) {
                runCatching {
                    fun decode() = context.packageManager.getApplicationIcon(packageName).toBitmap(pixels, pixels)
                    (cache?.load(packageName, ::decode) ?: decode()).asImageBitmap()
                }.getOrNull()
            }
        }
    }
    icon?.let { Image(it, contentDescription = null, modifier = Modifier.size(32.dp)) }
        ?: LXIcon(LXIconName.Apps, size = 32.dp)
}
