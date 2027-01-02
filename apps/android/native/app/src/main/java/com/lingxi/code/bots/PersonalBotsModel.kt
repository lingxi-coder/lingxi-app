package com.lingxi.code.bots

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.conversation.ConversationSlashCommand
import com.lingxi.code.model.isNewConversationTitle
import com.lingxi.code.project.BotMarketGrantDraft
import com.lingxi.code.project.ComposerDraftCatalog
import com.lingxi.code.project.PersonalBotConflictException
import com.lingxi.code.project.PersonalBotProblem
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectSessionSummary
import com.lingxi.code.project.ProjectSnapshot
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.project.ReviewedBotFiles
import com.lingxi.code.project.validPersonalBotSkill
import com.lingxi.code.settings.ProviderAccountModelAvailability
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

internal data class PersonalBotRow(
    val record: ProjectRecord,
    val profile: PersonalBotProfile,
    val chats: List<ProjectSessionSummary>,
    val running: String?,
    val awaiting: String?,
) {
    val lastActivity: Long? get() = chats.firstOrNull()?.updatedAtEpochMillis
}

/** Name/description hits only need the history lookup if their subtitle is drawn. */
internal class PersonalBotMatch(val bot: PersonalBotRow, private val query: String) {
    val title by lazy(LazyThreadSafetyMode.NONE) {
        if (query.isEmpty()) null else bot.chats.firstOrNull { it.title.contains(query, ignoreCase = true) }?.title
    }

    fun matches() = query.isEmpty() || bot.record.name.contains(query, ignoreCase = true) ||
        bot.profile.description.contains(query, ignoreCase = true) || title != null
}

internal fun searchPersonalBots(rows: List<PersonalBotRow>, query: String): List<PersonalBotMatch> {
    val needle = query.trim()
    return rows.mapNotNull { PersonalBotMatch(it, needle).takeIf(PersonalBotMatch::matches) }
}

/** Project metadata is authoritative. Exclude empty session anchors and archived or non-resumable rows. */
internal fun personalBotRows(
    projects: List<ProjectSnapshot>,
    drafts: ComposerDraftCatalog? = null,
    running: String? = null,
    awaiting: String? = null,
): List<PersonalBotRow> = projects.mapNotNull { project ->
    val profile = project.record.personalBot ?: return@mapNotNull null
    val chats = (drafts?.project(project) ?: project).sessions.filter { session ->
        !session.isArchived && session.transcriptPath?.startsWith('/') == true &&
            (drafts != null || session.hasUserTitle || session.messageCount > 0 || !isNewConversationTitle(session.title))
    }.sortedByDescending { it.updatedAtEpochMillis }
    PersonalBotRow(project.record, profile, chats, running?.takeIf { id -> chats.any { it.sessionId == id } },
        awaiting?.takeIf { id -> chats.any { it.sessionId == id } })
}.sortedWith(compareByDescending<PersonalBotRow> { it.lastActivity ?: it.record.createdAtEpochMillis }
    .thenBy(String.CASE_INSENSITIVE_ORDER) { it.record.name }.thenBy { it.record.id })

internal fun personalBotModels(models: List<ProviderAccountModelAvailability>): List<String> =
    models.filter { it.hasEligibleAccounts && it.executionBindingId.isNotBlank() && it.modelId.isNotBlank() }
        .map { "${it.executionBindingId}/${it.modelId}" }.distinct()

internal data class BotSkillInfo(val source: String, val description: String = "")

private val sharedSkillSources = setOf("user", "managed", "bundled", "plugin")

/** Only share the safe presentation fields. Aliases, local project commands and private skill bodies stay with the owner. */
internal fun personalBotSkillInfo(commands: List<ConversationSlashCommand>): Map<String, BotSkillInfo> = buildMap {
    for (command in commands) {
        val name = command.name
        if (command.hidden || command.source !in sharedSkillSources || '\uFFFD' in name ||
            name.startsWith("market:") || name.startsWith("private:") || !validPersonalBotSkill(name)) continue
        val detail = command.menuDescription?.takeUnless { it.isBlank() } ?: command.description
        putIfAbsent(name, BotSkillInfo(command.source, detail.trim().take(300)))
    }
}

internal fun personalBotSkills(commands: List<ConversationSlashCommand>): List<String> =
    personalBotSkillInfo(commands).keys.sorted()

internal class PersonalBotSkillChoices(
    available: List<String>, previous: List<String>, selected: List<String>?,
    private val info: Map<String, BotSkillInfo> = emptyMap(),
) {
    val availableNames = available.toSet()
    val selectedNames = selected.orEmpty().toSet()
    private val ordered = (availableNames + previous + selectedNames).sorted()

    fun source(name: String): String = when {
        name !in availableNames -> "missing"
        name.startsWith("private:") -> "private"
        name.startsWith("market:") -> "market"
        else -> info[name]?.source ?: "shared"
    }

    fun description(name: String): String = info[name]?.description.orEmpty()

    fun matching(query: String, filter: String = "all", labels: Map<String, String> = emptyMap()): List<String> {
        val needle = query.trim()
        if (needle.isEmpty() && filter == "all") return ordered
        return ordered.filter { name ->
            val source = source(name)
            val keep = when (filter) {
                "all" -> true
                "selected" -> name in selectedNames
                "available" -> name in availableNames
                else -> source == filter
            }
            keep && (needle.isEmpty() || name.contains(needle, true) || source.contains(needle, true) ||
                labels[source]?.contains(needle, true) == true || description(name).contains(needle, true))
        }
    }

    /** Bulk selection never approves a private script, market import or unavailable entry. */
    fun additions(visible: List<String>) = visible.filter { it !in selectedNames && source(it) in sharedSkillSources }
}

internal data class PersonalBotDraft(
    val expected: ProjectRecord?,
    val name: String = expected?.name.orEmpty(),
    val profile: PersonalBotProfile = expected?.personalBot ?: PersonalBotProfile(),
    val install: ReviewedBotFiles? = null,
    val grants: BotMarketGrantDraft? = null,
) {
    init { require(grants == null || grants.source === profile.market) }

    val dirty: Boolean get() = grants != null || name != expected?.name.orEmpty() || profile != (expected?.personalBot ?: PersonalBotProfile())
    val authorized: Boolean get() = install?.authorized?.invoke() ?: true

    fun withGrants(value: BotMarketGrantDraft) = copy(grants = value.takeUnless { it.resources == it.source.resources })

    // A deleted or recreated project is never a replacement for a draft.
    fun replacement(current: ProjectRecord?): PersonalBotDraft? {
        if (expected == null || current?.personalBot == null || expected.id != current.id ||
            expected.createdAtEpochMillis != current.createdAtEpochMillis ||
            (expected.name == current.name && expected.personalBot == current.personalBot)) return null
        return PersonalBotDraft(current)
    }

    fun profileForSave(): PersonalBotProfile = grants?.let {
        profile.copy(market = it.source.copy(resources = it.resources))
    } ?: profile
}

private fun observeMarketAccount(changed: () -> Unit): AutoCloseable {
    val auth = FirebaseAuth.getInstance()
    val listener = FirebaseAuth.AuthStateListener { changed() }
    auth.addAuthStateListener(listener)
    return AutoCloseable { auth.removeAuthStateListener(listener) }
}

/** Keep large, private persona and memory drafts out of the saved-instance-state Bundle.
 * While the activity lives, the same draft survives resizing, tab changes and remote links. */
internal class PersonalBotsModel(
    private val watchAccount: (() -> Unit) -> AutoCloseable = ::observeMarketAccount,
) : ViewModel() {
    var query by mutableStateOf("")
    var selectedId by mutableStateOf<String?>(null)
    private var activeDraft by mutableStateOf<PersonalBotDraft?>(null)
    // A render may precede delivery of Firebase's auth change notification.
    val draft: PersonalBotDraft? get() = activeDraft?.takeIf { it.authorized }
    var confirmingRemoval by mutableStateOf<ProjectRecord?>(null)
        private set
    var discarding by mutableStateOf(false)
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf<Int?>(null)
        private set
    private var pendingReview: PersonalBotDraft? = null
    private var accountWatch: AutoCloseable? = null

    // Keep listening while a package is queued, including when the Bots tab is off screen.
    private fun updateAccountWatch() {
        if (activeDraft?.install != null || pendingReview?.install != null) {
            if (accountWatch == null) accountWatch = watchAccount(::discardUnauthorizedReviews)
        } else {
            accountWatch?.close()
            accountWatch = null
        }
    }

    override fun onCleared() {
        accountWatch?.close()
        accountWatch = null
    }

    fun discardUnauthorizedReviews() {
        val expiredPending = pendingReview?.authorized == false
        if (expiredPending) pendingReview = null
        if (activeDraft?.authorized == false) {
            discarding = false
            advance()
        } else if (expiredPending) updateAccountWatch()
    }

    /** A proposal opens only a new form. Let the owner finish any earlier draft first. */
    fun review(proposal: PersonalBotDraft) {
        discardUnauthorizedReviews()
        if (!proposal.authorized) return
        if (busy || draft?.dirty == true || confirmingRemoval != null) {
            pendingReview = proposal
            updateAccountWatch()
        } else {
            edit(proposal)
        }
    }

    private fun advance() {
        activeDraft = pendingReview?.takeIf { it.authorized }
        pendingReview = null
        error = null
        updateAccountWatch()
    }

    fun edit(value: PersonalBotDraft) {
        if (busy) return
        if (!value.authorized) {
            discardUnauthorizedReviews()
            return
        }
        activeDraft = value
        error = null
        updateAccountWatch()
    }

    fun cancelEdit() {
        if (busy) return
        if (draft?.dirty == true) discarding = true else discard()
    }

    fun discard() {
        discarding = false
        advance()
    }

    fun confirmRemoval(record: ProjectRecord?) {
        if (busy) return
        confirmingRemoval = record
        error = null
        if (record == null) advance()
    }

    fun save(store: ProjectStore) {
        val form = draft ?: return discardUnauthorizedReviews()
        val profile = form.profileForSave()
        val problem = profile.validationError(form.name)
        if (problem != null) {
            error = when (problem) {
                PersonalBotProblem.NameRequired -> R.string.local_bot_name_required
                PersonalBotProblem.InvalidName -> R.string.local_bot_invalid_name
                PersonalBotProblem.InvalidDescription -> R.string.local_bot_invalid_description
                PersonalBotProblem.InvalidPersona -> R.string.local_bot_invalid_persona
                PersonalBotProblem.InvalidMemory -> R.string.local_bot_invalid_memory
                PersonalBotProblem.InvalidModel -> R.string.local_bot_invalid_model
                PersonalBotProblem.InvalidPermissionMode -> R.string.local_bot_invalid_permission
                PersonalBotProblem.InvalidSkills -> R.string.local_bot_invalid_skills
                PersonalBotProblem.InvalidResources -> R.string.local_bot_market_invalid_resources
            }
            return
        }
        mutate {
            val saved = when {
                form.expected != null -> store.updatePersonalBot(form.expected, form.name, profile)
                form.install != null -> store.installPersonalBot(form.name, profile, form.install)
                else -> store.createPersonalBot(form.name, profile)
            }
            if (activeDraft === form) {
                query = ""
                selectedId = saved.record.id
                advance()
            }
        }
    }

    fun remove(store: ProjectStore) {
        val expected = confirmingRemoval ?: return
        mutate {
            store.removePersonalBot(expected)
            selectedId = null
            confirmingRemoval = null
            advance()
        }
    }

    private fun mutate(change: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        viewModelScope.launch {
            try {
                change()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: PersonalBotConflictException) {
                error = R.string.local_bot_conflict
            } catch (_: Exception) {
                error = R.string.local_bot_save_error
            } finally {
                busy = false
            }
        }
    }
}
