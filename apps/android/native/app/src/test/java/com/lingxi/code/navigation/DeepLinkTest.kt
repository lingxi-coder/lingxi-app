package com.lingxi.code.navigation
import org.junit.Assert.*
import org.junit.Test
class DeepLinkTest {
    @Test fun botHandoffRetainsPinnedReleaseAndRejectsBindings() {
        val raw = DeepLink.build("market/bot/travel-helper", mapOf("versionId" to "release1"))
        assertEquals("release1", DeepLink.parse(raw)!!.params["versionId"])
        for (link in listOf("lingxi://market/bot/helper?workspace=private", "lingxi://market/bot/helper?token=secret", "lingxi://market/app1?versionId=release1")) assertNull(link, DeepLink.parse(link))
    }

    @Test fun browserAgentReturnIsLimitedToAppReview() {
        assertEquals("agent", DeepLink.parse("lingxi://apps/a123?review=agent")!!.params["review"])
        assertEquals("apps/a123", DeepLink.parse(DeepLink.build("apps/a123", mapOf("review" to "agent")))!!.route)
        val runId = "opaque-MiXeD-run_123456789"
        val returned = DeepLink.parse("lingxi://apps/a123?review=agent&runId=$runId&revision=42")!!
        assertEquals(runId, returned.params["runId"])
        assertEquals("42", returned.params["revision"])
        for (raw in listOf("lingxi://new?review=agent", "lingxi://session/a123?mode=chat&review=agent",
            "lingxi://apps/a123?review=approve", "lingxi://apps/a123?review=agent&review=agent",
            "lingxi://apps/a123?review=agent&revision=42",
            "lingxi://apps/a123?review=agent&runId=$runId&runId=$runId",
            "lingxi://apps/a123?review=agent&runId=$runId&revision=0",
            "lingxi://apps/a123?review=agent&runId=$runId&revision=042",
            "lingxi://apps/a123?review=agent&runId=$runId&revision=999999999999999999999999",
            "lingxi://apps/a123?review=agent&runId=${"x".repeat(129)}")) {
            assertNull(raw, DeepLink.parse(raw))
        }
    }

    @Test fun messageUuidIsNormalizedWithoutChangingCaseSensitiveResourceIdentity() {
        val link = DeepLink.parse("lingxi://session/AbC?mode=chat&message=123E4567-E89B-12D3-A456-426614174000")!!
        assertEquals("session/AbC", link.route)
        assertEquals("123e4567-e89b-12d3-a456-426614174000", link.params["message"])
    }
    @Test fun canonicalDraftPreservesUnicodeAndReservedCharacters() {
        val link = DeepLink.parse("https://lingxios.net/open/new#payload=%7B%22prompt%22%3A%22hello+world%26next%22%7D")!!
        assertEquals("hello world&next", link.payload["prompt"])
    }
    @Test fun rejectsAmbiguousLinks() {
        for (raw in listOf("https://lingxios.net.evil/open/new", "lingxi://new?mode=chat&mode=code", "lingxi://session/%2fsecret", "lingxi://session/abc", "lingxi://session/abc?mode=unknown", "lingxi://new?unknown=x", "lingxi://user:password@new")) assertNull(raw, DeepLink.parse(raw))
    }
}

class SharedDeepLinkFixtureTest {
    @Test fun sharedCrossLanguageCorpus() {
        val root = generateSequence(java.io.File(checkNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .map { java.io.File(it, "packages/deep-links/fixtures.json") }.first { it.isFile }
        val corpus = org.json.JSONObject(root.readText())
        val fixtureOrigin = "https://lingxios.net"
        val configuredOrigin = com.lingxi.code.teams.TEAMS_API_ROOT.trimEnd('/')
        val valid = corpus.getJSONArray("valid")
        for (i in 0 until valid.length()) {
            val fixture = valid.getJSONObject(i)
            val url = fixture.getString("url")
            val link = DeepLink.parse(url, inviteOrigin = fixtureOrigin)
            if (url.startsWith("$fixtureOrigin/open/team/join")) {
                val local = configuredOrigin + url.removePrefix(fixtureOrigin)
                assertEquals(fixture.toString(), link, DeepLink.parse(local))
                if (configuredOrigin != fixtureOrigin) {
                    assertNull(DeepLink.parse(url))
                    assertNull(DeepLink.parse(local, inviteOrigin = fixtureOrigin))
                }
            }
            assertNotNull(fixture.toString(), link)
            assertEquals(fixture.getString("route"), link!!.route)
            fixture.optJSONObject("params")?.let { expected ->
                expected.keys().forEach { key -> assertEquals(expected.getString(key), link.params[key]) }
            }
        }
        val invalid = corpus.getJSONArray("invalid")
        for (i in 0 until invalid.length()) {
            val url = invalid.getString(i)
            assertNull(url, DeepLink.parse(url, inviteOrigin = fixtureOrigin))
            assertNull(url, DeepLink.parse(url))
        }
    }
    @Test fun rejectsCredentialBearingNestedImportsAndAllowsReviewData() {
        assertNull(DeepLink.parse("lingxi://import/mcp#payload=%7B%22config%22%3A%7B%22env%22%3A%7B%22KEY%22%3A%22secret%22%7D%7D%7D"))
        val payload = mapOf("name" to "test", "config" to org.json.JSONObject().put("url", "https://example.test/mcp"))
        assertNotNull(DeepLink.parse(DeepLink.build("import/mcp", payload = payload)))
    }
}
