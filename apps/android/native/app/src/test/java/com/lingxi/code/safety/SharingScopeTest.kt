package com.lingxi.code.safety

import org.junit.Assert.*
import org.junit.Test

class SharingScopeTest {
    @Test fun receiptsAreVersionedAndBoundToOwnerAndFallbacks() {
        val a = SharingScope("user", scopeDigest(listOf("primary", "fallback")), "example.com")
        assertTrue(a.allowed(true, a.routes))
        assertFalse(a.allowed(false, a.routes))
        assertFalse(a.allowed(true, null))
        assertFalse(a.allowed(true, scopeDigest(listOf("primary", "other"))))
        assertFalse(a.allowed(true, scopeDigest(listOf("primaryfall", "back"))))
        assertNotEquals(a.termsKey, a.aiKey)
        assertNotEquals(a.aiKey, a.copy(owner = "guest").aiKey)
        assertNotEquals(a.termsKey, a.copy(owner = "guest").termsKey)
    }

    @Test fun recipientLabelsNeverIncludeSecretsOrPaths() {
        assertEquals("example.org", recipientHost("https://user:password@example.org:443/v1?key=private#token"))
        assertNull(recipientHost("invalid URL"))
        assertNull(recipientHost("file:///private/data"))
    }
}
