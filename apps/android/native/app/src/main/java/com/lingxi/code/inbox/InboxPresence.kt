package com.lingxi.code.inbox

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner

internal val LocalInboxSurfaceCovered = staticCompositionLocalOf { false }
internal val LocalInboxAlertOpen = staticCompositionLocalOf<(String) -> Unit> { {} }

@Composable
internal fun inboxSurfaceVisible(covered: Boolean = false): Boolean {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    return lifecycle.isAtLeast(Lifecycle.State.RESUMED) && LocalWindowInfo.current.isWindowFocused &&
        !LocalInboxSurfaceCovered.current && !covered
}

@Composable
internal fun InboxPresence(inbox: InboxController?, ref: InboxRef?) {
    val lease = remember { Any() }
    val visible = inboxSurfaceVisible()
    val active = ref?.takeIf { visible }
    DisposableEffect(inbox, active) {
        if (active != null) inbox?.enter(lease, active)
        onDispose { if (active != null) inbox?.leave(lease) }
    }
}

@Composable
internal fun InboxInlineAlert(inbox: InboxController, ref: InboxRef?, visible: Boolean) {
    val alert by inbox.alert.collectAsState()
    val open = LocalInboxAlertOpen.current
    alert?.takeIf { visible && it.disposition == InboxAlertDisposition.Inline && it.alert.ref == ref }?.let {
        InboxAlertStatus(inbox, it, onOpen = open)
    }
}
