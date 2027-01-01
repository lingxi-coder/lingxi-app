package com.lingxi.code.conversation

import com.lingxi.code.model.SessionMode
import com.lingxi.code.settings.LinuxRuntimeMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID

class BotRemovalGuardTest {
    private val bot = UUID.randomUUID().toString()
    private val project = ConversationRecoverySpec(
        bot, "/project/$bot", SessionMode.Code, LinuxRuntimeMode.MobileLinux, workspaceKey = "project.$bot",
    )

    private fun blocked(id: String) = ConversationHeadlessRecovery.botRemovalBlocked(id, emptySet())

    @Test fun aPendingEngineBlocksOnlyItsOwnBotUntilConstructionIsAbandoned() {
        val recovery = ConversationHeadlessRecovery
        assertEquals(ConversationHeadlessRecovery.UiSourceClaim.Build,
            recovery.acquireForUi(project, DefaultConversationStrings))
        try {
            assertTrue(blocked(bot))
            assertFalse(blocked("other"))
        } finally {
            recovery.releaseUiReservation(project.ownerKey)
        }
        assertFalse(blocked(bot))
    }

    @Test fun serviceOnlyExecutorsAndBackgroundTasksProtectTheBotUntilReleased() {
        val pending = ConversationBackgroundSnapshot(
            UUID.randomUUID().toString(), 12, null, recoverySpec = project, executorActive = true,
        )
        val key = project.ownerKey
        try {
            ConversationServiceOwners.retain(key, pending)
            assertTrue(blocked(bot))
            assertFalse(blocked("other"))
            ConversationServiceOwners.update(key, pending.copy(turnId = null, executorActive = false, activeTaskIds = setOf("task")))
            assertTrue(blocked(bot))
        } finally {
            ConversationServiceOwners.release(key)
        }
        assertFalse(blocked(bot))
    }
}
