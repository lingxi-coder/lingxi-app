package com.lingxi.code.apps

import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONArray

/** App services require the Full APK. CI runs each marked case in its dedicated emulator. */
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
annotation class FullDistributionOnly

/** Extract the same reviewed manifest files as the simulator tests into test-only storage. */
internal fun localAppFixtures(context: Context): File {
    val assets = InstrumentationRegistry.getInstrumentation().context.assets
    val root = "UnifiedAppFixtures"
    val fixtures = File(context.filesDir, "local-app-acceptance-fixtures")
    if ("inventory.json" !in assets.list(root).orEmpty()) return fixtures
    val inventory = JSONArray(assets.open("$root/inventory.json").bufferedReader().use { it.readText() })
    val directory = File(context.cacheDir, "bundled-local-app-fixtures")
    for (index in 0 until inventory.length()) {
        val name = inventory.getJSONObject(index).getString("path")
        val target = directory.resolve(name)
        check(target.canonicalFile.startsWith(directory.canonicalFile))
        target.parentFile!!.mkdirs()
        assets.open("$root/$name").use { source ->
            target.outputStream().use { source.copyTo(it) }
        }
    }
    directory.resolve("agent/public-apple.jpg").copyTo(directory.resolve("test-photo.jpg"), overwrite = true)
    return directory
}
