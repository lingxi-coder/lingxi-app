package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ControlDisabledReasonDto
import com.lingxi.code.bindings.client.ConversationControlsDto
import com.lingxi.code.bindings.client.PermissionControlStateDto
import com.lingxi.code.bindings.client.ReasoningControlSpecDto
import com.lingxi.code.bindings.client.ReasoningControlStateDto
import com.lingxi.code.bindings.client.ReasoningOptionDto
import com.lingxi.code.bindings.client.ReasoningSelectionDto
import com.lingxi.code.bindings.client.ErrorKindDto
import com.lingxi.code.model.CatalogModelDetails
import com.lingxi.code.model.EngineModelCatalog
import com.lingxi.code.model.EngineModelState
import com.lingxi.code.settings.commandForSelection
import com.lingxi.code.bindings.client.NativeProactivityControlStateDto
import com.lingxi.code.model.Message
import com.lingxi.code.model.ModelProviderStatus
import com.lingxi.code.model.ModelMetadata
import com.lingxi.code.model.ReasoningControl
import com.lingxi.code.model.ConnStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * SHIP-BLOCKER #2 coverage: the OUT-OF-BAND model-state path that drives the
 * picker from the engine's REAL `ModelList` / `ModelChanged` instead of the
 * branded `lx-*` mock catalog.
 *
 * Three pure layers, none of which build a native engine (`buildAndroidEngine`
 * is never touched):
 *  - [reduceModelEvent]      — folds one [ClientEvent] into [EngineModelState].
 *  - [EngineModelCatalog]    — turns real wire ids into friendly picker rows.
 *  - [ChatViewModel.applyModelState] — reflects the engine state into [ChatState].
 *
 * The fixtures only CONSTRUCT generated UniFFI data classes (no exported call),
 * so no `.so` is loaded.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ModelStateTest {

    private val dispatcher = UnconfinedTestDispatcher()

    @Before fun setMain() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() = Dispatchers.resetMain()

    // --- reduceModelEvent: ModelList --------------------------------------

    @Test
    fun modelList_replacesCatalog_andAdoptsCurrent() {
        val next = reduceModelEvent(
            EngineModelState(),
            ClientEvent.ModelList(currentModelSource = null,
                models = listOf("claude-opus-4-20250514", "claude-sonnet-4-20250514"),
                current = "claude-sonnet-4-20250514",
                details = emptyList(),
            ),
        )
        assertEquals(listOf("claude-opus-4-20250514", "claude-sonnet-4-20250514"), next.available)
        assertEquals("claude-sonnet-4-20250514", next.active)
        assertTrue(next.hasCatalog)
    }

    @Test
    fun modelList_replacesAPriorCatalog_wholesale() {
        val prev = EngineModelState(
            available = listOf("old-a", "old-b"),
            active = "old-a",
        )
        val next = reduceModelEvent(
            prev,
            ClientEvent.ModelList(currentModelSource = null,
                models = listOf("claude-haiku-4"),
                current = "claude-haiku-4",
                details = emptyList(),
            ),
        )
        assertEquals(listOf("claude-haiku-4"), next.available)
        assertEquals("claude-haiku-4", next.active)
    }

    // --- reduceModelEvent: ConversationControlsChanged ---------------------

    @Test
    fun proactivityRequiresOptInAndAConfirmedNonPlanSnapshot() {
        val initial = EngineModelState(active = "a/opus")
        val control = NativeProactivityControlStateDto(false, false, false, false, true, "default")
        val base = controlsChanged("a/opus")
        fun snapshot(policy: NativeProactivityControlStateDto, plan: Boolean = false) =
            base.copy(controls = base.controls.copy(proactivity = policy, planActive = plan))
        assertEquals(null, reduceModelEvent(initial, snapshot(control.copy(optInAvailable = false))).proactivity)
        val available = reduceModelEvent(initial, snapshot(control))
        assertEquals(control, available.proactivity)
        assertEquals(null, control.commandForSelection("proactive"))
        assertEquals(com.lingxi.code.bindings.client.ClientCommand.InitializeProactivity(true, null),
            control.commandForSelection("enable"))
        val on = control.copy(optedIn = true, selectorGate = true)
        assertEquals(null, on.commandForSelection("default"))
        assertEquals(null, on.commandForSelection("bypassPermissions"))
        assertEquals(com.lingxi.code.bindings.client.ClientCommand.SetProactivityLevel("proactive", false),
            on.commandForSelection("proactive"))
        assertEquals(null, reduceModelEvent(available, snapshot(on, true)).proactivity)
        assertEquals(null, reduceModelEvent(available, ClientEvent.SessionEnded).proactivity)
    }

    @Test
    fun retainedSessionsKeepIndependentPermissionSnapshots() {
        val initial = EngineModelState(active = "a/opus")
        val snapshot = controlsChanged("a/opus")
        val chat = reduceModelEvent(initial, snapshot)
        val code = reduceModelEvent(initial, ClientEvent.PermissionModeChanged("acceptEdits"))
        assertEquals("auto", chat.effectivePermissionMode)
        assertEquals("acceptEdits", code.effectivePermissionMode)
        assertSame(code, reduceModelEvent(code, controlsChanged("a/other")))
        assertEquals(null, reduceModelEvent(code, ClientEvent.SessionEnded).effectivePermissionMode)
        assertEquals("auto", chat.effectivePermissionMode)
    }

    @Test
    fun controlsChanged_setsEffortForActiveModel() {
        val prev = EngineModelState(available = listOf("a/opus"), active = "a/opus")
        val next = reduceModelEvent(prev, controlsChanged("a/opus", effective = ReasoningSelectionDto.Level("high")))
        val reasoning = next.reasoning!!
        assertEquals("high", reasoning.selection)
        // Automatic and budgets are not levels on the track.
        assertEquals(listOf("low", "high"), reasoning.levels)
        assertTrue(reasoning.editable)
        assertEquals(null, reasoning.disabledReason)
    }

    @Test
    fun planControlFollowsTheSessionSnapshotIndependentlyOfTheModelPicker() {
        val initial = EngineModelState(active = "a/opus")
        assertEquals(null, initial.planActive)
        val planning = reduceModelEvent(initial, controlsChanged("a/opus", planActive = true))
        assertEquals(true, planning.planActive)
        val refreshed = reduceModelEvent(
            planning,
            ClientEvent.ModelList(currentModelSource = null, models = listOf("a/opus"), current = "a/opus", details = emptyList()),
        )
        assertEquals(true, refreshed.planActive)
        assertSame(refreshed, reduceModelEvent(refreshed, controlsChanged("a/other")))
        val closed = reduceModelEvent(refreshed, controlsChanged("a/opus", planActive = false))
        assertEquals(false, closed.planActive)
        assertEquals(planning.reasoning, closed.reasoning)
    }

    private fun planToolResult(tool: String, failed: Boolean = false) = ClientEvent.ToolUseResult(
        id = "call-$tool", tool = tool, resultJson = "{}", isError = failed, display = currentToolDisplayFixture(),
    )

    @Test
    fun successfulPlanToolsRefreshOnlyTheOwningMainOrSideSnapshot() = runTest {
        val states = mutableMapOf("main" to false, "side" to false)
        val models = states.mapValues { EngineModelState(active = "a/opus", planActive = false) }.toMutableMap()
        val requests = mutableListOf<String>()
        val refreshers = states.keys.associateWith { owner ->
            PlanControlsRefresh(this, { owner }) { command ->
                assertSame(ClientCommand.GetConversationControls, command)
                requests += owner
                models[owner] = reduceModelEvent(
                    models.getValue(owner), controlsChanged("a/opus", planActive = states.getValue(owner)),
                )
            }
        }
        for ((owner, refresh) in refreshers) {
            states[owner] = true
            refresh.onEvent(planToolResult("EnterPlanMode"))
            runCurrent()
            assertEquals(true, models.getValue(owner).planActive)
            assertEquals(false, models.getValue(if (owner == "main") "side" else "main").planActive)
            refresh.onEvent(planToolResult("ExitPlanMode", failed = true))
            refresh.onEvent(planToolResult("Read"))
            runCurrent()
            assertEquals(true, models.getValue(owner).planActive)
            states[owner] = false
            refresh.onEvent(planToolResult("ExitPlanMode"))
            runCurrent()
            assertEquals(false, models.getValue(owner).planActive)
        }
        assertEquals(listOf("main", "main", "side", "side"), requests)
    }

    @Test
    fun delayedPlanToolRefreshCannotQueryAReplacementSession() = runTest {
        var owner: String? = "first"
        var requests = 0
        val refresh = PlanControlsRefresh(this, { owner }) { requests++ }
        refresh.onEvent(planToolResult("EnterPlanMode"))
        owner = "next"
        runCurrent()
        refresh.onEvent(planToolResult("ExitPlanMode"))
        owner = null
        runCurrent()
        assertEquals(0, requests)
    }

    @Test
    fun controlsChanged_forAnotherModel_isIgnored() {
        val prev = EngineModelState(available = listOf("a/opus", "a/haiku"), active = "a/opus")
        val next = reduceModelEvent(prev, controlsChanged("a/haiku"))
        assertSame(prev, next)
    }

    @Test
    fun modelChanged_dropsTheOldModelsEffort_andModelListKeepsIt() {
        val withEffort = reduceModelEvent(
            EngineModelState(available = listOf("a/opus", "a/haiku"), active = "a/opus"),
            controlsChanged("a/opus"),
        )
        val relisted = reduceModelEvent(
            withEffort,
            ClientEvent.ModelList(currentModelSource = null, models = listOf("a/opus", "a/haiku"), current = "a/opus", details = emptyList()),
        )
        assertEquals(withEffort.reasoning, relisted.reasoning)
        val switched = reduceModelEvent(relisted, ClientEvent.ModelChanged(modelSource = null, model = "a/haiku"))
        assertEquals(null, switched.reasoning)
    }

    @Test
    fun reasoningIds_roundTripToTheWireSelection() {
        listOf(
            ReasoningSelectionDto.Automatic,
            ReasoningSelectionDto.Disabled,
            ReasoningSelectionDto.Enabled,
            ReasoningSelectionDto.Level("xhigh"),
            ReasoningSelectionDto.TokenBudget(4096uL),
        ).forEach { selection ->
            assertEquals(selection, ReasoningControl.selection(ReasoningControl.id(selection)))
        }
    }

    @Test
    fun lockedControl_carriesTheEngineReason() {
        val prev = EngineModelState(available = listOf("a/opus"), active = "a/opus")
        val next = reduceModelEvent(
            prev,
            controlsChanged("a/opus", editable = false, disabledReason = ControlDisabledReasonDto("forced", "Always on")),
        )
        assertFalse(next.reasoning!!.editable)
        assertEquals("Always on", next.reasoning!!.disabledReason)
    }

    // --- reduceModelEvent: ModelChanged -----------------------------------

    @Test
    fun modelChanged_swapsActive_keepingCatalog() {
        val prev = EngineModelState(
            available = listOf("claude-opus-4", "claude-sonnet-4"),
            active = "claude-opus-4",
        )
        val next = reduceModelEvent(prev, ClientEvent.ModelChanged(modelSource = null, model = "claude-sonnet-4"))
        assertEquals(prev.available, next.available) // catalog untouched
        assertEquals("claude-sonnet-4", next.active)
    }

    @Test
    fun modelChanged_beforeAnyList_leavesCatalogEmpty() {
        val next = reduceModelEvent(EngineModelState(), ClientEvent.ModelChanged(modelSource = null, model = "claude-opus-4"))
        assertEquals("claude-opus-4", next.active)
        assertFalse(next.hasCatalog) // a changed-without-list still has no catalog
    }

    // --- reduceModelEvent: non-model events are inert ---------------------

    @Test
    fun nonModelEvent_returnsPrevUnchanged_identity() {
        val prev = EngineModelState(available = listOf("claude-opus-4"), active = "claude-opus-4")
        // TextDelta / Error / TurnStarted must NOT disturb the model state.
        assertSame(prev, reduceModelEvent(prev, ClientEvent.TextDelta("hi".toClientTextDto())))
        assertSame(prev, reduceModelEvent(prev, ClientEvent.TurnStarted(turnId = null)))
        assertSame(
            prev,
            reduceModelEvent(prev, ClientEvent.Error(kind = ErrorKindDto.TRANSPORT, message = "x".toClientTextDto())),
        )
    }

    // --- EngineModelCatalog: ids -> friendly rows (id IS the wire id) -----

    @Test
    fun options_preserveWireId_verbatim() {
        val ids = listOf(
            "anthropic/claude-opus-4-20250514",
            "openrouter/anthropic/claude-3-5-sonnet-latest",
        )
        val opts = EngineModelCatalog.options(ids)
        // ModelOption.id MUST remain the complete qualified ref (SetModel sends it).
        assertEquals(ids, opts.map { it.id })
        assertEquals(listOf("anthropic", "openrouter"), opts.map { it.providerId })
        assertEquals(
            listOf("claude-opus-4-20250514", "anthropic/claude-3-5-sonnet-latest"),
            opts.map { it.desc },
        )
    }

    @Test
    fun options_emptyForEmptyIds() {
        assertTrue(EngineModelCatalog.options(emptyList()).isEmpty())
    }

    @Test
    fun displayName_dropsDateStamp_andTitleCases() {
        assertEquals("Claude Opus 4", EngineModelCatalog.displayName("claude-opus-4-20250514"))
        assertEquals("Claude Sonnet 4", EngineModelCatalog.displayName("claude-sonnet-4-20250514"))
        assertEquals("GPT 5.2", EngineModelCatalog.displayName("openai/gpt-5.2"))
        assertEquals("DeepSeek V3.2", EngineModelCatalog.displayName("deepseek/deepseek-v3.2"))
        assertEquals("Kimi K3", EngineModelCatalog.displayName("kimi/kimi-k3"))
    }

    @Test
    fun displayName_unknownShape_stillRenders_neverBlank() {
        // An unfamiliar id is title-cased segment-by-segment — never blank.
        assertEquals("GPT Ish Model", EngineModelCatalog.displayName("gpt-ish-model"))
        // A single-token id with no recognizable shape still renders (capitalized).
        assertEquals("Mymodel", EngineModelCatalog.displayName("mymodel"))
    }

    @Test
    fun providerDisplayName_hasStableBrands_andCustomFallback() {
        assertEquals("OpenAI", EngineModelCatalog.providerDisplayName("openai"))
        assertEquals("DeepSeek", EngineModelCatalog.providerDisplayName("deepseek"))
        assertEquals("Kimi", EngineModelCatalog.providerDisplayName("kimi"))
        assertEquals("Kimi Code", EngineModelCatalog.providerDisplayName("kimi-code"))
        assertEquals("GitHub Copilot", EngineModelCatalog.providerDisplayName("github-copilot"))
        assertEquals("Team Proxy", EngineModelCatalog.providerDisplayName("team-proxy"))
    }

    @Test
    fun groups_onlyIncomingCuratedModels_preservingProviderAndModelOrder() {
        val ids = listOf(
            "openai/gpt-5.2",
            "anthropic/claude-sonnet-4-5-20250929",
            "openai/o3",
            "deepseek/deepseek-v3.2",
        )
        val groups = EngineModelCatalog.groups(EngineModelCatalog.options(ids))

        assertEquals(listOf("openai", "anthropic", "deepseek"), groups.map { it.id })
        assertEquals(listOf("OpenAI", "Anthropic", "DeepSeek"), groups.map { it.name })
        assertEquals(
            listOf("openai/gpt-5.2", "openai/o3"),
            groups.first().models.map { it.id },
        )
        assertEquals(ids.toSet(), groups.flatMap { it.models }.map { it.id }.toSet())
        assertEquals(ids.size, groups.sumOf { it.models.size })
    }

    @Test
    fun sameRequestModelFromDifferentProviders_remainsDistinctAndSelectable() {
        val ids = listOf("openai/gpt-5.2", "openrouter/gpt-5.2")
        val groups = EngineModelCatalog.groups(EngineModelCatalog.options(ids))

        assertEquals(2, groups.size)
        assertEquals(ids, groups.flatMap { it.models }.map { it.id })
        assertEquals(listOf("GPT 5.2", "GPT 5.2"), groups.flatMap { it.models }.map { it.name })
    }

    @Test
    fun curatedModelMetadata_exposesThinkingContextAndPublishedSize() {
        val options = EngineModelCatalog.options(
            listOf(
                "deepseek/deepseek-flash",
                "anthropic/claude-sonnet-5",
                "openrouter/openrouter/auto",
            ),
            detailsByReference = mapOf(
                "deepseek/deepseek-flash" to testDetails(
                    reference = "deepseek/deepseek-flash",
                    providerId = "deepseek",
                    displayName = "DeepSeek V4.1 Flash",
                    thinking = "Thinking",
                    contextWindow = "1M 上下文",
                    capabilities = "工具",
                ),
                "anthropic/claude-sonnet-5" to testDetails(
                    reference = "anthropic/claude-sonnet-5",
                    providerId = "anthropic",
                    displayName = "Claude Sonnet 5",
                    thinking = "自适应 Thinking",
                    contextWindow = "1M 上下文",
                    pricing = "价格未提供",
                ),
                "openrouter/openrouter/auto" to testDetails(
                    reference = "openrouter/openrouter/auto",
                    providerId = "openrouter",
                    displayName = "OpenRouter Auto",
                    providerLabel = "OpenRouter",
                    thinking = "动态路由",
                    contextWindow = "规格随实际模型",
                ),
            ),
        )

        assertEquals("Thinking", options[0].metadata.thinking)
        assertEquals("1M 上下文", options[0].metadata.contextWindow)
        assertEquals("DeepSeek V4.1 Flash", options[0].name)

        assertEquals("自适应 Thinking", options[1].metadata.thinking)
        assertEquals("1M 上下文", options[1].metadata.contextWindow)
        assertEquals("Claude Sonnet 5", options[1].name)

        assertEquals("动态路由", options[2].metadata.thinking)
        assertEquals("规格随实际模型", options[2].metadata.contextWindow)
        assertEquals("OpenRouter", options[2].providerName)
    }

    @Test
    fun filter_matchesModelProviderWireIdAndMetadata() {
        val options = EngineModelCatalog.options(
            listOf(
                "deepseek/deepseek-flash",
                "anthropic/claude-sonnet-5",
                "openrouter/openrouter/auto",
            ),
            detailsByReference = mapOf(
                "deepseek/deepseek-flash" to testDetails(
                    reference = "deepseek/deepseek-flash",
                    providerId = "deepseek",
                    displayName = "DeepSeek V4.1 Flash",
                    providerLabel = "DeepSeek",
                    description = "Current DeepSeek fast model",
                    thinking = "Thinking",
                    contextWindow = "1M 上下文",
                ),
                "anthropic/claude-sonnet-5" to testDetails(
                    reference = "anthropic/claude-sonnet-5",
                    providerId = "anthropic",
                    displayName = "Claude Sonnet 5",
                    providerLabel = "Anthropic",
                    description = "Claude API default",
                    thinking = "自适应 Thinking",
                ),
                "openrouter/openrouter/auto" to testDetails(
                    reference = "openrouter/openrouter/auto",
                    providerId = "openrouter",
                    displayName = "OpenRouter Auto",
                    providerLabel = "OpenRouter",
                    description = "Dynamic router",
                    thinking = "动态路由",
                ),
            ),
        )

        assertEquals(
            listOf("deepseek/deepseek-flash"),
            EngineModelCatalog.filter(options, "1M 上下文").map { it.id },
        )
        assertEquals(
            listOf("anthropic/claude-sonnet-5"),
            EngineModelCatalog.filter(options, "Anthropic").map { it.id },
        )
        assertEquals(
            listOf("deepseek/deepseek-flash", "anthropic/claude-sonnet-5"),
            EngineModelCatalog.filter(options, "thinking").map { it.id },
        )
        assertEquals(options, EngineModelCatalog.filter(options, "  "))
    }

    @Test
    fun recents_returnRememberedModelsInRecencyOrder_droppingOnesTheEngineNoLongerOffers() {
        val options = EngineModelCatalog.options(
            listOf(
                "deepseek/deepseek-flash",
                "anthropic/claude-sonnet-5",
                "openrouter/openrouter/auto",
            ),
        )

        // Recency order wins over catalog order.
        assertEquals(
            listOf("anthropic/claude-sonnet-5", "deepseek/deepseek-flash"),
            EngineModelCatalog.recents(
                options,
                listOf("anthropic/claude-sonnet-5", "deepseek/deepseek-flash"),
            ).map { it.id },
        )
        // A remembered model whose provider is gone must not become a row that
        // cannot be selected.
        assertEquals(
            listOf("anthropic/claude-sonnet-5"),
            EngineModelCatalog.recents(
                options,
                listOf("kimi/kimi-k3", "anthropic/claude-sonnet-5"),
            ).map { it.id },
        )
        assertEquals(emptyList<String>(), EngineModelCatalog.recents(options, emptyList()).map { it.id })
        assertEquals(emptyList<String>(), EngineModelCatalog.recents(emptyList(), listOf("a/b")).map { it.id })
    }

    /**
     * The picker filters before it groups, and the recents group is built from
     * the SAME filtered list — so a search that excludes a model must drop it
     * from both places, not leave it pinned at the top.
     */
    @Test
    fun recents_areBuiltFromTheFilteredList_soSearchHidesThemToo() {
        val options = EngineModelCatalog.options(
            listOf("deepseek/deepseek-flash", "anthropic/claude-sonnet-5"),
        )
        val remembered = listOf("deepseek/deepseek-flash", "anthropic/claude-sonnet-5")

        val filtered = EngineModelCatalog.filter(options, "sonnet")
        assertEquals(
            listOf("anthropic/claude-sonnet-5"),
            EngineModelCatalog.recents(filtered, remembered).map { it.id },
        )
    }

    @Test
    fun providerStatus_prefersEnabledProfile_andOnlyConfiguredOrConnectedAreSelectable() {
        val statuses = listOf(
            ModelProviderStatus(
                profileId = "deepseek",
                settingsId = "disabled",
                name = "DeepSeek",
                status = ConnStatus.Connected,
                enabled = false,
                credentialConfigured = true,
            ),
            ModelProviderStatus(
                profileId = "deepseek",
                settingsId = "enabled",
                name = "DeepSeek",
                status = ConnStatus.Configured,
                enabled = true,
                credentialConfigured = true,
            ),
        )

        val resolved = EngineModelCatalog.providerStatus("deepseek", statuses)
        assertEquals("enabled", resolved?.settingsId)
        assertEquals("已配置", resolved?.displayLabel)
        assertTrue(resolved?.canSelect == true)

        assertFalse(
            ModelProviderStatus(
                profileId = "openrouter",
                settingsId = "failed",
                name = "OpenRouter",
                status = ConnStatus.Error,
                enabled = true,
                credentialConfigured = true,
            ).canSelect,
        )
        assertEquals(
            "未配置",
            ModelProviderStatus(
                profileId = "anthropic",
                settingsId = "missing-key",
                name = "Anthropic",
                status = ConnStatus.Idle,
                enabled = true,
                credentialConfigured = false,
            ).displayLabel,
        )
    }

    // --- ChatViewModel.applyModelState integration ------------------------

    /** A source whose model state we can drive; submit/streams are inert. */
    private class FakeModelSource(
        private val models: MutableStateFlow<EngineModelState>,
        private val switchError: Throwable? = null,
    ) : ConversationSource {
        val setModelCalls = mutableListOf<String>()
        val fastModeCalls = mutableListOf<Boolean>()
        override suspend fun submitClientCommand(command: ClientCommand) {
            if (command is ClientCommand.SetFastMode) {
                fastModeCalls += command.enabled
                switchError?.let { throw it }
            }
        }
        override fun initialMessages(): List<Message> = emptyList()
        override fun submit(text: String): Flow<ReplyEvent> = emptyFlow()
        override val modelState: StateFlow<EngineModelState> = models.asStateFlow()
        override suspend fun setModel(id: String) {
            setModelCalls += id
            switchError?.let { throw it }
        }
    }

    @Test
    fun fastModeUsesConfirmedPreferenceAcrossCatalogRefreshAndRejectsDuplicateChanges() {
        val active = "provider/model"
        val initial = reduceModelEvent(EngineModelState(), ClientEvent.FastModeChanged(true))
        val catalog = reduceModelEvent(initial, ClientEvent.ModelList(listOf(active), active, null, emptyList()))
        assertEquals(true, catalog.fastMode)
        val models = MutableStateFlow(catalog)
        val source = FakeModelSource(models)
        val vm = ChatViewModel(source)
        vm.setFastMode(false)
        assertTrue(source.fastModeCalls.isEmpty())
        val detail = testDetails(active, "provider", "Model").copy(supportsFastMode = true)
        models.value = catalog.copy(details = mapOf(active to detail))
        vm.setFastMode(true)
        vm.setFastMode(false)
        vm.setFastMode(false)
        assertEquals(listOf(false), source.fastModeCalls)
        assertEquals(true, vm.state.value.fastMode)
        assertEquals(false, vm.state.value.pendingFastMode)
        models.value = reduceModelEvent(models.value, ClientEvent.FastModeChanged(false))
        assertEquals(false, vm.state.value.fastMode)
        assertEquals(null, vm.state.value.pendingFastMode)
    }

    @Test
    fun fastModeRejectionKeepsConfirmedValueAndUnlocksPicker() {
        val active = "provider/model"
        val detail = testDetails(active, "provider", "Model").copy(supportsFastMode = true)
        val models = MutableStateFlow(EngineModelState(
            available = listOf(active), active = active, details = mapOf(active to detail), fastMode = false,
        ))
        val vm = ChatViewModel(FakeModelSource(models, IllegalStateException("speed unavailable")))
        vm.setFastMode(true)
        assertEquals("speed unavailable", vm.state.value.error?.message)
        assertEquals(false, vm.state.value.fastMode)
        assertEquals(null, vm.state.value.pendingFastMode)
    }

    @Test
    fun emptyCatalog_staysExplicitlyPending_withoutFakeModels() {
        val vm = ChatViewModel(FakeModelSource(MutableStateFlow(EngineModelState())))
        assertTrue(vm.state.value.availableModels.isEmpty())
        assertEquals(EngineModelCatalog.pending, vm.state.value.model)
    }

    @Test
    fun engineCatalog_drivesPicker_withRealIds_andActiveSelection() {
        val flow = MutableStateFlow(EngineModelState())
        val vm = ChatViewModel(FakeModelSource(flow))

        // The engine reports its real catalog out-of-band (the ListModels reply).
        flow.value = EngineModelState(
            available = listOf(
                "anthropic/claude-opus-4-20250514",
                "anthropic/claude-sonnet-4-20250514",
            ),
            active = "anthropic/claude-sonnet-4-20250514",
        )

        val s = vm.state.value
        assertEquals(
            listOf(
                "anthropic/claude-opus-4-20250514",
                "anthropic/claude-sonnet-4-20250514",
            ),
            s.availableModels.map { it.id },
        )
        // The active row is the engine's qualified id — never a branded mock id.
        assertEquals("anthropic/claude-sonnet-4-20250514", s.model.id)
    }

    @Test
    fun modelChanged_reSelectsActiveRow_fromTheLiveCatalog() {
        val flow = MutableStateFlow(
            EngineModelState(
                available = listOf(
                    "anthropic/claude-opus-4-20250514",
                    "anthropic/claude-sonnet-4-20250514",
                ),
                active = "anthropic/claude-opus-4-20250514",
            ),
        )
        val vm = ChatViewModel(FakeModelSource(flow))
        assertEquals("anthropic/claude-opus-4-20250514", vm.state.value.model.id)

        // The engine confirms a switch (ModelChanged folds into active).
        flow.value = flow.value.copy(active = "anthropic/claude-sonnet-4-20250514")
        assertEquals("anthropic/claude-sonnet-4-20250514", vm.state.value.model.id)
    }

    @Test
    fun activeIdAbsentFromCatalog_fallsBackToFirstRow() {
        val flow = MutableStateFlow(
            EngineModelState(available = listOf("claude-opus-4"), active = "ghost-id"),
        )
        val vm = ChatViewModel(FakeModelSource(flow))
        // A stale/unknown active id must not crash — it selects the first row.
        assertEquals("claude-opus-4", vm.state.value.model.id)
    }

    @Test
    fun selectModel_submitsRealWireId_toEngine() = runTest {
        val flow = MutableStateFlow(
            EngineModelState(
                available = listOf(
                    "anthropic/claude-opus-4-20250514",
                    "anthropic/claude-sonnet-4-20250514",
                ),
                active = "anthropic/claude-opus-4-20250514",
            ),
        )
        val source = FakeModelSource(flow)
        val vm = ChatViewModel(source)

        val sonnet = vm.state.value.availableModels.first {
            it.id == "anthropic/claude-sonnet-4-20250514"
        }
        vm.selectModel(sonnet)

        // The chip remains on the confirmed model until ModelChanged arrives.
        assertEquals("anthropic/claude-opus-4-20250514", vm.state.value.model.id)
        assertEquals(listOf("anthropic/claude-sonnet-4-20250514"), source.setModelCalls)
    }

    @Test
    fun rejectedModelSwitch_preservesConfirmedModel_andReportsError() = runTest {
        val flow = MutableStateFlow(EngineModelState(
            available = listOf("provider/old", "provider/new"),
            active = "provider/old",
        ))
        val vm = ChatViewModel(FakeModelSource(flow, IllegalStateException("model unavailable")))
        vm.selectModel(vm.state.value.availableModels.first { it.id == "provider/new" })

        assertEquals("provider/old", vm.state.value.model.id)
        assertEquals("model unavailable", vm.state.value.error?.message)
    }

    private fun testDetails(
        reference: String,
        providerId: String,
        displayName: String,
        providerLabel: String? = null,
        description: String? = null,
        thinking: String? = null,
        capabilities: String? = null,
        contextWindow: String? = null,
        pricing: String? = null,
    ): CatalogModelDetails = CatalogModelDetails(
        reference = reference,
        providerId = providerId,
        providerLabel = providerLabel ?: EngineModelCatalog.providerDisplayName(providerId),
        displayName = displayName,
        modelId = reference.substringAfterLast('/'),
        description = description,
        family = null,
        status = null,
        releaseDate = null,
        lastUpdated = null,
        knowledgeCutoff = null,
        inputModalities = emptyList(),
        outputModalities = emptyList(),
        contextWindowTokens = null,
        maxInputTokens = null,
        maxOutputTokens = null,
        openWeights = null,
        attachments = null,
        temperatureControl = null,
        pricing = null,
        capabilities = emptyList(),
        reasoningOptions = emptyList(),
        reasoningEditable = true,
        reasoningForced = false,
        reasoningDefault = null,
        metadata = ModelMetadata(
            displayName = displayName,
            providerLabel = providerLabel,
            description = description,
            thinking = thinking,
            capabilities = capabilities,
            contextWindow = contextWindow,
            pricing = pricing,
        ),
    )

    private fun controlsChanged(
        model: String,
        effective: ReasoningSelectionDto = ReasoningSelectionDto.Automatic,
        editable: Boolean = true,
        disabledReason: ControlDisabledReasonDto? = null,
        planActive: Boolean = false,
    ) = ClientEvent.ConversationControlsChanged(
        controls = ConversationControlsDto(proactivity = null,
            planActive = planActive,
            qualifiedModel = model,
            permission = PermissionControlStateDto(requested = "auto", effective = "auto", options = emptyList()),
            reasoning = ReasoningControlStateDto(
                requested = effective,
                effective = effective,
                spec = ReasoningControlSpecDto(
                    options = listOf(
                        ReasoningOptionDto(ReasoningSelectionDto.Automatic, true),
                        ReasoningOptionDto(ReasoningSelectionDto.Level("low"), true),
                        ReasoningOptionDto(ReasoningSelectionDto.Level("high"), true),
                        ReasoningOptionDto(ReasoningSelectionDto.TokenBudget(2048uL), false),
                    ),
                    budgetRange = null,
                    providerDefault = ReasoningSelectionDto.Automatic,
                    forcedReasoning = false,
                    editable = editable,
                    disabledReason = disabledReason,
                ),
            ),
        ),
    )
}
