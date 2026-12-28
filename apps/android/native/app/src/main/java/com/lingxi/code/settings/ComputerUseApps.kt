package com.lingxi.code.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.lingxi.code.R
import com.lingxi.code.computeruse.ComputerUseApp
import com.lingxi.code.computeruse.ComputerUseFeatureProvider
import com.lingxi.code.computeruse.ComputerUseTier
import com.lingxi.code.computeruse.resolveBrowserPackages
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// Query on resume (including a return from Android settings). Looking up all
// the activity labels and web handlers can otherwise block the main thread.
@Composable
internal fun rememberComputerUseApps(
    browsersOnly: Boolean = false,
    refresh: Int = 0,
): Result<List<ComputerUseApp>>? {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var result by remember(context, browsersOnly) { mutableStateOf<Result<List<ComputerUseApp>>?>(null) }
    LifecycleResumeEffect(context, browsersOnly, refresh) {
        result = null
        val job = scope.launch {
            result = withContext(Dispatchers.IO) {
                runCatching {
                    val apps = ComputerUseFeatureProvider.listLaunchableApps(context)
                    if (!browsersOnly) return@runCatching apps
                    val candidates = apps.filterNot { it.systemUi }
                    val packages = resolveBrowserPackages(context, candidates.mapTo(linkedSetOf()) { it.packageName })
                    candidates.filter { it.packageName in packages }
                }
            }
        }
        onPauseOrDispose { job.cancel() }
    }
    return result
}

@Composable
internal fun ComputerUseTier.label(): String = when (this) {
    ComputerUseTier.Read -> stringResource(R.string.settings_linux_read_only)
    ComputerUseTier.Click -> stringResource(R.string.computer_use_tier_click)
    ComputerUseTier.Full -> stringResource(R.string.settings_cu_tier_full)
}
