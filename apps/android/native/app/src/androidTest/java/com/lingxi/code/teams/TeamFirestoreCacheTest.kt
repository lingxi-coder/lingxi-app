package com.lingxi.code.teams

import android.app.Application
import androidx.test.platform.app.InstrumentationRegistry
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/** Runs only against the explicit local Teams cache acceptance fixture. */
class TeamFirestoreCacheTest {
    @Test fun sdkCacheReopensOfflineAndStreamsOldChangesReadMarksAndRevocation() = runBlocking {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        assumeTrue("Explicit local emulator acceptance only", InstrumentationRegistry.getArguments().getString("teamsCacheEmulator") == "true")
        val application = instrumentation.targetContext.applicationContext as Application
        val base = "http://127.0.0.1:41791"
        val fixture = TeamHttp.request("$base/fixture?client=android", "emulator-only", null)
        val options = FirebaseOptions.Builder().setProjectId("demo-lingxi-teams-t0").setApiKey("AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").setApplicationId("1:123456789:android:0123456789abcdef").build()
        val name = "teams-cache-acceptance"
        val phase = InstrumentationRegistry.getArguments().getString("teamsCachePhase")
        require(phase == "warm" || phase == "offline") { "Explicit warm/offline phase required" }
        val app = FirebaseApp.initializeApp(application, options, name)
        val auth = FirebaseAuth.getInstance(app)
        val db = FirebaseFirestore.getInstance(app)
        var model: TeamMessagingModel? = null
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val uid = fixture.getString("uid")
        val teamId = fixture.getString("teamId")
        val id = fixture.getString("conversationId")
        val team = TeamSummary(teamId, "SDK cache fixture", 1, "owner", 1)
        suspend fun until(predicate: () -> Boolean) { withTimeout(20000) { while (!predicate()) delay(20) } }
        // Exercise the same paged history the conversation screen requests, including offline.
        suspend fun loadWindow(current: TeamMessagingModel, offline: Boolean) {
            until {
                val state = current.state.value
                state.offline == offline && !state.loadingHistory && state.cache?.threads?.containsKey(id) == true
            }
            val thread = { current.state.value.cache!!.threads.getValue(id) }
            while (thread().hasEarlier) {
                val before = thread().messages.size
                instrumentation.runOnMainSync { current.loadEarlier(id) }
                until { !current.state.value.loadingHistory && thread().messages.size > before }
            }
            assertEquals((1L..125L).toList(), thread().messages.map { it.seq })
            assertEquals(offline, current.state.value.offline)
        }
        fun start() { instrumentation.runOnMainSync { model = TeamMessagingModel(scope, File(application.noBackupFilesDir, "team-messages"), base, auth, db).also { it.start(uid, team); it.select(id) } } }
        try {
            auth.useEmulator("127.0.0.1", 9098); db.useEmulator("127.0.0.1", 8085)
            if (phase == "warm") {
                auth.signInWithCustomToken(fixture.getString("customToken")).await()
                start(); val current = requireNotNull(model)
                loadWindow(current, offline = false)
                assertEquals("Body 1", current.state.value.cache!!.threads.getValue(id).messages.first().text)
                assertEquals(0L, current.state.value.cache!!.conversations.first().lastReadSeq)
                // The pointer on the conversation document round-trips through the strict parser (SPEC section 8.4).
                val pointer = requireNotNull(current.state.value.cache!!.conversations.first().lastMessage)
                assertEquals("message-125", pointer.id); assertEquals(125L, pointer.seq); assertEquals("Body 125", pointer.preview)
                assertEquals("user", pointer.authorKind); assertEquals(uid, pointer.authorUid); assertFalse(pointer.recalled); assertNotNull(pointer.atMs)
                println("TEAMS_CACHE warm-server-snapshot 125")
                return@runBlocking
            }
            assertEquals(uid, auth.currentUser?.uid)
            db.disableNetwork().await()
            start(); val current = requireNotNull(model)
            loadWindow(current, offline = true)
            // The cached directory keeps the pointer too (offline preview and time of the conversation list).
            assertEquals("message-125", current.state.value.cache!!.conversations.first().lastMessage?.id)
            println("TEAMS_CACHE disk-cache-offline-process-restart 125")
            TeamHttp.request("$base/edit?client=android", "emulator-only", null)
            assertEquals("Body 1", current.state.value.cache!!.threads.getValue(id).messages.first().text)
            db.enableNetwork().await()
            loadWindow(current, offline = false)
            val messages = current.state.value.cache!!.threads.getValue(id).messages
            assertEquals("Edited oldest", messages.first().text)
            assertEquals("", messages[1].text); assertTrue(messages[1].recalled)
            TeamHttp.request("$base/read?client=android", "emulator-only", null)
            until { current.state.value.cache?.conversations?.firstOrNull()?.lastReadSeq == 120L }
            TeamHttp.request("$base/revoke?client=android", "emulator-only", null)
            until { current.state.value.revoked }; assertNull(current.state.value.cache)
            println("TEAMS_CACHE old-edit-recall-read-revocation PASS")
        } finally { instrumentation.runOnMainSync { model?.stop() }; scope.cancel(); db.terminate().await(); app.delete() }
    }
}
