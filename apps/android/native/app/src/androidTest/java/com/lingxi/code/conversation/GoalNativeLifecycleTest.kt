package com.lingxi.code.conversation

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.bindings.android.*
import com.lingxi.code.bindings.client.*
import com.lingxi.code.bindings.runtime.*
import com.lingxi.code.clipboard.AndroidClipboardAdapter
import com.lingxi.code.location.AndroidLocationAdapter
import com.lingxi.code.mobileWorkspaceTestConfiguration
import com.lingxi.code.notify.AndroidNotificationAdapter
import com.lingxi.code.secure.AndroidSecureStorageAdapter
import com.lingxi.code.settings.LinuxRuntimeBridge
import com.lingxi.code.settings.LinuxRuntimeMode
import com.lingxi.code.share.AndroidShareAdapter
import com.lingxi.code.voice.audio.AndroidNativeMediaHostProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class GoalNativeLifecycleTest {
    @Test
    fun workspaceTrustAndGoalLifecycle() = runBlocking {
        val oracle = InstrumentationRegistry.getArguments().getString("goalOracle")
        assumeTrue("Requires a loopback Goal oracle with adb reverse", oracle?.startsWith("http://127.0.0.1:") == true)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.filesDir.canonicalFile, "goal-${UUID.randomUUID()}").apply { mkdirs() }.canonicalFile
        val bundled = LinuxRuntimeBridge.configForWorkspace(context, LinuxRuntimeMode.MobileLinux)
        val mobileLinux = mobileWorkspaceTestConfiguration(root).copy(
            rootfsVersion = bundled.rootfsVersion,
            archiveSha256 = bundled.archiveSha256,
        )
        val directories = mobileUserDirectories(mobileLinux.managedRoot)
        val workspace = File(directories.codeCwd).apply { mkdirs() }
        val storage = AndroidSecureStorageAdapter(File(root, "secure-store"))
        val events = Channel<ClientEvent>(Channel.UNLIMITED)
        var engine: MobileEngineHandle? = null

        fun open(sessionId: String? = null, transcript: String? = null) = buildAndroidEngine(
            config = AndroidEngineLaunchConfigFfi(
                appVersion = null, appAgentHost = false, schedulerController = false,
                apiBase = checkNotNull(oracle), model = "anthropic/claude-sonnet-4-6", sessionMode = SessionModeDto.CODE,
                initialSessionId = sessionId, initialSessionTranscriptPath = transcript,
                visionDelegationEnabled = false, appFilesRoot = root.absolutePath, projectCwd = workspace.canonicalPath,
                providerConfig = AndroidProviderConfigFfi("{}", """{"mobileEnabledProfiles":["anthropic"]}"""),
                mobileLinux = mobileLinux, physicalMemoryBytes = 0u, hostEnvironment = null,
            ),
            listener = object : AndroidEventListener {
                override suspend fun onEvent(event: ClientEvent) { events.trySend(event) }
                override suspend fun onWorkflowProgress(
                    originSessionId: String, taskId: String, runId: String, progress: WorkflowProgressDto,
                ) {}
            },
            mediaHost = AndroidNativeMediaHostProvider.get(context.applicationContext),
            share = AndroidShareAdapter(), location = AndroidLocationAdapter(),
            notifications = AndroidNotificationAdapter(), clipboard = AndroidClipboardAdapter(),
            permissions = object : AndroidPermissionSink {
                override suspend fun onRequest(request: PermissionRequest) = error("Unexpected tool permission: $request")
            },
            computerUse = null, shell = null, git = null, gitCredentialProvider = null,
            secureStorage = storage, deviceControl = null,
        ).also { engine = it }

        suspend fun next(expect: String, predicate: (ClientEvent) -> Boolean): ClientEvent = try {
            withTimeout(60_000) {
                var event = events.receive()
                while (!predicate(event)) {
                    if (event is ClientEvent.Error) error("Waiting for $expect: ${event.message.displayText()}")
                    if (event is ClientEvent.AskUserQuestion) error("Unexpected question waiting for $expect: ${event.request}")
                    event = events.receive()
                }
                event
            }
        } catch (error: TimeoutCancellationException) {
            throw AssertionError("Timed out waiting for $expect", error)
        }

        suspend fun slash(text: String, id: ULong) =
            checkNotNull(engine).submit(ClientCommand.RunSlashCommand(text.toClientTextDto(), emptyList(), id))

        suspend fun result(id: ULong) =
            (next("slash $id") { it is ClientEvent.SlashCommandResult && it.turnId == id }
                as ClientEvent.SlashCommandResult).display.displayText()

        suspend fun trust(answer: String) {
            val request = (next("trust prompt") { it is ClientEvent.AskUserQuestion } as ClientEvent.AskUserQuestion).request
            val question = request.questions.single()
            assertEquals("Workspace trust", question.header.displayText())
            checkNotNull(engine).submit(ClientCommand.AnswerAskUserQuestion(
                request.requestId, AskUserQuestionAnswersDto(
                    listOf(AskUserQuestionAnswerDto(question.question, answer.toClientTextDto())),
                ),
            ))
        }

        suspend fun ended() {
            val event = next("successful turn") { it is ClientEvent.TurnEnded } as ClientEvent.TurnEnded
            assertEquals(TurnOutcomeDto.END_TURN, event.outcome)
        }

        suspend fun notice(text: String): String =
            (next(text) { it is ClientEvent.SystemNotice && it.message.displayText().contains(text) }
                as ClientEvent.SystemNotice).message.displayText()

        suspend fun clearBarrier(endpoint: String, method: String = "GET") = withContext(Dispatchers.IO) {
            val connection = URI.create("$oracle/fixture/$endpoint").toURL().openConnection() as HttpURLConnection
            try {
                connection.requestMethod = method
                connection.connectTimeout = 5_000
                connection.readTimeout = 35_000
                assertEquals(endpoint, 200, connection.responseCode)
            } finally {
                connection.disconnect()
            }
        }

        try {
            val linux = buildAndroidMobileLinuxRuntimeHandle(mobileLinux)
            try {
                val status = linux.stageAndRepairRootfs(object : AndroidMobileLinuxRootfsStager {
                    override suspend fun stage() = LinuxRuntimeBridge.stageBundledRootfs(context, mobileLinux)
                })
                assertEquals(MobileLinuxRootfsStateFfi.READY, status.state)
                val capability = linux.capability()
                assertTrue(capability.reason ?: "Expected a guest with host-backed mounts", capability.bindMounts)
            } finally {
                linux.destroy()
            }
            val first = open()
            val account = JSONObject().put("action", "add").put("expectedRevision", 0)
                .put("accountId", UUID.randomUUID().toString()).put("providerId", "anthropic")
                .put("displayName", "Goal loopback").put("executionBindingId", "anthropic").put("authKind", "api_key")
            first.providerAccountCommand(account.toString(), "test-only-local")
            slash("/goal", 1u)
            assertTrue(result(1u).contains("No goal set"))

            val refused = async { slash("/goal mobile-goal-clear", 2u) }
            trust("Decline")
            refused.await()
            assertTrue(result(2u).contains("only available in trusted workspaces"))

            val start = async { slash("/goal mobile-goal-clear", 3u) }
            trust("Trust for Goal")
            start.await()
            next("Goal kickoff turn") { it is ClientEvent.TurnStarted && it.turnId == 3uL }
            clearBarrier("clear-started")
            slash("/goal STOP", 4u)
            assertEquals("Goal cleared: mobile-goal-clear", result(4u))
            clearBarrier("clear-finished", "POST")
            ended()

            slash("/goal mobile-goal-achieved", 5u)
            val completion = notice("Goal achieved (")
            ended()
            slash("/goal", 6u)
            assertTrue(result(6u).contains("Goal achieved"))

            slash("/goal mobile-goal-impossible", 7u)
            notice("Goal couldn't be achieved (")
            ended()

            slash("/goal mobile-goal-pause", 8u)
            notice("Goal paused · goal checks kept finding it unmet")
            ended()
            slash("/goal", 9u)
            assertTrue(result(9u).contains("Goal paused"))

            val state = first.workspaceState()
            val sessionId = state.sessionId.removePrefix("sess:")
            val transcript = File(directories.configHome, "projects").walkTopDown()
                .first { it.isFile && it.name == "$sessionId.jsonl" }
            first.destroy()
            engine = null
            assertTrue(waitForMobileSessionRelease(directories.configHome, sessionId, 8_000u))
            open(sessionId, transcript.absolutePath)
            slash("/goal", 10u)
            val restored = result(10u)
            assertTrue(restored, restored.startsWith("Goal active\nrunning ") && restored.contains("Goal: mobile-goal-pause"))
            slash("/goal clear", 11u)
            assertEquals("Goal cleared: mobile-goal-pause", result(11u))
            slash("/goal mobile-goal-impossible", 12u)
            notice("Goal couldn't be achieved (")
            ended()

            val child = File(workspace, "untrusted").apply { mkdir() }
            val restoredEngine = checkNotNull(engine)
            val owner = restoredEngine.workspaceState().sessionId
            withTimeout(8_000) {
                while (true) {
                    try {
                        restoredEngine.changeWorkspace(child.absolutePath, owner)
                        break
                    } catch (error: ClientException.Rejected) {
                        // TurnEnded is delivered before the native turn owner releases the gate.
                        if (error.message != "working directory can only change while the session is idle") throw error
                        delay(25)
                    }
                }
            }
            val untrusted = async { slash("/goal mobile-goal-clear", 13u) }
            trust("Decline")
            untrusted.await()
            assertTrue(result(13u).contains("only available in trusted workspaces"))
            assertTrue(completion, completion.endsWith(" · 2 turns · 20 tokens)"))
        } finally {
            engine?.destroy()
            events.close()
            root.deleteRecursively()
        }
    }
}
