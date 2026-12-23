package com.lingxi.code.runtime

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.MainActivity
import com.lingxi.code.bindings.android.MobileLinuxEventKindFfi
import com.lingxi.code.bindings.android.MobileLinuxRootfsStateFfi
import com.lingxi.code.SkipOnboardingRule
import com.lingxi.code.settings.LinuxRuntimeBridge
import com.lingxi.code.settings.LinuxRuntimeMode
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/** Uses the public terminal route in the complete, installed application. */
@RunWith(AndroidJUnit4::class)
class MobileLinuxProductUiAcceptanceTest {
    @get:Rule val onboarding: TestRule = SkipOnboardingRule()

    @Test fun realTerminalRouteDisplaysDefaultUser() = runBlocking<Unit> {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val directories = com.lingxi.code.project.MobileUserStorage.directories(context)
        val mode = LinuxRuntimeMode.MobileLinux
        if (LinuxRuntimeBridge.load(context, mode).rootfsState == MobileLinuxRootfsStateFfi.MISSING) {
            LinuxRuntimeBridge.install(context, mode)
        }
        // Earlier tests can leave more than one batch of output in the shared event log.
        var cursor: ULong? = null
        while (true) {
            val prior = LinuxRuntimeBridge.readEvents(context, mode, cursor, 256u)
            cursor = prior.lastOrNull()?.sequence ?: break
        }
        val name = "product-ui-${UUID.randomUUID()}"
        val proof = File(directories.home, name)
        // ConfirmCommand appends the line ending. Read the uid once for both the
        // displayed result and its independent host-side proof.
        val command = "uid=\$(id -u) && printf 'PRODUCT_UI:%s:%s:%s\\n' \"\$uid\" \"\$HOME\" \"\$PWD\" && " +
            "printf '%s:%s:%s' \"\$uid\" \"\$HOME\" \"\$PWD\" > \"\$HOME/$name\""
        val url = Uri.parse(com.lingxi.code.navigation.DeepLink.build("terminal/$name", payload = mapOf("command" to command)))
        val intent = Intent(context, MainActivity::class.java).setAction(Intent.ACTION_VIEW).setData(url)
        try {
            ActivityScenario.launch<MainActivity>(intent).use {
                val deadline = System.currentTimeMillis() + 30_000
                // Compose exposes virtual descendants, and the text label and
                // click action of a TextButton can live on different nodes.
                fun find(node: AccessibilityNodeInfo, text: String, depth: Int = 0): AccessibilityNodeInfo? {
                    if (node.isVisibleToUser && node.text?.toString() == text) return node
                    if (depth >= 32) return null
                    for (i in 0 until node.childCount) {
                        val child = node.getChild(i) ?: continue
                        find(child, text, depth + 1)?.let { return it }
                    }
                    return null
                }
                val title = context.getString(com.lingxi.code.R.string.terminal_review_command)
                val run = context.getString(com.lingxi.code.R.string.terminal_run)
                var approved = false
                var shellReady = false
                var session: String? = null
                while (System.currentTimeMillis() < deadline && !approved) {
                    // A connected PTY means the process was spawned. Wait for guest output
                    // before submitting the command to the interactive shell.
                    if (!shellReady) {
                        for (event in LinuxRuntimeBridge.readEvents(context, mode, cursor, 256u)) {
                            cursor = event.sequence
                            if (event.kind == MobileLinuxEventKindFfi.PTY_OUTPUT && event.data?.isNotEmpty() == true) {
                                session = event.sessionId
                                shellReady = true
                            }
                        }
                        if (!shellReady) {
                            delay(100)
                            continue
                        }
                    }
                    val root = instrumentation.uiAutomation.rootInActiveWindow
                    if (root != null && find(root, title) != null) {
                        var button = find(root, run)
                        while (button != null && !button.isClickable) button = button.parent
                        if (button != null && button.isEnabled) {
                            approved = button.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                        }
                    }
                    if (!approved) delay(100)
                }
                assertTrue("The real PTY must emit shell output before input", shellReady)
                assertTrue("The terminal must ask for command approval", approved)
                val proofDeadline = System.currentTimeMillis() + 30_000
                val expected = "1000:${directories.guestHome}:${directories.configGuestPath}"
                val output = StringBuilder()
                var closed = false
                while (System.currentTimeMillis() < proofDeadline) {
                    for (event in LinuxRuntimeBridge.readEvents(context, mode, cursor, 256u)) {
                        cursor = event.sequence
                        if (event.sessionId != session) continue
                        if (event.kind == MobileLinuxEventKindFfi.PTY_CLOSED) closed = true
                        if (event.kind == MobileLinuxEventKindFfi.PTY_OUTPUT) {
                            output.append(event.data?.decodeToString().orEmpty())
                        }
                    }
                    if (runCatching { proof.readText() }.getOrNull() == expected || closed) break
                    delay(100)
                }
                val reason = when {
                    closed -> "closed"
                    output.isEmpty() -> "no-echo"
                    "PRODUCT_UI:$expected" in output -> "no-proof"
                    else -> guestFailureReason(output.toString()).takeUnless { it == "other" } ?: "no-result"
                }
                assertTrue("guest-stage=terminal guest-reason=$reason", proof.isFile)
                assertTrue("Public terminal must use the configured user, home and cwd", proof.readText() == expected)
                delay(300)
                val screenshot = File(context.getExternalFilesDir("runtime-acceptance"), "real-product-terminal.png")
                screenshot.parentFile!!.mkdirs()
                screenshot.outputStream().use { output ->
                    instrumentation.uiAutomation.takeScreenshot().compress(Bitmap.CompressFormat.PNG, 100, output)
                }
                android.util.Log.i("ProductAcceptance", "PRODUCT_UI_ACCEPTANCE PASS android screenshot=${screenshot.absolutePath}")
            }
        } finally { proof.delete() }
    }
}
