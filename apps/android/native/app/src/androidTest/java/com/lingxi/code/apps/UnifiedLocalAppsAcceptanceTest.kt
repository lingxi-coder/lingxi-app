package com.lingxi.code.apps

import android.app.UiAutomation
import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.MainActivity
import com.lingxi.code.bindings.android.*
import com.lingxi.code.project.MobileUserStorage
import com.lingxi.code.settings.LinuxRuntimeBridge
import com.lingxi.code.settings.LinuxRuntimeMode
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.HttpURLConnection
import java.net.Socket
import java.net.SocketException
import java.net.URI
import java.net.URL
import java.util.UUID

/** Real product JNI, bundled PRoot and shared cross-platform source fixtures.
 * The runner stages only fixtures/local-apps/v2 into this app's private files.
 * No host node_modules or host executable is imported into Android.
 */
@RunWith(AndroidJUnit4::class)
class UnifiedLocalAppsAcceptanceTest {
    private fun find(node: AccessibilityNodeInfo?, text: String): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.text?.toString() == text || node.contentDescription?.toString() == text) return node
        for (index in 0 until node.childCount) find(node.getChild(index), text)?.let { return it }
        return null
    }

    // The enclosing tile or its thumbnail may have the same content description.
    private fun fileTitle(root: AccessibilityNodeInfo, filename: String) =
        root.findAccessibilityNodeInfosByText(filename).firstOrNull {
            it.isVisibleToUser && it.isEnabled && it.text?.toString() == filename
        }

    private fun drawerRoots(root: AccessibilityNodeInfo) =
        root.findAccessibilityNodeInfosByViewId("${root.packageName}:id/roots_list").firstOrNull { it.isVisibleToUser }

    // The grid can already be accessible while the drawer is still animating.
    private fun stableFileTitle(ui: UiAutomation, item: AccessibilityNodeInfo, filename: String): AccessibilityNodeInfo? {
        val before = Rect().also(item::getBoundsInScreen)
        if (before.isEmpty) return null
        try {
            ui.waitForIdle(350, 4_000)
        } catch (_: java.util.concurrent.TimeoutException) {
            return null
        }
        val current = ui.rootInActiveWindow ?: return null
        if (current.windowId != item.windowId || current.packageName?.toString() != item.packageName?.toString()) return null
        if (drawerRoots(current) != null) return null
        val title = fileTitle(current, filename) ?: return null
        if (before != Rect().also(title::getBoundsInScreen)) return null
        val tile = generateSequence(title) { it.parent }.firstOrNull {
            it.collectionItemInfo != null || it.viewIdResourceName?.endsWith(":id/item_root") == true
        } ?: error("The selected photo is not in the DocumentsUI file grid")
        // Touch the filename, away from thumbnail and selection controls.
        return title.takeIf { tile.isVisibleToUser && tile.isEnabled }
    }

    private fun browserTest(block: suspend (BrowserPageReports) -> Unit) = runBlocking<Unit> {
        BrowserPageReports().use { block(it) }
    }

    private suspend fun awaitPageReport(
        reports: BrowserPageReports, launch: AppLaunch, packages: Set<String>, value: String, phase: String,
    ) {
        val ui = InstrumentationRegistry.getInstrumentation().uiAutomation
        browserStep(phase, 25_000) {
            withContext(Dispatchers.IO) {
                // Chrome may preconnect without issuing a request. Poll with
                // bounded reads so an idle connection cannot defeat the timeout.
                while (!reports.receive(launch.origin, launch.run.runId, phase, value)) delay(25)
            }
            while (ui.rootInActiveWindow?.packageName?.toString() !in packages) delay(100)
        }
    }

    private suspend fun tap(tile: AccessibilityNodeInfo) {
        check(tile.isVisibleToUser)
        val bounds = Rect().also(tile::getBoundsInScreen)
        check(!bounds.isEmpty)
        // Android's input tool sets the device, display, event timestamps and
        // touchscreen source when interacting with a separate foreground app.
        withContext(Dispatchers.IO) {
            val ui = InstrumentationRegistry.getInstrumentation().uiAutomation
            val output = ui.executeShellCommand("input tap ${bounds.centerX()} ${bounds.centerY()}")
            android.os.ParcelFileDescriptor.AutoCloseInputStream(output).use { it.readBytes() }
        }
    }

    // Expose a fixed phase in redacted CI output, never the browser page or URL.
    private suspend fun browserStep(
        phase: String, timeout: Long, timeoutEvidence: () -> String = { "" }, block: suspend () -> Unit,
    ) {
        check(kotlinx.coroutines.withTimeoutOrNull(timeout) { block(); true } == true) {
            "Browser fixture timed out at $phase${timeoutEvidence()}"
        }
    }

    @Test
    fun externalBrowserPhotoPickerReturnsBrowserFile() = browserTest { reports ->
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val apps = UnifiedLocalApps.get(context)
        val source = apps.hostFile(MobileUserStorage.directories(context).codeGuestCwd.trimEnd('/') + "/picker-acceptance-${UUID.randomUUID()}")
        check(File(localAppFixtures(context), "static").copyRecursively(source))
        File(source, "dist/index.html").writeText("""
            <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>#pick{position:fixed;inset:0;width:100%;height:100%}</style>
            <button id="pick" hidden>Choose acceptance photo</button><output id="result" aria-live="polite">Waiting</output>
            <script type="module">
            import "/__local_app_sdk.js";
            ${reports.script}
            document.getElementById('pick').addEventListener('click',async()=>{
              try { const [file]=await localApp.files.pick({multiple:false});
                document.getElementById('result').textContent=file ? `${'$'}{file.name}|${'$'}{file.size}|${'$'}{file.type}` : 'cancelled';
              } catch(error) { document.getElementById('result').textContent='picker-error'; }
              report('file-return', document.getElementById('result').textContent);
            });
            // Expose the button only after module loading and handler registration.
            const pick=document.getElementById('pick');
            pick.hidden=false;
            pick.focus();
            requestAnimationFrame(() => {
              if (document.activeElement === pick) report('picker-ready', pick.textContent);
            });
            </script>
        """.trimIndent())
        val published = apps.authoringRequest(com.lingxi.code.model.SessionMode.Code, "publish") { put("sourcePath", source.absolutePath); put("expectedRevision", 0) } as JSONObject
        val record = published.getJSONObject("record").appRecord()
        val filename = "LingXi-External-Browser-${UUID.randomUUID()}.jpg"
        val bytes = File(localAppFixtures(context), "test-photo.jpg").readBytes()
        val tree = android.provider.DocumentsContract.buildTreeDocumentUri("${instrumentation.context.packageName}.filesfixtures", "root")
        context.startActivity(android.content.Intent(instrumentation.context, com.lingxi.code.project.WorkspaceTestDocumentsActivity::class.java)
            .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
        browserStep("documents-grant", 5_000) {
            while (context.checkUriPermission(tree, android.os.Process.myPid(), android.os.Process.myUid(),
                    android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION or android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                != android.content.pm.PackageManager.PERMISSION_GRANTED) delay(25)
        }
        val folder = requireNotNull(androidx.documentfile.provider.DocumentFile.fromTreeUri(context, tree))
        val browserPackages = LocalAppBrowser.installedHandlerPackages(context, "http://127.0.0.1/")
        assertTrue("Install or enable an HTTP browser before this acceptance", browserPackages.isNotEmpty())
        val intent = android.content.Intent().setClassName(context.packageName, "com.lingxi.code.apps.LocalAppAcceptanceActivity")
            .putExtra("appId", record.id).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        val photo = requireNotNull(folder.createFile("image/jpeg", filename))
        try {
            requireNotNull(context.contentResolver.openOutputStream(photo.uri)).use { it.write(bytes) }
            NativeAppActivityHost(intent).use { host ->
                var browserPackage = ""
                browserStep("browser-open", 60_000) {
                    while (true) {
                        val root = instrumentation.uiAutomation.rootInActiveWindow
                        browserPackage = root?.packageName?.toString().orEmpty()
                        if (browserPackage == context.packageName) {
                            var action = find(root, "允许并打开浏览器")
                            while (action != null && !action.isClickable) action = action.parent
                            action?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                        }
                        if (browserPackage in browserPackages) break
                        delay(250)
                    }
                }
                assertFalse("Application must leave the native host", host.isResumed())
                val launch = apps.start(record.id)
                awaitPageReport(reports, launch, browserPackages, "Choose acceptance photo", "picker-ready")
                // The ready page has a single viewport-sized button. A real
                // touch in Chrome supplies user activation without DOM nodes.
                val browser = checkNotNull(instrumentation.uiAutomation.rootInActiveWindow)
                check(browser.packageName?.toString() in browserPackages)
                tap(browser)
                // Keep only fixed observations, never UI text, package names or file names.
                // A completed tap or accepted accessibility action is not proof of navigation.
                var promptSeen = false
                var denialTapCompleted = false
                var documentsSeen = false
                var drawerSeen = false
                var drawerClickAccepted = false
                var rootSeen = false
                var rootClickAccepted = false
                var fileSeen = false
                var tileTapCompleted = false
                var lastWindow = "none"
                browserStep("documents-select", 25_000, timeoutEvidence = {
                    val observed = listOf(promptSeen, denialTapCompleted, documentsSeen, drawerSeen,
                        drawerClickAccepted, rootSeen, rootClickAccepted, fileSeen, tileTapCompleted)
                        .joinToString("") { if (it) "1" else "0" }
                    " picker-observed=$observed picker-window=$lastWindow"
                }) {
                    while (true) {
                        // Yield even when a stale accessibility node needs a retry.
                        delay(250)
                        val root = instrumentation.uiAutomation.rootInActiveWindow
                        // A browser can ask for camera access before showing DocumentsUI.
                        // The fixture only needs a single file selected by its exact name.
                        val packageName = root?.packageName?.toString()
                        val permission = packageName in setOf("com.google.android.permissioncontroller", "com.android.permissioncontroller")
                        val documents = packageName in setOf("com.google.android.documentsui", "com.android.documentsui")
                        lastWindow = when {
                            permission -> "permission"
                            documents -> "documents"
                            packageName in browserPackages -> "browser"
                            packageName == null -> "none"
                            else -> "other"
                        }
                        // Returning to the browser can take several polls. Do not tap
                        // again while DocumentsUI is finishing, or accept a transient
                        // window as the result. The page must still report this file.
                        if (tileTapCompleted) {
                            if (packageName == browserPackage) break
                            continue
                        }
                        if (permission) {
                            promptSeen = true
                            val deny = find(root, "Don’t allow") ?: find(root, "Don't allow")
                            if (deny != null && deny.isVisibleToUser) {
                                tap(deny)
                                denialTapCompleted = true
                            }
                            continue
                        }
                        if (!documents || root == null) continue
                        documentsSeen = true
                        // Recents exposes a second shortcut with the same title behind
                        // the open drawer. Selecting it leaves the drawer over the file.
                        val roots = drawerRoots(root)
                        if (!rootClickAccepted) {
                            if (roots == null) {
                                if (drawerClickAccepted) continue
                                val drawer = find(root, "Show roots") ?: find(root, "Open navigation drawer") ?: continue
                                drawerSeen = true
                                drawerClickAccepted = drawer.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                                continue
                            }
                            val folder = find(roots, "LingXi Test Fixtures") ?: continue
                            val row = generateSequence(folder) { it.parent }.takeWhile { it != roots }
                                .firstOrNull { it.isClickable && it.isEnabled && it.isVisibleToUser } ?: continue
                            rootSeen = true
                            rootClickAccepted = row.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                            continue
                        }
                        if (roots != null) continue
                        val item = fileTitle(root, filename) ?: continue
                        fileSeen = true
                        val title = stableFileTitle(instrumentation.uiAutomation, item, filename) ?: continue
                        tap(title)
                        tileTapCompleted = true
                    }
                }
                awaitPageReport(reports, launch, browserPackages, "$filename|${bytes.size}|image/jpeg", "file-return")
                assertTrue(LocalAppProcessService.owns(record.id))
                android.util.Log.i("LocalAppAcceptance", "EXTERNAL_BROWSER_PHOTO_PICKER PASS browser=$browserPackage system-photo-picker-returned-browser-File")
            }
        } finally {
            runCatching { apps.remove(record.id) }
            source.deleteRecursively()
            check(photo.delete())
        }
    }

    @FullDistributionOnly
    @Test
    fun backgroundOptInOwnsForegroundServiceAndOptOutSuspendsOnlyThisRun() = runBlocking<Unit> {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val apps = UnifiedLocalApps.get(context)
        val source = apps.hostFile(MobileUserStorage.directories(context).codeGuestCwd.trimEnd('/') + "/background-acceptance-${UUID.randomUUID()}")
        check(File(localAppFixtures(context), "python").copyRecursively(source))
        val value = apps.authoringRequest(com.lingxi.code.model.SessionMode.Code, "publish") { put("sourcePath", source.absolutePath); put("expectedRevision", 0) } as JSONObject
        val record = value.getJSONObject("record").appRecord()
        val release = value.getJSONObject("release").appRelease()
        apps.grant(record.id, release.digest)
        val intent = android.content.Intent(context, MainActivity::class.java).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            NativeAppActivityHost(intent).use { host ->
                assertTrue("LingXi must own the foreground before enabling background work", host.isResumed())
                val first = apps.start(record.id)
                assertFalse(LocalAppProcessService.owns(record.id))
                apps.setKeepRunning(record.id, release.digest, true)
                assertTrue(LocalAppProcessService.owns(record.id))
                val manager = context.getSystemService(android.app.ActivityManager::class.java)
                @Suppress("DEPRECATION")
                suspend fun foregroundServiceExists(): Boolean = withContext(Dispatchers.Main.immediate) {
                    manager.getRunningServices(100).any { it.service.className == LocalAppProcessService::class.java.name && it.foreground }
                }
                withTimeout(10_000) { while (!foregroundServiceExists()) delay(100) }
                assertTrue(instrumentation.uiAutomation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME))
                delay(1500)
                assertEquals("running", (apps.request("status", record.id) as JSONObject).getJSONObject("run").getString("phase"))
                assertEquals("PYTHON-READY", http(first, "/health").second.decodeToString())
                assertTrue(foregroundServiceExists())
                host.bringToForeground()
                withTimeout(10_000) { while (!host.isResumed()) delay(100) }
                apps.setKeepRunning(record.id, release.digest, false)
                assertFalse(LocalAppProcessService.owns(record.id))
                assertTrue(instrumentation.uiAutomation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME))
                withTimeout(15_000) { while ((apps.request("status", record.id) as JSONObject).optJSONObject("run") != null) delay(100) }
                assertEquals("suspended", apps.runs(record.id).find { it.runId == first.run.runId }?.phase)
                assertTrue(runCatching { http(first, "/health") }.isFailure)
                host.bringToForeground()
                val resumed = apps.start(record.id)
                assertNotEquals(first.run.runId, resumed.run.runId)
                assertEquals(first.origin, resumed.origin)
                assertEquals("PYTHON-READY", http(resumed, "/health").second.decodeToString())
                assertFalse(LocalAppProcessService.owns(record.id))
                android.util.Log.i("LocalAppAcceptance", "BACKGROUND_POLICY PASS opt-in-after-start foreground-service Home-survival opt-out-suspend fresh-run-resume stable-origin")
            }
        } finally { apps.remove(record.id); source.deleteRecursively() }
    }

    @Test
    fun marketInstallUpdateRemixReviewAndTakedown() = runBlocking<Unit> {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val endpoint = InstrumentationRegistry.getArguments().getString("localAppMarketRoot")
            ?: error("Start the isolated TLS market fixture and pass localAppMarketRoot")
        require(URI(endpoint).host == "127.0.0.1")
        val encoded = requireNotNull(InstrumentationRegistry.getArguments().getString("localAppMarketCa"))
        val ca = android.util.Base64.decode(encoded, android.util.Base64.URL_SAFE).inputStream().use {
            java.security.cert.CertificateFactory.getInstance("X.509").generateCertificate(it)
        }
        val keys = java.security.KeyStore.getInstance(java.security.KeyStore.getDefaultType()).apply { load(null, null); setCertificateEntry("local-acceptance", ca) }
        val trust = javax.net.ssl.TrustManagerFactory.getInstance(javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm()).apply { init(keys) }
        val tls = javax.net.ssl.SSLContext.getInstance("TLS").apply { init(null, trust.trustManagers, null) }
        val apps = UnifiedLocalApps.get(context)
        val market = UnifiedAppMarket(context, apps, "$endpoint/api/v2")
        val created = mutableListOf<String>(); val sources = mutableListOf<File>()
        suspend fun fixture(path: String, post: Boolean = false): JSONObject = withContext(Dispatchers.IO) {
            val url = URI(endpoint).resolve("/__test/$path").toURL()
            (url.openConnection() as javax.net.ssl.HttpsURLConnection).run {
                instanceFollowRedirects = false; connectTimeout = 15_000; readTimeout = 60_000
                if (post) { requestMethod = "POST"; doOutput = true; outputStream.use { it.write("{}".toByteArray()) } }
                try {
                    check(responseCode == 200) { "Isolated market fixture $path returned HTTP $responseCode: ${errorStream?.use { it.readNBytes(4096).decodeToString() }}" }
                    inputStream.use { JSONObject(it.readBytes().decodeToString()) }
                } finally { disconnect() }
            }
        }
        NativeAppActivityHost(android.content.Intent(context, MainActivity::class.java).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)).use {
            val previousTLS = javax.net.ssl.HttpsURLConnection.getDefaultSSLSocketFactory()
            try {
                javax.net.ssl.HttpsURLConnection.setDefaultSSLSocketFactory(tls.socketFactory)
                market.capabilities()
                val state = fixture("state"); val remote = state.getString("appId")
                val installed = market.install(remote); created.add(installed.id)
                assertNotEquals(remote, installed.id)
                assertEquals(state.getString("initialVersion"), installed.marketOrigin?.releaseId)
                val first = apps.start(installed.id)
                assertTrue(http(first, "", entry = true).second.decodeToString().contains("NATIVE-MARKET-V1"))
                val layout = apps.request("layout", installed.id) as JSONObject
                val note = File(layout.getString("dataPath"), "native-update-note").apply { writeText("retain across market releases") }
                val remixRequest = AuthoringRequest(UUID.randomUUID().toString(), "remix", installed.name,
                    UUID.randomUUID().toString(), UUID.randomUUID().toString(), installed.id, revision = installed.currentRevision)
                AuthoringIntentStore(context).saveRequest(remixRequest, com.lingxi.code.model.SessionMode.Code)
                val remix = apps.restoreAuthoringDirectory(remixRequest, com.lingxi.code.model.SessionMode.Code).record; created.add(remix.id)
                remix.authoring?.sourceDirectory?.let { sources.add(apps.hostFile(it)) }
                assertNotEquals(installed.id, remix.id)
                assertEquals(remote, remix.marketOrigin?.remixedFrom)
                val fork = apps.start(remix.id)
                fixture("advance", true)
                val advanced = fixture("state")
                val updated = market.install(remote, apps.get(installed.id))
                assertEquals(installed.id, updated.id)
                assertEquals(advanced.getString("compatibleVersion"), updated.marketOrigin?.releaseId)
                assertNotEquals(advanced.getString("incompatibleVersion"), updated.marketOrigin?.releaseId)
                val second = apps.start(updated.id)
                assertEquals(first.origin, second.origin)
                assertNotEquals(first.run.runId, second.run.runId)
                assertTrue(http(second, "", entry = true).second.decodeToString().contains("NATIVE-MARKET-V2"))
                assertEquals("retain across market releases", note.readText())
                assertTrue(http(fork, "", entry = true).second.decodeToString().contains("NATIVE-MARKET-V1"))
                assertThrows(IllegalArgumentException::class.java) { runBlocking { market.install(remote, remix) } }
                fixture("executable-update", true)
                val reviewed = fixture("state")
                val pending = market.install(remote, apps.get(installed.id))
                assertEquals(updated.currentRevision, pending.currentRevision)
                if (!com.lingxi.code.BuildConfig.MOBILE_LINUX_FULL) {
                    assertEquals(updated.latestRevision, pending.latestRevision)
                    assertEquals(advanced.getString("compatibleVersion"), pending.marketOrigin?.releaseId)
                    assertNotEquals(reviewed.getString("executableVersion"), pending.marketOrigin?.releaseId)
                    fixture("takedown", true)
                    try { market.install(remote, pending); fail("Unavailable listings cannot update") }
                    catch (_: com.lingxi.code.market.MarketException) { }
                    assertTrue(http(second, "", entry = true).second.decodeToString().contains("NATIVE-MARKET-V2"))
                    assertEquals("retain across market releases", note.readText())
                    return@use
                }
                val candidate = apps.release(pending.id, pending.latestRevision)
                assertEquals(updated.marketOrigin?.releaseId, pending.marketOrigin?.releaseId)
                assertEquals(reviewed.getString("executableVersion"), candidate.marketOrigin?.releaseId)
                assertNotEquals(reviewed.getString("rejectedVersion"), candidate.marketOrigin?.releaseId)
                assertEquals(pending.latestRevision, market.install(remote, pending).latestRevision)
                assertTrue(candidate.executesCode)
                assertFalse(candidate.digest in pending.executionGrants)
                assertTrue(http(second, "", entry = true).second.decodeToString().contains("NATIVE-MARKET-V2"))
                apps.grant(pending.id, candidate.digest)
                apps.activate(pending.id, candidate.revision)
                assertEquals(reviewed.getString("executableVersion"), apps.get(pending.id).marketOrigin?.releaseId)
                val python = apps.start(pending.id)
                assertEquals("PYTHON-READY", http(python, "/health").second.decodeToString())
                assertEquals("retain across market releases", note.readText())
                fixture("takedown", true)
                try { market.install(remote, apps.get(pending.id)); fail("Unavailable listings cannot update") } catch (_: com.lingxi.code.market.MarketException) { }
                assertEquals("PYTHON-READY", http(python, "/health").second.decodeToString())
                assertEquals("retain across market releases", note.readText())
                android.util.Log.i("LocalAppAcceptance", "MARKET_NATIVE PASS HTTPS real API processor compatible-update independent-remix manual-review exact-consent staged-activation takedown-preserves-data")
            } finally {
                for (id in created) runCatching { apps.remove(id) }
                sources.forEach { it.deleteRecursively() }
                javax.net.ssl.HttpsURLConnection.setDefaultSSLSocketFactory(previousTLS)
            }
        }
    }

    @Test
    fun externalBrowserStorageFollowsInstallationOriginAcrossRestart() = browserTest { reports ->
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val apps = UnifiedLocalApps.get(context)
        val fixture = File(localAppFixtures(context), "static")
        val created = mutableListOf<String>()
        val sources = mutableListOf<File>()
        val browserPackages = LocalAppBrowser.installedHandlerPackages(context, "http://127.0.0.1/")
        assertTrue("Install or enable an HTTP browser before this acceptance", browserPackages.isNotEmpty())
        NativeAppActivityHost(android.content.Intent(context, MainActivity::class.java).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)).use {
            suspend fun publish(): AppRecord {
                val guest = MobileUserStorage.directories(context).codeGuestCwd.trimEnd('/') + "/browser-acceptance-${UUID.randomUUID()}"
                val source = apps.hostFile(guest)
                check(fixture.copyRecursively(source)); sources.add(source)
                File(source, "dist/index.html").writeText("""
                    <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
                    <body><script>
                      ${reports.script}
                      const key='acceptance-note'; const previous=localStorage.getItem(key);
                      localStorage.setItem(key,'keep-on-restart');
                      const result=document.createElement('output');
                      result.textContent=previous===null?'first-load':previous;
                      result.setAttribute('aria-label', result.textContent);
                      document.body.replaceChildren(result);
                      requestAnimationFrame(() => report('storage-read', result.textContent));
                    </script>
                """.trimIndent())
                val result = apps.authoringRequest(com.lingxi.code.model.SessionMode.Code, "publish") { put("sourcePath", source.absolutePath); put("expectedRevision", 0) } as JSONObject
                return result.getJSONObject("record").appRecord().also { created.add(it.id) }
            }
            suspend fun openInBrowser(appId: String): AppLaunch {
                val app = apps.get(appId)
                apps.setKeepRunning(appId, apps.release(appId, app.currentRevision).digest, true)
                val launch = apps.openExternalBrowser(appId)
                LocalAppBrowser.open(context, launch.url)
                return launch
            }
            var failure: Throwable? = null
            try {
                val first = publish(); val launch = apps.start(first.id)
                val exported = apps.sourceArchive(first.id, launch.run.revision, context.cacheDir)
                try {
                    assertEquals(setOf("lingxi-app.json", "dist/index.html", "dist/client.js"), exported.files.toSet())
                    org.apache.commons.compress.archivers.zip.ZipFile.builder().setFile(exported.archive).get().use { zip ->
                        assertEquals(exported.files.toSet(), zip.entries.asSequence().map { it.name }.toSet())
                    }
                    val imported = apps.importArchive(android.net.Uri.fromFile(exported.archive), com.lingxi.code.model.SessionMode.Code)
                    created.add(imported.id)
                    assertNotEquals(first.id, imported.id)
                    assertNull(imported.marketOrigin)
                    assertTrue(imported.executionGrants.isEmpty())
                    val importedLaunch = apps.start(imported.id)
                    assertTrue(http(importedLaunch, "", entry = true).second.decodeToString().contains("html"))
                    assertEquals(3, apps.sourceArchive(imported.id, importedLaunch.run.revision, context.cacheDir).use { it.files.size })
                    android.util.Log.i("LocalAppAcceptance", "SOURCE_EXPORT_IMPORT PASS new-installation-id no-market-origin no-execution-grants")
                } finally { exported.close() }

                val browserFirst = openInBrowser(first.id)
                awaitPageReport(reports, browserFirst, browserPackages, "first-load", "storage-read")
                assertEquals(launch.origin, browserFirst.origin)
                apps.stop(first.id)
                val restarted = openInBrowser(first.id)
                assertEquals(launch.origin, restarted.origin)
                assertNotEquals(browserFirst.run.runId, restarted.run.runId)
                awaitPageReport(reports, restarted, browserPackages, "keep-on-restart", "storage-read")
                val separate = openInBrowser(created.last())
                assertNotEquals(launch.origin, separate.origin)
                awaitPageReport(reports, separate, browserPackages, "first-load", "storage-read")
                android.util.Log.i("LocalAppAcceptance", "EXTERNAL_BROWSER_STORAGE PASS system-selected-handler persistent-origin isolated-installation source-export-import")
            } catch (error: Throwable) { failure = error; throw error
            } finally {
                for (id in created) runCatching { apps.remove(id) }.onFailure { cleanup ->
                    if (failure != null) failure.addSuppressed(cleanup) else throw cleanup
                }
                for (source in sources) source.deleteRecursively()
            }
        }
    }

    @FullDistributionOnly
    @Test
    fun staticPythonNodeAndOwnedLifecycle() = runBlocking<Unit> {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val fixtures = localAppFixtures(context)
        check(File(fixtures, "node/package-lock.json").isFile) { "Stage the reviewed cross-platform fixtures before running acceptance" }
        val apps = UnifiedLocalApps.get(context)
        val created = mutableListOf<String>()
        val sources = mutableListOf<File>()
        NativeAppActivityHost(android.content.Intent(context, MainActivity::class.java).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)).use {
            instrumentation.waitForIdleSync()
            suspend fun publish(name: String): AppRecord {
                val guest = MobileUserStorage.directories(context).codeGuestCwd.trimEnd('/') + "/acceptance-${UUID.randomUUID()}"
                val source = apps.hostFile(guest)
                check(File(fixtures, name).copyRecursively(source))
                sources.add(source)
                val value = apps.authoringRequest(com.lingxi.code.model.SessionMode.Code, "publish") {
                    put("sourcePath", source.absolutePath); put("expectedRevision", 0)
                } as JSONObject
                return value.getJSONObject("record").appRecord().also { created.add(it.id) }
            }
            try {
                val static = publish("static")
                val staticLaunch = apps.start(static.id)
                assertTrue(http(staticLaunch, "", entry = true).second.decodeToString().contains("html"))
                sources.first().deleteRecursively()
                assertEquals(200, http(staticLaunch, "", entry = true).first)
                android.util.Log.i("LocalAppAcceptance", "STATIC_SOURCE_INDEPENDENCE PASS appId=${static.id}")

                val mode = LinuxRuntimeMode.MobileLinux
                when (LinuxRuntimeBridge.load(context, mode).rootfsState) {
                    MobileLinuxRootfsStateFfi.MISSING -> LinuxRuntimeBridge.install(context, mode)
                    MobileLinuxRootfsStateFfi.CORRUPT -> error("Existing rootfs is corrupt; repair requires a separate acceptance step")
                    else -> Unit
                }
                val linux = buildAndroidMobileLinuxRuntimeHandle(LinuxRuntimeBridge.configForWorkspace(context, mode))
                assertEquals(MobileLinuxRootfsStateFfi.READY, linux.boot().state)
                val directories = MobileUserStorage.directories(context)
                val uid = linux.runCommand(MobileLinuxCommandRequestFfi(
                    command = "/usr/bin/id", args = listOf("-u"), cwd = directories.configGuestPath,
                    env = emptyList(), stdin = null, timeoutMs = 30_000uL, allowNetwork = false, mounts = emptyList(),
                ))
                com.lingxi.code.runtime.assertGuestSuccess("identity", uid, "uid-command")
                assertTrue("guest-probe=uid-value", uid.stdout.trim() == "1000")
                val tools = linux.runCommand(MobileLinuxCommandRequestFfi(
                    // Match the non-interactive shell used by Local App service steps.
                    // A login profile must not supply the tools, HOME or working directory.
                    command = "/bin/sh", args = listOf("-c", """
                        set -e
                        printf '%s\n' "${'$'}HOME"
                        pwd || exit 44
                        command -v python3 || exit 41
                        command -v node || exit 42
                        command -v npm || exit 43
                    """.trimIndent()),
                    cwd = directories.configGuestPath, env = emptyList(), stdin = null, timeoutMs = 30_000uL, allowNetwork = false, mounts = emptyList(),
                ))
                val probe = when (tools.exitCode) {
                    41 -> "python3"
                    42 -> "node"
                    43 -> "npm"
                    44 -> "cwd"
                    else -> "shell"
                }
                com.lingxi.code.runtime.assertGuestSuccess("tools", tools, probe)
                assertTrue("guest-probe=home-value", tools.stdout.startsWith("${directories.guestHome}\n"))
                assertTrue("guest-probe=cwd", tools.stdout.startsWith("${directories.guestHome}\n${directories.configGuestPath}\n"))

                val python = publish("python")
                val node = publish("node")
                for (app in listOf(python, node)) {
                    val denied = runCatching { apps.start(app.id) }.exceptionOrNull()
                    assertNotNull("Execution must be refused before exact-release consent", denied)
                    val release = apps.release(app.id, app.currentRevision)
                    apps.grant(app.id, release.digest)
                }
                val py = apps.start(python.id)
                val js = apps.start(node.id)
                val bytes = byteArrayOf(0, 1, -1, 42)
                for ((launch, health) in listOf(py to "PYTHON-READY", js to "NODE-READY")) {
                    assertEquals(health, http(launch, "/health").second.decodeToString())
                    assertArrayEquals(bytes, http(launch, "/echo", bytes).second)
                    val stream = connection(launch, "/events")
                    stream.inputStream.bufferedReader().use { reader -> assertEquals("data: 0", reader.readLine()) }
                    stream.disconnect()
                    assertEquals(health, http(launch, "/health").second.decodeToString())
                }
                assertArrayEquals(bytes, http(py, "/save", bytes).second)
                val layout = apps.request("layout", python.id) { put("revision", py.run.revision) } as JSONObject
                assertArrayEquals(bytes, File(layout.getString("dataPath"), "acceptance.bin").readBytes())
                val socket = binaryWebSocket(js, bytes)
                val pty = linux.openPty(MobileLinuxPtyOpenRequestFfi(
                    command = "/bin/sh", args = listOf("-i"), cwd = directories.configGuestPath, env = emptyList(),
                    size = MobileLinuxPtySizeFfi(cols = 80u, rows = 24u), mounts = emptyList(),
                ))
                try {
                    assertNotNull("Maintenance must be rejected while app services and a terminal own Linux", runCatching { linux.repairRootfs() }.exceptionOrNull())
                    apps.stop(python.id)
                    assertEquals("NODE-READY", http(js, "/health").second.decodeToString())
                    assertEquals(200, http(staticLaunch, "", entry = true).first)
                    val command = linux.runCommand(MobileLinuxCommandRequestFfi(
                        command = "/bin/sh", args = listOf("-c", "printf ordinary-command-still-alive"), cwd = directories.configGuestPath,
                        env = emptyList(), stdin = null, timeoutMs = 10_000uL, allowNetwork = false, mounts = emptyList(),
                    ))
                    com.lingxi.code.runtime.assertGuestSuccess("ordinary", command); assertEquals("ordinary-command-still-alive", command.stdout)
                    val restarted = apps.start(node.id, "restart")
                    assertEquals(js.origin, restarted.origin)
                    assertNotEquals(js.run.runId, restarted.run.runId)
                    assertEquals(410, http(js, "/health").first)
                    val closed = try { val next = socket.getInputStream().read(); next < 0 || next and 15 == 8 } catch (_: SocketException) { true }
                    assertTrue("Old WebSocket must close after its run is replaced", closed)
                    assertEquals("NODE-READY", http(restarted, "/health").second.decodeToString())
                    val repaired = apps.start(python.id, "repair")
                    assertEquals(py.origin, repaired.origin)
                    assertArrayEquals(bytes, File(layout.getString("dataPath"), "acceptance.bin").readBytes())
                    apps.revoke(node.id)
                    assertNotNull(runCatching { apps.start(node.id) }.exceptionOrNull())
                    android.util.Log.i("LocalAppAcceptance", "MOBILE_LINUX_SERVICES PASS python+node POST binary SSE-cancel WS restart-revocation data owned-stop maintenance")
                } finally {
                    socket.close()
                    linux.closePty(pty)
                }
            } finally {
                for (id in created.asReversed()) apps.stop(id)
                for (source in sources) source.deleteRecursively()
            }
        }
    }

    private fun connection(launch: AppLaunch, path: String, entry: Boolean = false): HttpURLConnection =
        (URL(if (entry) launch.url else appServiceUrl(launch, "api", path, false)).openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000; readTimeout = 15_000; setRequestProperty("Origin", launch.origin)
        }

    private fun http(launch: AppLaunch, path: String, body: ByteArray? = null, entry: Boolean = false): Pair<Int, ByteArray> {
        val request = connection(launch, path, entry)
        try {
            if (body != null) {
                request.requestMethod = "POST"; request.doOutput = true; request.setFixedLengthStreamingMode(body.size)
                request.setRequestProperty("Content-Type", "application/octet-stream")
                request.outputStream.use { it.write(body) }
            }
            val code = request.responseCode
            val input = if (code >= 400) request.errorStream else request.inputStream
            return code to (input?.use { it.readBytes() } ?: byteArrayOf())
        } finally { request.disconnect() }
    }

    /** Minimal masked binary client; traffic still crosses the product's native WS broker. */
    private fun binaryWebSocket(launch: AppLaunch, bytes: ByteArray): Socket {
        val uri = URI(appServiceUrl(launch, "api", "/socket", true))
        val socket = Socket(uri.host, uri.port).apply { soTimeout = 10_000 }
        try {
            val output = socket.getOutputStream(); val input = socket.getInputStream()
            output.write(("GET ${uri.rawPath} HTTP/1.1\r\nHost: ${uri.host}:${uri.port}\r\n" +
                "Origin: ${launch.origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
                "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").toByteArray())
            output.flush()
            val header = StringBuilder()
            while (!header.endsWith("\r\n\r\n")) { val c = input.read(); check(c >= 0 && header.length < 8192); header.append(c.toChar()) }
            assertTrue(header.toString(), header.startsWith("HTTP/1.1 101"))
            val mask = byteArrayOf(1, 2, 3, 4)
            output.write(byteArrayOf(0x82.toByte(), (0x80 or bytes.size).toByte()) + mask + bytes.mapIndexed { index, byte -> (byte.toInt() xor mask[index % 4].toInt()).toByte() }.toByteArray())
            output.flush()
            assertEquals(0x82, input.read()); assertEquals(bytes.size, input.read())
            val echoed = ByteArray(bytes.size)
            for (index in echoed.indices) { val next = input.read(); check(next >= 0); echoed[index] = next.toByte() }
            assertArrayEquals(bytes, echoed)
            return socket
        } catch (error: Throwable) { socket.close(); throw error }
    }
}
