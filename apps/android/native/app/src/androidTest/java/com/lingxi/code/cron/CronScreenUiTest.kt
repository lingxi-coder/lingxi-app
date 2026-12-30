package com.lingxi.code.cron

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.bindings.android.buildAndroidCronStore
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test
import java.io.File

/** Screenshot/interaction against the actual native-backed task repository. */
class CronScreenUiTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun phoneTaskCenterAndDetail(): Unit = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val store = buildAndroidCronStore(context.filesDir.path, com.lingxi.code.settings.LinuxRuntimeBridge.managedRoot(context), null)
        val name = "Daily brief · UI verification"
        val task = store.createConfigured("0 9 * * *", "Prepare a daily project briefing.", true,
            CronAutomation.defaults("provider/model").change("name", name).change("status", "paused")
                .change("sessionMode", "code").change("sessionScopeKey", "scheduled").json, null)
        try {
            AndroidCronRepository.get(context).refresh()
            compose.setContent {
                com.lingxi.code.theme.LingXiTheme(darkTheme = false) {
                    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).verticalScroll(rememberScrollState()).padding(20.dp)) {
                        CronScreen(projectStore = viewModel(factory = ProjectStore.factory(context)))
                    }
                }
            }
            compose.waitUntil(20_000) { compose.onAllNodesWithText(name).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText(context.getString(R.string.drawer_filter_all)).assertIsDisplayed()
            compose.onNodeWithText(context.getString(R.string.common_create)).assertIsDisplayed()
            compose.onRoot().captureToImage().asAndroidBitmap().let { bitmap ->
                File(context.cacheDir, "cron-phone-list.png").outputStream().use {
                    bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
                }
            }
            compose.onNodeWithText(name).performClick()
            compose.onNodeWithText(context.getString(R.string.cron_edit_task_title)).assertIsDisplayed()
            compose.onNodeWithText(context.getString(R.string.cron_runs_in)).performScrollTo().assertIsDisplayed()
            compose.onRoot().captureToImage().asAndroidBitmap().let { bitmap ->
                File(context.cacheDir, "cron-phone-detail.png").outputStream().use {
                    bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
                }
            }
            val expression = hasText(context.getString(R.string.cron_advanced_expression_label)) and hasSetTextAction()
            compose.onNode(expression).performScrollTo().performTextReplacement("invalid")
            compose.onNode(expression and hasText("invalid")).assertExists()
            // The editor loads the workspace model catalog asynchronously, even for a global task.
            val save = hasText(context.getString(R.string.settings_save)) and hasClickAction()
            compose.waitUntil(20_000) {
                compose.onAllNodes(save and isEnabled()).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNode(save).performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
            compose.waitUntil(20_000) {
                compose.onAllNodesWithText("invalid cron expression", substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("invalid cron expression", substring = true).performScrollTo().assertIsDisplayed()
            compose.onNodeWithText(name).assertExists()
            org.junit.Assert.assertEquals("0 9 * * *", store.list().first { it.id == task.id }.cron)
        } finally {
            store.delete(task.id)
            store.destroy()
            AndroidCronRepository.get(context).refresh()
        }
    }
    @Test
    fun unconfiguredTaskDraftDisplaysControls() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.setContent {
            com.lingxi.code.theme.LingXiTheme(darkTheme = false) {
                Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).verticalScroll(rememberScrollState()).padding(20.dp)) {
                    CronScreen()
                }
            }
        }
        compose.onNodeWithText(context.getString(R.string.drawer_filter_all)).assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.common_create)).performClick()
        compose.onNodeWithText(context.getString(R.string.cron_new_task_title)).assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.cron_runs_in)).performScrollTo().assertIsDisplayed()
        compose.onRoot().captureToImage().asAndroidBitmap().let { bitmap ->
            File(context.cacheDir, "cron-phone-draft.png").outputStream().use {
                bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
            }
        }
    }

}
