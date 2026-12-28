package com.lingxi.code.computeruse

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerUseScrollTest {
    @Test fun partialScrollEndsAtFirstRefusalAndRequiresFreshObservation() = runTest {
        val receipt = ComputerUseActionReceipt()
        var calls = 0
        val success = receipt.performScrollSteps(5) { ++calls != 3 }
        assertFalse(success)
        assertEquals(3, calls)
        val detail = receipt.complete(success)
        assertEquals("partial", receipt.result)
        assertTrue(detail.contains("2/5") && detail.contains("重新读取界面") && detail.contains("不要重复"))
    }

    @Test fun zeroAcceptedAndFullCompletionRetainTheirOriginalOutcomes() = runTest {
        val refused = ComputerUseActionReceipt()
        var calls = 0
        assertEquals("Android 拒绝了该操作", refused.complete(refused.performScrollSteps(5) { calls++; false }))
        assertEquals(1, calls)
        assertEquals("failed", refused.result)
        val completed = ComputerUseActionReceipt()
        calls = 0
        assertEquals("操作已执行", completed.complete(completed.performScrollSteps(20) { calls++; true }))
        assertEquals(10, calls)
        assertEquals("success", completed.result)
    }

    @Test fun cancellationIsNeverConvertedIntoAnAndroidRefusal() = runTest {
        val receipt = ComputerUseActionReceipt()
        receipt.dispatched()
        var calls = 0
        val failure = runCatching {
            receipt.performScrollSteps(5) {
                if (++calls == 2) throw CancellationException("session cancelled")
                true
            }
        }.exceptionOrNull()
        assertTrue(failure is CancellationException)
        assertEquals(2, calls)
        assertEquals("dispatched-unconfirmed", receipt.result)
    }
}
