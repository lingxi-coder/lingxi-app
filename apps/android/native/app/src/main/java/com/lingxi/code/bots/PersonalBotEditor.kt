package com.lingxi.code.bots

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.ModelSelectionSheet
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.conversation.permissionModeLabel
import com.lingxi.code.project.MAX_PERSONAL_BOT_SKILLS
import com.lingxi.code.settings.RadioList
import com.lingxi.code.settings.RadioOption
import com.lingxi.code.settings.SettingsRow
import com.lingxi.code.settings.SettingsSection
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.lingxiOutlinedColors

@Composable
internal fun PersonalBotEditor(
    draft: PersonalBotDraft,
    available: List<String>,
    busy: Boolean,
    error: Int?,
    onChange: (PersonalBotDraft) -> Unit,
    onBack: () -> Unit,
    onSave: () -> Unit,
    skills: List<String> = emptyList(),
    sources: List<Pair<String, String>> = emptyList(),
    skillInfo: Map<String, BotSkillInfo> = emptyMap(),
    onReload: (() -> Unit)? = null,
) {
    val profile = draft.profile
    var confirmingReload by remember { mutableStateOf(false) }
    var choosingModel by remember { mutableStateOf(false) }
    var editingAccess by remember { mutableStateOf(false) }
    var editingVoice by remember { mutableStateOf(false) }
    var editingPrivate by remember { mutableStateOf(false) }
    var editingSources by remember { mutableStateOf(false) }
    var choosingSkills by remember { mutableStateOf(false) }
    Column(Modifier.widthIn(max = 640.dp).fillMaxSize().testTag("bots.personal.form")) {
        PageTopBar(stringResource(if (draft.expected == null) R.string.local_bot_new else R.string.local_bot_edit), onBack) {
            TextButton(onClick = onSave, enabled = !busy && onReload == null && (draft.expected == null || draft.dirty), modifier = Modifier.testTag("bots.personal.save")) {
                Text(stringResource(when {
                    draft.install != null -> R.string.local_bot_market_install
                    draft.expected == null -> R.string.common_create
                    else -> R.string.common_save
                }))
            }
        }
        if (busy) Text(stringResource(R.string.local_bot_saving), Modifier.padding(horizontal = 16.dp))
        if (onReload != null) {
            Row(Modifier.padding(horizontal = 16.dp), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                Text(stringResource(R.string.bot_edit_changed), Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                TextButton(onClick = { confirmingReload = true }, enabled = !busy,
                    modifier = Modifier.testTag("bots.edit.reload")) { Text(stringResource(R.string.bot_edit_reload)) }
            }
            if (confirmingReload) AlertDialog(
                onDismissRequest = { confirmingReload = false },
                title = { Text(stringResource(R.string.bot_edit_reload)) },
                text = { Text(stringResource(R.string.bot_edit_reload_hint)) },
                confirmButton = { TextButton(onClick = { confirmingReload = false; onReload() }) {
                    Text(stringResource(R.string.bot_edit_reload))
                } },
                dismissButton = { TextButton(onClick = { confirmingReload = false }) { Text(stringResource(R.string.cron_keep_editing)) } },
            )
        } else if (error != null) Text(stringResource(error), Modifier.padding(horizontal = 16.dp),
            color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            BotTextField(R.string.teams_settings_channel_name, "name", draft.name, !busy, 1) { onChange(draft.copy(name = it)) }
            BotTextField(R.string.teams_settings_channel_description, "description", profile.description, !busy, 2) {
                onChange(draft.copy(profile = profile.copy(description = it)))
            }
            BotTextField(R.string.local_bot_persona, "persona", profile.persona, !busy, 5) {
                onChange(draft.copy(profile = profile.copy(persona = it)))
            }
            BotTextField(R.string.local_bot_memory, "memory", profile.memory, !busy, 3) {
                onChange(draft.copy(profile = profile.copy(memory = it)))
            }
            SettingsSection {
                profile.market?.let { source ->
                    BotMarketSourceRow(source, draft.grants) {
                        if (!busy) onChange(draft.withGrants(it))
                    }
                }
                SettingsRow(
                    label = stringResource(R.string.session_details_model),
                    icon = LXIconName.Brain,
                    value = profile.model.ifBlank { stringResource(R.string.settings_provider_default_model) },
                    onTap = if (busy) null else ({ choosingModel = true }),
                )
                SettingsRow(stringResource(R.string.bot_voice_title), icon = LXIconName.AudioWave,
                    value = stringResource(when (profile.voice?.reply) {
                        "voice" -> R.string.bot_voice_always
                        "text" -> R.string.bot_voice_text
                        else -> R.string.bot_voice_follow
                    }), onTap = if (busy) null else ({ editingVoice = true }))
                SettingsRow(stringResource(R.string.bot_scope_title), icon = LXIconName.Folder,
                    onTap = if (busy) null else ({ editingAccess = true }))
                SettingsRow(stringResource(R.string.local_bot_private_skills), icon = LXIconName.Skill,
                    value = profile.privateSkills.size.toString(), onTap = if (busy) null else ({ editingPrivate = true }))
                SettingsRow(stringResource(R.string.local_bot_sources), icon = LXIconName.Branch,
                    value = profile.delegationSources?.size?.toString() ?: stringResource(R.string.local_bot_sources_all),
                    onTap = if (busy) null else ({ editingSources = true }))
                SettingsRow(
                    label = stringResource(R.string.local_bot_skills),
                    icon = LXIconName.Skill,
                    value = profile.skillNames?.let { stringResource(R.string.local_bot_skills_selected) + " · " + it.size }
                        ?: stringResource(R.string.local_bot_skills_all),
                    onTap = if (busy) null else ({ choosingSkills = true }),
                    isLast = true,
                )
            }
            SettingsSection(label = stringResource(R.string.settings_permission_mode_title), footer = stringResource(R.string.local_bot_apply_hint)) {
                val permissions = listOf(
                    "default" to R.string.settings_permission_mode_default_detail,
                    "auto" to R.string.settings_permission_mode_auto_detail,
                    "acceptEdits" to R.string.settings_permission_mode_accept_edits_detail,
                )
                RadioList(permissions.map { (mode, detail) ->
                    RadioOption(mode, permissionModeLabel(mode) ?: mode, stringResource(detail))
                }, selected = profile.permissionMode, onSelect = { onChange(draft.copy(profile = profile.copy(permissionMode = it))) })
            }
        }
    }
    if (editingAccess) BotAccessEditor(profile.botAccess ?: com.lingxi.code.project.BotAccess(), { editingAccess = false }) {
        onChange(draft.copy(profile = profile.copy(botAccess = it)))
        editingAccess = false
    }
    if (editingVoice) BotVoiceEditor(profile.voice, { editingVoice = false }) {
        onChange(draft.copy(profile = profile.copy(voice = it)))
        editingVoice = false
    }
    if (editingPrivate) BotContentDialog(draft.expected, profile, { editingPrivate = false }) {
        onChange(draft.copy(profile = it))
    }
    if (editingSources) ModelSelectionSheet(stringResource(R.string.local_bot_sources), { editingSources = false }) {
        val allowed = profile.delegationSources
        fun set(ids: List<String>?) = onChange(draft.copy(profile = profile.copy(delegationSources = ids)))
        LazyColumn(Modifier.weight(1f)) {
            item {
                Text(stringResource(R.string.local_bot_sources_hint), Modifier.padding(16.dp))
                ListItem(headlineContent = { Text(stringResource(R.string.local_bot_sources_all)) },
                    trailingContent = { Switch(allowed == null, null) },
                    modifier = Modifier.toggleable(allowed == null, role = Role.Switch) { set(if (it) null else emptyList()) })
            }
            if (allowed != null) {
                val names = sources.toMap()
                items((names.keys + allowed).toList(), key = { it }) { id ->
                    val checked = id in allowed
                    val enabled = checked || allowed.size < 128
                    ListItem(headlineContent = { Text(names[id] ?: id) },
                        trailingContent = { Checkbox(checked, null, enabled = enabled) },
                        modifier = Modifier.toggleable(checked, role = Role.Checkbox, enabled = enabled) {
                            set(if (it) allowed + id else allowed - id)
                        })
                }
            }
        }
    }
    if (choosingModel) {
        BotModelPicker(available, profile.model, onDismiss = { choosingModel = false }) {
            choosingModel = false
            onChange(draft.copy(profile = profile.copy(model = it)))
        }
    }
    if (choosingSkills) {
        val marketSkills = profile.market?.skills.orEmpty()
        val availableSkills = remember(marketSkills, skills, profile.privateSkills) {
            profile.privateSkills.map { it.command } + marketSkills.map { it.command } + skills
        }
        BotSkillPicker(availableSkills, profile.skillNames, skillInfo, explicit = marketSkills.isNotEmpty(),
            onDismiss = { choosingSkills = false }) {
            onChange(draft.copy(profile = profile.copy(skillNames = it)))
        }
    }
}

@Composable
internal fun BotSkillPicker(available: List<String>, selected: List<String>?, info: Map<String, BotSkillInfo>, explicit: Boolean,
                           onDismiss: () -> Unit, onChange: (List<String>?) -> Unit) {
    var previous by remember { mutableStateOf(selected.orEmpty()) }
    var query by remember { mutableStateOf("") }
    // Switching the mode temporarily must not forget saved entries absent from the current catalog.
    var filter by remember { mutableStateOf("all") }
    val labels = linkedMapOf(
        "all" to stringResource(R.string.bot_tasks_all),
        "selected" to stringResource(R.string.bot_catalog_selected),
        "available" to stringResource(R.string.bot_catalog_available),
        "missing" to stringResource(R.string.skills_unavailable),
        "private" to stringResource(R.string.local_bot_private_skills),
        "market" to stringResource(R.string.bot_catalog_market),
        "user" to stringResource(R.string.skills_source_user),
        "bundled" to stringResource(R.string.skills_source_bundled),
        "managed" to stringResource(R.string.skills_source_managed),
        "plugin" to stringResource(R.string.skills_source_plugin),
    )
    val catalog = remember(available, previous, selected, info) { PersonalBotSkillChoices(available, previous, selected, info) }
    val choices = remember(catalog, query, filter, labels) { catalog.matching(query, filter, labels) }
    val additions = remember(catalog, choices) { catalog.additions(choices) }
    val visible = remember(choices) { choices.toSet() }
    ModelSelectionSheet(stringResource(R.string.local_bot_skills), onDismiss) {
        LazyColumn(Modifier.weight(1f).testTag("bots.personal.skillOptions")) {
            item {
                if (!explicit) RadioList(listOf(
                    RadioOption("all", stringResource(R.string.local_bot_skills_all)),
                    RadioOption("selected", stringResource(R.string.local_bot_skills_selected)),
                ), selected = if (selected == null) "all" else "selected", onSelect = { mode ->
                    if (mode == "all") {
                        if (selected != null) previous = selected
                        onChange(null)
                    } else if (selected == null) onChange(previous)
                })
                Text(stringResource(R.string.local_bot_skills_hint), Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (selected != null) {
                item {
                    OutlinedTextField(query, { query = it }, label = { Text(stringResource(R.string.chat_tool_verb_search)) },
                        singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp), colors = lingxiOutlinedColors(),
                        trailingIcon = { Text("${selected.size} / $MAX_PERSONAL_BOT_SKILLS", Modifier.padding(end = 12.dp)) })
                }
                item {
                    Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        labels.forEach { (source, label) ->
                            FilterChip(filter == source, { filter = source }, { Text(label) },
                                modifier = Modifier.testTag("bots.skill.filter.$source"))
                        }
                    }
                    val tooMany = additions.size + selected.size > MAX_PERSONAL_BOT_SKILLS
                    Row(Modifier.padding(horizontal = 8.dp)) {
                        TextButton({ onChange(selected + additions) }, enabled = additions.isNotEmpty() && !tooMany) {
                            Text(stringResource(R.string.bot_catalog_add))
                        }
                        TextButton({ onChange(selected.filterNot { it in visible }) }, enabled = selected.any { it in visible }) {
                            Text(stringResource(R.string.bot_catalog_clear))
                        }
                    }
                    if (tooMany) Text(stringResource(R.string.bot_catalog_limit), Modifier.padding(horizontal = 16.dp),
                        style = MaterialTheme.typography.bodySmall)
                }
                if (choices.isEmpty()) item {
                    Text(stringResource(if (query.isBlank()) R.string.skills_empty_state else R.string.drawer_no_match), Modifier.padding(16.dp))
                }
                items(choices, key = { it }) { name ->
                    val checked = name in catalog.selectedNames
                    val enabled = checked || name in catalog.availableNames && selected.size < MAX_PERSONAL_BOT_SKILLS
                    ListItem(
                        headlineContent = { Text(name) },
                        supportingContent = {
                            Text(listOfNotNull(labels[catalog.source(name)] ?: labels["available"], catalog.description(name).takeIf { it.isNotEmpty() })
                                .joinToString(" · "), maxLines = 3)
                        },
                        trailingContent = { Checkbox(checked, null, enabled = enabled) },
                        modifier = Modifier.toggleable(checked, enabled = enabled, role = Role.Checkbox) { value ->
                            onChange(if (value) selected + name else selected - name)
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun BotTextField(label: Int, tag: String, value: String, enabled: Boolean, lines: Int, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value, onValueChange = onChange, label = { Text(stringResource(label)) },
        singleLine = lines == 1, minLines = lines, maxLines = if (lines == 1) 1 else 12,
        enabled = enabled, shape = LXRadius.field, colors = lingxiOutlinedColors(),
        modifier = Modifier.fillMaxWidth().testTag("bots.personal.$tag"),
    )
}

@Composable
private fun BotModelPicker(available: List<String>, selected: String, onDismiss: () -> Unit, onSelect: (String) -> Unit) {
    var query by remember { mutableStateOf("") }
    val matching = remember(available, query) { available.filter { it.contains(query.trim(), ignoreCase = true) } }
    val defaultLabel = stringResource(R.string.settings_provider_default_model)
    ModelSelectionSheet(stringResource(R.string.session_details_model), onDismiss) {
        OutlinedTextField(query, { query = it }, label = { Text(stringResource(R.string.composer_search_models_placeholder)) },
            singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp), colors = lingxiOutlinedColors())
        LazyColumn(Modifier.weight(1f)) {
            item { RadioList(listOf(RadioOption("", defaultLabel)), selected, onSelect) }
            if (matching.isEmpty()) item { Text(stringResource(R.string.composer_no_matching_models), Modifier.padding(16.dp)) }
            items(matching, key = { it }) { reference ->
                RadioList(listOf(RadioOption(reference, reference)), selected, onSelect)
            }
        }
    }
}
