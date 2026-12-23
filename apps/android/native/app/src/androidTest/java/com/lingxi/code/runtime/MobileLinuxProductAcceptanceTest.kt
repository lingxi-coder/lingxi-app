package com.lingxi.code.runtime

import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.MainActivity
import com.lingxi.code.bindings.android.*
import com.lingxi.code.project.ProjectRepository
import com.lingxi.code.settings.LinuxRuntimeBridge
import com.lingxi.code.settings.LinuxRuntimeMode
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/** Exercises the installed product, its bundled assets, product project mapper and real JNI. */
@RunWith(AndroidJUnit4::class)
class MobileLinuxProductAcceptanceTest {
    @Test
    fun defaultUserProjectTerminalAndPersistentHome() = runBlocking<Unit> {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val directories = com.lingxi.code.project.MobileUserStorage.directories(context)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            instrumentation.waitForIdleSync()
            scenario.onActivity { assertFalse(it.isFinishing) }
            val mode = LinuxRuntimeMode.MobileLinux
            when (LinuxRuntimeBridge.load(context, mode).rootfsState) {
                MobileLinuxRootfsStateFfi.MISSING -> LinuxRuntimeBridge.install(context, mode)
                MobileLinuxRootfsStateFfi.CORRUPT -> LinuxRuntimeBridge.repair(context, mode)
                else -> Unit
            }
            val fixture = File(context.filesDir, "runtime-acceptance-${UUID.randomUUID()}")
            val project = ProjectRepository(
                projectsRoot = File(fixture, "projects"),
                userHome = File(fixture, "home"),
                projectsGuestRoot = directories.projectsGuestPath,
                userHomeGuestPath = directories.guestHome,
            ).createInternal("Runtime acceptance", com.lingxi.code.model.SessionMode.Code)
            val config = LinuxRuntimeBridge.configForWorkspace(context, mode, project.workspace)
            val runtime = buildAndroidMobileLinuxRuntimeHandle(config)
            val marker = "product-acceptance-${UUID.randomUUID()}"
            // The runtime is shared with MainActivity. Scope the temporary project mount
            // to its commands so it cannot outlive the fixture or replace the projects root.
            val projectMounts = listOf(MobileLinuxMountSpecFfi(
                hostPath = File(project.workspace.hostPath).canonicalPath, guestPath = project.workspace.guestPath,
                readOnly = false, purpose = MobileLinuxMountPurposeFfi.WORKSPACE))
            suspend fun command(
                stage: String,
                executable: String,
                args: List<String>,
                cwd: String = directories.configGuestPath,
            ): String {
                val result = runtime.runCommand(MobileLinuxCommandRequestFfi(
                    command = executable, args = args, cwd = cwd,
                    env = emptyList(), stdin = null, timeoutMs = 30_000uL,
                    allowNetwork = false, mounts = if (cwd == project.workspace.guestPath) projectMounts else emptyList(),
                ))
                assertGuestSuccess(stage, result)
                return result.stdout.trim()
            }
            try {
                val boot = runtime.boot()
                assertEquals(boot.lastError, MobileLinuxRootfsStateFfi.READY, boot.state)
                // Separate launches identify whether the executable, shell environment or
                // guest elevation failed. Keep the same disabled-network policy throughout.
                assertEquals(directories.linuxUser, command("identity", "/usr/bin/id", listOf("-un")))
                assertEquals("1000", command("identity", "/usr/bin/id", listOf("-u")))
                assertEquals("1000", command("identity", "/usr/bin/id", listOf("-g")))
                val environment = command("identity", "/bin/sh",
                    listOf("-c", "printf '%s\\n' \"\$HOME\" \"\$USER\"; pwd"))
                assertEquals("${directories.guestHome}\n${directories.linuxUser}\n${directories.configGuestPath}", environment)
                assertEquals("0", command("elevation", "/usr/bin/sudo", listOf("-n", "id", "-u")))
                assertEquals("/root", command("elevation", "/usr/bin/sudo",
                    listOf("-n", "-i", "/bin/sh", "-c", "printf %s \"\$HOME\"")))
                command("project", "/bin/sh",
                    listOf("-c", "set -e; printf '$marker' > \"\$HOME/$marker\"; printf project-ok > product-proof"),
                    project.workspace.guestPath)
                assertEquals("project-ok", File(project.workspace.hostPath, "product-proof").readText())
                runtime.spawnBackground(MobileLinuxCommandRequestFfi(
                    command = "/bin/sh", args = listOf("-c", "id -u > background-proof"), cwd = project.workspace.guestPath,
                    env = emptyList(), stdin = null, timeoutMs = 10_000uL, allowNetwork = false, mounts = projectMounts,
                ))
                val backgroundProof = File(project.workspace.hostPath, "background-proof")
                val backgroundDeadline = System.currentTimeMillis() + 15_000
                while (System.currentTimeMillis() < backgroundDeadline && runCatching { backgroundProof.readText().trim() }.getOrNull() != "1000") delay(100)
                assertEquals("1000", backgroundProof.readText().trim())
                val pty = runtime.openPty(MobileLinuxPtyOpenRequestFfi(
                    command = "/bin/sh", args = listOf("-i"), cwd = project.workspace.guestPath,
                    env = emptyList(), size = MobileLinuxPtySizeFfi(cols = 80u, rows = 24u), mounts = projectMounts,
                ))
                try {
                    var submitted = false
                    val expected = "PRODUCT_PTY:1000:${directories.guestHome}:${project.workspace.guestPath}"
                    var output = ""
                    var cursor: ULong? = null
                    val deadline = System.currentTimeMillis() + 20_000
                    while (System.currentTimeMillis() < deadline && !output.contains(expected)) {
                        runtime.readEvents(cursor, 256u).forEach { event ->
                            cursor = event.sequence
                            if (event.sessionId == pty.id && event.kind == MobileLinuxEventKindFfi.PTY_OUTPUT) {
                                output += event.data?.decodeToString().orEmpty()
                                if (!submitted && output.isNotEmpty()) {
                                    runtime.writePty(pty, "printf 'PRODUCT_PTY:%s:%s:%s\\n' \"\$(id -u)\" \"\$HOME\" \"\$PWD\"\n".toByteArray())
                                    submitted = true
                                }
                            }
                        }
                        delay(100)
                    }
                    assertTrue("guest-stage=terminal guest-reason=${guestFailureReason(output)}", output.contains(expected))
                } finally {
                    runtime.closePty(pty)
                }
                runtime.shutdown()
                runtime.boot()
                assertEquals(marker, command("persist", "/bin/sh", listOf("-c", "set -e; cat \"\$HOME/$marker\"; cp \"\$HOME/$marker\" \"\$HOME/.lingxi-product-acceptance-cold-$marker\"; rm \"\$HOME/$marker\"")))
                android.util.Log.i("ProductAcceptance", "PRODUCT_MOBILE_LINUX_ACCEPTANCE PASS android uid=1000 home=${directories.guestHome} workspace=${directories.configGuestPath} project=${project.record.id}")
            } finally {
                runtime.shutdown()
                fixture.deleteRecursively()
            }
        }
    }
}

/** Run separately after force-stopping the product so it verifies a new process. */
@RunWith(AndroidJUnit4::class)
class MobileLinuxProductColdStartAcceptanceTest {
    @Test
    fun coldProcessRetainsUserHome() = runBlocking<Unit> {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        ActivityScenario.launch(MainActivity::class.java).use {
            val config = LinuxRuntimeBridge.configForWorkspace(context, LinuxRuntimeMode.MobileLinux)
            val runtime = buildAndroidMobileLinuxRuntimeHandle(config)
            try {
                assertEquals(MobileLinuxRootfsStateFfi.READY, runtime.boot().state)
                val result = runtime.runCommand(MobileLinuxCommandRequestFfi(
                    command = "/bin/sh", args = listOf("-c", """
                        set -e
                        found=0
                        for file in "${'$'}HOME"/.lingxi-product-acceptance-cold-*; do
                            [ -f "${'$'}file" ] || continue
                            value=${'$'}(cat "${'$'}file")
                            [ "${'$'}file" = "${'$'}HOME/.lingxi-product-acceptance-cold-${'$'}value" ]
                            rm "${'$'}file"
                            found=1
                        done
                        [ "${'$'}found" = 1 ] || exit 44
                        printf 'PRODUCT_COLD_%s\n' OK
                    """.trimIndent()),
                    cwd = com.lingxi.code.project.MobileUserStorage.directories(context).configGuestPath,
                    env = emptyList(), stdin = null, timeoutMs = 30_000uL,
                    allowNetwork = false, mounts = emptyList(),
                ))
                assertGuestSuccess("cold", result)
                assertEquals("PRODUCT_COLD_OK", result.stdout.trim())
            } finally {
                runtime.shutdown()
            }
            android.util.Log.i("ProductAcceptance", "PRODUCT_COLD_START_ACCEPTANCE PASS android")
        }
    }
}
