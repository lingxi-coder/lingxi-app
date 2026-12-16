package com.lingxi.code.cron

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.bindings.client.*
import com.lingxi.code.conversation.displayText
import com.lingxi.code.bindings.runtime.*
import com.lingxi.code.bindings.android.*
import com.lingxi.code.clipboard.AndroidClipboardAdapter
import com.lingxi.code.location.AndroidLocationAdapter
import com.lingxi.code.notify.AndroidNotificationAdapter
import com.lingxi.code.share.AndroidShareAdapter
import com.lingxi.code.voice.audio.AndroidNativeMediaHostProvider
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/** Real JNI store path: isolated data, no network or model credentials. */
@RunWith(AndroidJUnit4::class)
class CronNativeRoundtripTest {
    @Test
    fun configuredTaskPersistsLifecycleAndModelAcrossStoreRebuild() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.cacheDir, "cron-native-${UUID.randomUUID()}").apply { mkdirs() }
        try {
            val config = CronAutomation.defaults("provider/model").change("name", "Daily brief")
                .withReasoning(ReasoningSelectionDto.Level("high"))
                .change("notificationPolicy", "failed").change("runMode", "task_session")
                .change("sessionMode", "code").change("sessionScopeKey", "scheduled")
            val store = buildAndroidCronStore(root.path, File(root, "runtime").path, null)
            val created = try {
                val task = store.createConfigured("0 9 * * *", "Summarize changes", true, config.json)
                assertEquals("provider/model", CronAutomation.from(task).model)
                store.updateAutomation(task.id, config.change("status", "paused").json)
            } finally { store.destroy() }
            val paths = com.lingxi.code.bindings.runtime.mobileUserDirectories(File(root, "runtime").path)
            val tasks = "${paths.configDirName}/scheduled_tasks.json"
            assertTrue(File(paths.scheduledCwd, tasks).isFile)
            assertFalse(File(root, tasks).exists())
            val rebuilt = buildAndroidCronStore(root.path, File(root, "runtime").path, null)
            try {
                val task = rebuilt.list().single()
                assertEquals(created.id, task.id)
                assertEquals("paused", CronAutomation.from(task).status)
                assertEquals("Daily brief", CronAutomation.from(task).name)
                assertEquals("task_session", CronAutomation.from(task).runMode)
                assertEquals("High", CronAutomation.from(task).reasoningLabel)
                assertEquals("failed", CronAutomation.from(task).notificationPolicy)
                assertNull(task.nextFireMs)
                assertTrue(rebuilt.dueOccurrences(System.currentTimeMillis().toULong()).isEmpty())
                val completed = rebuilt.updateAutomation(task.id, config.change("status", "completed").json)
                assertEquals("completed", JSONObject(completed.automationJson!!).getString("status"))
                assertEquals(1, rebuilt.list().size)
                assertTrue(rebuilt.delete(task.id))
                assertTrue(rebuilt.list().isEmpty())
            } finally { rebuilt.destroy() }
        } finally { root.deleteRecursively() }
    }
    @Test
    fun managedNoProjectSessionRestoresAcrossEngineRebuild(): Unit = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.filesDir.canonicalFile, "cron-session-${UUID.randomUUID()}").apply { mkdirs() }
        val runtime = com.lingxi.code.bundledWorkspaceTestConfiguration(context, root)
        val paths = com.lingxi.code.bindings.runtime.mobileUserDirectories(runtime.managedRoot)
        val workspace = File(paths.scheduledCwd).apply { mkdirs() }
        var id: String? = null
        var transcriptPath: String? = null
        try {
            repeat(2) { pass ->
                if (pass > 0) {
                    assertTrue(com.lingxi.code.bindings.runtime.waitForMobileSessionRelease(paths.configHome, checkNotNull(id), 8000u))
                }
                val events = Channel<ClientEvent>(Channel.UNLIMITED)
                val engine = buildAndroidEngine(
                    config = AndroidEngineLaunchConfigFfi(
                        appVersion = null,
                        appAgentHost = false, schedulerController = false,
                        apiBase = "https://invalid.example", model = "", sessionMode = SessionModeDto.CODE,
                        initialSessionId = id,
                        initialSessionTranscriptPath = transcriptPath,
                        visionDelegationEnabled = false, appFilesRoot = root.absolutePath, projectCwd = workspace.absolutePath,
                        providerConfig = AndroidProviderConfigFfi("{}", """{"mobileEnabledProfiles":[]}"""),
                        mobileLinux = runtime,
                        physicalMemoryBytes = 0u, hostEnvironment = null),
                    listener = object : AndroidEventListener {
                        override suspend fun onEvent(event: ClientEvent) {
                            if (event is ClientEvent.SessionResumed || event is ClientEvent.Error || event is ClientEvent.TurnEnded) events.trySend(event)
                        }
                        override suspend fun onWorkflowProgress(originSessionId: String, taskId: String, runId: String, progress: WorkflowProgressDto) {}
                    },
                    mediaHost = AndroidNativeMediaHostProvider.get(context.applicationContext), share = AndroidShareAdapter(),
                    location = AndroidLocationAdapter(), notifications = AndroidNotificationAdapter(), clipboard = AndroidClipboardAdapter(),
                    permissions = object : AndroidPermissionSink { override suspend fun onRequest(request: PermissionRequest) { error("No permission in settings test") } },
                    computerUse = null, shell = null, git = null, gitCredentialProvider = null, secureStorage = null, deviceControl = null)

                try {
                    if (pass == 0) {
                        val state = engine.workspaceState()
                        id = state.sessionId.removePrefix("sess:")
                        transcriptPath = state.transcriptPath.takeIf(String::isNotBlank)
                        checkNotNull(transcriptPath)
                        engine.submit(ClientCommand.SendPrompt(
                            text = ClientTextDto("Isolated cold restore fixture".map { it.code.toUShort() }),
                            visualizationContext = null, promptMode = null, images = emptyList(), turnId = null,
                        ))
                        withTimeout(60_000) {
                            while (true) {
                                when (events.receive()) {
                                    is ClientEvent.Error, is ClientEvent.TurnEnded -> break
                                    else -> Unit
                                }
                            }
                        }
                    } else withTimeout(20_000) {
                        while (true) {
                            when (val event = events.receive()) {
                                is ClientEvent.SessionResumed -> {
                                    assertEquals(checkNotNull(id), event.sessionId.removePrefix("sess:"))
                                    return@withTimeout
                                }
                                is ClientEvent.Error -> error(event.message.displayText())
                                else -> Unit
                            }
                        }
                    }
                } finally { engine.destroy(); events.close() }
            }
        } finally { root.deleteRecursively() }
    }

}
