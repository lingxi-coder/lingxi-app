package com.lingxi.code.settings

import com.lingxi.code.bindings.client.AgentDto
import com.lingxi.code.bindings.client.CheckStatusDto
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.DoctorCheckDto
import com.lingxi.code.bindings.client.DoctorReportDto
import com.lingxi.code.bindings.client.DoctorSummaryDto
import com.lingxi.code.bindings.client.ListingKindDto
import com.lingxi.code.bindings.client.StatusSnapshotDto
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.conversation.ConversationSource
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class DesktopSettingsContractTest {
    @Test fun providerDraftSharesOtherProfilesAndRetainsMetadataAndConflicts() {
        val original = JSONObject("""{"p":{"models":[{"id":"x","extra":1}],"alias":"name"},"q":{"keep":true}}""")
        val draft = SettingsValueDraft(original.toString())
        fun setModel(id: String) {
            val p = draft.providers(original).getJSONObject("p")
            draft.editProvider(original, "p", p.shallowCopy().put("models", p.getJSONArray("models").replacingModel(0, id)))
        }
        setModel("edited")
        assertSame(original.getJSONObject("q"), draft.providers(original).getJSONObject("q"))
        assertEquals("x", original.getJSONObject("p").getJSONArray("models").getJSONObject(0).getString("id"))
        assertEquals(1, JSONObject(draft.value).getJSONObject("p").getJSONArray("models").getJSONObject(0).getInt("extra"))
        assertTrue(draft.dirty)
        draft.observe("""{"p":{}}""")
        assertTrue(draft.externalChange)
        setModel("x")
        assertFalse(draft.dirty)
        setModel("saved")
        draft.observe(draft.value)
        assertFalse(draft.dirty)
        assertFalse(draft.externalChange)
    }

    @Test fun pendingSettingsCompareValuesRatherThanJsonOrdering() {
        org.junit.Assert.assertFalse(settingsDifferFromActive("{\"a\":1,\"b\":2}", "{\"b\":2,\"a\":1}"))
        org.junit.Assert.assertTrue(settingsDifferFromActive("{\"outputStyle\":\"concise\"}", "{\"outputStyle\":\"detailed\"}"))
        org.junit.Assert.assertFalse(settingsDifferFromActive(null, "{}"))
        org.junit.Assert.assertFalse(settingsDifferFromActive("broken", "{}"))
    }

    private fun snapshot(layers: String = "{\"user\":{},\"project\":{},\"local\":{},\"managed\":{}}", locked: List<String> = emptyList(), files: String = "[]") =
        ClientEvent.SettingsSnapshot("{}", "{}", files, null, locked, layers, emptyList())

    @Test fun refreshPreservesDirtyDraftButAdoptsConfirmedValue() {
        val draft = SettingsValueDraft("{\"enabled\":false}")
        draft.edit("{\"enabled\":true}")
        draft.observe("{\"enabled\":false,\"other\":1}")
        assertEquals("{\"enabled\":true}",draft.value)
        assertTrue(draft.externalChange)
        draft.observe("{\"enabled\":true}")
        assertFalse(draft.dirty)
        assertFalse(draft.externalChange)
        draft.observe("null")
        assertEquals("null",draft.value)
    }
    @Test fun permissionsUseDedicatedDeltaCommands() {
        val commands = permissionSettingsCommands("project",JSONObject("{\"allow\":[\"Read\",\"Write\"],\"defaultMode\":\"default\"}"),
            JSONObject("{\"allow\":[\"Read\",\"Bash(ls)\"],\"defaultMode\":\"acceptEdits\",\"additionalDirectories\":[\"/tmp/work\"]}"))
        assertFalse(commands.any { it is ClientCommand.UpdateSettings })
        val rules = commands.filterIsInstance<ClientCommand.UpdatePermissionRules>().single()
        assertEquals(listOf("Bash(ls)"),rules.add)
        assertEquals(listOf("Write"),rules.remove)
        assertEquals(com.lingxi.code.bindings.client.WritableScopeDto.PROJECT,rules.destination)
        assertEquals("acceptEdits",commands.filterIsInstance<ClientCommand.SetDefaultPermissionMode>().single().mode)
        assertEquals(listOf("/tmp/work"),commands.filterIsInstance<ClientCommand.UpdateWorkspaceDirectories>().single().add)
    }
    @Test fun toolsAcceptDesktopListsWithoutSplittingPermissionPatterns() {
        assertEquals(listOf("Read", "Edit", "Grep"), settingListEntries("enabledTools", " Read, Edit,\r\nGrep,\nRead "))
        assertEquals(listOf("Bash(echo a,b)", "Read"), settingListEntries("allow", "Bash(echo a,b)\nRead"))
    }

    @Test fun retryClearingInheritsAndRetainsUnrelatedRouting() {
        val original = JSONObject("""{"aliases":{"fast":"openai/model"},"retry":{"maxAttempts":5,"backoffMs":250}}""")
        assertNull(routingWithRetryInput(original, "maxAttempts", "0"))
        assertNull(routingWithRetryInput(original, "maxAttempts", "2.5"))
        assertNull(routingWithRetryInput(original, "backoffMs", "-1"))
        val edited = routingWithRetryInput(original, "backoffMs", "0")!!
        assertEquals(0, edited.getJSONObject("retry").getInt("backoffMs"))
        assertEquals(250, original.getJSONObject("retry").getInt("backoffMs"))
        val result = routingWithRetryInput(routingWithRetryInput(edited, "maxAttempts", "")!!, "backoffMs", " ")!!
        assertFalse(result.has("retry"))
        assertEquals("openai/model", result.getJSONObject("aliases").getString("fast"))
    }

    @Test fun desktopConfigurationKeysFindTheSamePagesOnPhoneAndTablet() {
        val entries = settingsGroupEntries(true)
        for ((key, route) in mapOf(
            "baseUrl" to SettingsRoutes.CUSTOM_PROVIDERS, "maxAttempts" to SettingsRoutes.CUSTOM_PROVIDERS,
            "additionalDirectories" to SettingsRoutes.ENGINE_PERMISSIONS, "disableArtifact" to SettingsRoutes.TOOLS_AGENT,
            "mcpServers" to SettingsRoutes.ENGINE_MCP, "pluginConfigs" to SettingsRoutes.PLUGINS,
            "ConfigChange" to SettingsRoutes.HOOKS, "doctor" to SettingsRoutes.DIAGNOSTICS,
        )) {
            assertTrue(key, searchDesktopSettings(key).any { it.route == route })
            assertTrue(key, searchSettingsEntries(entries, key, { it.title }, { it.key }).any { it.route == route })
        }
    }

    @Test fun autoIsAValidLayerDefaultButSessionBypassIsNot() {
        assertTrue("auto" in PermissionModeOptions.persistable)
        assertFalse("bypassPermissions" in PermissionModeOptions.persistable)
        val command = permissionSettingsCommands("project", JSONObject(), JSONObject().put("defaultMode", "auto"))
            .single() as ClientCommand.SetDefaultPermissionMode
        assertEquals("auto", command.mode)
        assertThrows(IllegalArgumentException::class.java) {
            permissionSettingsCommands("project", JSONObject(), JSONObject().put("defaultMode", "bypassPermissions"))
        }
    }
    @Test fun advancedProvidersPreserveMetadataButRefuseInlineSecrets() {
        val definition=JSONObject("{\"custom\":{\"type\":\"openai\",\"baseUrl\":\"https://api.example.test/v1\",\"models\":[{\"id\":\"model\",\"metadata\":{\"contextWindowTokens\":32000}}]}}")
        validateProviderDefinitions(definition)
        definition.getJSONObject("custom").put("headers",JSONObject().put("Authorization","fixture"))
        assertThrows(IllegalArgumentException::class.java) { validateProviderDefinitions(definition) }
    }
    @Test fun overriddenProviderAddressCannotHideEmbeddedCredentials() {
        for (base in listOf("https://user:fixture-hidden@example.test", "https://fixture-hidden@host invalid")) {
            val source = """{"p":{"type":"openai","baseUrl":"$base","models":["m"],
                "connections":[{"id":"regional","baseUrl":"https://example.test/v1"}]}}"""
            val entry = parseProviderImport(source, JSONObject()).entries.single()
            assertNotNull(entry.error)
            assertFalse(entry.error!!.contains("fixture-hidden"))
            assertThrows(IllegalArgumentException::class.java) { mergeProviderImport(JSONObject(), listOf(entry)) }
        }
    }

    @Test fun providerReferencesRoundTripButInlineConnectionSecretsStayOut() {
        val source = """{"p":{"type":"openai","baseUrl":"https://example.test/v1","models":["m"],
            "apiKeyEnv":"PROVIDER_KEY","credentialIds":["acct1","acct2"],
            "connections":[{"id":"regional","credentialIds":["acct3"],"apiKeyEnv":"REGIONAL_KEY"}]}}"""
        val parsed = parseProviderImport(source, JSONObject())
        assertNull(parsed.entries.single().error)
        val saved = mergeProviderImport(JSONObject(), parsed.entries).getJSONObject("p")
        assertEquals("PROVIDER_KEY", saved.getString("apiKeyEnv"))
        assertEquals("acct3", saved.getJSONArray("connections").getJSONObject(0).getJSONArray("credentialIds").getString(0))
        fun withConnection(field: String, value: Any): String {
            val document = JSONObject(source)
            document.getJSONObject("p").getJSONArray("connections").getJSONObject(0).put(field, value)
            return document.toString()
        }
        for (invalid in listOf(
            source.replace("acct2", " acct1 "),
            withConnection("apiKeyEnv", "not an env reference"),
            withConnection("apiToken", "fixture-hidden"),
            withConnection("credentialIds", org.json.JSONArray()),
            withConnection("headers", JSONObject().put("Authorization", "fixture-hidden")),
            withConnection("custom", JSONObject().put("apiKeyEnv", "MISPLACED")),
        )) {
            val result = parseProviderImport(invalid, JSONObject())
            assertNotNull(result.entries.single().error)
            assertFalse(result.entries.single().error!!.contains("fixture-hidden"))
            assertThrows(IllegalArgumentException::class.java) { mergeProviderImport(JSONObject(), result.entries) }
        }
    }

    @Test fun mcpNewServersNeverReplaceExistingEntriesAndExplicitRejectionWins() {
        val config = JSONObject().put("command", "demo")
        assertTrue(mcpSavePayload("project", " demo ", null, config).getBoolean("create_only"))
        assertTrue(mcpSavePayload("project", "demo", "other", config).getBoolean("create_only"))
        assertFalse(mcpSavePayload("project", "demo", "demo", config).getBoolean("create_only"))
        val approval = JSONObject("""{"enable_all_project_servers":true,"disabled_servers":["demo"]}""")
        val denied = mcpProjectAccess(approval, "demo")
        assertFalse(denied.allowed)
        assertFalse(denied.permits("clear"))
        assertFalse(denied.permits("approve_all"))
        assertTrue(denied.permits("approve"))
        assertTrue(denied.permits("reject"))
        assertTrue(mcpProjectAccess(approval, "other").allowed)
        assertFalse(mcpProjectAccess(JSONObject(), "new").allowed)
        approval.put("enable_all_project_servers", false)
        assertTrue(mcpProjectAccess(approval, "demo").permits("clear"))
    }

    @Test fun mcpApprovalCollisionsAndDeleteConfirmationsStayBoundToTheirSource() {
        val access = mcpProjectAccess(JSONObject(), "my.server", listOf("my.server", "my_server"))
        assertTrue(access.collision)
        for (decision in listOf("approve", "reject", "clear", "approve_all")) assertFalse(access.permits(decision))
        assertFalse(mcpProjectAccess(JSONObject(), "plugin:x", listOf("plugin:x", "plugin_x")).collision)
        assertEquals("claude_ai_name", mcpApprovalName("claude.ai  name___"))
        assertEquals("a_b", mcpApprovalName("a😀b"))
        val row = JSONObject().put("scope", "project").put("revision_sha256", "r1")
            .put("raw_json", """{"mcpServers":{"demo":{"command":"echo"}}}""")
        val catalog = JSONObject().put("scopes", org.json.JSONArray().put(row)).toString()
        val state = SettingsEngineBridge.State(connected = true, generation = 7, catalogs = mapOf("mcp" to catalog))
        assertFalse(state.canEditMcpApproval())
        assertTrue(state.copy(snapshot = snapshot()).canEditMcpApproval())
        assertFalse(state.copy(snapshot = snapshot(locked = listOf("enabledMcpjsonServers"))).canEditMcpApproval())
        val removal = McpRemoval(7, "project", "demo", "r1")
        assertTrue(removal.matches(state, "project", "demo"))
        assertFalse(removal.matches(state.copy(generation = 8), "project", "demo"))
        assertFalse(removal.matches(state, "user", "demo"))
        assertFalse(removal.matches(state, "project", "other"))
        assertFalse(removal.copy(revision = "stale").matches(state, "project", "demo"))
    }

    @Test fun unresolvedMcpLinksDoNotGrantReplacementOfATypedName() {
        val rows = listOf("user", "project").map { scope ->
            JSONObject().put("scope", scope).put("raw_json", """{"mcpServers":{"shared":{"command":"echo"}}}""")
        }
        val missing = runCatching { resolveMcpDeepLinkSelection(rows, "missing", "user") }.getOrNull()
        val ambiguous = runCatching { resolveMcpDeepLinkSelection(rows, "shared", null) }.getOrNull()
        for (selection in listOf(missing, ambiguous)) {
            assertNull(selection)
            assertTrue(mcpSavePayload("user", "shared", selection?.name, JSONObject()).getBoolean("create_only"))
        }
        val resolved = resolveMcpDeepLinkSelection(rows, "shared", "project")
        assertEquals("project", resolved.scope)
        assertFalse(mcpSavePayload("project", "shared", resolved.name, JSONObject()).getBoolean("create_only"))
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun disablingAutomaticApprovalWritesOnlyLocalFlagAndRefreshesMcp() = runTest {
        val source = SettingsSource()
        val bridge = SettingsEngineBridge()
        backgroundScope.launch { bridge.bind(source) }
        runCurrent()
        bridge.accept(snapshot(locked = listOf("enabledMcpjsonServers")))
        assertTrue(runCatching { bridge.disableAutomaticMcpApproval() }.isFailure)
        bridge.accept(snapshot())
        bridge.disableAutomaticMcpApproval()
        val write = source.commands.filterIsInstance<ClientCommand.UpdateSettings>().single()
        assertEquals(com.lingxi.code.bindings.client.WritableScopeDto.LOCAL, write.destination)
        assertEquals("""{"enableAllProjectMcpServers":false}""", write.patchJson)
        assertEquals("get_snapshot", (source.commands.last() as ClientCommand.McpAdmin).command.action)
    }

    @Test fun desktopGroupsAndSearchRemainReachable() {
        assertEquals(listOf("Personal", "Models & services", "Coding", "Advanced"), desktopSettingsEntries.map { it.group }.distinct())
        assertEquals(19, desktopSettingsEntries.size)
        assertEquals(SettingsRoutes.CONNECT, searchDesktopSettings("Fakechat").single().route)
        assertFalse(desktopSettingsEntries.any { it.route == SettingsRoutes.FUSION })
        assertEquals(SettingsRoutes.CUSTOM_PROVIDERS, searchDesktopSettings(" routing ").single().route)
        assertTrue(searchDesktopSettings("nonexistent-setting").isEmpty())
        assertEquals(desktopSettingsEntries, searchDesktopSettings(""))
    }
    @Test fun managedLockedAndBrokenLayersCannotWrite() {
        val patch = JSONObject("{\"hooks\":{}}")
        assertThrows(IllegalArgumentException::class.java) { validateSettingsPatch(snapshot(),"managed",patch) }
        assertThrows(IllegalArgumentException::class.java) { validateSettingsPatch(snapshot(locked=listOf("hooks")),"user",patch) }
        assertThrows(IllegalArgumentException::class.java) { validateSettingsPatch(snapshot(files="[{\"layer\":\"project\",\"parsed\":false}]"),"project",patch) }
        assertThrows(IllegalArgumentException::class.java) { validateSettingsPatch(snapshot(layers="{}"),"user",patch) }
        validateSettingsPatch(snapshot(),"user",patch)
    }
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun mcpScopeAndOperationAcknowledgementAreIndependentFromSettingsLayers() = runTest {
        val commands = mutableListOf<ClientCommand>()
        val source = object : ConversationSource {
            override val clientEvents = kotlinx.coroutines.flow.MutableSharedFlow<ClientEvent>()
            override suspend fun submitClientCommand(command: ClientCommand) { commands += command }
        }
        val bridge = SettingsEngineBridge()
        backgroundScope.launch { bridge.bind(source) }; runCurrent()
        bridge.admin("mcp","save_server",scope="project",revision="original",payload="{}")
        val command = commands.last() as ClientCommand.McpAdmin
        assertEquals("project",command.command.scope)
        assertEquals("original",command.command.revision)
        val id = bridge.state.value.pending!!
        bridge.accept(ClientEvent.ConfigurationOperation(com.lingxi.code.bindings.client.ConfigurationDomainDto.MCP,id,
            com.lingxi.code.bindings.client.ConfigurationOperationStatusDto.STARTED,com.lingxi.code.bindings.client.ConfigurationEffectDto.NOT_APPLICABLE,null,null))
        assertEquals(id,bridge.state.value.pending)
        bridge.accept(ClientEvent.ConfigurationOperation(com.lingxi.code.bindings.client.ConfigurationDomainDto.MCP,id,
            com.lingxi.code.bindings.client.ConfigurationOperationStatusDto.SUCCEEDED,com.lingxi.code.bindings.client.ConfigurationEffectDto.APPLIED,"Saved",null))
        assertNull(bridge.state.value.pending)
        assertTrue(bridge.state.value.notice!!.contains("SUCCEEDED"))
    }
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun inFlightSaveCannotRefreshOrMutateReplacementSource() = runTest {
        val bridge = SettingsEngineBridge()
        val gate = CompletableDeferred<Unit>()
        val old = object : ConversationSource {
            override val clientEvents = kotlinx.coroutines.flow.MutableSharedFlow<ClientEvent>()
            override suspend fun submitClientCommand(command: ClientCommand) { if (command is ClientCommand.UpdateSettings) gate.await() }
        }
        val commands = mutableListOf<ClientCommand>()
        val next = object : ConversationSource {
            override val clientEvents = kotlinx.coroutines.flow.MutableSharedFlow<ClientEvent>()
            override suspend fun submitClientCommand(command: ClientCommand) { commands += command } }
        val oldBinding = backgroundScope.launch { bridge.bind(old) }; runCurrent()
        assertTrue(bridge.state.value.connected)
        bridge.accept(snapshot())
        val write = launch { runCatching { bridge.update("user",JSONObject("{\"enabledTools\":[\"Read\"]}")) } }; runCurrent()
        assertEquals("Waiting for engine confirmation…",bridge.state.value.notice)
        oldBinding.cancel(); runCurrent()
        backgroundScope.launch { bridge.bind(next) }; runCurrent()
        val before = bridge.state.value
        val commandCount = commands.size
        gate.complete(Unit); write.join()
        assertEquals(commandCount, commands.size)
        assertEquals(before,bridge.state.value)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test fun agentsAndDiagnosticsFollowTheCurrentEngineOnly() = runTest {
        val source = SettingsSource()
        val bridge = SettingsEngineBridge()
        val binding = backgroundScope.launch { bridge.bind(source) }
        runCurrent()
        bridge.refreshAgents()
        bridge.refreshDiagnostics()
        assertEquals(listOf(
            ClientCommand.RefreshListings(listOf(ListingKindDto.AGENTS)),
            ClientCommand.RefreshListings(listOf(ListingKindDto.STATUS, ListingKindDto.DOCTOR, ListingKindDto.SETTINGS)),
        ), source.commands.takeLast(2))
        val agent = AgentDto("reviewer", "Review changes", listOf("Read", "Grep"))
        val status = StatusSnapshotDto("session", "model", null, 3u, 0.25, 11uL, 4uL, 1u, 2u, 4u, 1u, "start", "/project", "OK", null)
        val doctor = DoctorReportDto(listOf(DoctorCheckDto("config", CheckStatusDto.WARN, "check")), DoctorSummaryDto(0u, 1u, 0u))
        assertNull(bridge.state.value.agents)
        source.clientEvents.emit(ClientEvent.Agents(listOf(agent, AgentDto("Fusion", "", emptyList()))))
        source.clientEvents.emit(ClientEvent.StatusSnapshot(status))
        source.clientEvents.emit(ClientEvent.DoctorReport(doctor))
        runCurrent()
        assertEquals(listOf(agent), bridge.state.value.agents)
        assertEquals(status, bridge.state.value.status)
        assertEquals(doctor, bridge.state.value.doctor)
        source.clientEvents.emit(ClientEvent.Agents(emptyList()))
        runCurrent()
        assertEquals(emptyList<AgentDto>(), bridge.state.value.agents)
        binding.cancelAndJoin()
        backgroundScope.launch { bridge.bind(SettingsSource()) }
        runCurrent()
        assertNull(bridge.state.value.status)
        assertNull(bridge.state.value.doctor)
        assertNull(bridge.state.value.agents)
    }

    private class SettingsSource(
        private val onCommand: suspend SettingsSource.(ClientCommand) -> Unit = {},
    ) : ConversationSource {
        override val clientEvents = MutableSharedFlow<ClientEvent>()
        val commands = mutableListOf<ClientCommand>()
        override suspend fun submitClientCommand(command: ClientCommand) {
            commands += command
            onCommand(command)
        }
    }

    // 项目层写到哪个目录，判据只能落在引擎回传的 files_json 上：project_dir 由引擎
    // 进程启动时的 cwd 定死，客户端的「当前项目」状态可能已经指向别处。
    @Test fun projectDirectoryComesFromTheEngineReportedProjectLayerPath() {
        val files = "[" +
            "{\"layer\":\"user\",\"path\":\"/home/me/.lingxi/settings.json\"}," +
            "{\"layer\":\"project\",\"path\":\"/home/me/work/engine-answer/.lingxi/settings.json\"}," +
            "{\"layer\":\"local\",\"path\":\"/home/me/work/engine-answer/.lingxi/settings.local.json\"}]"
        assertEquals("/home/me/work/engine-answer", projectDirectoryFromFiles(files, ".lingxi"))
        assertEquals("engine-answer", projectDisplayName("/home/me/work/engine-answer"))
    }

    @Test fun projectDirectoryUsesTheResolvedBrandConfigDirectory() {
        val files = "[{\"layer\":\"project\",\"path\":\"/home/atlas/projects/demo/.atlas/settings.json\"}]"
        assertEquals("/home/atlas/projects/demo", projectDirectoryFromFiles(files, ".atlas"))
        assertNull(projectDirectoryFromFiles(files, ".lingxi"))
        assertNull(projectDirectoryFromFiles(files, "../.atlas"))
        assertNull(projectDirectoryFromFiles(files, "nested/.atlas"))
    }

    // 后缀对不上时必须返回 null 而不是猜一个目录出来 —— 指着 B 写 A 比不显示更糟。
    @Test fun projectDirectoryRefusesToGuessWhenThePathDoesNotMatch() {
        assertNull(projectDirectoryFromFiles(null, ".lingxi"))
        assertNull(projectDirectoryFromFiles("[]", ".lingxi"))
        assertNull(projectDirectoryFromFiles("not json", ".lingxi"))
        assertNull(projectDirectoryFromFiles("[{\"layer\":\"user\",\"path\":\"/home/me/.lingxi/settings.json\"}]", ".lingxi"))
        for (path in listOf("/work/proj/settings.json", "/work/proj/.claude/settings.json", "/work/proj/.lingxi/settings.local.json", "settings.json")) {
            assertNull("must not guess a project from $path", projectDirectoryFromFiles("[{\"layer\":\"project\",\"path\":\"$path\"}]", ".lingxi"))
        }
    }

    private fun providers(json: String) = JSONObject(json)

    /** The historical single-connection shape must keep validating unchanged. */
    @Test
    fun flatProviderStillValidates() {
        validateProviderDefinitions(providers("""
            {"p":{"type":"openai","baseUrl":"https://x.example.com/v1","models":[{"id":"m"}]}}
        """.trimIndent()))
    }

    /**
     * A provider reachable several ways carries baseUrl/models on its
     * CONNECTIONS. Requiring them of the provider row rejected the whole config.
     */
    @Test
    fun multiConnectionProviderValidates() {
        validateProviderDefinitions(providers("""
            {"deepseek":{"type":"openai","models":[{"id":"deepseek-flash"}],
              "connections":[
                {"id":"intl","baseUrl":"https://api.deepseek.test"},
                {"id":"cn","baseUrl":"https://cn.deepseek.test/v1"}],
              "fallback":{"on":["rate_limit","auth"]}}}
        """.trimIndent()))
    }

    /** Each connection is checked as the flat provider it desugars to. */
    @Test
    fun aBrokenConnectionIsRejectedEvenWhenSiblingsAreValid() {
        assertThrows(IllegalArgumentException::class.java) {
            validateProviderDefinitions(providers("""
                {"p":{"type":"openai","models":[{"id":"m"}],
                  "connections":[{"id":"good","baseUrl":"https://good.test/v1"},{"id":"bad"}]}}
            """.trimIndent()))
        }
    }

    /** An id with a reference separator would produce an unroutable model ref. */
    @Test
    fun connectionIdsRejectReferenceSeparators() {
        for (bad in listOf("a/b", "a:b", "a#b")) {
            assertThrows(IllegalArgumentException::class.java) {
                validateProviderDefinitions(providers("""
                    {"p":{"type":"openai","baseUrl":"https://x.test/v1","models":[{"id":"m"}],
                      "connections":[{"id":"$bad"}]}}
                """.trimIndent()))
            }
        }
    }

    /** Two rows with one id would desugar to two profiles sharing a name. */
    @Test
    fun duplicateConnectionIdsAreRejected() {
        assertThrows(IllegalArgumentException::class.java) {
            validateProviderDefinitions(providers("""
                {"p":{"type":"openai","baseUrl":"https://x.test/v1","models":[{"id":"m"}],
                  "connections":[{"id":"a"},{"id":"a"}]}}
            """.trimIndent()))
        }
    }

    /** An empty list must be rejected rather than read as "no connections". */
    @Test
    fun emptyConnectionsArrayIsRejected() {
        assertThrows(IllegalArgumentException::class.java) {
            validateProviderDefinitions(providers("""
                {"p":{"type":"openai","baseUrl":"https://x.test/v1","models":[{"id":"m"}],"connections":[]}}
            """.trimIndent()))
        }
    }

    /** A typo in a trigger silently disables failover, so it must be named. */
    @Test
    fun unknownFallbackTriggerIsRejected() {
        assertThrows(IllegalArgumentException::class.java) {
            validateProviderDefinitions(providers("""
                {"p":{"type":"openai","baseUrl":"https://x.test/v1","models":[{"id":"m"}],
                  "connections":[{"id":"a"}],"fallback":{"on":["rate_limits"]}}}
            """.trimIndent()))
        }
    }

    /** A non-object `fallback` used to pass here and fail in the engine. */
    @Test
    fun nonObjectFallbackIsRejected() {
        assertThrows(IllegalArgumentException::class.java) {
            validateProviderDefinitions(providers("""
                {"p":{"type":"openai","baseUrl":"https://x.test/v1","models":[{"id":"m"}],
                  "connections":[{"id":"a"}],"fallback":"rate_limit"}}
            """.trimIndent()))
        }
    }

    /** `fallback` is real on a provider without `connections` too. */

}
