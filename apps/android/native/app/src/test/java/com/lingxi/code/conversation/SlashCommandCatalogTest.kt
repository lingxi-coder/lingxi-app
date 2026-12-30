package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.bindings.client.ListingKindDto
import com.lingxi.code.bindings.client.SlashCommandDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SlashCommandCatalogTest {
    private val dispatcher = UnconfinedTestDispatcher()

    @Before fun setMain() = Dispatchers.setMain(dispatcher)
    @After fun resetMain() = Dispatchers.resetMain()

    private fun clientText(text: String) =
        ClientTextDto(codeUnits = text.map { it.code.toUShort() })

    private fun catalogCommand(
        argumentNames: List<ClientTextDto> = listOf(clientText("target"), clientText("version")),
    ) = SlashCommandDto(
        name = clientText("deploy"), description = clientText("Deploy"), source = "markdown",
        aliases = listOf(clientText("ship")), argumentHint = clientText("[target] [version]"),
        argumentNames = argumentNames, menuDescription = null, hidden = false,
    )

    @Test fun subscribesBeforeRequestAndRetainsAllArgumentMetadata() = runTest(dispatcher) {
        val events = MutableSharedFlow<ClientEvent>()
        var subscribed = false
        var requested = false
        val source = object : ConversationSource {
            override val clientEvents = events.onSubscription { subscribed = true }
            override fun submit(text: String): Flow<ReplyEvent> = emptyFlow()
            override suspend fun submitClientCommand(command: ClientCommand) {
                if (command is ClientCommand.RefreshListings && ListingKindDto.SLASH_COMMANDS in command.which) {
                    assertTrue(subscribed)
                    requested = true
                    events.emit(ClientEvent.SlashCommandCatalog(listOf(catalogCommand())))
                }
            }
        }
        val model = ChatViewModel(source)
        assertTrue(requested)
        assertEquals(
            listOf(
                ConversationSlashCommand(
                    name = "deploy",
                    aliases = listOf("ship"),
                    argumentHint = "[target] [version]",
                    argumentNames = listOf("target", "version"),
                    description = "Deploy",
                    source = "markdown",
                ),
            ),
            model.state.value.slashCommands,
        )
        model.reduceClientEvent(ClientEvent.CommandsChanged(listOf(catalogCommand().copy(
            name = clientText("review"), description = clientText("Inspect the diff"), menuDescription = "Review",
        ))))
        assertEquals("review", model.state.value.slashCommands.single().name)
        assertEquals("Review", model.state.value.slashCommands.single().menuDescription)
        assertEquals("review", slashCommandSuggestions("/inspect", model.state.value.slashCommands).single().name)
        model.reduceClientEvent(ClientEvent.CommandsChanged(emptyList()))
        assertTrue(model.state.value.slashCommands.isEmpty())
    }

    @Test fun convertsCatalogTextOnlyAtTheDisplayBoundary() = runTest(dispatcher) {
        val malformedArgument = ClientTextDto(
            codeUnits = listOf('t'.code.toUShort(), 0xD800.toUShort()),
        )
        val command = catalogCommand(argumentNames = listOf(malformedArgument))
        assertEquals(0xD800.toUShort(), command.argumentNames.single().codeUnits.last())

        val source = object : ConversationSource, BackgroundRetainableConversationSource {
            override fun engineSourceForBackgroundRetention(): EngineConversationSource? = null
        }
        val model = ChatViewModel(source)
        model.reduceClientEvent(ClientEvent.SlashCommandCatalog(listOf(command)))

        val displayed = model.state.value.slashCommands.single()
        assertEquals("deploy", displayed.name)
        assertEquals(listOf("ship"), displayed.aliases)
        assertEquals("[target] [version]", displayed.argumentHint)
        assertEquals(listOf("t\uFFFD"), displayed.argumentNames)
    }

    @Test fun sideChatCatalogExcludesNestedAndUnavailableCommands() {
        val commands = listOf("help", "side", "model", "compact", "permissions").map {
            catalogCommand().copy(name = clientText(it), source = "builtin")
        } + catalogCommand()
        assertEquals(listOf("help", "model", "compact", "deploy"),
            slashCatalog(commands, sideChat = true).map { it.name })
        assertEquals(listOf("side"), slashCatalog(emptyList(), sideDescription = "Start a side chat").map { it.name })
        assertEquals(1, slashCatalog(commands, sideDescription = "Start a side chat").count { it.name == "side" })
    }

    @Test fun onlyLocalControlsRecordSuggestionSubmissionAndClearThePreview() = runTest(dispatcher) {
        val recorded = mutableListOf<String>()
        val source = object : ConversationSource {
            override suspend fun submitClientCommand(command: ClientCommand) {
                if (command is ClientCommand.RecordPromptSuggestionSubmission) recorded += command.text
            }
        }
        val model = ChatViewModel(source)
        val builtin = catalogCommand().copy(name = clientText("model"), source = "builtin")
        model.reduceClientEvent(ClientEvent.SlashCommandCatalog(listOf(builtin)))
        model.reduceClientEvent(ClientEvent.PromptSuggestion(clientText("Continue"), "preview", "new"))
        model.recordLocalCommandSubmission("/model vendor/name")
        model.recordLocalCommandSubmission("/inspect")
        assertEquals("preview", model.state.value.promptSuggestionUuid)
        model.recordLocalCommandSubmission("  /model ")
        assertEquals(listOf("/model"), recorded)
        assertEquals(null, model.state.value.promptSuggestion)
        assertEquals(null, model.state.value.promptSuggestionUuid)
        model.reduceClientEvent(ClientEvent.CommandsChanged(listOf(builtin.copy(source = "plugin"))))
        model.recordLocalCommandSubmission("/model")
        assertEquals(listOf("/model"), recorded)
    }
}
