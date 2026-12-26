package com.lingxi.code.settings

import com.lingxi.code.bindings.client.ClientCommand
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
    @Test fun advancedProvidersPreserveMetadataButRefuseInlineSecrets() {
        val definition=JSONObject("{\"custom\":{\"type\":\"openai\",\"baseUrl\":\"https://api.example.test/v1\",\"models\":[{\"id\":\"model\",\"metadata\":{\"contextWindowTokens\":32000}}]}}")
        validateProviderDefinitions(definition)
        definition.getJSONObject("custom").put("headers",JSONObject().put("Authorization","fixture"))
        assertThrows(IllegalArgumentException::class.java) { validateProviderDefinitions(definition) }
    }
    @Test fun desktopGroupsAndSearchRemainReachable() {
        assertEquals(listOf("Personal", "Models & services", "Coding", "Advanced"), desktopSettingsEntries.map { it.group }.distinct())
        assertEquals(17, desktopSettingsEntries.size)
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
