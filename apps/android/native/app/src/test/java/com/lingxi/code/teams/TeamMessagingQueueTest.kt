package com.lingxi.code.teams

import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.friends.FriendsLogic
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GetTokenResult
import com.google.firebase.firestore.DocumentChange
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.EventListener
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.MetadataChanges
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.QueryDocumentSnapshot
import com.google.firebase.firestore.QuerySnapshot
import java.io.BufferedInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.mockito.Mockito.*

class TeamMessagingQueueTest {
    @Test fun finalChangeRetriesWithoutAnyFurtherDirectoryOrQueueActivity() = runBlocking {
        Harness().use { h ->
            h.start()
            h.busy["sync"] = 1
            withContext(h.dispatcher) { h.signalChange() }
            eventually { h.model.state.value.cache?.threads?.get(CHAT)?.messages?.singleOrNull()?.text == "Updated" }
            assertEquals(1, h.refused.count { it.optString("action") == "sync" })
            assertEquals(1, h.asked.count { it.optString("action") == "sync" })
            assertFalse(h.model.state.value.offline)
        }
    }

    @Test fun leavingAChatCancelsItsIncrementalReadRetry() = runBlocking {
        Harness(secondConversation = true).use { h ->
            h.start()
            h.busy["sync"] = 1
            withContext(h.dispatcher) { h.signalChange() }
            eventually { h.refused.any { it.optString("action") == "sync" } && h.model.state.value.offline }
            withContext(h.dispatcher) { h.model.select(OTHER_CHAT) }
            delay(1_200)
            assertEquals(OTHER_CHAT, h.model.state.value.selected)
            assertTrue(h.asked.none { it.optString("action") == "sync" })
            assertFalse(h.model.state.value.cache!!.threads.containsKey(CHAT))
        }
    }

    @Test fun changeGapRebuildsTheWindowFromTheServer() = runBlocking {
        Harness().use { h ->
            h.start()
            h.fail["sync"] = "CHANGE_GAP"
            withContext(h.dispatcher) { h.signalChange() }
            eventually { h.model.state.value.cache?.threads?.get(CHAT)?.messages?.singleOrNull()?.text == "Authoritative" }
            assertEquals(1, h.refused.count { it.optString("action") == "sync" })
        }
    }

    @Test fun freshProcessDrainsOrdinaryAndFriendJournalsWithoutOpeningEitherView() = runBlocking {
        Harness().use { h ->
            h.start()
            h.busy["mutate"] = 100
            withContext(h.dispatcher) { h.model.queue("create", "Recover after restart") }
            eventually { h.refused.isNotEmpty() && h.storage.load(MEMBER, TEAM, GENERATION).outbox.singleOrNull()?.has("leaseUntil") == false }
            withContext(h.dispatcher) { h.model.stop() }
            val original = h.storage.load(MEMBER, TEAM, GENERATION).outbox.single()
            val friendTeam = "f_restart"
            h.storage.update(MEMBER, friendTeam, GENERATION) { cache -> cache.copy(outbox = listOf(JSONObject(original.toString())
                .put("teamId", friendTeam).put("conversationId", FriendsLogic.CHAT_CONVERSATION_ID)
                .put("changeId", "friend_change").put("messageId", "friend_message"))) }
            h.storage.update("other_uid", TEAM, GENERATION) { it.copy(outbox = listOf(original)) }
            h.busy.clear()
            h.startColdDelivery()
            eventually {
                h.sent.size == 2 && h.storage.pendingScopes(MEMBER).isEmpty()
            }
            val destinations = h.sent.associate { it.getString("teamId") to it.getString("conversationId") }
            assertEquals(mapOf(TEAM to CHAT, friendTeam to FriendsLogic.CHAT_CONVERSATION_ID), destinations)
            assertEquals(1, h.storage.pendingScopes("other_uid").size)
        }
    }

    @Test fun olderOrdinaryNotificationLoadsItsVerifiedMessageWindow() = runBlocking {
        Harness().use { h ->
            h.knownLastSeq = 120
            h.start()
            h.installNotificationWindow()
            val target = withContext(h.dispatcher) { h.model.messageForNavigation(CHAT, "older_message") }
            assertEquals(30L, target?.seq)
            val thread = h.model.state.value.cache!!.threads.getValue(CHAT)
            assertEquals("older_message", thread.messages.single().id)
            assertTrue(thread.hasEarlier && thread.hasLater)
        }
    }

    @Test fun chatScheduleSummariesPageAndAnOlderReceiptFetchesFullDetailsDirectly() = runBlocking {
        Harness(bot = true).use { h ->
            h.start()
            val scope = TeamChatScheduleScope(CHAT, null)
            val first = h.model.listChatSchedules(scope)
            assertEquals(listOf(SCHEDULE), first.schedules.map { it.id })
            assertEquals("", first.schedules.single().details.prompt)
            val linked = h.model.readChatSchedule(scope, OLDER_SCHEDULE)
            assertEquals(OLDER_SCHEDULE, linked?.id)
            assertEquals("Full schedule prompt", linked?.details?.prompt)
            val second = h.model.listChatSchedules(scope, requireNotNull(first.nextCursor))
            assertEquals(listOf(OLDER_SCHEDULE), second.schedules.map { it.id })
            assertNull(second.nextCursor)
            assertNull(h.model.readChatSchedule(scope, "missing_schedule"))

            val payloads = h.asked.map { it.getJSONObject("payload") }
            assertEquals(listOf("conversationId", "summary"), payloads[0].keys().asSequence().sorted().toList())
            assertEquals(setOf("conversationId", "scheduleId"), payloads[1].keys().asSequence().toSet())
            assertEquals(true, payloads[2].getBoolean("summary"))
            assertEquals(first.nextCursor, payloads[2].getString("after"))
        }
    }

    @Test fun retryingAnUnknownScheduleChangeSendsTheSameCommandAndPatchesOnlyThatRow() = runBlocking {
        Harness(bot = true).use { h ->
            h.start()
            val scope = TeamChatScheduleScope(CHAT, null)
            val page = h.model.listChatSchedules(scope)
            val row = page.schedules.single()
            h.busy["changeChatSchedule"] = 1
            val failure = runCatching { h.model.changeChatSchedule(scope, row, TeamChatScheduleAction.Pause) }.exceptionOrNull()
            assertEquals("SERVICE_UNAVAILABLE", (failure as? TeamMessageFailure)?.code)
            val updated = h.model.changeChatSchedule(scope, row, TeamChatScheduleAction.Pause)
            val retried = h.asked.last()
            assertEquals(h.refused.single().getString("commandId"), retried.getString("commandId"))
            val patched = page.replace(updated)
            assertEquals("paused", patched.schedules.single().status)
            assertEquals(2L, patched.schedules.single().revision)
            assertEquals("", patched.schedules.single().details.prompt)
            assertEquals(page.nextCursor, patched.nextCursor)
            assertEquals(listOf("listChatSchedules", "changeChatSchedule"), h.asked.map { it.getString("action") })

            h.model.changeChatSchedule(scope, updated, TeamChatScheduleAction.Resume)
            assertNotEquals(retried.getString("commandId"), h.asked.last().getString("commandId"))
        }
    }

    @Test fun acceptedMessageStaysInItsConversationUntilFirestoreDeliversTheOwnRow() = runBlocking {
        Harness(secondConversation = true).use { h ->
            h.start()
            h.send("Keep my sent message")
            h.awaitDelivery()
            eventually { h.model.state.value.visibleOutbox(CHAT).singleOrNull()?.acknowledged == true }
            withContext(h.dispatcher) { h.model.select(OTHER_CHAT) }
            assertEquals(OTHER_CHAT, h.model.state.value.selected)
            assertTrue(h.model.state.value.visibleOutbox(OTHER_CHAT).isEmpty())
            withContext(h.dispatcher) { h.model.select(CHAT) }
            assertTrue(h.model.state.value.visibleOutbox(CHAT).single().acknowledged)
            val message = h.sent.single()
            h.publish(message, "other_user")
            eventually { h.model.state.value.cache?.threads?.get(CHAT)?.messages?.singleOrNull()?.authorUid == "other_user" }
            assertTrue(h.model.state.value.visibleOutbox(CHAT).single().acknowledged)
            h.publish(message, MEMBER)
            eventually { h.model.state.value.cache?.threads?.get(CHAT)?.messages?.singleOrNull()?.authorUid == MEMBER }
            assertTrue(h.model.state.value.visibleOutbox(CHAT).isEmpty())
            assertEquals(1, h.sent.size)
        }
    }

    @Test fun publicHumanSendUsesLiveConversationAndIsDurableBeforeOneHttpAck() = runBlocking {
        Harness().use { h ->
            h.start()
            assertTrue(h.storage.load(MEMBER, TEAM, GENERATION).conversations.isEmpty())
            assertEquals(CHAT, h.model.state.value.cache!!.conversations.single().id)
            h.send("Human-only message")
            h.awaitDelivery()
            val sent = h.sent.single()
            assertEquals("mutate", sent.getString("action"))
            assertEquals("create", sent.getString("operation"))
            assertEquals(CHAT, sent.getString("conversationId"))
            assertFalse(sent.has("targets"))
            assertTrue(h.durableBeforeAck.get())
            withContext(h.dispatcher) { h.model.refresh() }
            delay(100)
            assertEquals(1, h.sent.size)
        }
    }

    @Test fun publicBotSendPreservesValidatedLiveTargetsOutsideTheJournal() = runBlocking {
        Harness(bot = true).use { h ->
            h.start()
            assertTrue(h.storage.load(MEMBER, TEAM, GENERATION).conversations.isEmpty())
            h.send("Ask the shared assistant")
            h.awaitDelivery()
            val sent = h.sent.single()
            TeamExecutionContract.validate(sent)
            assertEquals("submit", sent.getString("action"))
            assertEquals(listOf(BOT), sent.getJSONObject("payload").getJSONArray("targets").strings())
            assertEquals(CHAT, sent.getJSONObject("payload").getString("conversationId"))
            assertEquals(java.time.ZoneId.systemDefault().id, sent.getJSONObject("payload").getString("timeZone"))
            assertEquals(GENERATION, sent.getLong("generation"))
            assertTrue(h.durableBeforeAck.get())
        }
    }

    @Test fun aFriendBotSubmitRetriesWithItsOriginalTimeZoneAndCommandId() = runBlocking {
        Harness(bot = true, teamId = "f_pair_test").use { h ->
            h.start()
            h.busy["submit"] = 1
            withContext(h.dispatcher) { h.model.queue("create", "Send me the summary every morning") }
            eventually { h.refused.isNotEmpty() && h.sent.isNotEmpty() }
            val first = h.refused.single()
            val retried = h.sent.single()
            assertEquals(first.getString("commandId"), retried.getString("commandId"))
            assertEquals(first.getJSONObject("payload").toString(), retried.getJSONObject("payload").toString())
            assertEquals(java.time.ZoneId.systemDefault().id, retried.getJSONObject("payload").getString("timeZone"))
        }
    }

    @Test fun aBotSubmitRetriesWithItsOriginalCommandIdWhenTheHostGainsScheduleSupport() = runBlocking {
        Harness(bot = true).use { h ->
            h.start()
            val code = "CHAT_SCHEDULE_HOST_UNSUPPORTED"
            h.fail["submit"] = code
            withContext(h.dispatcher) { h.model.queue("create", "Schedule my morning summary") }
            eventually { h.refused.isNotEmpty() && h.model.state.value.error == code }
            assertFalse(h.storage.load(MEMBER, TEAM, GENERATION).outbox.single().has("error"))
            h.fail.remove("submit")
            h.awaitDelivery()
            assertEquals(h.refused.first().getString("commandId"), h.sent.single().getString("commandId"))
        }
    }

    @Test fun channelScopedDenialDoesNotStopAnotherConversationFromSending() = runBlocking {
        Harness(secondConversation = true).use { h ->
            h.conversationKind = "channel"
            h.start()
            h.fail["mutate:$CHAT"] = "CONVERSATION_REQUIRED"
            withContext(h.dispatcher) { h.model.queue("create", "This conversation is gone") }
            eventually {
                h.storage.load(MEMBER, TEAM, GENERATION).outbox.singleOrNull()?.optString("error") == "CONVERSATION_REQUIRED"
            }
            assertFalse(h.model.state.value.revoked)
            withContext(h.dispatcher) {
                h.model.select(OTHER_CHAT)
                h.model.queue("create", "This conversation is still available")
            }
            eventually {
                h.sent.any { it.optString("conversationId") == OTHER_CHAT } &&
                    h.storage.load(MEMBER, TEAM, GENERATION).outbox.size == 1
            }
            assertEquals("CONVERSATION_REQUIRED", h.storage.load(MEMBER, TEAM, GENERATION).outbox.single().getString("error"))
        }
    }

    @Test fun newChannelIntentsPersistModeAndAdmissionForPlainMessagesBotRequestsAndEdits() = runBlocking {
        Harness(bot = true).use { h ->
            h.conversationKind = "channel"
            h.start()
            withContext(h.dispatcher) { h.model.queue("create", "Plain channel message") }
            h.awaitDelivery()
            assertEquals("chat", h.sent.single().getString("channelMode"))
            assertEquals(7L, h.sent.single().getLong("channelGeneration"))
            assertFalse(h.sent.single().has("timeZone"))
            withContext(h.dispatcher) { h.model.queue("create", "Channel Bot request", targets = listOf(BOT)) }
            eventually { h.sent.size == 2 }
            val submit = h.sent.last()
            TeamExecutionContract.validate(submit)
            assertEquals("chat", submit.getJSONObject("payload").getString("channelMode"))
            assertEquals(7L, submit.getJSONObject("payload").getLong("channelGeneration"))
            assertEquals(java.time.ZoneId.systemDefault().id, submit.getJSONObject("payload").getString("timeZone"))
            assertTrue(h.durableBeforeAck.get())
            withContext(h.dispatcher) { h.model.queue("edit", "Revise channel message", messageId = "message_0001") }
            eventually { h.sent.size == 3 }
            assertEquals(7L, h.sent.last().getLong("channelGeneration"))
            assertFalse(h.sent.last().has("channelMode"))
        }
    }

    @Test fun teamAndFriendDeliveriesRetryAfterTheirViewsDetach() = runBlocking {
        for (teamId in listOf(TEAM, "f_pair_test")) {
            Harness(teamId = teamId).use { h ->
                h.start()
                h.busy["mutate"] = 1
                withContext(h.dispatcher) { h.model.queue("create", "Send when connectivity returns") }
                eventually { h.refused.isNotEmpty() }
                val retired = AtomicBoolean(false)
                withContext(h.dispatcher) { h.model.detachView { retired.set(true) } }
                eventually { retired.get() }
                val destination = if (teamId == TEAM) CHAT else FriendsLogic.CHAT_CONVERSATION_ID
                assertEquals(destination, h.sent.single().getString("conversationId"))
                assertTrue(h.model.state.value.cache?.conversations.orEmpty().isEmpty())
                assertTrue(h.storage.load(MEMBER, teamId, GENERATION).outbox.isEmpty())
            }
        }
    }

    @Test fun channelAttachmentRejectionRetainsItsDraftSourceAndBotRejectionIsTerminal() = runBlocking {
        Harness(bot = true, secondConversation = true).use { h ->
            h.conversationKind = "channel"
            h.start()
            val bytes = "Local draft document".toByteArray()
            h.model.upload(CHAT, UPLOAD, "notes.txt", "text/plain", bytes, 7L) { }
            assertEquals(7L, h.uploads.getValue(UPLOAD).getLong("channelGeneration"))
            h.fail["submit"] = "BOT_MAINTAINER_CHANGED"
            val file = TeamDraftFile(UPLOAD, "notes.txt", "text/plain", bytes.size, TeamDraftFile.State.Ready,
                bytes.size, channelGeneration = 7L,
                source = TeamRetryFiles(java.io.File(h.directory, "stage")).save("$MEMBER:$TEAM:$GENERATION:$CHAT", UPLOAD, bytes))
            withContext(h.dispatcher) {
                h.model.queue("create", "Draft text", targets = listOf(BOT), files = listOf(file), conversationId = CHAT)
            }
            eventually { h.storage.load(MEMBER, TEAM, GENERATION).outbox.singleOrNull()?.optString("error") == "BOT_MAINTAINER_CHANGED" }
            val refused = h.storage.load(MEMBER, TEAM, GENERATION).outbox.single()
            assertEquals("Draft text", recoverChannelDraft(refused)?.text)
            assertArrayEquals(bytes, h.model.recoverChannelFiles(CHAT, refused).single().bytes)
            withContext(h.dispatcher) {
                h.model.select(OTHER_CHAT)
                h.model.queue("create", "A different channel keeps moving")
            }
            eventually { h.sent.any { it.optString("conversationId") == OTHER_CHAT } }
            assertEquals(1, h.refused.count { it.optString("action") == "submit" })
        }
    }

    @Test fun viewerRecoversAfterHttpLossWithoutQueuedWritesOrListenerChanges() = runBlocking {
        Harness(bot = true).use { h ->
            h.start()
            h.busy["listTasks"] = 1
            withContext(h.dispatcher) { h.model.refreshTasks() }
            eventually { h.refused.any { it.optString("action") == "listTasks" } }
            h.waiting = true
            eventually { h.model.state.value.tasks.isNotEmpty() && !h.model.state.value.offline }
            assertTrue(h.sent.isEmpty())
        }
    }

    @Test fun aMissingTaskCannotSubmitAnAnswerThroughAnyTransport() = runBlocking {
        Harness(bot = true).use { h ->
            h.conversationKind = "channel"
            h.start()
            withContext(h.dispatcher) { h.model.queue("create", "Private", replyTo = QUESTION, answer = answer().copy(channelGeneration = 7L)) }
            eventually { !h.model.state.value.submitting }
            assertTrue(h.sent.isEmpty())
            assertTrue(h.storage.load(MEMBER, TEAM, GENERATION).outbox.isEmpty())
            assertEquals("WAIT_CLOSED", h.model.state.value.error)
            h.waiting = true
            withContext(h.dispatcher) { h.model.refresh() }
            eventually { h.model.state.value.tasks.isNotEmpty() }
            withContext(h.dispatcher) {
                assertEquals("WAIT_CLOSED", h.model.state.value.error)
                h.model.select(OTHER_CHAT)
                assertNotEquals("WAIT_CLOSED", h.model.state.value.error)
            }
        }
    }

    @Test fun channelAnswersUseTheOriginalAdmissionAndCannotSurviveARejoinAsANewMessage() = runBlocking {
        Harness(bot = true, waiting = true).use { h ->
            h.conversationKind = "channel"
            h.start()
            withContext(h.dispatcher) { h.model.queue("create", "Private", replyTo = QUESTION, answer = answer().copy(channelGeneration = 5L)) }
            eventually { !h.model.state.value.submitting }
            assertTrue(h.sent.isEmpty())
            assertTrue(h.storage.load(MEMBER, TEAM, GENERATION).outbox.isEmpty())
            withContext(h.dispatcher) { h.model.queue("create", "Private", replyTo = QUESTION, answer = answer().copy(channelGeneration = 7L)) }
            h.awaitDelivery()
            val sent = h.sent.single()
            assertEquals("answerWait", sent.getString("action"))
            assertEquals(7L, sent.getJSONObject("payload").getLong("channelGeneration"))
        }
    }

    @Test fun anAnswerToABotQuestionIsSentAsAnswerWaitAndAsksNoBot() = runBlocking {
        Harness(bot = true, waiting = true).use { h ->
            h.start()
            withContext(h.dispatcher) { h.model.queue("create", "Blue", replyTo = QUESTION, answer = answer()) }
            h.awaitDelivery()
            val sent = h.sent.single()
            TeamExecutionContract.validate(sent)
            assertEquals("answerWait", sent.getString("action"))
            assertEquals(GENERATION, sent.getLong("generation"))
            val payload = sent.getJSONObject("payload")
            assertEquals(setOf("conversationId", "waitId", "messageId", "changeId", "text"), payload.keys().asSequence().toSet())
            assertEquals(CHAT, payload.getString("conversationId")); assertEquals(WAIT, payload.getString("waitId")); assertEquals("Blue", payload.getString("text"))
            assertEquals(sent.getString("commandId"), payload.getString("changeId"))
            assertTrue(h.durableBeforeAck.get())
        }
    }

    @Test fun aClosedWaitKeepsTheAnswerAsAFailedDraftAndIsNotRetried() = runBlocking {
        Harness(bot = true, waiting = true).use { h ->
            h.start()
            h.fail["answerWait"] = "WAIT_CLOSED"
            withContext(h.dispatcher) { h.model.queue("create", "Blue", replyTo = QUESTION, answer = answer()) }
            eventually { h.storage.load(MEMBER, TEAM, GENERATION).outbox.singleOrNull()?.optString("error") == "WAIT_CLOSED" }
            val refused = h.refused.size
            withContext(h.dispatcher) { h.model.refresh() }
            delay(150)
            assertEquals(refused, h.refused.size)
            assertFalse(h.model.state.value.revoked)
        }
    }

    @Test fun cancellingATaskAsksOnceAndShowsTheTasksNewState() = runBlocking {
        Harness(bot = true).use { h ->
            h.start()
            withContext(h.dispatcher) { h.model.cancelTask(TASK) }
            eventually { h.model.state.value.tasks.singleOrNull()?.state == "cancelled" }
            assertEquals(listOf("cancelTask", "getTask"), h.asked.map { it.getString("action") })
            for (command in h.asked) { TeamExecutionContract.validate(command); assertEquals(TASK, command.getJSONObject("payload").getString("taskId")) }
            assertEquals("", h.model.state.value.error)
            // A task that ended before the request arrived is only refreshed.
            h.asked.clear(); h.fail["cancelTask"] = "TASK_FINISHED"
            withContext(h.dispatcher) { h.model.cancelTask(TASK) }
            eventually { h.asked.any { it.getString("action") == "getTask" } }
            assertEquals("", h.model.state.value.error)
        }
    }

    @Test fun accountChangeWhileTokenIsPendingCannotDeliverTheQueuedCommand() = runBlocking {
        Harness().use { h ->
            h.start()
            val pending = TaskCompletionSource<GetTokenResult>()
            doReturn(pending.task).`when`(h.user).getIdToken(false)
            h.send("Must stay in its original account")
            eventually { h.storage.load(MEMBER, TEAM, GENERATION).outbox.isNotEmpty() }
            val bytes = "account-specific-retry".toByteArray()
            val source = TeamRetryFiles(java.io.File(h.directory, "stage"))
                .save("$MEMBER:$TEAM:$GENERATION:$CHAT", UPLOAD, bytes)
            val file = TeamDraftFile(UPLOAD, "notes.txt", "text/plain", bytes.size, TeamDraftFile.State.Ready, source = source)
            val queued = JSONObject("""{"action":"submit","payload":{"attachments":["$UPLOAD"]}}""")
            h.storage.update(MEMBER, TEAM, GENERATION, CHAT, listOf(file)) {
                it.copy(outbox = it.outbox + queued)
            }
            val reopened = TeamCommandStorage(h.directory)
            assertArrayEquals(bytes, reopened.loadDraftFile(MEMBER, TEAM, GENERATION, UPLOAD, bytes.size))
            withContext(h.dispatcher) {
                val other = mock(FirebaseUser::class.java)
                doReturn("other_member").`when`(other).uid
                doReturn(other).`when`(h.auth).currentUser
                h.authListener.onAuthStateChanged(h.auth)
            }
            pending.setResult(h.token)
            eventually { h.model.state.value.revoked }
            eventually {
                reopened.load(MEMBER, TEAM, GENERATION).outbox.isEmpty() &&
                    !java.io.File(h.directory, "draft-files").walkTopDown().any { it.isFile }
            }
            assertTrue(h.sent.isEmpty())
            assertTrue(h.storage.load("other_member", TEAM, GENERATION).outbox.isEmpty())
            assertTrue(h.storage.load(MEMBER, TEAM, GENERATION + 1).outbox.isEmpty())
        }
    }

    /**
     * docs/FRIENDS-CLIENTS.md D25: a friend's chat is a messaging model pinned to the pair team, and its Bots page and Bot DMs run on the same
     * model. A Bot command the server refuses because the membership or the conversation is gone (listing the Bots, creating or sending in a Bot
     * DM, pausing) revokes the whole model, which is what ends the chat; any other failure leaves it alone.
     */
    @Test fun aBotCommandRefusedBecauseTheChatEndedRevokesTheWholeMessaging() = runBlocking {
        for (code in listOf("MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "CONVERSATION_REQUIRED")) {
            for (command in listOf("pauseSharedBot", "createConversation", "submit", "listSharedBots")) {
                Harness(bot = true, teamId = "f_pair_test").use { h ->
                    h.start()
                    assertFalse("$command $code: not revoked before", h.model.state.value.revoked)
                    h.fail[command] = code
                    withContext(h.dispatcher) {
                        when (command) {
                            "createConversation" -> h.model.create("bot_dm", "Helper", emptyList(), "newconv_01", listOf(BOT)) { }
                            "submit" -> h.model.queue("create", "Ask the shared assistant")
                            else -> h.model.pause(ownBotCard())
                        }
                    }
                    eventually { h.model.state.value.revoked }
                    assertEquals("$command $code", "MEMBERSHIP_REQUIRED", h.model.state.value.error)
                }
            }
        }
    }

    @Test fun aBotCommandThatFailsForAnotherReasonLeavesTheChatAlone() = runBlocking {
        for (code in listOf("SERVICE_UNAVAILABLE", "BOT_USE_REQUIRED", "RATE_LIMITED")) {
            Harness(bot = true).use { h ->
                h.start()
                h.fail["pauseSharedBot"] = code
                withContext(h.dispatcher) { h.model.pause(ownBotCard()) }
                eventually { h.model.state.value.error == code }
                delay(200)
                assertFalse(code, h.model.state.value.revoked)
            }
        }
    }

    @Test fun anOrdinaryTeamBotCreationDenialDoesNotStopExistingConversations() = runBlocking {
        Harness(bot = true, secondConversation = true).use { h ->
            h.start()
            h.fail["createConversation"] = "CONVERSATION_REQUIRED"
            withContext(h.dispatcher) { h.model.create("bot_dm", "Helper", emptyList(), "newconv_01", listOf(BOT)) { } }
            eventually { h.model.state.value.cache?.creation?.optString("error") == "CONVERSATION_REQUIRED" }
            assertFalse(h.model.state.value.revoked)
            withContext(h.dispatcher) {
                h.model.select(OTHER_CHAT)
                h.model.queue("create", "The existing conversation still works")
            }
            eventually { h.sent.any { it.optJSONObject("payload")?.optString("conversationId") == OTHER_CHAT } }
            assertEquals(1, h.refused.count { it.optString("action") == "createConversation" })
        }
    }

    @Test fun terminalChannelAndAttachmentErrorsDoNotBlockLaterMessages() = runBlocking {
        val codes = listOf("CHANNEL_POSTING_DENIED", "CHANNEL_POST_REQUIRED", "CHANNEL_MODE_CHANGED", "ATTACHMENT_TYPE")
        for (code in codes) Harness().use { h ->
            h.start()
            h.fail["submit"] = code
            val clip = TeamDraftFile(UPLOAD, "clip.mp4", "video/mp4", 100, TeamDraftFile.State.Ready, 100)
            withContext(h.dispatcher) { h.model.queue("create", "Video", files = listOf(clip), conversationId = CHAT) }
            eventually { h.model.state.value.cache?.outbox?.singleOrNull()?.optString("error") == code }
            h.fail.remove("submit")
            withContext(h.dispatcher) { h.model.queue("create", "Next", conversationId = CHAT) }
            eventually { h.sent.size == 1 && h.model.state.value.cache?.outbox?.size == 1 }
            assertEquals(code, h.model.state.value.cache?.outbox?.single()?.optString("error"))
            assertEquals(1, h.refused.count { it.getString("action") == "submit" })
        }
    }

    @Test fun aFileIsUploadedInPartsCheckedSentWithItsMessageAndReadBackWhole() = runBlocking {
        Harness().use { h ->
            h.start()
            val bytes = ByteArray(6500) { (it % 251).toByte() }
            val progress = CopyOnWriteArrayList<Int>()
            h.model.uploadRetryMs = 5
            // One batch and the check are refused once by a busy service, then retried with the same command IDs.
            h.busy["putUploadParts"] = 1; h.busy["finalizeUpload"] = 1
            h.model.upload(CHAT, UPLOAD, "notes.txt", "text/plain", bytes) { progress += it }
            assertEquals(listOf(3000, 6000, 6500), progress.toList())
            assertEquals(listOf("createUpload", "putUploadParts", "putUploadParts", "putUploadParts", "finalizeUpload"), h.asked.map { it.getString("action") })
            assertEquals(listOf("${UPLOAD}_c", "${UPLOAD}_p0", "${UPLOAD}_p3", "${UPLOAD}_p6", "${UPLOAD}_f"), h.asked.map { it.getString("commandId") })
            assertEquals(listOf("${UPLOAD}_p0", "${UPLOAD}_f"), h.refused.map { it.getString("commandId") })
            assertEquals(listOf(3, 3, 1), h.asked.filter { it.getString("action") == "putUploadParts" }.map { it.getJSONObject("payload").getJSONArray("data").length() })
            val created = h.asked.first().getJSONObject("payload")
            assertEquals(TeamAttachments.sha256Hex(bytes), created.getString("sha256")); assertEquals(bytes.size, created.getInt("byteLength")); assertEquals(CHAT, created.getString("conversationId"))

            // The message: files alone, no Bot asked. It is a submit with no text and no targets, and its file names stay on the device.
            val file = TeamDraftFile(UPLOAD, "notes.txt", "text/plain", bytes.size, TeamDraftFile.State.Ready, bytes.size)
            withContext(h.dispatcher) { h.model.queue("create", "   ", files = listOf(file), conversationId = CHAT) }
            eventually { !h.model.state.value.submitting }
            h.awaitDelivery()
            val sent = h.sent.single()
            TeamExecutionContract.validate(sent)
            assertEquals("submit", sent.getString("action"))
            assertFalse(sent.has("attachmentNames"))
            val payload = sent.getJSONObject("payload")
            assertEquals("", payload.getString("text")); assertEquals(0, payload.getJSONArray("targets").length()); assertEquals(listOf(UPLOAD), payload.getJSONArray("attachments").strings())

            // Read back: every part is asked of the service, and the whole is checked against what the message says.
            val carried = TeamMessageAttachment(UPLOAD, "notes.txt", "text/plain", bytes.size, TeamAttachments.sha256Hex(bytes))
            assertArrayEquals(bytes, h.model.download(carried))
            assertEquals(listOf(0, 5), h.asked.filter { it.getString("action") == "readAttachmentParts" }.map { it.getJSONObject("payload").getInt("index") })
            assertEquals("ATTACHMENT_DAMAGED", runCatching { h.model.download(carried.copy(sha256 = "0".repeat(64))) }.exceptionOrNull().let { (it as TeamMessageFailure).code })
            h.model.revokeAttachment(UPLOAD)
            assertEquals(UPLOAD, h.asked.last { it.getString("action") == "revokeAttachment" }.getJSONObject("payload").getString("attachmentId"))
        }
    }

    @Test fun anUploadResumesBySkippingCompleteBatches() = runBlocking {
        Harness().use { h ->
            h.start()
            val bytes = ByteArray(6500) { (it % 251).toByte() }
            val progress = mutableListOf<Int>()
            for (index in 0..3) {
                val offset = index * h.partBytes
                h.parts["$UPLOAD/$index"] = java.util.Base64.getEncoder().encodeToString(bytes.copyOfRange(offset, offset + h.partBytes))
            }
            h.model.upload(CHAT, UPLOAD, "notes.txt", "text/plain", bytes) { progress += it }
            assertEquals(listOf(4000, 6000, 6500), progress)
            assertEquals(listOf("${UPLOAD}_c", "${UPLOAD}_p3", "${UPLOAD}_p6", "${UPLOAD}_f"), h.asked.map { it.getString("commandId") })
        }
    }

    @Test fun aRefusedFileStopsAtOnceAndFilesAreNeverQueuedForAnotherConversationOrUnchecked() = runBlocking {
        Harness().use { h ->
            h.start()
            h.model.uploadRetryMs = 5
            // The service's refusal is final: it is not asked again and nothing more of the file is sent.
            h.fail["createUpload"] = "UPLOAD_QUOTA_EXCEEDED"
            assertEquals("UPLOAD_QUOTA_EXCEEDED", (runCatching { h.model.upload(CHAT, UPLOAD, "a.txt", "text/plain", ByteArray(10)) { } }.exceptionOrNull() as TeamMessageFailure).code)
            assertEquals(1, h.refused.size); assertTrue(h.asked.isEmpty())
            // A file that arrives changed is refused by the check.
            h.fail.clear()
            h.partBytes = 4
            val upload = (runCatching { h.model.upload(CHAT, UPLOAD, "a.txt", "text/plain", ByteArray(10)) { h.parts["$UPLOAD/0"] = "AAAA" } }.exceptionOrNull() as TeamMessageFailure)
            assertEquals("UPLOAD_DIGEST_MISMATCH", upload.code)

            val ready = TeamDraftFile(UPLOAD, "a.txt", "text/plain", 10, TeamDraftFile.State.Ready, 10)
            suspend fun queued(files: List<TeamDraftFile>, conversation: String?, operation: String = "create", answer: TeamAnswerIntent? = null): Boolean {
                withContext(h.dispatcher) { h.model.queue(operation, "hello", messageId = if (operation == "edit") "message_0001" else null, answer = answer, files = files, conversationId = conversation) }
                eventually { !h.model.state.value.submitting }
                delay(50)
                return h.storage.load(MEMBER, TEAM, GENERATION).outbox.isNotEmpty() || h.sent.isNotEmpty()
            }
            assertFalse(queued(listOf(ready), "chat_other1"))
            assertFalse(queued(listOf(ready), null))
            assertFalse(queued(listOf(ready.copy(state = TeamDraftFile.State.Uploading)), CHAT))
            assertFalse(queued(List(6) { ready.copy(uploadId = "upload_000$it") }, CHAT))
            assertFalse(queued(listOf(ready), CHAT, operation = "edit"))
            assertFalse(queued(listOf(ready), CHAT, answer = answer()))
            assertTrue(h.sent.isEmpty())
            // Leaving the team ends an upload: nothing more is sent for it.
            withContext(h.dispatcher) { h.model.stop() }
            assertEquals("INVALID_SESSION", (runCatching { h.model.upload(CHAT, UPLOAD, "a.txt", "text/plain", ByteArray(10)) { } }.exceptionOrNull() as TeamMessageFailure).code)
        }
    }

    @Test fun expiredUnavailableProjectionNeverJournalsNewSubmitWhileRefreshIsPendingOrFails() = runBlocking {
        for (status in listOf("maintenance", "quota_exhausted")) Harness(bot = true).use { h ->
            h.botProjection = botCard().put("availability", status).put("statusExpiresAt", System.currentTimeMillis() + 1_000)
            h.start()
            h.listBotsDelayMs = 400
            h.fail["listSharedBots"] = "SERVICE_UNAVAILABLE"
            eventually { h.model.state.value.bots.singleOrNull()?.admissionBlockedPendingRefresh == true }
            suspend fun rejectedWithoutJournal() {
                var accepted = false
                withContext(h.dispatcher) { h.model.queue("create", "Keep this draft") { accepted = true } }
                eventually { !h.model.state.value.submitting }
                assertEquals("BOT_STATUS_UNVERIFIED", h.model.state.value.error)
                assertFalse(accepted)
                assertTrue(h.storage.load(MEMBER, TEAM, GENERATION).outbox.isEmpty())
                assertTrue(h.sent.isEmpty())
                val projection = h.model.state.value.bots.single()
                assertTrue(projection.permitted)
                assertEquals("unverified", projection.availability)
            }
            rejectedWithoutJournal() // The slow reread has not resolved yet.
            eventually { h.model.state.value.botsFailed }
            rejectedWithoutJournal() // A failed reread must not lift the local block.
            h.fail.clear(); h.listBotsDelayMs = 0
            h.botProjection = botCard().put("ready", true).put("availability", "ready").put("statusExpiresAt", System.currentTimeMillis() + 90_000)
            withContext(h.dispatcher) { h.model.reconnect() }
            eventually { h.model.state.value.bots.singleOrNull()?.availability == "ready" }
            assertFalse(h.model.state.value.bots.single().admissionBlockedPendingRefresh)
            h.send("A fresh available snapshot permits this request")
            h.awaitDelivery()
            assertEquals("submit", h.sent.single().getString("action"))
        }
    }

    @Test fun retainedUnknownAdmissionBlockStillAllowsWaitRepliesEditsCancellationAndHumanOnlyMessages() = runBlocking {
        Harness(bot = true, waiting = true).use { h ->
            h.botProjection = botCard().put("availability", "quota_exhausted").put("statusExpiresAt", System.currentTimeMillis() - 1)
            h.start()
            assertTrue(h.model.state.value.bots.single().admissionBlockedPendingRefresh)
            withContext(h.dispatcher) { h.model.queue("create", "Blue", replyTo = QUESTION, answer = answer()) }
            h.awaitDelivery()
            assertEquals("answerWait", h.sent.single().getString("action"))
            withContext(h.dispatcher) { h.model.queue("edit", "Revised message", messageId = "message_0001") }
            eventually { h.sent.size == 2 && h.storage.load(MEMBER, TEAM, GENERATION).outbox.isEmpty() }
            assertEquals("mutate", h.sent.last().getString("action"))
            assertEquals("edit", h.sent.last().getString("operation"))
            withContext(h.dispatcher) { h.model.cancelTask(TASK) }
            eventually { h.asked.any { it.getString("action") == "cancelTask" } }
        }
        Harness(bot = true).use { h ->
            h.conversationKind = "group"
            h.botProjection = botCard().put("availability", "maintenance").put("statusExpiresAt", System.currentTimeMillis() - 1)
            h.start()
            assertTrue(h.model.state.value.bots.single().admissionBlockedPendingRefresh)
            h.send("Human-only group message")
            h.awaitDelivery()
            assertEquals("mutate", h.sent.single().getString("action"))
            assertFalse(h.sent.single().has("targets"))
        }
    }

    private class Harness(private val bot: Boolean = false, private val secondConversation: Boolean = false,
                          private val teamId: String = TEAM, @Volatile var waiting: Boolean = false) : AutoCloseable {
        private val friendChat = !bot && teamId.startsWith("f_")
        private val primaryId = if (friendChat) FriendsLogic.CHAT_CONVERSATION_ID else CHAT
        val directory = Files.createTempDirectory("team-public-queue-").toFile()
        val storage = TeamCommandStorage(directory)
        val dispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
        private val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val auth = mock(FirebaseAuth::class.java)
        val user = mock(FirebaseUser::class.java)
        val token = mock(GetTokenResult::class.java)
        private val db = mock(FirebaseFirestore::class.java, RETURNS_DEEP_STUBS)
        lateinit var authListener: FirebaseAuth.AuthStateListener
        private lateinit var memberListener: EventListener<DocumentSnapshot>
        private lateinit var directoryListener: EventListener<QuerySnapshot>
        lateinit var signalChange: () -> Unit
        var conversationKind: String? = null
        var knownLastSeq = 0L
        @Volatile var botProjection: JSONObject? = null
        @Volatile var listBotsDelayMs: Long = 0
        val sent = CopyOnWriteArrayList<JSONObject>()
        /** The task commands the model sent, in order, and every request the server refused. */
        val asked = CopyOnWriteArrayList<JSONObject>()
        val refused = CopyOnWriteArrayList<JSONObject>()
        val durableBeforeAck = AtomicBoolean(false)
        /** An action the server refuses with this error code, set by a test after the model has started. */
        val fail = java.util.concurrent.ConcurrentHashMap<String, String>()
        /** The upload service in small: what `createUpload` announced, the parts that arrived, and what was checked or given up. */
        val uploads = java.util.concurrent.ConcurrentHashMap<String, JSONObject>()
        val parts = java.util.concurrent.ConcurrentHashMap<String, String>()
        var partBytes = 1000
        /** How many more requests of an action the server answers with HTTP 503 before it serves them. */
        val busy = java.util.concurrent.ConcurrentHashMap<String, Int>()
        private val server = ServerSocket(0, 0, InetAddress.getByName("127.0.0.1"))
        private val httpThreads = Executors.newSingleThreadExecutor()
        val model: TeamMessagingModel

        init {
            doReturn(MEMBER).`when`(user).uid
            doReturn(user).`when`(auth).currentUser
            doReturn("synthetic-test-token").`when`(token).token
            doReturn(Tasks.forResult(token)).`when`(user).getIdToken(false)
            doAnswer { authListener = it.getArgument(0); null }.`when`(auth).addAuthStateListener(anyAuthListener())
            val root = db.collection("teams").document(teamId)
            val registration = mock(ListenerRegistration::class.java)
            val memberDocument = root.collection("members").document(MEMBER)
            val conversations = root.collection("conversations").whereArrayContains("memberUids", MEMBER).limit(50)
            val messages = root.collection("conversations").document(primaryId).collection("messages")
                .orderBy("seq", Query.Direction.DESCENDING).limit(50)
            doAnswer { memberListener = it.getArgument(1); registration }.`when`(memberDocument)
                .addSnapshotListener(anyMetadata(), anyListener())
            doAnswer { directoryListener = it.getArgument(1); registration }.`when`(conversations)
                .addSnapshotListener(anyMetadata(), anyListener())
            val emptyHistory = mock(QuerySnapshot::class.java, RETURNS_DEEP_STUBS)
            doReturn(emptyList<DocumentSnapshot>()).`when`(emptyHistory).documents
            doReturn(Tasks.forResult(emptyHistory)).`when`(messages).get()
            val updated = mock(DocumentSnapshot::class.java)
            doReturn("message_01").`when`(updated).id
            doReturn(mapOf("seq" to 1L, "author" to mapOf("kind" to "user", "uid" to MEMBER), "kind" to "text",
                "text" to "Authoritative", "changeSeq" to 1L, "changeId" to "change_01")).`when`(updated).data
            val authoritative = mock(QuerySnapshot::class.java, RETURNS_DEEP_STUBS)
            doReturn(listOf(updated)).`when`(authoritative).documents
            doReturn(Tasks.forResult(authoritative)).`when`(messages).get(com.google.firebase.firestore.Source.SERVER)
            if (secondConversation) {
                val otherHistory = root.collection("conversations").document(OTHER_CHAT).collection("messages")
                    .orderBy("seq", Query.Direction.DESCENDING).limit(50)
                doReturn(Tasks.forResult(emptyHistory)).`when`(otherHistory).get()
            }
            httpThreads.submit { while (!server.isClosed) try { server.accept().use { socket ->
                socket.soTimeout = 5000
                val stream = BufferedInputStream(socket.getInputStream())
                fun line(): String = buildString { while (true) { val c = stream.read(); if (c == -1 || c == 10) break; if (c != 13) append(c.toChar()) } }
                check(line().startsWith("POST /v1/teams/messages "))
                var length = 0
                while (true) {
                    val header = line(); if (header.isEmpty()) break
                    if (header.startsWith("Content-Length:", ignoreCase = true)) length = header.substringAfter(':').trim().toInt()
                }
                val input = JSONObject(String(stream.readNBytes(length), Charsets.UTF_8))
                if (input.getString("action") == "listSharedBots" && listBotsDelayMs > 0) Thread.sleep(listBotsDelayMs)
                val waits = busy[input.getString("action")] ?: 0
                if (waits > 0) busy[input.getString("action")] = waits - 1
                val action = input.getString("action")
                val refusal = if (waits > 0) "SERVICE_UNAVAILABLE" else
                    fail["$action:${input.optString("conversationId")}"] ?: fail[action]
                if (refusal != null) refused += input
                val result = if (refusal != null) JSONObject().put("error", JSONObject().put("code", refusal)) else when (input.getString("action")) {
                    "listSharedBots" -> JSONObject().put("bots", JSONArray().also { if (bot) it.put(botProjection ?: botCard()) })
                    "listTasks" -> JSONObject().put("tasks", JSONArray().apply {
                        if (waiting) put(JSONObject("""{"taskId":"$TASK","conversationId":"$primaryId","sharedBotId":"$BOT","requester":{"uid":"$MEMBER","generation":$GENERATION},
                            "state":"waiting","createdAt":1,"deadline":9000000000000,"wait":{"waitId":"$WAIT","messageId":"$QUESTION","kind":"human_input",
                            "recipient":{"uid":"$MEMBER","generation":$GENERATION},"expiresAt":9000000000000}}"""))
                    }).put("next", JSONObject.NULL)
                    "sync" -> {
                        asked += input
                        JSONObject("""{"changes":[{"seq":1}],"messages":[{"id":"message_01","seq":1,"kind":"text","text":"Updated","changeSeq":1,
                            "changeId":"change_01","author":{"kind":"user","uid":"$MEMBER"}}]}""")
                    }
                    "listChatSchedules" -> {
                        asked += input
                        val p = input.getJSONObject("payload")
                        val id = p.optString("scheduleId")
                        val rows = JSONArray()
                        when {
                            id == OLDER_SCHEDULE -> rows.put(scheduleRow(id))
                            id.isNotEmpty() -> Unit
                            p.has("after") -> rows.put(scheduleRow(OLDER_SCHEDULE).put("prompt", ""))
                            else -> rows.put(scheduleRow(SCHEDULE).put("prompt", ""))
                        }
                        JSONObject().put("schedules", rows).put("nextCursor",
                            if (id.isEmpty() && !p.has("after")) "120:$SCHEDULE" else JSONObject.NULL)
                    }
                    "changeChatSchedule" -> {
                        asked += input
                        val p = input.getJSONObject("payload")
                        JSONObject().put("schedule", scheduleRow(p.getString("scheduleId"))
                            .put("status", if (p.getString("action") == "pause") "paused" else "active")
                            .put("revision", p.getLong("expectedRevision") + 1))
                    }
                    "cancelTask" -> { asked += input; JSONObject().put("taskId", TASK).put("state", "cancelled") }
                    "getTask" -> { asked += input; JSONObject("""{"taskId":"$TASK","conversationId":"$primaryId","sharedBotId":"$BOT","requester":{"uid":"$MEMBER","generation":$GENERATION},"state":"cancelled","createdAt":1,"deadline":2,"replyId":null,"artifactId":null}""") }
                    "mutate", "submit", "answerWait" -> {
                        val change = input.optJSONObject("payload")?.getString("changeId") ?: input.getString("changeId")
                        durableBeforeAck.set(storage.load(MEMBER, teamId, GENERATION).outbox.any {
                            (it.optJSONObject("payload")?.getString("changeId") ?: it.getString("changeId")) == change
                        })
                        sent += input
                        JSONObject().put("ok", true)
                    }
                    "pauseSharedBot", "createConversation" -> JSONObject().put("ok", true)
                    "createUpload" -> {
                        asked += input
                        val p = input.getJSONObject("payload")
                        val id = p.getString("uploadId")
                        uploads[id] = p
                        val count = (p.getInt("byteLength") + partBytes - 1) / partBytes
                        val received = (0 until count).filter { parts.containsKey("$id/$it") }
                        JSONObject().put("uploadId", id).put("state", "uploading").put("parts", count).put("partBytes", partBytes)
                            .apply { if (received.isNotEmpty()) put("received", JSONArray(received)) }
                    }
                    "putUploadParts" -> {
                        asked += input
                        val p = input.getJSONObject("payload")
                        val id = p.getString("uploadId")
                        val index = p.getInt("index")
                        val data = p.getJSONArray("data")
                        for (part in 0 until data.length()) parts["$id/${index + part}"] = data.getString(part)
                        JSONObject().put("index", index)
                    }
                    "finalizeUpload" -> { asked += input; val id = input.getJSONObject("payload").getString("uploadId"); val upload = uploads.getValue(id)
                        val count = (upload.getInt("byteLength") + partBytes - 1) / partBytes
                        val whole = (0 until count).map { java.util.Base64.getDecoder().decode(parts["$id/$it"] ?: "") }.fold(ByteArray(0)) { all, part -> all + part }
                        val good = whole.size == upload.getInt("byteLength") && TeamAttachments.sha256Hex(whole) == upload.getString("sha256")
                        JSONObject().put("uploadId", id).put("state", if (good) "verified" else "failed").put("parts", count).put("partBytes", partBytes).also { if (!good) it.put("code", "UPLOAD_DIGEST_MISMATCH") } }
                    "readAttachmentParts" -> {
                        asked += input
                        val p = input.getJSONObject("payload")
                        val id = p.getString("attachmentId")
                        val index = p.getInt("index")
                        val count = (uploads.getValue(id).getInt("byteLength") + partBytes - 1) / partBytes
                        val data = JSONArray((index until minOf(index + TeamAttachments.DOWNLOAD_BATCH_PARTS, count)).map { parts.getValue("$id/$it") })
                        JSONObject().put("attachmentId", id).put("index", index).put("parts", count).put("data", data)
                    }
                    "cancelUpload" -> { asked += input; JSONObject().put("uploadId", input.getJSONObject("payload").getString("uploadId")).put("state", "cancelled") }
                    "revokeAttachment" -> { asked += input; JSONObject().put("attachmentId", input.getJSONObject("payload").getString("attachmentId")).put("state", "revoked") }
                    else -> error("Unexpected public queue request")
                }
                val bytes = result.toString().toByteArray()
                socket.getOutputStream().use { output ->
                    val status = when {
                        waits > 0 -> "503 Service Unavailable"
                        refusal == "CHAT_SCHEDULE_HOST_UNSUPPORTED" -> "409 Conflict"
                        refusal != null -> "403 Forbidden"
                        else -> "200 OK"
                    }
                    output.write("HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                    output.write(bytes); output.flush()
                }
            } } catch (error: SocketException) { if (!server.isClosed) throw error } }
            model = TeamMessagingModel(scope, directory, "http://127.0.0.1:${server.localPort}", auth, db)
        }

        private fun scheduleRow(id: String) = JSONObject("""{"id":"$id","sharedBotId":"$BOT","conversationId":"$primaryId",
            "title":"Schedule","prompt":"Full schedule prompt","cron":"0 9 * * *","timeZone":"UTC","status":"active",
            "revision":1,"canManage":true,"canDisable":true}""")

        suspend fun start() {
            withContext(dispatcher) {
                model.start(MEMBER, TeamSummary(teamId, "Queue regression", 2, "member", GENERATION))
                val member = mock(DocumentSnapshot::class.java, RETURNS_DEEP_STUBS)
                doReturn(GENERATION).`when`(member).getLong("generation")
                memberListener.onEvent(member, null)
                val ids = if (secondConversation) listOf(primaryId, OTHER_CHAT) else listOf(primaryId)
                val rows = ids.map { id ->
                    mock(QueryDocumentSnapshot::class.java, RETURNS_DEEP_STUBS).also { row ->
                        doReturn(id).`when`(row).id
                        val kind = conversationKind ?: when {
                            bot -> "bot_dm"
                            friendChat -> "dm"
                            else -> "group"
                        }
                        doReturn(mapOf("kind" to kind, "title" to "Queue regression",
                            "participants" to if (bot) listOf("user:$MEMBER", "shared_bot:$BOT") else listOf("user:$MEMBER", "user:owner_test"),
                            "lastSeq" to knownLastSeq, "lastChangeSeq" to 0L, "lastMessage" to null,
                            "channelMemberGenerations" to mapOf("user:$MEMBER" to 7L))).`when`(row).data
                    }
                }
                val changes = rows.mapIndexed { index, row ->
                    mock(DocumentChange::class.java).also { added ->
                        doReturn(DocumentChange.Type.ADDED).`when`(added).type
                        doReturn(-1).`when`(added).oldIndex
                        doReturn(index).`when`(added).newIndex
                        doReturn(row).`when`(added).document
                    }
                }
                val snapshot = mock(QuerySnapshot::class.java, RETURNS_DEEP_STUBS)
                doReturn(rows).`when`(snapshot).documents
                doReturn(changes).`when`(snapshot).documentChanges
                directoryListener.onEvent(snapshot, null)
                signalChange = {
                    val first = rows.first()
                    val updated = first.data + mapOf("lastSeq" to 1L, "lastChangeSeq" to 1L)
                    doReturn(updated).`when`(first).data
                    directoryListener.onEvent(snapshot, null)
                }
                assertEquals("Live directory error: ${model.state.value.error}", ids, model.state.value.cache?.conversations?.map { it.id })
                model.select(primaryId)
            }
            eventually { model.state.value.botsLoaded && !model.state.value.loadingHistory && (!waiting || model.state.value.tasks.isNotEmpty()) }
        }

        suspend fun send(text: String) {
            withContext(dispatcher) { model.queue("create", text) }
            eventually { !model.state.value.submitting }
            withContext(dispatcher) { assertEquals("Public queue must use the live directory", "", model.state.value.error) }
        }
        suspend fun startColdDelivery() = withContext(dispatcher) {
            val worker = TeamMessagingDelivery(scope, directory, auth, db, mock(com.lingxi.code.inbox.InboxController::class.java), "http://127.0.0.1:${server.localPort}")
            worker.wake()
            worker.wake()
        }

        fun installNotificationWindow() {
            val collection = db.collection("teams").document(teamId).collection("conversations").document(primaryId).collection("messages")
            val old = mock(DocumentSnapshot::class.java)
            doReturn(true).`when`(old).exists()
            doReturn("older_message").`when`(old).id
            doReturn(mapOf("seq" to 30L, "author" to mapOf("kind" to "user", "uid" to MEMBER), "kind" to "text",
                "text" to "Earlier notification", "changeSeq" to 30L, "changeId" to "older_change")).`when`(old).data
            val query = collection.orderBy("seq").startAt(6L).limit(50)
            val page = mock(QuerySnapshot::class.java)
            doReturn(listOf(old)).`when`(page).documents
            val document = collection.document("older_message")
            doReturn(Tasks.forResult(old)).`when`(document).get(com.google.firebase.firestore.Source.SERVER)
            doReturn(Tasks.forResult(page)).`when`(query).get(com.google.firebase.firestore.Source.SERVER)
        }
        suspend fun awaitDelivery() = eventually {
            sent.isNotEmpty() && storage.load(MEMBER, teamId, GENERATION).outbox.isEmpty()
        }
        suspend fun publish(command: JSONObject, authorUid: String) = withContext(dispatcher) {
            val root = db.collection("teams").document(teamId)
            val messages = root.collection("conversations").document(primaryId).collection("messages")
                .orderBy("seq", Query.Direction.DESCENDING).limit(50)
            val row = mock(DocumentSnapshot::class.java)
            doReturn(command.getString("messageId")).`when`(row).id
            doReturn(mapOf("seq" to 1L, "author" to mapOf("kind" to "user", "uid" to authorUid), "kind" to "text",
                "text" to command.getString("text"), "changeSeq" to 1L, "changeId" to command.getString("changeId"))).`when`(row).data
            val history = mock(QuerySnapshot::class.java, RETURNS_DEEP_STUBS)
            doReturn(listOf(row)).`when`(history).documents
            doReturn(Tasks.forResult(history)).`when`(messages).get()
            model.select(primaryId)
        }
        override fun close() {
            runBlocking(dispatcher) { model.stop() }
            scope.cancel(); dispatcher.close(); server.close(); httpThreads.shutdownNow()
            directory.deleteRecursively()
        }
    }

    companion object {
        private const val MEMBER = "member_test"
        private const val TEAM = "team_test01"
        private const val CHAT = "chat_test01"
        private const val OTHER_CHAT = "chat_test02"
        private const val BOT = "sharedbot_01"
        private const val SCHEDULE = "schedule_001"
        private const val OLDER_SCHEDULE = "schedule_000"
        private const val GENERATION = 7L
        private const val TASK = "task_test01"
        private const val UPLOAD = "upload_test01"
        private const val QUESTION = "question_0001"
        private fun answer() = TeamAnswerIntent(QUESTION, TASK, BOT, WAIT, null, ComposerDraft())
        private const val WAIT = "wait_0123456789abcdef0123456789abcdef01234567"
        private suspend fun eventually(test: () -> Boolean) = withTimeout(5000) { while (!test()) delay(10) }
        private fun anyMetadata() = eq(MetadataChanges.INCLUDE) ?: MetadataChanges.INCLUDE
        private fun <T> anyListener(): EventListener<T> = any<EventListener<T>>() ?: EventListener { _, _ -> }
        private fun anyAuthListener(): FirebaseAuth.AuthStateListener = any<FirebaseAuth.AuthStateListener>() ?: FirebaseAuth.AuthStateListener { }
        /** The Bot the model's own member maintains in this generation, which is the only kind it may pause. */
        private fun ownBotCard() = TeamBotCard.parse(JSONObject(botCard().toString()).put("maintainer", JSONObject().put("uid", MEMBER).put("generation", GENERATION)))
        private fun botCard() = JSONObject("""{"sharedBotId":"sharedbot_01","name":"Helper","description":"","maintainer":{"uid":"owner_test","generation":1},"revision":1,"state":"published","permitted":true,"ready":false,"onlineUntil":0,"usePolicy":{"mode":"all"},"quotas":{"team":100,"member":10,"bot":50}}""")
    }
}
