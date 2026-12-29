package com.lingxi.code.components

/**
 * Stable `Modifier.testTag` keys for the handful of UI affordances that the
 * instrumented Compose UI tests drive but that carry no user-visible text (icon
 * buttons, tappable tab rows). Everything with a visible Chinese label is found
 * by text in the tests; only these icon/row anchors need an explicit tag.
 *
 * Keeping the keys here (rather than inline string literals) lets the test
 * module reference the same constants, so a rename can't silently desync the
 * source and its test.
 */
object UiTags {
    /** The Friends list's way to the contacts page. */
    const val FRIENDS_CONTACTS = "friends.contacts"

    /** Back from the conversation to the list or project page under it. */
    const val CONVERSATION_BACK = "tag.conversationBack"

    /** The composer's camera affordance that triggers an on-device photo capture. */
    const val COMPOSER_CAMERA = "tag.composerCamera"

    /** The composer's accent Send button (shown idle, with text). */
    const val COMPOSER_SEND = "tag.composerSend"

    /** The composer's Stop button (replaces Send while a turn streams). */
    const val COMPOSER_STOP = "tag.composerStop"

    /** The composer's discard action for a recovered parked turn. */
    const val COMPOSER_DISCARD = "tag.composerDiscard"

    /** The persistent, dismissible turn-error banner above the composer. */
    const val CHAT_ERROR = "tag.chatError"

    /** The error banner's dismiss (×) affordance. */
    const val CHAT_ERROR_DISMISS = "tag.chatErrorDismiss"

    /** The actionable banner shown when no enabled LLM model is configured. */
    const val MODEL_SETUP_BANNER = "tag.modelSetupBanner"

    /** The model-setup banner's direct link to LLM Provider settings. */
    const val MODEL_SETUP_ACTION = "tag.modelSetupAction"

    /** The actionable banner shown while Direct Computer Use is not ready. */
    const val COMPUTER_USE_SETUP_BANNER = "tag.computerUseSetupBanner"

    /** The Computer Use setup banner's direct link to its settings page. */
    const val COMPUTER_USE_SETUP_ACTION = "tag.computerUseSetupAction"

    /** The Computer Use setup banner's dismiss (×) affordance. */
    const val COMPUTER_USE_SETUP_DISMISS = "tag.computerUseSetupDismiss"

    /** The composer chip that becomes a setup action when no model exists. */
    const val MODEL_SETUP_CHIP = "tag.modelSetupChip"

    /** The normal composer model chip that opens the searchable model picker. */
    const val MODEL_PICKER_CHIP = "tag.modelPickerChip"
    const val COMPOSER_EFFORT = "tag.composerEffort"

    /** The model picker's inline search field. */
    const val MODEL_PICKER_SEARCH = "tag.modelPickerSearch"

    /** A message bubble's share affordance that surfaces the native share chooser. */
    const val MESSAGE_SHARE = "tag.messageShare"

    /** The conversation's transient status row (engine tool activity / errors). */
    const val CHAT_STATUS = "tag.chatStatus"

    /** The transcript's floating "back to the newest output" control. */
    const val CHAT_JUMP_TO_LATEST = "tag.chatJumpToLatest"

    /** Event-driven workflow/subagent progress panel above the composer. */
    const val WORKFLOW_STATUS_PANEL = "tag.workflowStatusPanel"
    const val EXECUTION_STATUS_PANEL = "tag.executionStatusPanel"

    /** The latest turn's expandable reasoning/tool/retry/usage timeline. */
    const val AGENT_RUN_TIMELINE = "tag.agentRunTimeline"

    /** The permission-prompt modal (allow/deny for an engine-parked tool). */
    const val PERMISSION_PROMPT = "tag.permissionPrompt"

    /** The permission prompt's Allow-once action. */
    const val PERMISSION_ALLOW_ONCE = "tag.permissionAllowOnce"

    /** The permission prompt's Allow-always action. */
    const val PERMISSION_ALLOW_ALWAYS = "tag.permissionAllowAlways"

    /** The permission prompt's Allow-auto action. */
    const val PERMISSION_ALLOW_AUTO = "tag.permissionAllowAuto"

    /** The permission prompt's Deny action. */
    const val PERMISSION_DENY = "tag.permissionDeny"

    /** The dismissible offline banner shown in the chat scaffold when offline. */
    const val OFFLINE_BANNER = "tag.offlineBanner"

    /** The offline banner's retry affordance. */
    const val OFFLINE_RETRY = "tag.offlineRetry"

    /** The offline banner's dismiss (×) affordance. */
    const val OFFLINE_DISMISS = "tag.offlineDismiss"

    /** A tool call's show-more / show-less affordance for its body or diff. */
    const val TOOL_CALL_TOGGLE = "tag.toolCallToggle"

    /** The model-managed plan checklist pinned above the composer. */
    const val PLAN_TASKS_PANEL = "tag.planTasksPanel"

    /** A Chat or Code list page: its search, new-session action, menu and rows. */
    fun sessionHome(mode: String): String = "home.$mode"
    const val HOME_SEARCH = "home.search"
    const val HOME_NEW_SESSION = "home.new-session"
    const val HOME_MORE = "home.more"
    const val HOME_TERMINAL = "home.terminal"
    const val HOME_APPS = "home.apps"
    fun homeSession(sessionId: String): String = "home.session.$sessionId"
    fun homeSessionProject(sessionId: String): String = "home.session-project.$sessionId"
    fun homeSessionFork(sessionId: String, targetModeKey: String): String = "home.session-fork.$sessionId.$targetModeKey"

    /** The new-chat mode bar, one chip per mode, and its workspace capsule. */
    const val NEW_CHAT_BAR = "tag.newChatBar"
    const val NEW_CHAT_WORKSPACE = "tag.newChatWorkspace"
    const val NEW_CHAT_MODE_PREFIX = "tag.newChatMode."

    fun newChatMode(modeKey: String): String = NEW_CHAT_MODE_PREFIX + modeKey

    /** The tappable top-bar title and the session panel it opens, with its main actions. */
    const val SESSION_TITLE = "tag.sessionTitle"
    const val SESSION_PANEL = "tag.sessionPanel"
    const val SESSION_PANEL_MODE = "tag.sessionPanelMode"
    fun sessionPanelModeOption(modeKey: String): String = "tag.sessionPanelMode.$modeKey"
    const val SESSION_PANEL_PIN = "tag.sessionPanelPin"
    const val SESSION_PANEL_SCHEDULE = "tag.sessionPanelSchedule"
    const val SESSION_PANEL_ARCHIVE = "tag.sessionPanelArchive"

    /** Projects on the Code list, the create action, a project page and its new-session action. */
    const val PROJECTS_CREATE = "tag.projectsCreate"
    const val PROJECT_PAGE = "tag.projectPage"
    const val PROJECT_NEW_SESSION = "tag.projectNewSession"
    const val PROJECT_ROW_PREFIX = "tag.projectRow."

    fun projectRow(projectId: String): String = PROJECT_ROW_PREFIX + projectId
    fun projectExpand(projectId: String): String = "tag.projectExpand.$projectId"
    fun projectAll(projectId: String): String = "tag.projectAll.$projectId"

    /** 应用: the page with its 我的 / 市场 tabs, an app's page and the running app. */
    const val APPS_PAGE = "tag.appsPage"
    const val APPS_TAB_PREFIX = "tag.appsTab."
    const val APPS_SEARCH = "tag.appsSearch"
    const val APPS_MARKET_LIST = "tag.appsMarketList"
    const val APP_TILE_PREFIX = "tag.appTile."
    const val MARKET_ROW_PREFIX = "tag.marketRow."
    const val MARKET_APP_PAGE = "tag.marketAppPage"
    const val MARKET_APP_ACTION = "tag.marketAppAction"
    const val MARKET_APP_UNINSTALL = "tag.marketAppUninstall"
    const val APP_RUNTIME_PAGE = "tag.appRuntimePage"
    const val APP_RUNTIME_MORE = "tag.appRuntimeMore"
    const val APP_RUNTIME_CLOSE = "tag.appRuntimeClose"

    fun appsTab(name: String): String = APPS_TAB_PREFIX + name
    fun appTile(appId: String): String = APP_TILE_PREFIX + appId
    fun marketRow(appId: String): String = MARKET_ROW_PREFIX + appId

    /** The grouped settings home: search field, account card, and one row per group / page. */
    const val SETTINGS_SEARCH = "tag.settingsSearch"
    const val SETTINGS_ACCOUNT_CARD = "tag.settingsAccountCard"
    const val SETTINGS_GROUP_PREFIX = "tag.settingsGroup."
    const val SETTINGS_PAGE_PREFIX = "tag.settingsPage."

    fun settingsGroup(groupKey: String): String = SETTINGS_GROUP_PREFIX + groupKey
    fun settingsPage(route: String): String = SETTINGS_PAGE_PREFIX + route

    /** A primary section in the compact drawer or the persistent sidebar. */
    fun tab(key: String): String = "tab.$key"
}
