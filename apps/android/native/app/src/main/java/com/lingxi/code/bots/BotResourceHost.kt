package com.lingxi.code.bots

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.apps.UnifiedLocalApps
import com.lingxi.code.bindings.android.PersonalBotResourceHost
import com.lingxi.code.distribution
import com.lingxi.code.project.BotAccess
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.teams.DatasetResourceRef
import com.lingxi.code.teams.TeamHttp
import com.lingxi.code.teams.TEAMS_API_ROOT
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject

/** No SAF URI goes into the engine, project, session transcript or navigation request. */
internal data class BotChatFolder(val owner: String, val id: String) {
    suspend fun isCurrent(context: Context, record: com.lingxi.code.project.ProjectRecord): Boolean {
        return try {
            val auth = FirebaseAuth.getInstance()
            val account = auth.currentUser
            if (record.personalBot == null || owner != BotFolder.owner(account?.uid, record.id, record.createdAtEpochMillis)) return false
            BotWorkspace(context, owner) { auth.currentUser === account }.availableFolders().any { it.id == id }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { false }
    }

    fun bind(context: Context, session: String): Boolean {
        val key = key(owner, session) ?: return false
        val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
        if (prefs.contains(key)) return false
        prefs.edit().putString(key, id).apply()
        return true
    }

    companion object {
        private const val STORE = "personal-bot-workspaces"
        fun key(owner: String, session: String): String? {
            val canonical = runCatching { UUID.fromString(session).toString() }.getOrNull() ?: return null
            return if (canonical.equals(session, true)) "$owner:$canonical" else null
        }

        fun lookup(context: Context, owner: String, session: String): String? = key(owner, session)?.let {
            context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(it, null)
        }
    }
}

internal class BotResourceReview(val detail: String) {
    val answer = CompletableDeferred<Boolean>()

    companion object {
        val pending = MutableStateFlow<BotResourceReview?>(null)

        suspend fun confirm(detail: String) {
            val review = BotResourceReview(detail)
            check(pending.compareAndSet(null, review))
            try { check(withTimeoutOrNull(120_000) { review.answer.await() } == true) }
            finally { pending.compareAndSet(review, null) }
        }
    }
}

internal data class BotTable(val id: String, val title: String, val writable: Boolean)

internal object BotDatasets {
    suspend fun send(uid: String, id: String, command: JSONObject, mutation: Boolean = false,
                     validate: suspend () -> Unit = {}): JSONObject {
        check(distribution.datasetManagement)
        val auth = FirebaseAuth.getInstance()
        val user = checkNotNull(auth.currentUser).also { check(it.uid == uid) }
        val token = checkNotNull(TeamHttp.idToken(auth, user))
        val body = JSONObject().put("protocol", DatasetResourceRef.PROTOCOL_VERSION).put("dataset", id).put("command", command)
        if (mutation) body.put("operation", UUID.randomUUID().toString().replace("-", ""))
        validate()
        currentCoroutineContext().ensureActive()
        check(auth.currentUser === user)
        return TeamHttp.request("$TEAMS_API_ROOT/v1/teams/datasets", token, body).also {
            check(auth.currentUser === user)
        }
    }

    suspend fun discover(uid: String): List<BotTable> {
        val result = linkedMapOf<String, BotTable>()
        var cursor: String? = null
        val seen = mutableSetOf<String>()
        do {
            val response = send(uid, "", JSONObject().put("action", "discover")
                .put("scope", JSONObject().put("kind", "mine")).put("after", cursor))
            val rows = response.getJSONArray("resources")
            for (i in 0 until rows.length()) {
                val row = rows.getJSONObject(i)
                if (!row.isNull("via")) continue
                val ref = row.getJSONObject("reference")
                if (ref.optString("kind") != "dataset") continue
                val id = ref.getString("dataset")
                result[id] = BotTable(id, row.optString("title", id),
                    row.optString("access") == "edit" && row.optString("mode", "stored") == "stored")
            }
            cursor = response.opt("cursor") as? String
        } while (cursor != null && seen.add(cursor) && seen.size < 64)
        return result.values.toList()
    }

    /** Construct fresh commands, never forward a model-provided Teams envelope. */
    fun command(action: String, args: JSONObject, description: JSONObject): JSONObject {
        if (action == "query") {
            require(args.length() == 1)
            return JSONObject().put("action", if (description.optString("mode") == "live") "queryLive" else "query")
                .put("query", args.getJSONObject("query"))
        }
        require(action == "put" || action == "patch")
        val field = if (action == "put") "value" else "changes"
        val revision = args.get("expectedRevision")
        val version = description.get("schemaVersion")
        require(args.length() == 4 && (revision is Int || revision is Long) &&
            (version is Int || version is Long) && args.getLong("expectedRevision") in 0..9007199254740991L &&
            description.getLong("schemaVersion") in 1..9007199254740991L)
        return JSONObject().put("action", action).put("partition", args.get("partition") as String)
            .put("record", args.get("record") as String).put("expectedRevision", revision)
            .put("schemaVersion", version).put(field, args.getJSONObject(field))
    }
}

internal class BotResourceHost(private val context: Context) : PersonalBotResourceHost {
    override suspend fun perform(project: String, revision: Long, session: String, request: String): String =
        try { withContext(Dispatchers.IO) { execute(project, revision, session, JSONObject(request)) } }
        catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { "" }

    private suspend fun execute(project: String, revision: Long, session: String, request: JSONObject): String {
        val auth = FirebaseAuth.getInstance()
        val user = auth.currentUser
        fun live() = auth.currentUser === user
        suspend fun current() = loadBotProject(context, project).projects.single().record.also {
            check(live() && it.id == project && it.storageKind == ProjectStorageKind.Internal &&
                it.personalBot?.revision == revision)
        }
        val record = current()
        val access = record.personalBot?.botAccess ?: BotAccess()
        check(access.valid())
        val owner = BotFolder.owner(user?.uid, project, record.createdAtEpochMillis)
        val workspace = BotWorkspace(context, owner, ::live)
        val binding = BotChatFolder.lookup(context, owner, session)
        suspend fun folder() = binding?.let { id -> workspace.list().singleOrNull { it.id == id } }
        suspend fun validate() {
            currentCoroutineContext().ensureActive()
            val now = current()
            check(now.createdAtEpochMillis == record.createdAtEpochMillis && now.personalBot == record.personalBot)
        }
        suspend fun approve(detail: String) {
            BotResourceReview.confirm(record.name + "\n\n" + detail)
            validate()
        }

        val id = request.optString("id")
        val result = when (val action = request.getString("action")) {
            "fetch" -> true
            "list" -> {
                val selected = folder()
                val grants = access.json()
                JSONObject().put("folder", selected?.let {
                    JSONObject().put("name", it.label ?: it.name).put("writable", it.writable)
                }).put("localApps", if (distribution.localApps) grants.getJSONArray("localApps") else JSONArray())
                    .put("datasets", if (distribution.datasetManagement && user != null && access.account == user.uid)
                        grants.getJSONArray("datasets") else JSONArray())
                    .put("sandbox", access.sandbox).put("domains", grants.getJSONArray("domains"))
            }
            "files" -> JSONArray(workspace.files(checkNotNull(folder())))
            "read", "write" -> {
                val selected = checkNotNull(folder())
                val path = request.getString("path")
                val text = workspace.read(selected, path)
                val digest = teamDigest(text)
                if (action == "read") JSONObject().put("path", path).put("text", text).put("sha256", digest)
                else {
                    check(selected.writable && request.getString("expected") == digest)
                    val output = request.getString("text")
                    approve("$action · ${selected.label ?: selected.name} / $path\n\n$text\n\n→\n\n$output")
                    check(selected == folder())
                    workspace.write(selected, path, text, output)
                    JSONObject().put("path", path).put("sha256", teamDigest(output))
                }
            }
            "appStatus", "appStart", "appStop" -> {
                check(distribution.localApps)
                val grant = access.localApps.single { it.id == id }
                val apps = UnifiedLocalApps.get(context)
                val app = apps.get(id)
                check(app.currentRevision == grant.revision)
                if (action != "appStatus") {
                    approve("$action · ${app.name} · $id · v${grant.revision}")
                    check(apps.get(id).currentRevision == grant.revision)
                    if (action == "appStart") apps.start(id, revision = grant.revision) else apps.stop(id)
                }
                val run = (apps.request("status", id) as JSONObject).optJSONObject("run")
                check(run == null || run.getLong("revision") == grant.revision)
                JSONObject().put("name", app.name).put("phase", run?.getString("phase") ?: "stopped")
            }
            else -> {
                val uid = checkNotNull(user).uid
                val grant = checkNotNull(access.dataset(uid, id))
                val description = BotDatasets.send(uid, id, JSONObject().put("action", "describe"), validate = ::validate)
                val ref = description.getJSONObject("reference")
                check(ref.getString("kind") == "dataset" && ref.getString("dataset") == id &&
                    grant.permits(action, description.getString("access"), description.optString("mode", "stored")))
                when (action) {
                    "describe" -> description
                    "openReportReview" -> {
                        val args = request.getJSONObject("arguments")
                        val report = args.get("report") as String
                        check(args.length() == 1 && report.isNotBlank() && report.length <= 65536)
                        approve("$action · $id\n\n$report")
                        JSONObject().put("reviewed", true).put("published", false)
                    }
                    else -> {
                        val command = BotDatasets.command(action, request.getJSONObject("arguments"), description)
                        val write = action != "query"
                        if (write) approve("$id\n\n${command.toString(2)}")
                        BotDatasets.send(uid, id, command, write, ::validate)
                    }
                }
            }
        }
        validate()
        return result.toString()
    }
}
