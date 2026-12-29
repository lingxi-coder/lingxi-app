package com.lingxi.code.account

import android.os.Handler
import android.os.Looper
import com.google.android.gms.tasks.Task
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GetTokenResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.tasks.await

internal object AccountTokens {
    private val requests = InFlightTokens<FirebaseUser, GetTokenResult>()
    private val starting = java.util.IdentityHashMap<FirebaseUser, CompletableDeferred<Unit>>()

    // Firestore registers an internal Auth listener on creation. On cold restore
    // the SDK can already be refreshing. Let its token change release HTTP callers.
    // Never block the main thread or gate a forced retry on an ordinary read.
    fun onFirestoreStart(auth: FirebaseAuth) {
        val user = auth.currentUser ?: return
        val signedIn = user.metadata?.lastSignInTimestamp ?: 0L
        if (!mayNeedRefresh(signedIn, System.currentTimeMillis())) return
        val ready = CompletableDeferred<Unit>()
        synchronized(starting) {
            if (starting.containsKey(user)) return
            starting[user] = ready
        }
        val handler = Handler(Looper.getMainLooper())
        var initial = true
        lateinit var listener: FirebaseAuth.IdTokenListener
        val release = Runnable {
            auth.removeIdTokenListener(listener)
            synchronized(starting) { starting.remove(user) }
            ready.complete(Unit)
        }
        listener = FirebaseAuth.IdTokenListener {
            // The first callback is the initial state, not a refresh.
            if (!initial || it.currentUser !== user) {
                handler.removeCallbacks(release)
                if (!ready.isCompleted) release.run()
            }
            initial = false
        }
        auth.addIdTokenListener(listener)
        handler.postDelayed(release, 1000L)
    }

    // Called on main. The startup window is released on main by the
    // token listener or its bounded fallback, even when the device is offline.
    fun afterStartup(auth: FirebaseAuth, resume: () -> Unit) {
        val pending = auth.currentUser?.let { synchronized(starting) { starting[it] } }
        if (pending == null) resume() else pending.invokeOnCompletion { resume() }
    }

    // Auth typically renews five minutes before the one-hour token expires.
    // Login age is a hint only. The SDK remains the authority on validity.
    internal fun mayNeedRefresh(signedIn: Long, now: Long): Boolean =
        signedIn <= 0 || now < signedIn || now - signedIn >= 55 * 60_000L

    suspend fun token(auth: FirebaseAuth, user: FirebaseUser, force: Boolean = false): String? {
        if (!force) synchronized(starting) { starting[user] }?.await()
        if (auth.currentUser !== user) return null
        val result = requests.request(user, force) { user.getIdToken(force) }.await()
        return result.token.takeIf { auth.currentUser === user }
    }
}

/** Share only the outstanding SDK operation, never a completed bearer token.
 * Two sign-ins with the same UID have separate user identities. */
internal class InFlightTokens<U : Any, R> {
    private val forced = java.util.IdentityHashMap<U, Task<R>>()
    private val ordinary = java.util.IdentityHashMap<U, Task<R>>()

    fun request(user: U, force: Boolean = false, start: () -> Task<R>): Task<R> = synchronized(this) {
        val pending = if (force) forced else ordinary
        pending[user]?.takeUnless { it.isComplete } ?: start().also { task ->
            if (!task.isComplete) {
                pending[user] = task
                task.addOnCompleteListener(java.util.concurrent.Executor { it.run() }) {
                    synchronized(this) {
                        if (pending[user] === task) pending.remove(user)
                    }
                }
            }
        }
    }
}
