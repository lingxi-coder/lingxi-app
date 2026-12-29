package com.lingxi.code.apps

import org.junit.Assert.assertEquals
import org.junit.Test

class AppsModelsTest {
    @Test
    fun appInitialIsTheFirstCharacter() {
        assertEquals("记", appInitial("记账本"))
        assertEquals("C", appInitial("  calculator"))
        assertEquals("😀", appInitial("😀 Fun"))
        assertEquals("?", appInitial(" "))
    }

}
