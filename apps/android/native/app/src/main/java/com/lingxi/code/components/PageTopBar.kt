package com.lingxi.code.components

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.tabs.MainDrawerTitle

/** The page supplies the background and system bar insets. Keep the native back target. */
@Composable
fun PageTopBar(
    title: String,
    onBack: (() -> Unit)?,
    modifier: Modifier = Modifier,
    backModifier: Modifier = Modifier,
    trailing: (@Composable () -> Unit)? = null,
) {
    PageTopBar(
        title = {
            if (onBack == null) MainDrawerTitle(title)
            else Text(
                title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        },
        onBack = onBack,
        modifier = modifier,
        backModifier = backModifier,
        trailing = trailing,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PageTopBar(
    title: @Composable () -> Unit,
    onBack: (() -> Unit)?,
    modifier: Modifier = Modifier,
    backModifier: Modifier = Modifier,
    trailing: (@Composable () -> Unit)? = null,
) {
    TopAppBar(
        title = title,
        navigationIcon = {
            if (onBack != null) IconButton(onClick = onBack, modifier = backModifier) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.onboarding_back))
            }
        },
        actions = { trailing?.invoke() },
        colors = TopAppBarDefaults.topAppBarColors(
            containerColor = Color.Transparent,
            navigationIconContentColor = MaterialTheme.colorScheme.primary,
        ),
        expandedHeight = maxOf(56.dp, (50 * LocalDensity.current.fontScale).dp),
        windowInsets = WindowInsets(0, 0, 0, 0),
        modifier = modifier,
    )
}

/**
 * A page drawn over the conversation owns every touch inside its bounds.
 * Without a pointer-input node an unhandled tap falls through to whatever is
 * underneath — the chat's title (which opens the session panel) or its composer.
 * A Material `Surface` does the same, which is why settings never needed this.
 */
fun Modifier.blockTouchesBehind(): Modifier = pointerInput(Unit) {}
