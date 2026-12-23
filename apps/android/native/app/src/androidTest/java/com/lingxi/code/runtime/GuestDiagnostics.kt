package com.lingxi.code.runtime

import com.lingxi.code.bindings.android.MobileLinuxCommandResultFfi
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse

/** Only stable categories may reach CI. Guest output can contain credentials and private paths. */
internal fun guestFailureReason(stderr: String): String {
    val text = stderr.lowercase()
    return when {
        text.isBlank() -> "no-output"
        "fork" in text && ("function not implemented" in text || "enosys" in text) -> "fork-unsupported"
        "fork" in text && ("resource temporarily unavailable" in text || "eagain" in text) -> "fork-resource"
        "fork" in text && ("operation not permitted" in text || "permission denied" in text) -> "fork-denied"
        "fork" in text -> "fork"
        "getcwd" in text || "chdir" in text || "can't cd" in text || "cannot change directory" in text -> "cwd"
        "network_policy" in text || "seccomp" in text -> "policy"
        "permission denied" in text || "operation not permitted" in text || "setuid" in text -> "permission"
        "no such file" in text || "not found" in text -> "not-found"
        "syntax error" in text || "illegal option" in text || "bad substitution" in text -> "syntax"
        "write error" in text || "i/o error" in text || "no space left" in text || "broken pipe" in text -> "io"
        "proot" in text || "ptrace" in text -> "proot"
        else -> "other"
    }
}

internal fun assertGuestSuccess(stage: String, result: MobileLinuxCommandResultFfi, probe: String? = null) {
    val reason = when {
        stage == "cold" && result.exitCode == 44 -> "missing-marker"
        result.timedOut || result.cancelled -> "closed"
        else -> guestFailureReason(result.stderr)
    }
    val label = "guest-stage=$stage guest-reason=$reason" + (probe?.let { " guest-probe=$it" } ?: "")
    assertEquals(label, 0, result.exitCode)
    assertFalse(label, result.timedOut || result.cancelled)
}
