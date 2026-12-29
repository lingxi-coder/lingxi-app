package com.lingxi.code.voice.audio

import org.json.JSONObject

/** The generation stays in process. Only [value] goes into provider requests. */
internal class ProviderAudioSessionSnapshot(val value: JSONObject, val generation: Any)

/** Retains actual resource ownership when a host context still reports an unbound logical profile. */
internal class ProviderAudioSessionBindings<Owner> {
    private data class Binding(val sessionId: String, val sourceProfile: String, val profileId: String, val accountScope: String)
    private val bindings = mutableMapOf<Owner, Binding>()

    @Synchronized fun clear() = bindings.clear()

    @Synchronized fun removeWhere(predicate: (Owner) -> Boolean) {
        bindings.keys.removeAll(predicate)
    }

    @Synchronized fun context(owner: Owner, context: JSONObject): ProviderAudioSessionSnapshot {
        val session = context.getString("sessionId")
        val profile = context.getString("profileId")
        val scope = context.optString("accountScope").ifBlank { "unbound" }
        val previous = bindings[owner]?.takeIf { it.sessionId == session }
        val next = when {
            // A first host claim (like record()) and a credential refresh keep the
            // unbound alias. A switch between bound profiles does not.
            scope != "unbound" -> Binding(session,
                previous?.takeIf { it.accountScope == "unbound" || it.profileId == profile }?.sourceProfile ?: profile, profile, scope)
            previous != null && (profile == previous.sourceProfile || profile == previous.profileId) -> previous
            else -> Binding(session, profile, profile, scope)
        }
        // Identical observations share an identity. A -> B -> A and release/rebind must not.
        val current = previous?.takeIf { it == next } ?: next.also { bindings[owner] = it }
        val value = JSONObject(context.toString()).put("profileId", current.profileId).put("accountScope", current.accountScope)
        return ProviderAudioSessionSnapshot(value, current)
    }

    @Synchronized fun record(owner: Owner, snapshot: ProviderAudioSessionSnapshot, profileId: String?, accountScope: String?) {
        if (profileId.isNullOrBlank() || accountScope.isNullOrBlank() || accountScope == "unbound") return
        val current = bindings[owner] ?: return
        if (snapshot.generation !== current || snapshot.value.optString("accountScope") != current.accountScope) return
        if (current.accountScope != "unbound" && current.accountScope != accountScope) return
        if (current.profileId != profileId || current.accountScope != accountScope) {
            bindings[owner] = current.copy(profileId = profileId, accountScope = accountScope)
        }
    }
}

/** Keep account routing attached to the precise session owner and engine. */
internal class OwnerScopedProviderAudioBindings<Engine : Any> {
    private class Route<Engine : Any>(val owner: AudioOwnerKey, val engine: Engine) {
        override fun equals(other: Any?): Boolean = other is Route<*> && owner == other.owner && engine === other.engine
        override fun hashCode(): Int = 31 * owner.hashCode() + System.identityHashCode(engine)
    }

    private val engines = AudioOwnerBindingRegistry<Engine>()
    private val accounts = ProviderAudioSessionBindings<Route<Engine>>()

    @Synchronized fun attach(engine: Engine) = engines.attach(engine)
    @Synchronized fun clear() = engines.clear()
    @Synchronized fun currentEngine(): Engine? = engines.current()
    @Synchronized fun reserve(owner: AudioOwnerKey) = engines.reserve(owner)
    @Synchronized fun bind(owner: AudioOwnerKey, engine: Engine) {
        if (engines.engineFor(owner) !== engine) accounts.removeWhere { it.owner == owner }
        engines.bind(owner, engine)
    }
    @Synchronized fun release(owner: AudioOwnerKey) {
        engines.release(owner)
        accounts.removeWhere { it.owner == owner }
    }
    @Synchronized fun releaseIfBound(owner: AudioOwnerKey, engine: Engine) {
        if (engines.isBound(owner, engine)) {
            engines.releaseIfBound(owner, engine)
            accounts.removeWhere { it.owner == owner && it.engine === engine }
        }
    }
    @Synchronized fun detach(engine: Engine) {
        engines.detach(engine)
        accounts.removeWhere { it.engine === engine }
    }
    @Synchronized fun isReserved(owner: AudioOwnerKey): Boolean = engines.isReserved(owner)
    @Synchronized fun engineFor(owner: AudioOwnerKey): Engine? = engines.engineFor(owner)
    @Synchronized fun context(owner: AudioOwnerKey, engine: Engine, value: JSONObject): ProviderAudioSessionSnapshot? =
        if (engines.engineFor(owner) !== engine) null else accounts.context(Route(owner, engine), value)
    @Synchronized fun record(owner: AudioOwnerKey, engine: Engine, value: ProviderAudioSessionSnapshot, profile: String?, scope: String?) {
        if (engines.engineFor(owner) === engine) accounts.record(Route(owner, engine), value, profile, scope)
    }
}
