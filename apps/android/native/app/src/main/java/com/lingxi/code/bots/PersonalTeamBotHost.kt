package com.lingxi.code.bots

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.R
import com.lingxi.code.project.ProjectSnapshot
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.safety.SharingConsent
import com.lingxi.code.settings.ProviderAccountsState
import com.lingxi.code.teams.TeamMessageFailure
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** A foreground runner drains its admitted turn, including its last delivery and offline
 * report, before a worker or replacement engine can pick up the same deployment. */
internal object PersonalTeamHosting {
    private class Lease(val mutex: Mutex = Mutex(), var participants: Int = 0)
    private val owners = mutableMapOf<String, Lease>()
    val throttle = PersonalTeamHostThrottle()
    val visible = MutableStateFlow<Set<Any>>(emptySet())

    suspend fun <T> exclusive(deployment: String, block: suspend () -> T): T {
        val lease = synchronized(owners) {
            owners.getOrPut(deployment) { Lease() }.also { it.participants++ }
        }
        try {
            return lease.mutex.withLock { block() }
        } finally {
            synchronized(owners) { if (--lease.participants == 0) owners.remove(deployment) }
        }
    }
}

internal fun FirebaseAuth.hostUsers() = callbackFlow<FirebaseUser?> {
    val listener = FirebaseAuth.AuthStateListener { trySend(it.currentUser) }
    addAuthStateListener(listener)
    awaitClose { removeAuthStateListener(listener) }
}.distinctUntilChanged()

@Composable
internal fun PersonalTeamBotHost(
    projectStore: ProjectStore,
    accounts: StateFlow<ProviderAccountsState>,
    runHostedBot: HostedBotModel?,
) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val app = LocalContext.current.applicationContext
    val failed = stringResource(R.string.local_bot_host_failed)
    val delegated = stringResource(R.string.local_bot_host_delegated)
    DisposableEffect(lifecycle, app) {
        val owner = Any()
        fun visible(active: Boolean) {
            PersonalTeamHosting.visible.update { if (active) it + owner else it - owner }
        }
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> visible(true)
                Lifecycle.Event.ON_STOP -> {
                    visible(false)
                    PersonalTeamBackground.onStop(app)
                }
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        visible(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
        onDispose { visible(false); lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(app) {
        val store = PersonalTeamBindings.get(app)
        PersonalTeamBackground.reconcile(app, store)
    }
    // An engine replacement cancels its own restricted tasks instead of switching model
    // transports mid-request. A visibility change alone only closes admission to new tasks.
    LaunchedEffect(projectStore, accounts, app, runHostedBot) {
        if (runHostedBot == null) return@LaunchedEffect
        val auth = FirebaseAuth.getInstance()
        val store = PersonalTeamBindings.get(app)
        auth.hostUsers().collectLatest { user ->
            if (user != null) hostPersonalTeams(app, auth, user, store, projectStore, accounts, failed, delegated, runHostedBot)
        }
    }
}

internal fun teamRunner(
    app: Context,
    binding: PersonalTeamBinding,
    api: PersonalTeamApi,
    grant: String,
    authorized: () -> Boolean,
    polling: () -> Boolean,
    onePass: Boolean,
    failed: String,
    delegated: String,
    model: HostedBotModel,
): PersonalTeamHostRunner {
    fun current() = authorized() && grant == backgroundGrant(binding)
    val services = BotTeamServices(app, binding, ::current)
    return PersonalTeamHostRunner(
        binding = binding,
        decideReply = services::decide,
        synthesize = services::speak,
        authorized = ::current,
        send = { action, payload, id ->
            try {
                api.command(binding.teamId, binding.generation, action, payload, id) {
                    // Refreshing the Firebase token can outlive the foreground or this grant.
                    val closing = action == "heartbeatDeployment" && !payload.optBoolean("ready") ||
                        action == "completeTask" && payload.optString("outcome") == "failed"
                    if (!closing) check(current())
                    if ((action == "startTask" || action == "continueTask") && !polling()) {
                        throw TeamMessageFailure("HOST_ADMISSION_CLOSED", 409)
                    }
                }
            } catch (failure: TeamMessageFailure) {
                if (binding.friendUid != null && action == "heartbeatDeployment") {
                    PersonalTeamBindings.get(app).friendHostDenied(binding, failure.code)
                }
                throw failure
            }
        },
        history = { conversation, before -> api.history(binding.teamId, binding.generation, conversation, before) },
        model = model,
        failed = failed,
        delegated = delegated,
        checkpoints = PersonalTeamCheckpoints(app.noBackupFilesDir, grant, current = { it == binding && current() }),
        polling = polling,
        onePass = onePass,
        throttle = PersonalTeamHosting.throttle,
    )
}

/** A publication change only interrupts that Bot. A consent or account change stops
 * all running tasks before any of the new account's requests can be picked up. */
private suspend fun hostPersonalTeams(
    app: Context,
    auth: FirebaseAuth,
    user: FirebaseUser,
    store: PersonalTeamBindings,
    projects: ProjectStore,
    accounts: StateFlow<ProviderAccountsState>,
    failed: String,
    delegated: String,
    run: HostedBotModel,
) = withContext(Dispatchers.Default) {
    val api = PersonalTeamApi(user)
    val jobs = mutableMapOf<Pair<PersonalTeamBinding, Long>, Job>()
    val deployments = PersonalTeamHostIndex(PersonalTeamBinding::deploymentId)
    val projectIndex = PersonalTeamHostIndex<ProjectSnapshot> { it.record.id }
    combine(store.bindings, projects.state, accounts, SharingConsent.revision) { bindings, state, catalog, revision ->
        deployments.of(bindings).values.filter { it.canHost(user.uid, state, catalog, projectIndex) }
            .map { it to revision }.toSet()
    }.distinctUntilChanged().collect { active ->
        val removed = (jobs.keys - active).mapNotNull { jobs.remove(it) }
        removed.forEach { it.cancel() }
        removed.forEach { it.join() }
        if (active.isEmpty() || !SharingConsent.admit(prompt = false)) return@collect
        for (key in active - jobs.keys) {
            val (binding, revision) = key
            val grant = backgroundGrant(binding) ?: continue
            jobs[key] = launch {
                fun authorized() = auth.currentUser === user && revision == SharingConsent.revision.value &&
                    deployments.of(store.bindings.value)[binding.deploymentId] == binding &&
                    binding.canHost(user.uid, projects.state.value, accounts.value, projectIndex)
                fun visible() = PersonalTeamHosting.visible.value.isNotEmpty()
                while (currentCoroutineContext().isActive && authorized() && backgroundGrant(binding) == grant) {
                    PersonalTeamHosting.visible.first { it.isNotEmpty() }
                    PersonalTeamHosting.exclusive(binding.deploymentId) {
                        if (visible() && authorized()) {
                            teamRunner(app, binding, api, grant, ::authorized, ::visible, false, failed, delegated, run).run()
                        }
                    }
                }
            }
        }
    }
}
