package com.lingxi.code.teams

import android.app.Application
import com.lingxi.code.push.AccountFirestoreCache
import com.google.firebase.firestore.Source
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
        suspend fun until(predicate: () -> Boolean) {
            val caller = Throwable().stackTrace.firstOrNull { it.fileName == "TeamFirestoreCacheTest.kt" && !it.methodName.endsWith("until") }
            if (kotlinx.coroutines.withTimeoutOrNull(20_000) { while (!predicate()) delay(20); true } != true) {
                val state = model?.state?.value
                fail("Cache wait at $caller offline=${state?.offline} directory=${state?.directoryReady} " +
                    "selected=${state?.selected == id} rows=${state?.cache?.threads?.get(id)?.messages?.size} " +
                    "loading=${state?.loadingHistory} revoked=${state?.revoked} error=${state?.error}")
            }
        }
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
            lateinit var cache: AccountFirestoreCache
            instrumentation.runOnMainSync { cache = AccountFirestoreCache.install(db, auth) }
            until { !cache.clearing }
            fun messages() = AccountFirestoreCache.resolve(db).collection("teams").document(teamId)
                .collection("conversations").document(id).collection("messages")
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
            assertFalse(messages().get(Source.CACHE).await().isEmpty)
            instrumentation.runOnMainSync { model?.stop(); auth.signOut() }
            until { !cache.clearing && AccountFirestoreCache.resolve(db) !== db }
            assertTrue(messages().get(Source.CACHE).await().isEmpty)
            println("TEAMS_CACHE logout purged")
            auth.signInWithCustomToken(fixture.getString("customToken")).await()
            start()
            val reloaded = requireNotNull(model)
            loadWindow(reloaded, offline = false)
            val prior = AccountFirestoreCache.resolve(db)
            // A revocation elsewhere retires the same shared database. The
            // still-authorized viewer must reattach and refill it from server.
            instrumentation.runOnMainSync { AccountFirestoreCache.revoke(db, uid) }
            until { !cache.clearing && AccountFirestoreCache.resolve(db) !== prior }
            println("TEAMS_CACHE renewed after unrelated revocation")
            loadWindow(reloaded, offline = false)
            println("TEAMS_CACHE authorized window reloaded")
            withTimeout(20_000) {
                while (messages().get(Source.CACHE).await().isEmpty) delay(50)
            }
            val authorized = AccountFirestoreCache.resolve(db)
            assertFalse(messages().get(Source.CACHE).await().isEmpty)
            TeamHttp.request("$base/revoke?client=android", "emulator-only", null)
            until { reloaded.state.value.revoked }; assertNull(reloaded.state.value.cache)
            until { !cache.clearing && AccountFirestoreCache.resolve(db) !== authorized }
            assertTrue(messages().get(Source.CACHE).await().isEmpty)
            println("TEAMS_CACHE revoked purged")
            println("TEAMS_CACHE old-edit-recall-read-revocation PASS")
        } finally { instrumentation.runOnMainSync { model?.stop() }; scope.cancel(); AccountFirestoreCache.resolve(db).terminate().await(); app.delete() }
    }

    @Test fun simultaneousTeamsKeepTheirOwnAccessAcrossAccountSwitches() = runBlocking<Unit> {
        val args = InstrumentationRegistry.getArguments()
        val phase = args.getString("teamsCachePhase")
        assumeTrue(args.getString("teamsCacheEmulator") == "true" && phase in setOf("multi", "interrupted", "resume", "recovery", "coldSeed", "coldPurge"))
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val options = FirebaseOptions.Builder().setProjectId("demo-lingxi-teams-t0")
            .setApiKey("AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").setApplicationId("1:123456789:android:0123456789abcdef").build()
        val app = FirebaseApp.initializeApp(context, options, "teams-switch")
        val auth = FirebaseAuth.getInstance(app)
        auth.useEmulator("127.0.0.1", 9098)
        val db = FirebaseFirestore.getInstance(app)
        db.useEmulator("127.0.0.1", 8085)
        lateinit var cache: AccountFirestoreCache
        if (phase == "coldPurge") {
            val owner = context.getSharedPreferences("firestore-owner-" + app.persistenceKey, 0)
            check(owner.edit().putBoolean("pending", true).commit())
        }
        instrumentation.runOnMainSync {
            cache = AccountFirestoreCache.install(db, auth)
            if (phase == "coldPurge") {
                assertTrue(cache.clearing)
                assertSame(db, AccountFirestoreCache.resolve(db))
                assertTrue(db.firestoreSettings.cacheSettings is com.google.firebase.firestore.MemoryCacheSettings)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val viewers = mutableListOf<TeamMessagingModel>()
        val base = "http://127.0.0.1:41791"
        suspend fun fixture(client: String) = TeamHttp.request("$base/fixture?client=$client", "emulator-only", null)
        fun current() = AccountFirestoreCache.resolve(db)
        suspend fun count(row: org.json.JSONObject, source: Source) = current().collection("teams")
            .document(row.getString("teamId")).collection("conversations").document(row.getString("conversationId"))
            .collection("messages").get(source).await().size()
        suspend fun until(predicate: () -> Boolean) = withTimeout(25_000L) { while (!predicate()) delay(40) }
        suspend fun login(row: org.json.JSONObject) {
            auth.signInWithCustomToken(row.getString("customToken")).await()
            instrumentation.runOnMainSync { cache.accountChanged() }
        }
        fun viewer(row: org.json.JSONObject): TeamMessagingModel {
            lateinit var model: TeamMessagingModel
            instrumentation.runOnMainSync {
                model = TeamMessagingModel(scope, File(context.noBackupFilesDir, "team-switch-test"), base, auth, db)
                viewers.add(model)
                model.start(row.getString("uid"), TeamSummary(row.getString("teamId"), "Fixture", 1, "owner", 1))
                model.select(row.getString("conversationId"))
            }
            return model
        }
        try {
            val a = fixture("android-second")
            until { !cache.clearing }
            if (phase == "coldPurge") {
                assertNotSame(db, current())
                assertFalse(current().firestoreSettings.cacheSettings is com.google.firebase.firestore.MemoryCacheSettings)
                current().disableNetwork().await()
                assertEquals(0, count(a, Source.CACHE))
                return@runBlocking
            }
            if (phase == "resume") {
                assertEquals(a.getString("uid"), auth.currentUser?.uid)
                current().disableNetwork().await()
                assertEquals(0, count(a, Source.CACHE))
                return@runBlocking
            }
            login(a)
            until { !cache.clearing }
            assertEquals(125, count(a, Source.SERVER))
            if (phase == "coldSeed") {
                assertEquals(125, count(a, Source.CACHE))
                return@runBlocking
            }
            if (phase == "recovery") {
                // A clean transport restart must preserve disk contents.
                instrumentation.runOnMainSync { cache.restartTransport() }
                until { !cache.clearing }
                assertEquals(125, count(a, Source.CACHE))
                // Revocation in the same main-loop turn must upgrade the
                // pending restart, even before terminate() has completed.
                instrumentation.runOnMainSync {
                    cache.restartTransport()
                    AccountFirestoreCache.revoke(db, a.getString("uid"))
                }
                until { !cache.clearing }
                assertEquals(0, count(a, Source.CACHE))
                assertEquals(125, count(a, Source.SERVER))

                // Obstruct only this named emulator app's preferences file.
                val key = "firestore-owner-" + app.persistenceKey
                val xml = File(context.applicationInfo.dataDir, "shared_prefs/$key.xml")
                val backup = File(xml.path + ".bak")
                val blocker = File(xml, "test")
                val fence = File(context.noBackupFilesDir, "firestore-retry-" + app.persistenceKey)
                check(xml.isFile && !backup.exists() && xml.renameTo(backup))
                try {
                    check(xml.mkdir() && blocker.createNewFile())
                    instrumentation.runOnMainSync { AccountFirestoreCache.revoke(db, a.getString("uid")) }
                    until { !cache.clearing }
                    assertTrue(fence.exists())
                    assertTrue(current().firestoreSettings.cacheSettings is com.google.firebase.firestore.MemoryCacheSettings)
                    assertEquals(0, count(a, Source.CACHE))
                } finally {
                    blocker.delete()
                    check(xml.delete() && backup.renameTo(xml))
                }
                instrumentation.runOnMainSync { AccountFirestoreCache.revoke(db, a.getString("uid")) }
                until { !cache.clearing }
                assertFalse(fence.exists())
                assertFalse(current().firestoreSettings.cacheSettings is com.google.firebase.firestore.MemoryCacheSettings)
                assertEquals(0, count(a, Source.CACHE))
                return@runBlocking
            }
            if (phase == "interrupted") {
                instrumentation.runOnMainSync {
                    AccountFirestoreCache.revoke(db, a.getString("uid"))
                    assertTrue(cache.clearing)
                    File(context.filesDir,"armed8").writeText("armed")
                    Thread.sleep(20000)
                    fail("Runner did not interrupt")
                }
            }
            val b = fixture("web")
            val other = fixture("android")
            val first = viewer(other)
            val second = viewer(a)
            until { !first.state.value.offline && !second.state.value.offline }
            val previous = current()
            TeamHttp.request("$base/revoke?client=android", "emulator-only", null)
            until { first.state.value.revoked && !cache.clearing && previous !== current() && !second.state.value.offline }
            assertNull(first.state.value.cache)
            assertEquals(0, count(other, Source.CACHE))
            assertTrue(count(a, Source.CACHE) > 0)
            for (target in listOf(b, a, b, a)) {
                val old = current()
                login(target)
                until { !cache.clearing && old !== current() }
                assertEquals(0, count(if (target === a) b else a, Source.CACHE))
                assertEquals(125, count(target, Source.SERVER))
            }
            instrumentation.runOnMainSync { auth.signOut(); AccountFirestoreCache.signedOut(db) }
            login(a)
            until { !cache.clearing }
            assertEquals(0, count(a, Source.CACHE))
        } finally {
            instrumentation.runOnMainSync { viewers.forEach { it.stop() } }
            scope.cancel()
            current().terminate().await()
            app.delete()
        }
    }
}
