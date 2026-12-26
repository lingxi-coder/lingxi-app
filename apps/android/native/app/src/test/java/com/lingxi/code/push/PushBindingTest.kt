package com.lingxi.code.push

import java.io.IOException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PushBindingTest {
    private val gone = PushResponse(409, "INSTALLATION_NOT_INITIALIZED")
    private val expired = PushResponse(401, "INVALID_SESSION")
    private val ok = PushResponse(200)
    private val trace = mutableListOf<String>()

    private fun bind(initialized: Boolean, vararg responses: PushResponse, afterSend: () -> Unit = {}) = runBlocking {
        trace.clear()
        var attempt = 0
        bindPushInstallation(initialized, current = { live },
            token = { force -> trace.add("token:$force"); if (force) "new" else "old" },
            markBound = { trace.add("persist"); true },
        ) { initialize, token ->
            trace.add((if (initialize) "POST" else "PUT") + ":$token")
            afterSend()
            responses[attempt++]
        }
    }
    private var live = true

    @Test fun firstBindRenewalAndExpiredRecord() {
        assertEquals(ok, bind(false, ok, ok))
        assertEquals(listOf("token:false", "POST:old", "persist", "PUT:old"), trace)
        assertEquals(ok, bind(true, ok))
        assertEquals(listOf("token:false", "persist", "PUT:old"), trace)
        assertEquals(gone, bind(true, gone, ok, gone))
        assertEquals(listOf("token:false", "persist", "PUT:old", "POST:old", "PUT:old"), trace)
        assertEquals(ok, bind(true, gone, ok, ok))
    }

    @Test fun onlyInvalidSessionForcesOneRefresh() {
        for (response in listOf(PushResponse(429), PushResponse(503), PushResponse(401), PushResponse(409, "STALE_REGISTRATION"))) {
            assertEquals(response, bind(true, response))
            assertEquals(listOf("token:false", "persist", "PUT:old"), trace)
        }
        val network = runCatching { bind(true, ok) { throw IOException() } }
        assertEquals(IOException::class.java, network.exceptionOrNull()?.javaClass)
        assertEquals(listOf("token:false", "persist", "PUT:old"), trace)
        assertEquals(expired, bind(true, expired, expired))
        assertEquals(listOf("token:false", "persist", "PUT:old", "token:true", "PUT:new"), trace)
        assertEquals(ok, bind(false, expired, ok, ok))
        assertEquals(listOf("token:false", "POST:old", "token:true", "POST:new", "persist", "PUT:new"), trace)
    }

    @Test fun changedAccountOrRevisionStopsAllFollowups() {
        assertNull(bind(false, ok) { live = false })
        assertEquals(listOf("token:false", "POST:old"), trace)
        live = true
        assertNull(bind(true, expired) { live = false })
        assertEquals(listOf("token:false", "persist", "PUT:old"), trace)
    }

    @Test fun parsePushErrorEnvelope() {
        assertEquals(gone, PushResponse.from(409, """{"error":{"code":"INSTALLATION_NOT_INITIALIZED"}}""".byteInputStream()))
        assertEquals(expired, PushResponse.from(401, """{"error":{"code":"INVALID_SESSION"}}""".byteInputStream()))
        assertEquals(PushResponse(401), PushResponse.from(401, "not-json".byteInputStream()))
    }
}
