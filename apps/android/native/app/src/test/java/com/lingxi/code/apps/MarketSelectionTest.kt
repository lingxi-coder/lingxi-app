package com.lingxi.code.apps

import com.lingxi.code.market.MarketException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class MarketSelectionTest {
    private fun item(name: String, sequence: Long = 3) = JSONObject().put("target", name).put("sequence", sequence)

    @Test fun overlappingRequestsKeepTargetOrderOnTies() = runBlocking {
        val started = mutableSetOf<String>()
        val gate = CompletableDeferred<Unit>()
        val selected = withTimeout(2_000) {
            selectMarketDistribution(true) { target ->
                started += target
                if (started.size == 2) gate.complete(Unit)
                gate.await()
                item(target)
            }
        }
        assertEquals("web", selected.getString("target"))
        assertEquals(setOf("web", "mobile-linux"), started)
    }

    @Test fun filtersOnlyIncompatibleReleasesAndSkipsLinuxForPlay() = runBlocking {
        val selected = selectMarketDistribution(true) {
            if (it == "web") throw MarketException("NO_COMPATIBLE_RELEASE")
            item(it)
        }
        assertEquals("mobile-linux", selected.getString("target"))
        selectMarketDistribution(false) { assertEquals("web", it); item(it) }
        val error = runCatching { selectMarketDistribution(true) { throw MarketException("NO_COMPATIBLE_RELEASE") } }.exceptionOrNull()
        assertEquals("NO_COMPATIBLE_RELEASE", (error as MarketException).code)
    }

    @Test fun transportFailureCancelsSibling() = runBlocking {
        var stopped = false
        val error = runCatching {
            withTimeout(2_000) {
                selectMarketDistribution(true) {
                    if (it == "mobile-linux") throw MarketException("UNAVAILABLE")
                    try { awaitCancellation() } finally { stopped = true }
                }
            }
        }.exceptionOrNull()
        assertEquals("UNAVAILABLE", (error as MarketException).code)
        assertTrue(stopped)
    }
}
