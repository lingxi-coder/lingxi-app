package com.lingxi.code.voice.audio

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class AndroidProviderAudioCapabilityTest {
    @Test fun arbitraryErrorTextNeverDeterminesAccountStatus() {
        assertEquals(null, AudioAccountIssue.fromError(JSONObject().put("message", "quota exhausted HTTP 429")))
    }

    @Test fun sessionPreviewUsesOnlyNativeHomeAndLeavesDispatchRequestUntouched() {
        val request = """{"previewAccountHome":"/not-trusted","kind":"speech"}"""
        val preview = JSONObject(sessionPreviewRequest(request, "/native/config"))
        assertEquals("/native/config", preview.getString("previewAccountHome"))
        assertEquals("speech", preview.getString("kind"))
        assertEquals("/not-trusted", JSONObject(request).getString("previewAccountHome"))
    }

    @Test fun blockedAccountKeepsCatalogAndAllowsHealthySiblingAfterSwitch() {
        val fixture = JSONObject("""{"supported":true,"readiness":"ready","profileId":"account.A","providerId":"provider",
            "accountIssue":"quota_exhausted","modelId":"m","models":[{"id":"m","voices":[{"id":"v"}]}]}""")
        val blocked = parseProviderAudioCapability(fixture)
        assertEquals("ready", blocked.readiness)
        assertEquals(AudioAccountIssue.Quota, blocked.accountIssue)
        assertEquals("v", blocked.voices.single().selection.id)
        assertEquals(false, blocked.readyForAutomatic)
        fixture.remove("accountIssue")
        val healthy = parseProviderAudioCapability(fixture.put("profileId", "account.B"))
        assertEquals(true, healthy.readyForAutomatic)
        assertEquals("account.B", healthy.voices.single().selection.profileId)
    }

    @Test fun structuredErrorsOnlyReportQuotaForTheSelectedAccountOrUnanimousCandidates() {
        val error = JSONObject("""{"kind":"all_accounts_unavailable","accounts":[{"accountId":"A","reasonCode":"quota_exhausted"},
            {"accountId":"B","reasonCode":"rate_limited"}]}""")
        assertEquals(AudioAccountIssue.Quota, AudioAccountIssue.fromError(error, "A"))
        assertEquals(AudioAccountIssue.RateLimited, AudioAccountIssue.fromError(error, "B"))
        assertEquals(AudioAccountIssue.Unavailable, AudioAccountIssue.fromError(error))
        error.getJSONArray("accounts").getJSONObject(1).put("reasonCode", "quota_exhausted")
        assertEquals(AudioAccountIssue.Quota, AudioAccountIssue.fromError(error))
        for ((code, expected) in listOf("quota_exhausted" to AudioAccountIssue.Quota, "rate_limited" to AudioAccountIssue.RateLimited,
            "needs_auth" to AudioAccountIssue.Authentication)) {
            val failure = JSONObject().put("kind", "provider_error").put("reasonCode",code).put("message","HTTP 429 secret-token")
            val errorMessage = runCatching { JSONObject().put("error",failure).throwIfError() }.exceptionOrNull()?.message
            assertEquals(expected.message, errorMessage)
        }
    }

    @Test fun accountFailureWithoutCapabilitiesKeepsOnlyTheSelectedScopeAndSafeReason() {
        val request = JSONObject().put("cloud", JSONObject().put("binding", "follow_session"))
            .put("session", JSONObject().put("sessionId", "s").put("profileId", "provider")
                .put("accountScope", """{"account_id":"B"}"""))
        val mixed = JSONObject("""{"error":{"message":"never show this","accounts":[
            {"accountId":"A","reasonCode":"rate_limited"},{"accountId":"B","reasonCode":"quota_exhausted"}]}}""")
        val blocked = checkNotNull(mixed.previewAccountFailure(request.toString()))
        assertEquals("s", blocked.sessionId)
        assertEquals("provider", blocked.profileId)
        assertEquals("""{"account_id":"B"}""", blocked.sessionAccountScope)
        assertEquals(AudioAccountIssue.Quota, blocked.accountIssue)
        assertEquals(AudioAccountIssue.Quota.message, blocked.reason)
        assertEquals(false, blocked.available)
        request.put("cloud", JSONObject().put("binding", "explicit_profile").put("profileId", "account.A"))
        val limited = checkNotNull(mixed.previewAccountFailure(request.toString()))
        assertEquals("account.A", limited.profileId)
        assertEquals(AudioAccountIssue.RateLimited, limited.accountIssue)
        val raw = JSONObject("""{"error":{"code":"insufficient_quota"}}""")
        assertEquals(AudioAccountIssue.Quota, raw.previewAccountFailure(request.toString())?.accountIssue)
        raw.getJSONObject("error").put("kind", "cancelled")
        assertEquals(null, raw.previewAccountFailure(request.toString()))
    }

    @Test fun canonicalVoiceObjectsRetainExactProfileAndNullableModelScope() {
        val capability = parseProviderAudioCapability(JSONObject("""{
            "supported":true,"readiness":"ready","profileId":"actual-profile","providerId":"provider",
            "modelId":null,"models":[{"id":null,"voices":[{"id":"voice-a","label":"Voice A"},{"id":"voice-b"}]}]
        }"""))
        assertEquals(listOf<String?>(null), capability.modelIds)
        assertEquals(AudioVoiceSelection(AudioSource.PROVIDER, "voice-a", profileId = "actual-profile"), capability.voices[0].selection)
        assertEquals("Voice A", capability.voices[0].label)
        assertEquals("voice-b", capability.voices[1].label)
    }

    @Test fun stringVoiceListIsRejected() = assertInvalid("""{
        "supported":true,"readiness":"ready","models":[{"id":"audio-model","voices":["voice-a"]}]
    }""")

    @Test fun stringModelListIsRejected() = assertInvalid("""{
        "supported":true,"readiness":"ready","models":["audio-model"]
    }""")

    @Test fun flatModelAndVoiceListsAreRejected() = assertInvalid("""{
        "supported":true,"readiness":"ready","modelIds":["audio-model"],"voices":["voice-a"]
    }""")

    @Test fun nestedSupportedReadinessAliasIsRejected() = assertInvalid("""{
        "capabilities":{"supported":true,"readiness":"ready"},"models":[]
    }""")

    private fun assertInvalid(json: String) {
        try {
            parseProviderAudioCapability(JSONObject(json))
            throw AssertionError("obsolete capability shape was accepted")
        } catch (error: AudioOperationException) { assertEquals(DeviceAudioErrorKind.InvalidRequest, error.kind) }
    }
}
