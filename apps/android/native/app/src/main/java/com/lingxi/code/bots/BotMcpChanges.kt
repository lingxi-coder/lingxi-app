package com.lingxi.code.bots

import java.util.concurrent.ConcurrentHashMap

internal class PersonalBotBusyException : IllegalStateException()

/** Shared by Bot updates and headless work. Mutations exclude only the affected project. */
internal object BotMcpChanges {
    private val cronUsers = mutableMapOf<String, Int>()
    private val mutations = mutableSetOf<String>()
    private val removing = ConcurrentHashMap.newKeySet<String>()

    /** Keep the lease until the scheduled engine and its admitted turn have finished. */
    fun acquireCron(projectId: String?, personalBotProjectId: String?): AutoCloseable {
        require(personalBotProjectId == null || projectId == personalBotProjectId)
        if (projectId == null) return AutoCloseable { }
        synchronized(cronUsers) {
            if (projectId in mutations || blocksNewTurns(personalBotProjectId)) throw PersonalBotBusyException()
            cronUsers[projectId] = cronUsers.getOrDefault(projectId, 0) + 1
        }
        var released = false
        return AutoCloseable {
            synchronized(cronUsers) {
                if (!released) {
                    released = true
                    val remaining = cronUsers.getValue(projectId) - 1
                    if (remaining == 0) cronUsers.remove(projectId) else cronUsers[projectId] = remaining
                }
            }
        }
    }

    /** Reserve only this UUID before taking repository or ownership locks.
     * Never hold the process-wide monitor through I/O, callbacks or suspension. */
    suspend fun <T> withMutation(id: String, change: suspend () -> T): T {
        synchronized(cronUsers) {
            if (id in cronUsers || !mutations.add(id)) throw PersonalBotBusyException()
        }
        try { return change() }
        finally { synchronized(cronUsers) { mutations.remove(id) } }
    }

    fun blocksNewTurns(id: String?): Boolean = id != null && id in removing
    fun beginRemoval(id: String) {
        if (!removing.add(id)) throw PersonalBotBusyException()
    }
    fun finishRemoval(id: String) { removing.remove(id) }
}
