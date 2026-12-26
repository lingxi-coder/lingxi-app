package com.lingxi.code.navigation

import androidx.lifecycle.SavedStateHandle
import org.junit.Assert.*
import org.junit.Test

class DeepLinkInboxTest {
    @Test fun `disabled routes never consume queue capacity or report overflow`() {
        val inbox = DeepLinkInbox(SavedStateHandle())
        val disabled = listOf("lingxi://apps/app-1", "lingxi://market/app-1", "lingxi://extensions/plugin/local-app-builder")
        for (raw in disabled) {
            val expected = if (com.lingxi.code.distribution.localApps) DeepLinkInbox.Delivery.ACCEPTED else DeepLinkInbox.Delivery.UNAVAILABLE
            assertEquals(raw, expected, inbox.deliver(raw))
            inbox.complete(raw)
        }
        assertTrue(inbox.links.value.isEmpty())
        assertEquals(DeepLinkInbox.Delivery.INVALID, inbox.deliver("https://evil.test/open/new"))
        assertEquals(DeepLinkInbox.Delivery.ACCEPTED, inbox.deliver("lingxi://settings/general"))
        assertEquals(listOf("lingxi://settings/general"), inbox.links.value)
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
        if (!com.lingxi.code.distribution.localApps) {
            assertEquals(DeepLinkInbox.Delivery.UNAVAILABLE, inbox.deliver("lingxi://apps/app-1"))
        }
        assertFalse(inbox.enqueue("lingxi://project/overflow"))
        assertFalse(inbox.enqueue("https://evil.test/open/new"))
        assertEquals("lingxi://project/p0", inbox.links.value.first())
    }
}
