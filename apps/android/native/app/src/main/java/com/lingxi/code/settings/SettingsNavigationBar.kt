package com.lingxi.code.settings

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.lingxi.code.R
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.theme.LingXiTheme

/** The home tab keeps its drawer affordance. A pushed page has a single way up. */
@Composable
internal fun SettingsNavigationBar(title: String, onBack: (() -> Unit)?) {
    val modifier = Modifier.testTag(SettingsTags.TOP_BAR)
    if (onBack == null) {
        PageTopBar(title, onBack = null, modifier = modifier)
        return
    }
    Box(modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp),
        contentAlignment = Alignment.Center) {
        IconButton(onClick = onBack, modifier = Modifier.align(Alignment.CenterStart).testTag(SettingsTags.BACK)) {
            Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.onboarding_back),
                tint = LingXiTheme.palette.accent)
        }
        SettingsHeading(title, Modifier.padding(horizontal = 52.dp, vertical = 6.dp))
    }
}

@Composable
private fun SettingsHeading(title: String, modifier: Modifier) {
    Text(title, modifier.semantics { heading() }, color = LingXiTheme.palette.text,
        style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center,
        maxLines = 2, overflow = TextOverflow.Ellipsis)
}

/** A modal offers either cancellation at the start or completion at the end. */
@Composable
internal fun SettingsModalHeader(
    title: String, action: String, onAction: () -> Unit, enabled: Boolean = true, done: Boolean = false,
) {
    Layout(
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 8.dp),
        content = {
            TextButton(onClick = onAction, enabled = enabled) { Text(action) }
            SettingsHeading(title, Modifier.padding(horizontal = 8.dp, vertical = 6.dp))
        },
    ) { children, constraints ->
        // Reserve the measured action width at both ends, without a second focusable button.
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val button = children[0].measure(loose.copy(maxWidth = loose.maxWidth / 3))
        val heading = children[1].measure(loose.copy(maxWidth = loose.maxWidth - 2 * button.width))
        val width = maxOf(constraints.minWidth, heading.width + 2 * button.width)
        val height = maxOf(constraints.minHeight, button.height, heading.height)
        layout(width, height) {
            button.placeRelative(if (done) width - button.width else 0, (height - button.height) / 2)
            heading.placeRelative((width - heading.width) / 2, (height - heading.height) / 2)
        }
    }
}

/** Animated destinations overlap. Only the current entry may own the host's back action. */
internal class SettingsInlineNavigation {
    class Target(val title: String, val onBack: () -> Unit)
    val targets = mutableStateMapOf<LifecycleOwner, Target>()
}

internal val LocalSettingsInlineNavigation = staticCompositionLocalOf<SettingsInlineNavigation?> { null }

@Composable
internal fun SettingsInlinePage(title: String, onBack: () -> Unit) {
    val navigation = LocalSettingsInlineNavigation.current
    if (navigation == null) {
        BackHandler(onBack = onBack)
        return
    }
    val owner = LocalLifecycleOwner.current
    val latestBack by rememberUpdatedState(onBack)
    DisposableEffect(navigation, owner, title) {
        val target = SettingsInlineNavigation.Target(title) { latestBack() }
        navigation.targets[owner] = target
        onDispose {
            if (navigation.targets[owner] === target) navigation.targets.remove(owner)
        }
    }
}
