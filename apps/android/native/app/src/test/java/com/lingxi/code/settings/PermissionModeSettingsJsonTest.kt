package com.lingxi.code.settings

import org.junit.Assert.assertEquals
import org.junit.Test

class PermissionModeSettingsJsonTest {
    @Test fun readsOnlyTheEngineAcknowledgement() {
        for (mode in PermissionModeOptions.values) {
            assertEquals(mode, PermissionModeSettingsJson.load("""{"mode":"$mode"}"""))
        }
    }

    @Test fun ignoresAnUnrecognizedOrMissingDeviceSelection() {
        for (invalid in listOf(null, "broken", """{"mode":"unknown"}""",
                """{"permissions":{"defaultMode":"bypassPermissions"}}""")) {
            assertEquals("auto", PermissionModeSettingsJson.load(invalid))
        }
    }
}
