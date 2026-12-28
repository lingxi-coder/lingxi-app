package com.lingxi.code.computeruse

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ComputerUseAppDiscoveryTest {
    @Test fun allEligibleLauncherAppsAreOfferedOnceWithoutGrantingAccess() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val inputMethod = Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
        val expected = context.packageManager.queryIntentActivities(
            Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0,
        ).map { it.activityInfo }.filter { it.enabled && it.exported }.map { it.packageName }
            .filter { ComputerUseSecurity.isSelectableApp(it, context.packageName) }
            .filterNot { ComputerUseSecurity.isConfiguredInputMethodPackage(it, inputMethod) }.toSet()
        val before = ComputerUseFeatureProvider.state.value.grants
        val apps = ComputerUseFeatureProvider.listLaunchableApps(context)
        assertTrue(expected.isNotEmpty())
        assertEquals(expected, apps.filterNot { it.systemUi }.map { it.packageName }.toSet())
        assertEquals(expected.size + 1, apps.size)
        assertEquals(SYSTEM_UI_PACKAGE, apps.single { it.systemUi }.packageName)
        assertFalse(apps.any { it.packageName == context.packageName })
        // Compare bulk HTTPS discovery with package-scoped resolution on
        // the device, including after a default browser has been selected.
        val web = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com"))
            .addCategory(Intent.CATEGORY_BROWSABLE)
        val candidates = expected + "com.example.missing.browser"
        val scoped = candidates.filterTo(linkedSetOf()) { name ->
            context.packageManager.resolveActivity(
                Intent(web).setPackage(name), PackageManager.MATCH_DEFAULT_ONLY,
            ) != null
        }
        assertEquals(scoped, resolveBrowserPackages(context, candidates))
        assertTrue(resolveBrowserPackages(context, emptySet()).isEmpty())
        assertTrue(resolveBrowserPackages(context, setOf("com.example.missing.browser")).isEmpty())
        assertEquals(before, ComputerUseFeatureProvider.state.value.grants)
    }
}
