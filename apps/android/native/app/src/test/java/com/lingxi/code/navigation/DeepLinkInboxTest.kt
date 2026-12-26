package com.lingxi.code.navigation

import androidx.lifecycle.SavedStateHandle
import com.lingxi.code.conversation.ConversationLaunchRequest
import com.lingxi.code.model.SessionMode
import org.junit.Assert.*
import org.junit.Test

class DeepLinkInboxTest {
    @Test fun connectWithoutWorkspaceDoesNotRequireAnIdleEngine() {
        val inbox = DeepLinkInbox(SavedStateHandle())
        val ready = DeepLinkReadiness(true, true, false, true, false)
        val local = "lingxi://settings/im-channels"
        assertTrue(inbox.enqueue(local))
        assertEquals(local, inbox.next(ready))
        assertNull(inbox.next(ready.copy(blockingSurfaceOpen = true)))
        assertNull(inbox.next(ready.copy(foreground = false)))
        assertNull(inbox.next(ready.copy(onboardingComplete = false)))
        inbox.complete(local)
        assertTrue(inbox.enqueue("$local?workspace=work"))
        assertNull(inbox.next(ready))
    }

    @Test fun accountChangeDropsDeferredPromptsAndNotificationsIncludingAfterRestore() {
        val saved = SavedStateHandle()
        val inbox = DeepLinkInbox(saved)
        val raw = DeepLink.build("new", payload = mapOf("prompt" to "draft"))
        inbox.bindOwner("A")
        assertEquals(DeepLinkInbox.Delivery.ACCEPTED, inbox.deliver(raw))
        inbox.setConversation(ConversationLaunchRequest("session", 42L, sessionMode = SessionMode.Chat))
        val restored = DeepLinkInbox(saved)
        restored.bindOwner("B")
        assertEquals(DeepLinkInbox.Delivery.ACCEPTED, restored.deliver(raw, restoringActivity = true))
        assertTrue(restored.links.value.isEmpty())
        assertNull(restored.conversation.value)
        restored.bindOwner("A")
        assertTrue(restored.links.value.isEmpty())
        assertEquals(DeepLinkInbox.Delivery.ACCEPTED, restored.deliver(raw))
        restored.bindOwner(null)
        assertTrue(restored.links.value.isEmpty())
    }

    @Test fun pendingConversationSurvivesRecreationAndIsConsumedOnce() {
        val saved = SavedStateHandle()
        val first = DeepLinkInbox(saved)
        first.bindOwner("A")
        val request = ConversationLaunchRequest("session", 2L, "project", SessionMode.Code, "gen", "/fixture")
        first.setConversation(request)
        val restored = DeepLinkInbox(saved)
        restored.bindOwner("A")
        assertEquals(request, restored.conversation.value)
        restored.completeConversation(request.copy(sessionId = "older"))
        assertEquals(request, restored.conversation.value)
        restored.completeConversation(request)
        assertNull(DeepLinkInbox(saved).conversation.value)
    }

    @Test fun `a settings link stays queued while a Connect sheet is open`() {
        val inbox = DeepLinkInbox(SavedStateHandle())
        val link = "lingxi://settings/im-channels"
        assertTrue(inbox.enqueue(link))
        val ready = DeepLinkReadiness(true, true, true, false, false)
        assertNull(inbox.next(ready.copy(blockingSurfaceOpen = true)))
        assertEquals(link, inbox.next(ready))
    }

    @Test fun `Bot handoff opens without a model or local engine but retains foreground and editing gates`() {
        val inbox = DeepLinkInbox(SavedStateHandle())
        val raw = "lingxi://market/bot/travel-helper?versionId=release1"
        assertTrue(inbox.enqueue(raw))
        val independent = DeepLinkReadiness(true, true, false, true, false)
        assertEquals(raw, inbox.next(independent))
        assertNull(inbox.next(independent.copy(foreground = false)))
        assertNull(inbox.next(independent.copy(blockingSurfaceOpen = true)))
    }

    @Test fun `Friends links are independent of the workspace and the session but keep the foreground and editing gates`() {
        val code = "aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0-"
        val links = listOf("lingxi://friend/requests", "lingxi://friend/chat?uid=Hk3xQ9vR2mT7wL1pZ8cN4aB0cD2e", "lingxi://friend/add?code=$code")
        val independent = DeepLinkReadiness(foreground = true, onboardingComplete = true, sourceBound = false, engineBusy = true, blockingSurfaceOpen = false)
        for (raw in links) {
            val inbox = DeepLinkInbox(SavedStateHandle())
            assertTrue(raw, inbox.enqueue(raw))
            assertEquals("never queued behind a session: $raw", raw, inbox.next(independent))
            assertNull(inbox.next(independent.copy(foreground = false)))
            assertNull(inbox.next(independent.copy(onboardingComplete = false)))
            assertNull(inbox.next(independent.copy(blockingSurfaceOpen = true)))
        }
    }

    @Test fun `a Friends look-alike is not independent`() {
        val inbox = DeepLinkInbox(SavedStateHandle())
        val raw = "lingxi://session/friend?mode=chat"
        assertTrue(inbox.enqueue(raw))
        val bound = DeepLinkReadiness(foreground = true, onboardingComplete = true, sourceBound = false, engineBusy = false, blockingSurfaceOpen = false)
        assertNull("an ordinary link still waits for a bound source", inbox.next(bound))
    }

    @Test fun `rotation never redelivers consumed intent but a new process restore intent and explicit warm repeat are handled`() {
        val saved = SavedStateHandle()
        val first = DeepLinkInbox(saved)
        first.deliver("lingxi://project/one")
        first.complete("lingxi://project/one")
        val rotated = DeepLinkInbox(saved)
        rotated.deliver("lingxi://project/one", restoringActivity = true)
        assertTrue(rotated.links.value.isEmpty())
        rotated.deliver("lingxi://project/two", restoringActivity = true)
        assertEquals(listOf("lingxi://project/two"), rotated.links.value)
        rotated.complete("lingxi://project/two")
        rotated.deliver("lingxi://project/two")
        assertEquals(listOf("lingxi://project/two"), rotated.links.value)
    }
    @Test fun `background startup onboarding execution and editor blockers retain requests until foreground readiness`() {
        val saved = SavedStateHandle()
        val inbox = DeepLinkInbox(saved)
        inbox.enqueue("lingxi://new#payload=%7B%22prompt%22%3A%22draft%22%7D")
        val ready = DeepLinkReadiness(true, true, true, false, false)
        for (blocked in listOf(ready.copy(foreground = false), ready.copy(onboardingComplete = false), ready.copy(sourceBound = false), ready.copy(engineBusy = true), ready.copy(blockingSurfaceOpen = true))) {
            assertNull(inbox.next(blocked))
            assertEquals(1, inbox.links.value.size)
        }
        val recreated = DeepLinkInbox(saved)
        assertEquals(inbox.links.value.first(), recreated.next(ready))
        recreated.complete(recreated.next(ready)!!)
        assertNull(recreated.next(ready))
    }
    @Test fun `cold and warm links remain FIFO across recreation and consume only their own head`() {
        val saved = SavedStateHandle()
        val inbox = DeepLinkInbox(saved)
        assertTrue(inbox.enqueue("lingxi://session/first?mode=chat"))
        assertTrue(inbox.enqueue("lingxi://session/second?mode=code"))
        assertTrue(inbox.enqueue("lingxi://session/first?mode=chat"))
        val recreated = DeepLinkInbox(saved)
        recreated.complete("lingxi://session/second?mode=code")
        assertEquals(listOf("lingxi://session/first?mode=chat", "lingxi://session/second?mode=code"), recreated.links.value)
        recreated.complete("lingxi://session/first?mode=chat")
        assertEquals(listOf("lingxi://session/second?mode=code"), recreated.links.value)
    }
    @Test fun `bounded queue rejects overflow without losing the oldest request`() {
        val inbox = DeepLinkInbox(SavedStateHandle())
        repeat(DeepLinkInbox.CAPACITY) { assertTrue(inbox.enqueue("lingxi://project/p$it")) }
        assertEquals(DeepLinkInbox.Delivery.FULL, inbox.deliver("lingxi://project/overflow"))
        assertFalse(inbox.enqueue("lingxi://project/overflow"))
        assertFalse(inbox.enqueue("https://evil.test/open/new"))
        assertEquals("lingxi://project/p0", inbox.links.value.first())
    }
}
