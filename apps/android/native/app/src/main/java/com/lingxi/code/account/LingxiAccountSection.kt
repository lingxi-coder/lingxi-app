package com.lingxi.code.account

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Email
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LingXiTheme

@Composable
fun LingxiAccountSection(model: AccountViewModel = viewModel()) {
    val state by model.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val activity = context.activity()
    val googleClientId = remember(context) {
        val resource = context.resources.getIdentifier("default_web_client_id", "string", context.packageName)
        if (resource == 0) null else context.getString(resource).takeIf(String::isNotBlank)
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { model.reload() }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(
            modifier = Modifier.widthIn(max = 440.dp).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            val user = state.user
            if (user != null) {
                AccountProfileCard(
                    user = user,
                    busy = state.busy,
                    onVerify = model::verifyEmail,
                    onRefresh = model::reload,
                )
                AccountFeedback(state)
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    shape = MaterialTheme.shapes.large,
                ) {
                    AccountAction(
                        label = stringResource(R.string.account_sign_out),
                        onClick = { activity?.let(model::signOut) },
                        enabled = !state.busy && activity != null,
                        modifier = Modifier.testTag("account.signout"),
                        destructive = true,
                    )
                }
            } else {
                AccountCredentials(state, model::emailSignIn, model::resetPassword, model::clearMessage)
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val enabled = !state.busy && activity != null
                    if (googleClientId != null) {
                        GoogleSignInButton(enabled) { activity?.let { model.google(it, googleClientId) } }
                    }
                    OutlinedButton(
                        onClick = { activity?.let(model::apple) },
                        enabled = enabled,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                    ) { Text(stringResource(R.string.account_apple), textAlign = TextAlign.Center) }
                }
            }
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Text(
                    stringResource(R.string.account_local_use_note),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
                PrivacyLink()
            }
        }
    }
}

@Composable
private fun AccountProfileCard(
    user: AccountProfile,
    busy: Boolean,
    onVerify: () -> Unit,
    onRefresh: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val name = user.name ?: user.email ?: stringResource(R.string.account_signed_in)
    Surface(color = colors.surfaceContainerLow, shape = MaterialTheme.shapes.large) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier.padding(16.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(shape = CircleShape, color = colors.secondaryContainer) {
                    Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                        LXIcon(LXIconName.User, color = colors.onSecondaryContainer)
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        name,
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.testTag("account.profile").semantics { heading() },
                    )
                    if (user.email != null) {
                        if (user.email != name) {
                            Text(user.email, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                        }
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            LXIcon(
                                if (user.verified) LXIconName.Check else LXIconName.Clock,
                                color = if (user.verified) colors.primary else colors.onSurfaceVariant,
                                size = 16.dp,
                            )
                            Text(
                                stringResource(if (user.verified) R.string.account_email_verified else R.string.account_email_unverified),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
            if (!user.verified && user.email != null) {
                HorizontalDivider(color = colors.outlineVariant, modifier = Modifier.padding(horizontal = 16.dp))
                AccountAction(stringResource(R.string.account_send_verification), onVerify, enabled = !busy)
            }
            HorizontalDivider(color = colors.outlineVariant, modifier = Modifier.padding(horizontal = 16.dp))
            AccountAction(stringResource(R.string.account_refresh), onRefresh, enabled = !busy)
        }
    }
}

@Composable
private fun AccountAction(
    label: String,
    onClick: () -> Unit,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    destructive: Boolean = false,
) {
    TextButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.fillMaxWidth().heightIn(min = 48.dp),
        shape = RectangleShape,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        colors = ButtonDefaults.textButtonColors(
            contentColor = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
        ),
    ) {
        Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
    }
}

@Composable
internal fun AccountCredentials(
    state: AccountUiState,
    onSubmit: (String, String, Boolean) -> Unit,
    onResetPassword: (String) -> Unit,
    clearMessage: () -> Unit,
) {
    var email by rememberSaveable { mutableStateOf("") }
    var register by rememberSaveable { mutableStateOf(false) }
    // Passwords intentionally stay out of saved instance state.
    var password by remember { mutableStateOf("") }
    val focus = LocalFocusManager.current
    val passwordFocus = remember { FocusRequester() }
    val canSubmit = !state.busy && email.isNotBlank() && password.isNotEmpty()
    val submit = {
        if (canSubmit) {
            focus.clearFocus()
            onSubmit(email, password, register)
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Image(painterResource(R.drawable.lingxi_app_mark), contentDescription = null, modifier = Modifier.size(50.dp))
        Text(
            stringResource(if (register) R.string.account_create else R.string.account_sign_in_title),
            style = MaterialTheme.typography.headlineLarge,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.semantics { heading() }.testTag("account.heading"),
        )
    }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        val colors = MaterialTheme.colorScheme
        val fieldColors = TextFieldDefaults.colors(
            focusedContainerColor = LingXiTheme.palette.selection,
            unfocusedContainerColor = LingXiTheme.palette.groupedSurface,
            focusedIndicatorColor = Color.Transparent,
            unfocusedIndicatorColor = Color.Transparent,
            disabledIndicatorColor = Color.Transparent,
        )
        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp))) {
            TextField(
                value = email, onValueChange = { email = it },
                label = { Text(stringResource(R.string.account_email)) },
                leadingIcon = { Icon(Icons.Outlined.Email, contentDescription = null) },
                modifier = Modifier.fillMaxWidth().testTag("account.email").semantics {
                    contentType = ContentType.Username + ContentType.EmailAddress
                },
                singleLine = true, enabled = !state.busy, shape = RectangleShape, colors = fieldColors,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
                keyboardActions = KeyboardActions(onNext = { passwordFocus.requestFocus() }),
            )
            HorizontalDivider(color = colors.outlineVariant)
            TextField(
                value = password, onValueChange = { password = it },
                label = { Text(stringResource(R.string.account_password)) },
                leadingIcon = { Icon(Icons.Outlined.Lock, contentDescription = null) },
                modifier = Modifier.fillMaxWidth().focusRequester(passwordFocus).testTag("account.password").semantics {
                    contentType = if (register) ContentType.NewPassword else ContentType.Password
                },
                singleLine = true, enabled = !state.busy, shape = RectangleShape, colors = fieldColors,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Go),
                keyboardActions = KeyboardActions(onGo = { submit() }),
            )
        }
        Button(
            onClick = submit, enabled = canSubmit,
            modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp).testTag("account.submit"),
            shape = RoundedCornerShape(14.dp),
        ) {
            Text(stringResource(if (register) R.string.account_create else R.string.account_sign_in), style = MaterialTheme.typography.titleMedium)
        }
        AccountFeedback(state)
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
        ) {
            TextButton(
                onClick = {
                    focus.clearFocus()
                    password = ""
                    register = !register
                    clearMessage()
                },
                enabled = !state.busy, modifier = Modifier.testTag("account.mode"),
            ) { Text(stringResource(if (register) R.string.account_existing else R.string.account_register), textAlign = TextAlign.Center) }
            if (!register) {
                TextButton(
                    onClick = { focus.clearFocus(); onResetPassword(email) },
                    enabled = !state.busy && email.isNotBlank(), modifier = Modifier.testTag("account.reset"),
                ) { Text(stringResource(R.string.account_forgot_password), textAlign = TextAlign.Center) }
            }
        }
    }
}

@Composable
private fun GoogleSignInButton(enabled: Boolean, onClick: () -> Unit) {
    val dark = LingXiTheme.palette.isDark
    OutlinedButton(
        onClick = onClick, enabled = enabled,
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = if (dark) Color(0xFF131314) else Color.White,
            contentColor = if (dark) Color(0xFFE3E3E3) else Color(0xFF1F1F1F),
        ),
        border = BorderStroke(1.dp, if (dark) Color(0xFF8E918F) else Color(0xFF747775)),
        shape = RoundedCornerShape(14.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp).testTag("account.google"),
    ) {
        Image(painterResource(R.drawable.google_g), contentDescription = null, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Text(stringResource(R.string.account_google), textAlign = TextAlign.Center)
    }
}

@Composable
private fun AccountFeedback(state: AccountUiState) {
    if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    state.messageRes?.let {
        Text(
            stringResource(it), style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.testTag("account.message").semantics { liveRegion = LiveRegionMode.Polite },
        )
    }
}

@Composable
private fun PrivacyLink() {
    val handler = LocalUriHandler.current
    TextButton(onClick = { handler.openUri("https://lingxios.net/privacy") }) {
        Text(stringResource(R.string.privacy_policy_link))
    }
}

private tailrec fun Context.activity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.activity()
    else -> null
}
