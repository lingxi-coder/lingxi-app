package com.lingxi.code

import android.os.Build
import android.content.Context
import com.lingxi.code.settings.LinuxRuntimeBridge
import com.lingxi.code.settings.LinuxRuntimeMode
import com.lingxi.code.bindings.android.AndroidMobileLinuxConfigFfi
import com.lingxi.code.bindings.android.MobileLinuxRuntimeModeFfi
import com.lingxi.code.bindings.runtime.mobileUserDirectories
import java.io.File

/** An isolated Linux account layout; constructing it does not boot a guest. */
internal fun mobileWorkspaceTestConfiguration(root: File): AndroidMobileLinuxConfigFfi {
    val managedRoot = File(root, "runtime").path
    val directories = mobileUserDirectories(managedRoot)
    return AndroidMobileLinuxConfigFfi(
        mode = MobileLinuxRuntimeModeFfi.MOBILE_LINUX,
        brandId = directories.brandId,
        linuxUser = directories.linuxUser,
        configDirName = directories.configDirName,
        managedRoot = managedRoot,
        appSandboxRoot = root.path,
        workspaceHostPath = directories.projects,
        stableWorkspaceId = "projects",
        abi = Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a",
        rootfsVersion = "test",
        archiveSha256 = null,
    )
}

/** Use the installed archive's identity for real engine launches in an isolated account. */
internal fun bundledWorkspaceTestConfiguration(context: Context, root: File): AndroidMobileLinuxConfigFfi {
    val bundled = LinuxRuntimeBridge.configForWorkspace(context, LinuxRuntimeMode.MobileLinux)
    return mobileWorkspaceTestConfiguration(root).copy(
        rootfsVersion = bundled.rootfsVersion,
        archiveSha256 = bundled.archiveSha256,
    )
}
