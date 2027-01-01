package com.lingxi.code.bots

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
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
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.viewmodel.compose.viewModel
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.BuildConfig
import com.lingxi.code.R
import com.lingxi.code.apps.LocalAppBrowser
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.ModelSelectionSheet
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.market.MarketException
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.settings.SettingsRow
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.LocalTabHost
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI

@Composable
internal fun PersonalBotMarketAction(bot: PersonalBotRow) {
    var opened by remember(bot.record.id) { mutableStateOf(false) }
    SettingsRow(stringResource(R.string.local_bot_market_publish), icon = LXIconName.Globe, onTap = { opened = true })
    if (opened) {
        val auth = remember { FirebaseAuth.getInstance() }
        var user by remember { mutableStateOf(auth.currentUser) }
        DisposableEffect(auth) {
            val observer = FirebaseAuth.AuthStateListener { user = it.currentUser }
            auth.addAuthStateListener(observer)
            onDispose { auth.removeAuthStateListener(observer) }
        }
        // An account or Bot change invalidates the reviewed bytes and outstanding UI callbacks.
        key(user, bot.record.name, bot.profile.revision) {
            PersonalBotMarketDialog(bot, user) { opened = false }
        }
    }
}

@Composable
private fun PersonalBotMarketDialog(bot: PersonalBotRow, user: FirebaseUser?, dismiss: () -> Unit) {
    val context = LocalContext.current
    val tabs = LocalTabHost.current
    val store: ProjectStore = viewModel(key = "projects", factory = ProjectStore.factory(context))
    fun current(): Boolean {
        val state = store.state.value
        val record = state.projects.singleOrNull { it.record.id == bot.record.id }?.record
        return !state.storageUnavailable && record?.name == bot.record.name && record.personalBot == bot.profile
    }
    val publisher = remember(user, store) {
        user?.let { BotMarketPublisher.create(context.applicationContext, it, bot.record.id, ::current) }
    }
    var draft by remember {
        mutableStateOf(BotMarketDraft(bot.record.name, bot.profile.description, bot.profile.persona))
    }
    var preview by remember { mutableStateOf<BotMarketPackage?>(null) }
    var confirmed by remember(preview) { mutableStateOf<String?>(null) }
    var listingChange by remember(preview) { mutableStateOf<BotListingChange?>(null) }
    var receipt by remember { mutableStateOf<BotReleaseReceipt?>(null) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<Int?>(null) }
    var errorCode by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val scroll = rememberScrollState()
    fun perform(task: suspend () -> Unit) {
        if (busy) return
        busy = true
        feedback = null
        errorCode = null
        scope.launch {
            try {
                task()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (required: BotListingApproval) {
                listingChange = required.change
            } catch (failure: Exception) {
                val code = (failure as? MarketException)?.code
                feedback = when (code) {
                    "INVALID_BOT_FIELDS" -> R.string.local_bot_market_invalid
                    "INVALID_BOT_EXTRAS" -> R.string.local_bot_market_invalid_extras
                    "SECRET_MATERIAL_FORBIDDEN" -> R.string.local_bot_market_secret
                    "BOT_CHANGED" -> R.string.local_bot_market_changed
                    "REVISION_CONFLICT" -> R.string.local_bot_market_listing_conflict
                    "SIGN_IN_REQUIRED" -> R.string.local_bot_market_signin
                    else -> R.string.local_bot_market_failed
                }
                errorCode = code?.takeIf { feedback == R.string.local_bot_market_failed && it.matches(Regex("[A-Z0-9_]{1,64}")) }
            } finally {
                busy = false
            }
        }
    }
    fun submit(approved: BotListingChange? = null) {
        val prepared = preview ?: return
        val digest = confirmed ?: return
        if (publisher == null || digest != prepared.reviewDigest) return
        perform {
            receipt = publisher.submit(prepared, digest, approved)
            preview = null
        }
    }
    LaunchedEffect(publisher) {
        if (publisher != null) perform { receipt = publisher.latest() }
    }
    LaunchedEffect(preview) { scroll.scrollTo(0) }
    val export = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        val prepared = preview
        if (uri != null && prepared != null && confirmed == prepared.reviewDigest) {
            perform {
                withContext(Dispatchers.IO) {
                    if (!current()) throw MarketException("BOT_CHANGED")
                    checkNotNull(context.contentResolver.openOutputStream(uri, "wt")).use { it.write(prepared.bytes()) }
                }
                feedback = R.string.local_bot_market_exported
            }
        }
    }
    fun back() {
        if (busy) return
        if (preview == null) dismiss() else { confirmed = null; preview = null; feedback = null }
    }
    Dialog(onDismissRequest = ::back, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(modifier = Modifier.widthIn(max = 640.dp).fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().imePadding().testTag("bots.market")) {
                val prepared = preview
                PageTopBar(stringResource(if (prepared == null) R.string.local_bot_market_publish else R.string.local_bot_market_preview), ::back)
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                feedback?.let {
                    Text(listOfNotNull(stringResource(it), errorCode).joinToString(" · "),
                        Modifier.padding(horizontal = 16.dp),
                        color = if (it == R.string.local_bot_market_exported) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error)
                }
                Column(Modifier.verticalScroll(scroll).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(stringResource(R.string.local_bot_market_intro), style = MaterialTheme.typography.bodyMedium)
                    if (prepared == null) {
                        receipt?.let { saved ->
                            Text(stringResource(R.string.local_bot_market_status) + " · " + saved.status)
                            Text(stringResource(R.string.local_bot_market_listing) + " · " + saved.listing)
                            Text(stringResource(R.string.local_bot_market_release) + " · " + saved.version)
                            TextButton(enabled = !busy, onClick = { perform { receipt = publisher?.latest(refresh = true) } }) {
                                Text(stringResource(R.string.local_bot_market_refresh))
                            }
                            TextButton(enabled = !busy, onClick = { perform {
                                val url = URI(BuildConfig.LOCAL_APP_MARKET_API_ROOT).resolve("/mine")
                                check(url.scheme == "https" && url.host != null && url.userInfo == null)
                                context.startActivity(LocalAppBrowser.intent(url.toString()))
                            } }) { Text(stringResource(R.string.local_bot_market_manage)) }
                        }
                        MarketDraftForm(draft, !busy) { draft = it }
                        Button(enabled = !busy, modifier = Modifier.fillMaxWidth().testTag("bots.market.preview"),
                            onClick = {
                                val input = draft
                                perform {
                                    val pkg = withContext(Dispatchers.Default) { BotMarketPackage.prepare(input) }
                                    if (!current()) throw MarketException("BOT_CHANGED")
                                    preview = pkg
                                }
                            }) {
                            Text(stringResource(R.string.local_bot_market_preview))
                        }
                    } else {
                        Text(prepared.draft.name + " · " + prepared.draft.version, style = MaterialTheme.typography.titleMedium)
                        Text(prepared.draft.summary)
                        PublicPackageReview(prepared.draft)
                        for ((path, text) in listOf("persona.md" to prepared.draft.persona, "LICENSE" to prepared.draft.licenseText,
                            "lingxi-bot.json" to prepared.manifest)) {
                            OutlinedTextField(value = text, onValueChange = {}, label = { Text(path) }, readOnly = true,
                                modifier = Modifier.fillMaxWidth(), maxLines = 10, colors = lingxiOutlinedColors())
                        }
                        Text("SHA-256 · " + prepared.sha256, style = MaterialTheme.typography.bodySmall)
                        val checked = confirmed == prepared.reviewDigest
                        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("bots.market.confirm")
                            .toggleable(checked, enabled = !busy, role = Role.Checkbox) {
                                confirmed = if (it) prepared.reviewDigest else null
                            }, verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked, null, enabled = !busy)
                            Text(stringResource(R.string.local_bot_market_confirm), Modifier.padding(start = 8.dp))
                        }
                        if (publisher != null) {
                            Button(enabled = !busy && checked, modifier = Modifier.fillMaxWidth().testTag("bots.market.submit"), onClick = {
                                submit()
                            }) { Text(stringResource(R.string.local_bot_market_submit)) }
                        } else {
                            Text(stringResource(R.string.local_bot_market_signin))
                            TextButton(onClick = { dismiss(); tabs.openSettings(SettingsRoutes.ACCOUNT, AppTab.Bots) }) {
                                Text(stringResource(R.string.account_sign_in))
                            }
                        }
                        TextButton(enabled = !busy && checked, modifier = Modifier.fillMaxWidth(), onClick = {
                            perform { export.launch("bot-" + prepared.draft.version + ".zip") }
                        }) { Text(stringResource(R.string.local_bot_market_export)) }
                    }
                }
            }
        }
    }
    listingChange?.let { change ->
        AlertDialog(
            onDismissRequest = { listingChange = null },
            title = { Text(stringResource(R.string.local_bot_market_update_listing)) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.local_bot_market_update_notice))
                    if (change.name != change.newName) Text("${change.name} → ${change.newName}")
                    if (change.summary != change.newSummary) Text("${change.summary} → ${change.newSummary}")
                }
            },
            dismissButton = { TextButton(onClick = { listingChange = null }) { Text(stringResource(R.string.common_cancel)) } },
            confirmButton = {
                TextButton(enabled = !busy, onClick = { listingChange = null; submit(change) }) {
                    Text(stringResource(R.string.local_bot_market_update_listing))
                }
            }
        )
    }
}

@Composable
private fun MarketDraftForm(value: BotMarketDraft, enabled: Boolean, update: (BotMarketDraft) -> Unit) {
    @Composable fun field(label: Int, text: String, lines: Int = 1, change: (String) -> Unit) {
        OutlinedTextField(text, change, label = { Text(stringResource(label)) }, modifier = Modifier.fillMaxWidth(),
            singleLine = lines == 1, minLines = lines, maxLines = if (lines == 1) 1 else 10,
            enabled = enabled, shape = LXRadius.field, colors = lingxiOutlinedColors())
    }
    field(R.string.local_bot_market_name, value.name) { update(value.copy(name = it)) }
    field(R.string.local_bot_market_summary, value.summary, 2) { update(value.copy(summary = it)) }
    field(R.string.local_bot_market_version, value.version) { update(value.copy(version = it)) }
    field(R.string.local_bot_market_license, value.license) { update(value.copy(license = it)) }
    field(R.string.local_bot_market_license_text, value.licenseText, 3) { update(value.copy(licenseText = it)) }
    field(R.string.local_bot_market_persona, value.persona, 5) { update(value.copy(persona = it)) }
    PublicPackageFields(value, enabled, update)
}

/** Keep the raw multiline input while typing. Only explicit public lines enter the draft. */
@Composable
internal fun PublicPackageFields(value: BotMarketDraft, enabled: Boolean, update: (BotMarketDraft) -> Unit) {
    var expanded by remember {
        mutableStateOf(value.skills.isNotEmpty() || value.resources.isNotEmpty() || value.examples.isNotEmpty())
    }
    var resources by remember { mutableStateOf(value.resources.joinToString("\n")) }
    var examples by remember { mutableStateOf(value.examples.joinToString("\n")) }
    fun lines(text: String) = text.lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.toList()

    TextButton(onClick = { expanded = !expanded }, enabled = enabled, modifier = Modifier.testTag("bots.market.extras")) {
        Text(stringResource(R.string.local_bot_market_extras))
    }
    if (!expanded) return
    PublicSkills(value.skills, enabled) { update(value.copy(skills = it)) }
    OutlinedTextField(resources, {
        resources = it
        update(value.copy(resources = lines(it)))
    }, label = { Text(stringResource(R.string.local_bot_market_resource_ids)) },
        supportingText = { Text(stringResource(R.string.local_bot_market_resource_ids_hint)) },
        modifier = Modifier.fillMaxWidth().testTag("bots.market.resourceIDs"), enabled = enabled,
        minLines = 2, maxLines = 6, shape = LXRadius.field, colors = lingxiOutlinedColors())
    OutlinedTextField(examples, {
        examples = it
        update(value.copy(examples = lines(it)))
    }, label = { Text(stringResource(R.string.local_bot_market_example_lines)) },
        modifier = Modifier.fillMaxWidth().testTag("bots.market.examples"), enabled = enabled,
        minLines = 2, maxLines = 6, shape = LXRadius.field, colors = lingxiOutlinedColors())
}

@Composable
internal fun PublicPackageReview(draft: BotMarketDraft) {
    if (draft.skills.isNotEmpty()) PublicSkills(draft.skills, enabled = true)
    if (draft.resources.isNotEmpty()) {
        Text(stringResource(R.string.local_bot_market_resources) + " · " + stringResource(R.string.local_bot_market_required),
            style = MaterialTheme.typography.titleSmall)
        Text(draft.resources.joinToString("\n"))
    }
    if (draft.examples.isNotEmpty()) {
        Text(stringResource(R.string.local_bot_market_examples), style = MaterialTheme.typography.titleSmall)
        Text(draft.examples.joinToString("\n"))
    }
}

@Composable
private fun PublicSkills(
    skills: List<BotMarketDraftSkill>, enabled: Boolean, update: ((List<BotMarketDraftSkill>) -> Unit)? = null,
) {
    var editing by remember { mutableStateOf<Int?>(null) }
    var reading by remember { mutableStateOf<BotMarketDraftSkill?>(null) }
    if (skills.isNotEmpty()) {
        Text(stringResource(R.string.local_bot_market_skills), style = MaterialTheme.typography.titleSmall)
        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 240.dp)) {
            itemsIndexed(skills, key = { _, skill -> skill.name }) { index, skill ->
                TextButton(enabled = enabled, modifier = Modifier.testTag("bots.market.skill.$index"),
                    onClick = { if (update == null) reading = skill else editing = index }) {
                    Text(skill.path)
                }
            }
        }
    }
    reading?.let { skill ->
        ModelSelectionSheet(skill.path, onDismiss = { reading = null }) { MarketFileText { skill.text } }
    }
    if (update == null) return
    TextButton(onClick = { editing = skills.size }, enabled = enabled && skills.size < 100,
        modifier = Modifier.testTag("bots.market.addSkill")) { Text(stringResource(R.string.local_bot_market_add_skill)) }
    editing?.let { index ->
        PublicSkillEditor(skills, index, dismiss = { editing = null }) { skill ->
            val revised = skills.toMutableList()
            if (skill == null) revised.removeAt(index)
            else if (index == skills.size) revised.add(skill) else revised[index] = skill
            update(revised.toList())
            editing = null
        }
    }
}

@Composable
private fun PublicSkillEditor(
    skills: List<BotMarketDraftSkill>, index: Int, dismiss: () -> Unit, save: (BotMarketDraftSkill?) -> Unit,
) {
    val original = skills.getOrNull(index)
    var name by remember { mutableStateOf(original?.name.orEmpty()) }
    var text by remember { mutableStateOf(original?.text.orEmpty()) }
    var error by remember { mutableStateOf<Int?>(null) }
    var checking by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun submit() {
        if (checking) return
        val input = BotMarketDraftSkill(name, text)
        checking = true
        scope.launch {
            try {
                val skill = withContext(Dispatchers.Default) { input.validated() }
                if (skills.indices.any { it != index && skills[it].name.equals(skill.name, ignoreCase = true) }) {
                    error = R.string.local_bot_market_invalid_extras
                } else save(skill)
            } catch (failure: MarketException) {
                error = if (failure.code == "SECRET_MATERIAL_FORBIDDEN") R.string.local_bot_market_secret
                    else R.string.local_bot_market_invalid_extras
            } finally {
                checking = false
            }
        }
    }
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.widthIn(max = 640.dp).fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().imePadding()) {
                PageTopBar(original?.name ?: stringResource(R.string.local_bot_market_add_skill), dismiss) {
                    TextButton(onClick = ::submit, enabled = !checking && name.isNotBlank() && text.isNotBlank(),
                        modifier = Modifier.testTag("bots.market.saveSkill")) { Text(stringResource(R.string.common_save)) }
                }
                if (checking) LinearProgressIndicator(Modifier.fillMaxWidth())
                Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(stringResource(R.string.local_bot_market_skill_hint), style = MaterialTheme.typography.bodyMedium)
                    error?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
                    OutlinedTextField(name, { name = it; error = null }, enabled = !checking, singleLine = true,
                        label = { Text(stringResource(R.string.local_bot_market_skill_name)) },
                        modifier = Modifier.fillMaxWidth().testTag("bots.market.skillName"),
                        shape = LXRadius.field, colors = lingxiOutlinedColors())
                    OutlinedTextField(text, { text = it; error = null }, enabled = !checking, minLines = 6, maxLines = 18,
                        label = { Text(stringResource(R.string.local_bot_market_skill_text)) },
                        modifier = Modifier.fillMaxWidth().testTag("bots.market.skillText"),
                        shape = LXRadius.field, colors = lingxiOutlinedColors())
                    if (original != null) TextButton(onClick = { save(null) }, enabled = !checking,
                        modifier = Modifier.testTag("bots.market.deleteSkill")) {
                        Text(stringResource(R.string.common_delete), color = MaterialTheme.colorScheme.error)
                    }
                }
            }
        }
    }
}
