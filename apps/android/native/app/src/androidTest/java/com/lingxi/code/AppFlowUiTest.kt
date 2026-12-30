package com.lingxi.code

import android.view.WindowManager
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.printToString
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.components.UiTags
import com.lingxi.code.settings.SettingsTags
import com.lingxi.code.theme.AppearanceStore
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import org.junit.runner.Description
import org.junit.runners.model.Statement

/**
 * Instrumented Compose UI tests for the app shell — its sections,
 * the Settings tab's push-navigation + system back, and the live theme / accent toggles.
 *
 * These exercise the real [MainActivity] composition (drawer + conversation +
 * settings NavHost + DataStore-backed theme), so they REQUIRE a connected
 * device or emulator (`./gradlew :app:connectedDebugAndroidTest`). They are NOT
 * part of the headless CI gate (`assembleDebug` + `testDebugUnitTest`), which is
 * why the JVM unit tests cover the data/color invariants device-free. See the
 * module README.
 *
 * Anchors: icon-only affordances use [UiTags]; everything else is found by its
 * localized label, exactly as a user would read it.
 */
@RunWith(AndroidJUnit4::class)
class AppFlowUiTest {

    private val composeRule = createAndroidComposeRule<MainActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain
        .outerRule(SkipOnboardingRule())
        .around(composeRule)

    private val rule get() = composeRule

    @org.junit.After
    fun finishSessionPreparationBeforeDisposingCompose() {
        // Restore may still be preparing the native source when the last UI
        // assertion passes. Keep this rule's dispatcher alive until it settles.
        rule.waitUntil(30_000) {
            com.lingxi.code.conversation.SessionAdmissionGate.pendingSessionIds().isEmpty()
        }
    }

    @Suppress("DEPRECATION")
    @Test
    fun mainWindow_resizesContentForTheIme() {
        val adjustMode = rule.activity.window.attributes.softInputMode and
            WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST

        assertEquals(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE, adjustMode)
    }

    @Test
    fun keyboardKeepsTheActualComposerAboveTheIme() {
        chooseSection("chat")
        rule.onNodeWithTag(UiTags.HOME_NEW_SESSION).performClick()
        awaitPage(UiTags.CONVERSATION_BACK, 20_000)
        val input = rule.onNode(androidx.compose.ui.test.hasSetTextAction() and androidx.compose.ui.test.hasImeAction(androidx.compose.ui.text.input.ImeAction.Send))
        input.performClick()
        rule.runOnUiThread {
            androidx.core.view.WindowCompat.getInsetsController(rule.activity.window, rule.activity.window.decorView)
                .show(androidx.core.view.WindowInsetsCompat.Type.ime())
        }
        rule.waitUntil(10_000) {
            rule.activity.window.decorView.rootWindowInsets?.isVisible(android.view.WindowInsets.Type.ime()) == true
        }
        input.performTextInput("Keyboard layout check")
        val imeTop = rule.activity.windowManager.currentWindowMetrics.bounds.height() -
            rule.activity.window.decorView.rootWindowInsets.getInsets(android.view.WindowInsets.Type.ime()).bottom
        val action = rule.onNodeWithTag(UiTags.COMPOSER_SEND).assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        org.junit.Assert.assertTrue("Composer must stay above the keyboard", action.bottom <= imeTop + 1f)
        val instrumentation = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()
        val file = java.io.File(instrumentation.targetContext.getExternalFilesDir("chat-chrome-audit"), "actual-window-keyboard.png")
        file.parentFile?.mkdirs()
        file.outputStream().use { instrumentation.uiAutomation.takeScreenshot().compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
        androidx.test.espresso.Espresso.closeSoftKeyboard()
    }

    @Test
    fun conversation_doesNotShowPrototypeTabs() {
        rule.onNodeWithText("理解需求").assertDoesNotExist()
        rule.onNodeWithText("检索 Claude iOS").assertDoesNotExist()
        rule.onNodeWithText("抽屉/侧栏组件").assertDoesNotExist()
        rule.onNodeWithText("语音模式集成").assertDoesNotExist()
    }

    private fun chooseSection(key: String) {
        val menu = rule.onAllNodesWithTag("navigation.open").fetchSemanticsNodes()
        if (menu.isNotEmpty()) rule.onNodeWithTag("navigation.open").performClick()
        rule.onNodeWithTag(UiTags.tab(key)).performClick()
        rule.waitForIdle()
    }

    private fun awaitPage(tag: String, timeout: Long = 10_000) {
        try {
            rule.waitUntil(timeout) { rule.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            throw AssertionError("Page did not appear ($tag)\n" + rule.onRoot().printToString(), failure)
        }
    }

    @Test fun mainDrawerOpensEveryProductionPage() {
        chooseSection("chat")
        chooseSection("teams")
        rule.onNodeWithTag("navigation.teams.home").assertIsDisplayed().performClick()
        awaitPage("teams.root")
        rule.runOnUiThread { rule.activity.onBackPressedDispatcher.onBackPressed() }
        awaitPage(UiTags.sessionHome("chat"))
        val pages = listOf("code" to UiTags.sessionHome("code"), "friends" to "friends.root", "bots" to "bots.root",
            "cron" to "cron.page", "notifications" to "notifications.root", "settings" to SettingsTags.TOP_BAR,
            "chat" to UiTags.sessionHome("chat"))
        for ((destination, page) in pages) {
            chooseSection(destination)
            awaitPage(page)
            rule.onNodeWithTag(page).assertIsDisplayed()
        }
        rule.onNodeWithTag(UiTags.HOME_SEARCH).assertIsDisplayed()
        rule.onNodeWithTag(UiTags.HOME_NEW_SESSION).assertIsDisplayed()
    }

    private fun projectStore() = androidx.lifecycle.ViewModelProvider(rule.activity,
        com.lingxi.code.project.ProjectStore.factory(rule.activity.applicationContext))["projects", com.lingxi.code.project.ProjectStore::class.java]

    @Test fun recoverPendingAuthoringFromItsProject(): Unit = runBlocking {
        val projects = rule.runOnUiThread { projectStore() }
        val context = rule.activity.applicationContext
        chooseSection("code")
        rule.onNodeWithTag(UiTags.HOME_NEW_SESSION).performClick()
        awaitPage(UiTags.CONVERSATION_BACK, 20_000)
        rule.runOnUiThread { rule.activity.onBackPressedDispatcher.onBackPressed() }
        awaitPage(UiTags.sessionHome("code"))
        val projectID = java.util.UUID.randomUUID().toString()
        val request = com.lingxi.code.apps.AuthoringRequest(java.util.UUID.randomUUID().toString(), "create",
            "Recovery " + projectID.take(8), projectID, java.util.UUID.randomUUID().toString())
        com.lingxi.code.apps.AuthoringIntentStore(context).saveRequest(request, com.lingxi.code.model.SessionMode.Code)
        kotlinx.coroutines.withTimeout(30_000) {
            projects.createAuthoringPlaceholder(request.name, com.lingxi.code.model.SessionMode.Code, projectID, request.selectionId)
        }
        rule.waitUntil(10_000) { rule.onAllNodesWithTag(UiTags.projectRow(projectID)).fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag(UiTags.projectRow(projectID)).performClick()
        rule.onNodeWithText(context.getString(R.string.local_app_authoring_recover)).performScrollTo().performClick()
        awaitPage(UiTags.CONVERSATION_BACK, 45_000)
        org.junit.Assert.assertEquals(projectID, projects.state.value.activeProjectId)
        val recovered = projects.state.value.projects.single { it.record.id == projectID }
        org.junit.Assert.assertTrue(recovered.sessions.any { it.mode == com.lingxi.code.model.SessionMode.Code && !it.transcriptPath.isNullOrBlank() })
        rule.runOnUiThread { rule.activity.onBackPressedDispatcher.onBackPressed() }
        awaitPage(UiTags.PROJECT_PAGE)
    }

    @Test fun refusedNewConversationKeepsTheListUntilRetrySucceeds() {
        chooseSection("chat")
        awaitPage(UiTags.HOME_NEW_SESSION)
        val projects = rule.runOnUiThread { projectStore() }
        fun projectsReady() = projects.state.value.run {
            !loading && !storageUnavailable && operation == null && errorMessage == null
        }
        rule.waitUntil(15_000) { projectsReady() }
        // Fail admission in the same UI turn as the tap. Once the failure is
        // rendered, the storage recovery screen replaces the new-session button.
        val newChat = rule.onNodeWithTag(UiTags.HOME_NEW_SESSION).assertIsDisplayed()
            .fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsActions.OnClick]
        rule.runOnIdle {
            projects.reportOwnerStateFailure(IllegalStateException("test admission failure"))
            org.junit.Assert.assertTrue(newChat.action?.invoke() == true)
            // The screen can leave composition as soon as this UI turn ends.
            // The store must already own recovery, before any draft lookup.
            assertEquals(com.lingxi.code.project.ProjectOperationKind.RefreshSessions,
                projects.state.value.operation?.kind)
        }
        // The rejected request triggers a project reload. Only the second tap
        // may leave the list and open the composer.
        // A background index refresh can republish the list while the failed
        // operation still owns an error dialog. Wait for the reload to settle.
        rule.waitUntil(15_000) { projectsReady() }
        awaitPage(UiTags.sessionHome("chat"))
        rule.onNodeWithTag(UiTags.sessionHome("chat")).assertIsDisplayed()
        rule.onNodeWithTag(UiTags.COMPOSER_SEND).assertDoesNotExist()
        rule.onNodeWithTag(UiTags.HOME_NEW_SESSION).assertIsDisplayed().assertIsEnabled().performClick()
        awaitPage(UiTags.CONVERSATION_BACK, 20_000)
        rule.onNodeWithTag(UiTags.sessionHome("chat")).assertDoesNotExist()
    }

    @Test fun sameCronShortcutReopensTheEditorAfterReturningToTheList(): Unit = runBlocking {
        val activity = rule.activity
        val launcherIntent = activity.intent
        val context = activity.applicationContext
        val store = com.lingxi.code.bindings.android.buildAndroidCronStore(context.filesDir.path,
            com.lingxi.code.settings.LinuxRuntimeBridge.managedRoot(context), null)
        val task = store.createConfigured("0 9 * * *", "Drawer regression", true,
            com.lingxi.code.cron.CronAutomation.defaults("provider/model").change("name", "Drawer task").change("status", "paused")
                .change("sessionMode", "code").change("sessionScopeKey", "scheduled").json, null)
        try {
            com.lingxi.code.cron.AndroidCronRepository.get(context).refresh()
            val url = com.lingxi.code.navigation.DeepLink.build("cron/job/" + task.id, mapOf("scope" to com.lingxi.code.cron.GLOBAL_CRON_SCOPE_ID))
            val name = androidx.compose.ui.test.hasText(context.getString(R.string.cron_task_name)) and androidx.compose.ui.test.hasSetTextAction()
            fun openTask() = rule.runOnUiThread {
                val intent = android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url), activity, MainActivity::class.java)
                androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().callActivityOnNewIntent(activity, intent)
            }
            val savedTask = name and androidx.compose.ui.test.hasText("Drawer task")
            fun waitForDiscardChoice() {
                rule.waitUntil(10_000) {
                    rule.onAllNodesWithText(context.getString(R.string.cron_keep_editing)).fetchSemanticsNodes().isNotEmpty()
                }
            }
            repeat(2) { visit ->
                openTask()
                rule.waitUntil(20_000) { rule.onAllNodes(savedTask).fetchSemanticsNodes().isNotEmpty() }
                rule.onNode(name).assertIsDisplayed()
                if (visit == 0) {
                    rule.onNode(name).performTextInput(" pending edit")
                    androidx.test.espresso.Espresso.closeSoftKeyboard()
                    openTask()
                    waitForDiscardChoice()
                    rule.onNodeWithText(context.getString(R.string.cron_keep_editing)).performClick()
                    rule.onNode(name and androidx.compose.ui.test.hasText("pending edit", substring = true)).assertExists()
                    openTask()
                    waitForDiscardChoice()
                    rule.onNodeWithText(context.getString(R.string.cron_discard)).performClick()
                    rule.waitUntil(10_000) { rule.onAllNodes(savedTask).fetchSemanticsNodes().isNotEmpty() }
                }
                rule.runOnUiThread { activity.onBackPressedDispatcher.onBackPressed() }
                rule.waitUntil(10_000) { rule.onAllNodes(name).fetchSemanticsNodes().isEmpty() }
                chooseSection("code")
            }
        } finally {
            // ActivityScenario matches the original launcher intent when it observes destruction.
            rule.runOnUiThread { activity.intent = launcherIntent }
            store.delete(task.id)
            store.destroy()
            com.lingxi.code.cron.AndroidCronRepository.get(context).refresh()
        }
    }

    @Test fun projectConversationReturnsToItsProject() {
        chooseSection("code")
        rule.onNodeWithTag(UiTags.HOME_MORE).performClick()
        rule.onNodeWithTag(UiTags.PROJECTS_CREATE).performClick()
        rule.onNode(hasSetTextAction() and hasAnyAncestor(isDialog())).performTextInput("Drawer " + System.currentTimeMillis())
        rule.onNodeWithText(rule.activity.getString(R.string.project_dialog_create_internal_button)).performClick()
        rule.waitUntil(15_000) { rule.onAllNodesWithTag(UiTags.PROJECT_NEW_SESSION).fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag(UiTags.PROJECT_NEW_SESSION).performClick()
        awaitPage(UiTags.CONVERSATION_BACK, 20_000)
        val projects = rule.runOnUiThread { projectStore() }
        org.junit.Assert.assertNotNull(projects.state.value.activeProjectId)
        rule.onNodeWithContentDescription(rule.activity.getString(R.string.chat_new_chat)).performClick()
        rule.waitUntil(20_000) { projects.state.value.activeProjectId == null }
        rule.waitForIdle()
        rule.runOnUiThread { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitUntil(10_000) { rule.onAllNodesWithTag(UiTags.PROJECT_PAGE).fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag(UiTags.PROJECT_NEW_SESSION).assertIsDisplayed()
        rule.waitForIdle()
        rule.onNodeWithTag(UiTags.sessionHome("code")).assertDoesNotExist()
    }

    // --- 1. settings push-nav + system back -------------------------------

    @Test
    fun settings_pushNavToAppearance_andSystemBackReturnsToRoot() {
        chooseSection("chat")
        chooseSection("settings")
        rule.waitForIdle()
        // The root page (the tab label reads 设置 too, so the root is told apart by its search field).
        rule.onNodeWithTag(UiTags.SETTINGS_SEARCH).assertIsDisplayed()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_knowledge)).assertDoesNotExist()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_memory)).assertDoesNotExist()

        // Appearance lives inside the native General settings group.
        rule.onNodeWithTag(UiTags.settingsGroup("general")).performScrollTo().performClick()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_appearance)).performScrollTo().performClick()
        rule.waitForIdle()
        // The Appearance page shows its 主题 section + theme radios.
        rule.onNodeWithText(rule.activity.getString(R.string.settings_section_theme)).assertIsDisplayed()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_section_accent_color)).assertIsDisplayed()

        // System back returns through the group and then the settings root.
        androidx.test.platform.app.InstrumentationRegistry
            .getInstrumentation().runOnMainSync { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
        rule.onNodeWithText(rule.activity.getString(com.lingxi.code.R.string.settings_group_general)).assertIsDisplayed()
        androidx.test.platform.app.InstrumentationRegistry
            .getInstrumentation().runOnMainSync { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
        rule.onNodeWithTag(UiTags.SETTINGS_SEARCH).assertIsDisplayed()
        // Back on a tab root with no jump origin leaves for the last session list.
        androidx.test.platform.app.InstrumentationRegistry
            .getInstrumentation().runOnMainSync { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
        rule.onNodeWithTag(UiTags.sessionHome("chat")).assertIsDisplayed()
    }

    // --- 2. theme + accent toggle -----------------------------------------

    @Test
    fun appearance_themeRadioAndAccentSwatchApply() {
        chooseSection("settings")
        rule.waitForIdle()
        rule.onNodeWithTag(UiTags.settingsGroup("general")).performScrollTo().performClick()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_appearance)).performScrollTo().performClick()
        rule.waitForIdle()

        // Toggle theme to 浅色 (light); the radio + live preview remain present.
        rule.onNodeWithText(rule.activity.getString(R.string.settings_appearance_light)).performScrollTo().performClick()
        rule.waitForIdle()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_appearance_light)).assertIsDisplayed()

        // Pick a non-default accent swatch (玫红); the grid stays rendered.
        rule.onNodeWithText(rule.activity.getString(R.string.settings_accent_rose)).performScrollTo().performClick()
        rule.waitForIdle()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_accent_rose)).assertIsDisplayed()

        // Flip back to 深色 (dark) — the toggle round-trips without crashing.
        rule.onNodeWithText(rule.activity.getString(R.string.settings_appearance_dark)).performScrollTo().performClick()
        rule.waitForIdle()
        rule.onNodeWithText(rule.activity.getString(R.string.settings_appearance_dark)).assertIsDisplayed()

        // The page is still the Appearance page after the toggles.
        rule.onAllNodesWithText(rule.activity.getString(R.string.settings_section_density))[0].performScrollTo().assertIsDisplayed()
    }
}

/**
 * App-flow tests target the conversation/drawer shell, not the first-run wizard.
 * Prepare DataStore before [MainActivity] launches, then restore the prior value
 * afterward. Notification permission remains granted on the debug test install:
 * revoking it while instrumentation is attached makes Android kill the target
 * process and abort the remaining test class.
 */
internal class SkipOnboardingRule : TestRule {
    override fun apply(base: Statement, description: Description): Statement =
        object : Statement() {
            override fun evaluate() {
                val instrumentation = androidx.test.platform.app.InstrumentationRegistry
                    .getInstrumentation()
                val context = instrumentation.targetContext
                val store = AppearanceStore(context)
                val original = runBlocking { store.prefs.first() }
                val wasDone = original.setupDone
                val notificationPermission = android.Manifest.permission.POST_NOTIFICATIONS
                val hadNotificationPermission =
                    android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.TIRAMISU ||
                        androidx.core.content.ContextCompat.checkSelfPermission(
                            context,
                            notificationPermission,
                        ) == android.content.pm.PackageManager.PERMISSION_GRANTED
                if (!wasDone) runBlocking { store.setSetupDone(true) }
                if (!hadNotificationPermission) {
                    instrumentation.uiAutomation.grantRuntimePermission(
                        context.packageName,
                        notificationPermission,
                    )
                }
                try {
                    base.evaluate()
                } finally {
                    runBlocking {
                        store.setSetupDone(original.setupDone)
                        store.setThemeMode(original.themeMode)
                        store.setAccent(original.accentId)
                    }
                }
            }
        }
}
