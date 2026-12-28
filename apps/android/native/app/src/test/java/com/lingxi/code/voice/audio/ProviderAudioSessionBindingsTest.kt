package com.lingxi.code.voice.audio

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ProviderAudioSessionBindingsTest {
    private fun context(session: String = "session", profile: String = "openai") =
        JSONObject().put("sessionId", session).put("profileId", profile).put("accountScope", "unbound")

    @Test fun actualAccountBRetainsItsResourcesAcrossRepeatedUnboundSnapshots() {
        val routes = ProviderAudioSessionBindings<String>()
        val initial = context()
        val snapshot = routes.context("owner", initial)
        routes.record("owner", snapshot, "account.B", "{\"accountId\":\"B\"}")
        repeat(3) {
            val actual = routes.context("owner", context()).value
            assertEquals("account.B", actual.getString("profileId"))
            assertEquals("{\"accountId\":\"B\"}", actual.getString("accountScope"))
        }
        assertEquals("unbound", initial.getString("accountScope"))
    }

    @Test fun returningToUnboundAfterExplicitSwitchNeverReusesTheLastAccount() {
        for (automaticFirst in listOf(false, true)) {
            val routes = ProviderAudioSessionBindings<String>()
            val start = routes.context("owner", context())
            if (automaticFirst) routes.record("owner", start, "account.A", "a")
            fun select(id: String) = routes.context("owner", context(profile = "account.$id").put("accountScope", id.lowercase()))
            select("A")
            val second = select("B")
            val returned = routes.context("owner", context())
            assertEquals("openai", returned.value.getString("profileId"))
            assertEquals("unbound", returned.value.getString("accountScope"))
            routes.record("owner", start, "account.A", "a")
            routes.record("owner", second, "account.B", "b")
            assertEquals("unbound", routes.context("owner", context()).value.getString("accountScope"))
            routes.record("owner", returned, "account.C", "c")
            assertEquals("c", routes.context("owner", context()).value.getString("accountScope"))
        }
    }

    @Test fun anotherOwnerDoesNotInheritAccountB() {
        val routes = ProviderAudioSessionBindings<String>()
        val snapshot = routes.context("owner", context())
        routes.record("owner", snapshot, "account.B", "scope-B")
        assertEquals("unbound", routes.context("another", context()).value.getString("accountScope"))
    }

    @Test fun newSessionOrExplicitProfileRebindClearsOldScopeAndRejectsLateOldReply() {
        for (replacement in listOf(context(session = "new-session"), context(profile = "gemini"))) {
            val routes = ProviderAudioSessionBindings<String>()
            val snapshot = routes.context("owner", context())
            routes.record("owner", snapshot, "account.B", "scope-B")
            assertEquals("unbound", routes.context("owner", replacement).value.getString("accountScope"))
            routes.record("owner", snapshot, "account.B", "late-scope")
            assertEquals("unbound", routes.context("owner", replacement).value.getString("accountScope"))
        }
    }

    @Test fun clearingEngineBindingCannotReviveOldResources() {
        val routes = ProviderAudioSessionBindings<String>()
        val snapshot = routes.context("owner", context())
        routes.record("owner", snapshot, "account.B", "scope-B")
        routes.clear()
        routes.record("owner", snapshot, "account.B", "late-scope")
        assertEquals("unbound", routes.context("owner", context()).value.getString("accountScope"))
    }

    @Test fun retainedOwnerKeepsItsAccountWhenAnotherEngineBecomesVisible() {
        val routes = OwnerScopedProviderAudioBindings<Any>()
        val first = Any()
        val second = Any()
        val ownerA = AudioOwnerKey.session("session")
        val ownerB = AudioOwnerKey.session("other")
        routes.bind(ownerA, first)
        routes.bind(ownerB, second)
        val initial = context()
        val snapshot = routes.context(ownerA, first, initial)!!
        routes.record(ownerA, first, snapshot, "account.B", "scope-B")
        routes.attach(second)
        assertEquals("scope-B", routes.context(ownerA, first, context())?.value?.getString("accountScope"))
        assertEquals("unbound", routes.context(ownerB, second, context(session = "other"))?.value?.getString("accountScope"))
    }

    @Test fun replacingAnOwnerEngineRejectsLateAccountResults() {
        data class Engine(val name: String)
        val routes = OwnerScopedProviderAudioBindings<Engine>()
        val owner = AudioOwnerKey.session("session")
        val first = Engine("equal")
        val replacement = Engine("equal")
        routes.bind(owner, first)
        val snapshot = routes.context(owner, first, context())!!
        routes.record(owner, first, snapshot, "old", "old-scope")
        routes.bind(owner, replacement)
        routes.record(owner, first, snapshot, "late", "late-scope")
        assertNull(routes.context(owner, first, context()))
        assertEquals("unbound", routes.context(owner, replacement, context())?.value?.getString("accountScope"))
        routes.releaseIfBound(owner, first)
        assertSame(replacement, routes.engineFor(owner))
        routes.detach(replacement)
        assertNull(routes.engineFor(owner))
    }

    @Test fun lateReceiptsCannotRestoreOldCredentialsOrSupersedeAnInitialBinding() {
        val routes = OwnerScopedProviderAudioBindings<Any>()
        val engine = Any()
        val owner = AudioOwnerKey.session("session")
        routes.bind(owner, engine)
        fun snapshot(scope: String? = null) = routes.context(owner, engine, if (scope == null) context()
            else context(profile = "account.A").put("accountScope", scope))!!
        val initial = snapshot()
        snapshot()
        routes.record(owner, engine, initial, "account.A", "generation-1")
        assertEquals("generation-1", snapshot().value.getString("accountScope"))
        val old = snapshot("generation-1")
        snapshot("generation-2")
        routes.record(owner, engine, old, "account.A", "generation-1")
        routes.record(owner, engine, initial, "account.B", "late")
        assertEquals("generation-2", snapshot().value.getString("accountScope"))
        routes.release(owner)
        routes.bind(owner, engine)
        snapshot()
        routes.record(owner, engine, initial, "account.A", "generation-1")
        assertEquals("unbound", snapshot().value.getString("accountScope"))
    }
}
