import { FUSION_AVAILABLE } from '../../../shared/fusionAvailability';
import { currentLocale, tr } from '../../i18n/locale';
import { usageCopy } from '../../../../../../packages/usage/strings';
export interface NavPage {
  id: string;
  label: string;
  group: '个人' | '模型与服务' | '编码' | '高级';
  icon: string;
  /** 该页是否依赖运行中的引擎。false 的页在无引擎时仍完全可用。 */
  needsEngine: boolean;
  /**
   * 该页的设置是否活在四层可写文件（用户/项目/本地，加上只读的托管层）里，
   * 因而需要顶部的层切换器来选定读写目标。这是一个数据属性，与 `group`
   * 无关——多数情况下两者恰好一致，但有三个例外（见下方各自的行内注释），
   * 之前一版实现把它错当成了「只有 编码 组才 layered」的分组规则，那是错的：
   * 一个页面是否 layered 取决于它的值住在哪里，不取决于它挂在哪个分组标题下。
   */
  layered: boolean;
  /** 该页拥有的设置键与关键词，供搜索建索引。 */
  searchKeys: string[];
  /** 该页的组件是否已经存在。声明了但未建的页渲染一个明确的占位，
   *  而不是空白屏幕。 */
  implemented: boolean;
}

const settingsPages: NavPage[] = [
  { id: 'general', label: '通用', group: '个人', icon: 'cog', needsEngine: false, layered: false,
    searchKeys: ['general', '通用', 'language', '语言'], implemented: true },
  { id: 'account', label: '账户', group: '个人', icon: 'key', needsEngine: false, layered: false, searchKeys: ['account', 'auth', 'login', 'logout', 'credential', '凭据', 'secure storage'], implemented: true },
  { id: 'usage', label: '用量', group: '个人', icon: 'activity', needsEngine: false, layered: false, searchKeys: ['usage', '用量', '配额', '额度', 'limit', 'quota', 'token', 'cache', '缓存', 'API key'], implemented: true },
  { id: 'appearance', label: '外观', group: '个人', icon: 'sun', needsEngine: false, layered: false, searchKeys: ['theme', '主题', '外观', 'appearance', 'dark', 'light', 'system'], implemented: true },
  { id: 'notifications', label: '通知', group: '个人', icon: 'bell', needsEngine: false, layered: false, searchKeys: ['notification', '通知', 'idle', 'permission', '权限', 'inputNeededNotifEnabled', 'taskCompleteNotifEnabled', 'messageIdleNotifThresholdMs'], implemented: true },
  { id: 'voice', label: '语音', group: '个人', icon: 'mic', needsEngine: false, layered: false, searchKeys: ['voice', '语音', 'tts', 'stt', 'rate'], implemented: true },
  { id: 'archived-chats', label: '已归档会话', group: '个人', icon: 'archive', needsEngine: false, layered: false, searchKeys: ['archived', 'chats', '归档', '会话', 'restore', '恢复'], implemented: true },
  { id: 'projects', label: '项目与信任', group: '个人', icon: 'folder', needsEngine: false, layered: false, searchKeys: ['project', '项目', 'trust', '信任', 'pinned'], implemented: true },
  { id: 'im-channels', label: 'IM 连接', group: '个人', icon: 'plug', needsEngine: false, layered: false, searchKeys: ['im','微信','weixin','telegram','discord','slack','imessage','飞书','feishu','企业微信','wecom','钉钉','dingtalk','whatsapp','messenger','instagram','line','viber','matrix','zulip','lark','fakechat'], implemented: true },
  { id: 'remote-control', label: '远程控制', group: '个人', icon: 'share', needsEngine: false, layered: false, searchKeys: ['remote', 'remote-control', 'rc', '远程', '远程控制', '设备', 'device', '手机', 'phone', '配对', 'pairing'], implemented: true },

  // Account credentials are managed by the current Host independently of a session.
  { id: 'provider-credentials', label: '提供方与账号', group: '模型与服务', icon: 'key', needsEngine: false, layered: false, searchKeys: ['provider', 'credential', '凭据', 'API Key', 'keychain', 'defaultProtocols', '默认格式', '请求格式'], implemented: true },
  { id: 'decision', label: 'Decision', group: '模型与服务', icon: 'sliders', needsEngine: false, layered: false, searchKeys: ['decision', '决策', 'OpenAI', 'Gemini', 'OpenRouter', 'Qwen', '百炼', 'Jev', 'System One', '自建服务'], implemented: true },
  // 组↔layered 的例外 1/3：不在 编码 组，但是 layered。settings.providers /
  // settings.routing 是活在四层设置文件里的普通设置键，写入前必须选定目标层——
  // 与它挂在哪个导航分组下无关。
  { id: 'custom-providers', label: '自定义 Provider 与路由', group: '模型与服务', icon: 'plug', needsEngine: false, layered: false, searchKeys: ['providers', 'routing', 'baseUrl', 'apiKeyEnv', 'models', 'aliases', 'fallback', 'retry'], implemented: true },

  // Fusion lists strategies from all three settings scopes and owns its scope filter.
  { id: 'fusion', label: 'Fusion 多模型合议', group: '模型与服务', icon: 'sparkle', needsEngine: true, layered: false, searchKeys: ['fusion', '合议', '策略', 'scope', 'panelModels', 'analystModel', 'panel', 'analyst', '多模型'], implemented: true },

  { id: 'computer-use', label: 'Computer use', group: '编码', icon: 'pointer', needsEngine: false, layered: false, searchKeys: ['computer use', 'computer-use', '电脑控制', '计算机', '应用控制', 'browser', '浏览器', 'chrome', 'edge', 'brave', 'chromium', 'safari', 'firefox', 'extension', '扩展', 'locked use', 'always-allowed apps'], implemented: true },
  { id: 'permissions', label: '权限', group: '编码', icon: 'shield', needsEngine: true, layered: true, searchKeys: ['permissions', '权限', 'allow', 'deny', 'ask', 'additionalDirectories', 'bypassPermissions'], implemented: true },
  { id: 'tools-agent', label: '工具与 Agent 行为', group: '编码', icon: 'sliders', needsEngine: true, layered: true, searchKeys: ['pending messages', 'pendingMessagePriority', 'queue', '待发送消息', '消息优先级', '排队', '中断', 'Now', 'Next', 'Later', 'disableArtifact', 'disableAgentView', 'disableAllHooks', 'promptSuggestionEnabled', 'enabledTools', 'outputStyle', 'modelOverrides', 'alwaysThinkingEnabled', 'showThinkingSummaries', 'visionDelegationEnabled', 'disableAllHooks', 'skipWebFetchPreflight'], implemented: true },
  { id: 'skills', label: 'Skills', group: '编码', icon: 'sparkle', needsEngine: true, layered: false, searchKeys: ['skills', 'lingxi.ai', 'sync', '同步', 'reload'], implemented: true },
  // 组↔layered 的例外 3/3：在 编码 组内，但不 layered。MCP server 活在三个
  // 与设置层无关的独立存储位置，页面自带域选择器，绝不能复用四层切换器——
  // 那会撒谎说这两种存储模型是一回事。
  { id: 'mcp', label: 'MCP 服务器', group: '编码', icon: 'server', needsEngine: true, layered: false, searchKeys: ['mcp', 'mcpServers', 'server', '服务器'], implemented: true },
  { id: 'hooks', label: 'Hooks', group: '编码', icon: 'anchor', needsEngine: true, layered: true, searchKeys: ['hooks', 'ConfigChange', 'PreToolUse', 'PostToolUse'], implemented: true },
  { id: 'plugins', label: '插件与市场', group: '编码', icon: 'puzzle', needsEngine: true, layered: true, searchKeys: ['enabledPlugins', 'pluginConfigs', 'marketplace', '插件', '市场'], implemented: true },

  { id: 'diagnostics', label: '诊断', group: '高级', icon: 'activity', needsEngine: false, layered: false, searchKeys: ['diagnostics', '诊断', 'log', '日志', 'export', 'json', 'settings.json', '配置文件'], implemented: true },
  { id: 'about', label: '关于', group: '高级', icon: 'info', needsEngine: false, layered: false, searchKeys: ['about', '关于', 'version', '版本'], implemented: true },
];

export const SETTINGS_NAV = settingsPages.filter((page) => FUSION_AVAILABLE || page.id !== 'fusion');

/** 按标签与设置键做大小写不敏感的子串匹配。 */
export function searchNav(query: string): NavPage[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return SETTINGS_NAV.filter((page) =>
    (page.id === 'general' && ['desktop_interface_language', 'desktop_quick_links']
      .some(key => tr(key).toLowerCase().includes(needle))) ||
    (page.id === 'tools-agent' && tr('desktop_pending_messages').toLowerCase().includes(needle)) ||
    page.label.toLowerCase().includes(needle) ||
    navPageLabel(page).toLowerCase().includes(needle) ||
    page.id.includes(needle) ||
    page.searchKeys.some((key) => key.toLowerCase().includes(needle)));
}

const NAV_LABEL_KEYS: Record<string, string> = {
  general: 'settings_group_general', account: 'settings_title_account', appearance: 'settings_appearance',
  notifications: 'settings_notifications', voice: 'settings_group_voice',
  'archived-chats': 'settings_parity_archived', projects: 'desktop_project_trust', 'remote-control': 'remote_title',
  'provider-credentials': 'model_detail_provider', 'custom-providers': 'desktop_custom_providers', fusion: 'desktop_fusion',
  'computer-use': 'settings_title_computer_use', permissions: 'settings_parity_permissions', 'tools-agent': 'desktop_tools_agent',
  skills: 'settings_title_skills', mcp: 'settings_mcp_servers', plugins: 'desktop_plugins', diagnostics: 'desktop_diagnostics', about: 'settings_group_about',
};
export function navPageLabel(page: NavPage): string {
  if (page.id === 'im-channels') return currentLocale().startsWith('zh') ? 'IM 连接' : 'IM connections';
  if (page.id === 'usage') return usageCopy(currentLocale()).title;
  return NAV_LABEL_KEYS[page.id] ? tr(NAV_LABEL_KEYS[page.id]!) : page.label;
}
export function navGroupLabel(group: NavPage['group']): string {
  return tr(({ '个人': 'desktop_personal', '模型与服务': 'desktop_models_services', '编码': 'desktop_coding', '高级': 'desktop_advanced' })[group]);
}
