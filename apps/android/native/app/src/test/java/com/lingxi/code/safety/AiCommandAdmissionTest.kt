package com.lingxi.code.safety

import com.lingxi.code.bindings.client.AskUserQuestionAnswersDto
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.conversation.requiresAiSharing
import org.junit.Assert.*
import org.junit.Test

class AiCommandAdmissionTest {
    @Test fun continuationsRecheckSharingButCancellationStaysAvailable() {
        assertTrue(requiresAiSharing(ClientCommand.AnswerAskUserQuestion(2uL, AskUserQuestionAnswersDto(emptyList()))))
        assertTrue(requiresAiSharing(ClientCommand.ResumeTurn(2uL)))
        assertTrue(requiresAiSharing(ClientCommand.ForceCompact))
        assertTrue(requiresAiSharing(ClientCommand.PrepareSessionHandoff("id", com.lingxi.code.bindings.client.SessionModeDto.CODE)))
        assertTrue(requiresAiSharing(ClientCommand.RetrySessionHandoff("id")))
        assertFalse(requiresAiSharing(ClientCommand.CancelSessionHandoff("id")))
        assertFalse(requiresAiSharing(ClientCommand.CancelAskUserQuestion(2uL)))
        assertFalse(requiresAiSharing(ClientCommand.DenyPermission(2uL)))
        assertFalse(requiresAiSharing(ClientCommand.Cancel(2uL)))
    }

    @Test fun productionReportAdmissionRejectsDebugStageAndGuestsOnOtherOrigins() {
        val trusted = "https://lingxios.net"
        val pkg = "com.lingxi.code"
        val project = "lingxi-5e4b2"
        assertTrue(mayReport(false, pkg, project, trusted))
        assertTrue(mayReport(false, "$pkg.direct", project, trusted))
        assertFalse(mayReport(true, pkg, project, trusted))
        assertFalse(mayReport(false, "$pkg.debug", project, trusted))
        assertFalse(mayReport(false, "$pkg.datasetqa.release", project, trusted))
        assertFalse(mayReport(false, pkg, "stage", trusted))
        assertFalse(mayReport(false, pkg, null, trusted))
        assertFalse(mayReport(false, pkg, project, "$trusted.example"))
    }

    @Test fun staleQueuedGrantsDoNotReplayAfterARegrant() {
        assertFalse(validQueuedGrant(null, null))
        assertFalse(validQueuedGrant("old", null))
        assertFalse(validQueuedGrant("old", "replacement"))
        assertTrue(validQueuedGrant("valid", "valid"))
        for (code in listOf("CONTENT_BLOCKED", "AI_CONSENT_REQUIRED")) {
            assertTrue(com.lingxi.code.teams.permanentSafetyFailure(code))
            assertTrue(com.lingxi.code.teams.TeamAttachments.isFinal(code))
        }
        assertFalse(com.lingxi.code.teams.permanentSafetyFailure("SERVICE_UNAVAILABLE"))
    }

    @Test fun destinationChangesNeedIndependentGrants() {
        val local = SharingScope("uid", "route", "")
        val remote = local.copy(target = SharingTarget.remote("host", "chat", "model"))
        val bot = local.copy(target = SharingTarget.bot("team", "chat", listOf("a")))
        assertNotEquals(local.aiKey, remote.aiKey)
        assertNotEquals(remote.aiKey, bot.aiKey)
        assertNotEquals(remote.aiKey, remote.copy(target = SharingTarget.remote("host", "chat", "next")).aiKey)
        assertNotEquals(bot.aiKey, bot.copy(target = SharingTarget.bot("team", "chat", listOf("b"))).aiKey)
        assertNotEquals(local.aiKey, local.copy(target = SharingTarget.System).aiKey)
    }
}
