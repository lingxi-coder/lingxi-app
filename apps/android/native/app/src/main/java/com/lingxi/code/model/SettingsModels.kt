package com.lingxi.code.model

import androidx.compose.ui.graphics.Color
import com.lingxi.code.R
import com.lingxi.code.theme.Palette

/**
 * Settings domain models + mock data, ported 1:1 from the iOS
 * `SettingsModels.swift` (itself a verbatim port of the prototype's
 * `SettingsSheet` useState block). This is the canonical settings mock dataset
 * the Android settings surface renders.
 *
 * Provider/preset accent colors reuse the exact `Color(srgb: r, g, b)` values
 * from the iOS sources, mapped to Compose `Color(red = r, green = g, blue = b)`.
 */

/**
 * Connection state of a provider / MCP server.
 *
 * [label] intentionally stays the literal zh-Hans copy: [SettingsMockTest]
 * (`connStatus_labels_matchPrototype`, pure JVM, no `Context`) pins these
 * exact strings. The real, localized text is resolved at the one render site
 * ([com.lingxi.code.settings.ProviderPages]'s `ConnStatus.localizedLabel()`)
 * via `stringResource`, reusing the existing `settings_provider_status_*`
 * catalog keys — this raw field is never shown to the user directly.
 */
enum class ConnStatus(val label: String) {
    Configured("已配置"),
    Connected("已连接"),
    Idle("未验证"),
    Testing("检测中…"),
    Error("连接失败");

    /** Dot color for a given palette (idle resolves to text4). */
    fun dot(t: Palette): Color = when (this) {
        Configured -> t.accent
        Connected -> t.statusConnected
        Idle -> t.text4
        Testing -> t.statusTesting
        Error -> t.statusError
    }
}

// MARK: - Presets ------------------------------------------------------------

data class ProviderPreset(
    val id: String,
    val name: String,
    val sub: String,
    val color: Color,
    val defaultUrl: String,
    val keyPrefix: String,
    val models: List<String>,
    val needsCx: Boolean = false,
)

data class LlmProviderCatalogEntry(
    val profileId: String,
    val displayName: String,
    val baseUrl: String,
    val protocol: String,
    val auth: String,
    val credentialEnv: String?,
    val modelIds: List<String>,
    val modelDetails: List<CatalogModelDetails>,
)

/**
 * One way to reach a provider: its own endpoint, optionally serving fewer models
 * than the provider as a whole.
 *
 * Everything a connection does not restate - the wire protocol, the stored
 * credential, the env var - is inherited from the provider entry, which is what
 * lets one saved API key cover every connection.
 */
data class ProviderConnection(
    /** Becomes the `group:connection` profile name the engine routes on. */
    val id: String,
    val url: String,
    /** `null` inherits the provider's model list. */
    val modelIds: List<String>? = null,
)

data class GenericProvider(
    val id: String,
    val preset: String,
    val name: String,
    val url: String,
    val key: String,
    val model: String = "",
    val cx: String = "",
    val status: ConnStatus,
    val isDefault: Boolean = false,
    val enabled: Boolean,
    val credentialConfigured: Boolean = false,
    val showInModelPicker: Boolean = true,
    val visibleModelIds: List<String>? = null,
    /**
     * Empty when the provider is reachable exactly one way, which is the shape
     * every provider saved before this existed has. Kept either empty or >= 2:
     * a single connection would rename the engine profile to `group:id` while
     * describing the same one endpoint.
     */
    val connections: List<ProviderConnection> = emptyList(),
    /** Setup facts captured from the official directory when this entry is added. */
    val catalogBaseUrl: String? = null,
    val catalogProtocol: String? = null,
    /** Explicit token limits keyed by the exact request model, including namespace. */
    val contextWindows: Map<String, Int> = emptyMap(),
    /** Exact request model IDs explicitly enabled for image input on custom endpoints. */
    val visionModels: Set<String> = emptySet(),
)

data class MCPServer(
    val id: String,
    val name: String,
    val url: String,
    val tools: Int,
    val status: ConnStatus,
    val enabled: Boolean,
    val transport: String,
    val auth: String? = null,
)

/**
 * OS-notification preferences. The key names are upstream Claude Code's
 * (`inputNeededNotifEnabled`, `taskCompleteNotifEnabled`,
 * `messageIdleNotifThresholdMs`) so the three GUI clients cannot drift into
 * three vocabularies for one concept — see [com.lingxi.code.notify.NotificationPolicy].
 */
data class NotifConfig(
    /** Master switch; the GUI equivalent of upstream's `notifications_disabled` channel. */
    val enabled: Boolean = true,
    /** Gates the idle notification fired after a turn ends. */
    val idlePromptNotifEnabled: Boolean = true,
    /** Upstream key. Gates permission prompts and AskUserQuestion. */
    val inputNeededNotifEnabled: Boolean = true,
    /** Upstream key. Gates finished background tasks. */
    val taskCompleteNotifEnabled: Boolean = true,
    /** Port-only: scheduled (cron) run reports. Still subject to each task's own policy. */
    val scheduledRunNotifEnabled: Boolean = true,
    /** Upstream key `messageIdleNotifThresholdMs`. */
    val messageIdleNotifThresholdMs: Long = 60_000,
) {
    val enabledCount: Int
        get() = if (!enabled) 0 else listOf(
            idlePromptNotifEnabled, inputNeededNotifEnabled,
            taskCompleteNotifEnabled, scheduledRunNotifEnabled,
        ).count { it }
}

// MARK: - Presets data -------------------------------------------------------

/**
 * `name`/`sub` below intentionally stay the literal zh-Hans copy. `Presets`
 * has no `Context`, and is consumed both from real render sites (the
 * preset picker, [com.lingxi.code.settings.ProviderPages]) and from a
 * plain-data seed path ([ProviderSettingsRepository.newProvider] copies
 * [ProviderPreset.name] into a freshly-created [GenericProvider.name], the
 * same way `editing.name` is otherwise free user-editable text). The real,
 * localized text is resolved at the render sites via small `id`-keyed
 * `stringResource` lookups (`ProviderPreset.localizedName()`/`.localizedSub()`
 * in `ProviderPages.kt`, `SimplePages.kt`'s voice preset radio, and
 * `MainSettingsPage.kt`'s voice-preset summary), reusing the existing
 * `settings_provider_preset_*_name`/`_sub` catalog keys — this object is
 * confirmed LIVE for all four catalogs (`llm`/`search`/`fetch`/`voice` are
 * all reachable and rendered on Android, unlike the iOS port where
 * `Presets.search`/`Presets.fetch` are dead).
 */
object Presets {
    /**
     * A preset's `models` are the radio choices AND the fallback written into
     * `GenericProvider.model` when a provider is added, which
     * `buildEngineLaunchConfig` turns into the engine's `default_model`. Every
     * id here must therefore be one the engine still curates
     * (`traits::is_curated_model`) — a stale id is registered only because it
     * is the configured default, so `curated_model_refs` pins it and the picker
     * renders it as a stray row above the real shortlist, the same wart
     * `MobileEngineConfig::default()` was moved off `claude-sonnet-4-20250514`
     * to avoid. Anthropic's list mirrors `is_curated_model`'s "anthropic" arm,
     * `provider_default_model` first, and matches the iOS `Presets.llm` twin.
     */
    val llm: List<ProviderPreset> = listOf(
        ProviderPreset("anthropic", "Anthropic", "Claude API", Color(red = 0.9351f, green = 0.5079f, blue = 0.4015f), "https://api.anthropic.com", "sk-ant-", listOf("claude-sonnet-5-6", "claude-opus-5-6", "claude-sonnet-5", "claude-fable-5-2", "claude-opus-5-5", "claude-haiku-5-5")),
        ProviderPreset("openai", "OpenAI", "ChatGPT API", Color(red = 0.1326f, green = 0.7261f, blue = 0.5350f), "https://api.openai.com/v1", "sk-proj-", listOf("gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna")),
        ProviderPreset("google", "Google", "Gemini API", Color(red = 0.3503f, green = 0.6649f, blue = 0.9741f), "https://generativelanguage.googleapis.com/v1", "AIza", listOf("gemini-helium", "gemini-3.8-flash", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-3.1-pro-preview")),
        ProviderPreset("deepseek", "DeepSeek", "DeepSeek API", Color(red = 0.6451f, green = 0.5662f, blue = 1.0000f), "https://api.deepseek.com", "sk-", listOf("deepseek-flash", "deepseek-v4-pro")),
        ProviderPreset("kimi", "Kimi", "Moonshot AI", Color(red = 0.4340f, green = 0.5865f, blue = 1.0000f), "https://api.moonshot.cn/v1", "sk-", listOf("kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3")),
        ProviderPreset("kimi-code", "Kimi Code", "编程会员套餐", Color(red = 0.2784f, green = 0.6980f, blue = 0.9490f), "https://api.kimi.com/coding/v1", "sk-", listOf("k3.2-flash", "k3.1-pro", "k3.1-pro-highspeed", "k3", "k3-256k")),
        ProviderPreset("qwen", "通义千问", "DashScope", Color(red = 0.8826f, green = 0.6256f, blue = 0.2074f), "https://dashscope.aliyuncs.com/v1", "sk-", listOf("qwen-max", "qwen-plus", "qwen-turbo")),
        ProviderPreset(
            "openrouter",
            "OpenRouter",
            "多模型聚合",
            Color(red = 0.0000f, green = 0.7441f, blue = 0.7802f),
            "https://openrouter.ai/api/v1",
            "sk-or-",
            listOf(
                "openrouter/auto", "openrouter/free",
                "~anthropic/claude-fable-latest", "~anthropic/claude-opus-latest",
                "~anthropic/claude-sonnet-latest", "~openai/gpt-latest",
                "~openai/gpt-mini-latest", "~google/gemini-pro-latest",
                "~google/gemini-flash-latest", "~deepseek/deepseek-v4-flash-latest",
                "~moonshotai/kimi-latest", "~z-ai/glm-latest", "~z-ai/glm-flash-latest",
                "~x-ai/grok-latest",
                "nvidia/nemotron-3-ultra-550b-a55b:free", "minimax/minimax-m3:free",
                "poolside/laguna-s-2.1:free", "nvidia/nemotron-3.5-lightning:free",
                "inclusionai/ling-3.0-flash-fin:free", "cohere/north-mini-code:free",
                "z-ai/glm-5.2:free", "thinkingmachines/inkling:free",
                "thinkingmachines/inkling-small:free", "minimax/minimax-m2.7:free",
            ),
        ),
        ProviderPreset("custom", "自定义", "OpenAI 兼容端点", Color(red = 0.5728f, green = 0.6177f, blue = 0.7466f), "https://", "", emptyList()),
    )

    val search: List<ProviderPreset> = listOf(
        ProviderPreset("google", "Google", "官方 Custom Search", Color(red = 0.3503f, green = 0.6649f, blue = 0.9741f), "https://www.googleapis.com/customsearch/v1", "", emptyList(), needsCx = true),
        ProviderPreset("brave", "Brave", "独立索引 · 隐私优先", Color(red = 0.8716f, green = 0.2418f, blue = 0.1752f), "https://api.search.brave.com/res/v1", "", emptyList()),
        ProviderPreset("tavily", "Tavily", "AI 优化搜索", Color(red = 0.0000f, green = 0.7151f, blue = 0.7672f), "https://api.tavily.com", "", emptyList()),
        ProviderPreset("serper", "Serper", "Google 代理", Color(red = 0.0000f, green = 0.7391f, blue = 0.5219f), "https://google.serper.dev", "", emptyList()),
        ProviderPreset("bing", "Bing", "Microsoft", Color(red = 0.0000f, green = 0.7200f, blue = 0.8810f), "https://api.bing.microsoft.com/v7.0", "", emptyList()),
    )

    val fetch: List<ProviderPreset> = listOf(
        ProviderPreset("jina", "Jina Reader", "免费 · 推荐", Color(red = 0.8713f, green = 0.5800f, blue = 0.0000f), "https://r.jina.ai", "", emptyList()),
        ProviderPreset("firecrawl", "Firecrawl", "渲染 JS · 结构化", Color(red = 1.0000f, green = 0.4030f, blue = 0.1579f), "https://api.firecrawl.dev/v1", "", emptyList()),
        ProviderPreset("browserless", "Browserless", "Headless Chrome", Color(red = 0.6203f, green = 0.5486f, blue = 0.9581f), "https://chrome.browserless.io", "", emptyList()),
        ProviderPreset("scrapingbee", "ScrapingBee", "反爬代理", Color(red = 0.8960f, green = 0.6013f, blue = 0.0000f), "https://app.scrapingbee.com/api/v1", "", emptyList()),
    )

    val voice: List<ProviderPreset> = listOf(
        ProviderPreset("system", "系统语音", "设备本地 · 免费", Color(red = 0.5728f, green = 0.6177f, blue = 0.7466f), "", "", emptyList()),
    )
}

/**
 * The three kinds of provider list (LLM / web search / web fetch).
 *
 * [titleRes] is a string resource id (not a stored `String`) so this enum
 * needs no `Context` to construct; callers resolve it with `stringResource`
 * at the render site.
 */
enum class ProviderKind(val titleRes: Int, val idPrefix: String) {
    Llm(R.string.settings_llm_providers, "l"),
    Search(R.string.settings_web_search, "s"),
    Fetch(R.string.settings_web_fetch, "f");

    val presets: List<ProviderPreset>
        get() = when (this) {
            Llm -> Presets.llm
            Search -> Presets.search
            Fetch -> Presets.fetch
        }
}

// MARK: - Canonical settings mock data (the iOS SettingsStore defaults) -------
