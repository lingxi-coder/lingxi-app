package com.lingxi.code.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import com.lingxi.code.plugins.PluginMarketplace
import java.io.File
import org.json.JSONObject

class PublicExtensionDirectoryTest {
    @Test
    fun unwrappedProjectMapCannotBeOpenedOrApproved() {
        val row = JSONObject().put("scope", "project").put("raw_json", """{"demo":{"command":"node"}}""")
        val snapshot = JSONObject().put("scopes", org.json.JSONArray().put(row))
        assertTrue(configuredMcpEntries(snapshot.toString()).isEmpty())
        org.junit.Assert.assertThrows(IllegalArgumentException::class.java) {
            resolveMcpDeepLinkScope(listOf(row), "demo", null)
        }
    }

    @Test
    fun bundledDesignAndGraphicsEntriesSurvivePlatformFiltering() {
        val json = requireNotNull(javaClass.getResourceAsStream("/public-directory.json")).bufferedReader().use { it.readText() }
        val entries = parsePublicExtensionDirectory(json)
        val effects = filterPublicExtensions(entries, "pixelfx", "graphics", "zh-Hans").single()
        assertEquals("https://patch-gg.github.io/pixelfx/", effects.previewUrl)
        assertEquals("pixelfx", effects.marketplace?.pluginId)
        assertTrue(entries.any { it.category == "design" && it.skills.contains("accessibility-review") })
        assertTrue(entries.any { it.category == "graphics" && it.skills.contains("threejs-lighting") })
        assertFalse(entries.any { it.id in setOf("shadcn-ui", "threejs-mcp") })
    }

    @Test
    fun recommendedPluginTargetFollowsVerifiedMarketplaceAliases() {
        val candidate = PublicExtensionMarketplace("anthropics/skills", "anthropic-agent-skills", "document-skills")
        val alias = PluginMarketplace("my-skills", """{"source":"github","repo":"anthropics/skills"}""", null, null)
        assertEquals("document-skills@my-skills", publicMarketplacePluginId(candidate, listOf(alias)))
        assertEquals(null, publicMarketplacePluginId(candidate, emptyList()))
        val conflict = PluginMarketplace("anthropic-agent-skills", """{"source":"github","repo":"other/skills"}""", null, null)
        assertEquals(null, publicMarketplacePluginId(candidate, listOf(alias, conflict)))
        assertEquals(null, publicMarketplacePluginId(candidate.copy(pluginId = null), listOf(alias)))
    }

    @Test
    fun directoryFiltersForAndroidAndResolvesFiveLanguageKeys() {
        val entries = parsePublicExtensionDirectory(
            """{"schemaVersion":1,"items":[
                {"id":"github","kind":"mcp","name":"GitHub","publisher":"GitHub","category":"development","platforms":["android","ios"],
                 "description":{"en":"Work with repositories","zh-Hans":"管理仓库","zh-Hant":"管理儲存庫","ja":"リポジトリを管理","ko":"저장소 관리"},
                 "sourceUrl":"https://example.com/source","documentationUrl":"https://example.com/docs",
                 "examples":[{"en":"Review open issues","zh-Hans":"审查未关闭的问题"}],
                 "mcp":{"name":"github","config":{"url":"https://example.com/mcp","headers":{"Authorization":"Bearer reference"},"env":{"TOKEN":"GITHUB_TOKEN"}}}},
                {"id":"desktop-only","kind":"mcp","name":"Desktop","publisher":"Example","category":"development","platforms":["macos"],"description":{"en":"Desktop only"},"sourceUrl":"https://example.com/source","documentationUrl":"https://example.com/docs"}
            ]}""",
        )

        assertEquals(listOf("github"), entries.map { it.id })
        assertEquals("管理儲存庫", entries.single().localizedDescription("zh-Hant-TW"))
        assertEquals("Work with repositories", entries.single().localizedDescription("en-US"))
        assertEquals("审查未关闭的问题", entries.single().examples.single()["zh-Hans"])
        assertEquals("GITHUB_TOKEN", org.json.JSONObject(entries.single().mcpConfigJson!!).getJSONObject("env").getString("TOKEN"))
        assertTrue(entries.single().mcpConfigJson!!.contains("Authorization"))
    }

    @Test
    fun searchAndCategoryComposeAndConfiguredMcpIsScoped() {
        val entries = parsePublicExtensionDirectory(
            """{"schemaVersion":1,"items":[
                {"id":"browser","kind":"mcp","name":"Browser Search","publisher":"Example","category":"browser","platforms":["android"],"description":{"en":"Search pages"},"sourceUrl":"https://example.com/source","documentationUrl":"https://example.com/docs"},
                {"id":"github","kind":"mcp","name":"GitHub","publisher":"Example","category":"development","platforms":["android"],"description":{"en":"Repositories"},"sourceUrl":"https://example.com/source","documentationUrl":"https://example.com/docs"}
            ]}""",
        )
        assertEquals(listOf("browser"), filterPublicExtensions(entries, "search", "browser", "en").map { it.id })
        assertEquals(listOf("github"), filterPublicExtensions(entries, "GitHub", "all", "en").map { it.id })

        val configured = configuredMcpEntries(
            """{"scopes":[
                {"scope":"user","raw_json":"{\"mcpServers\":{\"github\":{\"url\":\"https://example.com\"}}}"},
                {"scope":"project","raw_json":"{\"mcpServers\":{\"browser\":{\"command\":\"npx\"}}}"}
            ]}""",
        )
        assertEquals(listOf("browser:project", "github:user"), configured.map { "${it.name}:${it.scope}" })
        assertEquals("npx", org.json.JSONObject(configured.first().configJson).getString("command"))
    }

    @Test
    fun pluginMarketplaceMetadataIsRetainedWithoutMcpConfig() {
        val entry = parsePublicExtensionDirectory(
            """{"schemaVersion":1,"items":[
                {"id":"webmcp","kind":"plugin","name":"WebMCP","publisher":"Example","category":"browser","platforms":["android"],
                 "description":{"en":"Web tools"},"sourceUrl":"https://example.com/source","documentationUrl":"https://example.com/docs",
                 "marketplace":{"source":"example/webmcp","name":"example","plugin":"webmcp"}}
            ]}""",
        ).single()

        assertEquals("example/webmcp", entry.marketplace?.source)
        assertEquals("example", entry.marketplace?.name)
        assertEquals("webmcp", entry.marketplace?.pluginId)
        assertEquals(null, entry.mcpConfigJson)
    }

    @Test
    fun publicMcpStatusRequiresMatchingNameAndTransportIdentity() {
        val entry = parsePublicExtensionDirectory(
            """{"schemaVersion":1,"items":[
                {"id":"context7","kind":"mcp","name":"Context7","publisher":"Upstash","category":"development","platforms":["android"],
                 "description":{"en":"Docs"},"sourceUrl":"https://example.com/source","documentationUrl":"https://example.com/docs",
                 "mcp":{"name":"context7","config":{"type":"http","url":"https://mcp.context7.com/mcp"}}}
            ]}""",
        ).single()
        val configuredWithCustomHeaders = ConfiguredMcpEntry(
            "context7", "user",
            """{"type":"http","url":"https://mcp.context7.com/mcp","headers":{"Authorization":"custom"},"env":{"TOKEN":"CONTEXT7_TOKEN"}}""",
        )
        val sameNameDifferentUrl = configuredWithCustomHeaders.copy(
            configJson = """{"type":"http","url":"https://other.example/mcp"}""",
        )
        val differentNameSameUrl = configuredWithCustomHeaders.copy(name = "docs")

        assertTrue(isPublicMcpConfigured(entry, listOf(configuredWithCustomHeaders)))
        assertFalse(isPublicMcpConfigured(entry, listOf(sameNameDifferentUrl)))
        assertFalse(isPublicMcpConfigured(entry, listOf(differentNameSameUrl)))

        val stdioEntry = parsePublicExtensionDirectory(
            """{"schemaVersion":1,"items":[
                {"id":"playwright","kind":"mcp","name":"Playwright","publisher":"Example","category":"browser","platforms":["android"],
                 "description":{"en":"Browser automation"},"sourceUrl":"https://example.com/source","documentationUrl":"https://example.com/docs",
                 "mcp":{"name":"playwright","config":{"command":"npx","args":["-y","@playwright/mcp@1"]}}}
            ]}""",
        ).single()
        val sameNameDifferentCommand = ConfiguredMcpEntry("playwright", "user", """{"command":"node","args":["server.js"]}""")

        assertFalse(isPublicMcpConfigured(stdioEntry, listOf(sameNameDifferentCommand)))
    }

    @Test
    fun marketplaceAddedStatusMatchesSourceNotMarketplaceName() {
        val publicSource = "example/webmcp"
        val sameNameDifferentSource = PluginMarketplace(
            name = "example",
            sourceJson = """{"source":"github","repo":"different/webmcp"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val differentNameSameSource = PluginMarketplace(
            name = "a-different-display-name",
            sourceJson = """{"source":"github","repo":"example/webmcp"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val sameSourceGitUrl = PluginMarketplace(
            name = "mirror-name",
            sourceJson = """{"source":"git","url":"https://github.com/example/webmcp.git"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val sameSourceGitSshUrl = PluginMarketplace(
            name = "ssh-mirror",
            sourceJson = """{"source":"git","url":"ssh://git@github.com/example/webmcp.git"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val sameNameDirectoryPath = PluginMarketplace(
            name = "example",
            sourceJson = """{"source":"directory","path":"example/webmcp"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val sameNameCustomRef = PluginMarketplace(
            name = "example",
            sourceJson = """{"source":"github","repo":"example/webmcp","ref":"release"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val sameNameGitSubpath = PluginMarketplace(
            name = "example",
            sourceJson = """{"source":"git","url":"https://github.com/example/webmcp/tree/release"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val sameNameGitShorthand = PluginMarketplace(
            name = "example",
            sourceJson = """{"source":"git","url":"example/webmcp"}""",
            installLocation = null,
            lastUpdated = null,
        )
        val sameNameUrlSource = PluginMarketplace(
            name = "example",
            sourceJson = """{"source":"url","url":"https://github.com/example/webmcp"}""",
            installLocation = null,
            lastUpdated = null,
        )

        assertFalse(marketplaceSourceMatches(publicSource, sameNameDifferentSource))
        assertTrue(marketplaceSourceMatches(publicSource, differentNameSameSource))
        assertTrue(marketplaceSourceMatches(publicSource, sameSourceGitUrl))
        assertTrue(marketplaceSourceMatches(publicSource, sameSourceGitSshUrl))
        assertFalse(marketplaceSourceMatches(publicSource, sameNameDirectoryPath))
        assertFalse(marketplaceSourceMatches(publicSource, sameNameCustomRef))
        assertFalse(marketplaceSourceMatches(publicSource, sameNameGitSubpath))
        assertFalse(marketplaceSourceMatches(publicSource, sameNameGitShorthand))
        assertFalse(marketplaceSourceMatches(publicSource, sameNameUrlSource))
    }

    @Test
    fun publicMcpNameConflictOnlyAllowsMatchingDirectoryTargetOrRename() {
        val expected = """{"url":"https://mcp.example/server"}"""
        val different = """{"command":"node","args":["other.js"]}"""
        val sameEndpointWithCustomHeaders = """{"url":"https://mcp.example/server","headers":{"Authorization":"custom"}}"""

        for (typed in listOf("server", "server ", " server")) {
            val key = canonicalMcpName(typed)
            val existing = mapOf("server" to different)[key]
            assertTrue(publicMcpNameConflicts(key, "user", "server", null, expected, expected, existing))
        }
        assertFalse(publicMcpNameConflicts("server", "user", "server", "user", null, expected, sameEndpointWithCustomHeaders))
        assertTrue(publicMcpNameConflicts("server", "project", "server", "user", null, expected, different))
        assertFalse(publicMcpNameConflicts("server-copy", "user", "server", null, expected, expected, null))
    }

    @Test
    fun bundledDirectoryKeepsEveryAndroidEntry() {
        val root = generateSequence(File(checkNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .first { File(it, "resources/extensions/public-directory.json").isFile }
        val raw = File(root, "resources/extensions/public-directory.json").readText()
        val items = JSONObject(raw).getJSONArray("items")
        val expected = (0 until items.length()).map(items::getJSONObject)
            .filter { row -> row.getJSONArray("platforms").let { platforms -> (0 until platforms.length()).any { platforms.getString(it) == "android" } } }
            .map { it.getString("id") }

        val entries = parsePublicExtensionDirectory(raw)
        assertEquals(expected, entries.map { it.id })
        assertTrue(entries.any { it.category == "database" && it.kind == "plugin" })
        assertTrue(entries.any { it.category == "database" && it.mcpName == "neon" })
    }
}
