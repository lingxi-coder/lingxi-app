package com.lingxi.code.conversation

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException

class MermaidTemplateTest {
    @Test fun simultaneousMountsShareOneReadEvenWhenFirstWaiterIsDisposed() = runTest {
        val template = MermaidTemplate(this)
        var reads = 0
        val mounts = List(12) {
            async(start = CoroutineStart.UNDISPATCHED) { template.load { reads++; "html" } }
        }
        mounts.first().cancel()
        mounts.drop(1).forEach { assertEquals("html", it.await()) }
        assertEquals("html", template.load { error("unexpected read") })
        assertEquals(1, reads)
    }

    @Test fun failedReadFallsBackAndCanBeRetried() = runTest {
        val loader = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val template = MermaidTemplate(loader)
            assertNull(template.load { throw IOException("test") })
            assertEquals("retry", template.load { "retry" })
        } finally {
            loader.cancel()
        }
    }
}
