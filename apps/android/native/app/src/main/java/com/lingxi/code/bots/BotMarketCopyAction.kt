package com.lingxi.code.bots

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.BuildConfig
import com.lingxi.code.R
import com.lingxi.code.account.LingxiAccountSection
import com.lingxi.code.components.ModelSelectionSheet
import com.lingxi.code.project.BotMarketGrantDraft
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.safety.SharingConsent
import com.lingxi.code.safety.TermsGate
import com.lingxi.code.settings.SettingsRow
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** An update is requested only from the installed Bot. Opening a link always creates a separate draft. */
@Composable
internal fun BotMarketCopyAction(
    listing: String, version: String?, enabled: Boolean, installed: PersonalBotRow? = null, onReview: () -> Unit,
) {
    var showing by remember(listing, version, installed?.record?.id) { mutableStateOf(false) }
    val title = stringResource(if (installed == null) R.string.local_bot_market_install else R.string.local_bot_upgrade_check)
    if (installed == null) {
        Button(onClick = { showing = true }, enabled = enabled, modifier = Modifier.testTag("bots.market.copy")) { Text(title) }
    } else {
        SettingsRow(title, Modifier.testTag("bots.market.upgrade"), onTap = { showing = true })
    }
    if (!showing) return
    val auth = remember { FirebaseAuth.getInstance() }
    var account by remember { mutableStateOf(auth.currentUser) }
    DisposableEffect(auth) {
        val observer = FirebaseAuth.AuthStateListener { account = it.currentUser }
        auth.addAuthStateListener(observer)
        onDispose { auth.removeAuthStateListener(observer) }
    }
    val user = account
    if (user != null && !TermsGate(user.uid) { showing = false }) return
    val editor: PersonalBotsModel = viewModel()
    val store: ProjectStore = viewModel(key = "projects", factory = ProjectStore.factory(LocalContext.current))
    val consent by SharingConsent.revision.collectAsState()
    key(user, listing, version, consent, installed?.profile?.revision) {
        var verified by remember { mutableStateOf<VerifiedBotRelease?>(null) }
        var upgrade by remember { mutableStateOf<BotMarketUpgrade?>(null) }
        var readyDraft by remember { mutableStateOf<PersonalBotDraft?>(null) }
        var current by remember { mutableStateOf(false) }
        var error by remember { mutableStateOf<Int?>(null) }
        var attempt by remember { mutableIntStateOf(0) }
        var busy by remember { mutableStateOf(false) }
        val scope = rememberCoroutineScope()
        LaunchedEffect(attempt) {
            if (user == null) return@LaunchedEffect
            val revision = consent
            try {
                val result = loadBotRelease(user, listing, version, installed?.profile?.market?.versionId)
                if (result == null) {
                    current = true
                    return@LaunchedEffect
                }
                val form = withContext(Dispatchers.IO) {
                    val installer = botMarketHash((BuildConfig.BOT_MARKET_API_ROOT + "\n" + user.uid).toByteArray())
                    val draft = result.draft {
                        auth.currentUser === user && SharingConsent.revision.value == revision && SharingConsent.acceptedTerms()
                    }
                    draft.copy(install = checkNotNull(draft.install).withInstaller(installer))
                }
                check(form.authorized)
                upgrade = installed?.let { BotMarketUpgrade(it.profile, form.profile, result.release.capabilities) }
                readyDraft = form
                verified = result
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error = R.string.local_bot_market_verify_failed
            }
        }
        ModelSelectionSheet(title, onDismiss = { if (!busy) showing = false }) {
            val result = verified
            val form = readyDraft
            val failure = error
            when {
                user == null -> Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp)) { LingxiAccountSection() }
                current -> Text(stringResource(R.string.local_bot_upgrade_current), Modifier.padding(16.dp))
                failure != null -> Column(Modifier.padding(16.dp)) {
                    Text(stringResource(failure), color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = { verified = null; readyDraft = null; upgrade = null; error = null; attempt++ }) {
                        Text(stringResource(R.string.common_retry))
                    }
                }
                result == null || form == null -> CircularProgressIndicator(Modifier.padding(16.dp))
                else -> BotReleaseReview(result, busy, upgrade) { replacement ->
                    if (!busy) {
                        busy = true
                        scope.launch {
                            try {
                                check(form.authorized)
                                if (installed == null) {
                                    editor.review(form)
                                    showing = false
                                    onReview()
                                } else {
                                    store.upgradePersonalBot(installed.record, checkNotNull(replacement), checkNotNull(form.install))
                                    showing = false
                                }
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (_: Exception) {
                                error = R.string.local_bot_upgrade_failed
                            } finally {
                                busy = false
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReviewToggle(label: Int, checked: Boolean, enabled: Boolean, tag: String, set: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag(tag)
        .toggleable(checked, enabled = enabled, role = Role.Checkbox, onValueChange = set),
        verticalAlignment = Alignment.CenterVertically) {
        Checkbox(checked, null, enabled = enabled)
        Text(stringResource(label), Modifier.padding(start = 8.dp))
    }
}

@Composable
private fun UpgradeChanges(plan: BotMarketUpgrade) {
    Text(plan.old.version + " → " + plan.next.version, style = MaterialTheme.typography.titleMedium)
    Text(stringResource(R.string.local_bot_upgrade_hint))
    if (plan.old.license != plan.next.license) Text(plan.old.license + " → " + plan.next.license)
    fun paths(names: List<String>) = names.joinToString(", ")
    for ((label, values) in listOf(
        R.string.local_bot_upgrade_added to plan.added,
        R.string.local_bot_upgrade_changed to plan.changed,
        R.string.local_bot_upgrade_removed to plan.removed,
        R.string.local_bot_upgrade_resources to plan.addedResources,
        R.string.local_bot_upgrade_required to plan.required,
        R.string.local_bot_upgrade_unbound to plan.removedResources,
        R.string.local_bot_upgrade_retained to plan.retainedGrants,
    )) if (values.isNotEmpty()) Text(stringResource(label) + " · " + paths(values))
}

@Composable
internal fun BotReleaseReview(
    verified: VerifiedBotRelease, busy: Boolean, upgrade: BotMarketUpgrade? = null,
    onReview: (PersonalBotProfile?) -> Unit,
) {
    val release = verified.release
    var approved by remember(verified) { mutableStateOf(false) }
    var access by remember(verified) { mutableStateOf(false) }
    var useReleaseRole by remember(verified) { mutableStateOf<Boolean?>(null) }
    var reading by remember(verified) { mutableStateOf<String?>(null) }
    val source = release.source
    LazyColumn(Modifier.fillMaxWidth().testTag("bots.market.package"), contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Text(release.name + " · " + source.version, style = MaterialTheme.typography.titleMedium)
            Text(release.summary)
            if (upgrade == null) Text(stringResource(R.string.local_bot_market_install_hint), Modifier.padding(top = 12.dp))
            else UpgradeChanges(upgrade)
        }
        if (upgrade?.chooseRole == true) item {
            Text(stringResource(R.string.local_bot_upgrade_role), style = MaterialTheme.typography.titleSmall)
            for (incoming in listOf(false, true)) {
                val label = stringResource(if (incoming) R.string.local_bot_upgrade_theirs else R.string.local_bot_upgrade_mine)
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("bots.market.role.$incoming")
                    .selectable(useReleaseRole == incoming, enabled = !busy, role = Role.RadioButton) {
                        useReleaseRole = incoming
                        approved = false
                    }, verticalAlignment = Alignment.CenterVertically) {
                    RadioButton(useReleaseRole == incoming, null)
                    Text(label, Modifier.weight(1f).padding(start = 8.dp))
                    TextButton(onClick = { reading = if (incoming) release.personaPath else "" }) {
                        Text(stringResource(R.string.local_bot_market_preview))
                    }
                }
            }
        }
        item { MarketInfo(source) }
        if (release.capabilities.isNotEmpty()) item {
            Text(stringResource(R.string.local_bot_market_capabilities), style = MaterialTheme.typography.titleSmall)
            Text(release.capabilities.joinToString("\n"))
        }
        item { Text(stringResource(R.string.local_bot_market_files), style = MaterialTheme.typography.titleSmall) }
        val paths = listOf(release.personaPath, release.licensePath) + release.files.keys
        items(paths.distinct()) { path ->
            TextButton(onClick = { reading = path }, modifier = Modifier.testTag("bots.market.file.$path")) { Text(path) }
        }
        item { Text("SHA-256 · " + release.hash, style = MaterialTheme.typography.bodySmall) }
        item {
            if (upgrade?.needsAccessReview == true)
                ReviewToggle(R.string.local_bot_upgrade_access, access, !busy, "bots.market.access") { access = it }
            ReviewToggle(R.string.local_bot_market_approve, approved, !busy, "bots.market.approve") { approved = it }
            Button(onClick = { onReview(upgrade?.merge(useReleaseRole, access)) },
                enabled = approved && !busy && (upgrade == null || upgrade.ready(useReleaseRole, access)),
                modifier = Modifier.fillMaxWidth().testTag("bots.market.review")) {
                Text(stringResource(if (upgrade == null) R.string.local_bot_review else R.string.local_bot_upgrade_apply))
            }
        }
    }
    reading?.let { path ->
        ModelSelectionSheet(path.ifEmpty { stringResource(R.string.local_bot_upgrade_mine) }, onDismiss = { reading = null }) {
            key(verified, path) { MarketFileText { if (path.isEmpty()) checkNotNull(upgrade).localRole else verified.text(path) } }
        }
    }
}

@Composable
internal fun MarketFileText(read: () -> String) {
    val content by produceState<List<String>?>(null) {
        value = withContext(Dispatchers.Default) { read().displayChunks() }
    }
    val lines = content
    if (lines == null) CircularProgressIndicator(Modifier.padding(16.dp))
    else SelectionContainer {
        LazyColumn(contentPadding = PaddingValues(16.dp)) { items(lines) { Text(it) } }
    }
}

private fun String.displayChunks(): List<String> = buildList {
    var start = 0
    while (start < this@displayChunks.length) {
        var end = minOf(start + 2048, this@displayChunks.length)
        if (end < this@displayChunks.length && this@displayChunks[end - 1].isHighSurrogate()) end--
        add(this@displayChunks.substring(start, end))
        start = end
    }
}

/** Match the extension directory's tap-to-copy interaction. Never send a market example automatically. */
@Composable
internal fun BotMarketExamples(examples: List<String>) {
    if (examples.isEmpty()) return
    val context = LocalContext.current
    val title = stringResource(R.string.local_bot_market_examples)
    var open by remember { mutableStateOf(false) }
    SettingsRow(title, Modifier.testTag("bots.market.examples"), value = examples.size.toString(), onTap = { open = true })
    if (open) ModelSelectionSheet(title, onDismiss = { open = false }) {
        var hint by remember { mutableIntStateOf(R.string.extension_directory_copy_hint) }
        Text(stringResource(hint), Modifier.padding(horizontal = 16.dp), style = MaterialTheme.typography.bodySmall)
        LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
            items(examples) { text ->
                TextButton(onClick = {
                    hint = try {
                        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        clipboard.setPrimaryClip(ClipData.newPlainText(title, text))
                        R.string.extension_directory_example_copied
                    } catch (_: Exception) {
                        R.string.chat_copy_failed
                    }
                }, modifier = Modifier.fillMaxWidth()) { Text(text, Modifier.fillMaxWidth()) }
            }
        }
    }
}

@Composable
private fun MarketInfo(source: PersonalBotMarketSource, grants: BotMarketGrantDraft? = null) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(stringResource(R.string.local_bot_market_source), style = MaterialTheme.typography.titleSmall)
        Text(source.listingId + " · " + source.versionId + " · " + source.version)
        Text(stringResource(R.string.local_bot_market_license) + " · " + source.license)
        if (source.skills.isNotEmpty()) {
            Text(stringResource(R.string.local_bot_market_skills), style = MaterialTheme.typography.titleSmall)
            Text(source.skills.joinToString("\n") { it.command })
        }
        if (source.examples.isNotEmpty()) {
            Text(stringResource(R.string.local_bot_market_examples), style = MaterialTheme.typography.titleSmall)
            source.examples.forEach { Text(it) }
        }
        if (source.resources.isNotEmpty()) {
            Text(stringResource(R.string.local_bot_market_resources), style = MaterialTheme.typography.titleSmall)
            val required = stringResource(R.string.local_bot_market_required)
            val optional = stringResource(R.string.local_bot_market_optional)
            val bound = stringResource(R.string.local_bot_market_bound)
            val unbound = stringResource(R.string.local_bot_market_unbound)
            Text((grants?.resources ?: source.resources).joinToString("\n") { it.id + " · " +
                (if (it.required) required else optional) + " · " + (if (it.text == null) unbound else bound) })
        }
    }
}

/** Draft edits are explicit and mutable only for installer-owned bindings. */
@Composable
internal fun BotMarketSourceRow(
    source: PersonalBotMarketSource,
    edits: BotMarketGrantDraft? = null,
    update: ((BotMarketGrantDraft) -> Unit)? = null,
) {
    var open by remember { mutableStateOf(false) }
    SettingsRow(stringResource(R.string.local_bot_market_source), value = source.version, onTap = { open = true })
    if (!open) return
    val initial = if (update != null) remember(source) { BotMarketGrantDraft(source) } else null
    val grants = edits ?: initial
    ModelSelectionSheet(stringResource(R.string.local_bot_market_source), onDismiss = { open = false }) {
        LazyColumn(Modifier.fillMaxWidth().imePadding().testTag("bots.market.bindings"), contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            item { MarketInfo(source, grants) }
            item { Text("SHA-256 · " + source.releaseDigest, style = MaterialTheme.typography.bodySmall) }
            if (update != null && grants != null && grants.resources.isNotEmpty()) {
                item { Text(stringResource(R.string.local_bot_market_resource_hint)) }
                itemsIndexed(grants.resources, key = { _, row -> row.id }) { index, resource ->
                    fun change(text: String) = update(grants.edit(index, text))
                    OutlinedTextField(resource.text.orEmpty(), ::change,
                        label = { Text(resource.id + " · " + stringResource(if (resource.required)
                            R.string.local_bot_market_required else R.string.local_bot_market_optional)) },
                        modifier = Modifier.fillMaxWidth().testTag("bots.market.resource." + resource.id),
                        minLines = 2, maxLines = 8, colors = lingxiOutlinedColors())
                    if (resource.text != null) TextButton(onClick = { change("") }) {
                        Text(stringResource(R.string.local_bot_market_revoke))
                    }
                }
                if (!grants.valid) item {
                    Text(stringResource(R.string.local_bot_market_invalid_resources), color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
}
