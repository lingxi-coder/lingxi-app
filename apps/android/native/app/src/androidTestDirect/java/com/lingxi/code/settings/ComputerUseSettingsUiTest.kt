package com.lingxi.code.settings

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import com.lingxi.code.R
import com.lingxi.code.computeruse.ComputerUseApp
import com.lingxi.code.computeruse.ComputerUseConfiguration
import com.lingxi.code.computeruse.ComputerUseGrant
import com.lingxi.code.computeruse.ComputerUseTier
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class ComputerUseSettingsUiTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private fun label(id: Int) = rule.activity.getString(id)
    private val note = ComputerUseGrant("org.sample.notes", "Notes", ComputerUseTier.Read)

    @Test fun pickerSearchesPackagesAndHidesExistingSelections() {
        var selected: String? = null
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                ComputerUseAppPicker(
                    apps = listOf(
                        ComputerUseApp(note.packageName, note.label),
                        ComputerUseApp("org.sample.calendar", "Events"),
                        ComputerUseApp("org.sample.clock", "Clock"),
                    ),
                    selectedPackages = setOf(note.packageName),
                    onSelect = { selected = it.packageName },
                    onDismiss = {},
                )
            }
        }
        rule.onNodeWithText(note.label).assertDoesNotExist()
        rule.onNodeWithText(label(R.string.settings_cu_search_apps)).performTextInput("CaLeNdAr")
        rule.onNodeWithText("Clock").assertDoesNotExist()
        rule.onNodeWithText("Events").performClick()
        rule.runOnIdle { assertEquals("org.sample.calendar", selected) }
    }

    @Test fun levelsAndRemovalAreOnlyEditableBeforeStarting() {
        val active = mutableStateOf(false)
        val tier = mutableStateOf<ComputerUseTier?>(ComputerUseTier.Read)
        var changes = 0
        rule.setContent {
            LingXiTheme(darkTheme = true) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    ComputerUseAppPermissions(
                        grants = listOfNotNull(tier.value?.let { note.copy(tier = it) }),
                        active = active.value,
                        onAdd = {},
                        onChange = { name, value ->
                            assertEquals(note.packageName, name)
                            changes++
                            tier.value = value
                        },
                    )
                }
            }
        }
        rule.onNodeWithText(label(R.string.settings_linux_read_only)).assertIsSelected().performScrollTo().performClick()
        rule.runOnIdle { assertEquals(0, changes) }
        rule.onNodeWithText(label(R.string.computer_use_tier_click)).performScrollTo().performClick()
        rule.onNodeWithText(label(R.string.computer_use_tier_click)).assertIsSelected()
        rule.runOnIdle {
            assertEquals(1, changes)
            active.value = true
        }
        rule.onNodeWithText(label(R.string.settings_cu_live_grants)).assertIsDisplayed()
        rule.onNodeWithText(label(R.string.settings_cu_tier_full)).assertDoesNotExist()
        rule.onNodeWithText(label(R.string.settings_parity_remove)).assertDoesNotExist()
        rule.onNodeWithText(label(R.string.settings_cu_add_app)).assertDoesNotExist()
        rule.runOnIdle { active.value = false }
        rule.onNodeWithText(label(R.string.settings_parity_remove)).performScrollTo().performClick()
        rule.onNodeWithText(note.label).assertDoesNotExist()
    }

    @Test fun auditClearWaitsForCompletionAndAllowsRetryAfterFailure() {
        val firstAttempt = CompletableDeferred<Boolean>()
        var attempts = 0
        val open = mutableStateOf(true)
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                if (open.value) {
                    ComputerUseClearAuditDialog(
                        onClear = { if (++attempts == 1) firstAttempt.await() else true },
                        onDismiss = { open.value = false },
                    )
                }
            }
        }
        rule.onNodeWithText(label(R.string.common_delete)).performClick()
        rule.onNodeWithText(label(R.string.remote_loading)).assertIsNotEnabled()
        rule.onNodeWithText(label(R.string.common_cancel)).assertIsNotEnabled()
        rule.runOnIdle { firstAttempt.complete(false) }
        rule.onNodeWithText(label(R.string.settings_cu_clear_audit_failed)).assertIsDisplayed()
        rule.onNodeWithText(label(R.string.common_retry)).performClick()
        rule.onNodeWithText(label(R.string.settings_cu_clear_audit)).assertDoesNotExist()
        rule.runOnIdle { assertEquals(2, attempts) }
    }

    @Test fun pickerIconCacheBoundsBitmapBytesWithoutRecyclingVisibleIcons() {
        var decodes = 0
        fun decode(): Bitmap {
            decodes++
            return Bitmap.createBitmap(32, 32, Bitmap.Config.ARGB_8888)
        }
        val first = decode()
        val cache = ComputerUseIconCache(maxBytes = first.allocationByteCount * 2)
        cache.load("a") { first }
        cache.load("b", ::decode)
        assertSame(first, cache.load("a", ::decode))
        cache.load("c", ::decode)
        assertSame(first, cache.load("a", ::decode))
        assertEquals(3, decodes)
        cache.load("b", ::decode)
        assertEquals(4, decodes)
        cache.load("d", ::decode)
        assertFalse(cache.snapshot().containsKey("a"))
        assertFalse(first.isRecycled)
    }

    @Test fun sessionReviewShowsActualPermissionsAndCanBeCancelledWithoutStarting() {
        var started = false
        var cancelled = false
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                ComputerUseSessionReview(
                    request = ComputerUseSessionRequest(
                        grants = listOf(note),
                        configuration = ComputerUseConfiguration(
                            appSelections = mapOf(note.packageName to note.tier),
                            listenEnabled = true,
                            maxListenSeconds = 30,
                            speakEnabled = false,
                        ),
                        microphoneGranted = true,
                    ),
                    onDismiss = { cancelled = true },
                    onStart = { started = true },
                )
            }
        }
        rule.onNodeWithText(note.packageName).assertIsDisplayed()
        rule.onNodeWithText("Notes · " + label(R.string.settings_linux_read_only)).assertIsDisplayed()
        val duration = rule.activity.getString(R.string.settings_cu_seconds_fmt, 30)
        rule.onNodeWithText(label(R.string.settings_cu_allow_listen) + " · " + label(R.string.plugins_enabled))
            .performScrollTo().assertIsDisplayed()
        rule.onNodeWithText(label(R.string.settings_cu_max_listen) + " · " + duration)
            .performScrollTo().assertIsDisplayed()
        rule.onNodeWithText(label(R.string.settings_cu_allow_speak) + " · " + label(R.string.settings_badge_disabled))
            .performScrollTo().assertIsDisplayed()
        rule.onNodeWithText(label(R.string.settings_cu_background_exec_sub)).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText(label(R.string.common_cancel)).performClick()
        rule.runOnIdle {
            assertTrue(cancelled)
            assertFalse(started)
        }
    }
}
